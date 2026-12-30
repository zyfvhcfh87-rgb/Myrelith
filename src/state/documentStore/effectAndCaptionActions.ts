import { sequenceProjectReservedIds } from '../../domain/projectSequences'
import {
  addCaptionItem,
  addCaptionTrack,
  mergeCaptionWithNext,
  removeCaptionItem,
  removeCaptionTrack,
  replaceCaptionItems,
  splitCaptionItem,
  updateCaptionItem,
  updateCaptionTrack,
} from '../../domain/captions'
import {
  addAudioEffect,
  applyAudioEffectPreset,
  addEffect,
  removeAudioEffect,
  removeEffect,
  reorderAudioEffect,
  reorderEffect,
  resetAudioEffect,
  resetEffect,
  normalizeMasterLoudness,
  setAudioEffectEnabled,
  setEffectEnabled,
  updateAudioEffectParams,
  updateEffectParams,
  updateEffectParamsAtFrame,
} from '../../domain/operations'
import type { DocumentState, SetDocumentState } from './types'
import { commit, bindDocumentEdit } from './historyCommit'

export function effectAndCaptionActions(set: SetDocumentState) {
  const edit = bindDocumentEdit(set)
  return {
    addCaptionTrack: edit(addCaptionTrack),
    updateCaptionTrack: edit(updateCaptionTrack),
    deleteCaptionTrack: edit(removeCaptionTrack),
    addCaptionItem: edit(addCaptionItem),
    updateCaptionItem: edit(updateCaptionItem),
    deleteCaptionItem: edit(removeCaptionItem),
    replaceCaptionItems: edit(replaceCaptionItems),

    splitCaptionItem: (trackId, itemId, frame, rightItemId) =>
      set((state) => {
        if (sequenceProjectReservedIds(state.project).has(rightItemId)) throw new RangeError('The split caption identity is already reserved in the project')
        return commit(state, splitCaptionItem(state.doc, trackId, itemId, frame, rightItemId))
      }),

    mergeCaptionWithNext: edit(mergeCaptionWithNext),
    addEffect: edit(addEffect),
    setEffectEnabled: edit(setEffectEnabled),
    updateEffectParams: edit(updateEffectParams),
    updateEffectParamsAtFrame: edit(updateEffectParamsAtFrame),
    reorderEffect: edit(reorderEffect),
    resetEffect: edit(resetEffect),
    removeEffect: edit(removeEffect),
    addAudioEffect: edit(addAudioEffect),
    setAudioEffectEnabled: edit(setAudioEffectEnabled),
    updateAudioEffectParams: edit(updateAudioEffectParams),
    reorderAudioEffect: edit(reorderAudioEffect),
    resetAudioEffect: edit(resetAudioEffect),
    removeAudioEffect: edit(removeAudioEffect),
    applyAudioEffectPreset: edit(applyAudioEffectPreset),
    normalizeMasterLoudness: edit(normalizeMasterLoudness),
  } satisfies Partial<DocumentState>
}
