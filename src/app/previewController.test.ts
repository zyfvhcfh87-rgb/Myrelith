/**
 * Composition-root tests for the preview pipeline. Imported media is already
 * analyzed before it reaches mediaStore, so this controller keeps connected
 * videos warm and forwards each document-referenced still to the worker once.
 */

import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'
import type { LocalDecoderBudget } from '../codecs/mediaCodecFallbacks'
import type { PortableAssetDescriptor } from '../domain/projectFile'
import type { SourceBoundsCatalog } from '../domain/crossfadePlan'
import type { ProxyCacheEntry } from '../domain/proxyCache'
import {
  createProjectVideoCompositionPlanner,
} from '../domain/projectVideoCompositionPlan'
import {
  createVideoCompositionPlanner,
  type VideoCompositionPlan,
} from '../domain/videoCompositionPlan'
import {
  createPluginVideoEffectContributionSnapshot,
  type PluginVideoEffectContributionSnapshot,
} from '../domain/pluginVideoEffectStagePlan'
import type {
  PresentationProfile,
  PresentationViewport,
} from '../domain/presentationProfile'
import type {
  Clip,
  FrameRate,
  MediaAsset,
  SequenceInstance,
  TimelineDoc,
  Track,
} from '../domain/schema'
import { defaultTextProps } from '../domain/textOverlay'
import { analyzeVideoScopes } from '../domain/videoScopes'
import { defaultClipVisualSettings } from '../domain/clipInspector'
import {
  createChromaKeyEffect,
  createColorAdjustEffect,
  createMaskEffect,
} from '../domain/effectStack'
import {
  RenderAssetOpenError,
  type RenderFrameResult,
} from '../engine/render-bridge'
import { useDocumentStore } from '../state/documentStore'
import { useMediaStore } from '../state/mediaStore'
import { useProxyStore, type ProxyAssetState } from '../state/proxyStore'
import { usePreviewStatusStore } from '../state/previewStatusStore'
import { usePreviewQualityStore } from '../state/previewQualityStore'
import { useTransportStore } from '../state/transportStore'
import { useVideoScopesStore } from '../state/videoScopesStore'
import type {
  PluginEffectBridgeHandler,
  PluginEffectBridgeHandlerRequest,
} from '../workers/plugin-effect-bridge-protocol'
import type {
  RenderMode,
  RenderWorkerCapabilities,
} from '../workers/render-protocol'
import { resetMediaCompatibilityController } from './mediaCompatibilityController'
import { mediaResourceAdmission } from './mediaResourceAdmission'
import {
  createPreviewEffectStatusIndex,
  projectIndexedPreviewEffectStatuses,
  refreshAnimatedPreviewEffectStatuses,
} from './previewEffectStatus'
import type {
  BridgeLike,
  PreviewDeps,
  PreviewPluginBinding,
} from './previewController'
import {
  drainPreviewPlayback,
  disposePreview,
  documentWithClipVisualPreview,
  documentWithTextOverlayPreview,
  initPreview,
  renderPreviewFrameForDevBenchmark,
  setPreviewPluginBinding,
  setPreviewViewport,
  setVideoScopesEnabled,
  subscribePreviewRenderCompletions,
  subscribePreviewRenderDiagnostics,
} from './previewController'

const F60: FrameRate = { num: 60, den: 1 }

class FakeBridge implements BridgeLike {
  onWorkerError: ((message: string) => void) | null = null
  onAssetError: ((
    assetId: string,
    runtimeToken: object,
    trackKind: 'video' | null,
    message: string,
  ) => void) | null = null
  onAssetReady: ((assetId: string) => void) | null = null
  onRendererCapabilities: ((capabilities: RenderWorkerCapabilities) => void) | null = null
  onVideoScopes: BridgeLike['onVideoScopes'] = null
  docs: TimelineDoc[] = []
  catalogs: SourceBoundsCatalog[] = []
  profiles: PresentationProfile[] = []
  opened: Array<{
    assetId: string
    blob: Blob
    budget: LocalDecoderBudget
    runtimeToken: object
  }> = []
  openedImages: Array<{
    assetId: string
    blob: Blob
    runtimeToken: object
  }> = []
  released: string[] = []
  rendered: Array<{ frame: number; mode: RenderMode }> = []
  renderPlans: VideoCompositionPlan[] = []
  videoScopes: Array<{ enabled: boolean; generation: number }> = []
  disposed = false
  openImpl: (
    assetId: string,
    blob: Blob,
    budget: LocalDecoderBudget,
    runtimeToken: object,
  ) => Promise<void> = async () => {}
  openImageImpl: (
    assetId: string,
    blob: Blob,
    runtimeToken: object,
  ) => Promise<void> = async () => {}
  renderImpl: (
    plan: VideoCompositionPlan,
    mode: RenderMode,
  ) => Promise<RenderFrameResult> = async () => ({
    status: 'drawn',
    drawnClipIds: [],
    missingClipIds: [],
    renderMs: 1,
  })
  disposeImpl: () => void | Promise<void> = () => {}

  setDoc(doc: TimelineDoc): void {
    this.docs.push(doc)
  }

  setPresentationProfile(profile: PresentationProfile): void {
    this.profiles.push(profile)
  }

  async openAsset(
    assetId: string,
    blob: Blob,
    budget: LocalDecoderBudget,
    runtimeToken: object,
  ): Promise<void> {
    this.opened.push({ assetId, blob, budget, runtimeToken })
    await this.openImpl(assetId, blob, budget, runtimeToken)
    this.onAssetReady?.(assetId)
  }

  async openImage(
    assetId: string,
    blob: Blob,
    runtimeToken: object,
  ): Promise<void> {
    this.openedImages.push({ assetId, blob, runtimeToken })
    await this.openImageImpl(assetId, blob, runtimeToken)
    this.onAssetReady?.(assetId)
  }

  releaseAsset(assetId: string): void {
    this.released.push(assetId)
  }

  async renderFrame(plan: VideoCompositionPlan, mode: RenderMode): Promise<RenderFrameResult> {
    this.rendered.push({ frame: plan.frame, mode })
    this.renderPlans.push(plan)
    return this.renderImpl(plan, mode)
  }

  setVideoScopesEnabled(enabled: boolean, generation: number): void {
    this.videoScopes.push({ enabled, generation })
  }

  dispose(): void | Promise<void> {
    this.disposed = true
    return this.disposeImpl()
  }
}

function makeDeps() {
  const bridge = new FakeBridge()
  const blob = new Blob(['x'], { type: 'video/mp4' })
  let pluginEffectHandler: PluginEffectBridgeHandler | null = null
  const deps: PreviewDeps = {
    createBridge: (handler) => {
      pluginEffectHandler = handler
      return bridge
    },
    createVisualPlanner: (doc, catalog, pluginContributions) => {
      bridge.catalogs.push(new Map(catalog))
      return createVideoCompositionPlanner(doc, catalog, pluginContributions)
    },
    transferCanvas: () => ({}) as OffscreenCanvas,
    init: vi.fn(),
    fetchBlob: vi.fn(async () => blob),
    now: vi.fn(() => performance.now()),
    afterPresentationBoundary: vi.fn(async () => performance.now()),
  }
  return {
    deps,
    bridge,
    blob,
    getPluginEffectHandler: () => pluginEffectHandler,
  }
}

function pluginSnapshot(catalogGeneration: number): PluginVideoEffectContributionSnapshot {
  return createPluginVideoEffectContributionSnapshot(catalogGeneration, [])
}

function makePluginBinding(initial = pluginSnapshot(1)) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const historicalListeners = new Set<() => void>()
  const handler: PluginEffectBridgeHandler = Object.freeze({
    apply: vi.fn(async () => Object.freeze({ status: 'bypassed' as const })),
  })
  const binding: PreviewPluginBinding = Object.freeze({
    getContributionSnapshot: () => snapshot,
    getEffectBridgeHandler: () => handler,
    subscribe(listener: () => void) {
      listeners.add(listener)
      historicalListeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  return {
    binding,
    handler,
    publish(next: PluginVideoEffectContributionSnapshot) {
      snapshot = next
      for (const listener of listeners) listener()
    },
    publishLate(next: PluginVideoEffectContributionSnapshot) {
      snapshot = next
      for (const listener of historicalListeners) listener()
    },
    listenerCount: () => listeners.size,
  }
}

let assetCounter = 0

function makeAsset(overrides: Partial<MediaAsset> = {}): MediaAsset {
  const id = overrides.id ?? `asset-${++assetCounter}`
  return {
    id,
    fileName: `${id}.mp4`,
    mimeType: 'video/mp4',
    size: 1,
    lastModified: 1,
    objectUrl: `blob:${id}`,
    kind: 'video',
    durationFrames: 120,
    durationMicroseconds: 2_000_000,
    sourceBounds: {
      video: { status: 'exact', firstTimestampUs: 0, endTimestampUs: 2_000_000 },
      audio: { status: 'exact', firstTimestampUs: 0, endTimestampUs: 2_000_000 },
    },
    frameRate: F60,
    width: 1920,
    height: 1080,
    hasAudio: true,
    audioSampleRate: 48_000,
    audioChannels: 2,
    decoderConfigB64: '{"codec":"avc1.64042a"}',
    ...overrides,
  }
}

function makeImageAsset(overrides: Partial<MediaAsset> = {}): MediaAsset {
  const id = overrides.id ?? `image-${++assetCounter}`
  return makeAsset({
    id,
    fileName: `${id}.png`,
    mimeType: 'image/png',
    objectUrl: `blob:${id}`,
    kind: 'image',
    durationFrames: 300,
    durationMicroseconds: 5_000_000,
    sourceBounds: { video: null, audio: null },
    frameRate: null,
    width: 640,
    height: 360,
    hasAudio: false,
    audioSampleRate: null,
    audioChannels: null,
    decoderConfigB64: null,
    ...overrides,
  })
}

function seedAsset(overrides: Partial<MediaAsset> = {}): MediaAsset {
  const asset = makeAsset(overrides)
  expect(useMediaStore.getState().addAsset(asset)).toBe(true)
  return asset
}

function seedImageAsset(overrides: Partial<MediaAsset> = {}): MediaAsset {
  const asset = makeImageAsset(overrides)
  expect(useMediaStore.getState().addAsset(asset)).toBe(true)
  return asset
}

function descriptorFrom(asset: MediaAsset): PortableAssetDescriptor {
  return {
    id: asset.id,
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    size: asset.size,
    lastModified: asset.lastModified,
    kind: asset.kind,
    durationMicroseconds: asset.durationMicroseconds,
    sourceBounds: asset.sourceBounds,
    nativeFrameRate: asset.frameRate,
    width: asset.width,
    height: asset.height,
    hasAudio: asset.hasAudio,
    audioSampleRate: asset.audioSampleRate,
    audioChannels: asset.audioChannels,
  }
}

function makeClip(id: string, assetId: string): Clip {
  return {
    id,
    assetId,
    name: id,
    sourceMode: 'timed',
    sourceRange: { startFrame: 0, durationFrames: 30 },
    timelineRange: { startFrame: 0, durationFrames: 30 },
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

function makeStillClip(id: string, assetId: string): Clip {
  return {
    ...makeClip(id, assetId),
    sourceMode: 'still',
    sourceRange: { startFrame: 0, durationFrames: 1 },
  }
}

function makeVideoDoc(assetIds: readonly string[]): TimelineDoc {
  const tracks: Track[] = assetIds.map((assetId, index) => ({
    id: `track-${index}`,
    kind: 'video',
    name: `V${index + 1}`,
    clips: [makeClip(`clip-${index}`, assetId)],
    transitions: [],
    hidden: false,
    muted: false,
    solo: false,
    locked: false,
  }))
  return { ...initialDoc, tracks }
}

function makeStillDoc(assetIds: readonly string[]): TimelineDoc {
  const tracks: Track[] = assetIds.map((assetId, index) => ({
    id: `track-${index}`,
    kind: 'video',
    name: `V${index + 1}`,
    clips: [makeStillClip(`clip-${index}`, assetId)],
    transitions: [],
    hidden: false,
    muted: false,
    solo: false,
    locked: false,
  }))
  return { ...initialDoc, tracks }
}

function makeImageBackedTextDoc(assetId: string): TimelineDoc {
  const textClip: Clip = {
    ...makeClip('text-clip', assetId),
    text: {
      ...defaultTextProps(initialDoc.width, initialDoc.height),
      content: 'A title',
      fontFamily: 'sans-serif',
      fontSizePx: 48,
      color: '#ffffff',
      align: 'center',
      bold: false,
      italic: false,
    },
  }
  return {
    ...initialDoc,
    tracks: [{
      id: 'track-text',
      kind: 'video',
      name: 'V1',
      clips: [textClip],
      transitions: [],
      hidden: false,
      muted: false,
      solo: false,
      locked: false,
    }],
  }
}

const canvasEl = () => document.createElement('canvas')
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const initialDoc = useDocumentStore.getState().doc

beforeEach(() => {
  assetCounter = 0
  resetMediaCompatibilityController()
  URL.revokeObjectURL = vi.fn() as typeof URL.revokeObjectURL
  useDocumentStore.getState().setDoc(initialDoc)
  useTransportStore.setState({
    playheadFrame: 0,
    isPlaying: false,
    isScrubbing: false,
    zoom: 1,
    inOut: null,
    dragPreview: null,
    textOverlayPreview: null,
    clipVisualPreview: null,
  })
  useMediaStore.setState({
    descriptors: new Map(),
    assets: new Map(),
    visuals: new Map(),
    compatibility: new Map(),
  })
  usePreviewStatusStore.getState().resetPreviewStatus()
  usePreviewQualityStore.setState({ qualityMode: 'auto' })
  useVideoScopesStore.getState().reset()
  setPreviewPluginBinding(null)
})

afterEach(async () => {
  setPreviewPluginBinding(null)
  await disposePreview()
})

describe('previewController', () => {
  test('reserves bus memory before dispatch without admitting monitors during initialization', async () => {
    const original = mediaResourceAdmission.snapshot()
    const effect = createColorAdjustEffect('master-bus'); effect.params.exposure = -1
    useDocumentStore.getState().setDoc({ ...initialDoc, masterVideoEffects: [effect] })
    const { deps, bridge } = makeDeps()
    const reservations: ReturnType<typeof mediaResourceAdmission.snapshot>[] = []
    const setDoc = bridge.setDoc.bind(bridge)
    bridge.setDoc = (doc) => { reservations.push(mediaResourceAdmission.snapshot()); setDoc(doc) }
    initPreview(canvasEl(), deps)
    // This color-only bus borrows compositor scratch and owns one RGBA
    // readback; it does not allocate any spatial-effect scratch.
    expect(reservations[0].surfaceBytes).toBeGreaterThanOrEqual(initialDoc.width * initialDoc.height * 4)
    expect(reservations[0].programReady).toBe(false)
    await nextFrame(); await flush()
    expect(mediaResourceAdmission.snapshot().programReady).toBe(true)
    await disposePreview()
    expect(mediaResourceAdmission.snapshot()).toEqual(original)
  })

  test('reserves future held mask scratch before dispatch without creating a decoder', async () => {
    const doc = makeVideoDoc(['mask-reservation'])
    doc.width = 3840; doc.height = 2160
    const mask = createMaskEffect('reserve-mask', 'bezier')
    const small = 'M 0 0 C 0 0 0.25 0 0.25 0 C 0.25 0 0.25 0.25 0.25 0.25 C 0.25 0.25 0 0.25 0 0.25 C 0 0.25 0 0 0 0 Z'
    const large = mask.params.path as string
    mask.params = { ...mask.params, x: 0, y: 0, width: 1, height: 1, feather: 0.05, path: small }
    const clip = doc.tracks[0].clips[0]
    clip.effects = [mask]
    clip.animation = { tracks: [], effectPathTracks: [{ effectId: mask.id, parameter: 'path',
      valueType: 'mask-bezier-path', valueVersion: 1, keyframes: [
        { frame: 0, sourceTimeTicks: 0, value: small, easing: { type: 'hold' } },
        { frame: 15, sourceTimeTicks: 15_000_000, value: large, easing: { type: 'hold' } },
      ] }] }
    useDocumentStore.getState().setDoc(doc)
    const { deps, bridge } = makeDeps()
    const reservations: ReturnType<typeof mediaResourceAdmission.snapshot>[] = []
    const setDoc = bridge.setDoc.bind(bridge)
    bridge.setDoc = (value) => { reservations.push(mediaResourceAdmission.snapshot()); setDoc(value) }
    initPreview(canvasEl(), deps)
    expect(reservations[0].surfaceBytes).toBeGreaterThanOrEqual(3840 * 2160 * 9)
    expect(reservations[0].programReady).toBe(false)
    expect(bridge.opened).toEqual([])
  })

  test('shows the current render failure, ignores a late old draw, and clears on a fresh successful draw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => warn.mockRestore())
    const first = deferred<RenderFrameResult>(), second = deferred<RenderFrameResult>()
    const { deps, bridge } = makeDeps()
    const drawn: RenderFrameResult = { status: 'drawn', drawnClipIds: [], missingClipIds: [], renderMs: 1 }
    bridge.renderImpl = () => first.promise
    initPreview(canvasEl(), deps)
    await nextFrame(); await flush()
    bridge.renderImpl = () => second.promise
    useTransportStore.getState().setPlayheadFrame(1)
    await nextFrame(); await flush()
    second.resolve({ status: 'error', drawnClipIds: [], missingClipIds: [], renderMs: 0,
      message: 'renderFrame failed: VideoEffectStageExecutionError: Pixel work exceeds the 256 MiB limit.' })
    await flush()
    expect(usePreviewStatusStore.getState().renderError).toBe('Pixel work exceeds the 256 MiB limit.')
    first.resolve(drawn); await flush()
    expect(usePreviewStatusStore.getState().renderError).toBe('Pixel work exceeds the 256 MiB limit.')
    bridge.renderImpl = async () => drawn
    useTransportStore.getState().setPlayheadFrame(2)
    await nextFrame(); await flush()
    expect(usePreviewStatusStore.getState().renderError).toBeNull()
    usePreviewStatusStore.getState().setRenderError('Old failure')
    await disposePreview()
    expect(usePreviewStatusStore.getState().renderError).toBeNull()
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[previewController] render failed:',
      'renderFrame failed: VideoEffectStageExecutionError: Pixel work exceeds the 256 MiB limit.',
    )
  })

  test('drains playback lanes before a queued paused repaint can run', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    await flush()

    const transport = useTransportStore.getState()
    transport.setIsPlaying(true)
    await nextFrame()
    await flush()
    expect(bridge.rendered.at(-1)).toEqual({ frame: 0, mode: 'playback' })

    const renderGate = deferred<RenderFrameResult>()
    bridge.rendered.length = 0
    bridge.renderImpl = () => renderGate.promise
    transport.setIsPlaying(false)
    const draining = drainPreviewPlayback()
    let settled = false
    void draining.then(() => { settled = true })
    await Promise.resolve()

    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
    expect(settled).toBe(false)

    renderGate.resolve({
      status: 'drawn',
      drawnClipIds: [],
      missingClipIds: [],
      renderMs: 1,
    })
    await draining
    await nextFrame()

    expect(settled).toBe(true)
    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('routes the stable bridge handler through the current app-owned binding', async () => {
    const { deps, getPluginEffectHandler } = makeDeps()
    initPreview(canvasEl(), deps)
    const bridgeHandler = getPluginEffectHandler()
    expect(bridgeHandler).not.toBeNull()
    const request = Object.freeze({}) as PluginEffectBridgeHandlerRequest
    const signal = new AbortController().signal

    await expect(bridgeHandler!.apply(request, signal)).resolves.toEqual({
      status: 'bypassed',
    })

    const plugin = makePluginBinding()
    setPreviewPluginBinding(plugin.binding)
    await expect(bridgeHandler!.apply(request, signal)).resolves.toEqual({
      status: 'bypassed',
    })
    expect(plugin.handler.apply).toHaveBeenCalledWith(request, signal)
  })

  test('rebuilds once for a new plugin catalog generation and unsubscribes on dispose', async () => {
    const plugin = makePluginBinding(pluginSnapshot(3))
    setPreviewPluginBinding(plugin.binding)
    const { deps, getPluginEffectHandler } = makeDeps()
    const createPlanner = vi.spyOn(deps, 'createVisualPlanner')

    initPreview(canvasEl(), deps)
    expect(plugin.listenerCount()).toBe(1)
    expect(createPlanner).toHaveBeenCalledTimes(1)
    expect(createPlanner.mock.calls[0][2]).toBe(plugin.binding.getContributionSnapshot())

    plugin.publish(pluginSnapshot(3))
    expect(createPlanner).toHaveBeenCalledTimes(1)

    const replacement = pluginSnapshot(4)
    plugin.publish(replacement)
    expect(createPlanner).toHaveBeenCalledTimes(2)
    expect(createPlanner.mock.calls[1][2]).toBe(replacement)

    await disposePreview()
    expect(plugin.listenerCount()).toBe(0)
    plugin.publish(pluginSnapshot(5))
    expect(createPlanner).toHaveBeenCalledTimes(2)

    const request = Object.freeze({}) as PluginEffectBridgeHandlerRequest
    await expect(getPluginEffectHandler()!.apply(
      request,
      new AbortController().signal,
    )).resolves.toEqual({ status: 'bypassed' })
    expect(plugin.handler.apply).not.toHaveBeenCalled()
  })

  test('replaces and clears a live plugin binding while ignoring stale callbacks', () => {
    const first = makePluginBinding(pluginSnapshot(1))
    const replacement = makePluginBinding(pluginSnapshot(2))
    setPreviewPluginBinding(first.binding)
    const { deps } = makeDeps()
    const createPlanner = vi.spyOn(deps, 'createVisualPlanner')

    initPreview(canvasEl(), deps)
    expect(first.listenerCount()).toBe(1)
    expect(createPlanner).toHaveBeenCalledTimes(1)

    setPreviewPluginBinding(replacement.binding)
    expect(first.listenerCount()).toBe(0)
    expect(replacement.listenerCount()).toBe(1)
    expect(createPlanner).toHaveBeenCalledTimes(2)
    expect(createPlanner.mock.calls[1][2]).toBe(
      replacement.binding.getContributionSnapshot(),
    )

    first.publishLate(pluginSnapshot(9))
    expect(createPlanner).toHaveBeenCalledTimes(2)

    setPreviewPluginBinding(null)
    expect(replacement.listenerCount()).toBe(0)
    expect(createPlanner).toHaveBeenCalledTimes(3)
    expect(createPlanner.mock.calls[2][2]).toBeUndefined()

    replacement.publishLate(pluginSnapshot(10))
    expect(createPlanner).toHaveBeenCalledTimes(3)
  })

  test('projects an ephemeral text geometry draft without mutating the document', () => {
    const doc = makeImageBackedTextDoc('legacy-image')
    const original = doc.tracks[0].clips[0]
    const preview = documentWithTextOverlayPreview(doc, {
      clipId: original.id,
      transform: { ...original.transform, x: 125 },
      text: { ...original.text!, boxWidthPx: 640 },
    })

    expect(preview).not.toBe(doc)
    expect(preview.tracks[0].clips[0]).toMatchObject({
      transform: { x: 125 },
      text: { boxWidthPx: 640 },
    })
    expect(original.transform.x).toBe(0)
    expect(original.text?.boxWidthPx).not.toBe(640)
    expect(documentWithTextOverlayPreview(doc, null)).toBe(doc)
  })

  test('projects an ephemeral media geometry draft without mutating the document', () => {
    const doc = makeVideoDoc(['visual-asset'])
    const original = doc.tracks[0].clips[0]
    const preview = documentWithClipVisualPreview(doc, {
      clipId: original.id,
      transform: { ...original.transform, x: 125, rotation: 20 },
      visual: {
        ...defaultClipVisualSettings(),
        crop: { left: 0.1, right: 0, top: 0, bottom: 0 },
        flipHorizontal: true,
      },
    })

    expect(preview).not.toBe(doc)
    expect(preview.tracks[0].clips[0]).toMatchObject({
      transform: { x: 125, rotation: 20 },
      visual: { crop: { left: 0.1 }, flipHorizontal: true },
    })
    expect(original.transform).toMatchObject({ x: 0, rotation: 0 })
    expect(original.visual).toBeUndefined()
    expect(documentWithClipVisualPreview(doc, null)).toBe(doc)
  })

  test('forwards visual drafts to the live compositor and restores the committed document', () => {
    const { deps, bridge } = makeDeps()
    const doc = makeVideoDoc(['visual-live'])
    useDocumentStore.getState().setDoc(doc)
    initPreview(canvasEl(), deps)
    const clip = doc.tracks[0].clips[0]

    useTransportStore.getState().setOwnedClipVisualPreview('visual-gesture', {
      clipId: clip.id,
      transform: { ...clip.transform, x: 222 },
      visual: {
        ...defaultClipVisualSettings(),
        crop: { left: 0, right: 0.2, top: 0, bottom: 0 },
      },
    })

    expect(bridge.docs.at(-1)?.tracks[0].clips[0]).toMatchObject({
      transform: { x: 222 },
      visual: { crop: { right: 0.2 } },
    })
    expect(useDocumentStore.getState().doc).toBe(doc)

    useTransportStore.getState().setOwnedClipVisualPreview('visual-gesture', null)
    expect(bridge.docs.at(-1)).toBe(doc)
  })

  test('projects the actual preview renderer effect capability into session state', () => {
    const { deps, bridge } = makeDeps()
    const doc = makeVideoDoc(['graded'])
    const effect = createColorAdjustEffect('fx-preview')
    effect.params.temperature = 0.25
    doc.tracks[0].clips[0].effects = [effect]
    useDocumentStore.getState().setDoc(doc)
    initPreview(canvasEl(), deps)

    expect(usePreviewStatusStore.getState().effectStatuses.get('fx-preview'))
      .toMatchObject({ status: 'unsupported' })
    expect(usePreviewStatusStore.getState().effectStatuses.get('fx-preview')?.detail)
      .toMatch(/still being detected/)

    bridge.onRendererCapabilities?.({ canvasFilter: false, canvasPixelAccess: false })
    expect(usePreviewStatusStore.getState()).toMatchObject({
      rendererCapabilities: { canvasFilter: false },
    })
    expect(usePreviewStatusStore.getState().effectStatuses.get('fx-preview'))
      .toMatchObject({
        label: 'Color adjustment',
        status: 'unsupported',
        detail: 'The Program Monitor preview renderer cannot read and write Canvas pixels; the effect settings are preserved and the effect is bypassed in preview.',
      })

    bridge.onRendererCapabilities?.({ canvasFilter: true, canvasPixelAccess: true })
    expect(usePreviewStatusStore.getState().effectStatuses.get('fx-preview'))
      .toMatchObject({ status: 'ready' })
  })

  test('uses accurate generic preview fallback copy for mask and chroma settings', () => {
    const { deps, bridge } = makeDeps()
    const doc = makeVideoDoc(['pixel-effects'])
    const mask = createMaskEffect('fx-copy-mask', 'ellipse')
    const chroma = createChromaKeyEffect('fx-copy-chroma')
    doc.tracks[0].clips[0].effects = [mask, chroma]
    useDocumentStore.getState().setDoc(doc)
    initPreview(canvasEl(), deps)

    bridge.onRendererCapabilities?.({ canvasFilter: false, canvasPixelAccess: false })
    for (const effectId of [mask.id, chroma.id]) {
      expect(usePreviewStatusStore.getState().effectStatuses.get(effectId))
        .toMatchObject({
          status: 'unsupported',
          detail: 'The Program Monitor preview renderer cannot read and write Canvas pixels; the effect settings are preserved and the effect is bypassed in preview.',
        })
    }
  })

  test('refreshes animated mask capability status at the rendered playhead', async () => {
    const { deps, bridge } = makeDeps()
    const doc = makeVideoDoc(['animated-mask'])
    const effect = createMaskEffect('fx-animated-mask', 'rectangle')
    doc.tracks[0].clips[0].effects = [effect]
    doc.tracks[0].clips[0].animation = {
      tracks: [],
      effectTracks: [{
        effectId: effect.id,
        parameter: 'width',
        keyframes: [
          { frame: 0, value: 1, easing: { type: 'hold' } },
          { frame: 12, value: 0.5, easing: { type: 'hold' } },
        ],
      }],
    }
    useDocumentStore.getState().setDoc(doc)
    initPreview(canvasEl(), deps)
    bridge.onRendererCapabilities?.({ canvasFilter: false, canvasPixelAccess: false })

    expect(usePreviewStatusStore.getState().effectStatuses.get(effect.id))
      .toMatchObject({ status: 'ready' })

    useTransportStore.getState().setPlayheadFrame(12)
    await nextFrame()
    expect(bridge.rendered.at(-1)).toMatchObject({ frame: 12 })
    expect(usePreviewStatusStore.getState().effectStatuses.get(effect.id))
      .toMatchObject({
        status: 'unsupported',
        detail: expect.stringMatching(/cannot read and write Canvas pixels/u),
      })

    bridge.onRendererCapabilities?.({ canvasFilter: true, canvasPixelAccess: true })
    expect(usePreviewStatusStore.getState().effectStatuses.get(effect.id))
      .toMatchObject({ status: 'ready' })
    bridge.onRendererCapabilities?.({ canvasFilter: false, canvasPixelAccess: false })
    expect(usePreviewStatusStore.getState().effectStatuses.get(effect.id))
      .toMatchObject({ status: 'unsupported' })

    useTransportStore.getState().setPlayheadFrame(0)
    await nextFrame()
    expect(bridge.rendered.at(-1)).toMatchObject({ frame: 0 })
    expect(usePreviewStatusStore.getState().effectStatuses.get(effect.id))
      .toMatchObject({ status: 'ready' })
  })

  test('bounds playhead status refresh work to animated-effect clips', () => {
    const doc = makeVideoDoc([])
    const staticClips = Array.from({ length: 5_000 }, (_unused, index) => ({
      ...makeClip(`plain-${index}`, `asset-${index}`),
      timelineRange: { startFrame: index * 30, durationFrames: 30 },
    }))
    const animated = makeClip('animated-owner', 'animated-asset')
    const mask = createMaskEffect('fx-indexed-mask', 'rectangle')
    animated.effects = [mask]
    animated.animation = {
      tracks: [],
      effectTracks: [{
        effectId: mask.id,
        parameter: 'width',
        keyframes: [
          { frame: 0, value: 1, easing: { type: 'hold' } },
          { frame: 12, value: 0.5, easing: { type: 'hold' } },
        ],
      }],
    }
    doc.tracks = [{
      id: 'large-track',
      kind: 'video',
      name: 'Large track',
      clips: [...staticClips, animated],
      transitions: [],
      hidden: false,
      muted: false,
      solo: false,
      locked: false,
    }]

    const index = createPreviewEffectStatusIndex(doc)
    const capabilities = { canvasFilter: false, canvasPixelAccess: false }
    const initial = projectIndexedPreviewEffectStatuses(index, capabilities, 0)
    expect(refreshAnimatedPreviewEffectStatuses(index, capabilities, 0, initial))
      .toBe(initial)
    const work = { clipsResolved: 0 }
    const refreshed = refreshAnimatedPreviewEffectStatuses(
      index,
      capabilities,
      12,
      initial,
      work,
    )

    expect(index.effectClips).toHaveLength(1)
    expect(index.animatedEffectClips).toHaveLength(1)
    expect(work.clipsResolved).toBe(1)
    expect(refreshed.get(mask.id)).toMatchObject({ status: 'unsupported' })
  })

  test('guards scope generations and projects worker analysis into UI state', () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    bridge.onRendererCapabilities?.({ canvasFilter: true, canvasPixelAccess: true })

    expect(setVideoScopesEnabled(true)).toBe(true)
    const enabled = bridge.videoScopes.at(-1)
    expect(enabled).toMatchObject({ enabled: true })
    if (!enabled) throw new Error('scope configuration was not posted')
    expect(useVideoScopesStore.getState()).toMatchObject({
      enabled: true,
      generation: enabled.generation,
      status: 'waiting',
    })

    const analysis = analyzeVideoScopes(
      new Uint8ClampedArray([128, 128, 128, 255]),
      1,
      1,
    )
    bridge.onVideoScopes?.(enabled.generation - 1, 4, 10, analysis)
    expect(useVideoScopesStore.getState().analysis).toBeNull()
    bridge.onVideoScopes?.(enabled.generation, 5, 20, analysis)
    expect(useVideoScopesStore.getState()).toMatchObject({
      status: 'ready',
      frame: 5,
      analyzedAt: 20,
      analysis,
    })

    expect(setVideoScopesEnabled(false)).toBe(true)
    expect(bridge.videoScopes.at(-1)).toMatchObject({ enabled: false })
    expect(useVideoScopesStore.getState()).toMatchObject({
      enabled: false,
      status: 'idle',
      analysis: null,
    })
  })

  test('keeps an unreferenced analyzed video warm without re-demuxing', async () => {
    const { deps, bridge, blob } = makeDeps()
    initPreview(canvasEl(), deps)
    expect(bridge.docs).toEqual([initialDoc])
    expect(bridge.catalogs).toEqual([new Map()])

    const asset = seedAsset({
      id: 'clip',
      fileName: 'clip.mp4',
      objectUrl: 'blob:clip-source',
    })
    await flush()

    expect(deps.fetchBlob).toHaveBeenCalledOnce()
    expect(deps.fetchBlob).toHaveBeenCalledWith(asset.objectUrl)
    expect(bridge.opened).toEqual([{
      assetId: asset.id,
      blob,
      budget: {
        fileBytes: 1,
        durationMicroseconds: 2_000_000,
        width: 1920,
        height: 1080,
        framesPerSecond: 60,
        sampleRate: 48_000,
        channels: 2,
      },
      runtimeToken: expect.objectContaining({
        assetId: asset.id,
        objectUrl: asset.objectUrl,
      }),
    }])
    expect(useMediaStore.getState().assets.get(asset.id)).toBe(asset)
    expect(bridge.catalogs.at(-1)?.get(asset.id)).toEqual(asset.sourceBounds)

    await nextFrame()
    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('every video asset gets its own worker source', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    const one = seedAsset({ id: 'one' })
    const two = seedAsset({ id: 'two' })
    await flush()

    expect(bridge.opened.map((entry) => entry.assetId).sort()).toEqual(
      [one.id, two.id].sort(),
    )
  })

  test('hands a referenced still Blob to the worker exactly once', async () => {
    const { deps, bridge, blob } = makeDeps()
    useDocumentStore.getState().setDoc(makeStillDoc(['still', 'still']))
    initPreview(canvasEl(), deps)
    const image = seedImageAsset({
      id: 'still',
      objectUrl: 'blob:still-source',
    })
    await flush()

    expect(deps.fetchBlob).toHaveBeenCalledOnce()
    expect(deps.fetchBlob).toHaveBeenCalledWith(image.objectUrl)
    expect(bridge.opened).toHaveLength(0)
    expect(bridge.openedImages).toEqual([{
      assetId: image.id,
      blob,
      runtimeToken: expect.objectContaining({
        assetId: image.id,
        objectUrl: image.objectUrl,
      }),
    }])

    seedAsset({ id: 'audio-poke', kind: 'audio', frameRate: null })
    await flush()
    expect(bridge.openedImages).toHaveLength(1)
  })

  test('resolves nested plans and worker resources through the project seam', async () => {
    const { deps, bridge } = makeDeps()
    const image = seedImageAsset({ id: 'nested-still' })
    const child: TimelineDoc = {
      ...initialDoc,
      id: 'nested-child',
      name: 'Nested child',
      tracks: [{
        id: 'nested-child-V1',
        kind: 'video',
        name: 'V1',
        clips: [makeStillClip('nested-child-clip', image.id)],
        sequenceInstances: [],
        adjustments: [],
        transitions: [],
        hidden: false,
        muted: false,
        solo: false,
        locked: false,
      }],
    }
    const instance: SequenceInstance = {
      kind: 'sequence',
      id: 'nested-use',
      name: 'Nested use',
      sequenceId: child.id,
      sourceStartFrame: 0,
      timelineRange: { startFrame: 0, durationFrames: 10 },
    }
    const root: TimelineDoc = {
      ...initialDoc,
      id: 'nested-root',
      name: 'Nested root',
      tracks: [{
        id: 'nested-root-V1',
        kind: 'video',
        name: 'V1',
        clips: [],
        sequenceInstances: [instance],
        adjustments: [],
        transitions: [],
        hidden: false,
        muted: false,
        solo: false,
        locked: false,
      }],
    }
    useDocumentStore.getState().setProject({
      id: 'nested-project',
      name: 'Nested project',
      rootSequenceId: root.id,
      sequences: [root, child],
    })
    deps.createProjectVisualPlanner = (project, sequenceId, catalog, plugins) => {
      bridge.catalogs.push(new Map(catalog))
      return createProjectVideoCompositionPlanner(
        project,
        sequenceId,
        catalog,
        plugins,
      )
    }

    initPreview(canvasEl(), deps)
    await flush()
    await nextFrame()

    expect(bridge.docs[0].tracks.map((track) => track.id)).toEqual([
      'nested-root-V1',
      'nested-child-V1',
    ])
    expect(bridge.openedImages.map((entry) => entry.assetId)).toEqual([image.id])
    expect(bridge.renderPlans.at(-1)?.items.map((item) => item.kind)).toEqual([
      'sequence-background',
      'clip',
    ])
  })

  test('projects nested child effects at mapped time across repeated instances', async () => {
    const { deps, bridge } = makeDeps()
    const image = seedImageAsset({ id: 'nested-effect-still' })
    const effect = createColorAdjustEffect('fx-nested-child')
    const childClip = makeStillClip('nested-effect-clip', image.id)
    const mask = createMaskEffect('fx-nested-mask', 'rectangle')
    childClip.effects = [effect, mask]
    childClip.animation = {
      tracks: [],
      effectTracks: [{
        effectId: mask.id,
        parameter: 'width',
        keyframes: [
          { frame: 0, value: 1, easing: { type: 'hold' } },
          { frame: 5, value: 0.5, easing: { type: 'hold' } },
        ],
      }],
    }
    const child: TimelineDoc = {
      ...initialDoc,
      id: 'nested-effect-child',
      name: 'Nested effect child',
      tracks: [{
        id: 'nested-effect-child-V1',
        kind: 'video',
        name: 'V1',
        clips: [childClip],
        sequenceInstances: [],
        adjustments: [],
        transitions: [],
        hidden: false,
        muted: false,
        solo: false,
        locked: false,
      }],
    }
    const root: TimelineDoc = {
      ...initialDoc,
      id: 'nested-effect-root',
      name: 'Nested effect root',
      tracks: [{
        id: 'nested-effect-root-V1',
        kind: 'video',
        name: 'V1',
        clips: [],
        sequenceInstances: [{
          kind: 'sequence',
          id: 'nested-effect-use',
          name: 'Nested effect use',
          sequenceId: child.id,
          sourceStartFrame: 3,
          timelineRange: { startFrame: 20, durationFrames: 6 },
        }],
        adjustments: [],
        transitions: [],
        hidden: false,
        muted: false,
        solo: false,
        locked: false,
      }],
    }
    root.tracks.push({
      ...root.tracks[0],
      id: 'nested-effect-root-V2',
      sequenceInstances: [{
        ...root.tracks[0].sequenceInstances![0],
        id: 'nested-effect-use-again',
        sourceStartFrame: 0,
      }],
    })
    useDocumentStore.getState().setProject({
      id: 'nested-effect-project',
      name: 'Nested effect project',
      rootSequenceId: root.id,
      sequences: [root, child],
    })
    deps.createProjectVisualPlanner = (project, sequenceId, catalog, plugins) => (
      createProjectVideoCompositionPlanner(project, sequenceId, catalog, plugins)
    )

    initPreview(canvasEl(), deps)
    await flush()
    bridge.onRendererCapabilities?.({ canvasFilter: true, canvasPixelAccess: true })

    expect(usePreviewStatusStore.getState().effectStatuses.get(effect.id))
      .toMatchObject({ status: 'ready' })
    bridge.onRendererCapabilities?.({ canvasFilter: false, canvasPixelAccess: false })
    useTransportStore.getState().setPlayheadFrame(20)
    await nextFrame()
    expect(usePreviewStatusStore.getState().effectStatuses.get(mask.id))
      .toMatchObject({ status: 'ready' })
    useTransportStore.getState().setPlayheadFrame(22)
    await nextFrame()
    expect(usePreviewStatusStore.getState().effectStatuses.get(mask.id))
      .toMatchObject({ status: 'unsupported' })
    // Capability refresh must use the same mapped time as the rendered frame.
    bridge.onRendererCapabilities?.({ canvasFilter: true, canvasPixelAccess: true })
    expect(usePreviewStatusStore.getState().effectStatuses.get(mask.id))
      .toMatchObject({ status: 'ready' })
    bridge.onRendererCapabilities?.({ canvasFilter: false, canvasPixelAccess: false })
    expect(usePreviewStatusStore.getState().effectStatuses.get(mask.id))
      .toMatchObject({ status: 'unsupported' })
    useTransportStore.getState().setPlayheadFrame(20)
    await nextFrame()
    expect(usePreviewStatusStore.getState().effectStatuses.get(mask.id))
      .toMatchObject({ status: 'ready' })
  })

  test('keeps an unreferenced still out of the worker', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)

    seedImageAsset({ id: 'unused-still' })
    await flush()

    expect(deps.fetchBlob).not.toHaveBeenCalled()
    expect(bridge.openedImages).toHaveLength(0)
    expect(bridge.released).toHaveLength(0)
  })

  test('reconciles shared still references on every document change', async () => {
    const { deps, bridge } = makeDeps()
    const image = seedImageAsset({ id: 'shared-still' })
    useDocumentStore.getState().setDoc(makeStillDoc([image.id, image.id]))
    initPreview(canvasEl(), deps)
    await flush()

    expect(bridge.openedImages.map((entry) => entry.assetId)).toEqual([image.id])

    useDocumentStore.getState().setDoc(makeStillDoc([image.id]))
    expect(bridge.released).toEqual([])
    expect(bridge.openedImages).toHaveLength(1)

    useDocumentStore.getState().setDoc(makeStillDoc([]))
    expect(bridge.released).toEqual([image.id])

    useDocumentStore.getState().setDoc(makeStillDoc([image.id]))
    await flush()
    expect(bridge.openedImages.map((entry) => entry.assetId)).toEqual([
      image.id,
      image.id,
    ])
  })

  test('video and still assets keep separate worker-owned sources', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    const video = seedAsset({ id: 'video' })
    const image = seedImageAsset({ id: 'image' })
    useDocumentStore.getState().setDoc(makeStillDoc([image.id]))
    await flush()

    expect(bridge.opened.map((entry) => entry.assetId)).toEqual([video.id])
    expect(bridge.openedImages.map((entry) => entry.assetId)).toEqual([image.id])
  })

  test('does not open an image referenced only by a procedural text clip', async () => {
    const { deps, bridge } = makeDeps()
    const image = seedImageAsset({ id: 'text-backing-image' })
    useDocumentStore.getState().setDoc(makeImageBackedTextDoc(image.id))

    initPreview(canvasEl(), deps)
    await flush()

    expect(deps.fetchBlob).not.toHaveBeenCalled()
    expect(bridge.openedImages).toHaveLength(0)
  })

  test('descriptor-only media is never fetched or opened', async () => {
    const offline = makeAsset({ id: 'offline-only' })
    expect(useMediaStore.getState().replaceAssets(
      [descriptorFrom(offline)],
      [],
    )).toBe(true)
    const { deps, bridge } = makeDeps()

    initPreview(canvasEl(), deps)
    await flush()
    await nextFrame()

    expect(deps.fetchBlob).not.toHaveBeenCalled()
    expect(bridge.opened).toHaveLength(0)
    expect(bridge.openedImages).toHaveLength(0)
  })

  test('publishes only offline video sources visible at the current frame', async () => {
    const offline = makeAsset({ id: 'offline-current-frame' })
    expect(useMediaStore.getState().replaceAssets(
      [descriptorFrom(offline)],
      [],
    )).toBe(true)
    useDocumentStore.getState().setDoc(makeVideoDoc([offline.id]))
    const { deps } = makeDeps()

    initPreview(canvasEl(), deps)
    await nextFrame()

    expect(usePreviewStatusStore.getState().offlineVisualAssetIds)
      .toEqual([offline.id])

    useTransportStore.getState().setPlayheadFrame(30)
    await nextFrame()
    expect(usePreviewStatusStore.getState().offlineVisualAssetIds).toEqual([])
  })

  test('plans each displayed frame once and forwards that exact plan to the bridge', async () => {
    const { deps, bridge } = makeDeps()
    const sentinelPlan: VideoCompositionPlan = Object.freeze({
      frame: 0,
      items: [],
    })
    const planFrame = vi.fn(() => sentinelPlan)
    deps.createVisualPlanner = vi.fn(() => ({ planFrame }))

    initPreview(canvasEl(), deps)
    await nextFrame()
    await flush()

    expect(planFrame).toHaveBeenCalledTimes(1)
    expect(planFrame).toHaveBeenCalledWith(0)
    expect(bridge.renderPlans).toHaveLength(1)
    expect(bridge.renderPlans[0]).toBe(sentinelPlan)
  })

  test('reconnecting the current source clears offline status and repaints', async () => {
    const reconnected = makeAsset({
      id: 'reconnected-current-frame',
      objectUrl: 'blob:reconnected-current-frame',
    })
    expect(useMediaStore.getState().replaceAssets(
      [descriptorFrom(reconnected)],
      [],
    )).toBe(true)
    useDocumentStore.getState().setDoc(makeVideoDoc([reconnected.id]))
    const { deps, bridge, blob } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    expect(usePreviewStatusStore.getState().offlineVisualAssetIds)
      .toEqual([reconnected.id])
    bridge.rendered.length = 0

    expect(useMediaStore.getState().connectAsset(reconnected)).toBe(true)
    await flush()
    await nextFrame()

    expect(deps.fetchBlob).toHaveBeenCalledWith(reconnected.objectUrl)
    expect(bridge.opened).toEqual([{
      assetId: reconnected.id,
      blob,
      budget: expect.objectContaining({
        fileBytes: 1,
        durationMicroseconds: 2_000_000,
        framesPerSecond: 60,
      }),
      runtimeToken: expect.objectContaining({
        assetId: reconnected.id,
        objectUrl: reconnected.objectUrl,
      }),
    }])
    expect(usePreviewStatusStore.getState().offlineVisualAssetIds).toEqual([])
    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('mixed online and offline layers still render the connected composition', async () => {
    const online = makeAsset({
      id: 'mixed-online',
      objectUrl: 'blob:mixed-online',
    })
    const offline = makeAsset({
      id: 'mixed-offline',
      objectUrl: 'blob:mixed-offline-unused',
    })
    expect(useMediaStore.getState().replaceAssets(
      [descriptorFrom(online), descriptorFrom(offline)],
      [online],
    )).toBe(true)
    const document = makeVideoDoc([online.id, offline.id])
    useDocumentStore.getState().setDoc(document)
    const { deps, bridge, blob } = makeDeps()

    initPreview(canvasEl(), deps)
    await flush()
    await nextFrame()

    expect(bridge.docs).toEqual([document])
    expect(deps.fetchBlob).toHaveBeenCalledOnce()
    expect(deps.fetchBlob).toHaveBeenCalledWith(online.objectUrl)
    expect(bridge.opened).toEqual([{
      assetId: online.id,
      blob,
      budget: expect.objectContaining({
        fileBytes: 1,
        durationMicroseconds: 2_000_000,
        framesPerSecond: 60,
      }),
      runtimeToken: expect.objectContaining({
        assetId: online.id,
        objectUrl: online.objectUrl,
      }),
    }])
    expect(usePreviewStatusStore.getState().offlineVisualAssetIds)
      .toEqual([offline.id])
    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('scrubbing renders rAF-coalesced document frames', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    seedAsset()
    await flush()
    await nextFrame()
    bridge.rendered.length = 0

    const transport = useTransportStore.getState()
    transport.setIsScrubbing(true)
    transport.setPlayheadFrame(10)
    transport.setPlayheadFrame(20)
    transport.setPlayheadFrame(30)
    await nextFrame()
    await flush()

    expect(bridge.rendered).toEqual([{ frame: 30, mode: 'seek' }])
  })

  test('Play primes playback mode and rapid ticks keep only the latest frame', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    bridge.rendered.length = 0

    const transport = useTransportStore.getState()
    transport.setIsPlaying(true)
    await nextFrame()
    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'playback' }])

    bridge.rendered.length = 0
    transport.setPlayheadFrame(1)
    transport.setPlayheadFrame(2)
    transport.setPlayheadFrame(3)
    await nextFrame()
    expect(bridge.rendered).toEqual([{ frame: 3, mode: 'playback' }])
  })

  test('Auto lowers a 4K playback surface for the display and returns to Full paused', () => {
    const { deps, bridge } = makeDeps()
    const document4k = { ...initialDoc, width: 3840, height: 2160 }
    useDocumentStore.getState().setDoc(document4k)
    initPreview(canvasEl(), deps)

    const viewport: PresentationViewport = {
      widthCssPx: 800,
      heightCssPx: 450,
      devicePixelRatio: 1,
    }
    setPreviewViewport(viewport)
    useTransportStore.getState().setIsPlaying(true)
    expect(bridge.profiles.at(-1)).toMatchObject({
      qualityMode: 'auto',
      resolvedQuality: 'quarter',
      outputWidth: 960,
      outputHeight: 540,
      reason: 'playing',
    })

    useTransportStore.getState().setIsPlaying(false)
    expect(bridge.profiles.at(-1)).toMatchObject({
      qualityMode: 'auto',
      resolvedQuality: 'full',
      outputWidth: 3840,
      outputHeight: 2160,
      reason: 'paused',
    })
  })

  test('display DPR changes supersede Auto playback resolution', () => {
    const { deps, bridge } = makeDeps()
    useDocumentStore.getState().setDoc({ ...initialDoc, width: 3840, height: 2160 })
    initPreview(canvasEl(), deps)
    useTransportStore.getState().setIsPlaying(true)

    setPreviewViewport({
      widthCssPx: 800,
      heightCssPx: 450,
      devicePixelRatio: 1,
    })
    expect(bridge.profiles.at(-1)?.resolvedQuality).toBe('quarter')

    setPreviewViewport({
      widthCssPx: 800,
      heightCssPx: 450,
      devicePixelRatio: 2,
    })
    expect(bridge.profiles.at(-1)).toMatchObject({
      resolvedQuality: 'half',
      outputWidth: 1920,
      outputHeight: 1080,
    })
  })

  test('reason-only transport changes keep the current worker surfaces', () => {
    const { deps, bridge } = makeDeps()
    useDocumentStore.getState().setDoc({ ...initialDoc, width: 3840, height: 2160 })
    initPreview(canvasEl(), deps)
    setPreviewViewport({
      widthCssPx: 800,
      heightCssPx: 450,
      devicePixelRatio: 1,
    })
    const transport = useTransportStore.getState()
    transport.setIsPlaying(true)
    const profileCount = bridge.profiles.length

    transport.setIsScrubbing(true)
    transport.setIsScrubbing(false)

    expect(bridge.profiles).toHaveLength(profileCount)
    expect(bridge.profiles.at(-1)?.resolvedQuality).toBe('quarter')
  })

  test('manual Quarter remains fixed while paused', () => {
    const { deps, bridge } = makeDeps()
    useDocumentStore.getState().setDoc({ ...initialDoc, width: 3840, height: 2160 })
    initPreview(canvasEl(), deps)

    usePreviewQualityStore.getState().setQualityMode('quarter')
    expect(bridge.profiles.at(-1)).toMatchObject({
      qualityMode: 'quarter',
      resolvedQuality: 'quarter',
      outputWidth: 960,
      outputHeight: 540,
      reason: 'paused',
    })
  })

  test('playback yields to seek during scrub and resumes afterward', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    bridge.rendered.length = 0

    const transport = useTransportStore.getState()
    transport.setIsPlaying(true)
    await nextFrame()
    transport.setIsScrubbing(true)
    await nextFrame()
    transport.setIsScrubbing(false)
    await nextFrame()
    transport.setIsPlaying(false)
    await nextFrame()

    expect(bridge.rendered).toEqual([
      { frame: 0, mode: 'playback' },
      { frame: 0, mode: 'seek' },
      { frame: 0, mode: 'playback' },
      { frame: 0, mode: 'seek' },
    ])
  })

  test('mode is chosen at dispatch so pause wins over queued Play', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    bridge.rendered.length = 0

    const transport = useTransportStore.getState()
    transport.setIsPlaying(true)
    transport.setIsPlaying(false)
    await nextFrame()

    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('a document change reaches the worker and repaints', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    bridge.rendered.length = 0

    const changed = { ...initialDoc, name: 'edited' }
    useDocumentStore.getState().setDoc(changed)

    expect(bridge.docs).toEqual([initialDoc, changed])
    await nextFrame()
    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('a source becoming ready repaints after the initial frame', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    bridge.rendered.length = 0

    bridge.onAssetReady?.('A')
    await nextFrame()

    expect(bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('rebuilds planning only for media and proxy facts Program reads', async () => {
    const { deps } = makeDeps()
    initPreview(canvasEl(), deps)
    const asset = seedAsset({ id: 'clip' })
    await flush()
    const createPlanner = vi.spyOn(deps, 'createVisualPlanner')
    try {
      // Thumbnails and compatibility reports never feed Program planning.
      useMediaStore.setState({ visuals: new Map(), compatibility: new Map() })
      expect(createPlanner).not.toHaveBeenCalled()

      // Generation progress republishes the item once per encoded frame.
      const generating: ProxyAssetState = {
        assetId: asset.id,
        phase: 'generating',
        progress: 0,
        detail: 'Generating proxy… 0%',
        canGenerate: false,
        originalAvailable: true,
        entry: null,
      }
      useProxyStore.getState().setAsset(generating)
      useProxyStore.getState().setAsset({ ...generating, progress: 0.5, detail: 'Generating proxy… 50%' })
      expect(createPlanner).not.toHaveBeenCalled()

      const entry = { cacheKey: 'proxy-clip', durationMicroseconds: 2_000_000 } as ProxyCacheEntry
      const ready: ProxyAssetState = { ...generating, phase: 'ready', progress: 1, entry }
      useProxyStore.getState().setAsset(ready)
      expect(createPlanner).toHaveBeenCalledTimes(1)
      useProxyStore.getState().setAsset({ ...ready, detail: 'Proxy ready' })
      expect(createPlanner).toHaveBeenCalledTimes(1)
      useProxyStore.getState().setAsset({ ...ready, phase: 'error' })
      expect(createPlanner).toHaveBeenCalledTimes(2)
      useProxyStore.getState().removeAsset(asset.id)
      expect(createPlanner).toHaveBeenCalledTimes(3)

      useMediaStore.getState().removeAsset(asset.id)
      expect(createPlanner).toHaveBeenCalledTimes(4)
    } finally {
      useProxyStore.getState().reset()
    }
  })

  test('removing an asset releases its worker source', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    const asset = seedAsset()
    await flush()

    useMediaStore.getState().removeAsset(asset.id)
    expect(bridge.released).toEqual([asset.id])
  })

  test('initPreview is idempotent per canvas', () => {
    const { deps, bridge } = makeDeps()
    const canvas = canvasEl()
    initPreview(canvas, deps)
    initPreview(canvas, deps)
    expect(bridge.disposed).toBe(false)
    expect(vi.mocked(deps.init)).toHaveBeenCalledTimes(1)
  })

  test('a failing transfer closes the partial bridge before releasing admission', async () => {
    const { deps, bridge } = makeDeps()
    const closed = deferred<void>()
    bridge.dispose = vi.fn(() => closed.promise)
    deps.transferCanvas = () => {
      throw new Error('OffscreenCanvas unsupported')
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => initPreview(canvasEl(), deps)).not.toThrow()
    expect(warn).toHaveBeenCalled()
    expect(bridge.dispose).toHaveBeenCalledOnce()
    expect(mediaResourceAdmission.snapshot().blockers).toContain('program')
    closed.resolve(); await flush()
    expect(mediaResourceAdmission.snapshot().blockers).not.toContain('program')
    warn.mockRestore()
  })

  test('audio imports never reach the preview pipeline', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    seedAsset({
      id: 'song',
      fileName: 'song.mp3',
      mimeType: 'audio/mpeg',
      kind: 'audio',
      frameRate: null,
      width: null,
      height: null,
      decoderConfigB64: null,
    })
    await flush()

    expect(deps.fetchBlob).not.toHaveBeenCalled()
    expect(bridge.opened).toHaveLength(0)
  })

  test('a Blob fetch failure disconnects the exact source without implicit retry', async () => {
    const { deps, bridge } = makeDeps()
    let attempts = 0
    deps.fetchBlob = vi.fn(async () => {
      attempts++
      throw new Error('source URL unavailable')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const bad = seedAsset({ id: 'bad', fileName: 'bad.mp4' })
    await flush()

    expect(bridge.opened).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('loading "bad.mp4" failed'),
      'source URL unavailable',
    )
    expect(useMediaStore.getState().assets.has(bad.id)).toBe(false)
    expect(useMediaStore.getState().descriptors.has(bad.id)).toBe(true)
    expect(useMediaStore.getState().compatibility.get(bad.id)).toMatchObject({
      status: 'error',
      report: {
        reason: 'resource-unavailable',
        runtimeFailures: [{
          surface: 'preview',
          trackKind: null,
          reason: 'resource-unavailable',
          detail: 'source URL unavailable',
        }],
      },
    })

    seedAsset({ id: 'poke', kind: 'audio', frameRate: null })
    await flush()
    expect(attempts).toBe(1)
    expect(bridge.opened).toHaveLength(0)
    warn.mockRestore()
  })

  test('a worker open failure disconnects the exact source without implicit retry', async () => {
    const { deps, bridge } = makeDeps()
    let attempts = 0
    bridge.openImpl = async () => {
      attempts++
      throw new Error('worker could not open source')
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const bad = seedAsset({ id: 'bad', fileName: 'bad.mp4' })
    await flush()

    expect(attempts).toBe(1)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('loading "bad.mp4" failed'),
      'worker could not open source',
    )
    expect(useMediaStore.getState().assets.has(bad.id)).toBe(false)
    expect(useMediaStore.getState().compatibility.get(bad.id)).toMatchObject({
      status: 'error',
      report: {
        reason: 'decode-failed',
        runtimeFailures: [{
          surface: 'preview',
          trackKind: 'video',
          reason: 'decode-failed',
          detail: 'worker could not open source',
        }],
      },
    })

    seedAsset({ id: 'poke', kind: 'audio', frameRate: null })
    await flush()
    expect(attempts).toBe(1)
    expect(bridge.opened).toHaveLength(1)
    warn.mockRestore()
  })

  test('a still-image worker failure stays image-scoped and disconnects its source', async () => {
    const { deps, bridge } = makeDeps()
    bridge.openImageImpl = async () => {
      throw new RenderAssetOpenError(
        'worker openImage failed: decoded image exceeded its budget',
        { trackKind: null, reason: 'resource-limit' },
      )
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    useDocumentStore.getState().setDoc(makeStillDoc(['huge-image']))
    initPreview(canvasEl(), deps)
    const bad = seedImageAsset({
      id: 'huge-image',
      fileName: 'huge-image.png',
    })
    await flush()

    expect(bridge.opened).toHaveLength(0)
    expect(bridge.openedImages).toHaveLength(1)
    expect(useMediaStore.getState().assets.has(bad.id)).toBe(false)
    expect(useMediaStore.getState().compatibility.get(bad.id)).toMatchObject({
      status: 'error',
      report: {
        reason: 'resource-limit',
        runtimeFailures: [{
          surface: 'preview',
          trackKind: null,
          reason: 'resource-limit',
          detail: 'worker openImage failed: decoded image exceeded its budget',
        }],
      },
    })
    warn.mockRestore()
  })

  test('a worker Input-construction failure remains file-level', async () => {
    const { deps, bridge } = makeDeps()
    bridge.openImpl = async () => {
      throw new RenderAssetOpenError(
        'worker openAsset failed: Input construction failed',
        { trackKind: null, reason: 'resource-unavailable' },
      )
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const bad = seedAsset({ id: 'source-error', fileName: 'source-error.mp4' })
    await flush()

    expect(useMediaStore.getState().assets.has(bad.id)).toBe(false)
    expect(useMediaStore.getState().compatibility.get(bad.id)).toMatchObject({
      status: 'error',
      report: {
        reason: 'resource-unavailable',
        runtimeFailures: [{
          surface: 'preview',
          trackKind: null,
          reason: 'resource-unavailable',
          detail: 'worker openAsset failed: Input construction failed',
        }],
      },
    })
    warn.mockRestore()
  })

  test('a worker decoder budget rejection remains a video resource limit', async () => {
    const { deps, bridge } = makeDeps()
    bridge.openImpl = async () => {
      throw new RenderAssetOpenError(
        'worker openAsset failed: ProRes budget exceeded',
        { trackKind: 'video', reason: 'resource-limit' },
      )
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const bad = seedAsset({ id: 'large-prores', fileName: 'large.mov' })
    await flush()

    expect(useMediaStore.getState().assets.has(bad.id)).toBe(false)
    expect(useMediaStore.getState().compatibility.get(bad.id)).toMatchObject({
      status: 'error',
      report: {
        reason: 'resource-limit',
        runtimeFailures: [{
          surface: 'preview',
          trackKind: 'video',
          reason: 'resource-limit',
          detail: 'worker openAsset failed: ProRes budget exceeded',
        }],
      },
    })
    warn.mockRestore()
  })

  test('removal during Blob fetch cancels before worker open', async () => {
    const { deps, bridge, blob } = makeDeps()
    const fetched = deferred<Blob>()
    deps.fetchBlob = () => fetched.promise
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const asset = seedAsset({ id: 'gone' })

    useMediaStore.getState().removeAsset(asset.id)
    fetched.resolve(blob)
    await flush()

    expect(bridge.released).toEqual([asset.id])
    expect(bridge.opened).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  test('removal during worker open treats late rejection as cancellation', async () => {
    const { deps, bridge } = makeDeps()
    const opening = deferred<void>()
    bridge.openImpl = () => opening.promise
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const asset = seedAsset({ id: 'gone' })
    await flush()
    expect(bridge.opened).toHaveLength(1)

    useMediaStore.getState().removeAsset(asset.id)
    opening.reject(new Error('asset released'))
    await flush()

    expect(bridge.released).toEqual([asset.id])
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  test('dispose during Blob fetch prevents late worker work', async () => {
    const { deps, bridge, blob } = makeDeps()
    const fetched = deferred<Blob>()
    deps.fetchBlob = () => fetched.promise
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    seedAsset({ id: 'late' })

    disposePreview()
    fetched.resolve(blob)
    await flush()

    expect(bridge.disposed).toBe(true)
    expect(bridge.opened).toHaveLength(0)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  test('a queued render from an old canvas cannot use a new bridge', async () => {
    const first = makeDeps()
    const second = makeDeps()

    initPreview(canvasEl(), first.deps)
    initPreview(canvasEl(), second.deps)
    await nextFrame()

    expect(first.bridge.rendered).toEqual([])
    expect(second.bridge.rendered).toEqual([{ frame: 0, mode: 'seek' }])
  })

  test('an asset-scoped worker failure disconnects the source it opened', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    const asset = seedAsset({ id: 'runtime-bad' })
    await flush()
    const runtimeToken = bridge.opened[0].runtimeToken

    bridge.onAssetError?.(asset.id, runtimeToken, 'video', 'decode exploded')

    expect(useMediaStore.getState().assets.has(asset.id)).toBe(false)
    expect(useMediaStore.getState().descriptors.has(asset.id)).toBe(true)
    expect(useMediaStore.getState().compatibility.get(asset.id)).toMatchObject({
      status: 'error',
      report: {
        runtimeFailures: [{
          surface: 'preview',
          trackKind: 'video',
          reason: 'decode-failed',
          detail: 'decode exploded',
        }],
      },
    })
  })

  test('an asset failure from an old open cannot disconnect its replacement', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    const original = seedAsset({ id: 'relinked' })
    await flush()
    const staleToken = bridge.opened[0].runtimeToken

    useMediaStore.getState().disconnectAsset(original.id)
    const replacement = { ...original, objectUrl: 'blob:replacement' }
    expect(useMediaStore.getState().connectAsset(replacement)).toBe(true)
    await flush()

    bridge.onAssetError?.(
      original.id,
      staleToken,
      'video',
      'late old-source failure',
    )

    expect(useMediaStore.getState().assets.get(original.id)).toBe(replacement)
    expect(useMediaStore.getState().compatibility.has(original.id)).toBe(false)
  })

  test('late capabilities from a superseded bridge cannot overwrite the current owner', async () => {
    const first = makeDeps()
    const second = makeDeps()
    const hang = deferred<void>()
    first.bridge.disposeImpl = () => hang.promise

    const doc = makeVideoDoc(['graded'])
    const effect = createColorAdjustEffect('fx-stale-cap')
    effect.params.temperature = 0.25
    doc.tracks[0].clips[0].effects = [effect]
    useDocumentStore.getState().setDoc(doc)

    initPreview(canvasEl(), first.deps)
    first.bridge.onRendererCapabilities?.({
      canvasFilter: true,
      canvasPixelAccess: true,
    })
    expect(usePreviewStatusStore.getState()).toMatchObject({
      rendererCapabilities: { canvasFilter: true, canvasPixelAccess: true },
    })
    expect(useVideoScopesStore.getState().rendererSupported).toBe(true)

    initPreview(canvasEl(), second.deps)
    expect(first.bridge.disposed).toBe(true)
    expect(second.bridge.disposed).toBe(false)

    second.bridge.onRendererCapabilities?.({
      canvasFilter: true,
      canvasPixelAccess: true,
    })
    expect(usePreviewStatusStore.getState().effectStatuses.get('fx-stale-cap'))
      .toMatchObject({ status: 'ready' })
    expect(useVideoScopesStore.getState().rendererSupported).toBe(true)

    first.bridge.onRendererCapabilities?.({
      canvasFilter: false,
      canvasPixelAccess: false,
    })

    expect(usePreviewStatusStore.getState()).toMatchObject({
      rendererCapabilities: { canvasFilter: true, canvasPixelAccess: true },
    })
    expect(usePreviewStatusStore.getState().effectStatuses.get('fx-stale-cap'))
      .toMatchObject({ status: 'ready' })
    expect(useVideoScopesStore.getState().rendererSupported).toBe(true)

    hang.resolve()
  })

  test('late asset failure from a superseded bridge cannot disconnect a reused source', async () => {
    const first = makeDeps()
    const second = makeDeps()
    const hang = deferred<void>()
    first.bridge.disposeImpl = () => hang.promise

    initPreview(canvasEl(), first.deps)
    const asset = seedAsset({ id: 'reused-source' })
    await flush()
    const staleToken = first.bridge.opened[0].runtimeToken

    initPreview(canvasEl(), second.deps)
    await flush()
    const currentToken = second.bridge.opened[0].runtimeToken

    expect(staleToken).toMatchObject({
      assetId: asset.id,
      objectUrl: asset.objectUrl,
    })
    expect(currentToken).toMatchObject({
      assetId: asset.id,
      objectUrl: asset.objectUrl,
    })
    expect(useMediaStore.getState().assets.get(asset.id)).toBe(asset)

    first.bridge.onAssetError?.(
      asset.id,
      staleToken,
      'video',
      'late old-bridge decode failure',
    )
    expect(useMediaStore.getState().assets.get(asset.id)).toBe(asset)
    expect(useMediaStore.getState().compatibility.has(asset.id)).toBe(false)

    first.bridge.onAssetError?.(
      asset.id,
      currentToken,
      'video',
      'late old-bridge reuse failure',
    )
    expect(useMediaStore.getState().assets.get(asset.id)).toBe(asset)
    expect(useMediaStore.getState().compatibility.has(asset.id)).toBe(false)

    second.bridge.onAssetError?.(
      asset.id,
      currentToken,
      'video',
      'current decode failure',
    )
    expect(useMediaStore.getState().assets.has(asset.id)).toBe(false)
    expect(useMediaStore.getState().compatibility.get(asset.id)).toMatchObject({
      status: 'error',
      report: {
        runtimeFailures: [{
          surface: 'preview',
          detail: 'current decode failure',
        }],
      },
    })

    hang.resolve()
  })

  test('late ready and worker-error callbacks from a superseded bridge stay inert', async () => {
    const first = makeDeps()
    const second = makeDeps()
    const hang = deferred<void>()
    first.bridge.disposeImpl = () => hang.promise
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    initPreview(canvasEl(), first.deps)
    initPreview(canvasEl(), second.deps)
    await nextFrame()
    const rendered = second.bridge.rendered.length

    first.bridge.onAssetReady?.('reused-source')
    first.bridge.onWorkerError?.('late old-bridge worker fault')
    await nextFrame()

    expect(second.bridge.rendered).toHaveLength(rendered)
    expect(warn).not.toHaveBeenCalledWith(
      '[previewController] worker error:',
      'late old-bridge worker fault',
    )

    hang.resolve()
    warn.mockRestore()
  })

  test('worker diagnostics keep their controller prefix without blaming media', async () => {
    const { deps, bridge } = makeDeps()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const asset = seedAsset({ id: 'still-online' })
    await flush()

    bridge.onWorkerError?.('decode exploded')

    expect(warn).toHaveBeenCalledWith(
      '[previewController] worker error:',
      'decode exploded',
    )
    expect(useMediaStore.getState().assets.get(asset.id)).toBe(asset)
    expect(useMediaStore.getState().compatibility.has(asset.id)).toBe(false)
    warn.mockRestore()
  })

  test('a request-global render result is diagnostic-only', async () => {
    const { deps, bridge } = makeDeps()
    bridge.renderImpl = async () => ({
      status: 'error',
      drawnClipIds: [],
      missingClipIds: [],
      renderMs: 1,
      message: 'compositor unavailable',
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    initPreview(canvasEl(), deps)
    const asset = seedAsset({ id: 'render-survivor' })
    await flush()
    await nextFrame()
    await flush()

    expect(warn).toHaveBeenCalledWith(
      '[previewController] render failed:',
      'compositor unavailable',
    )
    expect(useMediaStore.getState().assets.get(asset.id)).toBe(asset)
    expect(useMediaStore.getState().compatibility.has(asset.id)).toBe(false)
    warn.mockRestore()
  })

  test('publishes passive render timing only after the matching presentation boundary', async () => {
    const { deps } = makeDeps()
    const presentation = deferred<number>()
    vi.mocked(deps.now).mockReturnValue(10)
    vi.mocked(deps.afterPresentationBoundary).mockReturnValue(
      presentation.promise,
    )
    const diagnostics: Array<{
      frame: number
      mode: RenderMode
      requestedAt: number
      presentedAt: number
      result: RenderFrameResult
    }> = []
    const unsubscribe = subscribePreviewRenderDiagnostics((diagnostic) => {
      diagnostics.push(diagnostic)
    })
    try {
      initPreview(canvasEl(), deps)
      await nextFrame()
      await flush()

      expect(deps.afterPresentationBoundary).toHaveBeenCalledTimes(1)
      expect(diagnostics).toHaveLength(0)

      presentation.resolve(25)
      await flush()

      expect(diagnostics).toHaveLength(1)
      expect(diagnostics[0]).toMatchObject({
        frame: 0,
        mode: 'seek',
        requestedAt: 10,
        presentedAt: 25,
        result: { status: 'drawn', renderMs: 1 },
      })
    } finally {
      unsubscribe()
    }
  })

  test('publishes exact worker completion before the presentation boundary', async () => {
    const { deps } = makeDeps()
    vi.mocked(deps.now)
      .mockReturnValueOnce(10)
      .mockReturnValueOnce(15)
    const completions: Array<{
      frame: number
      requestedAt: number
      completedAt: number
      status: string
    }> = []
    const unsubscribe = subscribePreviewRenderCompletions((diagnostic) => {
      completions.push({
        frame: diagnostic.frame,
        requestedAt: diagnostic.requestedAt,
        completedAt: diagnostic.completedAt,
        status: diagnostic.result.status,
      })
    })
    try {
      initPreview(canvasEl(), deps)
      await nextFrame()
      await flush()

      expect(deps.afterPresentationBoundary).not.toHaveBeenCalled()
      expect(completions).toEqual([{
        frame: 0,
        requestedAt: 10,
        completedAt: 15,
        status: 'drawn',
      }])
    } finally {
      unsubscribe()
    }
  })

  test('routes dev benchmark frames through the live selected-source bridge', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await nextFrame()
    await flush()
    bridge.rendered.length = 0

    const result = await renderPreviewFrameForDevBenchmark(17)

    expect(result.status).toBe('drawn')
    expect(bridge.rendered).toEqual([{ frame: 17, mode: 'seek' }])
  })

  test('does not publish a draw superseded before its presentation boundary', async () => {
    const { deps } = makeDeps()
    const firstPresentation = deferred<number>()
    const secondPresentation = deferred<number>()
    vi.mocked(deps.afterPresentationBoundary)
      .mockReturnValueOnce(firstPresentation.promise)
      .mockReturnValueOnce(secondPresentation.promise)
    const diagnostics: Array<{ frame: number; presentedAt: number }> = []
    const unsubscribe = subscribePreviewRenderDiagnostics((diagnostic) => {
      diagnostics.push({
        frame: diagnostic.frame,
        presentedAt: diagnostic.presentedAt,
      })
    })
    try {
      initPreview(canvasEl(), deps)
      await nextFrame()
      await flush()

      useTransportStore.getState().setPlayheadFrame(1)
      await nextFrame()
      await flush()

      expect(deps.afterPresentationBoundary).toHaveBeenCalledTimes(2)

      firstPresentation.resolve(20)
      await flush()
      expect(diagnostics).toEqual([])

      secondPresentation.resolve(30)
      await flush()
      expect(diagnostics).toEqual([{ frame: 1, presentedAt: 30 }])
    } finally {
      unsubscribe()
    }
  })

  test('dispose unsubscribes and disposes the bridge', async () => {
    const { deps, bridge } = makeDeps()
    initPreview(canvasEl(), deps)
    await disposePreview()
    expect(bridge.disposed).toBe(true)

    seedAsset({ id: 'after-dispose' })
    await flush()
    expect(bridge.opened).toHaveLength(0)
  })

  test('a rejecting async bridge close still leaves preview safe to reinitialize', async () => {
    const first = makeDeps()
    first.bridge.disposeImpl = async () => {
      throw new Error('worker close failed')
    }
    initPreview(canvasEl(), first.deps)

    await expect(disposePreview()).rejects.toThrow('worker close failed')
    expect(first.bridge.disposed).toBe(true)

    const second = makeDeps()
    expect(() => initPreview(canvasEl(), second.deps)).not.toThrow()
    expect(vi.mocked(second.deps.init)).toHaveBeenCalledOnce()
    await disposePreview()
    expect(second.bridge.disposed).toBe(true)
  })
})
