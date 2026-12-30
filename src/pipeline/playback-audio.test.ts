import { CURRENT_TIMELINE_SCHEMA_VERSION } from '../domain/projectFile'
/**
 * pipeline/playback-audio.test.ts — bounded live timeline-audio scheduling.
 *
 * Media decoding, Web Audio, and timers stay behind structural fakes. These
 * tests pin the shared clock anchor, bounded lookahead, failure isolation,
 * and exact cleanup behavior without requiring browser media globals.
 */

import { describe, expect, test, vi } from 'vitest'
import type {
  Clip,
  FrameRate,
  MediaSourceBounds,
  TimelineDoc,
  Track,
  Transition,
} from '../domain/schema'
import {
  createAudioEffectChain,
  createLimiterEffect,
} from '../domain/audioEffectStack'
import { clipAudioGainsAtLocalFrame } from '../domain/audioMixPlan'
import {
  PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES,
  processAudioBufferWithChain,
} from '../domain/audioDsp'
import { clipLocalFrameAtSeconds } from '../domain/time'
import { foldDecodedFrameToStereo } from '../domain/audioChannelMix'
import type { SourceBoundsCatalog } from '../domain/crossfadePlan'
import { MediaAssetRuntimeError } from '../domain/mediaCompatibility'
import {
  audioPlaybackAssetIds,
  audioPlaybackPlanKey,
  createMediabunnyPlaybackAudioSource,
  createEqualPowerPlaybackCurve,
  createWebAudioPlaybackOutput,
  PLAYBACK_EQUAL_POWER_CURVE_POINTS,
  projectRatePlaybackCursor,
  startTimelineAudioPlayback,
  type PlaybackAssetResolver,
  type PlaybackAudioBuffer,
  type PlaybackAudioClipRequest,
  type PlaybackAudioCursor,
  type PlaybackAudioDeps,
  type PlaybackAudioMediaSource,
  type PlaybackAudioOutput,
  type ScheduledPlaybackAudio,
} from './playback-audio'

const F10: FrameRate = { num: 10, den: 1 }

function makeClip(
  id: string,
  timelineStart: number,
  duration: number,
  options: {
    assetId?: string
    sourceStart?: number
    volume?: number
    linkGroupId?: string
    audio?: Clip['audio']
  } = {},
): Clip {
  return {
    id,
    assetId: options.assetId ?? `asset-${id}`,
    name: id,
    sourceMode: 'timed',
    sourceRange: {
      startFrame: options.sourceStart ?? 0,
      durationFrames: duration,
    },
    timelineRange: { startFrame: timelineStart, durationFrames: duration },
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      anchorX: 0.5,
      anchorY: 0.5,
    },
    opacity: 1,
    volume: options.volume ?? 1,
    effects: [],
    ...(options.audio ? { audio: options.audio } : {}),
    ...(options.linkGroupId ? { linkGroupId: options.linkGroupId } : {}),
  }
}

function makeRampedClip(): Clip {
  const clip = makeClip('ramped-retime', 0, 10)
  clip.sourceRange = { startFrame: 0, durationFrames: 11 }
  clip.sourceTimeMap = {
    sourceStartTicks: 0,
    sourceDurationTicks: 11_000_000,
    rate: { numerator: 1, denominator: 1 },
    speedCurve: {
      originFrame: 0,
      points: [
        { frame: 0, rate: { numerator: 1, denominator: 2 }, easing: 'linear' },
        { frame: 4, rate: { numerator: 2, denominator: 1 }, easing: 'hold' },
        { frame: 6, rate: { numerator: 0, denominator: 1 }, easing: 'hold' },
        { frame: 8, rate: { numerator: 1, denominator: 1 }, easing: 'hold' },
      ],
    },
  }
  return clip
}

function makeTrack(
  id: string,
  kind: Track['kind'],
  clips: Clip[],
  flags: Partial<Pick<Track, 'muted' | 'solo'>> = {},
): Track {
  return {
    id,
    kind,
    name: id,
    clips,
    transitions: [],
    hidden: false,
    muted: flags.muted ?? false,
    solo: flags.solo ?? false,
    locked: false,
  }
}

function makeDoc(
  audioTracks: Track[],
  durationFrames = 30,
  frameRate: FrameRate = F10,
): TimelineDoc {
  return {
    schemaVersion: CURRENT_TIMELINE_SCHEMA_VERSION,
    id: 'doc',
    name: 'Playback audio test',
    frameRate,
    width: 64,
    height: 48,
    audioSampleRate: 48_000,
    tracks: [
      makeTrack(
        'V1',
        'video',
        [makeClip('video-runway', 0, durationFrames)],
      ),
      ...audioTracks,
    ],
  }
}

function exactBounds(): MediaSourceBounds {
  return {
    video: {
      status: 'exact',
      firstTimestampUs: 0,
      endTimestampUs: 10_000_000,
    },
    audio: {
      status: 'exact',
      firstTimestampUs: 0,
      endTimestampUs: 10_000_000,
    },
  }
}

function crossfadePlaybackFixture(
  curve: Transition['audio']['curve'] = 'linear',
): { doc: TimelineDoc; catalog: SourceBoundsCatalog } {
  const videoFrom = makeClip('video-from', 0, 10, {
    assetId: 'video-from-asset',
    sourceStart: 10,
    linkGroupId: 'from-link',
  })
  const videoTo = makeClip('video-to', 10, 10, {
    assetId: 'video-to-asset',
    sourceStart: 30,
    linkGroupId: 'to-link',
  })
  const audioFrom = makeClip('audio-from', 0, 10, {
    assetId: 'audio-from-asset',
    sourceStart: 10,
    linkGroupId: 'from-link',
    volume: 0.25,
  })
  const audioTo = makeClip('audio-to', 10, 10, {
    assetId: 'audio-to-asset',
    sourceStart: 30,
    linkGroupId: 'to-link',
    volume: 0.75,
  })
  const transition: Transition = {
    id: 'crossfade',
    type: 'crossfade',
    fromClipId: videoFrom.id,
    toClipId: videoTo.id,
    durationFrames: 4,
    audio: { enabled: true, curve },
  }
  const videoTrack = makeTrack('V1', 'video', [videoFrom, videoTo])
  videoTrack.transitions = [transition]
  return {
    doc: {
      schemaVersion: CURRENT_TIMELINE_SCHEMA_VERSION,
      id: 'crossfade-playback',
      name: 'Crossfade playback',
      frameRate: F10,
      width: 64,
      height: 48,
      audioSampleRate: 48_000,
      tracks: [
        videoTrack,
        makeTrack('A-from', 'audio', [audioFrom]),
        makeTrack('A-to', 'audio', [audioTo]),
      ],
    },
    catalog: new Map([
      ['video-from-asset', exactBounds()],
      ['video-to-asset', exactBounds()],
      ['audio-from-asset', exactBounds()],
      ['audio-to-asset', exactBounds()],
    ]),
  }
}

function decodedBuffer(
  label: string,
  timestamp: number,
  duration: number,
  bufferDuration = duration,
): PlaybackAudioBuffer {
  const buffer = { duration: bufferDuration, label } as unknown as AudioBuffer
  return { buffer, timestamp, duration }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

type CursorStep =
  | PlaybackAudioBuffer
  | Error
  | Promise<IteratorResult<PlaybackAudioBuffer, void>>

interface CursorHarness {
  cursor: PlaybackAudioCursor
}

function makeCursor(initialSteps: CursorStep[]): CursorHarness {
  const steps = [...initialSteps]
  let closed = false
  const next = vi.fn(
    async (): Promise<IteratorResult<PlaybackAudioBuffer, void>> => {
      if (closed) return { done: true, value: undefined }
      const step = steps.shift()
      if (step === undefined) return { done: true, value: undefined }
      if (step instanceof Error) throw step
      if (step instanceof Promise) return step
      return { done: false, value: step }
    },
  )
  const close = vi.fn(async () => {
    closed = true
  })
  return { cursor: { next, close } }
}

interface MediaHarness {
  source: PlaybackAudioMediaSource
  requests: PlaybackAudioClipRequest[]
  enqueue(assetId: string, response: PlaybackAudioCursor | Error): void
}

function makeMediaHarness(): MediaHarness {
  const requests: PlaybackAudioClipRequest[] = []
  const responses = new Map<string, Array<PlaybackAudioCursor | Error>>()
  const enqueue = (
    assetId: string,
    response: PlaybackAudioCursor | Error,
  ): void => {
    const queue = responses.get(assetId) ?? []
    queue.push(response)
    responses.set(assetId, queue)
  }
  const openClip = vi.fn(async (request: PlaybackAudioClipRequest) => {
    requests.push({ ...request })
    const response = responses.get(request.assetId)?.shift()
    if (!response) {
      throw new Error(`No fake audio cursor for ${request.assetId}`)
    }
    if (response instanceof Error) throw response
    return response
  })
  const close = vi.fn(async () => undefined)
  return { source: { openClip, close }, requests, enqueue }
}

interface OutputHarness {
  output: PlaybackAudioOutput
  scheduled: ScheduledPlaybackAudio[]
  setTime(value: number): void
  queueTimes(...values: number[]): void
}

function makeOutputHarness(initialTime: number): OutputHarness {
  let now = initialTime
  const queuedTimes: number[] = []
  const scheduled: ScheduledPlaybackAudio[] = []
  const currentTime = vi.fn(() => {
    const queued = queuedTimes.shift()
    if (queued !== undefined) now = queued
    return now
  })
  const schedule = vi.fn((request: ScheduledPlaybackAudio) => {
    scheduled.push(request)
  })
  const stop = vi.fn()
  const output: PlaybackAudioOutput = {
    currentTime,
    schedule,
    stop,
    diagnostics: () => ({
      contextTime: now,
      activeNodeCount: scheduled.length,
      rms: 0,
      peakLeft: 0,
      peakRight: 0,
      peakMaster: 0,
      meterSampleSize: 256,
    }),
  }
  return {
    output,
    scheduled,
    setTime: (value) => {
      now = value
    },
    queueTimes: (...values) => {
      queuedTimes.push(...values)
    },
  }
}

interface PumpEntry {
  callback: () => void
  delayMs: number
}

interface TimerHarness {
  schedulePump: PlaybackAudioDeps['schedulePump']
  cancelPump: PlaybackAudioDeps['cancelPump']
  pendingCount(): number
  runNext(): PumpEntry
}

function makeTimerHarness(): TimerHarness {
  let nextId = 1
  const pending = new Map<number, PumpEntry>()
  const schedulePump = vi.fn((callback: () => void, delayMs: number) => {
    const id = nextId++
    pending.set(id, { callback, delayMs })
    return id
  })
  const cancelPump = vi.fn((id: number) => {
    pending.delete(id)
  })
  return {
    schedulePump,
    cancelPump,
    pendingCount: () => pending.size,
    runNext: () => {
      const entry = [...pending.entries()][0]
      if (!entry) throw new Error('No fake audio pump is queued')
      pending.delete(entry[0])
      entry[1].callback()
      return entry[1]
    },
  }
}

interface PlaybackHarnessOptions {
  currentTime?: number
  lookaheadSeconds?: number
  startLeadSeconds?: number
  pumpIntervalMs?: number
}

function makePlaybackHarness(options: PlaybackHarnessOptions = {}): {
  context: AudioContext
  resolveAsset: PlaybackAssetResolver
  media: MediaHarness
  output: OutputHarness
  timers: TimerHarness
  deps: PlaybackAudioDeps
} {
  const context = {
    sampleRate: 48_000,
    createBuffer: (
      numberOfChannels: number,
      length: number,
      sampleRate: number,
    ) => makePlanarAudioBuffer(
      Array.from({ length: numberOfChannels }, () => new Float32Array(length)),
      sampleRate,
    ),
  } as AudioContext
  const resolveAsset: PlaybackAssetResolver = async () => ({
    blob: new Blob(),
    budget: {
      fileBytes: 0,
      durationMicroseconds: 1_000_000,
      sampleRate: 48_000,
      channels: 2,
    },
  })
  const media = makeMediaHarness()
  const output = makeOutputHarness(options.currentTime ?? 5)
  const timers = makeTimerHarness()
  const deps: PlaybackAudioDeps = {
    createMediaSource: vi.fn(() => media.source),
    createOutput: vi.fn(() => output.output),
    schedulePump: timers.schedulePump,
    cancelPump: timers.cancelPump,
    lookaheadSeconds: options.lookaheadSeconds ?? 0.5,
    startLeadSeconds: options.startLeadSeconds ?? 0.05,
    pumpIntervalMs: options.pumpIntervalMs ?? 25,
  }
  return { context, resolveAsset, media, output, timers, deps }
}

interface FakeAudioParam {
  value: number
  cancelScheduledValues: ReturnType<typeof vi.fn>
  setValueAtTime: ReturnType<typeof vi.fn>
  linearRampToValueAtTime: ReturnType<typeof vi.fn>
  setValueCurveAtTime: ReturnType<typeof vi.fn>
}

interface FakeGainNode {
  gain: FakeAudioParam
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

interface FakeSourceNode {
  buffer: AudioBuffer | null
  onended: (() => void) | null
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
}

interface FakeChannelNode {
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}

interface FakeAnalyserNode extends FakeChannelNode {
  fftSize: number
  smoothingTimeConstant: number
  samples: readonly number[]
  getFloatTimeDomainData: ReturnType<typeof vi.fn>
}

function makePlanarAudioBuffer(
  channels: readonly Float32Array[],
  sampleRate: number,
): AudioBuffer {
  const length = channels[0]?.length ?? 0
  return {
    numberOfChannels: channels.length,
    length,
    sampleRate,
    duration: sampleRate > 0 ? length / sampleRate : 0,
    getChannelData: (index: number) => {
      const plane = channels[index]
      if (!plane) throw new Error(`Missing audio channel ${index}`)
      return plane
    },
  } as AudioBuffer
}

function makeWebAudioHarness(state: AudioContextState): {
  context: AudioContext
  gains: FakeGainNode[]
  sources: FakeSourceNode[]
  splitters: FakeChannelNode[]
  mergers: FakeChannelNode[]
  analysers: FakeAnalyserNode[]
  processors: FakeChannelNode[]
} {
  const gains: FakeGainNode[] = []
  const sources: FakeSourceNode[] = []
  const splitters: FakeChannelNode[] = []
  const mergers: FakeChannelNode[] = []
  const analysers: FakeAnalyserNode[] = []
  const processors: FakeChannelNode[] = []
  const makeGain = (): FakeGainNode => ({
    gain: {
      value: 1,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
      setValueCurveAtTime: vi.fn(),
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
  })
  const context = {
    currentTime: 5,
    state,
    destination: {},
    createGain: vi.fn(() => {
      const gain = makeGain()
      gains.push(gain)
      return gain
    }),
    createAnalyser: vi.fn(() => {
      const analyser: FakeAnalyserNode = {
        fftSize: 0,
        smoothingTimeConstant: 1,
        samples: [],
        connect: vi.fn(),
        disconnect: vi.fn(),
        getFloatTimeDomainData: vi.fn((samples: Float32Array) => {
          samples.forEach((_, index) => {
            samples[index] = analyser.samples[index] ?? 0
          })
        }),
      }
      analysers.push(analyser)
      return analyser
    }),
    createChannelSplitter: vi.fn(() => {
      const splitter = { connect: vi.fn(), disconnect: vi.fn() }
      splitters.push(splitter)
      return splitter
    }),
    createChannelMerger: vi.fn(() => {
      const merger = { connect: vi.fn(), disconnect: vi.fn() }
      mergers.push(merger)
      return merger
    }),
    createBufferSource: vi.fn(() => {
      const source: FakeSourceNode = {
        buffer: null,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      }
      sources.push(source)
      return source
    }),
    createBuffer: vi.fn((
      numberOfChannels: number,
      length: number,
      sampleRate: number,
    ) => makePlanarAudioBuffer(
      Array.from({ length: numberOfChannels }, () => new Float32Array(length)),
      sampleRate,
    )),
    createScriptProcessor: vi.fn(() => {
      const node = {
        onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
      processors.push(node)
      return node
    }),
    sampleRate: 48_000,
  } as unknown as AudioContext
  return { context, gains, sources, splitters, mergers, analysers, processors }
}

describe('startTimelineAudioPlayback scheduling', () => {
  test('resolves and schedules a constant-rate retimed audio source', async () => {
    const clip = makeClip('retimed', 0, 10)
    clip.sourceRange = { startFrame: 0, durationFrames: 20 }
    clip.sourceTimeMap = {
      sourceStartTicks: 0,
      sourceDurationTicks: 20_000_000,
      rate: { numerator: 2, denominator: 1 },
    }
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 10)
    const h = makePlaybackHarness()
    const source = new Float32Array(96_000).fill(1)
    h.media.enqueue(
      'asset-retimed',
      makeCursor([{
        buffer: makePlanarAudioBuffer([source, source.slice()], 48_000),
        timestamp: 0,
        duration: 2,
      }]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(audioPlaybackAssetIds(doc, 0)).toEqual(['asset-retimed'])
    expect(h.media.requests).toEqual([{
      assetId: 'asset-retimed',
      startTime: 0,
      endTime: 2,
      stretchLead: true,
      stretchSampleRate: 48_000,
    }])
    expect(h.output.scheduled).toHaveLength(1)
    expect(h.output.scheduled[0]).toMatchObject({
      clipId: 'retimed',
      timelineStartTime: 0,
      offset: 0,
      duration: 0.5,
    })
    expect(h.output.scheduled[0].buffer.duration).toBe(0.5)
    await session.stop()
  })

  test('stretched playback preserves leading and interior packet gaps spanning several source blocks', async () => {
    const clip = makeClip('gap', 0, 10)
    clip.sourceRange = { startFrame: 0, durationFrames: 20 }
    clip.sourceTimeMap = {
      sourceStartTicks: 0, sourceDurationTicks: 20_000_000, rate: { numerator: 2, denominator: 1 },
    }
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 10)
    const source = new Float32Array(96_000)
    source.fill(0.25, 9_600, 19_200)
    source.fill(-0.5, 33_600)
    const play = async (intervals: number[][]) => {
      const h = makePlaybackHarness()
      h.media.enqueue(clip.assetId, makeCursor(intervals.map(([start, end]) => ({
        buffer: makePlanarAudioBuffer([source.slice(start, end)], 48_000),
        timestamp: start / 48_000, duration: (end - start) / 48_000,
      }))).cursor)
      const session = await startTimelineAudioPlayback(h.context, doc, 0, h.resolveAsset, {}, h.deps)
      try {
        expect(h.output.scheduled).toHaveLength(1)
        return h.output.scheduled[0].buffer.getChannelData(0)
      } finally { await session.stop() }
    }
    const continuous = await play([[0, 96_000]])
    const gapped = await play([[9_600, 19_200], [33_600, 96_000]])
    expect(gapped.some((sample) => sample > 0)).toBe(true)
    expect(gapped.some((sample) => sample < 0)).toBe(true)
    expect(gapped.every((sample, i) => sample === continuous[i])).toBe(true)
  })

  test('schedules one exact ramp buffer and silences only the held freeze span', async () => {
    const clip = makeRampedClip()
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 10)
    const h = makePlaybackHarness({ lookaheadSeconds: 1 })
    const source = new Float32Array(96_000).fill(1)
    const cursor = makeCursor([{
      buffer: makePlanarAudioBuffer([source, source.slice()], 48_000),
      timestamp: 0,
      duration: 2,
    }])
    h.media.enqueue(clip.assetId, cursor.cursor)

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(audioPlaybackAssetIds(doc, 0)).toEqual([clip.assetId])
    expect(h.media.requests).toEqual([{
      assetId: clip.assetId,
      startTime: 0,
      endTime: 1.1,
      stretchLead: true,
      stretchSampleRate: 48_000,
    }])
    expect(h.output.scheduled).toHaveLength(1)
    const scheduled = h.output.scheduled[0]!
    expect(scheduled.buffer.length).toBe(48_000)
    expect(scheduled.duration).toBe(1)
    const samples = scheduled.buffer.getChannelData(0)
    expect(samples.subarray(28_800, 38_400).every((sample) => sample === 0)).toBe(true)
    expect(samples.subarray(0, 28_600).some((sample) => sample !== 0)).toBe(true)
    expect(samples.subarray(38_600).some((sample) => sample !== 0)).toBe(true)
    await session.stop()
    expect(cursor.cursor.close).toHaveBeenCalledOnce()
  })

  test('starts a ramp seek on the canonical mid-curve source sample', async () => {
    const clip = makeRampedClip()
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 10)
    const h = makePlaybackHarness({ lookaheadSeconds: 1 })
    const source = new Float32Array(96_000).fill(1)
    h.media.enqueue(clip.assetId, makeCursor([{
      buffer: makePlanarAudioBuffer([source, source.slice()], 48_000),
      timestamp: 0,
      duration: 2,
    }]).cursor)

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      5,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.media.requests[0]).toMatchObject({
      assetId: clip.assetId,
      startTime: 0.7,
      endTime: 1.1,
    })
    const scheduled = h.output.scheduled[0]!
    expect(scheduled.buffer.length).toBe(24_000)
    expect(scheduled.buffer.getChannelData(0)
      .subarray(4_800, 14_400)
      .every((sample) => sample === 0)).toBe(true)
    await session.stop()
  })

  test('uses absolute NTSC sample boundaries for a nonzero-start ramp', async () => {
    const clip = makeClip('ntsc-ramp', 1, 1)
    clip.sourceRange = { startFrame: 0, durationFrames: 2 }
    clip.sourceTimeMap = {
      sourceStartTicks: 0,
      sourceDurationTicks: 2_000_000,
      rate: { numerator: 1, denominator: 1 },
      speedCurve: {
        originFrame: 0,
        points: [
          { frame: 0, rate: { numerator: 1, denominator: 2 }, easing: 'linear' },
          { frame: 1, rate: { numerator: 3, denominator: 2 }, easing: 'hold' },
        ],
      },
    }
    const frameRate = { num: 30_000, den: 1_001 }
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 2, frameRate)
    const h = makePlaybackHarness({ lookaheadSeconds: 1 })
    const source = new Float32Array(9_600).fill(1)
    h.media.enqueue(clip.assetId, makeCursor([{
      buffer: makePlanarAudioBuffer([source, source.slice()], 48_000),
      timestamp: 0,
      duration: source.length / 48_000,
    }]).cursor)

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      1,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.output.scheduled).toHaveLength(1)
    expect(h.output.scheduled[0]?.buffer.length).toBe(1_601)
    expect(h.output.scheduled[0]?.duration).toBe(1_601 / 48_000)
    await session.stop()
  })

  test('keeps an entirely frozen ramp decoder-free', async () => {
    const clip = makeClip('fully-frozen', 0, 10)
    clip.sourceTimeMap = {
      sourceStartTicks: 0,
      sourceDurationTicks: 10_000_000,
      rate: { numerator: 1, denominator: 1 },
      speedCurve: {
        originFrame: 0,
        points: [
          { frame: 0, rate: { numerator: 0, denominator: 1 }, easing: 'hold' },
          { frame: 10, rate: { numerator: 1, denominator: 1 }, easing: 'hold' },
        ],
      },
    }
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 10)
    const h = makePlaybackHarness({ lookaheadSeconds: 1 })

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(audioPlaybackAssetIds(doc, 0)).toEqual([])
    expect(h.media.requests).toEqual([])
    expect(h.output.scheduled).toEqual([])
    expect(session.diagnostics().activeDecoderCount).toBe(0)
    await session.stop()
  })

  test('resamples decoded media onto the project grid before scheduling clip DSP', async () => {
    const clip = makeClip('project-rate', 0, 1)
    clip.audioEffects = [createLimiterEffect('clip-limiter')]
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 1)
    const h = makePlaybackHarness({ lookaheadSeconds: 0.2 })
    const native = Float32Array.from(
      { length: 4_410 },
      (_value, index) => index / 4_409,
    )
    h.media.enqueue(
      clip.assetId,
      makeCursor([
        {
          buffer: makePlanarAudioBuffer([
            native.slice(0, 2_205),
            native.slice(0, 2_205),
          ], 44_100),
          timestamp: 0,
          duration: 0.05,
        },
        {
          buffer: makePlanarAudioBuffer([
            native.slice(2_205),
            native.slice(2_205),
          ], 44_100),
          timestamp: 0.05,
          duration: 0.05,
        },
      ]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.output.scheduled).toHaveLength(2)
    expect(h.output.scheduled[0]?.buffer.sampleRate).toBe(48_000)
    expect(h.output.scheduled.map((event) => event.buffer.length)).toEqual([2_400, 2_400])
    expect(h.output.scheduled[0]?.audioEffects).toEqual(clip.audioEffects)
    expect(h.output.scheduled[0]?.buffer.getChannelData(0)[2_399]).toBeCloseTo(
      2_204.08125 / 4_409,
      6,
    )
    expect(h.output.scheduled[1]?.buffer.getChannelData(0)[0]).toBeCloseTo(
      2_205 / 4_409,
      6,
    )
    await session.stop()
  })

  test('folds multichannel media onto the project grid exactly like the per-sample fold', async () => {
    const clip = makeClip('project-rate-surround', 0, 1)
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 1)
    const h = makePlaybackHarness({ lookaheadSeconds: 0.2 })
    let seed = 29
    const random = (): number => {
      seed = (seed * 16_807) % 2_147_483_647
      return seed / 1_073_741_823.5 - 1
    }
    const planes = [0, 1].map(() => Array.from({ length: 6 }, () =>
      Float32Array.from({ length: 2_205 }, () => random()),
    ))
    h.media.enqueue(
      clip.assetId,
      makeCursor(planes.map((buffer, index) => ({
        buffer: makePlanarAudioBuffer(buffer, 44_100),
        timestamp: index * 0.05,
        duration: 0.05,
      }))).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.output.scheduled).toHaveLength(2)
    for (const [index, event] of h.output.scheduled.entries()) {
      // Fold the two neighbours before interpolating, including the seam.
      const expectedLeft = new Float32Array(2_400)
      const expectedRight = new Float32Array(2_400)
      for (let sample = 0; sample < 2_400; sample++) {
        const position = Math.max(
          0,
          ((index * 2_400 + sample) / 48_000 - index * 0.05) * 44_100,
        )
        const lower = Math.min(2_204, Math.floor(position))
        const fraction = Math.max(0, Math.min(1, position - lower))
        const first = foldDecodedFrameToStereo(planes[index]!, lower)
        const second = lower < 2_204
          ? foldDecodedFrameToStereo(planes[index]!, lower + 1)
          : index === 0 && fraction > 1e-10
            ? foldDecodedFrameToStereo(planes[1]!, 0)
            : first
        expectedLeft[sample] = first[0] + (second[0] - first[0]) * fraction
        expectedRight[sample] = first[1] + (second[1] - first[1]) * fraction
      }
      expect(Array.from(event.buffer.getChannelData(0)))
        .toEqual(Array.from(expectedLeft))
      expect(Array.from(event.buffer.getChannelData(1)))
        .toEqual(Array.from(expectedRight))
    }
    await session.stop()
  })

  test('same-rate PCM passes through by identity, and gaps interpolate toward silence only', async () => {
    const { context } = makePlaybackHarness()
    const first = makePlanarAudioBuffer([Float32Array.of(1, 1)], 24_000)
    const second = makePlanarAudioBuffer([Float32Array.of(-1, -1)], 48_000)
    const cursor = projectRatePlaybackCursor(context, makeCursor([
      { buffer: first, timestamp: 0, duration: first.duration },
      { buffer: second, timestamp: 1, duration: second.duration },
    ]).cursor, 48_000)
    expect((await cursor.next()).value?.buffer.getChannelData(0)).toEqual(Float32Array.of(1, 1, 1, 0.5))
    expect((await cursor.next()).value?.buffer).toBe(second)
    await cursor.close()
  })

  test('keeps the output watermark through 32 to 48 kHz changes and trims overlapping native-rate packets', async () => {
    const { context } = makePlaybackHarness()
    const packet = (rate: number, start: number, data: number[]) => ({
      buffer: makePlanarAudioBuffer([Float32Array.from(data)], rate), timestamp: start / 48_000, duration: data.length / rate,
    })
    const cursor = projectRatePlaybackCursor(context, makeCursor([
      packet(32_000, 0, [1, 1, 1, 1]),
      packet(48_000, 2, [-1, -1]),
      packet(48_000, 4, [-1, -1, 2, 3]),
      packet(32_000, 5, [-1, -1, 4, 5]),
    ]).cursor, 48_000)
    try {
      const result = []
      for (let step = await cursor.next(); !step.done; step = await cursor.next()) {
        result.push([Math.round(step.value.timestamp * 48_000), step.value.buffer.length, step.value.buffer.getChannelData(0)[0]])
      }
      expect(result).toEqual([[0, 6, 1], [6, 2, 2], [8, 3, 4]])
    } finally { await cursor.close() }
  })

  test('interpolates a fractional same-rate timestamp onto the project grid', async () => {
    const { context } = makePlaybackHarness()
    const buffer = makePlanarAudioBuffer([Float32Array.of(0, 1, 0)], 48_000)
    const cursor = projectRatePlaybackCursor(context, makeCursor([
      { buffer, timestamp: 0.5 / 48_000, duration: buffer.duration },
    ]).cursor, 48_000)
    try {
      const step = await cursor.next()
      expect(step.value?.timestamp).toBe(1 / 48_000)
      expect(step.value?.buffer.getChannelData(0)).toEqual(Float32Array.of(0.5, 0.5, 0))
    } finally { await cursor.close() }
  })

  test('keeps the project-rate resample cursor from walking backward', async () => {
    const clip = makeClip('project-rate-rewind', 0, 1)
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 1)
    const h = makePlaybackHarness({ lookaheadSeconds: 0.2 })
    const first = new Float32Array(2_205).map((_value, index) => index)
    const behind = new Float32Array(882).fill(-1)
    const later = new Float32Array(2_646).map((_value, index) => 10_000 + index)
    h.media.enqueue(
      clip.assetId,
      makeCursor([
        {
          buffer: makePlanarAudioBuffer([first, first.slice()], 44_100),
          timestamp: 0,
          duration: 0.05,
        },
        {
          buffer: makePlanarAudioBuffer([behind, behind.slice()], 44_100),
          timestamp: 0.02,
          duration: 0.02,
        },
        {
          buffer: makePlanarAudioBuffer([later, later.slice()], 44_100),
          timestamp: 0.04,
          duration: 0.06,
        },
      ]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.output.scheduled.map((event) => event.buffer.length)).toEqual([
      2_400,
      2_400,
    ])
    expect(h.output.scheduled.map((event) => event.duration)).toEqual([0.05, 0.05])
    expect(h.output.scheduled[1]?.offset).toBe(0)
    expect(h.output.scheduled[1]?.buffer.getChannelData(0)[0]).toBeCloseTo(
      10_441,
      6,
    )
    await session.stop()
  })

  test('marks a ninth overlapping live stretch session unavailable', async () => {
    const clips = Array.from({ length: 9 }, (_value, index) => {
      const clip = makeClip(`retimed-${index}`, 0, 10)
      clip.sourceRange = { startFrame: 0, durationFrames: 20 }
      clip.sourceTimeMap = {
        sourceStartTicks: 0,
        sourceDurationTicks: 20_000_000,
        rate: { numerator: 2, denominator: 1 },
      }
      return clip
    })
    const doc = makeDoc(
      clips.map((clip, index) => makeTrack(`A${index + 1}`, 'audio', [clip])),
      10,
    )
    const h = makePlaybackHarness({ lookaheadSeconds: 0.05 })
    for (const clip of clips) {
      const source = new Float32Array(16_384).fill(1)
      h.media.enqueue(
        clip.assetId,
        makeCursor([{
          buffer: makePlanarAudioBuffer([source, source.slice()], 48_000),
          timestamp: 0,
          duration: source.length / 48_000,
        }]).cursor,
      )
    }

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.media.requests).toHaveLength(8)
    expect(h.output.scheduled).toHaveLength(8)
    expect(h.output.scheduled.map((event) => event.clipId))
      .not.toContain('retimed-8')
    await session.stop()
  })

  test('admits a denied stretch clip after an earlier session slot frees', async () => {
    const shortClips = Array.from({ length: 8 }, (_value, index) => {
      const clip = makeClip(`retimed-${index}`, 0, 2)
      clip.sourceRange = { startFrame: 0, durationFrames: 4 }
      clip.sourceTimeMap = {
        sourceStartTicks: 0,
        sourceDurationTicks: 4_000_000,
        rate: { numerator: 2, denominator: 1 },
      }
      return clip
    })
    const lateClip = makeClip('retimed-8', 0, 20)
    lateClip.sourceRange = { startFrame: 0, durationFrames: 40 }
    lateClip.sourceTimeMap = {
      sourceStartTicks: 0,
      sourceDurationTicks: 40_000_000,
      rate: { numerator: 2, denominator: 1 },
    }
    const clips = [...shortClips, lateClip]
    const doc = makeDoc(
      clips.map((clip, index) => makeTrack(`A${index + 1}`, 'audio', [clip])),
      20,
    )
    const h = makePlaybackHarness({ lookaheadSeconds: 0.05 })
    for (const clip of clips) {
      const source = new Float32Array(96_000).fill(1)
      h.media.enqueue(
        clip.assetId,
        makeCursor([{
          buffer: makePlanarAudioBuffer([source, source.slice()], 48_000),
          timestamp: 0,
          duration: source.length / 48_000,
        }]).cursor,
      )
    }

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.media.requests.map((request) => request.assetId))
      .not.toContain('asset-retimed-8')
    expect(h.output.scheduled.map((event) => event.clipId))
      .not.toContain('retimed-8')

    h.output.setTime(session.anchorTime + 0.2)
    h.timers.runNext()
    await vi.waitFor(() =>
      expect(session.diagnostics().scheduledThroughTimelineTime)
        .toBeCloseTo(0.25),
    )

    h.output.setTime(session.anchorTime + 0.25)
    h.timers.runNext()
    await vi.waitFor(() =>
      expect(h.output.scheduled.map((event) => event.clipId))
        .toContain('retimed-8'),
    )
    expect(h.media.requests.map((request) => request.assetId))
      .toContain('asset-retimed-8')
    await session.stop()
  })

  test('normalizes an unsupported native stretch rate onto the supported project rate', async () => {
    const clip = makeClip('unsupported-rate', 0, 10)
    clip.sourceRange = { startFrame: 0, durationFrames: 20 }
    clip.sourceTimeMap = {
      sourceStartTicks: 0,
      sourceDurationTicks: 20_000_000,
      rate: { numerator: 2, denominator: 1 },
    }
    const doc = makeDoc([makeTrack('A1', 'audio', [clip])], 10)
    const h = makePlaybackHarness()
    const source = new Float32Array(64_000).fill(1)
    h.media.enqueue(
      clip.assetId,
      makeCursor([{
        buffer: makePlanarAudioBuffer([source, source.slice()], 32_000),
        timestamp: 0,
        duration: 2,
      }]).cursor,
    )
    const onWarning = vi.fn()

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      { onWarning },
      h.deps,
    )

    expect(h.output.scheduled).toHaveLength(1)
    expect(h.output.scheduled[0]?.buffer.sampleRate).toBe(48_000)
    expect(onWarning).not.toHaveBeenCalled()
    await session.stop()
  })

  test('shares one future anchor and maps a mid-buffer seek exactly', async () => {
    const doc = makeDoc([
      makeTrack('A-mid', 'audio', [
        makeClip('mid', 0, 20, {
          assetId: 'asset-mid',
          sourceStart: 10,
          volume: 0.25,
        }),
      ]),
      makeTrack('A-peer', 'audio', [
        makeClip('peer', 0, 20, { assetId: 'asset-peer' }),
      ]),
    ])
    const h = makePlaybackHarness({ currentTime: 5 })
    const mid = decodedBuffer('mid-buffer', 1, 1)
    const peer = decodedBuffer('peer-buffer', 0.5, 0.5)
    h.media.enqueue('asset-mid', makeCursor([mid]).cursor)
    h.media.enqueue('asset-peer', makeCursor([peer]).cursor)

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      5,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.media.requests).toEqual([
      { assetId: 'asset-mid', startTime: 1.5, endTime: 3 },
      { assetId: 'asset-peer', startTime: 0.5, endTime: 2 },
    ])
    expect(session.anchorTime).toBeCloseTo(5.05)
    expect(session.anchorTime).toBeGreaterThan(5)
    expect(h.output.scheduled).toHaveLength(2)
    expect(h.output.scheduled.map(({ when }) => when)).toEqual([
      session.anchorTime,
      session.anchorTime,
    ])

    const scheduledMid = h.output.scheduled.find(
      ({ clipId }) => clipId === 'mid',
    )
    if (!scheduledMid) throw new Error('Expected the mid-buffer event')
    expect(scheduledMid.buffer).toBe(mid.buffer)
    expect(scheduledMid.when).toBeCloseTo(session.anchorTime)
    expect(scheduledMid.offset).toBeCloseTo(0.5)
    expect(scheduledMid.duration).toBeCloseTo(0.5)
    expect(scheduledMid.volume).toBe(0.25)

    await session.stop()
  })

  test('reserves a sample-aligned future anchor for a voiceover count-in', async () => {
    const doc = makeDoc([makeTrack('A1', 'audio', [
      makeClip('voiceover-bed', 0, 20, { assetId: 'bed' }),
    ])])
    const h = makePlaybackHarness({ currentTime: 5.000001 })
    h.media.enqueue('bed', makeCursor([decodedBuffer('bed-buffer', 0, 1)]).cursor)

    const session = await startTimelineAudioPlayback(
      h.context, doc, 0, h.resolveAsset, { minimumStartLeadSeconds: 0.75 }, h.deps,
    )

    expect(session.anchorTime).toBe(Math.ceil(5.750001 * 48_000) / 48_000)
    expect(h.output.scheduled[0]?.when).toBe(session.anchorTime)
    await session.stop()
  })

  test('splits authored fade boundaries and carries balance to the output', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [
        makeClip('shaped', 0, 10, {
          audio: {
            enabled: true,
            balance: -0.25,
            fadeInFrames: 2,
            fadeOutFrames: 2,
          },
        }),
      ]),
    ], 10)
    const h = makePlaybackHarness({ lookaheadSeconds: 0.5 })
    h.media.enqueue(
      'asset-shaped',
      makeCursor([decodedBuffer('shaped', 0, 1)]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.output.scheduled).toHaveLength(2)
    expect(h.output.scheduled.map((event) => ({
      start: event.timelineStartTime,
      duration: event.duration,
      clipStart: event.clipTimelineStartTime,
      clipEnd: event.clipTimelineEndTime,
      fadeInEnd: event.fadeInEndTime,
      fadeOutStart: event.fadeOutStartTime,
      balance: event.balance,
      leftGain: event.leftGain,
      rightGain: event.rightGain,
    }))).toEqual([
      {
        start: 0,
        duration: 0.2,
        clipStart: 0,
        clipEnd: 1,
        fadeInEnd: 0.2,
        fadeOutStart: 0.8,
        balance: -0.25,
        leftGain: 1,
        rightGain: 0.75,
      },
      {
        start: 0.2,
        duration: 0.3,
        clipStart: 0,
        clipEnd: 1,
        fadeInEnd: 0.2,
        fadeOutStart: 0.8,
        balance: -0.25,
        leftGain: 1,
        rightGain: 0.75,
      },
    ])

    await session.stop()
  })

  test('opens real virtual handles and carries absolute linear envelopes', async () => {
    const fixture = crossfadePlaybackFixture('linear')
    const h = makePlaybackHarness({ lookaheadSeconds: 0.4 })
    h.media.enqueue(
      'audio-from-asset',
      makeCursor([decodedBuffer('from-handle', 1.8, 0.4)]).cursor,
    )
    h.media.enqueue(
      'audio-to-asset',
      makeCursor([decodedBuffer('to-handle', 2.8, 0.4)]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      fixture.doc,
      8,
      h.resolveAsset,
      { sourceBoundsCatalog: fixture.catalog },
      h.deps,
    )

    expect(h.media.requests).toEqual([
      { assetId: 'audio-from-asset', startTime: 1.8, endTime: 2.2 },
      { assetId: 'audio-to-asset', startTime: 2.8, endTime: 4 },
    ])
    expect(h.output.scheduled).toHaveLength(2)
    expect(h.output.scheduled.map((event) => ({
      clipId: event.clipId,
      timelineStartTime: event.timelineStartTime,
      duration: event.duration,
      volume: event.volume,
      envelope: event.envelope,
    }))).toEqual([
      {
        clipId: 'audio-from',
        timelineStartTime: 0.8,
        duration: expect.closeTo(0.4, 10),
        volume: 0.25,
        envelope: {
          startTime: 0.8,
          endTime: 1.2,
          role: 'from',
          curve: 'linear',
        },
      },
      {
        clipId: 'audio-to',
        timelineStartTime: 0.8,
        duration: expect.closeTo(0.4, 10),
        volume: 0.75,
        envelope: {
          startTime: 0.8,
          endTime: 1.2,
          role: 'to',
          curve: 'linear',
        },
      },
    ])
    expect(audioPlaybackAssetIds(fixture.doc, 11, fixture.catalog)).toEqual([
      'audio-from-asset',
      'audio-to-asset',
    ])

    await session.stop()
  })

  test('keeps virtual-handle requests and envelopes on the NTSC frame clock', async () => {
    const fixture = crossfadePlaybackFixture('equal-power')
    fixture.doc.frameRate = { num: 30_000, den: 1_001 }
    const frameSeconds = 1_001 / 30_000
    const h = makePlaybackHarness({ lookaheadSeconds: 4 * frameSeconds })
    h.media.enqueue(
      'audio-from-asset',
      makeCursor([decodedBuffer(
        'ntsc-from',
        18 * frameSeconds,
        4 * frameSeconds,
      )]).cursor,
    )
    h.media.enqueue(
      'audio-to-asset',
      makeCursor([decodedBuffer(
        'ntsc-to',
        28 * frameSeconds,
        4 * frameSeconds,
      )]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      fixture.doc,
      8,
      h.resolveAsset,
      { sourceBoundsCatalog: fixture.catalog },
      h.deps,
    )

    expect(h.media.requests).toHaveLength(2)
    expect(h.media.requests[0].startTime).toBeCloseTo(18 * frameSeconds)
    expect(h.media.requests[0].endTime).toBeCloseTo(22 * frameSeconds)
    expect(h.media.requests[1].startTime).toBeCloseTo(28 * frameSeconds)
    const envelopes = h.output.scheduled.map((event) => event.envelope)
    expect(envelopes).toHaveLength(2)
    for (const envelope of envelopes) {
      expect(envelope?.startTime).toBeCloseTo(8 * frameSeconds)
      expect(envelope?.endTime).toBeCloseTo(12 * frameSeconds)
      expect(envelope?.curve).toBe('equal-power')
    }
    await session.stop()
  })

  test('advances envelope phase when a decoded handle arrives late', async () => {
    const fixture = crossfadePlaybackFixture('linear')
    const h = makePlaybackHarness({ currentTime: 10, lookaheadSeconds: 0.4 })
    // Anchor read, then one current-time read per sorted event.
    h.output.queueTimes(10, 10, 10.1, 10.1)
    h.media.enqueue(
      'audio-from-asset',
      makeCursor([decodedBuffer('late-from', 1.8, 0.4)]).cursor,
    )
    h.media.enqueue(
      'audio-to-asset',
      makeCursor([decodedBuffer('late-to', 2.8, 0.4)]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      fixture.doc,
      8,
      h.resolveAsset,
      { sourceBoundsCatalog: fixture.catalog },
      h.deps,
    )

    expect(h.output.scheduled).toHaveLength(2)
    for (const event of h.output.scheduled) {
      expect(event.timelineStartTime).toBeCloseTo(0.85)
      expect(event.offset).toBeCloseTo(0.05)
      expect(event.duration).toBeCloseTo(0.35)
    }
    await session.stop()
  })

  test('fingerprints transition, link, curve, bounds, volume, audio, mute, and solo facts', () => {
    const fixture = crossfadePlaybackFixture('linear')
    const baseline = audioPlaybackPlanKey(fixture.doc, fixture.catalog)
    const variants: TimelineDoc[] = []
    const mutate = (change: (doc: TimelineDoc) => void): void => {
      const cloned = structuredClone(fixture.doc)
      change(cloned)
      variants.push(cloned)
    }
    mutate((doc) => { doc.tracks[0].transitions[0].audio.curve = 'equal-power' })
    mutate((doc) => { delete doc.tracks[1].clips[0].linkGroupId })
    mutate((doc) => { doc.tracks[1].clips[0].volume = 0.5 })
    mutate((doc) => {
      doc.tracks[1].clips[0].animation = {
        tracks: [{
          property: 'volume',
          keyframes: [
            { frame: 0, value: 0, easing: { type: 'linear' } },
            { frame: 8, value: 1, easing: { type: 'linear' } },
          ],
        }],
        effectTracks: [],
      }
    })
    mutate((doc) => {
      doc.tracks[1].clips[0].audio = {
        enabled: true,
        balance: 0.25,
        fadeInFrames: 2,
        fadeOutFrames: 3,
      }
    })
    mutate((doc) => { doc.tracks[1].muted = true })
    mutate((doc) => { doc.tracks[1].solo = true })
    mutate((doc) => { doc.tracks[1].volume = 0.4 })
    mutate((doc) => { doc.tracks[1].balance = -0.5 })
    mutate((doc) => {
      doc.masterAudio = { volume: 0.8, balance: 0, muted: true }
    })
    mutate((doc) => {
      doc.tracks[1].audioEffects = [{
        id: 'afx-track',
        type: 'builtin.eq',
        version: 1,
        enabled: true,
        params: {},
      }]
    })
    mutate((doc) => {
      doc.tracks[1].clips[0].audioEffects = [{
        id: 'afx-clip',
        type: 'builtin.compressor',
        version: 1,
        enabled: true,
        params: {},
      }]
    })
    for (const variant of variants) {
      expect(audioPlaybackPlanKey(variant, fixture.catalog)).not.toBe(baseline)
    }
    const changedBounds = new Map(fixture.catalog)
    changedBounds.set('audio-from-asset', {
      ...exactBounds(),
      audio: {
        status: 'exact',
        firstTimestampUs: 1,
        endTimestampUs: 10_000_000,
      },
    })
    expect(audioPlaybackPlanKey(fixture.doc, changedBounds)).not.toBe(baseline)
  })

  test('uses canonical selection and skips muted, disabled, and zero-volume clips', async () => {
    const doc = makeDoc([
      makeTrack('A-normal', 'audio', [
        makeClip('normal', 0, 10, { assetId: 'asset-normal' }),
      ]),
      makeTrack(
        'A-muted-solo',
        'audio',
        [makeClip('muted', 0, 10, { assetId: 'asset-muted' })],
        { muted: true, solo: true },
      ),
      makeTrack(
        'A-zero-solo',
        'audio',
        [
          makeClip('zero', 0, 10, {
            assetId: 'asset-zero',
            volume: 0,
          }),
        ],
        { solo: true },
      ),
      makeTrack(
        'A-live-solo',
        'audio',
        [
          makeClip('live', 0, 10, {
            assetId: 'asset-live',
            volume: 0.4,
          }),
        ],
        { solo: true },
      ),
      makeTrack(
        'A-disabled-solo',
        'audio',
        [
          makeClip('disabled', 0, 10, {
            assetId: 'asset-disabled',
            audio: {
              enabled: false,
              balance: 0,
              fadeInFrames: 0,
              fadeOutFrames: 0,
            },
          }),
        ],
        { solo: true },
      ),
    ])
    const h = makePlaybackHarness()
    h.media.enqueue(
      'asset-live',
      makeCursor([decodedBuffer('live', 0, 0.5)]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.media.requests).toEqual([
      { assetId: 'asset-live', startTime: 0, endTime: 1 },
    ])
    expect(h.output.scheduled.map(({ clipId, volume }) => ({
      clipId,
      volume,
    }))).toEqual([{ clipId: 'live', volume: 0.4 }])

    await session.stop()
  })

  test('bounds initial decoding to lookahead and refills only elapsed time', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('long', 0, 20)]),
    ], 20)
    const h = makePlaybackHarness({ currentTime: 2 })
    const first = decodedBuffer('first', 0, 0.5)
    const second = decodedBuffer('second', 0.5, 0.5)
    const third = decodedBuffer('third', 1, 0.5)
    const cursor = makeCursor([first, second, third])
    h.media.enqueue('asset-long', cursor.cursor)

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.output.scheduled).toHaveLength(1)
    expect(h.output.scheduled[0].buffer).toBe(first.buffer)
    expect(cursor.cursor.next).toHaveBeenCalledTimes(2)
    expect(session.diagnostics().scheduledThroughTimelineTime).toBeCloseTo(0.5)
    expect(h.timers.pendingCount()).toBe(1)
    expect(h.timers.schedulePump).toHaveBeenLastCalledWith(
      expect.any(Function),
      25,
    )

    h.output.setTime(session.anchorTime + 0.25)
    const pump = h.timers.runNext()
    expect(pump.delayMs).toBe(25)
    await vi.waitFor(() => expect(h.output.scheduled).toHaveLength(2))

    const refill = h.output.scheduled[1]
    expect(refill.buffer).toBe(second.buffer)
    expect(refill.when).toBeCloseTo(session.anchorTime + 0.5)
    expect(refill.offset).toBeCloseTo(0)
    expect(refill.duration).toBeCloseTo(0.25)
    expect(cursor.cursor.next).toHaveBeenCalledTimes(2)
    expect(session.diagnostics().scheduledThroughTimelineTime).toBeCloseTo(0.75)
    expect(h.timers.pendingCount()).toBe(1)

    await session.stop()
  })

  test('opens a future clip only when it enters the rolling lookahead', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('future', 10, 10)]),
    ], 20)
    const h = makePlaybackHarness()
    h.media.enqueue(
      'asset-future',
      makeCursor([decodedBuffer('future', 0, 0.5)]).cursor,
    )

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )
    expect(h.media.requests).toHaveLength(0)

    h.output.setTime(session.anchorTime + 0.4)
    h.timers.runNext()
    await vi.waitFor(() => expect(h.timers.pendingCount()).toBe(1))
    expect(h.media.requests).toHaveLength(0)

    h.output.setTime(session.anchorTime + 0.6)
    h.timers.runNext()
    await vi.waitFor(() => expect(h.media.requests).toHaveLength(1))
    expect(h.media.requests[0]).toEqual({
      assetId: 'asset-future',
      startTime: 0,
      endTime: 1,
    })

    await session.stop()
  })

  test('trims a decoded buffer that becomes late before scheduling', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('late', 0, 10)]),
    ])
    const h = makePlaybackHarness({ currentTime: 10 })
    h.output.queueTimes(10, 10, 10.2)
    const wrapped = decodedBuffer('late', 0, 0.5)
    h.media.enqueue('asset-late', makeCursor([wrapped]).cursor)

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(session.anchorTime).toBeCloseTo(10.05)
    expect(h.output.scheduled).toHaveLength(1)
    expect(h.output.scheduled[0].when).toBeCloseTo(10.2)
    expect(h.output.scheduled[0].offset).toBeCloseTo(0.15)
    expect(h.output.scheduled[0].duration).toBeCloseTo(0.35)

    await session.stop()
  })

  test('isolates one clip read failure while scheduling healthy clips', async () => {
    const failure = new Error('clip decode failed')
    const doc = makeDoc([
      makeTrack('A-bad', 'audio', [makeClip('bad', 0, 10)]),
      makeTrack('A-good', 'audio', [makeClip('good', 0, 10)]),
    ])
    const h = makePlaybackHarness()
    const bad = makeCursor([failure])
    const good = makeCursor([decodedBuffer('good', 0, 0.5)])
    h.media.enqueue('asset-bad', bad.cursor)
    h.media.enqueue('asset-good', good.cursor)
    const onWarning = vi.fn()

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      { onWarning },
      h.deps,
    )

    expect(onWarning).toHaveBeenCalledWith({
      scope: 'media',
      stage: 'decode',
      clipId: 'bad',
      assetId: 'asset-bad',
      trackKind: 'audio',
      reason: 'decode-failed',
      cause: failure,
    })
    expect(h.output.scheduled.map(({ clipId }) => clipId)).toEqual(['good'])

    await session.stop()
    expect(bad.cursor.close).toHaveBeenCalledOnce()
    expect(good.cursor.close).toHaveBeenCalledOnce()
  })

  test('identifies source-open and invalid decoded-timing warnings by asset', async () => {
    const openFailure = new Error('source could not be opened')
    const doc = makeDoc([
      makeTrack('A-open', 'audio', [makeClip('open', 0, 10)]),
      makeTrack('A-timing', 'audio', [makeClip('timing', 0, 10)]),
    ])
    const h = makePlaybackHarness()
    h.media.enqueue('asset-open', openFailure)
    h.media.enqueue(
      'asset-timing',
      makeCursor([decodedBuffer('invalid', Number.NaN, 0.5)]).cursor,
    )
    const onWarning = vi.fn()

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      { onWarning },
      h.deps,
    )

    expect(onWarning).toHaveBeenCalledWith({
      scope: 'media',
      stage: 'source-open',
      clipId: 'open',
      assetId: 'asset-open',
      trackKind: 'audio',
      reason: 'decode-failed',
      cause: openFailure,
    })
    expect(onWarning).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'media',
      stage: 'decoded-timing',
      clipId: 'timing',
      assetId: 'asset-timing',
      cause: expect.objectContaining({
        message: 'Decoded audio buffer has invalid timing',
      }),
    }))

    await session.stop()
  })

  test('types a source Blob failure as resource-unavailable and retains its cause', async () => {
    const unavailable = new Error('playback Blob is unavailable')
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('offline', 0, 10)]),
    ])
    const h = makePlaybackHarness()
    const onWarning = vi.fn()
    const resolveAsset = vi.fn(async () => {
      throw unavailable
    })

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      resolveAsset,
      { onWarning },
      {
        ...h.deps,
        createMediaSource: createMediabunnyPlaybackAudioSource,
      },
    )

    const warning = onWarning.mock.calls[0]?.[0]
    expect(warning).toMatchObject({
      scope: 'media',
      stage: 'source-open',
      clipId: 'offline',
      assetId: 'asset-offline',
      trackKind: null,
      reason: 'resource-unavailable',
      cause: expect.objectContaining({
        assetId: 'asset-offline',
        failure: {
          surface: 'audio-playback',
          trackKind: null,
          reason: 'resource-unavailable',
          detail: unavailable.message,
        },
      }),
    })
    expect(warning.cause).toBeInstanceOf(MediaAssetRuntimeError)
    expect(warning.cause.cause).toBe(unavailable)

    await session.stop()
  })

  test('keeps output scheduling and cursor cleanup warnings global', async () => {
    const schedulingFailure = new Error('speaker rejected the buffer')
    const cleanupFailure = new Error('cursor cleanup failed')
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('global-warning', 0, 10)]),
    ])
    const h = makePlaybackHarness()
    const cursor = makeCursor([decodedBuffer('decoded', 0, 0.5)])
    cursor.cursor.close = vi.fn(async () => {
      throw cleanupFailure
    })
    h.media.enqueue('asset-global-warning', cursor.cursor)
    h.output.output.schedule = vi.fn(() => {
      throw schedulingFailure
    })
    const onWarning = vi.fn()

    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      { onWarning },
      h.deps,
    )

    expect(onWarning).toHaveBeenCalledWith({
      scope: 'global',
      stage: 'output-schedule',
      cause: schedulingFailure,
    })
    expect(onWarning).toHaveBeenCalledWith({
      scope: 'global',
      stage: 'cleanup',
      cause: cleanupFailure,
    })
    expect(onWarning.mock.calls.every(([warning]) => (
      warning.scope === 'global'
    ))).toBe(true)

    await session.stop()
  })

  test('reports a refill-pump failure as global before stopping cleanly', async () => {
    const pumpFailure = new Error('audio clock disappeared')
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('pump-warning', 0, 20)]),
    ], 20)
    const h = makePlaybackHarness()
    h.media.enqueue(
      'asset-pump-warning',
      makeCursor([
        decodedBuffer('first', 0, 0.5),
        decodedBuffer('second', 0.5, 0.5),
      ]).cursor,
    )
    const onWarning = vi.fn()
    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      { onWarning },
      h.deps,
    )
    vi.mocked(h.output.output.currentTime).mockImplementation(() => {
      throw pumpFailure
    })

    h.timers.runNext()

    await vi.waitFor(() => expect(onWarning).toHaveBeenCalledWith({
      scope: 'global',
      stage: 'pump',
      cause: pumpFailure,
    }))
    expect(onWarning.mock.calls.every(([warning]) => (
      warning.scope === 'global'
    ))).toBe(true)
    await expect(session.stop()).resolves.toBeUndefined()
  })

  test('does not reopen a clip after its decoder reaches natural EOF', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('short-media', 0, 20)]),
    ], 20)
    const h = makePlaybackHarness()
    const cursor = makeCursor([decodedBuffer('only-buffer', 0, 0.25)])
    h.media.enqueue('asset-short-media', cursor.cursor)
    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.media.requests).toHaveLength(1)
    for (const elapsed of [0.25, 0.5, 0.75]) {
      h.output.setTime(session.anchorTime + elapsed)
      h.timers.runNext()
      await vi.waitFor(() => expect(h.timers.pendingCount()).toBe(1))
    }

    expect(h.media.requests).toHaveLength(1)
    expect(cursor.cursor.close).toHaveBeenCalledOnce()
    await session.stop()
  })
})

describe('startTimelineAudioPlayback ownership', () => {
  test('stop cancels refill and closes output, cursors, and media once', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('long', 0, 20)]),
    ], 20)
    const h = makePlaybackHarness()
    const cursor = makeCursor([
      decodedBuffer('first', 0, 0.5),
      decodedBuffer('pending', 0.5, 0.5),
    ])
    h.media.enqueue('asset-long', cursor.cursor)
    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    expect(h.timers.pendingCount()).toBe(1)
    const firstStop = session.stop()
    const secondStop = session.stop()
    expect(secondStop).toBe(firstStop)
    await firstStop
    expect(session.stop()).toBe(firstStop)

    expect(h.timers.cancelPump).toHaveBeenCalledOnce()
    expect(h.timers.pendingCount()).toBe(0)
    expect(h.output.output.stop).toHaveBeenCalledOnce()
    expect(cursor.cursor.close).toHaveBeenCalledOnce()
    expect(h.media.source.close).toHaveBeenCalledOnce()
  })

  test('abort during a deferred ramp read schedules nothing and cleans up', async () => {
    const ramp = makeRampedClip()
    const doc = makeDoc([
      makeTrack('A1', 'audio', [ramp]),
    ], 10)
    const h = makePlaybackHarness()
    const read = deferred<IteratorResult<PlaybackAudioBuffer, void>>()
    const cursor: PlaybackAudioCursor = {
      next: vi.fn(() => read.promise),
      close: vi.fn(async () => {
        read.resolve({ done: true, value: undefined })
      }),
    }
    h.media.enqueue(ramp.assetId, cursor)
    const controller = new AbortController()
    const onWarning = vi.fn()

    const pending = startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      { signal: controller.signal, onWarning },
      h.deps,
    )
    const rejection = expect(pending).rejects.toMatchObject({
      name: 'AbortError',
    })
    await vi.waitFor(() => expect(cursor.next).toHaveBeenCalledOnce())

    controller.abort()
    await rejection

    expect(h.output.output.schedule).not.toHaveBeenCalled()
    expect(h.timers.schedulePump).not.toHaveBeenCalled()
    expect(h.output.output.stop).toHaveBeenCalledOnce()
    expect(cursor.close).toHaveBeenCalledOnce()
    expect(h.media.source.close).toHaveBeenCalledOnce()
    expect(onWarning).not.toHaveBeenCalled()
  })

  test('stop closes media immediately while a refill read is pending', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('pending-refill', 0, 20)]),
    ], 20)
    const h = makePlaybackHarness()
    const read = deferred<IteratorResult<PlaybackAudioBuffer, void>>()
    const next = vi.fn<PlaybackAudioCursor['next']>()
      .mockResolvedValueOnce({
        done: false,
        value: decodedBuffer('first-second', 0, 1),
      })
      .mockImplementation(() => read.promise)
    const cursor: PlaybackAudioCursor = {
      next,
      close: vi.fn(async () => {
        read.resolve({ done: true, value: undefined })
      }),
    }
    h.media.enqueue('asset-pending-refill', cursor)
    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      {},
      h.deps,
    )

    h.output.setTime(session.anchorTime + 0.75)
    h.timers.runNext()
    await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(2))

    const stopped = session.stop()
    expect(cursor.close).toHaveBeenCalledOnce()
    expect(h.media.source.close).toHaveBeenCalledOnce()
    await stopped
    expect(h.output.output.stop).toHaveBeenCalledOnce()
  })

  test('abort after startup stops the active session exactly once', async () => {
    const doc = makeDoc([
      makeTrack('A1', 'audio', [makeClip('active', 0, 20)]),
    ], 20)
    const h = makePlaybackHarness()
    const cursor = makeCursor([decodedBuffer('active', 0, 1)])
    h.media.enqueue('asset-active', cursor.cursor)
    const controller = new AbortController()
    const session = await startTimelineAudioPlayback(
      h.context,
      doc,
      0,
      h.resolveAsset,
      { signal: controller.signal },
      h.deps,
    )

    controller.abort()
    await vi.waitFor(() => expect(cursor.cursor.close).toHaveBeenCalledOnce())
    await session.stop()

    expect(h.output.output.stop).toHaveBeenCalledOnce()
    expect(h.media.source.close).toHaveBeenCalledOnce()
  })
})

describe('createWebAudioPlaybackOutput ownership', () => {
  test('reports bounded independent channel and master sample peaks', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    h.analysers[0].samples = [0.25, -0.75, 0.5]
    h.analysers[1].samples = [0.1, -0.2, 0.4]

    const diagnostics = output.diagnostics()
    expect(diagnostics.peakLeft).toBeCloseTo(0.75, 7)
    expect(diagnostics.peakRight).toBeCloseTo(0.4, 7)
    expect(diagnostics.peakMaster).toBeCloseTo(0.75, 7)
    expect(diagnostics.meterSampleSize).toBe(256)
    expect(h.analysers).toHaveLength(2)
    expect(h.splitters[0].connect).toHaveBeenNthCalledWith(
      1,
      h.analysers[0],
      0,
    )
    expect(h.splitters[0].connect).toHaveBeenNthCalledWith(
      2,
      h.analysers[1],
      1,
    )

    output.stop()
  })

  test('applies master audio effects after master gain', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context, {
      tracks: [{
        trackId: 'A1',
        volume: 1,
        balance: 0,
        leftGain: 1,
        rightGain: 1,
        audioEffects: [],
      }],
      master: {
        volume: 0.5,
        balance: 0,
        leftGain: 1,
        rightGain: 1,
        muted: false,
        audioEffects: [createLimiterEffect('afx-master-lim')],
      },
    })
    expect(h.processors).toHaveLength(1)
    expect(h.gains[0].connect).toHaveBeenCalledWith(h.processors[0])
    expect(h.processors[0].connect).toHaveBeenCalledWith(h.splitters[0])
    output.stop()
  })

  test('routes clips through track buses and reports per-strip peaks', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context, {
      tracks: [{
        trackId: 'A1',
        volume: 0.5,
        balance: 0,
        leftGain: 1,
        rightGain: 1,
        audioEffects: [],
      }],
      master: {
        volume: 0.8,
        balance: 0,
        leftGain: 1,
        rightGain: 1,
        muted: false,
        audioEffects: [],
      },
    })
    expect(h.analysers.length).toBeGreaterThan(2)
    const buffer = { duration: 1, numberOfChannels: 2 } as AudioBuffer
    output.schedule({
      clipId: 'clip',
      trackId: 'A1',
      buffer,
      timelineStartTime: 0,
      when: 10,
      offset: 0,
      duration: 0.2,
      volume: 1,
      envelope: null,
    })
    expect(h.processors).toHaveLength(0)
    const trackInput = h.gains.find((gain) => gain.gain.value === 0.5)
    expect(trackInput).toBeDefined()
    expect(h.gains.some((gain) =>
      gain.connect.mock.calls.some((args) => args[0] === trackInput),
    )).toBe(true)
    h.analysers[0].samples = [0.2]
    h.analysers[1].samples = [0.1]
    const diagnostics = output.diagnostics()
    expect(diagnostics.trackMeters).toEqual([
      expect.objectContaining({ trackId: 'A1' }),
    ])
    output.stop()
  })

  test('applies clip gain and balance before stateful clip effects', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    const samples = new Float32Array(4_096).fill(1)
    const limiter = createLimiterEffect('afx-clip-limiter')
    limiter.params.ceilingDb = -6

    output.schedule({
      clipId: 'clip-with-input-gain',
      buffer: makePlanarAudioBuffer([samples, samples.slice()], 48_000),
      timelineStartTime: 0,
      when: 10,
      offset: 0,
      duration: samples.length / 48_000,
      volume: 0.25,
      envelope: null,
      balance: -1,
      leftGain: 1,
      rightGain: 0,
      audioEffects: [limiter],
    })

    const processed = h.sources[0]?.buffer
    expect(processed).not.toBeNull()
    expect(processed?.getChannelData(0).at(-1)).toBeCloseTo(0.25, 5)
    expect(processed?.getChannelData(1).at(-1)).toBeCloseTo(0, 7)
    expect(h.gains[1]?.gain.value).toBe(1)
    // The balance stage was baked ahead of DSP, so only the meter splitter exists.
    expect(h.splitters).toHaveLength(1)

    output.stop()
  })

  test('bakes animated clip gains before clip effects exactly like per-sample gains', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    const rate = 4_800
    const leftSource = Float32Array.from({ length: 2_400 }, (_, index) => Math.sin(index / 7))
    const rightSource = Float32Array.from({ length: 2_400 }, (_, index) => Math.cos(index / 5))
    const limiter = createLimiterEffect('afx-animated-limiter')
    limiter.params.ceilingDb = -3
    const request: ScheduledPlaybackAudio = {
      clipId: 'clip-with-animated-input-gain',
      buffer: makePlanarAudioBuffer([leftSource, rightSource], rate),
      timelineStartTime: 0.25,
      when: 10,
      offset: 0.1,
      duration: 0.3,
      volume: 0.8,
      envelope: null,
      balance: 0,
      leftGain: 1,
      rightGain: 1,
      clipTimelineStartFrame: 2,
      frameRate: F10,
      volumeAnimation: {
        property: 'volume',
        keyframes: [
          { frame: 0, value: 0.2, easing: { type: 'linear' } },
          { frame: 6, value: 1.5, easing: { type: 'linear' } },
        ],
      },
      balanceAnimation: {
        property: 'balance',
        keyframes: [
          { frame: 1, value: -0.75, easing: { type: 'linear' } },
          { frame: 5, value: 0.5, easing: { type: 'linear' } },
        ],
      },
      audioEffects: [limiter],
    }
    output.schedule(request)

    // Reference: the former slice + fresh gain object per sample.
    const start = Math.floor(request.offset * rate)
    const count = Math.round(request.duration * rate)
    const left = leftSource.slice(start, start + count)
    const right = rightSource.slice(start, start + count)
    for (let index = 0; index < count; index++) {
      const gains = clipAudioGainsAtLocalFrame(
        {
          volume: request.volume,
          balance: 0,
          volumeAnimation: request.volumeAnimation!,
          balanceAnimation: request.balanceAnimation!,
        },
        clipLocalFrameAtSeconds(2, request.timelineStartTime + index / rate, F10),
      )
      left[index] *= gains.volume * gains.leftGain
      right[index] *= gains.volume * gains.rightGain
    }
    processAudioBufferWithChain(
      left,
      right,
      createAudioEffectChain([limiter], rate),
      PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES,
    )

    const processed = h.sources[0]?.buffer
    expect(processed?.length).toBe(count)
    expect(Array.from(processed!.getChannelData(0))).toEqual(Array.from(left))
    expect(Array.from(processed!.getChannelData(1))).toEqual(Array.from(right))
    expect(h.sources[0]?.start).toHaveBeenCalledWith(10, 0, count / rate)
    output.stop()
  })

  test('routes animated balance through the identity clip path', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    const samples = new Float32Array(8).fill(1)

    output.schedule({
      clipId: 'clip-with-animated-balance',
      buffer: makePlanarAudioBuffer([samples, samples.slice()], 8),
      timelineStartTime: 0,
      when: 10,
      offset: 0,
      duration: 1,
      volume: 1,
      envelope: null,
      balance: -1,
      leftGain: 1,
      rightGain: 0,
      clipTimelineStartFrame: 0,
      frameRate: { num: 1, den: 1 },
      balanceAnimation: {
        property: 'balance',
        keyframes: [
          { frame: 0, value: -1, easing: { type: 'linear' } },
          { frame: 1, value: 1, easing: { type: 'linear' } },
        ],
      },
    })

    const curves = h.gains.flatMap((node) =>
      node.gain.setValueCurveAtTime.mock.calls.map((call) => call[0] as Float32Array),
    )
    expect(curves).toHaveLength(2)
    expect(curves[0][0]).toBeCloseTo(1, 7)
    expect(curves[0].at(-1)).toBeCloseTo(0, 7)
    expect(curves[1][0]).toBeCloseTo(0, 7)
    expect(curves[1].at(-1)).toBeCloseTo(1, 7)
    expect(h.processors).toHaveLength(0)

    output.stop()
  })

  test('uses exact ramps for linear legs and bounded curves for equal-power legs', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    const buffer = { duration: 1 } as AudioBuffer

    output.schedule({
      clipId: 'linear-to',
      buffer,
      timelineStartTime: 0.9,
      when: 10,
      offset: 0,
      duration: 0.2,
      volume: 0.5,
      envelope: {
        startTime: 0.8,
        endTime: 1.2,
        role: 'to',
        curve: 'linear',
      },
    })
    const linearGain = h.gains[1].gain
    expect(linearGain.setValueAtTime.mock.calls[0]?.[0]).toBeCloseTo(0.125)
    expect(linearGain.setValueAtTime.mock.calls[0]?.[1]).toBe(10)
    expect(
      linearGain.linearRampToValueAtTime.mock.calls[0]?.[0],
    ).toBeCloseTo(0.375)
    expect(linearGain.linearRampToValueAtTime.mock.calls[0]?.[1]).toBe(10.2)
    expect(linearGain.setValueCurveAtTime).not.toHaveBeenCalled()

    output.schedule({
      clipId: 'power-from',
      buffer,
      timelineStartTime: 0.8,
      when: 10.2,
      offset: 0,
      duration: 0.4,
      volume: 0.8,
      envelope: {
        startTime: 0.8,
        endTime: 1.2,
        role: 'from',
        curve: 'equal-power',
      },
    })
    const powerGain = h.gains[2].gain
    const curveCall = powerGain.setValueCurveAtTime.mock.calls[0]
    expect(curveCall?.[1]).toBe(10.2)
    expect(curveCall?.[2]).toBe(0.4)
    const curve = curveCall?.[0] as Float32Array
    expect(curve).toHaveLength(PLAYBACK_EQUAL_POWER_CURVE_POINTS)
    expect(curve[0]).toBeCloseTo(0.8)
    expect(curve.at(-1)).toBeCloseTo(0)

    let maximumInterpolationError = 0
    for (let index = 0; index < curve.length - 1; index++) {
      const interpolated = (curve[index] + curve[index + 1]) / 2
      const progress = (index + 0.5) / (curve.length - 1)
      const exact = Math.cos(progress * Math.PI / 2) * 0.8
      maximumInterpolationError = Math.max(
        maximumInterpolationError,
        Math.abs(interpolated - exact),
      )
    }
    expect(maximumInterpolationError).toBeLessThan(0.00003)
    expect(createEqualPowerPlaybackCurve('from', 0, 1, 0.8)).toEqual(curve)

    output.stop()
  })

  test('upmixes a mono buffer before meter and balance routing', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    const mono = new Float32Array(8).fill(0.5)
    const buffer = makePlanarAudioBuffer([mono], 48_000)

    output.schedule({
      clipId: 'mono-balanced',
      buffer,
      timelineStartTime: 0,
      when: 10,
      offset: 0,
      duration: 8 / 48_000,
      volume: 1,
      envelope: null,
      balance: 1,
      leftGain: 0,
      rightGain: 1,
    })

    const folded = h.sources[0]?.buffer
    expect(folded?.numberOfChannels).toBe(2)
    expect(Array.from(folded?.getChannelData(0) ?? [])).toEqual(Array.from(mono))
    expect(Array.from(folded?.getChannelData(1) ?? [])).toEqual(Array.from(mono))
    expect(h.splitters).toHaveLength(2)
    expect(h.gains[2]?.gain.value).toBe(0)
    expect(h.gains[3]?.gain.value).toBe(1)

    output.stop()
  })

  test('rejects a decoded buffer with an invalid channel count', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    expect(() => output.schedule({
      clipId: 'invalid-channels',
      buffer: { duration: 1, numberOfChannels: 0 } as AudioBuffer,
      timelineStartTime: 0,
      when: 10,
      offset: 0,
      duration: 1,
      volume: 1,
      envelope: null,
    })).toThrow(/invalid channel count/)
    output.stop()
  })

  test('multiplies overlapping fades and routes stereo balance explicitly', () => {
    const h = makeWebAudioHarness('running')
    const output = createWebAudioPlaybackOutput(h.context)
    const buffer = { duration: 1, numberOfChannels: 2 } as AudioBuffer

    output.schedule({
      clipId: 'faded-balanced',
      buffer,
      timelineStartTime: 0,
      when: 10,
      offset: 0,
      duration: 1,
      volume: 0.8,
      envelope: null,
      clipTimelineStartTime: 0,
      clipTimelineEndTime: 1,
      fadeInEndTime: 0.75,
      fadeOutStartTime: 0.25,
      balance: 0.5,
      leftGain: 0.5,
      rightGain: 1,
    })

    const envelopeGain = h.gains[1]
    const curveCall = envelopeGain.gain.setValueCurveAtTime.mock.calls[0]
    const curve = curveCall?.[0] as Float32Array
    expect(curveCall?.[1]).toBe(10)
    expect(curveCall?.[2]).toBe(1)
    expect(curve).toHaveLength(PLAYBACK_EQUAL_POWER_CURVE_POINTS)
    expect(curve[0]).toBe(0)
    expect(curve[32]).toBeCloseTo(0.8 / 3)
    expect(curve[64]).toBeCloseTo(0.8 * 4 / 9)
    expect(curve[96]).toBeCloseTo(0.8 / 3)
    expect(curve.at(-1)).toBe(0)

    expect(h.splitters).toHaveLength(2)
    expect(h.mergers).toHaveLength(2)
    expect(envelopeGain.connect).toHaveBeenCalledWith(h.splitters[1])
    expect(h.splitters[1].connect).toHaveBeenNthCalledWith(
      1,
      h.gains[2],
      0,
    )
    expect(h.splitters[1].connect).toHaveBeenNthCalledWith(
      2,
      h.gains[3],
      1,
    )
    expect(h.gains[2].gain.value).toBe(0.5)
    expect(h.gains[3].gain.value).toBe(1)
    expect(h.gains[2].connect).toHaveBeenCalledWith(h.mergers[1], 0, 0)
    expect(h.gains[3].connect).toHaveBeenCalledWith(h.mergers[1], 0, 1)

    h.sources[0].onended?.()
    output.stop()
    expect(h.splitters[1].disconnect).toHaveBeenCalledOnce()
    expect(h.mergers[1].disconnect).toHaveBeenCalledOnce()
  })

  test('ramps in once and synchronously cleans a suspended context', () => {
    const h = makeWebAudioHarness('suspended')
    const output = createWebAudioPlaybackOutput(h.context)
    const buffer = { duration: 1 } as AudioBuffer

    output.schedule({
      clipId: 'clip-1',
      buffer,
      timelineStartTime: 0,
      when: 10,
      offset: 0,
      duration: 0.5,
      volume: 0.75,
      envelope: null,
    })
    output.schedule({
      clipId: 'clip-2',
      buffer,
      timelineStartTime: 0.5,
      when: 10.5,
      offset: 0,
      duration: 0.5,
      volume: 0.5,
      envelope: null,
    })

    const master = h.gains[0]
    expect(master.gain.setValueAtTime).toHaveBeenCalledOnce()
    expect(master.gain.setValueAtTime).toHaveBeenCalledWith(0, 10)
    expect(master.gain.linearRampToValueAtTime).toHaveBeenCalledOnce()
    expect(master.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 10.005)

    output.stop()

    expect(output.diagnostics().activeNodeCount).toBe(0)
    expect(h.sources.every(({ stop }) => stop.mock.calls.length === 1)).toBe(true)
    expect(h.sources.every(({ disconnect }) =>
      disconnect.mock.calls.length === 1)).toBe(true)
    expect(h.gains.every(({ disconnect }) =>
      disconnect.mock.calls.length === 1)).toBe(true)
    expect(h.analysers.every(({ disconnect }) =>
      disconnect.mock.calls.length === 1)).toBe(true)
  })

  test('uses a wall-clock cleanup fallback when running nodes never end', () => {
    vi.useFakeTimers()
    try {
      const h = makeWebAudioHarness('running')
      const output = createWebAudioPlaybackOutput(h.context)
      output.schedule({
        clipId: 'clip',
        buffer: { duration: 1 } as AudioBuffer,
        timelineStartTime: 0,
        when: 10,
        offset: 0,
        duration: 1,
        volume: 1,
        envelope: null,
      })

      output.stop()
      expect(output.diagnostics().activeNodeCount).toBe(1)

      vi.advanceTimersByTime(50)
      expect(output.diagnostics().activeNodeCount).toBe(0)
      expect(h.sources[0].disconnect).toHaveBeenCalledOnce()
      expect(h.gains[0].disconnect).toHaveBeenCalledOnce()
      expect(h.analysers.every(({ disconnect }) =>
        disconnect.mock.calls.length === 1)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('continuous Program loop scheduling', () => {
  test('short loops reuse decoded data and schedule past Out without an audible start lead', async () => {
    const doc = makeDoc([makeTrack('A1', 'audio', [makeClip('sound', 0, 30)])])
    const h = makePlaybackHarness({ lookaheadSeconds: 0.5 })
    const { cursor } = makeCursor([decodedBuffer('sound', 0, 3)])
    h.media.enqueue('asset-sound', cursor)
    const session = await startTimelineAudioPlayback(h.context, doc, 3, h.resolveAsset,
      { loopStartFrame: 2, endFrameExclusive: 4 }, h.deps)
    expect(h.output.scheduled).toHaveLength(3)
    for (const [index, time] of [0, 0.1, 0.3].entries()) {
      const event = h.output.scheduled[index]
      expect(event.when).toBeCloseTo(session.anchorTime + time)
      expect(event.timelineStartTime).toBeCloseTo(index ? 0.2 : 0.3)
      expect(event.duration).toBeCloseTo(index ? 0.2 : 0.1)
    }
    h.output.setTime(session.anchorTime + 40.1)
    h.timers.runNext()
    await vi.waitFor(() => expect(h.timers.pendingCount()).toBe(1))
    expect(h.output.scheduled.length).toBeLessThan(8)
    expect(h.media.requests).toHaveLength(1)
    await session.stop()
    expect(cursor.close).toHaveBeenCalledOnce()
    expect(h.timers.pendingCount()).toBe(0)
  })

  test('long loops release the previous cursor and include earlier clips on the next pass', async () => {
    const doc = makeDoc([makeTrack('A1', 'audio', [makeClip('first', 0, 5), makeClip('last', 10, 15)])])
    const h = makePlaybackHarness({ lookaheadSeconds: 0.5 })
    const tail = makeCursor([decodedBuffer('tail', 0, 1.5)]).cursor
    const head = makeCursor([decodedBuffer('head', 0, 0.5)]).cursor
    h.media.enqueue('asset-last', tail)
    h.media.enqueue('asset-first', head)
    const session = await startTimelineAudioPlayback(h.context, doc, 18, h.resolveAsset,
      { loopStartFrame: 1, endFrameExclusive: 20 }, h.deps)
    expect(tail.close).toHaveBeenCalledOnce()
    expect(h.output.scheduled.map(event => event.clipId)).toEqual(['last', 'first'])
    expect(h.output.scheduled[1].when).toBeCloseTo(session.anchorTime + 0.2)
    expect(h.output.scheduled[1].timelineStartTime).toBeCloseTo(0.1)
    await session.stop()
    expect(head.close).toHaveBeenCalledOnce()
  })
})
