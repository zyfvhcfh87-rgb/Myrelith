import { MediaAssetRuntimeError, type MediaRuntimeFailure } from '../../domain/mediaCompatibility'
import type { ClipId, TimelineDoc } from '../../domain/schema'
import { foldPlanarBlockToStereo } from '../../domain/audioChannelMix'
import {
  AUDIO_STRETCH_MAX_SESSIONS,
  AUDIO_STRETCH_RECHUNK_FRAMES,
  createConstantRateAudioStretcher,
  createRampedAudioStretcher,
  isSupportedStretchSampleRate,
  rampedAudioSourceSampleAtOutputSample,
  type ConstantRateAudioStretcher,
  type StereoPcm,
} from '../audioStretch'
import {
  TIME_EPSILON,
  type PlaybackAudioBuffer,
  type PlaybackAudioCursor,
  type PlaybackAudioMediaSource,
  type TimelineAudioPlaybackWarning,
  type StartTimelineAudioOptions,
  type AudioClipPlan,
  type PreparedAudioEvent,
} from './types'
import { audioBufferPlanes, decodedSampleBoundary, projectRatePlaybackCursor } from './resampling'
import {
  isTimeStretchedPlaybackPlan,
  isRampedPlaybackPlan,
  preparedEventsForOverlap,
} from './clipPlans'

interface ClipCursorState {
  plan: AudioClipPlan
  cursor: PlaybackAudioCursor
  pending: PlaybackAudioBuffer | null
  stretchSession: ConstantRateAudioStretcher | null
  stretchSampleRate: number | null
  stretchChunk: StereoPcm | null
  stretchChunkOffset: number
  stretchSourceSample: number
  done: boolean
}

/** Sequential clip cursors and stretch sessions for a single playback session. */
export function createClipReader(
  context: AudioContext,
  doc: TimelineDoc,
  media: PlaybackAudioMediaSource,
  options: StartTimelineAudioOptions,
  isStopped: () => boolean,
  warnGlobal: (
    stage: Extract<TimelineAudioPlaybackWarning, { scope: 'global' }>['stage'],
    cause: unknown,
  ) => void,
) {
  const cursorStates = new Map<ClipId, ClipCursorState>()
  const failedClips = new Set<ClipId>()
  const exhaustedClips = new Set<ClipId>()
  const admittedStretchClips = new Set<ClipId>()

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
      || isStopped()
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
      if (isStopped()) {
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
        stretchSourceSample: Math.round(sourceStartTime * doc.audioSampleRate),
        done: false,
      }
      cursorStates.set(plan.clipId, state)
      return state
    } catch (cause) {
      admittedStretchClips.delete(plan.clipId)
      if (isStopped()) return null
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

      const packetStart = decodedSampleBoundary(wrapped.timestamp, sampleRate)
      if (!Number.isSafeInteger(packetStart)) throw new Error('Invalid stretch packet timestamp')
      const sourceFrame = state.stretchSourceSample - packetStart
      if (sourceFrame < 0) {
        // Fresh planes already contain silence. Keep the pending packet
        // until its timestamp, even if the gap spans several rechunks.
        const silence = Math.min(-sourceFrame, AUDIO_STRETCH_RECHUNK_FRAMES - written)
        written += silence
        state.stretchSourceSample += silence
        continue
      }
      if (sourceFrame >= buffer.length) {
        state.pending = null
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
      state.stretchSourceSample += copied
      if (sourceFrame + copied >= buffer.length) state.pending = null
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
    if (timelineEnd <= timelineStart + TIME_EPSILON || isStopped()) return []
    if (isRampedPlaybackPlan(plan) && plan.ramp.silent) return []

    const cursorState = await openCursor(plan, timelineStart)
    if (!cursorState || isStopped()) return []
    if (isTimeStretchedPlaybackPlan(plan)) {
      try {
        if (!cursorState.stretchSession && !cursorState.pending) {
          const step = await cursorState.cursor.next()
          if (step.done) {
            cursorState.done = true
            exhaustedClips.add(plan.clipId)
            await closeCursor(plan.clipId)
            return []
          }
          cursorState.pending = step.value
        }
        const sampleRate = cursorState.pending?.buffer.sampleRate ?? cursorState.stretchSampleRate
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
        if (!isStopped()) {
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

    while (!isStopped() && !cursorState.done) {
      if (!cursorState.pending) {
        let step: IteratorResult<PlaybackAudioBuffer, void>
        try {
          step = await cursorState.cursor.next()
        } catch (cause) {
          if (isStopped()) break
          failedClips.add(plan.clipId)
          cursorState.done = true
          warnMedia(plan, 'decode', cause)
          break
        }
        if (isStopped()) break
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

  return {
    readPlanInterval,
    closeCursors: () => [...cursorStates.keys()].map(closeCursor),
    resetExhausted: () => exhaustedClips.clear(),
    diagnostics: () => ({
      activeDecoderCount: cursorStates.size,
      pendingBufferCount: [...cursorStates.values()].filter(
        (cursor) => cursor.pending !== null,
      ).length,
    }),
  }
}
