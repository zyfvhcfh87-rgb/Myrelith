import type { PortableAssetDescriptor } from '../../domain/projectFile'
import type { MediaAsset } from '../../domain/schema'
import { errorMessage } from '../../domain/errors'
import { useProjectSessionStore } from '../../state/projectSessionStore'
import { inspectionCandidateForDescriptor } from '../projectMediaMatching'
import { isMediaProbeCancellation } from '../../pipeline/mediaProbeCancellation'
import type { LocalMediaFileHandle, LocalMediaPermission } from '../localMediaHandles'
import { readFileAtRelativePath, type CollectMediaDirectoryHandle } from '../collectMediaArchive'
import type { CollectMediaManifest } from '../../domain/collectMedia'
import { fingerprintLocalMediaSource } from '../sourceFingerprint'
import type { ProjectControllerDeps } from './contracts'
import { rootSequence } from '../../domain/projectSequences'
import { compatibilityFailureReport, compatibilityItemForDescriptor } from './relinkCompatibility'
import {
  type PendingResume,
  resumeSummary,
  pendingIsCurrent,
  adoptPendingCandidate,
} from './pendingResume'

export const MAX_CONCURRENT_REMEMBERED_HANDLE_LOOKUPS = 8

type RememberedRestoreResult =
  | { status: 'ready' }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string }

function forgetStaleHandle(
  pending: PendingResume,
  descriptor: PortableAssetDescriptor,
  deps: ProjectControllerDeps,
): void {
  void deps.forgetMediaHandle(
    pending.projectBindingId,
    descriptor.id,
  ).catch((cause) => {
    console.warn('Could not forget a stale remembered media file', cause)
  })
}

export async function restoreRememberedDescriptor(
  pending: PendingResume,
  descriptor: PortableAssetDescriptor,
  handle: LocalMediaFileHandle,
  generation: number,
  deps: ProjectControllerDeps,
): Promise<RememberedRestoreResult> {
  let analyzed: MediaAsset | null = null
  let fileRead = false
  let identityMismatch = false
  try {
    const file = await handle.getFile()
    fileRead = true
    if (!pendingIsCurrent(pending, generation)) {
      return { status: 'cancelled' }
    }
    // Size is the durable handle identity. Collected copies get a new write-time
    // lastModified that the project descriptor cannot preserve.
    if (file.size !== descriptor.size) {
      identityMismatch = true
      throw new Error('the remembered file changed since this project was saved')
    }
    const requestId = deps.createCompatibilityRequestId()
    const inspection = await deps.inspectMedia(
      file,
      rootSequence(pending.project).frameRate,
      descriptor.id,
      pending.abortController.signal,
    )
    if (inspection.asset) analyzed = inspection.asset
    if (!pendingIsCurrent(pending, generation)) {
      if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
      return { status: 'cancelled' }
    }
    const candidate = inspectionCandidateForDescriptor(descriptor, inspection)
    if (!candidate) {
      if (analyzed) {
        deps.revokeObjectURL(analyzed.objectUrl)
        analyzed = null
      }
      if (inspection.status === 'ready') {
        identityMismatch = true
        throw new Error('the remembered file changed since this project was saved')
      }
      pending.compatibility.set(
        descriptor.id,
        compatibilityItemForDescriptor(
          descriptor,
          requestId,
          inspection.status,
          inspection.compatibility,
        ),
      )
      pending.rememberedHandles.delete(descriptor.id)
      useProjectSessionStore.setState({ candidate: resumeSummary(pending) })
      return {
        status: 'failed',
        message: inspection.compatibility.detail
          ?? `"${descriptor.fileName}" is not compatible in this browser. Open offline to relink it later.`,
      }
    }
    adoptPendingCandidate(pending, descriptor, candidate, requestId)
    pending.rememberedHandles.delete(descriptor.id)
    analyzed = null // ownership moved to the pending candidate
    useProjectSessionStore.setState({ candidate: resumeSummary(pending) })
    return { status: 'ready' }
  } catch (cause) {
    if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
    if (!pendingIsCurrent(pending, generation)) {
      return { status: 'cancelled' }
    }
    pending.rememberedHandles.delete(descriptor.id)
    if (fileRead && !isMediaProbeCancellation(cause)) {
      pending.compatibility.set(
        descriptor.id,
        compatibilityItemForDescriptor(
          descriptor,
          deps.createCompatibilityRequestId(),
          'error',
          compatibilityFailureReport(descriptor.fileName, cause),
        ),
      )
    }
    if (
      !isMediaProbeCancellation(cause)
      && (!fileRead || identityMismatch)
    ) forgetStaleHandle(pending, descriptor, deps)
    return {
      status: 'failed',
      message: `Could not reopen "${descriptor.fileName}": ${errorMessage(cause)}. Reconnect it manually.`,
    }
  }
}

/** Analyze selected source files once and attach only exact relink matches. */
export async function restoreCollectedMedia(
  pending: PendingResume,
  archive: {
    root: CollectMediaDirectoryHandle
    manifest: CollectMediaManifest
    complete: boolean
  },
  generation: number,
  deps: ProjectControllerDeps,
): Promise<{ status: 'ready'; errors: string[] } | { status: 'cancelled' }> {
  const errors: string[] = []
  const descriptors = new Map(
    pending.project.assets.map((descriptor) => [descriptor.id, descriptor]),
  )
  for (const item of archive.manifest.items) {
    if (!pendingIsCurrent(pending, generation)) return { status: 'cancelled' }
    if (
      item.kind !== 'asset'
      || item.disposition !== 'included'
      || !item.collectedRelativePath
    ) continue
    const descriptor = descriptors.get(item.id)
    if (!descriptor || pending.assets.has(descriptor.id)) continue
    let analyzed: MediaAsset | null = null
    try {
      const { file, handle } = await readFileAtRelativePath(
        archive.root,
        item.collectedRelativePath,
      )
      if (!pendingIsCurrent(pending, generation)) {
        return { status: 'cancelled' }
      }
      if (file.size !== descriptor.size) {
        throw new Error('the collected file size does not match the project source')
      }
      if (item.fingerprint) {
        const fingerprint = await fingerprintLocalMediaSource(file, {
          fileName: descriptor.fileName,
          size: descriptor.size,
          lastModified: descriptor.lastModified,
        })
        if (fingerprint.digest !== item.fingerprint.digest) {
          throw new Error('the collected file fingerprint does not match the archive manifest')
        }
      }
      const requestId = deps.createCompatibilityRequestId()
      const inspection = await deps.inspectMedia(
        file,
        rootSequence(pending.project).frameRate,
        descriptor.id,
        pending.abortController.signal,
      )
      if (inspection.asset) analyzed = inspection.asset
      if (!pendingIsCurrent(pending, generation)) {
        if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
        return { status: 'cancelled' }
      }
      const candidate = inspectionCandidateForDescriptor(descriptor, inspection)
      if (!candidate) {
        if (analyzed) {
          deps.revokeObjectURL(analyzed.objectUrl)
          analyzed = null
        }
        throw new Error(
          inspection.compatibility.detail
            ?? `"${descriptor.fileName}" is not compatible in this browser.`,
        )
      }
      adoptPendingCandidate(pending, descriptor, candidate, requestId)
      analyzed = null
      void deps.rememberMediaHandle(
        pending.projectBindingId,
        descriptor.id,
        handle as unknown as LocalMediaFileHandle,
      ).catch((cause) => {
        console.warn('Could not remember a collected media file', cause)
      })
      useProjectSessionStore.setState({ candidate: resumeSummary(pending) })
    } catch (cause) {
      if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
      if (!pendingIsCurrent(pending, generation)) return { status: 'cancelled' }
      if (isMediaProbeCancellation(cause)) return { status: 'cancelled' }
      errors.push(
        `Could not reopen collected "${descriptor.fileName}": ${errorMessage(cause)}.`,
      )
    }
  }
  return { status: 'ready', errors }
}

export async function restoreRememberedMedia(
  pending: PendingResume,
  generation: number,
  deps: ProjectControllerDeps,
): Promise<
  | { status: 'ready'; errors: string[] }
  | { status: 'cancelled' }
> {
  const descriptors = pending.project.assets
  const loaded: Array<{
    descriptor: PortableAssetDescriptor
    handle: LocalMediaFileHandle | null
    error: unknown | null
  }> = new Array(descriptors.length)
  let nextIndex = 0
  const workers = Array.from({
    length: Math.min(MAX_CONCURRENT_REMEMBERED_HANDLE_LOOKUPS, descriptors.length),
  }, async () => {
    while (pendingIsCurrent(pending, generation)) {
      const index = nextIndex++
      if (index >= descriptors.length) return
      const descriptor = descriptors[index]
      if (pending.assets.has(descriptor.id)) {
        loaded[index] = { descriptor, handle: null, error: null }
        continue
      }
      try {
        loaded[index] = {
          descriptor,
          handle: await deps.loadMediaHandle(pending.projectBindingId, descriptor.id),
          error: null,
        }
      } catch (cause) {
        loaded[index] = { descriptor, handle: null, error: cause }
      }
    }
  })
  await Promise.all(workers)
  if (!pendingIsCurrent(pending, generation)) return { status: 'cancelled' }

  const errors: string[] = []
  for (const entry of loaded) {
    if (entry.error) {
      console.warn('Could not load remembered media', entry.error)
      continue
    }
    if (!entry.handle) continue

    let permission: LocalMediaPermission
    try {
      permission = await deps.queryMediaPermission(entry.handle)
    } catch (cause) {
      errors.push(
        `Could not check access to "${entry.descriptor.fileName}": ${errorMessage(cause)}.`,
      )
      continue
    }
    if (!pendingIsCurrent(pending, generation)) return { status: 'cancelled' }
    if (permission === 'prompt') {
      pending.rememberedHandles.set(entry.descriptor.id, entry.handle)
      useProjectSessionStore.setState({ candidate: resumeSummary(pending) })
      continue
    }
    if (permission !== 'granted') continue

    const restored = await restoreRememberedDescriptor(
      pending,
      entry.descriptor,
      entry.handle,
      generation,
      deps,
    )
    if (restored.status === 'cancelled') return restored
    if (restored.status === 'failed') errors.push(restored.message)
  }
  return { status: 'ready', errors }
}
