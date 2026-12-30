import type { PortableAssetDescriptor } from '../../domain/projectFile'
import { createTimelineDoc, type ProjectSettings } from '../../domain/projectSettings'
import type { MediaCompatibilityItem } from '../../domain/mediaCompatibility'
import type { MediaAsset, TimelineDoc } from '../../domain/schema'
import type { MediaCollection } from '../../domain/mediaCollections'
import { errorMessage } from '../../domain/errors'
import { useDocumentStore } from '../../state/documentStore'
import { useMediaStore } from '../../state/mediaStore'
import {
  INITIAL_ACTIVE_MEDIA_RELINK,
  INITIAL_PROJECT_SESSION_STATE,
  useProjectSessionStore,
} from '../../state/projectSessionStore'
import { useSourceMonitorStore } from '../../state/sourceMonitorStore'
import { useTransportStore } from '../../state/transportStore'
import { clearSelectedPoolAssetId } from '../sourcePoolSelection'
import {
  suspendProjectPersistenceSession,
  type ProjectPersistenceSession,
} from '../projectPersistenceController'
import type { LocalMediaFileHandle, LocalMediaPermission } from '../localMediaHandles'
import {
  clearActiveLocalProjectBindingId,
  getActiveLocalProjectBindingId,
  setActiveLocalProjectBindingId,
} from '../localProjectProvenance'
import type { ProjectActionResult, ProjectControllerDeps } from './contracts'
import { projectControllerRealDeps as realDeps } from './dependencies'
import { sequenceProjectFromTimeline, type SequenceProject } from '../../domain/projectSequences'
import { publishRelinkErrors } from './activeRelinkSession'
import {
  type PendingResume,
  pendingResume,
  operationGeneration,
  setPendingResume,
  invalidatePending,
  pendingIsCurrent,
  pendingPersistenceSession,
} from './pendingResume'
import { restoreRememberedDescriptor } from './restoreProjectMedia'

async function disposePreviewAndPlugins(
  deps: Pick<ProjectControllerDeps, 'disposePreview' | 'disposePlugins'>,
): Promise<void> {
  let previewFailed = false
  let previewError: unknown
  try {
    await deps.disposePreview()
  } catch (cause) {
    previewFailed = true
    previewError = cause
  }
  try {
    await deps.disposePlugins()
  } catch (pluginError) {
    if (previewFailed) {
      throw new AggregateError(
        [previewError, pluginError],
        'Preview and plugin cleanup both failed',
      )
    }
    throw pluginError
  }
  if (previewFailed) throw previewError
}

export function showNewProject(): void {
  invalidatePending()
  useProjectSessionStore.setState({
    ...INITIAL_PROJECT_SESSION_STATE,
    screen: 'new-project',
  })
}

export function showResumeProject(): void {
  invalidatePending()
  useProjectSessionStore.setState({
    ...INITIAL_PROJECT_SESSION_STATE,
    screen: 'resume',
  })
}

/** Cancel an uncommitted candidate and return to the launch screen. */
export function returnToProjectHome(): void {
  invalidatePending()
  suspendProjectPersistenceSession()
  clearActiveLocalProjectBindingId()
  useProjectSessionStore.setState({ ...INITIAL_PROJECT_SESSION_STATE })
}

/**
 * Release every editor-owned Blob consumer in a fixed order. Returns false as
 * soon as a newer project operation supersedes this one.
 */
async function teardownEditor(
  deps: ProjectControllerDeps,
  generation: number,
): Promise<boolean> {
  // Pause synchronously before the first await: no queued live save may
  // cross the slower export/audio teardown below.
  await deps.pauseProjectPersistence()
  if (generation !== operationGeneration) return false
  await deps.disposeVoiceoverCapture?.()
  if (generation !== operationGeneration) return false
  // Export and audio are the asynchronous consumers. They must release the
  // old Blobs before mediaStore revokes their URLs.
  await deps.disposeExport()
  await deps.disposeTransport()
  if (generation !== operationGeneration) return false

  await disposePreviewAndPlugins(deps)
  if (generation !== operationGeneration) return false
  deps.disposeMediaVisuals()
  deps.resetMediaImport()
  return true
}

/** Session-scoped editor stores that no project may inherit. */
function resetEditorSessionStores(): void {
  useTransportStore.getState().resetTransport()
  useSourceMonitorStore.getState().resetSourceMonitor()
  clearSelectedPoolAssetId()
}

/**
 * Leave an active editor only after every Blob consumer has released it.
 * Launch-screen Back buttons use returnToProjectHome because no editor-owned
 * transport, workers, or media exist on those screens.
 */
export async function leaveActiveProject(
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  invalidatePending(deps)
  const generation = operationGeneration
  useProjectSessionStore.setState({ phase: 'closing', error: null })
  try {
    if (
      !await teardownEditor(deps, generation)
      || generation !== operationGeneration
    ) return { status: 'cancelled' }
    // Keep the prior journal until teardown reaches terminal success. A
    // failed exit or crash during cleanup must still have a durable copy.
    await deps.discardProjectRecovery()
    if (generation !== operationGeneration) return { status: 'cancelled' }
    deps.suspendProjectPersistence()
    if (generation !== operationGeneration) return { status: 'cancelled' }

    useMediaStore.getState().clearAssets()
    resetEditorSessionStores()
    clearActiveLocalProjectBindingId()
    useProjectSessionStore.setState({ ...INITIAL_PROJECT_SESSION_STATE })
    return { status: 'ready' }
  } catch (cause) {
    if (generation !== operationGeneration) return { status: 'cancelled' }
    const message = `Could not return to Projects: ${errorMessage(cause)}`
    deps.resumeProjectPersistence()
    useProjectSessionStore.setState({ phase: 'error', error: message })
    return { status: 'failed', message }
  }
}

async function activateProject(
  project: SequenceProject,
  descriptors: readonly PortableAssetDescriptor[],
  assets: readonly MediaAsset[],
  compatibility: readonly MediaCompatibilityItem[],
  collections: readonly MediaCollection[],
  persistence: ProjectPersistenceSession,
  generation: number,
  deps: ProjectControllerDeps,
): Promise<ProjectActionResult> {
  const previousProjectBindingId = getActiveLocalProjectBindingId()
  useProjectSessionStore.setState({ phase: 'activating', error: null })
  try {
    if (!persistence.projectBindingId) {
      throw new Error('The local project binding is unavailable')
    }
    if (!await teardownEditor(deps, generation)) return { status: 'cancelled' }
    deps.suspendProjectPersistence()
    if (generation !== operationGeneration) return { status: 'cancelled' }

    setActiveLocalProjectBindingId(persistence.projectBindingId)
    if (!useMediaStore.getState().replaceAssets(
      descriptors,
      assets,
      compatibility,
      collections,
    )) {
      throw new Error('Could not install the project media catalog')
    }
    // Ownership of candidate URLs moved into mediaStore with replaceAssets.
    setPendingResume(null)
    useDocumentStore.getState().setProject(project)
    resetEditorSessionStores()
    useProjectSessionStore.setState({
      screen: 'editor',
      phase: 'idle',
      activeProjectName: project.name,
      activeProjectFileName: persistence.fileName,
      activeMediaRelink: INITIAL_ACTIVE_MEDIA_RELINK,
      candidate: null,
      error: null,
    })
    deps.startProjectPersistence(persistence)
    return { status: 'activated' }
  } catch (cause) {
    if (previousProjectBindingId) {
      setActiveLocalProjectBindingId(previousProjectBindingId)
    } else {
      clearActiveLocalProjectBindingId()
    }
    if (generation !== operationGeneration) return { status: 'cancelled' }
    const message = `Could not open the project: ${errorMessage(cause)}`
    deps.resumeProjectPersistence()
    useProjectSessionStore.setState({ phase: 'error', error: message })
    return { status: 'failed', message }
  }
}

/** Create and activate a new empty document from explicit project settings. */
export async function createNewProject(
  name: string,
  settings: ProjectSettings,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  invalidatePending(deps)
  const generation = operationGeneration
  let document: TimelineDoc
  try {
    document = createTimelineDoc(name, settings, deps.createDocumentId())
  } catch (cause) {
    const message = `Could not create the project: ${errorMessage(cause)}`
    useProjectSessionStore.setState({
      screen: 'new-project',
      phase: 'error',
      error: message,
    })
    return { status: 'failed', message }
  }
  return activateProject(
    sequenceProjectFromTimeline(document),
    [],
    [],
    [],
    [],
    {
      fileName: null,
      persisted: false,
      projectBindingId: deps.createProjectBindingId(),
    },
    generation,
    deps,
  )
}

interface PermissionRequest {
  descriptor: PortableAssetDescriptor
  handle: LocalMediaFileHandle
  permission: Promise<LocalMediaPermission>
}

async function restoreRequestedMediaAndActivate(
  pending: PendingResume,
  generation: number,
  requests: readonly PermissionRequest[],
  deps: ProjectControllerDeps,
): Promise<ProjectActionResult> {
  const permissions = await Promise.allSettled(
    requests.map((request) => request.permission),
  )
  if (!pendingIsCurrent(pending, generation)) return { status: 'cancelled' }

  const errors: string[] = []
  for (let index = 0; index < requests.length; index++) {
    const request = requests[index]
    const permission = permissions[index]
    if (permission.status === 'rejected') {
      pending.rememberedHandles.delete(request.descriptor.id)
      errors.push(
        `Could not request access to "${request.descriptor.fileName}": ${errorMessage(permission.reason)}.`,
      )
      continue
    }
    if (permission.value !== 'granted') {
      pending.rememberedHandles.delete(request.descriptor.id)
      errors.push(`Access to "${request.descriptor.fileName}" was not granted.`)
      continue
    }
    const restored = await restoreRememberedDescriptor(
      pending,
      request.descriptor,
      request.handle,
      generation,
      deps,
    )
    if (restored.status === 'cancelled') return restored
    if (restored.status === 'failed') errors.push(restored.message)
  }

  const result = await activateProject(
    pending.project,
    pending.project.assets,
    [...pending.assets.values()],
    [...pending.compatibility.values()],
    pending.project.collections,
    pendingPersistenceSession(pending),
    generation,
    deps,
  )
  if (result.status === 'activated' && errors.length > 0) {
    publishRelinkErrors(errors)
  }
  return result
}

/** Activate after ready sources, requesting remembered permission from this click. */
export function activateResumedProject(
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const pending = pendingResume
  if (!pending) {
    const message = 'Choose a valid Myrelith project first'
    useProjectSessionStore.setState({ phase: 'error', error: message })
    return Promise.resolve({ status: 'failed', message })
  }
  const generation = operationGeneration
  const remembered = pending.project.assets.flatMap((descriptor) => {
    const handle = pending.rememberedHandles.get(descriptor.id)
    return handle ? [{ descriptor, handle }] : []
  })
  if (remembered.length === 0) {
    return activateProject(
      pending.project,
      pending.project.assets,
      [...pending.assets.values()],
      [...pending.compatibility.values()],
      pending.project.collections,
      pendingPersistenceSession(pending),
      generation,
      deps,
    )
  }

  useProjectSessionStore.setState({ phase: 'relinking', error: null })
  // Start every permission request synchronously inside the Open click. Awaiting
  // first would lose the browser's transient user activation.
  const requests: PermissionRequest[] = remembered.map(({ descriptor, handle }) => {
    let permission: Promise<LocalMediaPermission>
    try {
      permission = deps.requestMediaPermission(handle)
    } catch (cause) {
      permission = Promise.reject(cause)
    }
    return { descriptor, handle, permission }
  })
  return restoreRequestedMediaAndActivate(
    pending,
    generation,
    requests,
    deps,
  )
}

/** Test/HMR seam: discard uncommitted resources and restore launch state. */
export async function resetProjectController(
  deps: Pick<ProjectControllerDeps, 'revokeObjectURL'> & Partial<Pick<
    ProjectControllerDeps,
    'disposePreview' | 'disposePlugins'
  >> = realDeps,
): Promise<void> {
  invalidatePending(deps)
  suspendProjectPersistenceSession()
  if (deps.disposePreview && deps.disposePlugins) {
    await disposePreviewAndPlugins({
      disposePreview: deps.disposePreview,
      disposePlugins: deps.disposePlugins,
    })
  } else {
    await deps.disposePreview?.()
    await deps.disposePlugins?.()
  }
  clearActiveLocalProjectBindingId()
  useProjectSessionStore.setState({ ...INITIAL_PROJECT_SESSION_STATE })
}
