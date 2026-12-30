import type { CaptionIntentOwner } from '../../domain/captionIntentBudget'
import type { TitleBudgetOwner } from '../../domain/titleBudgets'
import type { TitleElementIntent } from '../../domain/titleElements'
import type { EffectPathAnimationTrack } from '../../domain/maskPathAnimation'
import type { PortableColorLut } from '../../domain/colorLutCatalog'
import type { VideoBusEdit, VideoBusTarget } from '../../domain/videoBusEffects'
import type { ClipAttributeCommand } from '../../domain/clipAttributes'
import type {
  AdjustmentAnimationKeyframe,
  AdjustmentItem,
  AdjustmentItemId,
  CaptionItem,
  CaptionItemId,
  CaptionTrack,
  CaptionTrackId,
  AudioEffectDescriptor,
  AudioEffectId,
  Clip,
  ClipId,
  Effect,
  EffectId,
  EffectParamValue,
  FrameRate,
  MediaAsset,
  SourceTimeRate,
  SourceTimeSpeedEasing,
  TimelineDoc,
  TimelineMarker,
  TimelineMarkerId,
  TrackId,
  TrackKind,
  TransitionId,
} from '../../domain/schema'
import type { SequenceEditAcceptedPlan } from '../../domain/threePointEdit'
import type { TimelineMarkerPatch } from '../../domain/timelineMarkers'
import type {
  ClipAudioPatch,
  ClipClipboard,
  ClipFramingOperationResult,
  ClipTransformPatch,
  ClipVisualPatch,
  CrossfadeSettings,
  TextPropsPatch,
  AudioEffectTarget,
  MasterAudioPatch,
  TrackFlagsPatch,
  TrackMixerPatch,
  TrimEdge,
} from '../../domain/operations'
import type { SourceBoundsCatalog } from '../../domain/crossfadePlan'
import type { DynamicZoomRequest, DynamicZoomSourceDimensions } from '../../domain/dynamicZoom'
import type { VideoStabilizationPlan } from '../../domain/videoStabilization'
import type { MotionTrackingPlan } from '../../domain/motionTracking'
import type { ManualLensCorrectionModel } from '../../domain/lensCorrection'
import type { SequenceProject } from '../../domain/projectSequences'
import type { SequenceInstanceEditCommand } from '../../domain/sequenceInstanceOperations'
import type {
  CreateMulticamCommand,
  MulticamDefinitionEditCommand,
  MulticamInstanceEditCommand,
} from '../../domain/multicamOperations'
import type { StoreApi } from 'zustand'

/** The DocumentActions contract (see ARCHITECTURE.md, store contracts). */
export interface DocumentState {
  /** Data-only clipboard retention ledger; shares immutable project records. */
  retainedClipData: {
    readonly clipboard: ClipClipboard
    readonly paths: readonly EffectPathAnimationTrack[]
    readonly titles: readonly TitleBudgetOwner[]
  } | null
  retainedClipboardColorLuts: readonly PortableColorLut[]
  retainedAttributePathTracks: readonly EffectPathAnimationTrack[]
  retainedKeyPathTracks: readonly EffectPathAnimationTrack[]
  retainedTitleClipboardOwners: readonly TitleBudgetOwner[]
  retainedTitleClipboardElements: readonly TitleElementIntent[]
  retainedTitleClipboardKeys: readonly object[]
  retainedCaptionOwners: Readonly<Record<string, readonly CaptionIntentOwner[]>>
  retainCaptionOwners: (ownerId: string, owners: readonly CaptionIntentOwner[]) => string | null
  releaseCaptionOwners: (ownerId: string) => void
  commitAnimationEdit: (expectedProject: SequenceProject, generation: number, sequenceId: string, next: SequenceProject) => string | null
  commitProjectEdit: (expectedProject: SequenceProject, generation: number, next: SequenceProject) => string | null

  /** Complete portable edit snapshot. Browser resources remain elsewhere. */
  project: SequenceProject
  /** Session replacement identity, including reloading the same portable project. */
  projectGeneration: number
  /** Session-only active navigation; never persisted or placed in history. */
  activeSequenceId: string
  /** Session-only breadcrumb stack for exact Open compound / Back navigation. */
  sequenceNavigation: readonly SequenceNavigationEntry[]
  /** Active-sequence adapter consumed by existing timeline/render callers. */
  doc: TimelineDoc
  /** Undo stack: older whole-project snapshots, most recent last. */
  past: SequenceProject[]
  /** Redo stack: undone whole-project snapshots, next redo first. */
  future: SequenceProject[]

  /** Replace the complete project (load/recovery). Clears history. */
  setProject: (project: SequenceProject, activeSequenceId?: string) => void
  /** Historical/test adapter: replace with a sole-root project. */
  setDoc: (doc: TimelineDoc) => void
  /** Commit a prevalidated whole-document gesture without clearing history. */
  setDocWithHistory: (doc: TimelineDoc) => void
  /** Freshly validated mask gesture; rejection must retain both history branches. */
  commitMaskEdit: (expectedProject: SequenceProject, generation: number, sequenceId: string, doc: TimelineDoc) => string | null
  /** Validate and commit an entire attribute reset batch once against its opening snapshot. */
  applyClipAttributes: (expectedProject: SequenceProject, sequenceId: string, command: ClipAttributeCommand) => string | null
  /** Navigate without persistence, dirty state, or history. */
  switchSequence: (sequenceId: string) => boolean
  openSequenceInstance: (
    instanceId: string,
    parentPlayheadFrame: number,
  ) => number | null
  returnToParentSequence: () => SequenceNavigationEntry | null
  createCompoundFromClips: (
    selectedClipIds: readonly ClipId[],
    name: string,
  ) => Readonly<{ sequenceId: string; instanceId: string }> | null
  editSequenceInstance: (command: SequenceInstanceEditCommand) => boolean
  createMulticam: (command: CreateMulticamCommand) => Readonly<{
    definitionId: string
    videoInstanceId: string
    audioInstanceId: string | null
  }> | null
  editMulticamInstance: (command: MulticamInstanceEditCommand) => boolean
  editMulticamDefinition: (command: MulticamDefinitionEditCommand) => boolean
  makeSequenceInstanceIndependent: (instanceId: string) => string | null
  /** Add an empty same-settings sequence and navigate to it. */
  createSequence: (name: string) => string | null
  /** Duplicate the active sequence with fresh project-wide ids. */
  duplicateSequence: (sequenceId: string, name: string) => string | null
  /** Rename one sequence through project history. */
  renameSequence: (sequenceId: string, name: string) => boolean
  /** Delete a non-root definition; active navigation falls back to root. */
  deleteSequence: (sequenceId: string) => boolean
  /** Choose the portable root/render truth through project history. */
  chooseRootSequence: (sequenceId: string) => boolean
  /** Match every content-empty sequence to one frame rate through history. */
  matchProjectFrameRate: (rate: FrameRate) => boolean
  /**
   * Split every clip that the playhead falls strictly inside, across all
   * unlocked tracks. One history entry for the whole gesture. Each link
   * group is split at most once — a partner's split follows automatically
   * (domain/linking) even though its own range would also match the test.
   */
  splitClipAtPlayhead: (playheadFrame: number) => void
  /**
   * Insert a new clip onto a track (Phase 4.0 media → timeline flow).
   * Callers build the clip (e.g. domain clipFromAsset); a rejected insert
   * (overlap, locked, bad geometry) pushes no history entry.
   */
  insertClip: (trackId: TrackId, clip: Clip) => void
  /**
   * Insert several clips as ONE gesture — the A/V drop path, where a video
   * asset with audio lands as a video clip plus its audio clip. Atomic:
   * if ANY insert is rejected the doc is left untouched (a drop can never
   * place half of a linked pair), and a successful batch is ONE history
   * entry, so a single undo removes the whole pair.
   */
  insertClips: (inserts: ReadonlyArray<{ trackId: TrackId; clip: Clip }>) => void
  /** Add and edit explicit resource-free full-frame adjustment items. */
  insertAdjustment: (trackId: TrackId, item: AdjustmentItem) => void
  moveAdjustment: (
    adjustmentId: AdjustmentItemId,
    toTrackId: TrackId,
    toFrame: number,
  ) => void
  trimAdjustment: (
    adjustmentId: AdjustmentItemId,
    edge: TrimEdge,
    deltaFrames: number,
  ) => void
  splitAdjustmentAt: (adjustmentId: AdjustmentItemId, frame: number) => void
  duplicateAdjustment: (adjustmentId: AdjustmentItemId, toFrame?: number) => void
  removeAdjustment: (adjustmentId: AdjustmentItemId) => void
  setAdjustmentEnabled: (adjustmentId: AdjustmentItemId, enabled: boolean) => void
  renameAdjustment: (adjustmentId: AdjustmentItemId, name: string) => void
  setAdjustmentOpacityAtFrame: (
    adjustmentId: AdjustmentItemId,
    timelineFrame: number,
    opacity: number,
  ) => void
  setAdjustmentOpacityKeyframe: (
    adjustmentId: AdjustmentItemId,
    keyframe: AdjustmentAnimationKeyframe,
  ) => void
  clearAdjustmentOpacityAnimation: (adjustmentId: AdjustmentItemId) => void
  addAdjustmentEffect: (adjustmentId: AdjustmentItemId, effect: Effect) => void
  setAdjustmentEffectEnabled: (
    adjustmentId: AdjustmentItemId,
    effectId: EffectId,
    enabled: boolean,
  ) => void
  updateAdjustmentEffectParamsAtFrame: (
    adjustmentId: AdjustmentItemId,
    effectId: EffectId,
    timelineFrame: number,
    patch: Readonly<Record<string, EffectParamValue>>,
  ) => void
  setAdjustmentEffectKeyframe: (
    adjustmentId: AdjustmentItemId,
    effectId: EffectId,
    parameter: string,
    keyframe: AdjustmentAnimationKeyframe,
  ) => void
  clearAdjustmentEffectAnimation: (
    adjustmentId: AdjustmentItemId,
    effectId: EffectId,
    parameter?: string,
  ) => void
  reorderAdjustmentEffect: (
    adjustmentId: AdjustmentItemId,
    effectId: EffectId,
    targetIndex: number,
  ) => void
  resetAdjustmentEffect: (adjustmentId: AdjustmentItemId, effectId: EffectId) => void
  removeAdjustmentEffect: (adjustmentId: AdjustmentItemId, effectId: EffectId) => void
  /**
   * Split ONE clip at a timeline frame strictly inside it (the razor tool;
   * splitClipAtPlayhead is the split-everything keyboard variant). Linked
   * partners follow (one entry); see domain/linking.
   */
  splitClipAt: (clipId: ClipId, frame: number) => void
  /**
   * Trim one clip edge by a signed frame delta. Linked partners follow
   * (one entry); see domain/linking.
   */
  trimClip: (clipId: ClipId, edge: TrimEdge, deltaFrames: number) => void
  /**
   * Ripple-trim one clip edge: downstream clips on the same track shift to
   * keep their spacing (Phase 4.2 trim tool). Linked partners follow (one
   * entry); see domain/linking.
   */
  rippleTrim: (clipId: ClipId, edge: TrimEdge, deltaFrames: number) => void
  /** Change constant speed for a timed clip and every linked partner. */
  retimeClip: (clipId: ClipId, rate: SourceTimeRate) => void
  /** Change constant speed for a selection; each root expands its link group. */
  retimeClips: (clipIds: readonly ClipId[], rate: SourceTimeRate) => void
  /** Add or replace one clip-local speed-ramp point across linked partners. */
  setClipSpeedPoint: (
    clipId: ClipId,
    frame: number,
    rate: SourceTimeRate,
    easing: SourceTimeSpeedEasing,
  ) => void
  /** Remove one clip-local speed-ramp point across linked partners. */
  removeClipSpeedPoint: (clipId: ClipId, frame: number) => void
  /** Restore the retained constant fallback across linked partners. */
  clearClipSpeedRamp: (clipId: ClipId) => void
  /**
   * Shift a clip's source material without moving it (Phase 4.2 slip tool).
   * Linked partners follow (one entry); see domain/linking.
   */
  slipClip: (clipId: ClipId, deltaFrames: number) => void
  /**
   * Move a clip while touching neighbors absorb the change (slide tool).
   * Linked partners follow (one entry); see domain/linking.
   */
  slideClip: (clipId: ClipId, deltaFrames: number) => void
  /**
   * Move a clip to a new frame, optionally onto another same-kind track.
   * Linked partners follow (one entry); see domain/linking.
   */
  moveClip: (clipId: ClipId, toTrackId: TrackId, toFrame: number) => void
  /**
   * Move an ordered clip selection horizontally by one signed frame delta.
   * Linked partners join automatically; success is one history entry and any
   * rejected member rolls the complete group back.
   */
  moveClips: (clipIds: readonly ClipId[], deltaFrames: number) => void
  /**
   * Delete a clip and shift later clips on its track left to close the gap.
   * Linked partners follow (one entry); see domain/linking.
   */
  deleteClips: (ids: readonly ClipId[], ripple: boolean) => void
  updateClipAudio: (clipId: ClipId, patch: ClipAudioPatch) => void
  rippleDelete: (clipId: ClipId) => void
  /**
   * Commit one accepted three-point/sequence-edit plan. Rejected apply
   * paths keep the current document reference and add no history entry.
   */
  applySequenceEdit: (
    plan: SequenceEditAcceptedPlan,
    asset: MediaAsset | null,
    catalog?: SourceBoundsCatalog,
  ) => void
  /** Add a handle-aware visual transition and audio intent as one history entry. */
  addTransition: (
    fromClipId: ClipId,
    toClipId: ClipId,
    settings: CrossfadeSettings,
    catalog: SourceBoundsCatalog,
  ) => void
  /** Atomically replace type, duration and audio intent in one history entry. */
  updateTransition: (
    trackId: TrackId,
    transitionId: TransitionId,
    settings: CrossfadeSettings,
    catalog: SourceBoundsCatalog,
  ) => void
  addCrossfadeWithSourceBounds: DocumentState['addTransition']
  setCrossfadeSettings: DocumentState['updateTransition']
  /**
   * Remove one transition from its owning track. Stale endpoint definitions
   * remain removable; unknown/mismatched ids and locked tracks are no-ops.
   */
  removeTransition: (trackId: TrackId, transitionId: TransitionId) => void
  /**
   * Link one existing video clip to one existing audio clip. A successful
   * link is one history entry; the pure domain contract rejects invalid,
   * locked, or already-linked pairs without changing history.
   */
  linkClips: (videoClipId: ClipId, audioClipId: ClipId) => void
  /**
   * Dissolve clipId's whole link group in one entry — every member loses
   * its linkGroupId (the Inspector's manual "unlink" button). A clip with
   * no linkGroupId, or any group member on a locked track, is rejected: no
   * history entry, a console.warn explains why.
   */
  unlinkClip: (clipId: ClipId) => void
  /**
   * Merge transform fields / opacity into a clip (Inspector, 4.3). Does NOT
   * follow links — transform lives on the video half and stays
   * independently editable even when linked to an audio half.
   */
  updateClipTransform: (clipId: ClipId, patch: ClipTransformPatch) => void
  /** Replace or clear the supported manual source-geometry model. */
  setManualLensCorrection: (
    clipId: ClipId,
    model: Readonly<ManualLensCorrectionModel> | null,
  ) => void
  /** Edit static fields or upsert active animation tracks at one playhead frame. */
  updateClipVisualAtFrame: (
    clipId: ClipId,
    timelineFrame: number,
    patch: ClipVisualPatch,
  ) => void
  /** Replace Position X/Y and Scale X/Y with one ordinary-keyframe preset. */
  applyDynamicZoom: (
    clipId: ClipId,
    source: DynamicZoomSourceDimensions,
    request: DynamicZoomRequest,
  ) => ClipFramingOperationResult
  /** Replace Position/Rotation/Scale with an accepted stabilization plan. */
  applyVideoStabilization: (
    clipId: ClipId,
    plan: VideoStabilizationPlan,
    replaceExisting: boolean,
  ) => ClipFramingOperationResult
  /** Replace one target's Position and optional Scale tracks in one history entry. */
  applyMotionTracking: (
    plan: MotionTrackingPlan,
    replaceExisting: boolean,
  ) => ClipFramingOperationResult
  /** Explicitly remove all ordinary Position/Rotation/Scale tracks in one entry. */
  resetVideoStabilization: (clipId: ClipId) => ClipFramingOperationResult
  /** Explicitly remove all four position/scale animation tracks. */
  resetClipFramingAnimation: (clipId: ClipId) => ClipFramingOperationResult
  /** Update one text payload atomically; invalid/unchanged patches add no history. */
  updateTextClip: (clipId: ClipId, patch: TextPropsPatch) => void
  /** Edit static audio fields or upsert active volume/balance keys at one playhead frame. */
  updateClipAudioAtFrame: (
    clipId: ClipId,
    timelineFrame: number,
    patch: ClipAudioPatch,
  ) => void
  /**
   * Add a new empty V#/A# track (timeline header "+ track" buttons). One
   * history entry — an added track is undoable like any other edit.
   */
  addTrack: (kind: TrackKind) => void
  /**
   * Toggle a track's hidden/muted/solo/locked flags (timeline header
   * buttons). An idempotent patch changes nothing and pushes no history
   * entry.
   */
  setTrackFlags: (trackId: TrackId, patch: TrackFlagsPatch) => void
  /** Track fader/pan. One history entry; mute/solo stay on setTrackFlags. */
  setTrackMixer: (trackId: TrackId, patch: TrackMixerPatch) => void
  /** Master bus gain/pan/mute. One history entry. */
  setMasterAudio: (patch: MasterAudioPatch) => void
  /**
   * Rename a track's display name (header double-click). Trimmed by the
   * domain op; renaming to the current name pushes no history entry.
   */
  renameTrack: (trackId: TrackId, name: string) => void
  /**
   * Delete a track with everything on it — ONE history entry, so one undo
   * brings the track and all its clips back. Locked tracks reject.
   */
  removeTrack: (trackId: TrackId) => void
  /** Add/edit/duplicate/delete sequence markers as ordinary undoable edits. */
  addTimelineMarker: (marker: TimelineMarker) => void
  updateTimelineMarker: (
    markerId: TimelineMarkerId,
    patch: TimelineMarkerPatch,
  ) => void
  duplicateTimelineMarker: (
    markerId: TimelineMarkerId,
    duplicateId: TimelineMarkerId,
  ) => void
  deleteTimelineMarker: (markerId: TimelineMarkerId) => void
  /** Semantic caption edits. Every call is one bounded undoable gesture. */
  addCaptionTrack: (track: CaptionTrack) => void
  updateCaptionTrack: (
    trackId: CaptionTrackId,
    patch: Partial<Pick<CaptionTrack, 'name' | 'language' | 'role' | 'stylePreset' | 'hidden'>>,
  ) => void
  deleteCaptionTrack: (trackId: CaptionTrackId) => void
  addCaptionItem: (trackId: CaptionTrackId, item: CaptionItem) => void
  updateCaptionItem: (
    trackId: CaptionTrackId,
    itemId: CaptionItemId,
    patch: Partial<Pick<CaptionItem, 'range' | 'text'>>,
  ) => void
  deleteCaptionItem: (trackId: CaptionTrackId, itemId: CaptionItemId) => void
  replaceCaptionItems: (trackId: CaptionTrackId, items: CaptionItem[]) => void
  splitCaptionItem: (
    trackId: CaptionTrackId,
    itemId: CaptionItemId,
    frame: number,
    rightItemId: CaptionItemId,
  ) => void
  mergeCaptionWithNext: (trackId: CaptionTrackId, itemId: CaptionItemId) => void
  /** Append an effect to a clip's chain. */
  addEffect: (clipId: ClipId, effect: Effect) => void
  /** Enable or bypass one effect. */
  setEffectEnabled: (clipId: ClipId, effectId: EffectId, enabled: boolean) => void
  /** Commit one parameter patch as one history action. */
  updateEffectParams: (
    clipId: ClipId,
    effectId: EffectId,
    patch: Readonly<Record<string, EffectParamValue>>,
  ) => void
  /** Edit static values or an existing effect track at one playhead frame. */
  updateEffectParamsAtFrame: (
    clipId: ClipId,
    effectId: EffectId,
    timelineFrame: number,
    patch: Readonly<Record<string, EffectParamValue>>,
  ) => void
  /** Move one effect to an exact stack index. */
  reorderEffect: (clipId: ClipId, effectId: EffectId, targetIndex: number) => void
  /** Restore registered defaults without discarding opaque keys. */
  resetEffect: (clipId: ClipId, effectId: EffectId) => void
  /** Remove one effect descriptor. */
  removeEffect: (clipId: ClipId, effectId: EffectId) => void
  addAudioEffect: (target: AudioEffectTarget, effect: AudioEffectDescriptor) => void
  setAudioEffectEnabled: (
    target: AudioEffectTarget,
    effectId: AudioEffectId,
    enabled: boolean,
  ) => void
  updateAudioEffectParams: (
    target: AudioEffectTarget,
    effectId: AudioEffectId,
    patch: Readonly<Record<string, EffectParamValue>>,
  ) => void
  reorderAudioEffect: (
    target: AudioEffectTarget,
    effectId: AudioEffectId,
    targetIndex: number,
  ) => void
  resetAudioEffect: (target: AudioEffectTarget, effectId: AudioEffectId) => void
  removeAudioEffect: (target: AudioEffectTarget, effectId: AudioEffectId) => void
  editVideoBus: (expectedProject: SequenceProject, target: VideoBusTarget, command: VideoBusEdit) => string | null
  applyAudioEffectPreset: (target: AudioEffectTarget, presetId: string) => void
  normalizeMasterLoudness: (measuredLufs: number, targetLufs?: number) => void
  /** Step back one snapshot. No-op when history is empty. */
  undo: () => void
  /** Step forward one undone snapshot. No-op when future is empty. */
  redo: () => void
}

export interface SequenceNavigationEntry {
  readonly sequenceId: string
  readonly playheadFrame: number
}

export type SetDocumentState = StoreApi<DocumentState>['setState']
