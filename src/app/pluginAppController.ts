/** Persistent app-owned plugin root. React receives data; capabilities stay private. */

import { createPluginInstallController } from './pluginInstallController'
import { localPluginStorage, localPluginTrustPolicyStore } from './localPluginStorage'
import {
  createPluginRuntimeController,
  type PluginEffectApplyRequest,
  type PluginExportPreflightRequest,
} from './pluginRuntimeController'
import type { PluginRuntimeLifecycleObserver } from './pluginRuntimeLifecycleObserver'
import {
  createPluginActivationOwnerId,
  runPluginActivationBatch,
  type PluginSafetyStorage,
} from './pluginSafetyController'
import { createPluginTrustRegistry } from './pluginTrustRegistry'
import {
  PluginAppControllerError,
  type PluginAppController,
  type PluginAppControllerOwner,
  type PluginAppAcceptanceExportFacade,
  type PluginAppAcceptanceSession,
} from './pluginApp/contracts'
import { createPluginAppControllerOwner } from './pluginApp/controllerOwner'

export * from './pluginApp/contracts'
export { createPluginAppControllerOwner } from './pluginApp/controllerOwner'

function browserSafetyStorage(): PluginSafetyStorage {
  return Object.freeze({
    getItem: (key: string) => globalThis.localStorage.getItem(key),
    setItem: (key: string, value: string) => { globalThis.localStorage.setItem(key, value) },
    removeItem: (key: string) => { globalThis.localStorage.removeItem(key) },
  })
}

function createProductionPluginAppControllerOwner(
  lifecycleObserver?: PluginRuntimeLifecycleObserver,
): PluginAppControllerOwner {
  const safetyStorage = browserSafetyStorage()
  const activationRuntimeId = createPluginActivationOwnerId()
  let activationBatchSequence = 0
  return createPluginAppControllerOwner({
    safetyStorage,
    lifecycleObserver,
    createManagementController(sessionSafety) {
      const trustRegistry = createPluginTrustRegistry(localPluginTrustPolicyStore)
      return createPluginInstallController({
        storage: localPluginStorage,
        sessionSafety,
        trustPolicy: trustRegistry.policy,
        revokeBinding: trustRegistry.revokeBinding,
      })
    },
    createRuntimeController(activationBundleResolver, observer) {
      return createPluginRuntimeController({
        activationBundleResolver,
        lifecycleObserver: observer,
        runActivationBatch(pluginId, activate) {
          activationBatchSequence++
          return runPluginActivationBatch({
            storage: safetyStorage,
            ownerId: activationRuntimeId,
            batchId: `plugin-activation-${activationBatchSequence.toString(36)}-${pluginId.length.toString(36)}`,
            activate,
          })
        },
      })
    },
  })
}

interface PluginAppAcceptanceLease {
  readonly owner: PluginAppControllerOwner
}

let productionOwner: PluginAppControllerOwner | null = null
let productionClosePromise: Promise<void> | null = null
let acceptanceLease: PluginAppAcceptanceLease | null = null

function ownershipConflict(message: string): PluginAppControllerError {
  return new PluginAppControllerError('stale-operation', message)
}

/**
 * Creates one isolated, production-composed owner for the disposable browser gate.
 * The lease is deliberately separate from `productionOwner` and remains exclusive
 * until terminal cleanup settles, including a rejected cleanup.
 */
export function createPluginAppAcceptanceSession(
  lifecycleObserver: PluginRuntimeLifecycleObserver,
): PluginAppAcceptanceSession {
  if (productionOwner || productionClosePromise) {
    throw ownershipConflict('Plugin acceptance cannot run while production ownership exists')
  }
  if (acceptanceLease) {
    throw ownershipConflict('Plugin acceptance ownership already exists or is closing')
  }

  const owner = createProductionPluginAppControllerOwner(lifecycleObserver)
  const lease = Object.freeze({ owner })
  acceptanceLease = lease
  let terminalClosePromise: Promise<void> | null = null

  const exportFacade: PluginAppAcceptanceExportFacade = Object.freeze({
    getDeclarationCatalog(signal?: AbortSignal) {
      return owner.exportCompositionPort.getDeclarationCatalog(signal)
    },
    async preflightAndCloseExport(
      request: PluginExportPreflightRequest,
      signal?: AbortSignal,
    ) {
      const session = await owner.exportCompositionPort.preflightExport(request, signal)
      await session.close('issue77-acceptance-export-preflight-complete')
    },
    async applyAndCloseExport(
      preflight: PluginExportPreflightRequest,
      effect: PluginEffectApplyRequest,
      signal?: AbortSignal,
    ) {
      const session = await owner.exportCompositionPort.preflightExport(preflight, signal)
      try {
        return await session.apply(effect, signal)
      } finally {
        await session.close('issue77-acceptance-export-apply-complete')
      }
    },
  })

  const close = (reason: string): Promise<void> => {
    if (terminalClosePromise) return terminalClosePromise
    const completion = owner.close(reason).finally(() => {
      if (acceptanceLease === lease) acceptanceLease = null
    })
    terminalClosePromise = completion
    return completion
  }

  return Object.freeze({
    controller: owner.controller,
    exportFacade,
    close,
  })
}

/** App-private production accessor for export, migration, and terminal ownership. */
export function getPluginAppControllerOwner(): PluginAppControllerOwner {
  if (acceptanceLease) {
    throw ownershipConflict('Production plugin ownership cannot open during acceptance validation')
  }
  if (productionOwner) return productionOwner
  if (productionClosePromise) {
    throw ownershipConflict('Production plugin ownership is still closing')
  }
  productionOwner = createProductionPluginAppControllerOwner()
  return productionOwner
}

/** StrictMode-safe production accessor. Construction performs only the sentinel read. */
export function getPluginAppController(): PluginAppController {
  return getPluginAppControllerOwner().controller
}

/** Test/HMR-only terminal release; the next accessor creates a fresh root. */
export function disposePluginAppController(reason: string): Promise<void> {
  if (productionClosePromise) return productionClosePromise
  const retiring = productionOwner
  productionOwner = null
  if (!retiring) return Promise.resolve()
  const completion: Promise<void> = retiring.close(reason).finally(() => {
    if (productionClosePromise === completion) productionClosePromise = null
  })
  productionClosePromise = completion
  return completion
}
