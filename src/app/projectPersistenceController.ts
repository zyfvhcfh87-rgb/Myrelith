/**
 * Portable project persistence composition root.
 *
 * The writable file handle is deliberately controller-local: it is a
 * session capability, not serializable editor state. The first Save and every
 * Save As use the picker path. Once that explicit grant succeeds, later
 * document/media changes are written back after a short debounce.
 */

import { errorMessage, hasErrorName } from '../domain/errors'
import { windowsSafeFileStem } from '../domain/fileNames'
import {
  createProjectFileSnapshot,
  PROJECT_FILE_EXTENSION,
  serializeProjectFile,
} from '../domain/projectFile'
import { useDocumentStore } from '../state/documentStore'
import { useMediaStore } from '../state/mediaStore'
import { useProjectSessionStore, type RecoveryOwnership } from '../state/projectSessionStore'
import {
  LOCAL_PROJECT_RECORD_VERSION,
  RecoveryChangedError,
  localProjectStorage,
  type LocalProjectFileHandle,
} from './localProjectStorage'
import { legacyLocalProjectBindingId } from './localProjectProvenance'
import {
  browserProjectTabDeps,
  coordinateProjectTabs,
  type ProjectTabCoordination,
  type ProjectTabDeps,
} from './projectTabCoordination'

export const LIVE_SAVE_DELAY_MS = 800
export const RECOVERY_SAVE_DELAY_MS = 500

export interface ProjectWritableFileStream {
  write(data: string): Promise<void>
  close(): Promise<void>
  abort?(reason?: unknown): Promise<void>
}

export interface ProjectWritableFileHandle {
  readonly name: string
  readonly kind?: 'file'
  getFile?(): Promise<File>
  createWritable(): Promise<ProjectWritableFileStream>
}

export interface ProjectRecoverySnapshot {
  journalId: string
  snapshotId: string
  expectedSnapshotId: string | null
  documentId: string
  projectName: string
  projectFileName: string | null
  capturedAt: number
  serializedProject: string
  projectBindingId: string
}

export interface RecentProjectBookmark {
  documentId: string
  projectName: string
  fileName: string
  lastOpenedAt: number
  handle: ProjectWritableFileHandle
  projectBindingId: string
}

export interface ProjectPersistenceDeps {
  tabs?: ProjectTabDeps
  supportsSavePicker(): boolean
  pickSaveFile(suggestedName: string): Promise<ProjectWritableFileHandle>
  download(serialized: string, fileName: string): void
  now(): number
  setTimer(callback: () => void, delayMilliseconds: number): number
  clearTimer(timer: number): void
  addBeforeUnload(handler: (event: BeforeUnloadEvent) => void): void
  removeBeforeUnload(handler: (event: BeforeUnloadEvent) => void): void
  createRecoveryJournalId(): string
  createRecoverySnapshotId(): string
  appendRecoverySnapshot(snapshot: ProjectRecoverySnapshot): Promise<void>
  latestRecoverySnapshotId?(journalId: string): Promise<string | null>
  deleteRecoveryJournal(journalId: string, expectedSnapshotId: string): Promise<void>
  rememberRecentProject(bookmark: RecentProjectBookmark): Promise<void>
}

export interface ProjectPersistenceSession {
  fileName: string | null
  persisted: boolean
  recoveryJournalId?: string
  recoverySnapshotId?: string
  recoveryCapturedAt?: number | null
  projectBindingId?: string
}

export type ProjectSaveResult =
  | { status: 'saved'; fileName: string; liveSaveEnabled: boolean }
  | { status: 'downloaded'; fileName: string; liveSaveEnabled: boolean }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string }

interface SavePickerOptions {
  suggestedName: string
  excludeAcceptAllOption: boolean
  types: Array<{
    description: string
    accept: Record<string, string[]>
  }>
}

type SavePickerWindow = Window & {
  showSaveFilePicker?: (
    options: SavePickerOptions,
  ) => Promise<ProjectWritableFileHandle>
}

function browserWindow(): SavePickerWindow {
  return window as SavePickerWindow
}

function downloadProject(serialized: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([serialized], {
    type: 'application/json',
  }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.hidden = true
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

const realDeps: ProjectPersistenceDeps = {
  get tabs() { return browserProjectTabDeps() },
  supportsSavePicker: () => (
    typeof browserWindow().showSaveFilePicker === 'function'
  ),
  pickSaveFile: async (suggestedName) => {
    const picker = browserWindow().showSaveFilePicker
    if (!picker) throw new Error('This browser cannot choose a writable file')
    return picker.call(window, {
      suggestedName,
      excludeAcceptAllOption: true,
      types: [{
        description: 'Myrelith project',
        accept: { 'application/json': [PROJECT_FILE_EXTENSION] },
      }],
    })
  },
  download: downloadProject,
  now: () => Date.now(),
  setTimer: (callback, delayMilliseconds) => (
    window.setTimeout(callback, delayMilliseconds)
  ),
  clearTimer: (timer) => window.clearTimeout(timer),
  addBeforeUnload: (handler) => window.addEventListener('beforeunload', handler),
  removeBeforeUnload: (handler) => window.removeEventListener('beforeunload', handler),
  createRecoveryJournalId: () => `recovery_${crypto.randomUUID()}`,
  createRecoverySnapshotId: () => `snapshot_${crypto.randomUUID()}`,
  appendRecoverySnapshot: async (snapshot) => {
    await localProjectStorage.appendRecoverySnapshot(snapshot)
  },
  latestRecoverySnapshotId: (journalId) => localProjectStorage.latestRecoverySnapshotId(journalId),
  deleteRecoveryJournal: (journalId, expectedSnapshotId) => (
    localProjectStorage.deleteRecoveryJournal(journalId, expectedSnapshotId)
  ),
  rememberRecentProject: async (bookmark) => {
    const { handle } = bookmark
    if (
      handle.kind !== 'file'
      || typeof handle.getFile !== 'function'
    ) {
      return
    }
    await localProjectStorage.rememberRecentProject({
      version: LOCAL_PROJECT_RECORD_VERSION,
      documentId: bookmark.documentId,
      projectName: bookmark.projectName,
      fileName: bookmark.fileName,
      lastOpenedAt: bookmark.lastOpenedAt,
      handle: handle as LocalProjectFileHandle,
      projectBindingId: bookmark.projectBindingId,
    })
  },
}

/** Windows-safe, extension-stable default for both picker and fallback. */
export function projectFileName(projectName: string): string {
  const base = windowsSafeFileStem(
    projectName
      .trim()
      .replace(/[. ]+$/g, '')
      .replace(/\.(?:myrelith|webcut)$/i, ''),
    80,
  )
  return `${base || 'untitled-project'}${PROJECT_FILE_EXTENSION}`
}

interface SaveOperation {
  generation: number
  kind: 'current' | 'save-as' | 'live'
}

interface CapturedProjectSnapshot {
  serialized: string
  revision: number
  documentId: string
  projectName: string
}

export class ProjectPersistenceController {
  private readonly deps: ProjectPersistenceDeps
  private active = false
  private generation = 0
  private revision = 0
  private persistedRevision = 0
  private handle: ProjectWritableFileHandle | null = null
  private timer: number | null = null
  private recoveryTimer: number | null = null
  private operation: SaveOperation | null = null
  private activeWrite: Promise<ProjectSaveResult> | null = null
  private activeRecoveryWrite: Promise<void> | null = null
  private activeRecoveryWriteGeneration = -1
  private recoveryFollowUp = false
  private recoveryRevision = 0
  private recoveryJournalId: string | null = null
  private recoverySnapshotId: string | null = null
  private paused = false
  private projectBindingId: string | null = null
  private unsubscribeDocument: (() => void) | null = null
  private unsubscribeMedia: (() => void) | null = null
  private beforeUnloadAttached = false
  private coordination: ProjectTabCoordination | null = null
  private ownership: RecoveryOwnership = 'checking'
  private activeDiscard: Promise<void> | null = null

  private get canWrite(): boolean {
    return this.ownership === 'owned'
  }

  private get canRecover(): boolean {
    // Without a lock, setOwnership always isolates the session first.
    return this.canWrite || this.ownership === 'unavailable'
  }

  private forkRecovery(): void {
    this.recoveryJournalId = this.deps.createRecoveryJournalId()
    this.recoverySnapshotId = null
    this.recoveryRevision = this.persistedRevision
    useProjectSessionStore.setState({ recoveryPhase: 'idle', lastRecoveryAt: null })
  }

  private coordinate(): void {
    const tabs = this.deps.tabs
    if (!tabs) {
      this.setOwnership('unavailable')
      return
    }
    this.coordination = coordinateProjectTabs(
      useDocumentStore.getState().project.id,
      (ownership, message) => {
        if (!tabs.locks) {
          // A channel can warn about a peer, but cannot establish exclusive
          // access. Both peers can safely keep separate session journals.
          if (this.ownership !== 'unavailable') this.setOwnership('unavailable')
        } else if (ownership === 'owned' && this.recoverySnapshotId && this.recoveryJournalId) {
          void this.verifyRecovery(this.recoveryJournalId, this.recoverySnapshotId)
        } else {
          this.setOwnership(ownership, message)
        }
      },
      tabs,
    )
  }

  private async verifyRecovery(journalId: string, snapshotId: string): Promise<void> {
    // Home may have sat open while another editor advanced this journal.
    // Keep ownership in 'checking' until we have read under the Web Lock.
    const generation = this.generation
    let current: string | null | undefined
    try {
      current = await this.deps.latestRecoverySnapshotId?.(journalId)
    } catch {
      // Unreadable state cannot authorize reusing or deleting a journal.
    }
    if (!this.active || this.generation !== generation) return
    if (current !== snapshotId) this.forkRecovery()
    this.setOwnership('owned')
  }

  private setOwnership(ownership: RecoveryOwnership, message?: string): void {
    const previous = this.ownership
    this.ownership = ownership
    if (ownership === 'conflict') {
      if (previous !== 'conflict') {
        // A later handoff must never overwrite a recovered lineage or a file
        // that the primary tab may have changed since we opened this project.
        this.cancelTimers()
        if (this.operation) this.finishCancelledOperation(this.operation)
        this.handle = null
        this.forkRecovery()
      }
      useProjectSessionStore.setState({
        recoveryOwnership: ownership,
        multiTabConflictMessage: message ?? (previous === 'conflict'
          ? 'This project is still open in another tab.'
          : 'This project is open in another tab.'),
        liveSaveEnabled: false,
        lastRecoveryAt: null,
      })
      return
    }
    if (ownership === 'unavailable' && this.recoverySnapshotId) this.forkRecovery()
    useProjectSessionStore.setState({
      recoveryOwnership: ownership,
      multiTabConflictMessage: null,
      liveSaveEnabled: this.canWrite && this.handle !== null,
    })
    this.schedulePendingWrites()
  }

  takeOverRecoveryOwnership(): void {
    if (this.active && !this.paused && this.ownership === 'conflict') {
      this.coordination?.retry()
    }
  }

  private cancelTimers(): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = null
    if (this.recoveryTimer !== null) this.deps.clearTimer(this.recoveryTimer)
    this.recoveryTimer = null
  }

  private releaseOwnership(): void {
    this.cancelTimers()
    this.handle = null
    this.ownership = 'checking'
    const writes = [this.activeWrite, this.activeRecoveryWrite, this.activeDiscard]
    this.coordination?.dispose(writes.some(Boolean) ? Promise.allSettled(writes) : undefined)
    this.coordination = null
  }

  // beforeunload can be cancelled by the user. Only pagehide confirms exit.
  private readonly onPageHide = (): void => {
    this.releaseOwnership()
    // A grant or write finishing after suspension cannot re-adopt its file.
    this.generation++
    this.operation = null
    // An in-flight append can commit after this generation stops observing
    // completions. Never resume with its pre-write snapshot as our head.
    if (this.activeRecoveryWrite) this.forkRecovery()
    this.recoveryFollowUp = false
    useProjectSessionStore.setState({
      savePhase: 'idle',
      recoveryPhase: 'idle',
      recoveryOwnership: 'checking',
      multiTabConflictMessage: null,
      liveSaveEnabled: false,
    })
  }

  private readonly onPageShow = (): void => {
    if (this.active && this.ownership === 'checking' && !this.coordination) this.coordinate()
  }

  private readonly beforeUnloadHandler = (event: BeforeUnloadEvent): void => {
    event.preventDefault()
    event.returnValue = true
  }

  constructor(deps: ProjectPersistenceDeps) {
    this.deps = deps
  }

  startSession(session: ProjectPersistenceSession): void {
    this.suspendSession()
    this.active = true
    this.revision = 0
    this.persistedRevision = session.persisted ? 0 : -1
    if (session.recoveryJournalId && session.recoverySnapshotId) {
      this.recoveryJournalId = session.recoveryJournalId
      this.recoverySnapshotId = session.recoverySnapshotId
      this.recoveryRevision = 0
    } else {
      this.recoveryJournalId = this.deps.createRecoveryJournalId()
      this.recoverySnapshotId = null
      this.recoveryRevision = this.persistedRevision
    }
    this.projectBindingId = session.projectBindingId
      ?? legacyLocalProjectBindingId(useDocumentStore.getState().project.id)
    this.recoveryFollowUp = false
    this.unsubscribeDocument = useDocumentStore.subscribe((state, previous) => {
      if (state.project !== previous.project) this.markDirty()
    })
    this.unsubscribeMedia = useMediaStore.subscribe((state, previous) => {
      if (
        state.descriptors !== previous.descriptors
        || state.collections !== previous.collections
      ) this.markDirty()
    })
    const hasUnsavedChanges = !session.persisted
    useProjectSessionStore.setState({
      activeProjectFileName: session.fileName,
      hasUnsavedChanges,
      savePhase: 'idle',
      liveSaveEnabled: false,
      lastSavedAt: null,
      saveError: null,
      recoveryOwnership: 'checking',
      multiTabConflictMessage: null,
      recoveryPhase: 'idle',
      lastRecoveryAt: session.recoveryCapturedAt ?? null,
      recoveryError: null,
    })
    this.syncBeforeUnload(hasUnsavedChanges)
    window.addEventListener('pagehide', this.onPageHide)
    window.addEventListener('pageshow', this.onPageShow)
    this.coordinate()
  }

  suspendSession(): void {
    this.generation++
    this.active = false
    if (this.unsubscribeDocument) {
      window.removeEventListener('pagehide', this.onPageHide)
      window.removeEventListener('pageshow', this.onPageShow)
      this.releaseOwnership()
      useProjectSessionStore.setState({
        recoveryOwnership: 'unavailable',
        multiTabConflictMessage: null,
        liveSaveEnabled: false,
      })
    }
    this.unsubscribeDocument?.()
    this.unsubscribeDocument = null
    this.unsubscribeMedia?.()
    this.unsubscribeMedia = null
    this.handle = null
    this.operation = null
    this.recoveryJournalId = null
    this.recoverySnapshotId = null
    this.projectBindingId = null
    // Follow-up belongs to the session that requested it. A still-running
    // write from this now-abandoned generation cannot consume the next
    // session's recovery request.
    this.recoveryFollowUp = false
    this.paused = false
    this.syncBeforeUnload(false)
  }

  /** Stop new writes immediately and wait for an already-open stream. */
  async pauseSession(): Promise<void> {
    if (!this.active) return
    if (this.paused) {
      await Promise.all([
        this.activeWrite ?? Promise.resolve(),
        this.activeRecoveryWrite?.catch(() => undefined) ?? Promise.resolve(),
      ])
      return
    }
    this.paused = true
    this.cancelTimers()
    const activeWrite = this.activeWrite
    const activeRecoveryWrite = this.activeRecoveryWrite
    if (this.operation && !activeWrite) {
      // A picker may still be open, but it no longer owns this session.
      this.operation = null
      useProjectSessionStore.setState({ savePhase: 'idle', saveError: null })
    }
    await Promise.all([
      activeWrite ?? Promise.resolve(),
      activeRecoveryWrite?.catch(() => undefined) ?? Promise.resolve(),
    ])
  }

  /** Restore the retained handle after an editor-exit attempt fails. */
  resumeSession(): void {
    if (!this.active || !this.paused) return
    this.paused = false
    this.schedulePendingWrites()
  }

  private schedulePendingWrites(): void {
    if (
      useProjectSessionStore.getState().hasUnsavedChanges
      && this.handle
      && !this.operation
      && !this.activeWrite
    ) {
      this.scheduleLiveSave()
    }
    if (this.revision !== this.recoveryRevision) this.scheduleRecovery()
  }

  private async deleteCurrentRecovery(journalId: string): Promise<void> {
    const expected = this.recoverySnapshotId
    if (!expected) return
    const generation = this.generation
    const discard = this.deps.deleteRecoveryJournal(journalId, expected)
    this.activeDiscard = discard
    try {
      await discard
      if (this.generation === generation && this.recoverySnapshotId === expected) {
        this.recoverySnapshotId = null
      }
    } catch (cause) {
      if (!(cause instanceof RecoveryChangedError)) throw cause
      // Another generation owns the journal. Leave it intact and let the
      // current file save or intentional exit finish normally.
      if (this.generation === generation && this.recoveryJournalId === journalId) this.forkRecovery()
    } finally {
      if (this.activeDiscard === discard) this.activeDiscard = null
    }
  }

  /** Remove this editing lineage only after any in-flight recovery write ends. */
  async discardRecovery(): Promise<void> {
    const journalId = this.recoveryJournalId
    if (!journalId || !this.canRecover) return
    const pending = this.activeRecoveryWrite
    if (pending) {
      try {
        await pending
      } catch {
        // Deleting the journal is still the useful intentional-discard action.
      }
    }
    if (journalId !== this.recoveryJournalId || !this.canRecover) return
    await this.deleteCurrentRecovery(journalId)
    if (journalId !== this.recoveryJournalId || !this.canRecover) return
    // Caller owns when this is safe. Leave only discards after teardown
    // succeeds; if this session is later resumed, keep dirty work eligible
    // for a fresh recovery write.
    this.recoveryRevision = useProjectSessionStore.getState().hasUnsavedChanges
      ? this.revision - 1
      : this.revision
    useProjectSessionStore.setState({
      recoveryPhase: 'idle',
      lastRecoveryAt: null,
      recoveryError: null,
    })
  }

  async save(): Promise<ProjectSaveResult> {
    if (!this.active) return this.inactiveResult()
    if (!this.handle || !this.canWrite) return this.saveAs()
    const operation = this.beginOperation('current')
    if (!operation) return this.busyResult()
    return this.trackWrite(this.writeToHandle(operation, this.handle, false))
  }

  async saveAs(): Promise<ProjectSaveResult> {
    if (!this.active) return this.inactiveResult()
    const operation = this.beginOperation('save-as')
    if (!operation) return this.busyResult()

    // While another tab owns the project, Save As can still download a
    // separate copy without acquiring a writable handle or clearing recovery.
    if (!this.canWrite || !this.deps.supportsSavePicker()) {
      return this.downloadFallback(operation)
    }

    let target: ProjectWritableFileHandle
    try {
      // Keep the picker first in this async path: transient user activation
      // must still be present when the browser checks this call.
      target = await this.deps.pickSaveFile(this.suggestedFileName())
    } catch (cause) {
      if (hasErrorName(cause, 'AbortError')) {
        this.finishCancelledOperation(operation)
        return { status: 'cancelled' }
      }
      return this.failOperation(operation, cause)
    }
    if (!this.operationIsCurrent(operation)) return { status: 'cancelled' }
    if (!this.canWrite) {
      this.finishCancelledOperation(operation)
      return { status: 'cancelled' }
    }
    return this.trackWrite(this.writeToHandle(operation, target, true))
  }

  private suggestedFileName(): string {
    const session = useProjectSessionStore.getState()
    return session.activeProjectFileName
      ?? projectFileName(session.activeProjectName ?? 'Untitled project')
  }

  private capture(): CapturedProjectSnapshot {
    const revision = this.revision
    const media = useMediaStore.getState()
    const project = createProjectFileSnapshot(
      useDocumentStore.getState().project,
      media.descriptors.values(),
      media.collections,
    )
    return {
      serialized: serializeProjectFile(project),
      revision,
      documentId: project.id,
      projectName: project.name,
    }
  }

  private beginOperation(kind: SaveOperation['kind']): SaveOperation | null {
    if (this.operation || this.paused) return null
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = null
    const operation = { generation: this.generation, kind }
    this.operation = operation
    useProjectSessionStore.setState({ savePhase: 'saving', saveError: null })
    return operation
  }

  private trackWrite(
    write: Promise<ProjectSaveResult>,
  ): Promise<ProjectSaveResult> {
    this.activeWrite = write
    void write.then(() => {
      if (this.activeWrite === write) this.activeWrite = null
    })
    return write
  }

  private operationIsCurrent(operation: SaveOperation): boolean {
    return this.active
      && this.operation === operation
      && operation.generation === this.generation
  }

  private async writeToHandle(
    operation: SaveOperation,
    target: ProjectWritableFileHandle,
    adoptTarget: boolean,
  ): Promise<ProjectSaveResult> {
    if (!this.operationIsCurrent(operation)) return { status: 'cancelled' }
    let writable: ProjectWritableFileStream | null = null
    try {
      const snapshot = this.capture()
      writable = await target.createWritable()
      await writable.write(snapshot.serialized)
      await writable.close()
      writable = null
      if (!this.operationIsCurrent(operation)) return { status: 'cancelled' }
      if (adoptTarget) this.handle = target
      await Promise.all([
        this.rememberRecentBestEffort(snapshot, target),
        this.clearRecoveryAfterSuccessfulSave(snapshot, operation),
      ])
      if (!this.operationIsCurrent(operation)) return { status: 'cancelled' }
      this.completeSave(operation, snapshot.revision, target.name)
      return {
        status: 'saved',
        fileName: target.name,
        liveSaveEnabled: this.canWrite && this.handle !== null,
      }
    } catch (cause) {
      if (writable?.abort) {
        try {
          await writable.abort(cause)
        } catch {
          // Preserve the write failure as the useful error.
        }
      }
      return this.failOperation(operation, cause)
    }
  }

  private downloadFallback(operation: SaveOperation): ProjectSaveResult {
    try {
      const snapshot = this.capture()
      const fileName = this.canWrite || !this.deps.supportsSavePicker()
        ? this.suggestedFileName()
        : projectFileName(`${snapshot.projectName} copy`)
      this.deps.download(snapshot.serialized, fileName)
      this.completeDownloadCopy(operation, fileName)
      return {
        status: 'downloaded',
        fileName,
        liveSaveEnabled: this.canWrite && this.handle !== null,
      }
    } catch (cause) {
      return this.failOperation(operation, cause)
    }
  }

  private completeDownloadCopy(
    operation: SaveOperation,
    fileName: string,
  ): void {
    if (!this.operationIsCurrent(operation)) return
    const hasUnsavedChanges = this.revision !== this.persistedRevision
    this.operation = null
    useProjectSessionStore.setState({
      activeProjectFileName: fileName,
      hasUnsavedChanges,
      savePhase: 'idle',
      liveSaveEnabled: this.canWrite && this.handle !== null,
      lastSavedAt: this.deps.now(),
      saveError: null,
    })
    this.syncBeforeUnload(hasUnsavedChanges)
    if (hasUnsavedChanges && this.handle) this.scheduleLiveSave()
  }

  private completeSave(
    operation: SaveOperation,
    savedRevision: number,
    fileName: string,
  ): void {
    if (!this.operationIsCurrent(operation)) return
    this.persistedRevision = savedRevision
    const hasUnsavedChanges = this.revision !== this.persistedRevision
    this.operation = null
    useProjectSessionStore.setState({
      activeProjectFileName: fileName,
      hasUnsavedChanges,
      savePhase: 'idle',
      liveSaveEnabled: this.canWrite && this.handle !== null,
      lastSavedAt: this.deps.now(),
      saveError: null,
    })
    this.syncBeforeUnload(hasUnsavedChanges)
    if (hasUnsavedChanges && this.handle) this.scheduleLiveSave()
  }

  private async rememberRecentBestEffort(
    snapshot: CapturedProjectSnapshot,
    handle: ProjectWritableFileHandle,
  ): Promise<void> {
    try {
      await this.deps.rememberRecentProject({
        documentId: snapshot.documentId,
        projectName: snapshot.projectName,
        fileName: handle.name,
        lastOpenedAt: this.deps.now(),
        handle,
        projectBindingId: this.requireProjectBindingId(),
      })
    } catch (cause) {
      console.warn('Could not add the saved project to Recent projects', cause)
    }
  }

  private async clearRecoveryAfterSuccessfulSave(
    snapshot: CapturedProjectSnapshot,
    operation: SaveOperation,
  ): Promise<void> {
    const journalId = this.recoveryJournalId
    if (!journalId || !this.canWrite) return
    const pendingRecovery = this.activeRecoveryWrite
    // Only the current generation can still write this journal. Waiting on a
    // replaced session's write keeps this session's recovery timer armed, so
    // a new append can race the delete below and revive the journal.
    if (
      pendingRecovery
      && this.activeRecoveryWriteGeneration === this.generation
    ) {
      try {
        await pendingRecovery
      } catch {
        // The user-file write already succeeded. Recovery errors remain a
        // separate status and must never turn that durable save into failure.
      }
    }
    if (
      !this.operationIsCurrent(operation)
      || !this.canWrite
      || this.recoveryJournalId !== journalId
      || this.revision !== snapshot.revision
    ) {
      return
    }
    // A manual Save can finish before the pending recovery debounce. Cancel
    // that older timer before deleting the now-redundant journal so it cannot
    // recreate a recovery copy for already-saved work.
    if (this.recoveryTimer !== null) {
      this.deps.clearTimer(this.recoveryTimer)
      this.recoveryTimer = null
    }
    try {
      await this.deleteCurrentRecovery(journalId)
      if (!this.operationIsCurrent(operation)) return
      this.recoveryRevision = snapshot.revision
      useProjectSessionStore.setState({
        recoveryPhase: 'idle',
        lastRecoveryAt: null,
        recoveryError: null,
      })
    } catch (cause) {
      const message = `Could not clear the recovery copy: ${errorMessage(cause)}`
      if (this.operationIsCurrent(operation)) {
        useProjectSessionStore.setState({
          recoveryPhase: 'error',
          recoveryError: message,
        })
      }
      console.warn(message, cause)
    } finally {
      if (
        this.operationIsCurrent(operation)
        && this.revision !== snapshot.revision
      ) {
        this.scheduleRecovery()
      }
    }
  }

  private finishCancelledOperation(operation: SaveOperation): void {
    if (!this.operationIsCurrent(operation)) return
    this.operation = null
    useProjectSessionStore.setState({ savePhase: 'idle', saveError: null })
    if (
      useProjectSessionStore.getState().hasUnsavedChanges
      && this.handle
    ) {
      this.scheduleLiveSave()
    }
  }

  private failOperation(
    operation: SaveOperation,
    cause: unknown,
  ): { status: 'failed'; message: string } {
    const message = `Could not save the project: ${errorMessage(cause)}`
    if (this.operationIsCurrent(operation)) {
      const hasUnsavedChanges = this.revision !== this.persistedRevision
      this.operation = null
      useProjectSessionStore.setState({
        hasUnsavedChanges,
        savePhase: 'error',
        saveError: message,
      })
      this.syncBeforeUnload(hasUnsavedChanges)
      if (
        hasUnsavedChanges
        && this.handle
        && !this.paused
        && operation.kind === 'save-as'
      ) {
        this.scheduleLiveSave()
      }
    }
    return { status: 'failed', message }
  }

  private markDirty(): void {
    if (!this.active) return
    this.revision++
    useProjectSessionStore.setState({ hasUnsavedChanges: true })
    this.syncBeforeUnload(true)
    this.scheduleRecovery()
    if (!this.handle) return
    if (this.operation) return
    this.scheduleLiveSave()
  }

  private scheduleLiveSave(): void {
    if (!this.active || !this.handle || this.paused || !this.canWrite) return
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = this.deps.setTimer(() => {
      this.timer = null
      void this.runLiveSave()
    }, LIVE_SAVE_DELAY_MS)
  }

  private scheduleRecovery(): void {
    if (!this.active || !this.recoveryJournalId || this.paused || !this.canRecover) return
    if (this.recoveryTimer !== null) {
      this.deps.clearTimer(this.recoveryTimer)
    }
    this.recoveryTimer = this.deps.setTimer(() => {
      this.recoveryTimer = null
      void this.runRecoverySave()
    }, RECOVERY_SAVE_DELAY_MS)
  }

  private async runRecoverySave(): Promise<void> {
    const journalId = this.recoveryJournalId
    if (!this.active || !journalId || this.paused || !this.canRecover) return
    // A save that is clearing the old head schedules any newer edit when
    // deletion finishes. Appending now would race the generation check.
    if (this.activeDiscard && this.operation) return
    const generation = this.generation
    if (
      this.activeRecoveryWrite
      && this.activeRecoveryWriteGeneration === generation
    ) {
      this.recoveryFollowUp = true
      return
    }

    this.recoveryFollowUp = false
    let snapshot: CapturedProjectSnapshot
    let input: ProjectRecoverySnapshot
    try {
      snapshot = this.capture()
      input = {
        journalId,
        snapshotId: this.deps.createRecoverySnapshotId(),
        expectedSnapshotId: this.recoverySnapshotId,
        documentId: snapshot.documentId,
        projectName: snapshot.projectName,
        projectFileName: useProjectSessionStore.getState().activeProjectFileName,
        capturedAt: this.deps.now(),
        serializedProject: snapshot.serialized,
        projectBindingId: this.requireProjectBindingId(),
      }
    } catch (cause) {
      if (
        this.active
        && generation === this.generation
        && journalId === this.recoveryJournalId
      ) {
        useProjectSessionStore.setState({
          recoveryPhase: 'error',
          recoveryError: `Could not update the recovery copy: ${errorMessage(cause)}`,
        })
      }
      return
    }
    useProjectSessionStore.setState({
      recoveryPhase: 'saving',
      recoveryError: null,
    })
    const write = Promise.resolve().then(() => this.deps.appendRecoverySnapshot(input))
    this.activeRecoveryWrite = write
    this.activeRecoveryWriteGeneration = generation
    let succeeded = false

    try {
      await write
      succeeded = true
      if (
        this.active
        && generation === this.generation
        && journalId === this.recoveryJournalId
      ) {
        this.recoverySnapshotId = input.snapshotId
        this.recoveryRevision = snapshot.revision
        useProjectSessionStore.setState({
          recoveryPhase: 'idle',
          lastRecoveryAt: this.deps.now(),
          recoveryError: null,
        })
      }
    } catch (cause) {
      if (
        this.active
        && generation === this.generation
        && journalId === this.recoveryJournalId
      ) {
        if (cause instanceof RecoveryChangedError) {
          this.forkRecovery()
          this.scheduleRecovery()
          return
        }
        useProjectSessionStore.setState({
          recoveryPhase: 'error',
          recoveryError: `Could not update the recovery copy: ${errorMessage(cause)}`,
        })
      }
    } finally {
      if (this.activeRecoveryWrite === write) {
        this.activeRecoveryWrite = null
        this.activeRecoveryWriteGeneration = -1
      }
      if (
        this.active
        && generation === this.generation
        && journalId === this.recoveryJournalId
        && !this.paused
        && (
          this.recoveryFollowUp
          || (succeeded && this.revision !== this.recoveryRevision)
        )
      ) {
        this.scheduleRecovery()
      }
    }
  }

  private requireProjectBindingId(): string {
    if (!this.projectBindingId) throw new Error('Project binding is unavailable')
    return this.projectBindingId
  }

  private async runLiveSave(): Promise<void> {
    const target = this.handle
    if (!this.active || !target || this.paused || !this.canWrite) return
    const operation = this.beginOperation('live')
    if (!operation) return
    await this.trackWrite(this.writeToHandle(operation, target, false))
  }

  private syncBeforeUnload(shouldAttach: boolean): void {
    if (shouldAttach === this.beforeUnloadAttached) return
    if (shouldAttach) {
      this.deps.addBeforeUnload(this.beforeUnloadHandler)
    } else {
      this.deps.removeBeforeUnload(this.beforeUnloadHandler)
    }
    this.beforeUnloadAttached = shouldAttach
  }

  private inactiveResult(): { status: 'failed'; message: string } {
    return {
      status: 'failed',
      message: 'Could not save the project: no editor project is active',
    }
  }

  private busyResult(): { status: 'failed'; message: string } {
    return {
      status: 'failed',
      message: 'Could not save the project: another save is already running',
    }
  }
}

const controller = new ProjectPersistenceController(realDeps)

export function startProjectPersistenceSession(
  session: ProjectPersistenceSession,
): void {
  controller.startSession(session)
}

export function suspendProjectPersistenceSession(): void {
  controller.suspendSession()
}

export function pauseProjectPersistenceSession(): Promise<void> {
  return controller.pauseSession()
}

export function resumeProjectPersistenceSession(): void {
  controller.resumeSession()
}

export function discardProjectRecoverySession(): Promise<void> {
  return controller.discardRecovery()
}

export function takeOverProjectRecoveryOwnership(): void {
  controller.takeOverRecoveryOwnership()
}

export function saveActiveProject(): Promise<ProjectSaveResult> {
  return controller.save()
}

export function saveActiveProjectAs(): Promise<ProjectSaveResult> {
  return controller.saveAs()
}
