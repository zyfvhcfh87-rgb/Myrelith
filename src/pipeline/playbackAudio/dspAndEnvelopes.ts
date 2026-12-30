import {
  crossfadeAudioGain,
  writeClipAudioGainsAtLocalFrame,
  type MutableClipAudioGains,
} from '../../domain/audioMixPlan'
import {
  PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES,
  processAudioBufferWithChain,
  type AudioEffectChain,
} from '../../domain/audioDsp'
import type { CrossfadeLegRole } from '../../domain/crossfadePlan'
import { clipLocalFrameAtSeconds } from '../../domain/time'
import {
  PLAYBACK_EQUAL_POWER_CURVE_POINTS,
  TIME_EPSILON,
  type ScheduledPlaybackAudio,
} from './types'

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
export function writePlaybackClipGainsAtTime(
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

export function scheduleNodeGain(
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

export function createEffectStage(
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

export function processScheduledClipBuffer(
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
