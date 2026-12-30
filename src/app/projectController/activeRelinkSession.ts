import type { FrameRate } from '../../domain/schema'
import { useDocumentStore } from '../../state/documentStore'
import {
  INITIAL_ACTIVE_MEDIA_RELINK,
  type MediaRelinkAmbiguitySummary,
  useProjectSessionStore,
} from '../../state/projectSessionStore'
import type { LocalMediaFileHandle } from '../localMediaHandles'
import { getActiveLocalProjectBindingId } from '../localProjectProvenance'
import { rollbackDescriptorCompatibility } from './relinkCompatibility'

export interface StagedFolderMedia {
  token: string
  file: File
  handle: LocalMediaFileHandle | null
  relativePath: string
  candidateIds: Set<string>
}

export interface ActiveMediaRelinkWork {
  generation: number
  documentId: string
  documentRate: FrameRate
  projectBindingId: string
  outcome: 'running' | 'complete' | 'cancelled'
  processedFileCount: number
  scannedFileCount: number
  connectedCount: number
  skippedCount: number
  errors: string[]
  ambiguityToken: string | null
  staged: StagedFolderMedia[]
  checkingRequests: Map<string, string>
  abortController: AbortController
}

export let activeMediaRelinkWork: ActiveMediaRelinkWork | null = null
export let activeMediaRelinkGeneration = 0
let activeMediaRelinkToken = 0

export function nextActiveMediaRelinkToken(): number {
  return ++activeMediaRelinkToken
}

export function invalidateActiveMediaRelink(): void {
  activeMediaRelinkGeneration++
  const work = activeMediaRelinkWork
  activeMediaRelinkWork = null
  if (work) {
    work.abortController.abort()
    for (const [id, requestId] of work.checkingRequests) {
      rollbackDescriptorCompatibility(id, requestId)
    }
    work.checkingRequests.clear()
    work.outcome = 'cancelled'
    work.staged.length = 0
  }
  useProjectSessionStore.setState({
    activeMediaRelink: INITIAL_ACTIVE_MEDIA_RELINK,
  })
}

export function activeRelinkIsCurrent(work: ActiveMediaRelinkWork): boolean {
  const session = useProjectSessionStore.getState()
  return activeMediaRelinkWork === work
    && work.generation === activeMediaRelinkGeneration
    && session.screen === 'editor'
    && useDocumentStore.getState().project.id === work.documentId
}

function publishRelinkSummary(
  work: ActiveMediaRelinkWork,
  phase: 'scanning' | 'awaiting-choice' | 'complete',
  ambiguity: MediaRelinkAmbiguitySummary | null = null,
): void {
  useProjectSessionStore.setState({
    activeMediaRelink: {
      phase,
      processedFileCount: work.processedFileCount,
      scannedFileCount: work.scannedFileCount,
      connectedCount: work.connectedCount,
      skippedCount: work.skippedCount,
      errors: [...work.errors],
      ambiguity,
    },
  })
}

/** Publish a finished relink summary that carries only errors. */
export function publishRelinkErrors(errors: string[]): void {
  useProjectSessionStore.setState({
    activeMediaRelink: {
      ...INITIAL_ACTIVE_MEDIA_RELINK,
      phase: 'complete',
      errors,
    },
  })
}

export function publishActiveMediaRelink(
  work: ActiveMediaRelinkWork,
  phase: 'scanning' | 'awaiting-choice' | 'complete',
  ambiguity: MediaRelinkAmbiguitySummary | null = null,
): void {
  if (!activeRelinkIsCurrent(work)) return
  publishRelinkSummary(work, phase, ambiguity)
}

export function createActiveMediaRelinkWork(
  scannedFileCount: number,
): ActiveMediaRelinkWork | null {
  const session = useProjectSessionStore.getState()
  if (session.screen !== 'editor') return null
  invalidateActiveMediaRelink()
  const store = useDocumentStore.getState()
  const document = store.doc
  const projectBindingId = getActiveLocalProjectBindingId()
  if (!projectBindingId) return null
  const work: ActiveMediaRelinkWork = {
    generation: activeMediaRelinkGeneration,
    documentId: store.project.id,
    documentRate: { ...document.frameRate },
    projectBindingId,
    outcome: 'running',
    processedFileCount: 0,
    scannedFileCount,
    connectedCount: 0,
    skippedCount: 0,
    errors: [],
    ambiguityToken: null,
    staged: [],
    checkingRequests: new Map(),
    abortController: new AbortController(),
  }
  activeMediaRelinkWork = work
  publishActiveMediaRelink(work, 'scanning')
  return work
}

export function finishActiveMediaRelink(work: ActiveMediaRelinkWork): void {
  if (!activeRelinkIsCurrent(work)) return
  work.outcome = 'complete'
  activeMediaRelinkWork = null
  publishRelinkSummary(work, 'complete')
}

/** Cancel only unresolved folder choices; already connected sources stay online. */
export function cancelActiveMediaRelink(): void {
  const work = activeMediaRelinkWork
  if (!work || !activeRelinkIsCurrent(work)) return
  work.abortController.abort()
  for (const [id, requestId] of work.checkingRequests) {
    rollbackDescriptorCompatibility(id, requestId)
  }
  work.checkingRequests.clear()
  work.skippedCount += work.staged.length
  work.staged = []
  activeMediaRelinkWork = null
  activeMediaRelinkGeneration++
  work.outcome = 'cancelled'
  publishRelinkSummary(work, 'complete')
}
