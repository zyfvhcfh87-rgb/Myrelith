import type { MediaAsset } from '../../domain/schema'
import { errorMessage } from '../../domain/errors'
import { useProjectSessionStore } from '../../state/projectSessionStore'
import {
  matchingDescriptorCandidates,
  selectDescriptor,
  selectDescriptorByCompatibilityReport,
  selectDescriptorByFileIdentity,
} from '../projectMediaMatching'
import { isMediaProbeCancellation } from '../../pipeline/mediaProbeCancellation'
import {
  isLocalMediaPickerCancellation,
  supportsLocalMediaHandles,
  type LocalMediaFileHandle,
} from '../localMediaHandles'
import type { ProjectActionResult, ProjectControllerDeps } from './contracts'
import { projectControllerRealDeps as realDeps } from './dependencies'
import { rootSequence } from '../../domain/projectSequences'
import {
  compatibilityFailureReport,
  compatibilityItemForDescriptor,
  temporaryProbeId,
} from './relinkCompatibility'
import {
  type PendingResume,
  pendingResume,
  operationGeneration,
  resumeSummary,
  publishResumeCandidate,
  pendingIsCurrent,
  adoptPendingCandidate,
} from './pendingResume'

interface ProjectMediaSelection {
  file: File
  handle: LocalMediaFileHandle | null
}

/** Analyze selected source files once and attach only exact relink matches. */
async function connectProjectMediaSelections(
  selections: readonly ProjectMediaSelection[],
  deps: ProjectControllerDeps,
  owner?: PendingResume,
  ownerGeneration?: number,
): Promise<ProjectActionResult> {
  const pending = owner ?? pendingResume
  const generation = ownerGeneration ?? operationGeneration
  if (!pending || !pendingIsCurrent(pending, generation)) {
    if (!pending) {
      const message = 'Choose a valid Myrelith project before reconnecting media'
      useProjectSessionStore.setState({ phase: 'error', error: message })
      return { status: 'failed', message }
    }
    return { status: 'cancelled' }
  }
  if (selections.length === 0) return { status: 'ready' }

  useProjectSessionStore.setState({ phase: 'relinking', error: null })
  const errors: string[] = []

  for (const { file, handle } of selections) {
    let analyzed: MediaAsset | null = null
    const requestId = deps.createCompatibilityRequestId()
    try {
      const inspection = await deps.inspectMedia(
        file,
        rootSequence(pending.project).frameRate,
        temporaryProbeId(requestId),
        pending.abortController.signal,
      )
      if (inspection.asset) analyzed = inspection.asset
      if (!pendingIsCurrent(pending, generation)) {
        if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
        return { status: 'cancelled' }
      }
      const descriptorMatchesInspection = matchingDescriptorCandidates(
        pending.project.assets,
        pending.assets,
        inspection,
      ).length > 0
      if (!descriptorMatchesInspection) {
        if (analyzed) {
          deps.revokeObjectURL(analyzed.objectUrl)
          analyzed = null
        }
        if (inspection.status === 'ready') {
          throw new Error(`"${file.name}" does not match any missing project source`)
        }
        const descriptor = selectDescriptorByCompatibilityReport(
          pending.project.assets,
          pending.assets,
          file,
          inspection.compatibility,
        )
        if (descriptor) {
          // This explicit selection supersedes any permission-prompt handle
          // loaded for the same descriptor. Keep the new incompatible handle
          // persisted for a future capability change, but open this candidate
          // offline rather than restoring the stale in-memory handle.
          pending.rememberedHandles.delete(descriptor.id)
          pending.compatibility.set(
            descriptor.id,
            compatibilityItemForDescriptor(
              descriptor,
              requestId,
              inspection.status,
              inspection.compatibility,
            ),
          )
          useProjectSessionStore.setState({ candidate: resumeSummary(pending) })
          if (handle) {
            try {
              await deps.rememberMediaHandle(
                pending.projectBindingId,
                descriptor.id,
                handle,
              )
            } catch (cause) {
              console.warn('Could not remember the incompatible media file', cause)
            }
            if (!pendingIsCurrent(pending, generation)) {
              return { status: 'cancelled' }
            }
          }
        }
        errors.push(
          inspection.compatibility.detail
            ?? `"${file.name}" is not compatible in this browser.`,
        )
        continue
      }
      const { descriptor, candidate } = selectDescriptor(
        pending.project.assets,
        pending.assets,
        file,
        inspection,
      )
      adoptPendingCandidate(pending, descriptor, candidate, requestId)
      pending.rememberedHandles.delete(descriptor.id)
      analyzed = null // ownership moved to the pending candidate
      useProjectSessionStore.setState({ candidate: resumeSummary(pending) })
      if (handle) {
        try {
          await deps.rememberMediaHandle(
            pending.projectBindingId,
            descriptor.id,
            handle,
          )
        } catch (cause) {
          console.warn('Could not remember the reconnected media file', cause)
        }
        if (!pendingIsCurrent(pending, generation)) {
          return { status: 'cancelled' }
        }
      }
    } catch (cause) {
      if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
      if (!pendingIsCurrent(pending, generation)) {
        return { status: 'cancelled' }
      }
      if (!isMediaProbeCancellation(cause)) {
        const descriptor = selectDescriptorByFileIdentity(
          pending.project.assets,
          pending.assets,
          file,
        )
        if (descriptor) {
          pending.compatibility.set(
            descriptor.id,
            compatibilityItemForDescriptor(
              descriptor,
              requestId,
              'error',
              compatibilityFailureReport(file.name, cause),
            ),
          )
        }
      }
      errors.push(errorMessage(cause))
    }
  }

  if (!pendingIsCurrent(pending, generation)) {
    return { status: 'cancelled' }
  }
  if (errors.length > 0) {
    const message = errors.join(' ')
    publishResumeCandidate(pending, message)
    return { status: 'failed', message }
  }
  publishResumeCandidate(pending)
  return { status: 'ready' }
}

/** Compatibility fallback for ordinary file inputs without reusable handles. */
export function connectProjectMedia(
  files: readonly File[],
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  return connectProjectMediaSelections(
    files.map((file) => ({ file, handle: null })),
    deps,
  )
}

export function canRememberProjectMedia(): boolean {
  return supportsLocalMediaHandles()
}

/** Pick reusable handles and seed future automatic resumes after validation. */
export async function chooseProjectMedia(
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const pending = pendingResume
  if (!pending) {
    const message = 'Choose a valid Myrelith project before reconnecting media'
    useProjectSessionStore.setState({ phase: 'error', error: message })
    return { status: 'failed', message }
  }
  const generation = operationGeneration
  try {
    const selections = await deps.pickMediaFiles(true)
    if (!pendingIsCurrent(pending, generation)) return { status: 'cancelled' }
    return connectProjectMediaSelections(
      selections.map(({ file, handle }) => ({ file, handle })),
      deps,
      pending,
      generation,
    )
  } catch (cause) {
    if (!pendingIsCurrent(pending, generation)) return { status: 'cancelled' }
    if (isLocalMediaPickerCancellation(cause)) return { status: 'ready' }
    const message = `Could not choose source media: ${errorMessage(cause)}`
    publishResumeCandidate(pending, message)
    return { status: 'failed', message }
  }
}
