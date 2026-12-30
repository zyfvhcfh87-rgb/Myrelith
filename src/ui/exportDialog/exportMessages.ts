import type { PluginEffectIssueView } from '../plugins/pluginUiTypes'
import type { PluginPreparedExportSnapshot } from './exportModules'

export function blockerIssues(snapshot: PluginPreparedExportSnapshot): readonly PluginEffectIssueView[] {
  if (snapshot.status !== 'blocked') return []
  return snapshot.attempt.blockers.map((blocker) => {
    const effect = snapshot.attempt.effects.find((candidate) => candidate.key === blocker.key)
    return {
      effectInstanceId: blocker.descriptorId,
      effectLabel: effect?.effectType ?? blocker.descriptorId,
      pluginId: blocker.pluginId ?? 'unknown-plugin',
      pluginName: blocker.pluginId ?? 'Unknown plugin',
      pluginVersion: effect?.pluginVersion ?? null,
      packageDigest: effect?.packageDigest ?? null,
      status: blocker.status as PluginEffectIssueView['status'],
      reason: blocker.reason,
      blocksExport: true,
    }
  })
}

export function errorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim() !== '') {
    return cause.message
  }
  return 'Export failed. Please try again.'
}

export function resultLabel(result: {
  readonly label?: string
  readonly completion?: 'complete' | 'partial'
  readonly profile?: { readonly container: string }
}): string {
  if (result.label) {
    return result.completion === 'partial' ? `${result.label} (partial)` : result.label
  }
  if (result.profile?.container === 'webm') return 'WebM'
  if (result.profile?.container === 'mp4') return 'MP4'
  return 'Export'
}

export function directFileFailureMessage(cause: unknown): string {
  const message = errorMessage(cause)
  if (/selected file may be incomplete/i.test(message)) {
    return message
  }
  return `${message} No partial video was kept; the selected file may remain empty.`
}
