import type {
  PluginCompositionActionKind,
  PluginCompositionActionSnapshot,
  PluginCompositionInspection,
  PluginCompositionInstalledPackage,
  PluginCompositionSnapshot,
  PluginCompositionController,
} from '../pluginCompositionController'
import type { PluginDiagnosticCode } from '../pluginTrustRegistry'
import { boundedDetail } from '../pluginControllerShared'
import type {
  PluginAppActionView,
  PluginAppDiagnosticView,
  PluginAppInstalledPackageView,
  PluginAppPackageReviewView,
  PluginAppSnapshot,
} from './contracts'

const FAILURE_POLICY = 'Preview bypasses a failed effect with a warning. Export stops unless you review a one-time bypass.'

function permissionCopy(id: string): { readonly name: string; readonly detail: string } {
  if (id === 'myrelith.effect.video-frame.rgba8') {
    return Object.freeze({
      name: 'Video frame pixels',
      detail: 'Allows this effect to read and replace only its enabled RGBA8 video layer.',
    })
  }
  return Object.freeze({
    name: 'Unsupported capability',
    detail: 'This capability is not supported by this version of Myrelith.',
  })
}

const DIAGNOSTIC_COPY: Readonly<Record<PluginDiagnosticCode, {
  readonly level: PluginAppDiagnosticView['level']
  readonly message: string
}>> = Object.freeze({
  'manifest-invalid': Object.freeze({ level: 'error', message: 'The installed manifest is invalid.' }),
  'signature-invalid': Object.freeze({ level: 'error', message: 'The package signature is invalid.' }),
  untrusted: Object.freeze({ level: 'warning', message: 'This signer is not trusted for the plugin ID.' }),
  'permission-denied': Object.freeze({ level: 'warning', message: 'A required capability was not granted.' }),
  'incompatible-api': Object.freeze({ level: 'warning', message: 'The plugin API is incompatible with this Myrelith version.' }),
  'capability-unavailable': Object.freeze({ level: 'warning', message: 'A requested capability is unavailable.' }),
  revoked: Object.freeze({ level: 'error', message: 'The signer, package, or plugin binding is revoked.' }),
  'wasm-policy-rejected': Object.freeze({ level: 'error', message: 'The WebAssembly module failed the host byte policy.' }),
  timeout: Object.freeze({ level: 'warning', message: 'Plugin work exceeded its host deadline.' }),
  crash: Object.freeze({ level: 'error', message: 'The isolated plugin runtime stopped unexpectedly.' }),
  'bad-response': Object.freeze({ level: 'error', message: 'The isolated plugin runtime returned an invalid response.' }),
  'disabled-safe-mode': Object.freeze({ level: 'info', message: 'Plugin execution is disabled in safe mode.' }),
  'package-invalid': Object.freeze({ level: 'error', message: 'The installed package could not be verified.' }),
  'storage-failed': Object.freeze({ level: 'error', message: 'The local plugin registry operation failed.' }),
})

function occurredAtLabel(value: number): string {
  if (!Number.isFinite(value) || value < 0) return 'Unknown local time'
  try {
    return new Date(value).toISOString()
  } catch {
    return 'Unknown local time'
  }
}

function versionChange(
  inspection: PluginCompositionInspection,
): PluginAppPackageReviewView['versionChange'] {
  switch (inspection.change) {
    case 'new-install': return 'new-install'
    case 'upgrade': return 'update'
    case 'downgrade': return 'downgrade'
    case 'same-version-replacement': return 'same-version-replacement'
    case 'same-package': return 'reinstall'
  }
}

function actionView(options: {
  readonly available: boolean
  readonly unavailableReason: string | null
  readonly kind: PluginCompositionActionKind
  readonly pluginId: string
  readonly action: PluginCompositionActionSnapshot
}): PluginAppActionView {
  const matches = options.action.pluginId === options.pluginId && options.action.kind === options.kind
  return Object.freeze({
    available: options.available,
    disabledReason: options.available ? null : options.unavailableReason,
    pending: matches && options.action.phase === 'pending',
    error: matches && options.action.phase === 'failed' ? boundedDetail(options.action.detail) : null,
  })
}

function packageView(
  source: PluginCompositionInstalledPackage,
  startupMode: PluginCompositionSnapshot['startup']['mode'],
  action: PluginCompositionActionSnapshot,
): PluginAppInstalledPackageView {
  const status = startupMode === 'safe-mode' ? 'safe-mode' : source.status
  const ready = status === 'ready'
  const disabled = status === 'disabled'
  const actionReason = action.phase === 'pending'
    ? 'Another plugin action is still finishing.'
    : 'This action is unavailable for the current package status.'
  return Object.freeze({
    id: source.pluginId,
    name: source.name,
    version: source.installedVersion,
    signerFingerprint: source.signerFingerprint,
    packageDigest: source.packageDigest,
    status,
    statusDetail: startupMode === 'safe-mode'
      ? 'Plugin execution is disabled for this editor session.'
      : boundedDetail(source.detail),
    permissionNames: Object.freeze(source.selectedCapabilities.map((capability) => (
      `${permissionCopy(capability.id).name} v${capability.version}`
    ))),
    contributionNames: Object.freeze([...source.contributionNames]),
    diagnostics: Object.freeze(source.diagnostics.map((diagnostic, index) => {
      const copy = DIAGNOSTIC_COPY[diagnostic.code as PluginDiagnosticCode]
        ?? Object.freeze({ level: 'error' as const, message: 'A local plugin failure was recorded.' })
      return Object.freeze({
        id: `${source.pluginId}:${diagnostic.occurredAt}:${index}`,
        level: copy.level,
        code: diagnostic.code as PluginDiagnosticCode,
        message: copy.message,
        occurredAtLabel: occurredAtLabel(diagnostic.occurredAt),
      })
    })),
    actions: Object.freeze({
      retry: actionView({
        available: status !== 'revoked' && status !== 'safe-mode',
        unavailableReason: actionReason,
        kind: 'retry',
        pluginId: source.pluginId,
        action,
      }),
      enable: actionView({
        available: disabled,
        unavailableReason: actionReason,
        kind: 'enable',
        pluginId: source.pluginId,
        action,
      }),
      disable: actionView({
        available: ready,
        unavailableReason: actionReason,
        kind: 'disable',
        pluginId: source.pluginId,
        action,
      }),
      uninstall: actionView({
        available: true,
        unavailableReason: null,
        kind: 'uninstall',
        pluginId: source.pluginId,
        action,
      }),
      clearDiagnostics: actionView({
        available: source.diagnostics.length > 0,
        unavailableReason: source.diagnostics.length > 0 ? null : 'No diagnostics are stored.',
        kind: 'clear-diagnostics',
        pluginId: source.pluginId,
        action,
      }),
    }),
  })
}

export function reviewView(
  token: string,
  inspection: PluginCompositionInspection,
): PluginAppPackageReviewView {
  return Object.freeze({
    reviewToken: token,
    id: inspection.pluginId,
    name: inspection.name,
    version: inspection.version,
    installedVersion: inspection.installedVersion,
    versionChange: versionChange(inspection),
    signerFingerprint: inspection.signerFingerprint,
    packageDigest: inspection.packageDigest,
    signatureState: 'valid',
    trustState: inspection.trustState,
    compatibilityState: inspection.compatibility.status === 'compatible'
      ? 'compatible'
      : 'incompatible',
    compatibilityReasons: Object.freeze(inspection.compatibility.reasons.map(boundedDetail)),
    permissions: Object.freeze(inspection.permissions.map((permission) => {
      const copy = permissionCopy(permission.id)
      const available = permission.status === 'available' && permission.selectedVersion !== null
      return Object.freeze({
        id: permission.id,
        name: copy.name,
        selectedVersion: permission.selectedVersion === null
          ? null
          : String(permission.selectedVersion),
        detail: copy.detail,
        required: permission.required,
        available,
        grantable: available && permission.decisionRequired,
        grantState: permission.grantChange,
        unavailableReason: available
          ? null
          : 'This capability is unavailable in the current host.',
      })
    })),
    contributionNames: Object.freeze([...inspection.contributionNames]),
    memoryLimitMiB: inspection.memoryMaximumPages / 16,
    failurePolicy: FAILURE_POLICY,
  })
}

export function createSnapshotReader(
  composition: PluginCompositionController,
  inspection: Pick<PluginAppSnapshot, 'review' | 'inspectionPhase' | 'inspectionDetail'>,
) {
  const stableActionView = Object.freeze({
    available: true,
    disabledReason: null,
    pending: false,
    error: null,
  })

  return (): PluginAppSnapshot => {
    const source = composition.getSnapshot()
    const startupMode = source.startup.mode
    const contributions = source.contributionSnapshot?.declarations.map((declaration) => {
      const status = startupMode === 'safe-mode' ? 'safe-mode' : declaration.availability
      return Object.freeze({
        effectType: declaration.effectType,
        pluginId: declaration.pluginId,
        pluginName: source.installedPackages.find(
          (item) => item.pluginId === declaration.pluginId,
        )?.name ?? declaration.pluginId,
        pluginVersion: declaration.pluginVersion,
        contributionName: declaration.contributionName,
        status,
        detail: startupMode === 'safe-mode'
          ? 'Plugin execution is disabled for this editor session.'
          : boundedDetail(declaration.detail),
        parameters: Object.freeze(declaration.parameters.map((parameter) => (
          parameter.kind === 'enum'
            ? Object.freeze({
                ...parameter,
                options: Object.freeze(parameter.options.map((option) => Object.freeze({
                  value: option.value,
                  name: option.name,
                }))),
              })
            : Object.freeze({ ...parameter })
        ))),
        selectAction: status === 'ready'
          ? stableActionView
          : Object.freeze({
              available: false,
              disabledReason: boundedDetail(declaration.detail),
              pending: false,
              error: null,
            }),
      })
    }) ?? []
    return Object.freeze({
      startup: Object.freeze({ ...source.startup }),
      startupActions: Object.freeze({
        enterSafeMode: Object.freeze({
          available: startupMode !== 'safe-mode',
          disabledReason: startupMode === 'safe-mode' ? 'Safe mode is already active.' : null,
          pending: source.action.kind === 'safe-mode' && source.action.phase === 'pending',
          error: source.action.kind === 'safe-mode' && source.action.phase === 'failed'
            ? boundedDetail(source.action.detail)
            : null,
        }),
        continueReviewedNormal: Object.freeze({
          available: startupMode === 'review-required',
          disabledReason: startupMode === 'review-required'
            ? null
            : 'Reviewed normal startup is available only after an interrupted activation.',
          pending: false,
          error: null,
        }),
      }),
      managementPhase: source.managementPhase,
      managementDetail: boundedDetail(source.managementDetail),
      catalogGeneration: source.catalogGeneration,
      installedPackages: Object.freeze(source.installedPackages.map((item) => (
        packageView(item, startupMode, source.action)
      ))),
      contributions: Object.freeze(contributions),
      review: inspection.review,
      inspectionPhase: inspection.inspectionPhase,
      inspectionDetail: inspection.inspectionDetail,
      action: Object.freeze({ ...source.action }),
    })
  }
}
