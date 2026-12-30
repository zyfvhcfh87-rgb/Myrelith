import type { ClipId, TrackId } from '../../domain/schema'
import { createAudioEffectChain } from '../../domain/audioEffectStack'
import type { AudioEffectChain } from '../../domain/audioDsp'
import { AUDIO_METER_FFT_SIZE, measureAudioMeterSample } from '../../domain/audioMeter'
import {
  PLAYBACK_EQUAL_POWER_CURVE_POINTS,
  type ScheduledPlaybackAudio,
  type PlaybackAudioTrackMeter,
  type PlaybackAudioOutputDiagnostics,
  type PlaybackAudioMixerGraph,
  type PlaybackAudioOutput,
} from './types'
import { foldPlaybackBufferToStereo } from './resampling'
import {
  writePlaybackClipGainsAtTime,
  scheduleNodeGain,
  createEffectStage,
  processScheduledClipBuffer,
} from './dspAndEnvelopes'

interface ActiveOutputNode {
  source: AudioBufferSourceNode
  gain: GainNode
  balanceNodes: AudioNode[]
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
