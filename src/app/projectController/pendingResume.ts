import type { PortableAssetDescriptor, ProjectFile } from '../../domain/projectFile'
import type { MediaCompatibilityItem } from '../../domain/mediaCompatibility'
import type { MediaAsset } from '../../domain/schema'
import { type ResumeProjectSummary, useProjectSessionStore } from '../../state/projectSessionStore'
import { compatibilityItemForAsset } from '../mediaCompatibilityItems'
import { relinkedAsset, type DescriptorInspectionCandidate } from '../projectMediaMatching'
import type { ProjectPersistenceSession } from '../projectPersistenceController'
import type { LocalMediaFileHandle } from '../localMediaHandles'
import type { ProjectControllerDeps } from './contracts'
import { projectControllerRealDeps as realDeps } from './dependencies'
import { rootSequence } from '../../domain/projectSequences'
import { invalidateActiveMediaRelink } from './activeRelinkSession'

export interface PendingResume {
  project: ProjectFile
  projectFileName: string | null
  displayFileName: string
  origin: ResumeProjectSummary['origin']
  persisted: boolean
  recoveryJournalId?: string
  recoverySnapshotId?: string
  recoveryCapturedAt?: number
  assets: Map<string, MediaAsset>
  compatibility: Map<string, MediaCompatibilityItem>
  rememberedHandles: Map<string, LocalMediaFileHandle>
  abortController: AbortController
  projectBindingId: string
  collectedArchiveStatus?: 'complete' | 'partial'
}

export let pendingResume: PendingResume | null = null
export let operationGeneration = 0

export function setPendingResume(candidate: PendingResume | null): void {
  pendingResume = candidate
}

function discardAssets(
  assets: ReadonlyMap<string, MediaAsset>,
  deps: Pick<ProjectControllerDeps, 'revokeObjectURL'> = realDeps,
): void {
  for (const asset of assets.values()) {
    deps.revokeObjectURL(asset.objectUrl)
  }
}

export function invalidatePending(
  deps: Pick<ProjectControllerDeps, 'revokeObjectURL'> = realDeps,
): void {
  operationGeneration++
  invalidateActiveMediaRelink()
  if (pendingResume) {
    pendingResume.abortController.abort()
    discardAssets(pendingResume.assets, deps)
  }
  pendingResume = null
}

export function resumeSummary(pending: PendingResume): ResumeProjectSummary {
  const { assets } = pending.project
  const document = rootSequence(pending.project)
  return {
    origin: pending.origin,
    projectFileName: pending.displayFileName,
    projectName: pending.project.name,
    width: document.width,
    height: document.height,
    frameRate: { ...document.frameRate },
    audioSampleRate: document.audioSampleRate,
    assets: assets.map((asset) => ({
      id: asset.id,
      fileName: asset.fileName,
      kind: asset.kind,
      ...(asset.partialTrackSelection === undefined
        ? {}
        : { partialTrackSelection: asset.partialTrackSelection }),
      status: pending.assets.has(asset.id)
        ? 'ready'
        : pending.rememberedHandles.has(asset.id)
          ? 'remembered'
          : 'missing',
    })),
    ...(pending.collectedArchiveStatus
      ? { collectedArchiveStatus: pending.collectedArchiveStatus }
      : {}),
  }
}

export function publishResumeCandidate(
  pending: PendingResume,
  error: string | null = null,
): void {
  useProjectSessionStore.setState({
    screen: 'resume',
    phase: error ? 'error' : 'idle',
    candidate: resumeSummary(pending),
    error,
  })
}

export function pendingIsCurrent(
  pending: PendingResume,
  generation: number,
): boolean {
  return generation === operationGeneration && pending === pendingResume
}

export function pendingPersistenceSession(
  pending: PendingResume,
): ProjectPersistenceSession {
  const session: ProjectPersistenceSession = {
    fileName: pending.projectFileName,
    persisted: pending.persisted,
    projectBindingId: pending.projectBindingId,
  }
  if (pending.recoveryJournalId) {
    session.recoveryJournalId = pending.recoveryJournalId
    session.recoverySnapshotId = pending.recoverySnapshotId
  }
  if (pending.recoveryCapturedAt !== undefined) {
    session.recoveryCapturedAt = pending.recoveryCapturedAt
  }
  return session
}

/** Move an exact relink match into the candidate; it now owns the URL. */
export function adoptPendingCandidate(
  pending: PendingResume,
  descriptor: PortableAssetDescriptor,
  candidate: DescriptorInspectionCandidate,
  requestId: string,
): void {
  const connected = relinkedAsset(
    descriptor,
    candidate.asset,
    rootSequence(pending.project).frameRate,
  )
  pending.assets.set(descriptor.id, connected)
  pending.compatibility.set(
    descriptor.id,
    compatibilityItemForAsset(
      connected,
      requestId,
      'ready',
      candidate.compatibility,
    ),
  )
}
