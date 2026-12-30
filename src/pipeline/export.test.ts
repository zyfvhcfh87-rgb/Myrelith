import { CURRENT_TIMELINE_SCHEMA_VERSION } from '../domain/projectFile'
import { createPluginVideoEffectContributionSnapshot, createVideoEffectStagePlanner } from '../domain/pluginVideoEffectStagePlan'
import { applyVideoEffectStagePlanToRgba } from './videoEffectStageExecution'
import { ColorGradingCancelledError, type ColorGradingFrame } from './colorGradingRuntime'
import { expandedTitleProject } from '../test/titleOwnerFixtures'
import { createVideoCompositionPlanner } from '../domain/videoCompositionPlan'
/**
 * pipeline/export.test.ts — video-only CFR export orchestration.
 *
 * Browser codecs and canvas are injected behind recording fakes. These tests
 * prove integer-frame scheduling, backpressure, progress, and ownership; the
 * real Mediabunny adapter receives its own browser gate in the next slice.
 */

import { describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_EXPORT_PROFILE,
  updateExportProfile,
} from '../domain/exportProfile'
import { MediaAssetRuntimeError } from '../domain/mediaCompatibility'
import type { PresentationProfile } from '../domain/presentationProfile'
import type {
  Clip,
  FrameRate,
  TimelineDoc,
  Track,
} from '../domain/schema'
import type { VideoCompositionPlan } from '../domain/videoCompositionPlan'
import { compositeFrame } from './render'
import type {
  Composite2D,
  CompositeResult,
  FrameSource,
  TransitionSurfaceProvider,
  VideoEffectStageExecutor,
} from './render'
import type {
  ExportDeps,
  ExportFrameLease,
  ExportMediaSource,
  ExportResult,
  ExportSettings,
  ExportVideoSink,
} from './export'
import {
  ExportCleanupIntegrityError,
  createBufferedExportResult,
  createDirectFileExportResult,
  exportTimeline,
} from './export'

const SETTINGS: ExportSettings = DEFAULT_EXPORT_PROFILE

const RESULT: ExportResult = {
  destination: 'download',
  buffer: Uint8Array.from([1, 2, 3]).buffer,
  mimeType: 'video/mp4',
  fileExtension: 'mp4',
  profile: DEFAULT_EXPORT_PROFILE,
}

function makeClip(durationFrames: number): Clip {
  return {
    id: 'clip-a',
    assetId: 'asset-a',
    name: 'clip-a',
    sourceMode: 'timed',
    sourceRange: { startFrame: 0, durationFrames },
    timelineRange: { startFrame: 0, durationFrames },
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
    volume: 1,
    effects: [],
  }
}

function makeDoc(
  durationFrames = 3,
  frameRate: FrameRate = { num: 30, den: 1 },
): TimelineDoc {
  const tracks: Track[] =
    durationFrames === 0
      ? []
      : [
          {
            id: 'V1',
            kind: 'video',
            name: 'V1',
            clips: [makeClip(durationFrames)],
            transitions: [],
            hidden: false,
            muted: false,
            solo: false,
            locked: false,
          },
        ]

  return {
    schemaVersion: CURRENT_TIMELINE_SCHEMA_VERSION,
    id: 'doc',
    name: 'doc',
    frameRate,
    width: 1920,
    height: 1080,
    audioSampleRate: 48_000,
    tracks,
  }
}

const PLUGIN_CONTEXT = {
  timelineFrame: 0, frameRate: { num: 30, den: 1 },
  surfaceWidth: 1, surfaceHeight: 1, projectWidth: 1, projectHeight: 1,
}

function exportPluginPlan() {
  const clip = makeClip(1)
  clip.effects = [{ id: 'plugin-effect', type: 'plugin:com.example.fixture/fixture', version: 1, enabled: true, params: {} }]
  const snapshot = createPluginVideoEffectContributionSnapshot(7, [{
    signerFingerprint: `sha256:${'1'.repeat(64)}`, packageDigest: `sha256:${'2'.repeat(64)}`,
    pluginId: 'com.example.fixture', pluginVersion: '1.0.0', kind: 'video-effect',
    contributionVersion: 1, contributionId: 'fixture', contributionName: 'Fixture',
    descriptorVersion: 1, entrypoint: 'myrelith_fixture', parameters: [],
    availability: 'ready', detail: 'Ready.',
  }])
  const plan = createVideoEffectStagePlanner(snapshot).planClip(clip, 0)
  if (!plan?.requiresOrderedPixelPath) throw new Error('fixture must resolve a real ready plugin plan')
  return plan
}

function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = () => done()
  })
  return { promise, resolve }
}

interface HarnessOptions {
  composite?: (
    frame: number,
    source: FrameSource,
    videoEffectStageExecutor: VideoEffectStageExecutor | null | undefined,
    grading: ColorGradingFrame,
  ) => Promise<CompositeResult>
  getFrame?: (
    assetId: string,
    sourceFrame: number,
  ) => Promise<ImageBitmap | null>
  addFrame?: (
    timestampSec: number,
    durationSec: number,
    index: number,
  ) => Promise<void>
  finalize?: () => Promise<ExportResult>
  cancel?: (reason?: unknown) => Promise<void>
  closeMedia?: () => Promise<void>
  closeLease?: (frame: number) => Promise<void>
  createSinkError?: Error
}

function makeHarness(options: HarnessOptions = {}) {
  const events: string[] = []
  const ctx = {} as Composite2D
  let addIndex = 0

  const leaseClose = vi.fn(async (frame: number): Promise<void> => {
    events.push('lease:close:' + frame)
    await options.closeLease?.(frame)
  })

  const openFrame = vi.fn(
    async (docFrame: number): Promise<ExportFrameLease> => {
      events.push('open:' + docFrame)
      return {
        plan: { frame: docFrame, items: [] },
        getFrame: async (
          assetId: string,
          sourceFrame: number,
        ): Promise<ImageBitmap | null> =>
          (await options.getFrame?.(assetId, sourceFrame)) ?? null,
        close: () => leaseClose(docFrame),
      }
    },
  )

  const closeMedia = vi.fn(async (): Promise<void> => {
    events.push('media:close')
    await options.closeMedia?.()
  })

  const media: ExportMediaSource = {
    openFrame,
    close: closeMedia,
  }

  const composite = vi.fn(
    async (
      _doc: TimelineDoc,
      plan: VideoCompositionPlan,
      _ctx: Composite2D,
      _source: FrameSource,
      _transitionSurfaceProvider: TransitionSurfaceProvider,
      _presentation?: PresentationProfile,
      _lensRemapProvider?: unknown,
      videoEffectStageExecutor?: VideoEffectStageExecutor | null,
      grading?: ColorGradingFrame,
    ): Promise<CompositeResult> => {
      events.push('composite:' + plan.frame)
      return (
        (await options.composite?.(
          plan.frame,
          _source,
          videoEffectStageExecutor,
          grading!,
        )) ?? {
          drawn: ['clip-a'],
          missing: [],
        }
      )
    },
  )

  const addFrame = vi.fn(
    async (timestampSec: number, durationSec: number): Promise<void> => {
      const index = addIndex++
      events.push('add:' + index)
      await options.addFrame?.(timestampSec, durationSec, index)
    },
  )

  const finalize = vi.fn(async (): Promise<ExportResult> => {
    events.push('sink:finalize')
    return (await options.finalize?.()) ?? RESULT
  })

  const cancel = vi.fn(async (reason?: unknown): Promise<void> => {
    events.push('sink:cancel')
    await options.cancel?.(reason)
  })

  const sink: ExportVideoSink = {
    ctx,
    transitionSurfaceProvider: {
      get: () => {
        throw new Error('fake composite unexpectedly requested surfaces')
      },
    },
    addFrame,
    finalize,
    cancel,
  }

  const createVideoSink = vi.fn(
    async (
      _doc: TimelineDoc,
      _settings: ExportSettings,
    ): Promise<ExportVideoSink> => {
      events.push('sink:create')
      if (options.createSinkError) throw options.createSinkError
      return sink
    },
  )

  const deps: ExportDeps = {
    composite,
    createVideoSink,
  }

  return {
    events,
    media,
    deps,
    openFrame,
    closeMedia,
    leaseClose,
    composite,
    sink,
    createVideoSink,
    addFrame,
    finalize,
    cancel,
  }
}

async function drain(
  generator: AsyncGenerator<number, ExportResult | undefined, void>,
): Promise<{ progress: number[]; result: ExportResult }> {
  const progress: number[] = []
  for (;;) {
    const step = await generator.next()
    if (step.done) {
      if (step.value === undefined) {
        throw new Error('Export completed without a result')
      }
      return { progress, result: step.value }
    }
    progress.push(step.value)
  }
}

describe('createBufferedExportResult', () => {
  test('derives canonical frozen metadata from a detached concrete profile', () => {
    const buffer = Uint8Array.from([4, 5, 6]).buffer
    const mutableProfile = { ...DEFAULT_EXPORT_PROFILE }
    const result = createBufferedExportResult(buffer, mutableProfile)
    mutableProfile.videoBitrate = 100_000

    expect(result).toEqual({
      destination: 'download',
      buffer,
      mimeType: 'video/mp4',
      fileExtension: 'mp4',
      profile: DEFAULT_EXPORT_PROFILE,
    })
    expect(result.profile).not.toBe(mutableProfile)
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.profile)).toBe(true)
  })

  test('rejects non-buffers and the not-yet-buffered file destination', () => {
    expect(() => createBufferedExportResult(
      new ArrayBuffer(0),
      updateExportProfile(DEFAULT_EXPORT_PROFILE, { destination: 'file' }),
    )).toThrow(/download destination/)
    expect(() => createBufferedExportResult(
      {} as ArrayBuffer,
      DEFAULT_EXPORT_PROFILE,
    )).toThrow(/ArrayBuffer/)
  })
})

describe('createDirectFileExportResult', () => {
  test('returns frozen metadata without exposing a buffer or file handle', () => {
    const mutableProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      destination: 'file',
    })
    const result = createDirectFileExportResult(
      'My project.mp4',
      4_294_967_301,
      mutableProfile,
    )

    expect(result).toEqual({
      destination: 'file',
      fileName: 'My project.mp4',
      byteLength: 4_294_967_301,
      mimeType: 'video/mp4',
      fileExtension: 'mp4',
      profile: mutableProfile,
    })
    expect(result).not.toHaveProperty('buffer')
    expect(result).not.toHaveProperty('handle')
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.profile)).toBe(true)
  })

  test('rejects invalid names, sizes, and buffered destinations', () => {
    const fileProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      destination: 'file',
    })
    expect(() => createDirectFileExportResult('', 1, fileProfile))
      .toThrow(/file name/)
    expect(() => createDirectFileExportResult('movie.mp4', -1, fileProfile))
      .toThrow(/byte length/)
    expect(() => createDirectFileExportResult(
      'movie.mp4',
      1,
      DEFAULT_EXPORT_PROFILE,
    )).toThrow(/file destination/)
  })
})

describe('exportTimeline CFR scheduling', () => {
  test('unavailable title intent in an injected lease fails before composition or encoding and closes every owner', async () => {
    const doc = expandedTitleProject().sequences[0]
    doc.tracks[0].clips[0].title = { version: 99 }
    const h = makeHarness()
    h.openFrame.mockImplementationOnce(async (frame) => ({ plan: createVideoCompositionPlanner(doc, new Map()).planFrame(frame),
      getFrame: async () => null, close: () => h.leaseClose(frame),
    }))
    await expect(drain(exportTimeline(doc, SETTINGS, h.media, h.deps))).rejects.toThrow(/Title cannot be exported/)
    expect(h.composite).not.toHaveBeenCalled()
    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
    expect(h.cancel).toHaveBeenCalledOnce()
  })
  test('renders every document frame in order and returns the finalized result', async () => {
    const doc = makeDoc(3)
    const h = makeHarness()

    const completed = await drain(exportTimeline(doc, SETTINGS, h.media, h.deps))

    expect(h.createVideoSink).toHaveBeenCalledOnce()
    expect(h.createVideoSink).toHaveBeenCalledWith(doc, SETTINGS)
    expect(h.openFrame.mock.calls.map(([frame]) => frame)).toEqual([0, 1, 2])
    expect(h.composite.mock.calls.map((call) => call[1].frame)).toEqual([0, 1, 2])
    expect(h.composite.mock.calls.every(
      (call) => call[4] === h.sink.transitionSurfaceProvider,
    )).toBe(true)
    expect(h.composite.mock.calls.every((call) => (
      call[5]?.reason === 'export'
      && call[5].resolvedQuality === 'full'
      && call[5].outputWidth === doc.width
      && call[5].outputHeight === doc.height
    ))).toBe(true)
    expect(h.addFrame.mock.calls).toEqual([
      [0, 1 / 30],
      [1 / 30, 1 / 30],
      [2 / 30, 1 / 30],
    ])
    expect(h.leaseClose).toHaveBeenCalledTimes(3)
    expect(h.finalize).toHaveBeenCalledOnce()
    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
    expect(completed.progress).toEqual([0, 1 / 4, 2 / 4, 3 / 4])
    expect(completed.result).toBe(RESULT)
    expect(h.events).toEqual([
      'sink:create',
      'open:0',
      'composite:0',
      'lease:close:0',
      'add:0',
      'open:1',
      'composite:1',
      'lease:close:1',
      'add:1',
      'open:2',
      'composite:2',
      'lease:close:2',
      'add:2',
      'media:close',
      'sink:finalize',
    ])
  })

  test('runs canonical stages and releases each plugin output before the next stack or frame', async () => {
    const outputs = Array.from({ length: 4 }, (_, index) => Uint8Array.of(index + 4, 3, 2, 255))
    let outputIndex = 0
    const executor = Object.freeze({
      applyPluginEffect: vi.fn(async () => {
        for (const prior of outputs.slice(0, outputIndex)) expect([...prior]).toEqual([0, 0, 0, 0])
        return { status: 'applied' as const, rgba: outputs[outputIndex++]! }
      }),
    })
    const h = makeHarness({
      composite: async (frame, _source, receivedExecutor, grading) => {
        expect(receivedExecutor).toBe(executor)
        // Two separate authored stacks share this still-running frame composite.
        for (let stack = 0; stack < 2; stack++) {
          const rgba = Uint8ClampedArray.of(20, 30, 40, 255)
          await applyVideoEffectStagePlanToRgba(rgba, exportPluginPlan(), receivedExecutor,
            { ...PLUGIN_CONTEXT, timelineFrame: frame }, grading)
          expect([...rgba]).toEqual([outputIndex + 3, 3, 2, 255])
          expect([...outputs[outputIndex - 1]!]).toEqual([0, 0, 0, 0])
        }
        return { drawn: [], missing: [] }
      },
    })
    h.deps.videoEffectStageExecutor = executor
    await drain(exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps))
    expect(h.composite).toHaveBeenCalledTimes(2)
    expect(executor.applyPluginEffect).toHaveBeenCalledTimes(4)
    expect(executor.applyPluginEffect).toHaveBeenNthCalledWith(1, expect.objectContaining({
      timelineFrame: 0, width: 1, height: 1, stride: 4,
    }))
    expect(outputs.map((output) => [...output])).toEqual(Array(4).fill([0, 0, 0, 0]))
  })

  test('treats a ready canonical plugin failure as fatal and closes the lease before cancelling the sink', async () => {
    const primary = new Error('ready plugin failed')
    const executor = Object.freeze({ applyPluginEffect: vi.fn(async () => { throw primary }) })
    const h = makeHarness({
      composite: async (_frame, _source, receivedExecutor, grading) => {
        await applyVideoEffectStagePlanToRgba(Uint8ClampedArray.of(20, 30, 40, 255),
          exportPluginPlan(), receivedExecutor, PLUGIN_CONTEXT, grading)
        throw new Error('unreachable after plugin failure')
      },
    })
    h.deps.videoEffectStageExecutor = executor
    await expect(drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)))
      .rejects.toMatchObject({ name: 'VideoEffectStageExecutionError', cause: primary })
    expect(executor.applyPluginEffect).toHaveBeenCalledOnce()
    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('wipes plugin output on cancellation after await before closing export resources', async () => {
    const output = Uint8Array.of(9, 8, 7, 255), pixels = Uint8ClampedArray.of(20, 30, 40, 255)
    let cancelled = false
    const h = makeHarness({
      composite: async (_frame, _source, executor, grading) => {
        await applyVideoEffectStagePlanToRgba(pixels, exportPluginPlan(), executor, PLUGIN_CONTEXT, grading)
        throw new Error('cancelled stage must not finish')
      },
      closeLease: async () => { expect([...output]).toEqual([0, 0, 0, 0]) },
    })
    h.deps.videoEffectStageExecutor = { applyPluginEffect: async () => {
      cancelled = true; return { status: 'applied', rgba: output }
    } }
    const exporting = exportTimeline(makeDoc(1), SETTINGS, h.media, {
      ...h.deps, checkColorGradingCurrent: () => { if (cancelled) throw new ColorGradingCancelledError() },
    })
    expect(await exporting.next()).toEqual({ done: false, value: 0 })
    expect(await exporting.next()).toEqual({ done: true, value: undefined })
    expect([...pixels]).toEqual([20, 30, 40, 255])
    expect([...output]).toEqual([0, 0, 0, 0])
    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('a later composite and lease-close failure cannot retain earlier plugin output or replace the primary error', async () => {
    const output = Uint8Array.of(9, 8, 7, 255), primary = new Error('later composite failed')
    const h = makeHarness({
      composite: async (_frame, _source, executor, grading) => {
        await applyVideoEffectStagePlanToRgba(Uint8ClampedArray.of(20, 30, 40, 255),
          exportPluginPlan(), executor, PLUGIN_CONTEXT, grading)
        expect([...output]).toEqual([0, 0, 0, 0])
        throw primary
      },
      closeLease: async () => { throw new Error('secondary lease-close failure') },
    })
    h.deps.videoEffectStageExecutor = { applyPluginEffect: async () => ({ status: 'applied', rgba: output }) }
    await expect(drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps))).rejects.toBe(primary)
    expect([...output]).toEqual([0, 0, 0, 0])
    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('derives NTSC timestamps from each integer frame without accumulation', async () => {
    const h = makeHarness()

    await drain(
      exportTimeline(
        makeDoc(3, { num: 30_000, den: 1_001 }),
        SETTINGS,
        h.media,
        h.deps,
      ),
    )

    const frameDuration = 1_001 / 30_000
    expect(h.addFrame.mock.calls).toEqual([
      [0, frameDuration],
      [1_001 / 30_000, frameDuration],
      [2_002 / 30_000, frameDuration],
    ])
  })

  test('does not open the next frame until encoder backpressure settles', async () => {
    const firstAdd = deferredVoid()
    const h = makeHarness({
      addFrame: async (_timestampSec, _durationSec, index) => {
        if (index === 0) await firstAdd.promise
      },
    })
    const generator = exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps)

    await expect(generator.next()).resolves.toEqual({ value: 0, done: false })
    const firstProgress = generator.next()
    await vi.waitFor(() => expect(h.addFrame).toHaveBeenCalledOnce())

    expect(h.openFrame).toHaveBeenCalledOnce()
    expect(h.openFrame).toHaveBeenCalledWith(0)

    firstAdd.resolve()
    await expect(firstProgress).resolves.toEqual({ value: 1 / 3, done: false })

    await expect(generator.next()).resolves.toEqual({
      value: 2 / 3,
      done: false,
    })
    expect(h.openFrame.mock.calls.map(([frame]) => frame)).toEqual([0, 1])

    await generator.return(undefined)
  })
})

describe('exportTimeline validation', () => {
  test.each([0, -1, 1.5, Number.NaN])(
    'rejects invalid video bitrate %s before creating a sink',
    async (videoBitrate) => {
      const h = makeHarness()
      const settings: ExportSettings = { ...SETTINGS, videoBitrate }
      const generator = exportTimeline(makeDoc(1), settings, h.media, h.deps)

      await expect(generator.next()).rejects.toThrow(
        'Export video bitrate',
      )
      expect(h.createVideoSink).not.toHaveBeenCalled()
      expect(h.openFrame).not.toHaveBeenCalled()
      expect(h.closeMedia).toHaveBeenCalledOnce()
    },
  )

  test('rejects unsupported runtime format and codec values', async () => {
    const invalidSettings = [
      { ...SETTINGS, container: 'webm' } as unknown as ExportSettings,
      { ...SETTINGS, videoCodec: 'vp9' } as unknown as ExportSettings,
    ]

    for (const settings of invalidSettings) {
      const h = makeHarness()
      const generator = exportTimeline(makeDoc(1), settings, h.media, h.deps)

      await expect(generator.next()).rejects.toThrow('Unsupported export codec pair')
      expect(h.createVideoSink).not.toHaveBeenCalled()
      expect(h.closeMedia).toHaveBeenCalledOnce()
    }
  })

  test('rejects an empty timeline before yielding or creating resources', async () => {
    const h = makeHarness()
    const generator = exportTimeline(makeDoc(0), SETTINGS, h.media, h.deps)

    await expect(generator.next()).rejects.toThrow(
      'Cannot export an empty or invalid timeline',
    )
    expect(h.createVideoSink).not.toHaveBeenCalled()
    expect(h.openFrame).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('rejects a billion-frame caption extent before creating export resources', async () => {
    const h = makeHarness()
    const doc = makeDoc(1)
    doc.captionTracks = [{
      id: 'captions',
      name: 'Captions',
      language: 'en',
      role: 'captions',
      stylePreset: 'classic',
      hidden: false,
      items: [{
        id: 'far-future',
        range: { startFrame: 999_999_999, durationFrames: 1 },
        text: 'Still here',
      }],
    }]
    const generator = exportTimeline(doc, SETTINGS, h.media, h.deps)

    await expect(generator.next()).rejects.toThrow('frame limit')
    expect(h.createVideoSink).not.toHaveBeenCalled()
    expect(h.openFrame).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('rejects invalid frame timing before creating a sink', async () => {
    const h = makeHarness()
    const generator = exportTimeline(
      makeDoc(1, { num: 0, den: 1 }),
      SETTINGS,
      h.media,
      h.deps,
    )

    await expect(generator.next()).rejects.toThrow('Invalid FrameRate 0/1')
    expect(h.createVideoSink).not.toHaveBeenCalled()
    expect(h.openFrame).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })
})

describe('exportTimeline ownership and failures', () => {
  test('preserves a frame-source failure softened into missing by the compositor', async () => {
    const sourceFailure = new MediaAssetRuntimeError('asset-a', {
      surface: 'export',
      trackKind: null,
      reason: 'decode-failed',
      detail: 'Export could not decode the image source.',
    })
    const h = makeHarness({
      getFrame: async () => {
        throw sourceFailure
      },
      composite: async (_frame, source) => {
        const image = await source.getFrame('asset-a', 0).catch(() => null)
        return {
          drawn: image ? ['clip-a'] : [],
          missing: image ? [] : ['clip-a'],
        }
      },
    })

    await expect(
      drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)),
    ).rejects.toBe(sourceFailure)

    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test.each(['dip-to-white', 'dip-to-black'] as const)('rejects a failed solid-only midpoint for %s before encoding', async (type) => {
    const doc = makeDoc(3)
    const lane = doc.tracks[0]
    lane.clips.push({ ...makeClip(3), id: 'clip-b', timelineRange: { startFrame: 3, durationFrames: 3 } })
    lane.transitions = [{ id: 'dip', type, fromClipId: 'clip-a', toClipId: 'clip-b', durationFrames: 3,
      audio: { enabled: false, curve: 'linear' } }]
    const plan = createVideoCompositionPlanner(doc, new Map([['asset-a', {
      video: { status: 'exact' as const, firstTimestampUs: 0, endTimestampUs: 1_000_000 }, audio: null,
    }]])).planFrame(3)
    expect(plan.items[0]).toMatchObject({ kind: 'crossfade', requests: [{ weight: 0 }, { weight: 0 }] })
    const h = makeHarness()
    const getFrame = vi.fn(async () => null)
    h.openFrame.mockImplementationOnce(async (frame) => ({ plan, getFrame, close: () => h.leaseClose(frame) }))
    Object.assign(h.sink.ctx, { save: vi.fn(), restore: vi.fn(), fillRect: vi.fn() })
    const cause = new Error('scratch allocation failed')
    h.sink.transitionSurfaceProvider = { get: () => { throw cause } }
    const deps = { ...h.deps, composite: compositeFrame, range: { startFrame: 3, endFrame: 4 } }
    await expect(drain(exportTimeline(doc, SETTINGS, h.media, deps)))
      .rejects.toMatchObject({ name: 'TransitionCompositionError', cause })
    expect(getFrame).not.toHaveBeenCalled()
    expect(h.leaseClose).toHaveBeenCalledExactlyOnceWith(3)
    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('missing source media is fatal and cancels the sink', async () => {
    const h = makeHarness({
      composite: async () => ({
        drawn: [],
        missing: ['clip-a', 'clip-b'],
      }),
    })

    await expect(
      drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)),
    ).rejects.toThrow('Missing source media for clips: clip-a, clip-b')

    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('does not replace mid-export failures with a successful partial', async () => {
    const partial: ExportResult = {
      destination: 'download',
      kind: 'image-sequence',
      buffer: Uint8Array.from([1]).buffer,
      mimeType: 'application/zip',
      fileExtension: 'zip',
      label: 'Partial PNG image sequence',
      completion: 'partial',
      writtenFrames: 1,
      expectedFrames: 2,
    }
    const h = makeHarness({
      composite: async (frame) => (
        frame === 1
          ? { drawn: [], missing: ['clip-a'] }
          : { drawn: ['clip-a'], missing: [] }
      ),
    })
    const commitPartial = vi.fn(async () => partial)
    h.sink.preservePartialOnFailure = true
    h.sink.commitPartial = commitPartial

    await expect(
      drain(exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps)),
    ).rejects.toThrow('Missing source media for clips: clip-a')

    expect(h.addFrame).toHaveBeenCalledOnce()
    expect(commitPartial).not.toHaveBeenCalled()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('quota with preservePartialOnFailure surfaces the partial archive', async () => {
    const partial: ExportResult = {
      destination: 'download',
      kind: 'image-sequence',
      buffer: Uint8Array.from([1]).buffer,
      mimeType: 'application/zip',
      fileExtension: 'zip',
      label: 'Partial PNG image sequence',
      completion: 'partial',
      writtenFrames: 1,
      expectedFrames: 2,
    }
    const h = makeHarness({
      addFrame: async (_timestamp, _duration, index) => {
        if (index === 1) {
          const quota = new Error('Storage exhausted after 1 of 2 PNG frames.')
          quota.name = 'QuotaExceededError'
          throw quota
        }
      },
    })
    const commitPartial = vi.fn(async () => partial)
    h.sink.preservePartialOnFailure = true
    h.sink.commitPartial = commitPartial

    const completed = await drain(exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps))
    expect(completed.result).toBe(partial)
    expect(commitPartial).toHaveBeenCalledOnce()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('preserves a composite failure over lease and export cleanup failures', async () => {
    const primary = new Error('composite failed')
    const h = makeHarness({
      composite: async () => {
        throw primary
      },
      closeLease: async () => {
        throw new Error('lease close failed')
      },
      cancel: async () => {
        throw new Error('cancel failed')
      },
      closeMedia: async () => {
        throw new Error('media close failed')
      },
    })

    await expect(
      drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)),
    ).rejects.toBe(primary)

    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('surfaces a lease-close failure when compositing succeeded', async () => {
    const leaseError = new Error('lease close failed')
    const h = makeHarness({
      closeLease: async () => {
        throw leaseError
      },
    })

    await expect(
      drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)),
    ).rejects.toBe(leaseError)

    expect(h.addFrame).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('cancels after an encoder failure without reopening or leaking the lease', async () => {
    const addError = new Error('encoder failed')
    const h = makeHarness({
      addFrame: async () => {
        throw addError
      },
    })

    await expect(
      drain(exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps)),
    ).rejects.toBe(addError)

    expect(h.openFrame).toHaveBeenCalledOnce()
    expect(h.leaseClose).toHaveBeenCalledOnce()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('cancels after finalization fails', async () => {
    const finalizeError = new Error('finalize failed')
    const h = makeHarness({
      finalize: async () => {
        throw finalizeError
      },
    })

    await expect(
      drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)),
    ).rejects.toBe(finalizeError)

    expect(h.finalize).toHaveBeenCalledOnce()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('preserves sink-creation failure over media cleanup failure', async () => {
    const createError = new Error('sink creation failed')
    const h = makeHarness({
      createSinkError: createError,
      closeMedia: async () => {
        throw new Error('media close failed')
      },
    })

    await expect(
      drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)),
    ).rejects.toBe(createError)

    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('early return cancels a created sink and closes media', async () => {
    const h = makeHarness()
    const generator = exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps)

    await expect(generator.next()).resolves.toEqual({ value: 0, done: false })
    await expect(generator.next()).resolves.toEqual({
      value: 1 / 3,
      done: false,
    })
    await expect(generator.return(undefined)).resolves.toEqual({
      value: undefined,
      done: true,
    })

    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('early return can surface a committed partial archive', async () => {
    const partial: ExportResult = {
      destination: 'download',
      kind: 'image-sequence',
      buffer: Uint8Array.from([1]).buffer,
      mimeType: 'application/zip',
      fileExtension: 'zip',
      label: 'Partial PNG image sequence',
      completion: 'partial',
      writtenFrames: 1,
      expectedFrames: 2,
    }
    const h = makeHarness()
    const commitPartial = vi.fn(async () => partial)
    h.sink.commitPartial = commitPartial
    const generator = exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps)

    await expect(generator.next()).resolves.toEqual({ value: 0, done: false })
    await expect(generator.next()).resolves.toEqual({
      value: 1 / 3,
      done: false,
    })
    await expect(generator.return(undefined)).resolves.toEqual({
      value: partial,
      done: true,
    })

    expect(commitPartial).toHaveBeenCalledOnce()
    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('early return at initial progress closes media without creating a sink', async () => {
    const h = makeHarness()
    const generator = exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)

    await expect(generator.next()).resolves.toEqual({ value: 0, done: false })
    await generator.return(undefined)

    expect(h.createVideoSink).not.toHaveBeenCalled()
    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('early-return cleanup surfaces the first cleanup error', async () => {
    const cancelError = new Error('cancel failed')
    const h = makeHarness({
      cancel: async () => {
        throw cancelError
      },
      closeMedia: async () => {
        throw new Error('media close failed')
      },
    })
    const generator = exportTimeline(makeDoc(2), SETTINGS, h.media, h.deps)

    await generator.next()
    await generator.next()
    await expect(generator.return(undefined)).rejects.toBe(cancelError)

    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('media cleanup completes before the sink can commit its result', async () => {
    const mediaError = new Error('media close failed')
    const h = makeHarness({
      closeMedia: async () => {
        throw mediaError
      },
    })
    const generator = exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)

    await expect(generator.next()).resolves.toEqual({ value: 0, done: false })
    await expect(generator.next()).resolves.toEqual({
      value: 1 / 2,
      done: false,
    })
    await expect(generator.next()).rejects.toBe(mediaError)

    expect(h.finalize).not.toHaveBeenCalled()
    expect(h.cancel).toHaveBeenCalledOnce()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('surfaces an output-integrity cleanup failure over an outer operation', async () => {
    const primary = new Error('composite failed')
    const integrity = new ExportCleanupIntegrityError(
      'selected file may be incomplete',
    )
    const cancel = vi.fn(async (reason?: unknown) => {
      expect(reason).toBe(primary)
      throw integrity
    })
    const h = makeHarness({
      composite: async () => {
        throw primary
      },
      cancel,
    })

    await expect(
      drain(exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)),
    ).rejects.toBe(integrity)

    expect(cancel).toHaveBeenCalledWith(primary)
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })

  test('returns completion without a cancellable post-commit progress yield', async () => {
    const h = makeHarness()
    const generator = exportTimeline(makeDoc(1), SETTINGS, h.media, h.deps)

    await expect(generator.next()).resolves.toEqual({ value: 0, done: false })
    await expect(generator.next()).resolves.toEqual({
      value: 1 / 2,
      done: false,
    })
    await expect(generator.next()).resolves.toEqual({
      value: RESULT,
      done: true,
    })
    await expect(generator.return(undefined)).resolves.toEqual({
      value: undefined,
      done: true,
    })

    expect(h.finalize).toHaveBeenCalledOnce()
    expect(h.cancel).not.toHaveBeenCalled()
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })
})

describe('Issue 203 absolute range scheduling', () => {
  test('pre-rolls without drawing then emits only selected absolute frames at zero-based timestamps', async () => {
    const h=makeHarness(); const preroll=vi.fn(async()=>{})
    h.sink.prerollFrame=preroll
    await drain(exportTimeline(makeDoc(8),SETTINGS,h.media,{...h.deps,range:{startFrame:5,endFrame:7}}))
    expect(preroll).toHaveBeenCalledTimes(5)
    expect(h.openFrame.mock.calls.map(([frame])=>frame)).toEqual([5,6])
    expect(h.addFrame.mock.calls).toEqual([[0,1/30],[1/30,1/30]])
    expect(h.closeMedia).toHaveBeenCalledOnce()
  })
  test('cancelling during pre-roll closes the sink and media without an output frame',async()=>{
    const h=makeHarness();h.sink.prerollFrame=vi.fn(async()=>{})
    const run=exportTimeline(makeDoc(8),SETTINGS,h.media,{...h.deps,range:{startFrame:5,endFrame:7}})
    await run.next();await run.next();await run.return(undefined)
    expect(h.openFrame).not.toHaveBeenCalled();expect(h.cancel).toHaveBeenCalledOnce();expect(h.closeMedia).toHaveBeenCalledOnce()
  })
})
