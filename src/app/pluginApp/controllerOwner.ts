import { createPluginCompositionController } from '../pluginCompositionController'
import {
  createPluginEditorController,
  type PluginEditorController,
  type PluginEditorPluginProjection,
} from '../pluginEditorController'
import {
  createPluginDescriptorMigrationController,
  PluginDescriptorMigrationError,
  type PluginDescriptorMigrationController,
} from '../pluginDescriptorMigrationController'
import {
  createPluginDocumentGenerationController,
  type PluginDocumentGenerationController,
} from '../pluginDocumentGeneration'
import { throwCleanupFailures } from '../pluginControllerShared'
import {
  PluginAppControllerError,
  type PluginAppSnapshot,
  type PluginAppController,
  type PluginAppControllerOwner,
  type PluginAppControllerDependencies,
} from './contracts'
import { type ExclusiveOperation, createPackageReviewFlow } from './packageReviewFlow'
import { createSnapshotReader } from './pluginSnapshot'
import { createRuntimePorts } from './runtimePorts'

interface AppOwnedOperation {
  readonly epoch: number
  readonly controller: AbortController
  readonly promise: Promise<unknown>
}

function isExpectedAppCloseRejection(cause: unknown): boolean {
  return cause instanceof PluginAppControllerError
    ? cause.code === 'aborted' || cause.code === 'closed' || cause.code === 'stale-operation'
    : cause instanceof PluginDescriptorMigrationError
      ? cause.code === 'aborted' || cause.code === 'stale'
    : cause instanceof Error && cause.message === 'Plugin composition is closed'
}

export function createPluginAppControllerOwner(
  dependencies: PluginAppControllerDependencies,
): PluginAppControllerOwner {
  const composition = createPluginCompositionController(dependencies)
  const createReviewToken = dependencies.createReviewToken ?? undefined
  const listeners = new Set<(snapshot: PluginAppSnapshot) => void>()
  let closed = false
  let actionEpoch = 0
  let mutationEpoch = 0
  let terminalClosePromise: Promise<void> | null = null
  let operationTransition = Promise.resolve()
  const ownedOperations = new Set<AppOwnedOperation>()
  let snapshot: PluginAppSnapshot
  let editorController: PluginEditorController | null = null
  let migrationController: PluginDescriptorMigrationController | null = null
  let migrationDocumentController: PluginDocumentGenerationController | null = null
  let editorPluginRevision = 0
  const createEditorController = dependencies.createEditorController
    ?? ((readPlugins) => createPluginEditorController({ readPlugins }))

  const assertOpen = (): void => {
    if (closed) throw new PluginAppControllerError('closed', 'Plugin app controller is closed')
  }

  const packageReview = createPackageReviewFlow({
    composition,
    createReviewToken,
    assertOpen,
    isCurrent: (epoch) => !closed && epoch === actionEpoch,
    beginInstallation() {
      mutationEpoch++
      actionEpoch++
    },
    publish: () => publish(),
    startExclusiveOperation: (options) => startExclusiveOperation(options),
  })
  const { clearReview, ownedInspectionIds } = packageReview
  const buildSnapshot = createSnapshotReader(composition, packageReview)

  const publish = (): void => {
    if (closed) return
    snapshot = buildSnapshot()
    editorPluginRevision++
    editorController?.refresh()
    for (const listener of listeners) listener(snapshot)
  }

  snapshot = buildSnapshot()
  const unsubscribeComposition = composition.subscribe(() => { publish() })

  const readEditorPlugins = (): PluginEditorPluginProjection => Object.freeze({
    revision: editorPluginRevision,
    catalogGeneration: snapshot.catalogGeneration,
    startupMode: snapshot.startup.mode,
    contributionSnapshot: composition.getSnapshot().contributionSnapshot ?? undefined,
    installedPackages: snapshot.installedPackages,
  })

  const ensureEditorController = (): PluginEditorController => {
    assertOpen()
    editorController ??= createEditorController(readEditorPlugins)
    return editorController
  }

  const withOperationTransition = async <T>(task: () => Promise<T>): Promise<T> => {
    const prior = operationTransition
    let release!: () => void
    operationTransition = new Promise<void>((resolve) => { release = resolve })
    await prior
    try {
      return await task()
    } finally {
      release()
    }
  }

  const trackOperation = <T>(
    externalSignal: AbortSignal | undefined,
    task: (signal: AbortSignal, epoch: number) => Promise<T>,
  ): Promise<T> => {
    const operationController = new AbortController()
    const epoch = actionEpoch
    const abortFromExternal = (): void => { operationController.abort(externalSignal?.reason) }
    if (externalSignal?.aborted) abortFromExternal()
    else externalSignal?.addEventListener('abort', abortFromExternal, { once: true })
    let operation!: AppOwnedOperation
    const promise = Promise.resolve()
      .then(() => task(operationController.signal, epoch))
      .finally(() => {
        externalSignal?.removeEventListener('abort', abortFromExternal)
        ownedOperations.delete(operation)
      })
    operation = Object.freeze({ epoch, controller: operationController, promise })
    ownedOperations.add(operation)
    return promise
  }

  const abortAndDrainOwnedOperations = async (
    inspectionIds: readonly string[],
  ): Promise<void> => {
    const pending = [...ownedOperations]
    for (const operation of pending) operation.controller.abort('plugin-app-operation-superseded')
    await Promise.allSettled(pending.map((operation) => operation.promise))
    const cleanupFailures: unknown[] = []
    for (const inspectionId of inspectionIds) {
      try {
        await composition.cancelInspection(inspectionId)
        ownedInspectionIds.delete(inspectionId)
      } catch (cause) {
        cleanupFailures.push(cause)
      }
    }
    throwCleanupFailures(cleanupFailures, 'Plugin inspection cleanup failed')
  }

  const startExclusiveOperation = async <T>(options: ExclusiveOperation<T>): Promise<T> => {
    const holder = await withOperationTransition(async () => {
      assertOpen()
      const review = options.cancelReview ? clearReview() : null
      const inspectionIds = new Set<string>()
      if (review) inspectionIds.add(review.inspectionId)
      if (options.cancelReview) {
        const projectedInspectionId = composition.getSnapshot().inspection?.inspectionId
        if (projectedInspectionId) inspectionIds.add(projectedInspectionId)
        for (const inspectionId of ownedInspectionIds) inspectionIds.add(inspectionId)
      }
      if (options.cancelReview) {
        actionEpoch++
        packageReview.resetInspectionStatus()
        publish()
      }
      await abortAndDrainOwnedOperations([...inspectionIds])
      assertOpen()
      return Object.freeze({ promise: trackOperation(options.signal, options.task) })
    })
    return holder.promise
  }

  const beginMutation = (): void => {
    assertOpen()
    mutationEpoch++
    actionEpoch++
    clearReview()
    packageReview.resetInspectionStatus()
    publish()
  }

  const runMutation = async <T>(task: () => Promise<T>): Promise<T> => {
    return startExclusiveOperation({
      cancelReview: true,
      task: async () => {
        beginMutation()
        return task()
      },
    })
  }

  const { appEffectBridgeHandler, exportPort, preflightDescriptorMigrationAction } =
    createRuntimePorts({
      composition,
      assertOpen,
      isClosed: () => closed,
      readMutationEpoch: () => mutationEpoch,
      trackOperation,
    })

  const ensureMigrationController = (): PluginDescriptorMigrationController => {
    assertOpen()
    if (migrationController) return migrationController
    const documentController = createPluginDocumentGenerationController()
    migrationDocumentController = documentController
    migrationController = createPluginDescriptorMigrationController({
      getDocumentSnapshot: documentController.getDocumentSnapshot,
      commitDocument: documentController.commitDocument,
      getContributionSnapshot() {
        const contributionSnapshot = composition.getSnapshot().contributionSnapshot
        if (!contributionSnapshot) {
          throw new PluginAppControllerError(
            'stale-operation',
            'Plugin declarations are unavailable for descriptor migration',
          )
        }
        return contributionSnapshot
      },
      runtime: { preflightDescriptorMigrationAction },
    })
    return migrationController
  }

  const close = (reason: string): Promise<void> => {
    if (closed) return terminalClosePromise ?? Promise.resolve()
    closed = true
    mutationEpoch++
    actionEpoch++
    const review = clearReview()
    const inspectionIds = new Set<string>()
    if (review) inspectionIds.add(review.inspectionId)
    const projectedInspectionId = composition.getSnapshot().inspection?.inspectionId
    if (projectedInspectionId) inspectionIds.add(projectedInspectionId)
    for (const inspectionId of ownedInspectionIds) inspectionIds.add(inspectionId)
    packageReview.resetInspectionStatus()
    for (const operation of ownedOperations) operation.controller.abort(reason)
    unsubscribeComposition()
    const ownedEditorController = editorController
    editorController = null
    listeners.clear()
    terminalClosePromise = Promise.resolve().then(async () => {
      const cleanupFailures: unknown[] = []
      try {
        ownedEditorController?.dispose()
      } catch (cause) {
        cleanupFailures.push(cause)
      }
      try {
        migrationDocumentController?.dispose()
        migrationDocumentController = null
        migrationController = null
      } catch (cause) {
        cleanupFailures.push(cause)
      }
      await operationTransition
      const pending = [...ownedOperations]
      for (const operation of pending) operation.controller.abort(reason)
      const settledOperations = await Promise.allSettled(
        pending.map((operation) => operation.promise),
      )
      for (const result of settledOperations) {
        if (result.status === 'rejected' && !isExpectedAppCloseRejection(result.reason)) {
          cleanupFailures.push(result.reason)
        }
      }
      const lateInspectionId = packageReview.currentInspectionId
      if (lateInspectionId !== undefined) inspectionIds.add(lateInspectionId)
      const lateProjectedInspectionId = composition.getSnapshot().inspection?.inspectionId
      if (lateProjectedInspectionId) inspectionIds.add(lateProjectedInspectionId)
      for (const inspectionId of ownedInspectionIds) inspectionIds.add(inspectionId)
      for (const inspectionId of inspectionIds) {
        try {
          await composition.cancelInspection(inspectionId)
          ownedInspectionIds.delete(inspectionId)
        } catch (cause) {
          cleanupFailures.push(cause)
        }
      }
      try {
        await composition.close(reason)
      } catch (cause) {
        cleanupFailures.push(cause)
      }
      throwCleanupFailures(cleanupFailures, 'Plugin app cleanup failed')
    })
    return terminalClosePromise
  }

  const controller: PluginAppController = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      assertOpen()
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getEditorSnapshot: () => ensureEditorController().getSnapshot(),
    subscribeEditor(listener) {
      return ensureEditorController().subscribe(listener)
    },
    addPluginEffect(request) {
      return ensureEditorController().addPluginEffect(request)
    },
    setPluginEffectParameter(request) {
      return ensureEditorController().setPluginEffectParameter(request)
    },
    migratePluginEffects(effectIds, signal) {
      return trackOperation(signal, async (ownedSignal) => {
        assertOpen()
        return ensureMigrationController().migrate({ effectIds, signal: ownedSignal })
      })
    },
    getContributionSnapshot() {
      if (closed) return undefined
      return composition.getContributionSnapshot()
    },
    getEffectBridgeHandler: () => appEffectBridgeHandler,
    async refreshManagement(signal) {
      return startExclusiveOperation({
        signal,
        cancelReview: true,
        task: async (ownedSignal, epoch) => {
          await composition.refreshManagement(ownedSignal)
          if (!closed && epoch === actionEpoch && !ownedSignal.aborted) publish()
        },
      })
    },
    ...packageReview.actions,
    retryPlugin(pluginId) {
      return runMutation(() => composition.retryPlugin(pluginId))
    },
    enablePlugin(pluginId, signal) {
      return runMutation(() => composition.enablePlugin(pluginId, signal))
    },
    disablePlugin(pluginId) {
      return runMutation(() => composition.disablePlugin(pluginId))
    },
    setPermissionGrant(pluginId, permissionId, granted, signal) {
      return runMutation(() => composition.setPermissionGrant(
        pluginId,
        permissionId,
        granted,
        signal,
      ))
    },
    quarantinePlugin(pluginId) {
      return runMutation(() => composition.quarantinePlugin(pluginId))
    },
    revokePlugin(pluginId) {
      return runMutation(() => composition.revokePlugin(pluginId))
    },
    uninstallPlugin(pluginId) {
      return runMutation(() => composition.uninstallPlugin(pluginId))
    },
    clearDiagnostics(pluginId) {
      return startExclusiveOperation({
        cancelReview: true,
        task: async () => composition.clearDiagnostics(pluginId),
      })
    },
    continueWithReviewedNormalStartup() {
      return startExclusiveOperation({
        cancelReview: true,
        task: async () => {
          mutationEpoch++
          return composition.continueWithReviewedNormalStartup()
        },
      })
    },
    enterSafeMode() {
      assertOpen()
      mutationEpoch++
      actionEpoch++
      const review = clearReview()
      packageReview.resetInspectionStatus()
      publish()
      for (const operation of ownedOperations) operation.controller.abort('safe-mode')
      // This call flips the execution gate synchronously before any await.
      const safeMode = composition.enterSafeMode()
      return withOperationTransition(async () => {
        const pending = [...ownedOperations]
        for (const operation of pending) operation.controller.abort('safe-mode')
        await Promise.allSettled(pending.map((operation) => operation.promise))
        const cleanupFailures: unknown[] = []
        const inspectionIds = new Set<string>()
        if (review) inspectionIds.add(review.inspectionId)
        const projectedInspectionId = composition.getSnapshot().inspection?.inspectionId
        if (projectedInspectionId) inspectionIds.add(projectedInspectionId)
        for (const inspectionId of inspectionIds) {
          try {
            await composition.cancelInspection(inspectionId)
          } catch (cause) {
            cleanupFailures.push(cause)
          }
        }
        try {
          const changed = await safeMode
          throwCleanupFailures(cleanupFailures, 'Safe mode cleanup failed')
          return changed
        } catch (cause) {
          if (cleanupFailures.length > 0 && !cleanupFailures.includes(cause)) {
            throw new AggregateError(
              [cause, ...cleanupFailures],
              'Safe mode transition and cleanup failed',
            )
          }
          throw cause
        }
      })
    },
  }
  const owner: PluginAppControllerOwner = Object.freeze({
    controller: Object.freeze(controller),
    exportCompositionPort: exportPort,
    preflightDescriptorMigrationAction,
    close,
  })
  return owner
}
