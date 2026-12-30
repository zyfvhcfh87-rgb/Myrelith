import type { AssetId, Clip, TimelineDoc } from '../../domain/schema'
import {
  createTimelineAudioMixPlan,
  isRampedAudioClipPlan,
  isStretchedAudioClipPlan,
  type TimelineAudioMixPlan,
} from '../../domain/audioMixPlan'
import type { SourceBoundsCatalog } from '../../domain/crossfadePlan'
import { audibleTracks, docDurationFrames } from '../../domain/selectors'
import { audioSampleBoundary, framesToSeconds, rangeEnd } from '../../domain/time'
import { sourceTicksToSeconds } from '../../domain/sourceTimeMap'
import {
  TIME_EPSILON,
  EMPTY_SOURCE_BOUNDS,
  type PlaybackAudioBuffer,
  type StretchedAudioClipPlan,
  type RampedAudioClipPlan,
  type AudioClipPlan,
  type PreparedAudioEvent,
} from './types'

export function isTimeStretchedPlaybackPlan(
  plan: AudioClipPlan,
): plan is StretchedAudioClipPlan | RampedAudioClipPlan {
  return plan.stretch !== undefined || plan.ramp !== undefined
}

export function isRampedPlaybackPlan(
  plan: AudioClipPlan,
): plan is RampedAudioClipPlan {
  return plan.ramp !== undefined
}

export function preparedEventsForOverlap(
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

export function assertFiniteTime(value: number, label: string): void {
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

export function buildAudioClipPlans(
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
