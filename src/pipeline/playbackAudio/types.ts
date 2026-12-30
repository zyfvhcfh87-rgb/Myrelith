import type { MediaRuntimeFailure } from '../../domain/mediaCompatibility'
import type { LocalDecoderBudget } from '../../codecs/mediaCodecFallbacks'
import type {
  AssetId,
  AudioEffectDescriptor,
  ClipAnimationTrack,
  ClipId,
  FrameRate,
  TrackId,
} from '../../domain/schema'
import type {
  TimelineAudioDirectClipPlan,
  TimelineAudioEnvelope,
  TimelineAudioMasterBus,
  TimelineAudioStretchedClipPlan,
  TimelineAudioRampedClipPlan,
  TimelineAudioMixPlan,
  TimelineAudioTrackBus,
} from '../../domain/audioMixPlan'
import type { CrossfadeLegRole, SourceBoundsCatalog } from '../../domain/crossfadePlan'

export const PLAYBACK_AUDIO_LOOKAHEAD_SECONDS = 0.75
export const PLAYBACK_AUDIO_START_LEAD_SECONDS = 0.05
export const PLAYBACK_AUDIO_PUMP_INTERVAL_MS = 100
export const PLAYBACK_EQUAL_POWER_CURVE_POINTS = 129

export const TIME_EPSILON = 1e-7
export const EMPTY_SOURCE_BOUNDS: SourceBoundsCatalog = new Map()

export interface ResolvedPlaybackAsset {
  blob: Blob
  budget: LocalDecoderBudget
}

export type PlaybackAssetResolver = (
  assetId: AssetId,
) => Promise<ResolvedPlaybackAsset>

export interface PlaybackAudioBuffer {
  buffer: AudioBuffer
  timestamp: number
  duration: number
}

export interface PlaybackAudioCursor {
  next(): Promise<IteratorResult<PlaybackAudioBuffer, void>>
  close(): Promise<void>
}

export interface PlaybackAudioClipRequest {
  assetId: AssetId
  startTime: number
  endTime: number
  stretchLead?: true
  stretchSampleRate?: number
}

export interface PlaybackAudioMediaSource {
  openClip(request: PlaybackAudioClipRequest): Promise<PlaybackAudioCursor>
  close(): Promise<void>
}

export interface ScheduledPlaybackAudio {
  clipId: ClipId
  trackId?: TrackId
  buffer: AudioBuffer
  timelineStartTime: number
  when: number
  offset: number
  duration: number
  volume: number
  envelope: PlaybackAudioEnvelope | null
  /** Effective audible bounds, including a valid linked crossfade handle. */
  clipTimelineStartTime?: number
  clipTimelineEndTime?: number
  fadeInEndTime?: number
  fadeOutStartTime?: number
  balance?: number
  leftGain?: number
  rightGain?: number
  clipTimelineStartFrame?: number
  frameRate?: FrameRate
  volumeAnimation?: ClipAnimationTrack | null
  balanceAnimation?: ClipAnimationTrack | null
  audioEffects?: readonly AudioEffectDescriptor[]
}

export interface PlaybackAudioEnvelope {
  startTime: number
  endTime: number
  role: CrossfadeLegRole
  curve: TimelineAudioEnvelope['curve']
}

export interface PlaybackAudioTrackMeter {
  trackId: TrackId
  peakLeft: number
  peakRight: number
  peakMaster: number
}

export interface PlaybackAudioOutputDiagnostics {
  contextTime: number
  activeNodeCount: number
  rms: number
  peakLeft: number
  peakRight: number
  peakMaster: number
  meterSampleSize: number
  trackMeters?: readonly PlaybackAudioTrackMeter[]
}

export interface PlaybackAudioMixerGraph {
  tracks: readonly TimelineAudioTrackBus[]
  master: TimelineAudioMasterBus
}

export interface PlaybackAudioOutput {
  currentTime(): number
  schedule(request: ScheduledPlaybackAudio): void
  stop(): void
  diagnostics(): PlaybackAudioOutputDiagnostics
}

export interface TimelineAudioPlaybackDiagnostics
  extends PlaybackAudioOutputDiagnostics {
  /** Live clip-scoped sequential decoder cursors. */
  activeDecoderCount: number
  /** Decoded buffers held for a future scheduling boundary. */
  pendingBufferCount: number
  anchorTime: number
  fromFrame: number
  scheduledThroughTimelineTime: number
  scheduledThroughContextTime: number
}

export interface TimelineAudioPlaybackSession {
  readonly anchorTime: number
  stop(): Promise<void>
  diagnostics(): TimelineAudioPlaybackDiagnostics
}

export interface PlaybackAudioDeps {
  createMediaSource(resolveAsset: PlaybackAssetResolver): PlaybackAudioMediaSource
  createOutput(
    context: AudioContext,
    mixer?: PlaybackAudioMixerGraph,
  ): PlaybackAudioOutput
  schedulePump(callback: () => void, delayMs: number): number
  cancelPump(id: number): void
  lookaheadSeconds: number
  startLeadSeconds: number
  pumpIntervalMs: number
}

export type TimelineAudioPlaybackWarning =
  | {
      scope: 'media'
      stage: 'source-open' | 'decode' | 'decoded-timing'
      clipId: ClipId
      assetId: AssetId
      trackKind: MediaRuntimeFailure['trackKind']
      reason: MediaRuntimeFailure['reason']
      cause: unknown
    }
  | {
      scope: 'global'
      stage: 'output-schedule' | 'pump' | 'cleanup'
      cause: unknown
    }

export interface StartTimelineAudioOptions {
  /** Stop lookahead at the exclusive Program loop boundary. */
  endFrameExclusive?: number
  /** Optional inclusive return frame for continuous, clock-anchored playback. */
  loopStartFrame?: number
  signal?: AbortSignal
  /** Reserve a future count-in window before playback begins. */
  minimumStartLeadSeconds?: number
  onWarning?: (warning: TimelineAudioPlaybackWarning) => void
  sourceBoundsCatalog?: SourceBoundsCatalog
  /** Pre-expanded project graph; absent preserves the one-document seam. */
  mixPlan?: TimelineAudioMixPlan
}

interface PlaybackAudioClipFields {
  timelineStartTime: number
  timelineEndTime: number
  timelineStartSample: number
  sourceStartTime: number
  sourceEndTime: number
  decodeStartTime: number
  decodeEndTime: number
  volume: number
  balance: number
  leftGain: number
  rightGain: number
  fadeInEndTime: number
  fadeOutStartTime: number
  envelopes: PlaybackAudioEnvelope[]
  frameRate: FrameRate
}

type DirectAudioClipPlan =
  Omit<TimelineAudioDirectClipPlan, 'envelopes'> & PlaybackAudioClipFields
export type StretchedAudioClipPlan =
  Omit<TimelineAudioStretchedClipPlan, 'envelopes'> & PlaybackAudioClipFields
export type RampedAudioClipPlan =
  Omit<TimelineAudioRampedClipPlan, 'envelopes'> & PlaybackAudioClipFields
export type AudioClipPlan =
  | DirectAudioClipPlan
  | StretchedAudioClipPlan
  | RampedAudioClipPlan

export interface PreparedAudioEvent extends ScheduledPlaybackAudio {
  timelineStartTime: number
}
