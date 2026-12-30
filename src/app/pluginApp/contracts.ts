import type { PluginVideoEffectContributionSnapshot } from '../../domain/pluginVideoEffectStagePlan'
import type { PluginEffectBridgeHandler } from '../../workers/plugin-effect-bridge-protocol'
import type {
  PluginCompositionActionSnapshot,
  PluginCompositionControllerDependencies,
  PluginCompositionInspection,
  PluginCompositionInstalledPackage,
  PluginCompositionSnapshot,
} from '../pluginCompositionController'
import type {
  PluginDeclarationCatalogSnapshot,
  PluginInspectionTrustState,
} from '../pluginInstallController'
import type {
  PluginDescriptorMigrationActionPreflightRequest,
  PluginDescriptorMigrationActionSession,
  PluginEffectApplyRequest,
  PluginEffectApplyResult,
  PluginExportPreflightRequest,
  PluginExportSession,
} from '../pluginRuntimeController'
import type { PluginRuntimeLifecycleObserver } from '../pluginRuntimeLifecycleObserver'
import type { PluginDiagnosticCode } from '../pluginTrustRegistry'
import type {
  PluginAppAddEffectRequest,
  PluginAppEditorMutationResult,
  PluginAppEditorSnapshot,
  PluginAppSetParameterRequest,
  PluginEditorControllerFactory,
} from '../pluginEditorController'
import type { PluginDescriptorMigrationResult } from '../pluginDescriptorMigrationController'

export type PluginAppControllerErrorCode =
  | 'aborted'
  | 'closed'
  | 'file-invalid'
  | 'file-too-large'
  | 'review-expired'
  | 'review-invalid'
  | 'stale-operation'

export class PluginAppControllerError extends Error {
  readonly code: PluginAppControllerErrorCode

  constructor(code: PluginAppControllerErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PluginAppControllerError'
    this.code = code
  }
}

export interface PluginAppFile {
  readonly size: number
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface PluginAppActionView {
  readonly available: boolean
  readonly disabledReason: string | null
  readonly pending: boolean
  readonly error: string | null
}

export interface PluginAppManagerActionsView {
  readonly retry: PluginAppActionView
  readonly enable: PluginAppActionView
  readonly disable: PluginAppActionView
  readonly uninstall: PluginAppActionView
  readonly clearDiagnostics: PluginAppActionView
}

export interface PluginAppDiagnosticView {
  readonly id: string
  readonly level: 'info' | 'warning' | 'error'
  readonly code: PluginDiagnosticCode
  readonly message: string
  readonly occurredAtLabel: string
}

export interface PluginAppInstalledPackageView {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly signerFingerprint: string
  readonly packageDigest: string
  readonly status: PluginCompositionInstalledPackage['status']
  readonly statusDetail: string
  readonly permissionNames: readonly string[]
  readonly contributionNames: readonly string[]
  readonly diagnostics: readonly PluginAppDiagnosticView[]
  readonly actions: PluginAppManagerActionsView
}

export interface PluginAppPermissionView {
  readonly id: string
  readonly name: string
  readonly selectedVersion: string | null
  readonly detail: string
  readonly required: boolean
  readonly available: boolean
  readonly grantable: boolean
  readonly grantState: PluginCompositionInspection['permissions'][number]['grantChange']
  readonly unavailableReason: string | null
}

export interface PluginAppPackageReviewView {
  readonly reviewToken: string
  readonly id: string
  readonly name: string
  readonly version: string
  readonly installedVersion: string | null
  readonly versionChange:
    | 'new-install'
    | 'reinstall'
    | 'update'
    | 'downgrade'
    | 'same-version-replacement'
  readonly signerFingerprint: string
  readonly packageDigest: string
  readonly signatureState: 'valid'
  readonly trustState: PluginInspectionTrustState
  readonly compatibilityState: 'compatible' | 'incompatible'
  readonly compatibilityReasons: readonly string[]
  readonly permissions: readonly PluginAppPermissionView[]
  readonly contributionNames: readonly string[]
  readonly memoryLimitMiB: number
  readonly failurePolicy: string
}

export interface PluginAppInstallDecision {
  readonly reviewToken: string
  readonly trustSigner: boolean
  readonly grantedPermissionIds: readonly string[]
  readonly confirmDowngrade: boolean
  readonly confirmSameVersionReplacement: boolean
}

export interface PluginAppContributionView {
  readonly effectType: string
  readonly pluginId: string
  readonly pluginName: string
  readonly pluginVersion: string
  readonly contributionName: string
  readonly status: PluginCompositionInstalledPackage['status']
  readonly detail: string
  readonly parameters: readonly PluginAppParameterDeclarationView[]
  readonly selectAction: PluginAppActionView
}

export type PluginAppParameterDeclarationView =
  | {
    readonly key: string
    readonly name: string
    readonly kind: 'number'
    readonly default: number
    readonly min: number
    readonly max: number
    readonly step: number
    readonly animatable: boolean
  }
  | {
    readonly key: string
    readonly name: string
    readonly kind: 'boolean'
    readonly default: boolean
  }
  | {
    readonly key: string
    readonly name: string
    readonly kind: 'enum'
    readonly default: string
    readonly options: readonly {
      readonly value: string
      readonly name: string
    }[]
  }

export type PluginAppInspectionPhase =
  | 'idle'
  | 'reading'
  | 'inspecting'
  | 'review'
  | 'installing'
  | 'error'

export interface PluginAppSnapshot {
  readonly startup: PluginCompositionSnapshot['startup']
  readonly startupActions: {
    readonly enterSafeMode: PluginAppActionView
    readonly continueReviewedNormal: PluginAppActionView
  }
  readonly managementPhase: PluginCompositionSnapshot['managementPhase']
  readonly managementDetail: string
  readonly catalogGeneration: number | null
  readonly installedPackages: readonly PluginAppInstalledPackageView[]
  readonly contributions: readonly PluginAppContributionView[]
  readonly review: PluginAppPackageReviewView | null
  readonly inspectionPhase: PluginAppInspectionPhase
  readonly inspectionDetail: string
  readonly action: PluginCompositionActionSnapshot
}

export interface PluginExportCompositionPort {
  getDeclarationCatalog(signal?: AbortSignal): Promise<PluginDeclarationCatalogSnapshot>
  preflightExport(
    request: PluginExportPreflightRequest,
    signal?: AbortSignal,
  ): Promise<PluginExportSession>
}

export interface PluginAppController {
  getSnapshot(): PluginAppSnapshot
  subscribe(listener: (snapshot: PluginAppSnapshot) => void): () => void
  getEditorSnapshot(): PluginAppEditorSnapshot
  subscribeEditor(listener: (snapshot: PluginAppEditorSnapshot) => void): () => void
  addPluginEffect(request: PluginAppAddEffectRequest): PluginAppEditorMutationResult
  setPluginEffectParameter(request: PluginAppSetParameterRequest): PluginAppEditorMutationResult
  migratePluginEffects(
    effectIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<PluginDescriptorMigrationResult>
  getContributionSnapshot(): PluginVideoEffectContributionSnapshot | undefined
  getEffectBridgeHandler(): PluginEffectBridgeHandler
  refreshManagement(signal?: AbortSignal): Promise<void>
  inspectFile(file: PluginAppFile, signal?: AbortSignal): Promise<PluginAppPackageReviewView>
  cancelInspection(reviewToken?: string): Promise<boolean>
  installPlugin(decision: PluginAppInstallDecision): Promise<void>
  retryPlugin(pluginId: string): Promise<void>
  enablePlugin(pluginId: string, signal: AbortSignal): Promise<void>
  disablePlugin(pluginId: string): Promise<void>
  setPermissionGrant(
    pluginId: string,
    permissionId: string,
    granted: boolean,
    signal: AbortSignal,
  ): Promise<void>
  quarantinePlugin(pluginId: string): Promise<void>
  revokePlugin(pluginId: string): Promise<void>
  uninstallPlugin(pluginId: string): Promise<boolean>
  clearDiagnostics(pluginId: string): Promise<boolean>
  continueWithReviewedNormalStartup(): Promise<boolean>
  enterSafeMode(): Promise<boolean>
}

/** App-private owner surface. React receives only `controller`. */
export interface PluginAppControllerOwner {
  readonly controller: PluginAppController
  readonly exportCompositionPort: PluginExportCompositionPort
  preflightDescriptorMigrationAction(
    request: PluginDescriptorMigrationActionPreflightRequest,
    signal?: AbortSignal,
  ): Promise<PluginDescriptorMigrationActionSession>
  close(reason: string): Promise<void>
}

/** Data-only export operations exposed to the disposable Issue #77 gate. */
export interface PluginAppAcceptanceExportFacade {
  getDeclarationCatalog(signal?: AbortSignal): Promise<PluginDeclarationCatalogSnapshot>
  preflightAndCloseExport(
    request: PluginExportPreflightRequest,
    signal?: AbortSignal,
  ): Promise<void>
  applyAndCloseExport(
    preflight: PluginExportPreflightRequest,
    effect: PluginEffectApplyRequest,
    signal?: AbortSignal,
  ): Promise<PluginEffectApplyResult>
}

/** Exclusive dev-gate lease. It never exposes the app-private owner or sessions. */
export interface PluginAppAcceptanceSession {
  readonly controller: PluginAppController
  readonly exportFacade: PluginAppAcceptanceExportFacade
  close(reason: string): Promise<void>
}

export interface PluginAppControllerDependencies
  extends PluginCompositionControllerDependencies {
  readonly createReviewToken?: () => string
  readonly lifecycleObserver?: PluginRuntimeLifecycleObserver
  readonly createEditorController?: PluginEditorControllerFactory
}
