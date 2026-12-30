import { createTitleElementIdAllocator } from '../../domain/titleOwnership'
import { applySequenceEdit as applySequenceEditToDocument } from '../../domain/threePointEdit'
import {
  addTimelineMarker,
  deleteTimelineMarker,
  duplicateTimelineMarker,
  updateTimelineMarker,
} from '../../domain/timelineMarkers'
import {
  type ClipFramingOperationResult,
  addCrossfadeWithSourceBounds as addExactCrossfade,
  applyDynamicZoomWithResult,
  applyVideoStabilizationWithResult,
  applyMotionTrackingWithResult,
  addTrack,
  insertClip,
  deleteClips,
  updateClipAudio,
  removeTransition,
  removeTrack,
  resetVideoStabilizationWithResult,
  renameTrack,
  setMasterAudio,
  setCrossfadeSettingsWithSourceBounds,
  setTrackFlags,
  setTrackMixer,
  updateClipAudioAtFrame,
  updateClipTransform,
  updateClipVisualAtFrame,
  resetClipFramingAnimationWithResult,
  updateTextClip,
} from '../../domain/operations'
import {
  linkClips,
  linkedMoveClip,
  linkedMoveClips,
  linkedRippleDelete,
  linkedRippleTrim,
  linkedClearClipSpeedRamp,
  linkedRemoveClipSpeedPoint,
  linkedRetimeClip,
  linkedRetimeClips,
  linkedSetClipSpeedPoint,
  linkedSlideClip,
  linkedSlipClip,
  linkedSplitClipAtFrame,
  linkedTrimClip,
  unlinkClip,
} from '../../domain/linking'
import { rangeEnd } from '../../domain/time'
import { setManualLensCorrection } from '../../domain/lensCorrectionOperations'
import {
  addAdjustmentEffect,
  clearAdjustmentEffectAnimation,
  clearAdjustmentOpacityAnimation,
  duplicateAdjustment,
  insertAdjustment,
  moveAdjustment,
  removeAdjustment,
  removeAdjustmentEffect,
  renameAdjustment,
  reorderAdjustmentEffect,
  resetAdjustmentEffect,
  setAdjustmentEffectEnabled,
  setAdjustmentEffectKeyframe,
  setAdjustmentEnabled,
  setAdjustmentOpacityAtFrame,
  setAdjustmentOpacityKeyframe,
  splitAdjustmentAtFrame,
  trimAdjustment,
  updateAdjustmentEffectParamsAtFrame,
} from '../../domain/adjustmentItems'
import type { SequenceProject } from '../../domain/projectSequences'
import type { DocumentState, SetDocumentState } from './types'
import { commit, bindDocumentEdit } from './historyCommit'

/** Project-unique ids for title elements that a split or sequence edit copies. */
function titleElementIds(project: SequenceProject) {
  return createTitleElementIdAllocator(project, () => `title-element_${crypto.randomUUID()}`)
}

export function clipAndTrackActions(set: SetDocumentState) {
  const edit = bindDocumentEdit(set)
  const addTransition: DocumentState['addTransition'] = (from, to, settings, catalog) =>
    set((state) => commit(state, addExactCrossfade(
      state.doc, from, to, settings.durationFrames, catalog, settings.audio, settings.type,
    )))
  const updateTransition = edit(setCrossfadeSettingsWithSourceBounds)

  return {
    splitClipAtPlayhead: (playheadFrame) =>
      set((state) => {
        let next = state.doc
        const allocateTitleId = titleElementIds(state.project)
        // Collect targets from the CURRENT doc; left halves keep their ids, so
        // each original clip is split at most once even as `next` evolves.
        // A linked group is split via whichever member is visited first; mark
        // it in `splitGroups` BEFORE calling (win or lose) so a partner from
        // the same group is skipped outright instead of re-attempting a split
        // linkedSplitClipAtFrame already resolved — the op is atomic per
        // group, so a second call would just reject again and double the warn.
        const splitGroups = new Set<string>()
        for (const track of state.doc.tracks) {
          if (track.locked) continue
          for (const clip of track.clips) {
            const tl = clip.timelineRange
            if (playheadFrame > tl.startFrame && playheadFrame < rangeEnd(tl)) {
              if (clip.linkGroupId) {
                if (splitGroups.has(clip.linkGroupId)) continue
                splitGroups.add(clip.linkGroupId)
              }
              next = linkedSplitClipAtFrame(next, clip.id, playheadFrame, allocateTitleId)
            }
          }
        }
        return commit(state, next)
      }),

    insertClip: edit(insertClip),

    insertClips: (inserts) =>
      set((state) => {
        let next = state.doc
        for (const { trackId, clip } of inserts) {
          const after = insertClip(next, trackId, clip)
          // Any rejection (insertClip already warned why) aborts the WHOLE
          // batch: return the untouched state so no history entry appears.
          if (after === next) return state
          next = after
        }
        return commit(state, next)
      }),

    insertAdjustment: edit(insertAdjustment),
    moveAdjustment: edit(moveAdjustment),
    trimAdjustment: edit(trimAdjustment),
    splitAdjustmentAt: edit(splitAdjustmentAtFrame),
    duplicateAdjustment: edit(duplicateAdjustment),
    removeAdjustment: edit(removeAdjustment),
    setAdjustmentEnabled: edit(setAdjustmentEnabled),
    renameAdjustment: edit(renameAdjustment),
    setAdjustmentOpacityAtFrame: edit(setAdjustmentOpacityAtFrame),
    setAdjustmentOpacityKeyframe: edit(setAdjustmentOpacityKeyframe),
    clearAdjustmentOpacityAnimation: edit(clearAdjustmentOpacityAnimation),
    addAdjustmentEffect: edit(addAdjustmentEffect),
    setAdjustmentEffectEnabled: edit(setAdjustmentEffectEnabled),
    updateAdjustmentEffectParamsAtFrame: edit(updateAdjustmentEffectParamsAtFrame),
    setAdjustmentEffectKeyframe: edit(setAdjustmentEffectKeyframe),
    clearAdjustmentEffectAnimation: edit(clearAdjustmentEffectAnimation),
    reorderAdjustmentEffect: edit(reorderAdjustmentEffect),
    resetAdjustmentEffect: edit(resetAdjustmentEffect),
    removeAdjustmentEffect: edit(removeAdjustmentEffect),

    splitClipAt: (clipId, frame) =>
      set((state) => commit(state, linkedSplitClipAtFrame(state.doc, clipId, frame, titleElementIds(state.project)))),

    trimClip: edit(linkedTrimClip),
    rippleTrim: edit(linkedRippleTrim),
    retimeClip: edit(linkedRetimeClip),
    retimeClips: edit(linkedRetimeClips),
    setClipSpeedPoint: edit(linkedSetClipSpeedPoint),
    removeClipSpeedPoint: edit(linkedRemoveClipSpeedPoint),
    clearClipSpeedRamp: edit(linkedClearClipSpeedRamp),
    slipClip: edit(linkedSlipClip),
    slideClip: edit(linkedSlideClip),
    moveClip: edit(linkedMoveClip),
    moveClips: edit(linkedMoveClips),
    deleteClips: edit(deleteClips),
    updateClipAudio: edit(updateClipAudio),
    rippleDelete: edit(linkedRippleDelete),

    applySequenceEdit: (plan, asset, catalog) =>
      set((state) => commit(
        state,
        applySequenceEditToDocument(state.doc, plan, asset, catalog, titleElementIds(state.project)),
      )),

    addTransition,
    updateTransition,
    addCrossfadeWithSourceBounds: addTransition,
    setCrossfadeSettings: updateTransition,
    removeTransition: edit(removeTransition),
    linkClips: edit(linkClips),
    unlinkClip: edit(unlinkClip),
    updateClipTransform: edit(updateClipTransform),
    setManualLensCorrection: edit(setManualLensCorrection),
    updateClipVisualAtFrame: edit(updateClipVisualAtFrame),

    applyDynamicZoom: (clipId, source, request) => {
      let result: ClipFramingOperationResult | undefined
      set((state) => {
        result = applyDynamicZoomWithResult(state.doc, clipId, source, request)
        return commit(state, result.doc)
      })
      return result!
    },

    applyVideoStabilization: (clipId, plan, replaceExisting) => {
      let result: ClipFramingOperationResult | undefined
      set((state) => {
        result = applyVideoStabilizationWithResult(
          state.doc,
          clipId,
          plan,
          replaceExisting,
        )
        return commit(state, result.doc)
      })
      return result!
    },

    applyMotionTracking: (plan, replaceExisting) => {
      let result: ClipFramingOperationResult | undefined
      set((state) => {
        result = applyMotionTrackingWithResult(state.doc, plan, replaceExisting)
        return commit(state, result.doc)
      })
      return result!
    },

    resetVideoStabilization: (clipId) => {
      let result: ClipFramingOperationResult | undefined
      set((state) => {
        result = resetVideoStabilizationWithResult(state.doc, clipId)
        return commit(state, result.doc)
      })
      return result!
    },

    resetClipFramingAnimation: (clipId) => {
      let result: ClipFramingOperationResult | undefined
      set((state) => {
        result = resetClipFramingAnimationWithResult(state.doc, clipId)
        return commit(state, result.doc)
      })
      return result!
    },

    updateTextClip: edit(updateTextClip),
    updateClipAudioAtFrame: edit(updateClipAudioAtFrame),
    addTrack: edit(addTrack),
    setTrackFlags: edit(setTrackFlags),
    setTrackMixer: edit(setTrackMixer),
    setMasterAudio: edit(setMasterAudio),
    renameTrack: edit(renameTrack),
    removeTrack: edit(removeTrack),
    addTimelineMarker: edit(addTimelineMarker),
    updateTimelineMarker: edit(updateTimelineMarker),
    duplicateTimelineMarker: edit(duplicateTimelineMarker),
    deleteTimelineMarker: edit(deleteTimelineMarker),
  } satisfies Partial<DocumentState>
}
