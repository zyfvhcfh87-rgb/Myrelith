import { copyClips, duplicateClips, pasteClips } from '../domain/operations'
import type { SequenceIdFactory } from '../domain/projectSequences'
import type { TitleBudgetOwner } from '../domain/titleBudgets'
import { useDocumentStore } from '../state/documentStore'
import { useSequenceInstanceSelectionStore } from '../state/sequenceInstanceSelectionStore'
import { useMulticamSelectionStore } from '../state/multicamSelectionStore'
import { useTransportStore } from '../state/transportStore'
import { animationRetentionError } from './projectAnimationRetention'
import { commitPortableProjectEdit } from './portableProjectEdit'

const fresh: SequenceIdFactory = kind => `${kind}_${crypto.randomUUID()}`

/** Keep the snapshot with its retention ledger, outside project/history.
 * Both are released by the same setDoc/setProject generation change. */
export function copySelectedClips(ids = useTransportStore.getState().selectedClipIds): string | null {
  const state = useDocumentStore.getState()
  const clipboard = copyClips(state.doc, ids)
  if (!clipboard) return 'Select clips to copy first.'
  const clips = clipboard.lanes.flatMap(lane => lane.clips)
  const paths = clips.flatMap(clip => clip.animation?.effectPathTracks ?? [])
  const titles: TitleBudgetOwner[] = []
  for (const clip of clips) {
    const titleTracks = clip.animation?.titleTracks
    if (clip.title) titles.push({ title: clip.title, titleTracks })
    else if (titleTracks?.length) titles.push({ titleTracks })
  }
  const retainedClipData = { clipboard, paths, titles }
  const error = animationRetentionError({ ...state, retainedClipData }, state.project)
  if (!error) useDocumentStore.setState({ retainedClipData })
  return error
}

/** Duplicate never disturbs the user's clipboard. */
export function placeClips(duplicateIds?: readonly string[]): string | null {
  const { project, projectGeneration, activeSequenceId, retainedClipData } = useDocumentStore.getState()
  const transport = useTransportStore.getState()
  const result = duplicateIds
    ? duplicateClips(project, activeSequenceId, duplicateIds, fresh)
    : retainedClipData && pasteClips(project, activeSequenceId, retainedClipData.clipboard, transport.playheadFrame, fresh)
  if (!result) return 'No compatible unlocked tracks have space, or the edit exceeds project limits.'
  const error = commitPortableProjectEdit(project, projectGeneration, result.project)
  if (!error) {
    useSequenceInstanceSelectionStore.getState().setSelectedInstanceId(null)
    useMulticamSelectionStore.getState().setSelectedInstanceId(null)
    transport.setClipSelection(result.clipIds)
  }
  return error
}
