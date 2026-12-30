/**
 * Home-screen facade over origin-local recent handles and recovery journals.
 * Only compact summaries enter Zustand; capabilities and serialized snapshots
 * remain controller-local.
 */

import {
  useProjectLibraryStore,
  type LocalProjectPermission as LibraryPermission,
} from '../state/projectLibraryStore'
import {
  LOCAL_PROJECT_RECORD_VERSION,
  localProjectStorage,
  queryLocalProjectPermission,
  supportsLocalProjectFiles,
  type LocalProjectFileHandle,
  type LocalProjectPermission,
  type RecentProjectRecord,
  type RecoveryJournalRecord,
} from './localProjectStorage'
import {
  localDerivedStorage,
  type DisposableStorageEstimate,
} from './localDerivedStorage'
import { errorMessage } from '../domain/errors'
import { browserProjectTabDeps, withAvailableProjectLock, type ProjectTabDeps } from './projectTabCoordination'

interface BrowserStorageEstimate {
  usage: number | null
  quota: number | null
}

export interface ProjectLibraryControllerDeps {
  supportsRecentProjects(): boolean
  listRecentProjects(): Promise<RecentProjectRecord[]>
  listRecoveryJournals(): Promise<RecoveryJournalRecord[]>
  queryPermission(handle: LocalProjectFileHandle): Promise<LocalProjectPermission>
  rememberRecentProject(record: RecentProjectRecord): Promise<void>
  forgetRecentProject(documentId: string): Promise<void>
  locks?: ProjectTabDeps['locks']
  deleteRecoveryJournal(journalId: string, expectedSnapshotId: string): Promise<void>
  estimateBrowserStorage?(): Promise<BrowserStorageEstimate | null>
  estimateDisposableStorage?(): Promise<DisposableStorageEstimate>
  clearDisposableStorage?(): Promise<void>
}

export async function estimateBrowserStorage(): Promise<BrowserStorageEstimate | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return null
  const estimate = await navigator.storage.estimate()
  const normalize = (value: number | undefined): number | null => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : null
  )
  return { usage: normalize(estimate.usage), quota: normalize(estimate.quota) }
}

export function recoveryPayloadBytes(recoveries: readonly RecoveryJournalRecord[]): number {
  return recoveries.reduce((total, record) => (
    total + record.generations.reduce((generationTotal, generation) => (
      generationTotal + new TextEncoder().encode(
        generation.serializedProject,
      ).byteLength
    ), 0)
  ), 0)
}

const realDeps: ProjectLibraryControllerDeps = {
  supportsRecentProjects: supportsLocalProjectFiles,
  listRecentProjects: () => localProjectStorage.listRecentProjects(),
  listRecoveryJournals: () => localProjectStorage.listRecoveryJournals(),
  queryPermission: queryLocalProjectPermission,
  rememberRecentProject: (record) => (
    localProjectStorage.rememberRecentProject(record)
  ),
  forgetRecentProject: (documentId) => (
    localProjectStorage.forgetRecentProject(documentId)
  ),
  get locks() { return browserProjectTabDeps().locks },
  deleteRecoveryJournal: (journalId, expectedSnapshotId) => (
    localProjectStorage.deleteRecoveryJournal(journalId, expectedSnapshotId)
  ),
  estimateBrowserStorage,
  estimateDisposableStorage: () => localDerivedStorage.estimate(),
  clearDisposableStorage: () => localDerivedStorage.clear(),
}

export class ProjectLibraryController {
  private readonly deps: ProjectLibraryControllerDeps
  private generation = 0
  private recentRecords = new Map<string, RecentProjectRecord>()
  private recoveryRecords = new Map<string, RecoveryJournalRecord>()
  private activeRefresh: Promise<void> | null = null

  constructor(deps: ProjectLibraryControllerDeps) {
    this.deps = deps
  }

  refresh(force = false): Promise<void> {
    if (this.activeRefresh && !force) return this.activeRefresh
    const generation = ++this.generation
    const refresh = this.runRefresh(generation)
    this.activeRefresh = refresh
    const finish = (): void => {
      if (this.activeRefresh === refresh) this.activeRefresh = null
    }
    void refresh.then(finish, finish)
    return refresh
  }

  getRecentProject(documentId: string): RecentProjectRecord | null {
    return this.recentRecords.get(documentId) ?? null
  }

  getRecoveryJournal(journalId: string): RecoveryJournalRecord | null {
    return this.recoveryRecords.get(journalId) ?? null
  }

  async rememberRecentProject(
    project: Omit<RecentProjectRecord, 'version'>,
  ): Promise<void> {
    await this.deps.rememberRecentProject({
      ...project,
      version: LOCAL_PROJECT_RECORD_VERSION,
    })
    await this.refresh(true)
  }

  async forgetRecentProject(documentId: string): Promise<boolean> {
    try {
      await this.deps.forgetRecentProject(documentId)
      this.recentRecords.delete(documentId)
      await this.refresh(true)
      return true
    } catch (cause) {
      this.publishError(`Could not remove the recent project: ${errorMessage(cause)}`)
      return false
    }
  }

  private async discardReviewedCopy(entry: RecoveryJournalRecord | undefined): Promise<void> {
    const snapshotId = entry?.latestRawSnapshotId ?? entry?.generations.at(-1)?.snapshotId
    if (!entry || !snapshotId) throw new Error('This recovery copy is no longer available.')
    const locks = this.deps.locks
    if (!locks) throw new Error('This browser cannot verify exclusive access to the project.')
    const discarded = await withAvailableProjectLock(entry.documentId, locks, () =>
      this.deps.deleteRecoveryJournal(entry.journalId, snapshotId))
    if (!discarded) throw new Error('This project is open in another tab. Close it before discarding recovery.')
    this.recoveryRecords.delete(entry.journalId)
  }

  async deleteRecoveryJournal(journalId: string): Promise<boolean> {
    try {
      await this.discardReviewedCopy(this.recoveryRecords.get(journalId))
      await this.refresh(true)
      return true
    } catch (cause) {
      this.publishError(`Could not discard the recovery copy: ${errorMessage(cause)}`)
      return false
    }
  }

  async deleteRecoveryJournals(journalIds: readonly string[]): Promise<boolean> {
    const reviewed = [...new Set(journalIds)]
      .map((journalId) => this.recoveryRecords.get(journalId))
      .filter((entry) => entry !== undefined)
    if (reviewed.length === 0) return true
    // Multiple selected journals can belong to the same project.
    const failures: string[] = []
    for (const entry of reviewed) {
      try {
        await this.discardReviewedCopy(entry)
      } catch (cause) {
        failures.push(errorMessage(cause))
      }
    }
    await this.refresh(true)
    if (!failures.length) return true
    this.publishError(
      `Could not discard ${failures.length} of ${reviewed.length} selected recovery copies. ${failures[0]}`,
    )
    return false
  }

  async clearDisposableStorage(): Promise<boolean> {
    if (!this.deps.clearDisposableStorage) return true
    try {
      await this.deps.clearDisposableStorage()
      await this.refresh(true)
      return true
    } catch (cause) {
      this.publishError(`Could not clear disposable local data: ${errorMessage(cause)}`)
      return false
    }
  }

  private async runRefresh(generation: number): Promise<void> {
    const recentSupported = this.deps.supportsRecentProjects()
    useProjectLibraryStore.setState({
      phase: 'loading',
      recentProjectsSupported: recentSupported,
      error: null,
    })

    const [
      recentResult,
      recoveryResult,
      browserStorageResult,
      disposableStorageResult,
    ] = await Promise.allSettled([
      recentSupported
        ? this.deps.listRecentProjects()
        : Promise.resolve([] as RecentProjectRecord[]),
      this.deps.listRecoveryJournals(),
      this.deps.estimateBrowserStorage?.() ?? Promise.resolve(null),
      this.deps.estimateDisposableStorage?.()
        ?? Promise.resolve({ bytes: 0, itemCount: 0 }),
    ])
    if (generation !== this.generation) return

    const recent = recentResult.status === 'fulfilled' ? recentResult.value : []
    const recoveries = recoveryResult.status === 'fulfilled'
      ? recoveryResult.value
      : []
    const permissions = await Promise.all(recent.map(async (record) => {
      try {
        return await this.deps.queryPermission(record.handle)
      } catch {
        return 'unknown' as const
      }
    }))
    if (generation !== this.generation) return

    this.recentRecords = new Map(recent.map((record) => [
      record.documentId,
      record,
    ]))
    this.recoveryRecords = new Map(recoveries.map((record) => [
      record.journalId,
      record,
    ]))
    const errors: string[] = []
    if (recentResult.status === 'rejected') {
      errors.push(`Recent projects: ${errorMessage(recentResult.reason)}`)
    }
    if (recoveryResult.status === 'rejected') {
      errors.push(`Recovery copies: ${errorMessage(recoveryResult.reason)}`)
    }
    const storageErrors: string[] = []
    if (browserStorageResult.status === 'rejected') {
      storageErrors.push('Browser quota is unavailable.')
    }
    if (disposableStorageResult.status === 'rejected') {
      storageErrors.push('Disposable storage usage is unavailable.')
    }
    const browserStorage = browserStorageResult.status === 'fulfilled'
      ? browserStorageResult.value
      : null
    const disposableStorage = disposableStorageResult.status === 'fulfilled'
      ? disposableStorageResult.value
      : { bytes: 0, itemCount: 0 }
    const recoveryBytes = recoveryPayloadBytes(recoveries)
    const error = errors.length > 0 ? errors.join(' ') : null
    useProjectLibraryStore.setState({
      phase: error ? 'error' : 'ready',
      recentProjectsSupported: recentSupported,
      recentProjects: recent.map((record, index) => ({
        documentId: record.documentId,
        projectName: record.projectName,
        fileName: record.fileName,
        lastOpenedAt: record.lastOpenedAt,
        permission: permissions[index] as LibraryPermission,
      })),
      recoveries: recoveries.map((record) => ({
        journalId: record.journalId,
        documentId: record.documentId,
        projectName: record.projectName,
        projectFileName: record.projectFileName,
        updatedAt: record.updatedAt,
        generationCount: record.generations.length,
      })),
      storage: {
        browserUsageBytes: browserStorage?.usage ?? null,
        browserQuotaBytes: browserStorage?.quota ?? null,
        recoveryBytes,
        disposableBytes: disposableStorage.bytes,
        disposableItemCount: disposableStorage.itemCount,
        error: storageErrors.length > 0 ? storageErrors.join(' ') : null,
      },
      error,
    })
  }

  private publishError(message: string): void {
    useProjectLibraryStore.setState({ phase: 'error', error: message })
  }
}

const controller = new ProjectLibraryController(realDeps)

export function refreshProjectLibrary(): Promise<void> {
  return controller.refresh()
}

export function getRecentProjectRecord(
  documentId: string,
): RecentProjectRecord | null {
  return controller.getRecentProject(documentId)
}

export function getRecoveryJournalRecord(
  journalId: string,
): RecoveryJournalRecord | null {
  return controller.getRecoveryJournal(journalId)
}

export function rememberRecentProjectRecord(
  project: Omit<RecentProjectRecord, 'version'>,
): Promise<void> {
  return controller.rememberRecentProject(project)
}

export function forgetRecentProject(documentId: string): Promise<boolean> {
  return controller.forgetRecentProject(documentId)
}

export function discardRecoveryJournal(journalId: string): Promise<boolean> {
  return controller.deleteRecoveryJournal(journalId)
}

export function discardRecoveryJournals(
  journalIds: readonly string[],
): Promise<boolean> {
  return controller.deleteRecoveryJournals(journalIds)
}

export function clearDisposableLocalData(): Promise<boolean> {
  return controller.clearDisposableStorage()
}
