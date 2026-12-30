import type { PortableAssetDescriptor } from '../../domain/projectFile'
import { useMediaStore } from '../../state/mediaStore'
import {
  createActiveMediaRelinkCoordinator,
  type ActiveMediaRelinkTransactionResult,
} from '../activeMediaRelinkCoordinator'
import { narrowedFolderCandidateIds } from '../projectMediaMatching'
import { isMediaProbeCancellation } from '../../pipeline/mediaProbeCancellation'
import type { MediaProbeResult } from '../../pipeline/mediaCompatibilityProbe'
import type { LocalMediaFileHandle } from '../localMediaHandles'
import type { ProjectControllerDeps } from './contracts'
import {
  compatibilityFailureReport,
  checkingItemForDescriptor,
  rollbackDescriptorCompatibility,
} from './relinkCompatibility'
import {
  type StagedFolderMedia,
  type ActiveMediaRelinkWork,
  nextActiveMediaRelinkToken,
  activeRelinkIsCurrent,
  publishActiveMediaRelink,
  finishActiveMediaRelink,
} from './activeRelinkSession'

export function currentOfflineDescriptors(): PortableAssetDescriptor[] {
  const media = useMediaStore.getState()
  return [...media.descriptors.values()].filter(
    (descriptor) => !media.assets.has(descriptor.id),
  )
}

export function narrowedFolderCandidates(
  file: File,
  inspection: MediaProbeResult,
): Set<string> {
  const media = useMediaStore.getState()
  return narrowedFolderCandidateIds(
    [...media.descriptors.values()],
    media.assets,
    file,
    inspection,
  )
}

function pruneStagedFolderMedia(work: ActiveMediaRelinkWork): void {
  const media = useMediaStore.getState()
  const retained: StagedFolderMedia[] = []
  for (const staged of work.staged) {
    staged.candidateIds = new Set(
      [...staged.candidateIds].filter(
        (id) => media.descriptors.has(id) && !media.assets.has(id),
      ),
    )
    if (staged.candidateIds.size > 0) {
      retained.push(staged)
    } else {
      work.skippedCount++
    }
  }
  work.staged = retained
}

export async function runActiveMediaRelinkTransaction(
  work: ActiveMediaRelinkWork,
  selection: {
    kind: 'individual' | 'folder'
    assetId: string
    file: File
    handle: LocalMediaFileHandle | null
    displayPath: string
  },
  deps: Pick<
    ProjectControllerDeps,
    | 'createCompatibilityRequestId'
    | 'inspectMedia'
    | 'rememberMediaHandle'
    | 'revokeObjectURL'
  >,
  ownership: {
    claimForCommit(descriptor: PortableAssetDescriptor): boolean
    releaseSelection(): void
  },
): Promise<ActiveMediaRelinkTransactionResult> {
  const coordinator = createActiveMediaRelinkCoordinator({
    createCompatibilityRequestId: deps.createCompatibilityRequestId,
    createCheckingItem: checkingItemForDescriptor,
    createFailureReport: compatibilityFailureReport,
    inspectMedia: deps.inspectMedia,
    rememberMediaHandle: deps.rememberMediaHandle,
    revokeObjectURL: deps.revokeObjectURL,
    isProbeCancellation: isMediaProbeCancellation,
    isCurrent: () => activeRelinkIsCurrent(work),
    claimForCommit: ownership.claimForCommit,
    releaseSelection: ownership.releaseSelection,
    store: {
      getDescriptor: (assetId) => (
        useMediaStore.getState().descriptors.get(assetId) ?? null
      ),
      hasConnectedAsset: (assetId) => (
        useMediaStore.getState().assets.has(assetId)
      ),
      startCompatibility: (item) => (
        useMediaStore.getState().startCompatibility(item)
      ),
      setCompatibility: (assetId, requestId, status, report) => (
        useMediaStore.getState().setCompatibility(
          assetId,
          requestId,
          status,
          report,
        )
      ),
      rollbackCompatibility: rollbackDescriptorCompatibility,
      connectAsset: (asset, compatibility) => (
        useMediaStore.getState().connectAsset(asset, compatibility)
      ),
    },
    progress: {
      checkingStarted: (assetId, requestId) => {
        work.checkingRequests.set(assetId, requestId)
      },
      checkingFinished: (assetId) => {
        work.checkingRequests.delete(assetId)
      },
      connected: () => {
        work.connectedCount++
      },
      skipped: (message) => {
        work.skippedCount++
        if (message) work.errors.push(message)
      },
      warning: (message) => {
        work.errors.push(message)
      },
      publishConnected: () => {
        if (selection.kind === 'folder') {
          publishActiveMediaRelink(work, 'scanning')
        }
      },
    },
  })
  return coordinator.connect(selection, {
    projectBindingId: work.projectBindingId,
    documentRate: work.documentRate,
    signal: work.abortController.signal,
  })
}

export async function connectStagedFolderMedia(
  work: ActiveMediaRelinkWork,
  staged: StagedFolderMedia,
  assetId: string,
  deps: Pick<
    ProjectControllerDeps,
    | 'createCompatibilityRequestId'
    | 'inspectMedia'
    | 'rememberMediaHandle'
    | 'revokeObjectURL'
  >,
): Promise<boolean> {
  if (!activeRelinkIsCurrent(work)) return false
  if (!staged.candidateIds.has(assetId)) return false

  const releaseSelection = (): void => {
    const index = work.staged.indexOf(staged)
    if (index >= 0) work.staged.splice(index, 1)
  }
  const result = await runActiveMediaRelinkTransaction(
    work,
    {
      kind: 'folder',
      assetId,
      file: staged.file,
      handle: staged.handle,
      displayPath: staged.relativePath,
    },
    deps,
    {
      claimForCommit: (descriptor) => {
        if (!activeRelinkIsCurrent(work)) return false
        const index = work.staged.indexOf(staged)
        const media = useMediaStore.getState()
        if (
          index < 0
          || !staged.candidateIds.has(descriptor.id)
          || media.descriptors.get(descriptor.id) !== descriptor
          || media.assets.has(descriptor.id)
        ) return false

        // Remove controller ownership before the store takes the URL.
        work.staged.splice(index, 1)
        return true
      },
      releaseSelection,
    },
  )
  return result.status === 'connected'
}

async function connectUniqueFolderMatches(
  work: ActiveMediaRelinkWork,
  deps: Pick<
    ProjectControllerDeps,
    | 'createCompatibilityRequestId'
    | 'inspectMedia'
    | 'rememberMediaHandle'
    | 'revokeObjectURL'
  >,
): Promise<void> {
  while (activeRelinkIsCurrent(work)) {
    pruneStagedFolderMedia(work)
    const descriptorDegrees = new Map<string, number>()
    for (const staged of work.staged) {
      for (const id of staged.candidateIds) {
        descriptorDegrees.set(id, (descriptorDegrees.get(id) ?? 0) + 1)
      }
    }
    const unique = work.staged.find((staged) => {
      if (staged.candidateIds.size !== 1) return false
      const id = staged.candidateIds.values().next().value as string
      return descriptorDegrees.get(id) === 1
    })
    if (!unique) return
    const assetId = unique.candidateIds.values().next().value as string
    await connectStagedFolderMedia(work, unique, assetId, deps)
  }
}

function publishNextFolderAmbiguity(work: ActiveMediaRelinkWork): void {
  if (!activeRelinkIsCurrent(work)) return
  pruneStagedFolderMedia(work)
  if (work.staged.length === 0) {
    finishActiveMediaRelink(work)
    return
  }
  const descriptors = useMediaStore.getState().descriptors
  for (const descriptor of descriptors.values()) {
    if (useMediaStore.getState().assets.has(descriptor.id)) continue
    const candidates = work.staged.filter(
      (staged) => staged.candidateIds.has(descriptor.id),
    )
    if (candidates.length === 0) continue
    const token = `ambiguity-${work.generation}-${nextActiveMediaRelinkToken()}`
    work.ambiguityToken = token
    publishActiveMediaRelink(work, 'awaiting-choice', {
      token,
      assetId: descriptor.id,
      assetFileName: descriptor.fileName,
      candidates: candidates.map((staged) => ({
        token: staged.token,
        fileName: staged.file.name,
        relativePath: staged.relativePath,
      })),
    })
    return
  }

  work.skippedCount += work.staged.length
  work.staged = []
  finishActiveMediaRelink(work)
}

export async function settleActiveMediaRelink(
  work: ActiveMediaRelinkWork,
  deps: Pick<
    ProjectControllerDeps,
    | 'createCompatibilityRequestId'
    | 'inspectMedia'
    | 'rememberMediaHandle'
    | 'revokeObjectURL'
  >,
): Promise<void> {
  await connectUniqueFolderMatches(work, deps)
  if (activeRelinkIsCurrent(work)) publishNextFolderAmbiguity(work)
}
