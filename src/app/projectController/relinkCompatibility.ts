import type { PortableAssetDescriptor } from '../../domain/projectFile'
import type {
  MediaCompatibilityItem,
  MediaCompatibilityReport,
  MediaCompatibilityStatus,
} from '../../domain/mediaCompatibility'
import { errorMessage } from '../../domain/errors'
import { useMediaStore } from '../../state/mediaStore'
import { checkingCompatibilityItem } from '../mediaCompatibilityItems'

export function compatibilityFailureReport(
  fileName: string,
  cause: unknown,
): MediaCompatibilityReport {
  return {
    status: 'error',
    container: null,
    durationMicroseconds: null,
    tracks: [],
    reason: 'decode-failed',
    detail: `Could not check "${fileName}": ${errorMessage(cause)}`,
  }
}

export function compatibilityItemForDescriptor(
  descriptor: PortableAssetDescriptor,
  requestId: string,
  status: MediaCompatibilityStatus,
  report: MediaCompatibilityReport | null,
): MediaCompatibilityItem {
  return {
    id: descriptor.id,
    requestId,
    fileName: descriptor.fileName,
    declaredMimeType: descriptor.mimeType,
    size: descriptor.size,
    lastModified: descriptor.lastModified,
    status,
    report,
  }
}

export function checkingItemForDescriptor(
  descriptor: PortableAssetDescriptor,
  requestId: string,
): MediaCompatibilityItem {
  return checkingCompatibilityItem(descriptor.id, requestId, {
    name: descriptor.fileName,
    type: descriptor.mimeType,
    size: descriptor.size,
    lastModified: descriptor.lastModified,
  })
}

export function temporaryProbeId(requestId: string): string {
  return `probe_${requestId}`
}

/**
 * Roll back only the descriptor-backed check generation that still owns this
 * offline row. A preserved settled report remains actionable after a cancelled
 * or rejected relink; otherwise the transient Checking row is simply removed.
 */
export function rollbackDescriptorCompatibility(
  id: string,
  requestId: string,
): boolean {
  const media = useMediaStore.getState()
  const current = media.compatibility.get(id)
  if (
    !current
    || current.requestId !== requestId
    || current.status !== 'checking'
  ) return false

  if (
    media.descriptors.has(id)
    && !media.assets.has(id)
    && current.report
    && current.report.status !== 'ready'
  ) {
    return media.setCompatibility(
      id,
      requestId,
      current.report.status,
      current.report,
    )
  }
  return media.removeCompatibility(id, requestId)
}
