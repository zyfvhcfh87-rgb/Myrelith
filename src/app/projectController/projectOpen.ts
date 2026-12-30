import {
  hasSupportedProjectFileExtension,
  LEGACY_PROJECT_FILE_EXTENSION,
  PROJECT_FILE_EXTENSION,
  PROJECT_FILE_LIMITS,
  parseProjectFile,
} from '../../domain/projectFile'
import { errorMessage } from '../../domain/errors'
import { INITIAL_PROJECT_SESSION_STATE, useProjectSessionStore } from '../../state/projectSessionStore'
import {
  isLocalProjectPickerCancellation,
  supportsLocalProjectFiles,
  type LocalProjectFileHandle,
  type LocalProjectPermission,
  type RecentProjectRecord,
} from '../localProjectStorage'
import { legacyLocalProjectBindingId } from '../localProjectProvenance'
import {
  isCollectMediaAbort,
  loadCollectedArchiveFromPicker,
  type CollectMediaDirectoryHandle,
  type LoadedCollectedArchive,
} from '../collectMediaArchive'
import type { CollectMediaManifest } from '../../domain/collectMedia'
import type { ProjectActionResult, ProjectControllerDeps } from './contracts'
import { projectControllerRealDeps as realDeps } from './dependencies'
import {
  type PendingResume,
  operationGeneration,
  setPendingResume,
  invalidatePending,
  resumeSummary,
  publishResumeCandidate,
} from './pendingResume'
import { restoreCollectedMedia, restoreRememberedMedia } from './restoreProjectMedia'

interface ProjectCandidateSource {
  origin: PendingResume['origin']
  displayFileName: string
  projectFileName: string | null
  persisted: boolean
  expectedDocumentId?: string
  handle?: LocalProjectFileHandle
  recoveryJournalId?: string
  recoverySnapshotId?: string
  recoveryCapturedAt?: number
  projectBindingId?: string
  collectedRestore?: {
    root: CollectMediaDirectoryHandle
    manifest: CollectMediaManifest
    complete: boolean
  }
}

async function sameProjectEntry(
  left: LocalProjectFileHandle,
  right: LocalProjectFileHandle,
): Promise<boolean> {
  if (left === right) return true
  if (!left.isSameEntry) return false
  try {
    return await left.isSameEntry(right as FileSystemHandle)
  } catch {
    return false
  }
}

async function resolveCandidateBinding(
  documentId: string,
  source: ProjectCandidateSource,
  deps: ProjectControllerDeps,
): Promise<{ projectBindingId: string; rememberSourceHandle: boolean }> {
  if (source.projectBindingId) {
    return {
      projectBindingId: source.projectBindingId,
      rememberSourceHandle: source.handle !== undefined,
    }
  }
  const recent = deps.getRecentProject(documentId)
  if (source.handle && recent) {
    const matches = await sameProjectEntry(source.handle, recent.handle)
    if (matches) {
      return {
        projectBindingId: recent.projectBindingId
          ?? legacyLocalProjectBindingId(recent.documentId),
        rememberSourceHandle: true,
      }
    }
    // A portable copy may intentionally reuse document ids. Do not overwrite
    // the locally trusted Recent entry or inherit any of its capabilities.
    return {
      projectBindingId: deps.createProjectBindingId(),
      rememberSourceHandle: false,
    }
  }
  return {
    projectBindingId: deps.createProjectBindingId(),
    rememberSourceHandle: source.handle !== undefined,
  }
}

/** Show a failed project read on the Resume screen without a candidate. */
function failProjectRead(message: string): ProjectActionResult {
  useProjectSessionStore.setState({
    screen: 'resume',
    phase: 'error',
    candidate: null,
    error: message,
  })
  return { status: 'failed', message }
}

function beginProjectRead(deps: ProjectControllerDeps): number {
  invalidatePending(deps)
  const generation = operationGeneration
  useProjectSessionStore.setState({
    ...INITIAL_PROJECT_SESSION_STATE,
    screen: 'resume',
    phase: 'reading-project',
  })
  return generation
}

async function prepareProjectCandidate(
  serialized: string,
  source: ProjectCandidateSource,
  generation: number,
  deps: ProjectControllerDeps,
): Promise<ProjectActionResult> {
  const project = parseProjectFile(serialized)
  if (source.expectedDocumentId && project.id !== source.expectedDocumentId) {
    throw new Error('The local project entry now points to a different project')
  }
  if (generation !== operationGeneration) return { status: 'cancelled' }

  const binding = await resolveCandidateBinding(
    project.id,
    source,
    deps,
  )
  if (generation !== operationGeneration) return { status: 'cancelled' }

  const pending: PendingResume = {
    project,
    projectFileName: source.projectFileName,
    displayFileName: source.displayFileName,
    origin: source.origin,
    persisted: source.persisted,
    recoveryJournalId: source.recoveryJournalId,
    recoverySnapshotId: source.recoverySnapshotId,
    recoveryCapturedAt: source.recoveryCapturedAt,
    assets: new Map(),
    compatibility: new Map(),
    rememberedHandles: new Map(),
    abortController: new AbortController(),
    projectBindingId: binding.projectBindingId,
    ...(source.collectedRestore
      ? { collectedArchiveStatus: source.collectedRestore.complete ? 'complete' : 'partial' }
      : {}),
  }
  setPendingResume(pending)

  if (source.handle && binding.rememberSourceHandle) {
    void deps.rememberRecentProject({
      documentId: project.id,
      projectName: project.name,
      fileName: source.handle.name,
      lastOpenedAt: deps.now(),
      handle: source.handle,
      projectBindingId: binding.projectBindingId,
    }).catch((cause) => {
      console.warn('Could not update the recent-project entry', cause)
    })
  }
  if (project.assets.length > 0) {
    useProjectSessionStore.setState({
      screen: 'resume',
      phase: 'relinking',
      candidate: resumeSummary(pending),
      error: null,
    })
  }
  const collectedErrors: string[] = []
  if (source.collectedRestore) {
    const collected = await restoreCollectedMedia(
      pending,
      source.collectedRestore,
      generation,
      deps,
    )
    if (collected.status === 'cancelled') return collected
    collectedErrors.push(...collected.errors)
    if (!source.collectedRestore.complete) {
      collectedErrors.unshift(
        'This collected archive is incomplete and is not a finished package.',
      )
    }
  }
  const restored = await restoreRememberedMedia(pending, generation, deps)
  if (restored.status === 'cancelled') return restored
  const errors = [...collectedErrors, ...restored.errors]
  publishResumeCandidate(
    pending,
    errors.length > 0 ? errors.join(' ') : null,
  )
  return { status: 'ready' }
}

async function readProjectCandidateFile(
  file: File,
  source: ProjectCandidateSource,
  generation: number,
  deps: ProjectControllerDeps,
): Promise<ProjectActionResult> {
  try {
    if (!hasSupportedProjectFileExtension(file.name)) {
      throw new Error(
        `Choose a file ending in ${PROJECT_FILE_EXTENSION}`
        + ` or legacy ${LEGACY_PROJECT_FILE_EXTENSION}`,
      )
    }
    if (file.size > PROJECT_FILE_LIMITS.maxSerializedCharacters) {
      throw new Error('This project file is too large to open safely')
    }
    const serialized = await deps.readText(file)
    if (generation !== operationGeneration) return { status: 'cancelled' }
    return await prepareProjectCandidate(serialized, source, generation, deps)
  } catch (cause) {
    if (generation !== operationGeneration) return { status: 'cancelled' }
    return failProjectRead(`Could not read "${file.name}": ${errorMessage(cause)}`)
  }
}

/** Parse and validate a portable project from the compatibility file input. */
export function openProjectFile(
  file: File,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const generation = beginProjectRead(deps)
  return readProjectCandidateFile(file, {
    origin: 'file',
    displayFileName: file.name,
    projectFileName: file.name,
    persisted: true,
  }, generation, deps)
}

/** Open a collect-media folder and resolve media from archive-relative paths. */
export async function openCollectedProject(
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const generation = beginProjectRead(deps)
  try {
    const archive = await loadCollectedArchiveFromPicker()
    if (generation !== operationGeneration) return { status: 'cancelled' }
    return openLoadedCollectedArchive(archive, deps)
  } catch (cause) {
    if (generation !== operationGeneration) return { status: 'cancelled' }
    if (isCollectMediaAbort(cause) || isLocalProjectPickerCancellation(cause)) {
      useProjectSessionStore.setState({ phase: 'idle', error: null })
      return { status: 'cancelled' }
    }
    return failProjectRead(`Could not open the collected project: ${errorMessage(cause)}`)
  }
}

export async function openLoadedCollectedArchive(
  archive: LoadedCollectedArchive,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const generation = beginProjectRead(deps)
  return readProjectCandidateFile(archive.projectFile, {
    origin: 'collected-archive',
    displayFileName: archive.projectFile.name,
    projectFileName: archive.projectFile.name,
    persisted: true,
    handle: archive.projectHandle as unknown as LocalProjectFileHandle,
    collectedRestore: {
      root: archive.root,
      manifest: archive.manifest,
      complete: archive.complete,
    },
  }, generation, deps)
}

export function canRememberProjectFiles(): boolean {
  return supportsLocalProjectFiles()
}

/** Choose a reusable Myrelith or legacy project handle from the Resume click. */
export async function chooseProjectFile(
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const generation = beginProjectRead(deps)
  try {
    const selection = await deps.pickProjectFile()
    if (generation !== operationGeneration) return { status: 'cancelled' }
    return readProjectCandidateFile(selection.file, {
      origin: 'file',
      displayFileName: selection.file.name,
      projectFileName: selection.file.name,
      persisted: true,
      handle: selection.handle,
    }, generation, deps)
  } catch (cause) {
    if (generation !== operationGeneration) return { status: 'cancelled' }
    if (isLocalProjectPickerCancellation(cause)) {
      useProjectSessionStore.setState({ phase: 'idle', error: null })
      return { status: 'cancelled' }
    }
    const message = `Could not choose a project: ${errorMessage(cause)}`
    useProjectSessionStore.setState({ phase: 'error', error: message })
    return { status: 'failed', message }
  }
}

async function finishRecentProjectOpen(
  record: RecentProjectRecord,
  permission: Promise<LocalProjectPermission>,
  generation: number,
  deps: ProjectControllerDeps,
): Promise<ProjectActionResult> {
  try {
    if (await permission !== 'granted') {
      throw new Error('Access to this recent project was not granted')
    }
    if (generation !== operationGeneration) return { status: 'cancelled' }
    const file = await record.handle.getFile()
    if (generation !== operationGeneration) return { status: 'cancelled' }
    return readProjectCandidateFile(file, {
      origin: 'recent',
      displayFileName: file.name,
      projectFileName: file.name,
      persisted: true,
      expectedDocumentId: record.documentId,
      handle: record.handle,
      projectBindingId: record.projectBindingId
        ?? legacyLocalProjectBindingId(record.documentId),
    }, generation, deps)
  } catch (cause) {
    if (generation !== operationGeneration) return { status: 'cancelled' }
    return failProjectRead(`Could not open "${record.fileName}": ${errorMessage(cause)}`)
  }
}

/** Open a cached recent handle; permission starts synchronously in this click. */
export function openRecentProject(
  documentId: string,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const record = deps.getRecentProject(documentId)
  if (!record) {
    const message = 'This recent project is no longer available locally'
    useProjectSessionStore.setState({ phase: 'error', error: message })
    return Promise.resolve({ status: 'failed', message })
  }
  const generation = beginProjectRead(deps)
  let permission: Promise<LocalProjectPermission>
  try {
    // Keep the permission request before the first await so Chrome retains the
    // user activation from this Recent project's Open button.
    permission = deps.requestProjectPermission(record.handle)
  } catch (cause) {
    permission = Promise.reject(cause)
  }
  return finishRecentProjectOpen(record, permission, generation, deps)
}

/** Offer, but never silently activate, the newest valid local recovery copy. */
export async function openRecoveryProject(
  journalId: string,
  deps: ProjectControllerDeps = realDeps,
): Promise<ProjectActionResult> {
  const record = deps.getRecoveryJournal(journalId)
  if (!record) {
    const message = 'This recovery copy is no longer available locally'
    useProjectSessionStore.setState({ phase: 'error', error: message })
    return { status: 'failed', message }
  }
  const generation = beginProjectRead(deps)
  const generations = [...record.generations].reverse()
  let lastError: unknown = new Error('No complete recovery snapshot is available')
  for (const recovery of generations) {
    try {
      return await prepareProjectCandidate(recovery.serializedProject, {
        origin: 'recovery',
        displayFileName: record.projectFileName ?? 'Local recovery copy',
        projectFileName: record.projectFileName,
        persisted: false,
        expectedDocumentId: record.documentId,
        recoveryJournalId: record.journalId,
        recoverySnapshotId: recovery.snapshotId,
        recoveryCapturedAt: recovery.capturedAt,
        projectBindingId: recovery.projectBindingId
          ?? record.projectBindingId
          ?? legacyLocalProjectBindingId(record.documentId),
      }, generation, deps)
    } catch (cause) {
      lastError = cause
    }
  }
  if (generation !== operationGeneration) return { status: 'cancelled' }
  return failProjectRead(`Could not open the recovery copy: ${errorMessage(lastError)}`)
}
