import { bytesToHex } from '../../domain/bytes'
import type {
  PluginCompositionInspection,
  PluginCompositionController,
} from '../pluginCompositionController'
import {
  PluginInstallControllerError,
  type CommitPluginInstallationOptions,
} from '../pluginInstallController'
import { PLUGIN_PACKAGE_LIMITS } from '../pluginPackage'
import { boundedDetail } from '../pluginControllerShared'
import {
  PluginAppControllerError,
  type PluginAppPackageReviewView,
  type PluginAppInspectionPhase,
  type PluginAppController,
} from './contracts'
import { reviewView } from './pluginSnapshot'

interface RetainedReview {
  readonly token: string
  readonly inspectionId: string
  readonly consentFingerprint: string
  readonly actionEpoch: number
  readonly inspection: PluginCompositionInspection
  readonly view: PluginAppPackageReviewView
}

function consentFingerprint(view: PluginAppPackageReviewView): string {
  return JSON.stringify({
    id: view.id,
    name: view.name,
    version: view.version,
    installedVersion: view.installedVersion,
    versionChange: view.versionChange,
    signerFingerprint: view.signerFingerprint,
    packageDigest: view.packageDigest,
    signatureState: view.signatureState,
    trustState: view.trustState,
    compatibilityState: view.compatibilityState,
    compatibilityReasons: view.compatibilityReasons,
    permissions: view.permissions,
    contributionNames: view.contributionNames,
    memoryLimitMiB: view.memoryLimitMiB,
    failurePolicy: view.failurePolicy,
  })
}

function inspectionFailureDetail(cause: unknown): string {
  if (cause instanceof PluginAppControllerError) return cause.message
  if (cause instanceof PluginInstallControllerError) {
    switch (cause.code) {
      case 'aborted': return 'Package inspection was cancelled.'
      case 'revoked': return 'The package signer, digest, or plugin binding is revoked.'
      case 'package-invalid': return 'The selected file is not a valid supported plugin package.'
      default: return 'Package inspection could not finish safely.'
    }
  }
  return 'Package inspection failed without exposing internal details.'
}

function defaultReviewToken(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  if (!globalThis.crypto?.getRandomValues) {
    throw new PluginAppControllerError('review-invalid', 'Secure review tokens are unavailable')
  }
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return `plugin-review-${bytesToHex(bytes)}`
}

export interface ExclusiveOperation<T> {
  readonly signal?: AbortSignal
  readonly cancelReview: boolean
  readonly task: (signal: AbortSignal, epoch: number) => Promise<T>
}

interface PackageReviewDependencies {
  composition: PluginCompositionController
  createReviewToken?: () => string
  assertOpen(): void
  isCurrent(epoch: number): boolean
  beginInstallation(): void
  publish(): void
  startExclusiveOperation<T>(options: ExclusiveOperation<T>): Promise<T>
}

/** One inspection and its consent token belong to one app controller. */
export function createPackageReviewFlow({
  composition,
  createReviewToken = defaultReviewToken,
  assertOpen,
  isCurrent,
  beginInstallation,
  publish,
  startExclusiveOperation,
}: PackageReviewDependencies) {
  let reviewEpoch = 0
  let retainedReview: RetainedReview | null = null
  let inspectionPhase: PluginAppInspectionPhase = 'idle'
  let inspectionDetail = ''
  const ownedInspectionIds = new Set<string>()

  const clearReview = (): RetainedReview | null => {
    const previous = retainedReview
    retainedReview = null
    return previous
  }

  const mintReviewToken = (): string => {
    if (reviewEpoch >= Number.MAX_SAFE_INTEGER) {
      throw new PluginAppControllerError('review-invalid', 'Package review token capacity is exhausted')
    }
    const entropy = createReviewToken()
    if (
      typeof entropy !== 'string'
      || entropy.length < 1
      || entropy.length > 192
      || !/^[A-Za-z0-9._~-]+$/u.test(entropy)
    ) throw new PluginAppControllerError('review-invalid', 'A package review token could not be created')
    const nextEpoch = reviewEpoch + 1
    const token = `plugin-review-${nextEpoch.toString(36)}-${entropy}`
    if (token.length > 256) {
      throw new PluginAppControllerError('review-invalid', 'A package review token could not be created')
    }
    reviewEpoch = nextEpoch
    return token
  }

  const actions: Pick<PluginAppController, 'inspectFile' | 'cancelInspection' | 'installPlugin'> = {
    async inspectFile(file, signal) {
      return startExclusiveOperation({
        signal,
        cancelReview: true,
        task: async (ownedSignal, epoch) => {
          let bytes: Uint8Array | null = null
          let inspectedId: string | null = null
          let inspectionRetained = false
          inspectionPhase = 'reading'
          publish()
          try {
            if (!Number.isSafeInteger(file.size) || file.size < 0) {
              throw new PluginAppControllerError(
                'file-invalid',
                'The selected file has an invalid byte length.',
              )
            }
            if (file.size > PLUGIN_PACKAGE_LIMITS.maxArchiveBytes) {
              throw new PluginAppControllerError(
                'file-too-large',
                `Plugin packages must not exceed ${PLUGIN_PACKAGE_LIMITS.maxArchiveBytes} bytes.`,
              )
            }
            if (ownedSignal.aborted) {
              throw new PluginAppControllerError('aborted', 'Package inspection was cancelled')
            }
            const buffer = await file.arrayBuffer()
            if (!(buffer instanceof ArrayBuffer)) {
              throw new PluginAppControllerError('file-invalid', 'The selected file could not be read safely.')
            }
            bytes = new Uint8Array(buffer)
            if (buffer.byteLength !== file.size
              || buffer.byteLength > PLUGIN_PACKAGE_LIMITS.maxArchiveBytes) {
              throw new PluginAppControllerError(
                'file-invalid',
                'The selected file changed while it was being read.',
              )
            }
            if (!isCurrent(epoch) || ownedSignal.aborted) {
              throw new PluginAppControllerError('stale-operation', 'Package inspection was superseded')
            }
            inspectionPhase = 'inspecting'
            publish()
            const inspected = await composition.inspectPackage(bytes, ownedSignal)
            inspectedId = inspected.inspectionId
            ownedInspectionIds.add(inspectedId)
            if (!isCurrent(epoch) || ownedSignal.aborted) {
              throw new PluginAppControllerError('stale-operation', 'Package inspection was superseded')
            }
            const token = mintReviewToken()
            const view = reviewView(token, inspected)
            retainedReview = Object.freeze({
              token,
              inspectionId: inspected.inspectionId,
              consentFingerprint: consentFingerprint(view),
              actionEpoch: epoch,
              inspection: inspected,
              view,
            })
            inspectionRetained = true
            inspectionPhase = 'review'
            inspectionDetail = ''
            publish()
            return view
          } catch (cause) {
            if (isCurrent(epoch) && inspectionPhase !== 'review') {
              inspectionPhase = cause instanceof PluginAppControllerError
                && (cause.code === 'aborted' || cause.code === 'stale-operation')
                ? 'idle'
                : 'error'
              inspectionDetail = inspectionPhase === 'error'
                ? boundedDetail(inspectionFailureDetail(cause))
                : ''
              publish()
            }
            throw cause
          } finally {
            if (bytes?.byteLength) bytes.fill(0)
            if (inspectedId !== null && !inspectionRetained) {
              await composition.cancelInspection(inspectedId)
              ownedInspectionIds.delete(inspectedId)
            }
          }
        },
      })
    },
    async cancelInspection(reviewToken) {
      assertOpen()
      const current = retainedReview
      if (reviewToken !== undefined && current?.token !== reviewToken) return false
      const hadInspection = current !== null || composition.getSnapshot().inspection !== null
      await startExclusiveOperation({
        cancelReview: true,
        task: async () => {},
      })
      return hadInspection
    },
    async installPlugin(decision) {
      assertOpen()
      const current = retainedReview
      if (!current || decision.reviewToken !== current.token) {
        throw new PluginAppControllerError('review-expired', 'Package review expired; inspect it again')
      }
      if (!isCurrent(current.actionEpoch)
        || consentFingerprint(current.view) !== current.consentFingerprint) {
        throw new PluginAppControllerError('review-expired', 'Package review changed; inspect it again')
      }
      const latestInspection = composition.getSnapshot().inspection
      if (!latestInspection || latestInspection.inspectionId !== current.inspectionId
        || consentFingerprint(reviewView(current.token, latestInspection)) !== current.consentFingerprint) {
        throw new PluginAppControllerError('review-expired', 'Package review changed; inspect it again')
      }
      beginInstallation()
      clearReview()
      inspectionPhase = 'installing'
      inspectionDetail = ''
      publish()
      let permissionDecisions: CommitPluginInstallationOptions['permissionDecisions']
      try {
        const grantedIds = decision.grantedPermissionIds
        const uniqueIds = new Set(grantedIds)
        if (uniqueIds.size !== grantedIds.length) {
          throw new PluginAppControllerError('review-invalid', 'Granted capability ids must be unique')
        }
        const decisionIds = new Set(current.inspection.permissions.filter((permission) => (
          permission.decisionRequired
          && permission.status === 'available'
          && permission.selectedVersion !== null
        )).map((permission) => permission.id))
        if (grantedIds.some((id) => !decisionIds.has(id))) {
          throw new PluginAppControllerError(
            'review-invalid',
            'Only capabilities requiring a current decision can be granted',
          )
        }
        if (decision.trustSigner !== current.inspection.trustDecisionRequired
          || decision.confirmDowngrade !== (current.inspection.change === 'downgrade')
          || decision.confirmSameVersionReplacement
            !== (current.inspection.change === 'same-version-replacement')) {
          throw new PluginAppControllerError(
            'review-invalid',
            'The installation decisions do not match the current package review',
          )
        }
        permissionDecisions = Object.freeze(current.inspection.permissions
          .filter((permission) => permission.decisionRequired)
          .map((permission) => Object.freeze({
            id: permission.id,
            granted: uniqueIds.has(permission.id),
          })))
      } catch (cause) {
        inspectionPhase = 'error'
        inspectionDetail = 'The package review is no longer usable; inspect the package again.'
        publish()
        try {
          await composition.cancelInspection(current.inspectionId)
          ownedInspectionIds.delete(current.inspectionId)
        } catch (cleanupCause) {
          throw new AggregateError(
            [cause, cleanupCause],
            'Package review validation and cleanup both failed',
          )
        }
        throw cause
      }
      try {
        await startExclusiveOperation({
          cancelReview: false,
          task: async () => composition.commitInstallation(current.inspectionId, Object.freeze({
            trustSigner: decision.trustSigner,
            confirmDowngrade: decision.confirmDowngrade,
            confirmSameVersionReplacement: decision.confirmSameVersionReplacement,
            enableAfterInstall: true,
            permissionDecisions: Object.freeze(permissionDecisions),
          })),
        })
        ownedInspectionIds.delete(current.inspectionId)
        inspectionPhase = 'idle'
        publish()
      } catch (cause) {
        inspectionPhase = 'error'
        inspectionDetail = 'Plugin installation did not complete; inspect the package again.'
        publish()
        try {
          await composition.cancelInspection(current.inspectionId)
          ownedInspectionIds.delete(current.inspectionId)
        } catch (cleanupCause) {
          throw new AggregateError(
            [cause, cleanupCause],
            'Plugin installation and inspection cleanup both failed',
          )
        }
        throw cause
      }
    },
  }

  return {
    actions,
    ownedInspectionIds,
    clearReview,
    resetInspectionStatus() {
      inspectionPhase = 'idle'
      inspectionDetail = ''
    },
    get currentInspectionId() { return retainedReview?.inspectionId },
    get review() { return retainedReview?.view ?? null },
    get inspectionPhase() { return inspectionPhase },
    get inspectionDetail() { return inspectionDetail },
  }
}
