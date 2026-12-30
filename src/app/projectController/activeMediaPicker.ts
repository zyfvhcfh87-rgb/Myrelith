import type { MediaAsset } from '../../domain/schema'
import { errorMessage } from '../../domain/errors'
import { useDocumentStore } from '../../state/documentStore'
import { useMediaStore } from '../../state/mediaStore'
import { INITIAL_ACTIVE_MEDIA_RELINK, useProjectSessionStore } from '../../state/projectSessionStore'
import { isMediaProbeCancellation } from '../../pipeline/mediaProbeCancellation'
import {
  isLocalMediaPickerCancellation,
  localMediaFolderSelectionsFromFiles,
  supportsLocalMediaFolders,
  type LocalMediaFileHandle,
  type LocalMediaFolderSelection,
} from '../localMediaHandles'
import type { ProjectActionResult, ProjectControllerDeps } from './contracts'
import { projectControllerRealDeps as realDeps } from './dependencies'
import { temporaryProbeId } from './relinkCompatibility'
import {
  activeMediaRelinkWork,
  activeMediaRelinkGeneration,
  nextActiveMediaRelinkToken,
  invalidateActiveMediaRelink,
  activeRelinkIsCurrent,
  publishRelinkErrors,
  publishActiveMediaRelink,
  createActiveMediaRelinkWork,
  finishActiveMediaRelink,
} from './activeRelinkSession'
import {
  currentOfflineDescriptors,
  narrowedFolderCandidates,
  runActiveMediaRelinkTransaction,
  connectStagedFolderMedia,
  settleActiveMediaRelink,
} from './activeRelinkTransactions'

interface ActiveMediaSelection {
  file: File
  handle: LocalMediaFileHandle | null
}

interface ActiveMediaPickerContext {
  documentId: string
  generation: number
}

function beginActiveMediaPicker(): ActiveMediaPickerContext | null {
  if (useProjectSessionStore.getState().screen !== 'editor') return null
  const documentId = useDocumentStore.getState().project.id
  invalidateActiveMediaRelink()
  return { documentId, generation: activeMediaRelinkGeneration }
}

function activeMediaPickerIsCurrent(
  context: ActiveMediaPickerContext,
): boolean {
  return context.generation === activeMediaRelinkGeneration
    && useProjectSessionStore.getState().screen === 'editor'
    && useDocumentStore.getState().project.id === context.documentId
}

async function connectActiveAssetSelection(
  assetId: string,
  selection: ActiveMediaSelection,
  deps: ProjectControllerDeps,
): Promise<ProjectActionResult> {
  const media = useMediaStore.getState()
  const descriptor = media.descriptors.get(assetId)
  if (
    useProjectSessionStore.getState().screen !== 'editor'
    || !descriptor
    || media.assets.has(assetId)
  ) {
    const message = 'That source is no longer offline in the active project.'
    return { status: 'failed', message }
  }

  const work = createActiveMediaRelinkWork(1)
  if (!work) {
    return { status: 'failed', message: 'Open a project before reconnecting media.' }
  }
  const result = await runActiveMediaRelinkTransaction(
    work,
    {
      kind: 'individual',
      assetId,
      file: selection.file,
      handle: selection.handle,
      displayPath: selection.file.name,
    },
    deps,
    {
      claimForCommit: (currentDescriptor) => {
        if (!activeRelinkIsCurrent(work)) return false
        const current = useMediaStore.getState()
        return current.descriptors.get(assetId) === currentDescriptor
          && !current.assets.has(assetId)
      },
      releaseSelection: () => {},
    },
  )
  work.processedFileCount = 1
  if (activeRelinkIsCurrent(work)) finishActiveMediaRelink(work)
  if (result.status === 'connected') return { status: 'ready' }
  if (result.status === 'cancelled') return result
  return {
    status: 'failed',
    message: result.message
      ?? `Could not reconnect "${descriptor.fileName}".`,
  }
}

/** Compatibility path for browsers that expose only an ordinary file input. */
export function connectActiveAssetMedia(
  assetId: string,
  file: File,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  return connectActiveAssetSelection(assetId, { file, handle: null }, deps)
}

/** Pick one reusable source handle for a specific offline editor asset. */
export async function chooseActiveAssetMedia(
  assetId: string,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const context = beginActiveMediaPicker()
  if (!context) {
    return { status: 'failed', message: 'Open a project before reconnecting media.' }
  }
  try {
    // Invoke before the first await so the click retains user activation.
    const selections = await deps.pickMediaFiles(false)
    if (!activeMediaPickerIsCurrent(context)) return { status: 'cancelled' }
    const selection = selections[0]
    return selection
      ? connectActiveAssetSelection(assetId, selection, deps)
      : { status: 'ready' }
  } catch (cause) {
    if (!activeMediaPickerIsCurrent(context)) return { status: 'cancelled' }
    if (isLocalMediaPickerCancellation(cause)) return { status: 'ready' }
    const message = `Could not choose source media: ${errorMessage(cause)}`
    publishRelinkErrors([message])
    return { status: 'failed', message }
  }
}

/** Analyze one selected folder and stage only safe matches for offline assets. */
export async function connectActiveMediaFolder(
  selections: readonly LocalMediaFolderSelection[],
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const work = createActiveMediaRelinkWork(selections.length)
  if (!work) {
    return { status: 'failed', message: 'Open a project before reconnecting media.' }
  }
  if (currentOfflineDescriptors().length === 0 || selections.length === 0) {
    finishActiveMediaRelink(work)
    return { status: 'ready' }
  }

  for (const selection of selections) {
    if (!activeRelinkIsCurrent(work)) return { status: 'cancelled' }
    const possibleBySize = currentOfflineDescriptors().some(
      (descriptor) => descriptor.size === selection.file.size,
    )
    if (!possibleBySize) {
      work.skippedCount++
      work.processedFileCount++
      publishActiveMediaRelink(work, 'scanning')
      continue
    }

    let analyzed: MediaAsset | null = null
    try {
      const probeRequestId = deps.createCompatibilityRequestId()
      const inspection = await deps.inspectMedia(
        selection.file,
        work.documentRate,
        temporaryProbeId(probeRequestId),
        work.abortController.signal,
      )
      if (inspection.asset) analyzed = inspection.asset
      if (!activeRelinkIsCurrent(work)) {
        if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
        return { status: 'cancelled' }
      }
      if (!inspection.asset) {
        work.skippedCount++
        work.errors.push(
          inspection.compatibility.detail
            ?? `Could not use "${selection.relativePath}" in this browser.`,
        )
        work.processedFileCount++
        publishActiveMediaRelink(work, 'scanning')
        continue
      }
      const candidateIds = narrowedFolderCandidates(selection.file, inspection)
      deps.revokeObjectURL(inspection.asset.objectUrl)
      analyzed = null
      if (candidateIds.size === 0) {
        work.skippedCount++
        work.processedFileCount++
        publishActiveMediaRelink(work, 'scanning')
        continue
      }
      work.staged.push({
        token: `source-${work.generation}-${nextActiveMediaRelinkToken()}`,
        file: selection.file,
        handle: selection.handle,
        relativePath: selection.relativePath,
        candidateIds,
      })
    } catch (cause) {
      if (analyzed) deps.revokeObjectURL(analyzed.objectUrl)
      if (!activeRelinkIsCurrent(work)) return { status: 'cancelled' }
      if (!isMediaProbeCancellation(cause)) {
        work.skippedCount++
        work.errors.push(
          `Could not inspect "${selection.relativePath}": ${errorMessage(cause)}`,
        )
      }
    }
    work.processedFileCount++
    publishActiveMediaRelink(work, 'scanning')
  }

  await settleActiveMediaRelink(work, deps)
  return activeRelinkIsCurrent(work) || work.outcome === 'complete'
    ? { status: 'ready' }
    : { status: 'cancelled' }
}

/** Run the same bounded folder relink from a one-time directory input. */
export function connectActiveMediaFolderFiles(
  files: readonly File[],
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  try {
    return connectActiveMediaFolder(
      localMediaFolderSelectionsFromFiles(files),
      deps,
    )
  } catch (cause) {
    const message = `Could not scan the media folder: ${errorMessage(cause)}`
    publishRelinkErrors([message])
    return Promise.resolve({ status: 'failed', message })
  }
}

export function canChooseActiveMediaFolder(): boolean {
  return supportsLocalMediaFolders()
}

/** Pick a reusable folder handle, then run conservative batch matching. */
export async function chooseActiveMediaFolder(
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const context = beginActiveMediaPicker()
  if (!context) {
    return { status: 'failed', message: 'Open a project before reconnecting media.' }
  }
  useProjectSessionStore.setState({
    activeMediaRelink: {
      ...INITIAL_ACTIVE_MEDIA_RELINK,
      phase: 'scanning',
    },
  })
  try {
    // Invoke before the first await so the click retains user activation.
    const selections = await deps.pickMediaFolder()
    if (!activeMediaPickerIsCurrent(context)) return { status: 'cancelled' }
    return connectActiveMediaFolder(selections, deps)
  } catch (cause) {
    if (!activeMediaPickerIsCurrent(context)) return { status: 'cancelled' }
    if (isLocalMediaPickerCancellation(cause)) {
      useProjectSessionStore.setState({
        activeMediaRelink: INITIAL_ACTIVE_MEDIA_RELINK,
      })
      return { status: 'ready' }
    }
    const message = `Could not scan the media folder: ${errorMessage(cause)}`
    publishRelinkErrors([message])
    return { status: 'failed', message }
  }
}

/** Explicitly map one staged folder file to the shown offline asset. */
export async function resolveActiveMediaAmbiguity(
  ambiguityToken: string,
  sourceToken: string,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const work = activeMediaRelinkWork
  const ambiguity = useProjectSessionStore.getState().activeMediaRelink.ambiguity
  if (
    !work
    || !activeRelinkIsCurrent(work)
    || work.ambiguityToken !== ambiguityToken
    || ambiguity?.token !== ambiguityToken
  ) {
    return { status: 'cancelled' }
  }
  const staged = work.staged.find((entry) => entry.token === sourceToken)
  if (!staged || !staged.candidateIds.has(ambiguity.assetId)) {
    const message = 'That folder match is no longer available.'
    return { status: 'failed', message }
  }
  work.ambiguityToken = null
  await connectStagedFolderMedia(work, staged, ambiguity.assetId, deps)
  if (!activeRelinkIsCurrent(work)) return { status: 'cancelled' }
  await settleActiveMediaRelink(work, deps)
  return { status: 'ready' }
}

/** Leave the displayed asset offline and continue resolving the batch. */
export async function skipActiveMediaAmbiguity(
  ambiguityToken: string,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const work = activeMediaRelinkWork
  const ambiguity = useProjectSessionStore.getState().activeMediaRelink.ambiguity
  if (
    !work
    || !activeRelinkIsCurrent(work)
    || work.ambiguityToken !== ambiguityToken
    || ambiguity?.token !== ambiguityToken
  ) {
    return { status: 'cancelled' }
  }
  for (const staged of work.staged) {
    staged.candidateIds.delete(ambiguity.assetId)
  }
  work.ambiguityToken = null
  await settleActiveMediaRelink(work, deps)
  return activeRelinkIsCurrent(work) || work.outcome === 'complete'
    ? { status: 'ready' }
    : { status: 'cancelled' }
}
