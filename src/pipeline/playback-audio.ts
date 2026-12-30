/**
 * pipeline/playback-audio.ts — bounded live timeline audio playback.
 *
 * Mediabunny decodes short, sequential AudioBuffer windows. Playback first
 * normalizes decoded PCM onto the document sample grid, then schedules every
 * buffer against one AudioContext anchor. Refill timers only maintain a rolling
 * lookahead; they never drive timeline position. The shared AudioContext clock
 * remains the master clock.
 */

import {
  ALL_FORMATS,
  AudioBufferSink,
  BlobSource,
  Input,
} from 'mediabunny'
import {
  MediaAssetRuntimeError,
  mediaAssetRuntimeError,
  type MediaRuntimeFailure,
} from '../domain/mediaCompatibility'
import {
  ensureMediaDecoderSupport,
  refineAudioDecoderBudget,
  type LocalDecoderBudget,
} from '../codecs/mediaCodecFallbacks'
import type {
  AssetId,
  AudioEffectDescriptor,
  Clip,
  ClipAnimationTrack,
  ClipId,
  FrameRate,
  TimelineDoc,
  TrackId,
} from '../domain/schema'
import {
  createTimelineAudioMixPlan,
  crossfadeAudioGain,
  isRampedAudioClipPlan,
  isStretchedAudioClipPlan,
  type TimelineAudioDirectClipPlan,
  type TimelineAudioEnvelope,
  type TimelineAudioMasterBus,
  type TimelineAudioStretchedClipPlan,
  type TimelineAudioRampedClipPlan,
  type TimelineAudioMixPlan,
  type TimelineAudioTrackBus,
  writeClipAudioGainsAtLocalFrame,
  type MutableClipAudioGains,
} from '../domain/audioMixPlan'
import { timelineAudioMixerGraph } from '../domain/audioMixer'
import { createAudioEffectChain } from '../domain/audioEffectStack'
import {
  PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES,
  processAudioBufferWithChain,
  type AudioEffectChain,
} from '../domain/audioDsp'
import type {
  CrossfadeLegRole,
  SourceBoundsCatalog,
} from '../domain/crossfadePlan'
import { audibleTracks, docDurationFrames } from '../domain/selectors'
import {
  audioSampleBoundary,
  clipLocalFrameAtSeconds,
  framesToSeconds,
  rangeEnd,
} from '../domain/time'
import {
  AUDIO_METER_FFT_SIZE,
  measureAudioMeterSample,
} from '../domain/audioMeter'
import { foldPlanarBlockToStereo } from '../domain/audioChannelMix'
import { throwIfAborted } from '../domain/errors'
import { sourceTicksToSeconds } from '../domain/sourceTimeMap'
import {
  AUDIO_STRETCH_MAX_SESSIONS,
  AUDIO_STRETCH_RECHUNK_FRAMES,
  audioStretchSourceLeadSamples,
  createConstantRateAudioStretcher,
  createRampedAudioStretcher,
  isSupportedStretchSampleRate,
  rampedAudioSourceSampleAtOutputSample,
  type ConstantRateAudioStretcher,
  type StereoPcm,
} from './audioStretch'

export const PLAYBACK_AUDIO_LOOKAHEAD_SECONDS = 0.75
export const PLAYBACK_AUDIO_START_LEAD_SECONDS = 0.05
export const PLAYBACK_AUDIO_PUMP_INTERVAL_MS = 100
export const PLAYBACK_EQUAL_POWER_CURVE_POINTS = 129

const TIME_EPSILON = 1e-7
const EMPTY_SOURCE_BOUNDS: SourceBoundsCatalog = new Map()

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

function audioBufferPlanes(buffer: AudioBuffer): Float32Array[] {
  const planes: Float32Array[] = []
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    planes.push(buffer.getChannelData(channel))
  }
  return planes
}

/**
 * Convert decoded PCM to the same project-rate grid used by export before any
 * time stretch or clip DSP. Same-rate and structural test buffers pass through.
 */
export function projectRatePlaybackCursor(
  context: AudioContext,
  inner: PlaybackAudioCursor,
  targetSampleRate: number,
): PlaybackAudioCursor {
  let lookahead: IteratorResult<PlaybackAudioBuffer, void> | null = null
  let nextOutputSample: number | null = null
  let closed = false
  const epsilon = 1e-10
  // Grow-only stereo fold of the current decoded buffer. Float64 keeps each
  // multichannel fold sum exact until the interpolation below.
  let foldedLeft = new Float64Array(0)
  let foldedRight = new Float64Array(0)
  const nextLeft = new Float64Array(1)
  const nextRight = new Float64Array(1)

  const pull = async (): Promise<IteratorResult<PlaybackAudioBuffer, void>> => {
    if (lookahead) {
      const step = lookahead
      lookahead = null
      return step
    }
    return inner.next()
  }

  return {
    next: async (): Promise<IteratorResult<PlaybackAudioBuffer, void>> => {
      if (closed) return { done: true, value: undefined }
      while (true) {
        const step = await pull()
        if (step.done) return step
        const wrapped = step.value
        const buffer = wrapped.buffer
        const sourceRate = buffer.sampleRate
        if (
          sourceRate === targetSampleRate
          || !Number.isSafeInteger(sourceRate)
          || sourceRate <= 0
          || !Number.isSafeInteger(buffer.length)
          || buffer.length < 1
          || !Number.isSafeInteger(buffer.numberOfChannels)
          || buffer.numberOfChannels < 1
          || buffer.numberOfChannels > 32
        ) {
          nextOutputSample = null
          return step
        }

        const usableDuration = Math.min(wrapped.duration, buffer.duration)
        if (
          !Number.isFinite(wrapped.timestamp)
          || !Number.isFinite(usableDuration)
          || usableDuration <= 0
        ) return step
        const sourceEndTime = wrapped.timestamp + usableDuration
        const firstSample = Math.ceil(wrapped.timestamp * targetSampleRate - epsilon)
        const endSample = Math.ceil(sourceEndTime * targetSampleRate - epsilon)
        const outputStart = Math.max(nextOutputSample ?? firstSample, firstSample)
        const outputLength = endSample - outputStart
        if (outputLength <= 0) continue
        nextOutputSample = endSample

        if (foldedLeft.length < buffer.length) {
          foldedLeft = new Float64Array(buffer.length)
          foldedRight = new Float64Array(buffer.length)
        }
        foldPlanarBlockToStereo(
          audioBufferPlanes(buffer),
          0,
          buffer.length,
          foldedLeft,
          foldedRight,
        )
        const output = context.createBuffer(2, outputLength, targetSampleRate)
        const left = output.getChannelData(0)
        const right = output.getChannelData(1)
        let nextBuffer: PlaybackAudioBuffer | null | undefined
        // Folded first frame of a contiguous next buffer, resolved once.
        let hasNextFolded = false

        for (let outputIndex = 0; outputIndex < outputLength; outputIndex++) {
          const outputSample = outputStart + outputIndex
          const sourcePosition = Math.max(
            0,
            (outputSample / targetSampleRate - wrapped.timestamp) * sourceRate,
          )
          const lower = Math.min(buffer.length - 1, Math.floor(sourcePosition))
          const fraction = Math.max(0, Math.min(1, sourcePosition - lower))
          const firstLeft = foldedLeft[lower]!
          const firstRight = foldedRight[lower]!
          let secondLeft = firstLeft
          let secondRight = firstRight
          if (lower + 1 < buffer.length) {
            secondLeft = foldedLeft[lower + 1]!
            secondRight = foldedRight[lower + 1]!
          } else if (fraction > epsilon) {
            if (nextBuffer === undefined) {
              lookahead = await inner.next()
              nextBuffer = lookahead.done ? null : lookahead.value
              if (nextBuffer) {
                const gap = Math.abs(nextBuffer.timestamp - sourceEndTime)
                if (
                  gap <= 1.5 / sourceRate
                  && nextBuffer.buffer.numberOfChannels >= 1
                  && nextBuffer.buffer.numberOfChannels <= 32
                  && nextBuffer.buffer.length >= 1
                ) {
                  foldPlanarBlockToStereo(
                    audioBufferPlanes(nextBuffer.buffer),
                    0,
                    1,
                    nextLeft,
                    nextRight,
                  )
                  hasNextFolded = true
                }
              }
            }
            if (hasNextFolded) {
              secondLeft = nextLeft[0]!
              secondRight = nextRight[0]!
            } else if (nextBuffer) {
              // Export interpolates toward silence across gaps and holds at EOF.
              secondLeft = secondRight = 0
            }
          }
          left[outputIndex] = firstLeft + (secondLeft - firstLeft) * fraction
          right[outputIndex] = firstRight + (secondRight - firstRight) * fraction
        }

        return {
          done: false,
          value: {
            buffer: output,
            timestamp: outputStart / targetSampleRate,
            duration: outputLength / targetSampleRate,
          },
        }
      }
    },
    close: async () => {
      if (closed) return
      closed = true
      lookahead = null
      await inner.close()
    },
  }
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
type StretchedAudioClipPlan =
  Omit<TimelineAudioStretchedClipPlan, 'envelopes'> & PlaybackAudioClipFields
type RampedAudioClipPlan =
  Omit<TimelineAudioRampedClipPlan, 'envelopes'> & PlaybackAudioClipFields
type AudioClipPlan =
  | DirectAudioClipPlan
  | StretchedAudioClipPlan
  | RampedAudioClipPlan

function isTimeStretchedPlaybackPlan(
  plan: AudioClipPlan,
): plan is StretchedAudioClipPlan | RampedAudioClipPlan {
  return plan.stretch !== undefined || plan.ramp !== undefined
}

function isRampedPlaybackPlan(
  plan: AudioClipPlan,
): plan is RampedAudioClipPlan {
  return plan.ramp !== undefined
}

interface ClipCursorState {
  plan: AudioClipPlan
  cursor: PlaybackAudioCursor
  pending: PlaybackAudioBuffer | null
  stretchSession: ConstantRateAudioStretcher | null
  stretchSampleRate: number | null
  stretchChunk: StereoPcm | null
  stretchChunkOffset: number
  stretchSourceTime: number
  pendingFrameOffset: number
  done: boolean
}

interface PreparedAudioEvent extends ScheduledPlaybackAudio {
  timelineStartTime: number
}

function preparedEventsForOverlap(
  plan: AudioClipPlan,
  wrapped: PlaybackAudioBuffer,
  bufferStart: number,
  overlapStart: number,
  overlapEnd: number,
): PreparedAudioEvent[] {
  const timelineStart =
    plan.timelineStartTime + (overlapStart - plan.sourceStartTime)
  const timelineEnd = timelineStart + (overlapEnd - overlapStart)
  const boundaries = new Set([timelineStart, timelineEnd])
  if (
    plan.fadeInEndTime > timelineStart + TIME_EPSILON
    && plan.fadeInEndTime < timelineEnd - TIME_EPSILON
  ) boundaries.add(plan.fadeInEndTime)
  if (
    plan.fadeOutStartTime > timelineStart + TIME_EPSILON
    && plan.fadeOutStartTime < timelineEnd - TIME_EPSILON
  ) boundaries.add(plan.fadeOutStartTime)
  for (const envelope of plan.envelopes) {
    if (
      envelope.startTime > timelineStart + TIME_EPSILON
      && envelope.startTime < timelineEnd - TIME_EPSILON
    ) boundaries.add(envelope.startTime)
    if (
      envelope.endTime > timelineStart + TIME_EPSILON
      && envelope.endTime < timelineEnd - TIME_EPSILON
    ) boundaries.add(envelope.endTime)
  }
  const ordered = [...boundaries].sort((left, right) => left - right)
  const events: PreparedAudioEvent[] = []
  for (let index = 0; index < ordered.length - 1; index++) {
    const segmentStart = ordered[index]
    const segmentEnd = ordered[index + 1]
    const duration = segmentEnd - segmentStart
    if (duration <= TIME_EPSILON) continue
    const midpoint = segmentStart + duration / 2
    const envelope = plan.envelopes.find((candidate) =>
      midpoint >= candidate.startTime
      && midpoint < candidate.endTime,
    ) ?? null
    const sourceSegmentStart =
      overlapStart + (segmentStart - timelineStart)
    events.push({
      clipId: plan.clipId,
      trackId: plan.trackId,
      buffer: wrapped.buffer,
      timelineStartTime: segmentStart,
      when: 0,
      offset: sourceSegmentStart - bufferStart,
      duration,
      volume: plan.volume,
      envelope,
      clipTimelineStartTime: plan.timelineStartTime,
      clipTimelineEndTime: plan.timelineEndTime,
      fadeInEndTime: plan.fadeInEndTime,
      fadeOutStartTime: plan.fadeOutStartTime,
      balance: plan.balance,
      leftGain: plan.leftGain,
      rightGain: plan.rightGain,
      clipTimelineStartFrame: plan.clipTimelineStartFrame,
      frameRate: plan.frameRate,
      volumeAnimation: plan.volumeAnimation,
      balanceAnimation: plan.balanceAnimation,
      audioEffects: plan.audioEffects,
    })
  }
  return events
}

function assertFiniteTime(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`)
  }
}

function assertClipRange(clip: Clip): void {
  const timelineEnd = rangeEnd(clip.timelineRange)
  const sourceEnd = rangeEnd(clip.sourceRange)
  if (
    !Number.isSafeInteger(clip.timelineRange.startFrame)
    || clip.timelineRange.startFrame < 0
    || !Number.isSafeInteger(timelineEnd)
    || timelineEnd <= clip.timelineRange.startFrame
    || !Number.isSafeInteger(clip.sourceRange.startFrame)
    || clip.sourceRange.startFrame < 0
    || !Number.isSafeInteger(sourceEnd)
    || sourceEnd <= clip.sourceRange.startFrame
  ) {
    throw new RangeError(`Audio clip "${clip.id}" has an invalid range`)
  }
  if (!Number.isFinite(clip.volume) || clip.volume < 0 || clip.volume > 2) {
    throw new RangeError(`Audio clip "${clip.id}" has an invalid volume`)
  }
}

function buildAudioClipPlans(
  doc: TimelineDoc,
  catalog: SourceBoundsCatalog = EMPTY_SOURCE_BOUNDS,
  mixPlan?: TimelineAudioMixPlan,
): AudioClipPlan[] {
  for (const track of audibleTracks(doc)) {
    for (const clip of track.clips) assertClipRange(clip)
  }
  return (mixPlan ?? createTimelineAudioMixPlan(doc, catalog)).clips
    .map((plan) => {
      const timelineStartTime = framesToSeconds(
        plan.timelineStartFrame,
        doc.frameRate,
      )
      const timelineEndTime = framesToSeconds(
        plan.timelineEndFrame,
        doc.frameRate,
      )
      const decodeStartTime = isRampedAudioClipPlan(plan)
        ? sourceTicksToSeconds(plan.ramp.sourceStartTicks, doc.frameRate)
        : isStretchedAudioClipPlan(plan)
          ? sourceTicksToSeconds(plan.stretch.sourceStartTicks, doc.frameRate)
        : framesToSeconds(plan.sourceStartFrame, doc.frameRate)
      const decodeEndTime = isRampedAudioClipPlan(plan)
        ? sourceTicksToSeconds(plan.ramp.sourceEndTicks, doc.frameRate)
        : isStretchedAudioClipPlan(plan)
          ? sourceTicksToSeconds(plan.stretch.sourceEndTicks, doc.frameRate)
        : framesToSeconds(plan.sourceEndFrame, doc.frameRate)
      return {
        ...plan,
        timelineStartTime,
        timelineEndTime,
        timelineStartSample: audioSampleBoundary(plan.timelineStartFrame, doc),
        sourceStartTime: isStretchedAudioClipPlan(plan) || isRampedAudioClipPlan(plan)
          ? timelineStartTime
          : decodeStartTime,
        sourceEndTime: isStretchedAudioClipPlan(plan) || isRampedAudioClipPlan(plan)
          ? timelineEndTime
          : decodeEndTime,
        decodeStartTime,
        decodeEndTime,
        fadeInEndTime: framesToSeconds(
          plan.timelineStartFrame + plan.fadeInFrames,
          doc.frameRate,
        ),
        fadeOutStartTime: framesToSeconds(
          plan.timelineEndFrame - plan.fadeOutFrames,
          doc.frameRate,
        ),
        frameRate: doc.frameRate,
        envelopes: plan.envelopes.map((envelope) => ({
          startTime: framesToSeconds(envelope.startFrame, doc.frameRate),
          endTime: framesToSeconds(envelope.endFrame, doc.frameRate),
          role: envelope.role,
          curve: envelope.curve,
        })),
      }
    })
}

/** Stable fingerprint for changes that require a live audio re-prime. */
export function audioPlaybackPlanKey(
  doc: TimelineDoc,
  catalog: SourceBoundsCatalog = EMPTY_SOURCE_BOUNDS,
  mixPlan?: TimelineAudioMixPlan,
): string {
  if (mixPlan) {
    const assetIds = [...new Set(mixPlan.clips.map((clip) => clip.assetId))].sort()
    return JSON.stringify({
      rate: doc.frameRate,
      sampleRate: doc.audioSampleRate,
      durationFrames: docDurationFrames(doc),
      mixPlan,
      sourceBounds: assetIds.map((assetId) => [assetId, catalog.get(assetId) ?? null]),
    })
  }
  const assetIds = [...new Set(
    doc.tracks.flatMap((track) => track.clips.map((clip) => clip.assetId)),
  )].sort()
  return JSON.stringify({
    rate: doc.frameRate,
    sampleRate: doc.audioSampleRate,
    durationFrames: docDurationFrames(doc),
    tracks: doc.tracks
      .filter((track) => track.kind === 'audio' || track.transitions.length > 0)
      .map((track) => ({
        id: track.id,
        kind: track.kind,
        muted: track.muted,
        solo: track.solo,
        volume: track.volume ?? null,
        balance: track.balance ?? null,
        audioEffects: track.audioEffects ?? null,
        clips: track.clips.map((clip) => ({
          id: clip.id,
          assetId: clip.assetId,
          sourceMode: clip.sourceMode,
          sourceRange: clip.sourceRange,
          sourceTimeMap: clip.sourceTimeMap ?? null,
          timelineRange: clip.timelineRange,
          volume: clip.volume,
          audio: clip.audio ?? null,
          animation: clip.animation ?? null,
          audioEffects: clip.audioEffects ?? null,
          linkGroupId: clip.linkGroupId ?? null,
        })),
        transitions: track.transitions.map((transition) => ({
          id: transition.id,
          fromClipId: transition.fromClipId,
          toClipId: transition.toClipId,
          durationFrames: transition.durationFrames,
          audio: transition.audio,
        })),
      })),
    sourceBounds: assetIds.map((assetId) => [
      assetId,
      catalog.get(assetId) ?? null,
    ]),
    masterAudio: doc.masterAudio ?? null,
  })
}

/** Asset ids that can still produce audible output at/after `fromFrame`. */
export function audioPlaybackAssetIds(
  doc: TimelineDoc,
  fromFrame = 0,
  catalog: SourceBoundsCatalog = EMPTY_SOURCE_BOUNDS,
  mixPlan?: TimelineAudioMixPlan,
): AssetId[] {
  if (!Number.isSafeInteger(fromFrame) || fromFrame < 0) return []
  return [
    ...new Set(
      buildAudioClipPlans(doc, catalog, mixPlan)
        .filter((plan) =>
          plan.timelineEndFrame > fromFrame
          && !(isRampedPlaybackPlan(plan) && plan.ramp.silent)
        )
        .map((plan) => plan.assetId),
    ),
  ]
}

export function hasAudioPlaybackContent(
  doc: TimelineDoc,
  fromFrame: number,
  catalog: SourceBoundsCatalog = EMPTY_SOURCE_BOUNDS,
  mixPlan?: TimelineAudioMixPlan,
): boolean {
  if (!Number.isSafeInteger(fromFrame) || fromFrame < 0) return false
  return buildAudioClipPlans(doc, catalog, mixPlan).some(
    (plan) => plan.timelineEndFrame > fromFrame,
  )
}

interface DecodedAudioAsset {
  input: Input
  sink: AudioBufferSink
  sampleRate: number
  activeCursors: number
  disposed: boolean
}

/**
 * One lazy Input/Sink per concurrently active asset and one sequential cursor
 * per active clip. The last cursor releases the Input so long timelines do not
 * retain every Blob they have ever touched.
 */
export function createMediabunnyPlaybackAudioSource(
  resolveAsset: PlaybackAssetResolver,
): PlaybackAudioMediaSource {
  const sessions = new Map<AssetId, Promise<DecodedAudioAsset>>()
  const resolvedAssets = new Map<AssetId, DecodedAudioAsset>()
  const openInputs = new Set<Input>()
  const cursors = new Set<PlaybackAudioCursor>()
  let closed = false
  let closePromise: Promise<void> | null = null

  const disposeInputOnce = (input: Input): void => {
    if (!openInputs.delete(input)) return
    input.dispose()
  }

  const disposeAsset = (
    assetId: AssetId,
    asset: DecodedAudioAsset,
  ): void => {
    if (asset.disposed) return
    asset.disposed = true
    sessions.delete(assetId)
    resolvedAssets.delete(assetId)
    disposeInputOnce(asset.input)
  }

  const releaseAsset = (
    assetId: AssetId,
    asset: DecodedAudioAsset,
  ): void => {
    asset.activeCursors = Math.max(0, asset.activeCursors - 1)
    if (asset.activeCursors === 0) disposeAsset(assetId, asset)
  }

  const openAsset = (assetId: AssetId): Promise<DecodedAudioAsset> => {
    const existing = sessions.get(assetId)
    if (existing) return existing

    const pending = (async () => {
      if (closed) throw new Error('Playback audio source is closed')
      let resolved: ResolvedPlaybackAsset
      try {
        resolved = await resolveAsset(assetId)
      } catch (cause) {
        throw mediaAssetRuntimeError(assetId, 'audio-playback', null, 'resource-unavailable', cause)
      }
      const { blob } = resolved
      if (closed) throw new Error('Playback audio source is closed')

      let input: Input
      try {
        input = new Input({
          source: new BlobSource(blob),
          formats: ALL_FORMATS,
        })
      } catch (cause) {
        throw mediaAssetRuntimeError(assetId, 'audio-playback', null, 'resource-unavailable', cause)
      }
      openInputs.add(input)
      try {
        const track = await input.getPrimaryAudioTrack()
        if (!track) {
          throw new Error(`Playback asset "${assetId}" has no audio track`)
        }
        const codec = await track.getCodec()
        const configuration = await track.getDecoderConfig()
        const support = await ensureMediaDecoderSupport({
          codec,
          canDecode: () => track.canDecode(),
          configuration,
          trackKind: 'audio',
          sourceId: assetId,
          boundary: 'audio-playback',
          policy: 'revalidate',
          budget: refineAudioDecoderBudget(
            resolved.budget,
            blob.size,
            configuration,
          ),
        })
        if (!support.decodable) {
          throw mediaAssetRuntimeError(
            assetId,
            'audio-playback',
            'audio',
            support.failure.reason,
            new Error(support.failure.detail),
          )
        }
        if (closed) throw new Error('Playback audio source is closed')
        const asset: DecodedAudioAsset = {
          input,
          sink: new AudioBufferSink(track),
          sampleRate: await track.getSampleRate(),
          activeCursors: 0,
          disposed: false,
        }
        resolvedAssets.set(assetId, asset)
        return asset
      } catch (cause) {
        try {
          disposeInputOnce(input)
        } catch {
          // Preserve the decode/open failure over disposal cleanup.
        }
        throw cause
      }
    })()
    sessions.set(assetId, pending)
    // A failed open belongs to the caller that requested it. Do not cache or
    // re-surface that rejection later during otherwise unrelated cleanup.
    void pending.catch(() => {
      if (sessions.get(assetId) === pending) sessions.delete(assetId)
    })
    return pending
  }

  const openClip = async (
    request: PlaybackAudioClipRequest,
  ): Promise<PlaybackAudioCursor> => {
    if (closed) throw new Error('Playback audio source is closed')
    assertFiniteTime(request.startTime, 'Playback audio start time')
    assertFiniteTime(request.endTime, 'Playback audio end time')
    if (request.endTime <= request.startTime) {
      throw new RangeError('Playback audio clip range must be non-empty')
    }

    let asset: DecodedAudioAsset
    while (true) {
      const candidate = await openAsset(request.assetId)
      if (closed) throw new Error('Playback audio source is closed')
      if (candidate.disposed) continue

      // Reserve the shared Input before creating the iterator. An adjacent
      // clip may be closing the asset's previous last cursor in another
      // microtask; once this count is incremented, that close cannot dispose
      // the Input underneath the new cursor.
      candidate.activeCursors++
      asset = candidate
      break
    }
    let iterator: AsyncIterator<PlaybackAudioBuffer, void>
    try {
      const stretchSampleRate = request.stretchSampleRate ?? asset.sampleRate
      const supportedStretchRate = isSupportedStretchSampleRate(stretchSampleRate)
      const startTime = request.stretchLead && supportedStretchRate
        ? Math.max(
            0,
            request.startTime
              - audioStretchSourceLeadSamples(stretchSampleRate) / stretchSampleRate,
          )
        : request.startTime
      iterator = asset.sink.buffers(
        startTime,
        request.endTime,
      )[Symbol.asyncIterator]()
    } catch (cause) {
      try {
        releaseAsset(request.assetId, asset)
      } catch {
        // Preserve the iterator-creation failure as the primary error.
      }
      throw cause
    }
    let cursorClosed = false
    let cursorClosePromise: Promise<void> | null = null
    let cursor!: PlaybackAudioCursor
    cursor = {
      next: () =>
        cursorClosed
          ? Promise.resolve({ done: true, value: undefined })
          : iterator.next(),
      close: () => {
        if (cursorClosePromise) return cursorClosePromise
        cursorClosed = true
        cursorClosePromise = (async () => {
          let failure: unknown
          try {
            await iterator.return?.()
          } catch (cause) {
            failure = cause
          } finally {
            cursors.delete(cursor)
            try {
              releaseAsset(request.assetId, asset)
            } catch (cause) {
              failure ??= cause
            }
          }
          if (failure !== undefined) throw failure
        })()
        return cursorClosePromise
      },
    }
    cursors.add(cursor)
    return cursor
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closed = true
    closePromise = (async () => {
      let failure: unknown

      // Begin iterator cancellation and Input disposal together. A decoder
      // read may be pending, and disposing its Input is what lets it unwind.
      const cursorClosures = [...cursors].map((cursor) => cursor.close())
      const pendingSessions = [...sessions.values()]
      for (const [assetId, asset] of [...resolvedAssets]) {
        try {
          disposeAsset(assetId, asset)
        } catch (cause) {
          failure ??= cause
        }
      }
      for (const input of [...openInputs]) {
        try {
          disposeInputOnce(input)
        } catch (cause) {
          failure ??= cause
        }
      }

      const cursorResults = await Promise.allSettled(cursorClosures)
      await Promise.allSettled(pendingSessions)
      for (const entry of cursorResults) {
        if (entry.status === 'rejected') failure ??= entry.reason
      }
      if (failure !== undefined) throw failure
    })()
    return closePromise
  }

  return { openClip, close }
}

interface ActiveOutputNode {
  source: AudioBufferSourceNode
  gain: GainNode
  balanceNodes: AudioNode[]
}

/** Bounded deterministic curve for one equal-power event segment. */
export function createEqualPowerPlaybackCurve(
  role: CrossfadeLegRole,
  startProgress: number,
  endProgress: number,
  volume: number,
): Float32Array {
  if (
    !Number.isFinite(startProgress)
    || !Number.isFinite(endProgress)
    || !Number.isFinite(volume)
    || volume < 0
    || volume > 2
  ) {
    throw new RangeError('Equal-power playback curve inputs are invalid')
  }
  const values = new Float32Array(PLAYBACK_EQUAL_POWER_CURVE_POINTS)
  const span = endProgress - startProgress
  for (let index = 0; index < values.length; index++) {
    const progress = startProgress + span * index / (values.length - 1)
    values[index] = crossfadeAudioGain('equal-power', role, progress) * volume
  }
  return values
}

/**
 * Writes the clip gains at one timeline time into `target`, which callers
 * reuse across samples. Unanimated requests carry precomputed stereo gains.
 */
function writePlaybackClipGainsAtTime(
  request: ScheduledPlaybackAudio,
  timelineTime: number,
  target: MutableClipAudioGains,
): void {
  if (
    request.clipTimelineStartFrame === undefined
    || request.frameRate === undefined
    || (request.volumeAnimation == null && request.balanceAnimation == null)
  ) {
    target.volume = request.volume
    target.balance = request.balance ?? 0
    target.leftGain = request.leftGain ?? 1
    target.rightGain = request.rightGain ?? 1
    return
  }
  writeClipAudioGainsAtLocalFrame(
    {
      volume: request.volume,
      balance: request.balance ?? 0,
      volumeAnimation: request.volumeAnimation ?? null,
      balanceAnimation: request.balanceAnimation ?? null,
    },
    clipLocalFrameAtSeconds(
      request.clipTimelineStartFrame,
      timelineTime,
      request.frameRate,
    ),
    target,
  )
}

function playbackEnvelopeAtTime(
  request: ScheduledPlaybackAudio,
  timelineTime: number,
): number {
  const envelope = request.envelope
  const clipStart = request.clipTimelineStartTime
  const clipEnd = request.clipTimelineEndTime
  const fadeInEnd = request.fadeInEndTime
  const fadeOutStart = request.fadeOutStartTime
  let shaped = 1
  if (
    clipStart !== undefined
    && clipEnd !== undefined
    && fadeInEnd !== undefined
    && fadeOutStart !== undefined
  ) {
    if (fadeInEnd > clipStart) {
      shaped *= Math.min(1, Math.max(
        0,
        (timelineTime - clipStart) / (fadeInEnd - clipStart),
      ))
    }
    if (fadeOutStart < clipEnd) {
      shaped *= Math.min(1, Math.max(
        0,
        (clipEnd - timelineTime) / (clipEnd - fadeOutStart),
      ))
    }
  }
  if (!envelope) return shaped
  const envelopeDuration = envelope.endTime - envelope.startTime
  if (!Number.isFinite(envelopeDuration) || envelopeDuration <= 0) {
    throw new RangeError('Playback audio envelope has an invalid duration')
  }
  return shaped * crossfadeAudioGain(
    envelope.curve,
    envelope.role,
    (timelineTime - envelope.startTime) / envelopeDuration,
  )
}

function playbackHasFade(request: ScheduledPlaybackAudio): boolean {
  const clipStart = request.clipTimelineStartTime
  const clipEnd = request.clipTimelineEndTime
  const fadeInEnd = request.fadeInEndTime
  const fadeOutStart = request.fadeOutStartTime
  return clipStart !== undefined
    && clipEnd !== undefined
    && fadeInEnd !== undefined
    && fadeOutStart !== undefined
    && (fadeInEnd > clipStart + TIME_EPSILON || fadeOutStart < clipEnd - TIME_EPSILON)
}

function playbackHasShapedGain(request: ScheduledPlaybackAudio): boolean {
  return playbackHasFade(request)
    || request.volumeAnimation != null
    || request.envelope?.curve === 'equal-power'
}

function samplePlaybackGainCurve(request: ScheduledPlaybackAudio): Float32Array {
  const values = new Float32Array(PLAYBACK_EQUAL_POWER_CURVE_POINTS)
  const gains = { volume: 1, balance: 0, leftGain: 1, rightGain: 1 }
  for (let index = 0; index < values.length; index++) {
    const timelineTime = request.timelineStartTime
      + request.duration * index / (values.length - 1)
    writePlaybackClipGainsAtTime(request, timelineTime, gains)
    values[index] = gains.volume * playbackEnvelopeAtTime(request, timelineTime)
  }
  return values
}

function scheduleNodeGain(
  gain: AudioParam,
  request: ScheduledPlaybackAudio,
): void {
  if (playbackHasShapedGain(request)) {
    gain.setValueCurveAtTime(
      samplePlaybackGainCurve(request),
      request.when,
      request.duration,
    )
    return
  }
  const envelope = request.envelope
  if (!envelope) {
    gain.value = request.volume
    return
  }
  const envelopeDuration = envelope.endTime - envelope.startTime
  if (!Number.isFinite(envelopeDuration) || envelopeDuration <= 0) {
    throw new RangeError('Playback audio envelope has an invalid duration')
  }
  const startProgress =
    (request.timelineStartTime - envelope.startTime) / envelopeDuration
  const endProgress =
    (request.timelineStartTime + request.duration - envelope.startTime)
    / envelopeDuration
  if (envelope.curve === 'linear') {
    gain.setValueAtTime(
      crossfadeAudioGain('linear', envelope.role, startProgress)
        * request.volume,
      request.when,
    )
    gain.linearRampToValueAtTime(
      crossfadeAudioGain('linear', envelope.role, endProgress)
        * request.volume,
      request.when + request.duration,
    )
    return
  }
  gain.setValueCurveAtTime(
    createEqualPowerPlaybackCurve(
      envelope.role,
      startProgress,
      endProgress,
      request.volume,
    ),
    request.when,
    request.duration,
  )
}

/** Fold 1 and 3–32 channel buffers to stereo before live routing. */
function foldPlaybackBufferToStereo(
  context: AudioContext,
  buffer: AudioBuffer,
): AudioBuffer {
  const channelCount = buffer.numberOfChannels
  // Already-stereo buffers stay as-is. A missing/non-integer channel count
  // is left unchanged rather than inventing a fold.
  if (!Number.isSafeInteger(channelCount) || channelCount === 2) return buffer
  if (channelCount < 1 || channelCount > 32) {
    throw new RangeError('Playback audio buffer has an invalid channel count')
  }
  const stereo = context.createBuffer(2, buffer.length, buffer.sampleRate)
  foldPlanarBlockToStereo(
    audioBufferPlanes(buffer),
    0,
    buffer.length,
    stereo.getChannelData(0),
    stereo.getChannelData(1),
  )
  return stereo
}

interface StereoMeterTap {
  input: ChannelSplitterNode
  output: ChannelMergerNode
  left: AnalyserNode
  right: AnalyserNode
  leftWindow: Float32Array<ArrayBuffer>
  rightWindow: Float32Array<ArrayBuffer>
  nodes: AudioNode[]
}

function createStereoMeterTap(context: AudioContext): StereoMeterTap {
  const splitter = context.createChannelSplitter(2)
  const left = context.createAnalyser()
  const right = context.createAnalyser()
  const merger = context.createChannelMerger(2)
  left.fftSize = AUDIO_METER_FFT_SIZE
  right.fftSize = AUDIO_METER_FFT_SIZE
  left.smoothingTimeConstant = 0
  right.smoothingTimeConstant = 0
  splitter.connect(left, 0)
  splitter.connect(right, 1)
  left.connect(merger, 0, 0)
  right.connect(merger, 0, 1)
  return {
    input: splitter,
    output: merger,
    left,
    right,
    leftWindow: new Float32Array(AUDIO_METER_FFT_SIZE),
    rightWindow: new Float32Array(AUDIO_METER_FFT_SIZE),
    nodes: [splitter, left, right, merger],
  }
}

function createEffectStage(
  context: AudioContext,
  chain: AudioEffectChain,
): { input: AudioNode; output: AudioNode; nodes: AudioNode[] } {
  if (chain.identity || typeof context.createScriptProcessor !== 'function') {
    const passthrough = context.createGain()
    passthrough.gain.value = 1
    return { input: passthrough, output: passthrough, nodes: [passthrough] }
  }
  const processor = context.createScriptProcessor(
    PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES,
    2,
    2,
  )
  processor.onaudioprocess = (event) => {
    const input = event.inputBuffer
    const output = event.outputBuffer
    const leftIn = input.getChannelData(0)
    const rightIn = input.numberOfChannels > 1 ? input.getChannelData(1) : leftIn
    const leftOut = output.getChannelData(0)
    const rightOut = output.numberOfChannels > 1 ? output.getChannelData(1) : leftOut
    leftOut.set(leftIn)
    if (rightOut !== leftOut) rightOut.set(rightIn)
    chain.process(leftOut, rightOut)
  }
  return { input: processor, output: processor, nodes: [processor] }
}

function processScheduledClipBuffer(
  context: AudioContext,
  buffer: AudioBuffer,
  chain: AudioEffectChain,
  request: ScheduledPlaybackAudio,
): { buffer: AudioBuffer; offset: number; duration: number; preprocessed: boolean } {
  if (chain.identity) {
    return {
      buffer,
      offset: request.offset,
      duration: request.duration,
      preprocessed: false,
    }
  }
  const rate = buffer.sampleRate
  const start = Math.max(0, Math.floor(request.offset * rate))
  const count = Math.min(
    buffer.length - start,
    Math.max(0, Math.round(request.duration * rate)),
  )
  if (count <= 0) {
    return {
      buffer,
      offset: request.offset,
      duration: request.duration,
      preprocessed: false,
    }
  }
  const leftSource = buffer.getChannelData(0)
  const rightSource = buffer.numberOfChannels > 1
    ? buffer.getChannelData(1)
    : leftSource
  const processed = context.createBuffer(2, count, rate)
  const left = processed.getChannelData(0)
  const right = processed.getChannelData(1)
  left.set(leftSource.subarray(start, start + count))
  right.set(rightSource.subarray(start, start + count))
  // Clip gain, fades/crossfades, and balance are part of the clip input to
  // its effect stack. Bake those sample-accurate stages before stateful DSP,
  // matching TimelineAudioMixer's export order exactly.
  const gains = { volume: 1, balance: 0, leftGain: 1, rightGain: 1 }
  for (let index = 0; index < count; index++) {
    const timelineTime = request.timelineStartTime + index / rate
    writePlaybackClipGainsAtTime(request, timelineTime, gains)
    const envelope = playbackEnvelopeAtTime(request, timelineTime)
    left[index] *= envelope * gains.volume * gains.leftGain
    right[index] *= envelope * gains.volume * gains.rightGain
  }
  processAudioBufferWithChain(left, right, chain, PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES)
  return {
    buffer: processed,
    offset: 0,
    duration: count / rate,
    preprocessed: true,
  }
}

/** Splitter -> one gain per channel -> merger; callers set or automate gains. */
function createStereoGainStage(context: AudioContext): {
  input: AudioNode
  output: AudioNode
  left: GainNode
  right: GainNode
  nodes: AudioNode[]
} {
  const splitter = context.createChannelSplitter(2)
  const left = context.createGain()
  const right = context.createGain()
  const merger = context.createChannelMerger(2)
  splitter.connect(left, 0)
  splitter.connect(right, 1)
  left.connect(merger, 0, 0)
  right.connect(merger, 0, 1)
  return { input: splitter, output: merger, left, right, nodes: [splitter, left, right, merger] }
}

function createBalanceStage(
  context: AudioContext,
  leftGain: number,
  rightGain: number,
): { input: AudioNode; output: AudioNode; nodes: AudioNode[] } {
  if (leftGain === 1 && rightGain === 1) {
    const passthrough = context.createGain()
    passthrough.gain.value = 1
    return { input: passthrough, output: passthrough, nodes: [passthrough] }
  }
  const stage = createStereoGainStage(context)
  stage.left.gain.value = leftGain
  stage.right.gain.value = rightGain
  return stage
}

interface TrackPlaybackBus {
  input: GainNode
  meter: StereoMeterTap
  nodes: AudioNode[]
}

function readMeterTap(tap: StereoMeterTap): ReturnType<typeof measureAudioMeterSample> {
  tap.left.getFloatTimeDomainData(tap.leftWindow)
  tap.right.getFloatTimeDomainData(tap.rightWindow)
  return measureAudioMeterSample(tap.leftWindow, tap.rightWindow)
}

/** The only module that turns decoded buffers into an audible Web Audio graph. */
export function createWebAudioPlaybackOutput(
  context: AudioContext,
  mixer?: PlaybackAudioMixerGraph,
): PlaybackAudioOutput {
  const graphNodes: AudioNode[] = []
  const trackBuses = new Map<TrackId, TrackPlaybackBus>()
  const master = context.createGain()
  const masterMeter = createStereoMeterTap(context)
  const masterTargetGain = mixer
    ? (mixer.master.muted ? 0 : mixer.master.volume)
    : 1
  master.gain.value = 0
  graphNodes.push(master, ...masterMeter.nodes)

  let clipDestination: AudioNode = master
  if (mixer) {
    const masterSum = context.createGain()
    masterSum.gain.value = 1
    const masterBalance = createBalanceStage(
      context,
      mixer.master.leftGain,
      mixer.master.rightGain,
    )
    const masterFx = createEffectStage(
      context,
      createAudioEffectChain(mixer.master.audioEffects, context.sampleRate || 48_000),
    )
    masterSum.connect(masterBalance.input)
    masterBalance.output.connect(master)
    master.connect(masterFx.input)
    masterFx.output.connect(masterMeter.input)
    graphNodes.push(...masterFx.nodes)
    graphNodes.push(masterSum, ...masterBalance.nodes)
    for (const track of mixer.tracks) {
      const input = context.createGain()
      input.gain.value = track.volume
      const balance = createBalanceStage(context, track.leftGain, track.rightGain)
      const fx = createEffectStage(
        context,
        createAudioEffectChain(track.audioEffects, context.sampleRate || 48_000),
      )
      const meter = createStereoMeterTap(context)
      input.connect(balance.input)
      balance.output.connect(fx.input)
      fx.output.connect(meter.input)
      const bus: TrackPlaybackBus = {
        input,
        meter,
        nodes: [input, ...balance.nodes, ...fx.nodes, ...meter.nodes],
      }
      trackBuses.set(track.trackId, bus)
      graphNodes.push(...bus.nodes)
    }
    for (const track of mixer.tracks) {
      const bus = trackBuses.get(track.trackId)
      if (!bus) continue
      const parent = track.parentTrackId
        ? trackBuses.get(track.parentTrackId)?.input
        : masterSum
      if (!parent) {
        throw new RangeError(
          `Audio bus "${track.trackId}" has missing parent "${track.parentTrackId}"`,
        )
      }
      bus.meter.output.connect(parent)
    }
    clipDestination = masterSum
  } else {
    master.connect(masterMeter.input)
  }
  masterMeter.output.connect(context.destination)

  const nodes = new Set<ActiveOutputNode>()
  const clipChains = new Map<ClipId, AudioEffectChain>()
  // Fade/envelope splits schedule one decoded buffer several times. Decoded
  // buffers are never written after decode, so fold each one once per output.
  const foldedBuffers = new WeakMap<AudioBuffer, AudioBuffer>()
  let stopped = false
  let graphDisconnected = false
  let armed = false

  const disconnectGraph = (): void => {
    if (graphDisconnected) return
    graphDisconnected = true
    for (const node of graphNodes) node.disconnect()
  }

  const cleanupNode = (record: ActiveOutputNode): void => {
    if (!nodes.delete(record)) return
    record.source.onended = null
    try {
      record.source.disconnect()
    } finally {
      try {
        record.gain.disconnect()
      } finally {
        for (const node of record.balanceNodes) node.disconnect()
      }
    }
    if (stopped && nodes.size === 0) disconnectGraph()
  }

  const schedule = (request: ScheduledPlaybackAudio): void => {
    if (stopped) return
    const source = context.createBufferSource()
    const gain = context.createGain()
    let playbackBuffer = foldedBuffers.get(request.buffer)
    if (!playbackBuffer) {
      playbackBuffer = foldPlaybackBufferToStereo(context, request.buffer)
      if (playbackBuffer !== request.buffer) {
        foldedBuffers.set(request.buffer, playbackBuffer)
      }
    }
    let scheduledBuffer = playbackBuffer
    let scheduledOffset = request.offset
    let scheduledDuration = request.duration
    let clipInputPreprocessed = false
    const clipEffects = request.audioEffects
    if (clipEffects && clipEffects.length > 0) {
      let chain = clipChains.get(request.clipId)
      if (!chain) {
        chain = createAudioEffectChain(
          clipEffects,
          playbackBuffer.sampleRate || 48_000,
        )
        clipChains.set(request.clipId, chain)
      }
      const processed = processScheduledClipBuffer(
        context,
        playbackBuffer,
        chain,
        request,
      )
      scheduledBuffer = processed.buffer
      scheduledOffset = processed.offset
      scheduledDuration = processed.duration
      clipInputPreprocessed = processed.preprocessed
    }
    source.buffer = scheduledBuffer
    if (clipInputPreprocessed) gain.gain.value = 1
    else scheduleNodeGain(gain.gain, request)
    source.connect(gain)
    const destination = (
      request.trackId !== undefined
        ? trackBuses.get(request.trackId)?.input
        : undefined
    ) ?? clipDestination
    const balanceNodes: AudioNode[] = []
    if (
      !clipInputPreprocessed
      && playbackBuffer.numberOfChannels >= 2
      && (
        request.balanceAnimation != null
        || (
          request.balance !== undefined
          && request.balance !== 0
        )
      )
    ) {
      const balance = createStereoGainStage(context)
      if (request.balanceAnimation != null) {
        const leftCurve = new Float32Array(PLAYBACK_EQUAL_POWER_CURVE_POINTS)
        const rightCurve = new Float32Array(PLAYBACK_EQUAL_POWER_CURVE_POINTS)
        const gains = { volume: 1, balance: 0, leftGain: 1, rightGain: 1 }
        for (let index = 0; index < leftCurve.length; index++) {
          const timelineTime = request.timelineStartTime
            + request.duration * index / (leftCurve.length - 1)
          writePlaybackClipGainsAtTime(request, timelineTime, gains)
          leftCurve[index] = gains.leftGain
          rightCurve[index] = gains.rightGain
        }
        balance.left.gain.setValueCurveAtTime(leftCurve, request.when, request.duration)
        balance.right.gain.setValueCurveAtTime(rightCurve, request.when, request.duration)
      } else {
        balance.left.gain.value = request.leftGain ?? 1
        balance.right.gain.value = request.rightGain ?? 1
      }
      gain.connect(balance.input)
      balance.output.connect(destination)
      balanceNodes.push(...balance.nodes)
    } else {
      gain.connect(destination)
    }

    const record = { source, gain, balanceNodes }
    nodes.add(record)
    source.onended = () => cleanupNode(record)
    try {
      source.start(request.when, scheduledOffset, scheduledDuration)
      if (!armed) {
        master.gain.cancelScheduledValues(request.when)
        master.gain.setValueAtTime(0, request.when)
        master.gain.linearRampToValueAtTime(
          masterTargetGain,
          request.when + 0.005,
        )
        armed = true
      }
    } catch (cause) {
      cleanupNode(record)
      throw cause
    }
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    const now = context.currentTime
    if (context.state !== 'running') {
      try {
        master.gain.cancelScheduledValues(now)
      } catch {
        // A closed context can reject automation cleanup.
      }
      master.gain.value = 0
      for (const record of [...nodes]) {
        try {
          record.source.stop()
        } catch {
          // The node may already have ended or the context may be closed.
        }
        cleanupNode(record)
      }
      disconnectGraph()
      return
    }

    const stopAt = now + 0.005
    try {
      master.gain.cancelScheduledValues(now)
      master.gain.setValueAtTime(master.gain.value, now)
      master.gain.linearRampToValueAtTime(0, stopAt)
    } catch {
      master.gain.value = 0
    }
    for (const record of [...nodes]) {
      try {
        record.source.stop(stopAt)
      } catch {
        cleanupNode(record)
      }
    }
    if (nodes.size === 0) disconnectGraph()
    else {
      // `onended` should own normal cleanup, but a wall-clock fallback keeps
      // broken/paused implementations from retaining the graph indefinitely.
      globalThis.setTimeout(() => {
        for (const record of [...nodes]) cleanupNode(record)
        disconnectGraph()
      }, 50)
    }
  }

  const silentTrackMeters = (): PlaybackAudioTrackMeter[] =>
    mixer === undefined
      ? []
      : mixer.tracks.map((track) => ({
          trackId: track.trackId,
          peakLeft: 0,
          peakRight: 0,
          peakMaster: 0,
        }))

  const diagnostics = (): PlaybackAudioOutputDiagnostics => {
    if (stopped) {
      return {
        contextTime: context.currentTime,
        activeNodeCount: nodes.size,
        rms: 0,
        peakLeft: 0,
        peakRight: 0,
        peakMaster: 0,
        meterSampleSize: AUDIO_METER_FFT_SIZE,
        trackMeters: silentTrackMeters(),
      }
    }
    const sample = readMeterTap(masterMeter)
    const trackMeters: PlaybackAudioTrackMeter[] = []
    if (mixer) {
      for (const track of mixer.tracks) {
        const bus = trackBuses.get(track.trackId)
        const peaks = bus === undefined
          ? { left: 0, right: 0, master: 0, rms: 0 }
          : readMeterTap(bus.meter)
        trackMeters.push({
          trackId: track.trackId,
          peakLeft: peaks.left,
          peakRight: peaks.right,
          peakMaster: peaks.master,
        })
      }
    }
    return {
      contextTime: context.currentTime,
      activeNodeCount: nodes.size,
      rms: sample.rms,
      peakLeft: sample.left,
      peakRight: sample.right,
      peakMaster: sample.master,
      meterSampleSize: AUDIO_METER_FFT_SIZE,
      trackMeters,
    }
  }

  return {
    currentTime: () => context.currentTime,
    schedule,
    stop,
    diagnostics,
  }
}

const realDeps: PlaybackAudioDeps = {
  createMediaSource: createMediabunnyPlaybackAudioSource,
  createOutput: createWebAudioPlaybackOutput,
  schedulePump: (callback, delayMs) => window.setTimeout(callback, delayMs),
  cancelPump: (id) => window.clearTimeout(id),
  lookaheadSeconds: PLAYBACK_AUDIO_LOOKAHEAD_SECONDS,
  startLeadSeconds: PLAYBACK_AUDIO_START_LEAD_SECONDS,
  pumpIntervalMs: PLAYBACK_AUDIO_PUMP_INTERVAL_MS,
}

function validateDeps(deps: PlaybackAudioDeps): void {
  if (!Number.isFinite(deps.lookaheadSeconds) || deps.lookaheadSeconds <= 0) {
    throw new RangeError('Audio lookahead must be positive')
  }
  if (!Number.isFinite(deps.startLeadSeconds) || deps.startLeadSeconds < 0) {
    throw new RangeError('Audio start lead must be non-negative')
  }
  if (!Number.isFinite(deps.pumpIntervalMs) || deps.pumpIntervalMs <= 0) {
    throw new RangeError('Audio pump interval must be positive')
  }
}

/**
 * Prime and start one immutable timeline-audio session. The returned anchor
 * is the exact AudioContext time the video engine must share.
 */
export async function startTimelineAudioPlayback(
  context: AudioContext,
  doc: TimelineDoc,
  fromFrame: number,
  resolveAsset: PlaybackAssetResolver,
  options: StartTimelineAudioOptions = {},
  deps: PlaybackAudioDeps = realDeps,
): Promise<TimelineAudioPlaybackSession> {
  validateDeps(deps)
  const durationFrames = Math.min(options.endFrameExclusive ?? Infinity, docDurationFrames(doc))
  if (
    !Number.isSafeInteger(durationFrames)
    || (options.loopStartFrame !== undefined && (!Number.isSafeInteger(options.loopStartFrame)
      || options.loopStartFrame < 0 || options.loopStartFrame > fromFrame))
    || !Number.isSafeInteger(fromFrame)
    || fromFrame < 0
    || fromFrame >= durationFrames
  ) {
    throw new RangeError('Audio playback start frame is outside the timeline')
  }

  const plans = buildAudioClipPlans(
    doc,
    options.sourceBoundsCatalog ?? EMPTY_SOURCE_BOUNDS,
    options.mixPlan,
  ).filter(
    (plan) => plan.timelineEndFrame > (options.loopStartFrame ?? fromFrame),
  )
  const fromTime = framesToSeconds(fromFrame, doc.frameRate)
  const durationTime = framesToSeconds(durationFrames, doc.frameRate)
  const loopStart = options.loopStartFrame === undefined
    ? null : framesToSeconds(options.loopStartFrame, doc.frameRate)
  const loopDuration = loopStart === null ? 0
    : framesToSeconds(durationFrames - options.loopStartFrame!, doc.frameRate)
  const output = deps.createOutput(
    context,
    options.mixPlan ?? timelineAudioMixerGraph(doc),
  )
  const media = deps.createMediaSource(resolveAsset)
  const cursorStates = new Map<ClipId, ClipCursorState>()
  const failedClips = new Set<ClipId>()
  const exhaustedClips = new Set<ClipId>()
  const admittedStretchClips = new Set<ClipId>()

  let anchorTime = output.currentTime()
  let scheduledThroughTime = fromTime
  let pumpTimer: number | null = null
  let stopped = false
  let closePromise: Promise<void> | null = null
  let abortHandler: (() => void) | null = null

  const warnMedia = (
    plan: AudioClipPlan,
    stage: Extract<TimelineAudioPlaybackWarning, { scope: 'media' }>['stage'],
    cause: unknown,
    reason: MediaRuntimeFailure['reason'] = 'decode-failed',
    trackKind: MediaRuntimeFailure['trackKind'] = 'audio',
  ): void => {
    options.onWarning?.({
      scope: 'media',
      stage,
      clipId: plan.clipId,
      assetId: plan.assetId,
      trackKind,
      reason,
      cause,
    })
  }

  const warnGlobal = (
    stage: Extract<TimelineAudioPlaybackWarning, { scope: 'global' }>['stage'],
    cause: unknown,
  ): void => {
    options.onWarning?.({ scope: 'global', stage, cause })
  }

  const closeCursor = async (clipId: ClipId): Promise<void> => {
    const state = cursorStates.get(clipId)
    if (!state) return
    cursorStates.delete(clipId)
    admittedStretchClips.delete(clipId)
    state.stretchSession?.close()
    state.stretchChunk = null
    await state.cursor.close()
  }

  const openCursor = async (
    plan: AudioClipPlan,
    timelineStartTime: number,
  ): Promise<ClipCursorState | null> => {
    const existing = cursorStates.get(plan.clipId)
    if (existing) return existing
    if (
      failedClips.has(plan.clipId)
      || exhaustedClips.has(plan.clipId)
      || stopped
    ) return null

    const timelineOffset = Math.max(timelineStartTime, plan.timelineStartTime)
      - plan.timelineStartTime
    const outputStartSample = Math.round(
      Math.max(timelineStartTime, plan.timelineStartTime) * doc.audioSampleRate,
    ) - plan.timelineStartSample
    const sourceStartTime = isRampedPlaybackPlan(plan)
      ? rampedAudioSourceSampleAtOutputSample({
          ramp: plan.ramp,
          frameRate: doc.frameRate,
          sampleRate: doc.audioSampleRate,
          timelineStartFrame: plan.timelineStartFrame,
          clipTimelineStartFrame: plan.clipTimelineStartFrame,
          outputStartSample,
        }) / doc.audioSampleRate
      : plan.stretch !== undefined
        ? plan.decodeStartTime
          + timelineOffset * plan.stretch.rate.numerator
            / plan.stretch.rate.denominator
      : plan.sourceStartTime + timelineOffset
    if (isTimeStretchedPlaybackPlan(plan)) {
      if (admittedStretchClips.size >= AUDIO_STRETCH_MAX_SESSIONS) {
        return null
      }
      admittedStretchClips.add(plan.clipId)
    }
    try {
      const decodedCursor = await media.openClip({
        assetId: plan.assetId,
        startTime: sourceStartTime,
        endTime: plan.decodeEndTime,
        ...(isTimeStretchedPlaybackPlan(plan)
          ? {
              stretchLead: true as const,
              stretchSampleRate: doc.audioSampleRate,
            }
          : {}),
      })
      const cursor = projectRatePlaybackCursor(
        context,
        decodedCursor,
        doc.audioSampleRate,
      )
      if (stopped) {
        admittedStretchClips.delete(plan.clipId)
        await cursor.close()
        return null
      }
      const state: ClipCursorState = {
        plan,
        cursor,
        pending: null,
        stretchSession: null,
        stretchSampleRate: null,
        stretchChunk: null,
        stretchChunkOffset: 0,
        stretchSourceTime: sourceStartTime,
        pendingFrameOffset: 0,
        done: false,
      }
      cursorStates.set(plan.clipId, state)
      return state
    } catch (cause) {
      admittedStretchClips.delete(plan.clipId)
      if (stopped) return null
      failedClips.add(plan.clipId)
      const classified =
        cause instanceof MediaAssetRuntimeError
        && cause.assetId === plan.assetId
        && cause.failure.surface === 'audio-playback'
          ? cause.failure
          : null
      warnMedia(
        plan,
        'source-open',
        cause,
        classified ? classified.reason : 'decode-failed',
        classified ? classified.trackKind : 'audio',
      )
      return null
    }
  }

  const fillStretchChunk = async (
    state: ClipCursorState,
  ): Promise<void> => {
    const left = new Float32Array(AUDIO_STRETCH_RECHUNK_FRAMES)
    const right = new Float32Array(AUDIO_STRETCH_RECHUNK_FRAMES)
    let written = 0
    while (written < AUDIO_STRETCH_RECHUNK_FRAMES && !state.done) {
      if (!state.pending) {
        const step = await state.cursor.next()
        if (step.done) {
          state.done = true
          exhaustedClips.add(state.plan.clipId)
          break
        }
        state.pending = step.value
        state.pendingFrameOffset = 0
      }
      const wrapped = state.pending
      const buffer = wrapped.buffer
      const sampleRate = buffer.sampleRate
      if (!isSupportedStretchSampleRate(sampleRate)) {
        throw new RangeError(
          'Audio stretch sample rate must be 44100, 48000, or 96000',
        )
      }
      if (
        !Number.isSafeInteger(buffer.length)
        || buffer.length < 1
        || !Number.isSafeInteger(buffer.numberOfChannels)
        || buffer.numberOfChannels < 1
        || buffer.numberOfChannels > 32
      ) throw new Error('Decoded audio buffer has invalid PCM geometry')
      if (
        state.stretchSampleRate !== null
        && state.stretchSampleRate !== sampleRate
      ) throw new Error('Decoded audio sample rate changed during a stretch session')
      state.stretchSampleRate = sampleRate

      const sourceFrame = Math.max(
        state.pendingFrameOffset,
        Math.ceil(
          (state.stretchSourceTime - wrapped.timestamp) * sampleRate
          - TIME_EPSILON,
        ),
      )
      if (sourceFrame >= buffer.length) {
        state.pending = null
        state.pendingFrameOffset = 0
        continue
      }
      const copied = Math.min(
        buffer.length - sourceFrame,
        AUDIO_STRETCH_RECHUNK_FRAMES - written,
      )
      foldPlanarBlockToStereo(
        audioBufferPlanes(buffer),
        sourceFrame,
        copied,
        left,
        right,
        written,
      )
      written += copied
      state.pendingFrameOffset = sourceFrame + copied
      state.stretchSourceTime =
        wrapped.timestamp + state.pendingFrameOffset / sampleRate
      if (state.pendingFrameOffset >= buffer.length) {
        state.pending = null
        state.pendingFrameOffset = 0
      }
    }
    state.stretchChunk = { left, right }
    state.stretchChunkOffset = 0
  }

  const readStretchSource = async (
    state: ClipCursorState,
    sampleCount: number,
  ): Promise<StereoPcm> => {
    const left = new Float32Array(sampleCount)
    const right = new Float32Array(sampleCount)
    let written = 0
    while (written < sampleCount) {
      if (
        !state.stretchChunk
        || state.stretchChunkOffset === state.stretchChunk.left.length
      ) await fillStretchChunk(state)
      const chunk = state.stretchChunk!
      const copied = Math.min(
        chunk.left.length - state.stretchChunkOffset,
        sampleCount - written,
      )
      left.set(
        chunk.left.subarray(
          state.stretchChunkOffset,
          state.stretchChunkOffset + copied,
        ),
        written,
      )
      right.set(
        chunk.right.subarray(
          state.stretchChunkOffset,
          state.stretchChunkOffset + copied,
        ),
        written,
      )
      state.stretchChunkOffset += copied
      written += copied
    }
    return { left, right }
  }

  const readPlanInterval = async (
    plan: AudioClipPlan,
    intervalStart: number,
    intervalEnd: number,
  ): Promise<PreparedAudioEvent[]> => {
    const timelineStart = Math.max(intervalStart, plan.timelineStartTime)
    const timelineEnd = Math.min(intervalEnd, plan.timelineEndTime)
    if (timelineEnd <= timelineStart + TIME_EPSILON || stopped) return []
    if (isRampedPlaybackPlan(plan) && plan.ramp.silent) return []

    const cursorState = await openCursor(plan, timelineStart)
    if (!cursorState || stopped) return []
    if (isTimeStretchedPlaybackPlan(plan)) {
      try {
        if (!cursorState.pending) {
          const step = await cursorState.cursor.next()
          if (step.done) {
            cursorState.done = true
            exhaustedClips.add(plan.clipId)
            await closeCursor(plan.clipId)
            return []
          }
          cursorState.pending = step.value
          cursorState.pendingFrameOffset = 0
        }
        const sampleRate = cursorState.pending.buffer.sampleRate
        if (
          !Number.isSafeInteger(sampleRate)
          || sampleRate !== doc.audioSampleRate
        ) {
          throw new RangeError(
            'Audio stretch buffer must use the document sample rate',
          )
        }
        const outputStartSample = Math.round(timelineStart * sampleRate)
          - plan.timelineStartSample
        const outputEndSample = Math.round(timelineEnd * sampleRate)
          - plan.timelineStartSample
        const sampleCount = outputEndSample - outputStartSample
        if (sampleCount < 1) return []
        cursorState.stretchSampleRate = sampleRate
        cursorState.stretchSession ??= isRampedPlaybackPlan(plan)
          ? createRampedAudioStretcher({
              ramp: plan.ramp,
              frameRate: doc.frameRate,
              sampleRate,
              timelineStartFrame: plan.timelineStartFrame,
              clipTimelineStartFrame: plan.clipTimelineStartFrame,
              outputStartSample,
            })
          : createConstantRateAudioStretcher({
              stretch: plan.stretch,
              sampleRate,
              outputStartSample,
            })
        const stretched = await cursorState.stretchSession.pull(
          sampleCount,
          (count) => readStretchSource(cursorState, count),
        )
        const buffer = context.createBuffer(2, sampleCount, sampleRate)
        buffer.getChannelData(0).set(stretched.left)
        buffer.getChannelData(1).set(stretched.right)
        const wrapped: PlaybackAudioBuffer = {
          buffer,
          timestamp: timelineStart,
          duration: sampleCount / sampleRate,
        }
        const events = preparedEventsForOverlap(
          plan,
          wrapped,
          timelineStart,
          timelineStart,
          timelineStart + wrapped.duration,
        )
        if (timelineEnd >= plan.timelineEndTime - TIME_EPSILON) {
          await closeCursor(plan.clipId)
        }
        return events
      } catch (cause) {
        if (!stopped) {
          failedClips.add(plan.clipId)
          warnMedia(plan, 'decode', cause)
          try {
            await closeCursor(plan.clipId)
          } catch (cleanupCause) {
            warnGlobal('cleanup', cleanupCause)
          }
        }
        return []
      }
    }
    const sourceStart =
      plan.sourceStartTime + (timelineStart - plan.timelineStartTime)
    const sourceEnd =
      plan.sourceStartTime + (timelineEnd - plan.timelineStartTime)
    const events: PreparedAudioEvent[] = []

    while (!stopped && !cursorState.done) {
      if (!cursorState.pending) {
        let step: IteratorResult<PlaybackAudioBuffer, void>
        try {
          step = await cursorState.cursor.next()
        } catch (cause) {
          if (stopped) break
          failedClips.add(plan.clipId)
          cursorState.done = true
          warnMedia(plan, 'decode', cause)
          break
        }
        if (stopped) break
        if (step.done) {
          cursorState.done = true
          exhaustedClips.add(plan.clipId)
          break
        }
        cursorState.pending = step.value
      }

      const wrapped = cursorState.pending
      if (!wrapped) continue
      const bufferDuration = wrapped.buffer.duration
      const usableDuration = Math.min(wrapped.duration, bufferDuration)
      if (
        !Number.isFinite(wrapped.timestamp)
        || !Number.isFinite(usableDuration)
        || usableDuration <= 0
      ) {
        cursorState.pending = null
        warnMedia(
          plan,
          'decoded-timing',
          new Error('Decoded audio buffer has invalid timing'),
        )
        continue
      }

      const bufferStart = wrapped.timestamp
      const bufferEnd = bufferStart + usableDuration
      if (bufferEnd <= sourceStart + TIME_EPSILON) {
        cursorState.pending = null
        continue
      }
      if (bufferStart >= sourceEnd - TIME_EPSILON) break

      const overlapStart = Math.max(sourceStart, bufferStart)
      const overlapEnd = Math.min(sourceEnd, bufferEnd)
      if (overlapEnd > overlapStart + TIME_EPSILON) {
        events.push(...preparedEventsForOverlap(
          plan,
          wrapped,
          bufferStart,
          overlapStart,
          overlapEnd,
        ))
      }

      if (bufferEnd <= sourceEnd + TIME_EPSILON) {
        cursorState.pending = null
      } else {
        break
      }
    }

    if (
      cursorState.done
      || timelineEnd >= plan.timelineEndTime - TIME_EPSILON
    ) {
      try {
        await closeCursor(plan.clipId)
      } catch (cause) {
        warnGlobal('cleanup', cause)
      }
    }
    return events
  }

  const prepareInterval = async (
    intervalStart: number,
    intervalEnd: number,
  ): Promise<PreparedAudioEvent[]> => {
    const relevant = plans.filter(
      (plan) =>
        plan.timelineStartTime < intervalEnd - TIME_EPSILON
        && plan.timelineEndTime > intervalStart + TIME_EPSILON,
    )
    const batches = await Promise.all(
      relevant.map((plan) => readPlanInterval(plan, intervalStart, intervalEnd)),
    )
    return batches.flat().sort((left, right) =>
      left.timelineStartTime - right.timelineStartTime
      || left.clipId.localeCompare(right.clipId),
    )
  }

  // Keep the scheduling horizon monotonic in context time. Each batch
  // retains its authored timeline coordinates for fades, DSP and automation.
  // Never wait for a video tick at Out to prime the next audible cycle.
  let cycle = 0
  let shortLoop: PreparedAudioEvent[] | undefined
  const prepareWindow = async (start: number, end: number) => {
    if (loopStart === null) return [{ events: await prepareInterval(start, end), shift: 0 }]
    const batches: { events: PreparedAudioEvent[]; shift: number }[] = []
    let position = start
    while (!stopped && position < end - TIME_EPSILON) {
      const index = Math.floor((position - loopStart + TIME_EPSILON) / loopDuration)
      const shift = index * loopDuration
      const localStart = Math.max(loopStart, position - shift)
      const localEnd = Math.min(durationTime, end - shift)
      if (index !== cycle) {
        cycle = index
        await Promise.all([...cursorStates.keys()].map(closeCursor))
        exhaustedClips.clear()
      }
      if (stopped) break
      if (loopDuration <= deps.lookaheadSeconds) {
        // A tiny loop may repeat many times within one lookahead. Decode
        // once, then borrow only the intersecting part of each buffer.
        shortLoop ??= await prepareInterval(loopStart, durationTime)
        const events: PreparedAudioEvent[] = []
        for (const event of shortLoop) {
          const begin = Math.max(localStart, event.timelineStartTime)
          const finish = Math.min(localEnd, event.timelineStartTime + event.duration)
          if (begin < finish - TIME_EPSILON) events.push({
            ...event, timelineStartTime: begin, duration: finish - begin,
            offset: event.offset + (begin - event.timelineStartTime),
          })
        }
        batches.push({ events, shift })
      } else {
        batches.push({ events: await prepareInterval(localStart, localEnd), shift })
      }
      const next = loopStart + (index + 1) * loopDuration
      if (next <= position) throw new RangeError('Invalid playback loop duration')
      position = next
    }
    return batches
  }

  const scheduleEvents = (events: readonly PreparedAudioEvent[], shift: number): void => {
    for (const event of events) {
      if (stopped) return
      let when = anchorTime + shift + (event.timelineStartTime - fromTime)
      let timelineStartTime = event.timelineStartTime
      let offset = event.offset
      let duration = event.duration
      const now = output.currentTime()
      if (when < now) {
        const lateness = now - when
        when = now
        timelineStartTime += lateness
        offset += lateness
        duration -= lateness
      }
      duration = Math.min(duration, event.buffer.duration - offset)
      if (duration <= TIME_EPSILON) continue

      try {
        output.schedule({
          ...event,
          timelineStartTime,
          when,
          offset,
          duration,
        })
      } catch (cause) {
        warnGlobal('output-schedule', cause)
      }
    }
  }

  const stop = (): Promise<void> => {
    if (closePromise) return closePromise
    stopped = true
    shortLoop = undefined
    if (abortHandler) {
      options.signal?.removeEventListener('abort', abortHandler)
      abortHandler = null
    }
    if (pumpTimer !== null) {
      deps.cancelPump(pumpTimer)
      pumpTimer = null
    }
    let failure: unknown
    try {
      output.stop()
    } catch (cause) {
      failure = cause
    }

    // Start all cancellation immediately. In particular, do not wait behind
    // a pending decoder read: media.close() disposes the Input that unblocks it.
    const cursorClosures = [...cursorStates.keys()].map((clipId) =>
      closeCursor(clipId)
    )
    let mediaClosure: Promise<void>
    try {
      mediaClosure = media.close()
    } catch (cause) {
      mediaClosure = Promise.reject(cause)
    }
    closePromise = (async () => {
      const settled = await Promise.allSettled([
        ...cursorClosures,
        mediaClosure,
      ])
      for (const entry of settled) {
        if (entry.status === 'rejected') failure ??= entry.reason
      }
      if (failure !== undefined) throw failure
    })()
    return closePromise
  }

  const runPump = async (): Promise<void> => {
    if (stopped) return
    const elapsed = Math.max(0, output.currentTime() - anchorTime)
    const now = fromTime + elapsed
    const target = Math.min(loopStart === null ? durationTime : Infinity, now + deps.lookaheadSeconds)
    if (target <= scheduledThroughTime + TIME_EPSILON) return
    // A throttled/background tab must not decode every missed loop.
    const start = loopStart === null ? scheduledThroughTime : Math.max(now, scheduledThroughTime)
    const batches = await prepareWindow(start, target)
    if (stopped) return
    for (const { events, shift } of batches) scheduleEvents(events, shift)
    scheduledThroughTime = target
  }

  const queuePump = (): void => {
    if (stopped || (loopStart === null && scheduledThroughTime >= durationTime - TIME_EPSILON)) return
    pumpTimer = deps.schedulePump(() => {
      pumpTimer = null
      void (async () => {
        let failure: unknown
        try {
          await runPump()
        } catch (cause) {
          failure = cause
        }
        if (failure !== undefined) {
          warnGlobal('pump', failure)
          void stop().catch((cause) => warnGlobal('cleanup', cause))
        } else {
          queuePump()
        }
      })()
    }, deps.pumpIntervalMs)
  }

  abortHandler = () => {
    void stop().catch((cause) => warnGlobal('cleanup', cause))
  }
  options.signal?.addEventListener('abort', abortHandler, { once: true })

  try {
    throwIfAborted(options.signal, 'Playback audio startup was cancelled')
    const initialEnd = Math.min(
      loopStart === null ? durationTime : Infinity,
      fromTime + deps.lookaheadSeconds,
    )
    const initialBatches = await prepareWindow(fromTime, initialEnd)
    throwIfAborted(options.signal, 'Playback audio startup was cancelled')

    const minimumLead = options.minimumStartLeadSeconds ?? 0
    if (!Number.isFinite(minimumLead) || minimumLead < 0) {
      throw new RangeError('Requested playback start lead must be non-negative')
    }
    const scheduled = output.currentTime() + Math.max(deps.startLeadSeconds, minimumLead)
    anchorTime = options.minimumStartLeadSeconds === undefined
      ? scheduled
      : Math.ceil(scheduled * context.sampleRate) / context.sampleRate
    for (const { events, shift } of initialBatches) scheduleEvents(events, shift)
    scheduledThroughTime = initialEnd
    queuePump()
  } catch (cause) {
    try {
      await stop()
    } catch {
      // Preserve startup/abort as the primary failure.
    }
    throw cause
  }

  return {
    anchorTime,
    stop,
    diagnostics: () => ({
      ...output.diagnostics(),
      activeDecoderCount: cursorStates.size,
      pendingBufferCount: [...cursorStates.values()].filter(
        (cursor) => cursor.pending !== null,
      ).length,
      anchorTime,
      fromFrame,
      scheduledThroughTimelineTime: scheduledThroughTime,
      scheduledThroughContextTime:
        anchorTime + (scheduledThroughTime - fromTime),
    }),
  }
}
