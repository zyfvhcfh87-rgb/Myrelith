import {
  ColorGradingRuntime,
  ColorGradingCancelledError,
  ColorGradingExecutionError,
  type ColorGradingFrame,
} from '../../pipeline/colorGradingRuntime'
import { WebGl2PixelEffectsBackend } from '../../pipeline/pixelEffectsWebgl'
import type { PortableColorLut } from '../../domain/colorLutCatalog'
import type { TimelineDoc } from '../../domain/schema'
import {
  fullResolutionPresentationProfile,
  presentationProfileMatchesDocument,
  type PresentationProfile,
} from '../../domain/presentationProfile'
import { supportsCanvasEffectFilter, supportsCanvasEffectPixels } from '../../domain/effectStack'
import { errorMessage } from '../../domain/errors'
import {
  analyzeVideoScopes,
  VIDEO_SCOPE_SAMPLE_HEIGHT,
  VIDEO_SCOPE_SAMPLE_WIDTH,
} from '../../domain/videoScopes'
import { renderWorkSurfaceBudget } from '../../domain/renderSurfaceBudget'
import {
  type Composite2D,
  type FrameSource,
  type TransitionSurfaceProvider,
  type TransitionSurfaces,
  type VideoEffectStageExecutor,
  clearTextLayoutCaches,
  compositeFrame,
} from '../../pipeline/render'
import {
  LensRemapUnavailableError,
  LENS_REMAP_BACKEND_VERSION,
  type LensRemapAvailability,
  type LensRemapProvider,
} from '../../pipeline/lensRemap'
import {
  createDocumentLensRemapProvider,
  documentHasLensCorrection,
  documentHasSupportedLensCorrection,
  type WebGl2LensRemapBackend,
} from '../../pipeline/lensRemapWebgl'
import type { RenderFrameMessage } from '../render-protocol'
import { throwIfRejected } from '../settledResults'
import { SRGB_2D_CONTEXT, type RenderCanvasLike, type RenderWorkerEnv } from './contracts'
import type { StaticImageLoan, StreamingLoan } from './state'
import { describeError, type RuntimeTelemetry } from './telemetry'

interface PresentationHost {
  currentGeneration(): number
  currentLifecycle(): number
  pluginEffectExecutor(
    renderGeneration: number,
    renderRequestId: number,
    workerGeneration: number,
  ): VideoEffectStageExecutor
  borrowSources(msg: RenderFrameMessage, myGen: number): {
    source: FrameSource
    loans: StreamingLoan[]
    staticLoans: StaticImageLoan[]
  }
}

/** Serialize all composites and surface resizes behind the same promise chain. */
export function createPresentation(
  env: RenderWorkerEnv,
  { enterRenderQueue, leaveRenderQueue }: RuntimeTelemetry,
  { currentGeneration, currentLifecycle, pluginEffectExecutor, borrowSources }: PresentationHost,
) {
  let visible: RenderCanvasLike | null = null
  let visibleCtx: Composite2D | null = null
  let scratch: RenderCanvasLike | null = null
  let scratchCtx: Composite2D | null = null
  let transitionLeg: RenderCanvasLike | null = null
  let transitionLegCtx: Composite2D | null = null
  let transitionGroup: RenderCanvasLike | null = null
  let transitionGroupCtx: Composite2D | null = null
  let publishedCanvasFilterCapability: boolean | null = null
  let publishedCanvasPixelCapability: boolean | null = null
  let publishedLensCapabilityKey: string | null = null
  let lensBackend: WebGl2LensRemapBackend | null = null
  const pixelEffectsGpu = env.createPixelEffectsCanvas ? new WebGl2PixelEffectsBackend({
    createCanvas: env.createPixelEffectsCanvas,
    retainedLensBytes: () => lensBackend?.retainedBytes() ?? 0,
  }) : undefined
  let lensRemapProvider: LensRemapProvider | null = null
  let lensRemapAvailability: LensRemapAvailability | undefined
  let lensOwnerTerminal = false
  let videoScopeCanvas: RenderCanvasLike | null = null
  let videoScopeCtx: Composite2D | null = null
  let videoScopesEnabled = false
  let videoScopeGeneration = 0
  let videoScopeTaskPending = false
  let lastVideoScopeAnalysisAt = Number.NEGATIVE_INFINITY
  let scratchFrame: number | null = null
  let doc: TimelineDoc | null = null

  let presentationProfile: PresentationProfile | null = null

  let colorLuts: readonly PortableColorLut[] = []
  let gradingRuntime: ColorGradingRuntime | null = null
  function gradingFrame(myGen: number): ColorGradingFrame {
    const check = () => { if (currentGeneration() !== myGen) throw new ColorGradingCancelledError() }
    gradingRuntime ??= new ColorGradingRuntime()
    gradingRuntime.setCatalog(colorLuts, check)
    return { runtime: gradingRuntime, context: gradingRuntime.context, check, policy: 'bypass' }
  }

  /** Composites run strictly one at a time (stale ones exit immediately). */
  let compositeChain: Promise<void> = Promise.resolve()
  /** Logical document/profile changes cannot resize a borrowed frame's surfaces. */
  let compositeInProgress = false
  let canvasSyncPending = false
  async function compositeWithOwnedSurfaces(...args: Parameters<typeof compositeFrame>) {
    compositeInProgress = true
    try { return await compositeFrame(...args) }
    finally { compositeInProgress = false }
  }

  function currentPresentationProfile(): PresentationProfile | null {
    if (!doc) return null
    if (
      presentationProfile
      && presentationProfileMatchesDocument(presentationProfile, doc)
    ) return presentationProfile
    presentationProfile = fullResolutionPresentationProfile(doc, 'paused')
    return presentationProfile
  }

  function lensUnavailable(reason: string): LensRemapAvailability {
    return {
      status: 'unavailable',
      backendVersion: LENS_REMAP_BACKEND_VERSION,
      maximumTextureSize: lensBackend?.maximumTextureSize ?? null,
      reason,
    }
  }

  function prepareLensRemap(nextDoc: TimelineDoc): void {
    lensRemapProvider = null
    lensRemapAvailability = undefined
    if (!documentHasLensCorrection(nextDoc)) {
      const profile = currentPresentationProfile()
      lensRemapProvider = createDocumentLensRemapProvider(nextDoc, lensBackend,
        profile?.outputWidth ?? nextDoc.width, profile?.outputHeight ?? nextDoc.height, false)
      return
    }

    if (documentHasSupportedLensCorrection(nextDoc) && !lensBackend) {
      if (lensOwnerTerminal) {
        lensRemapAvailability = lensUnavailable(
          'The lens-remap context was lost. Retry requires a fresh preview worker.',
        )
      } else if (!env.createLensRemapBackend) {
        lensRemapAvailability = lensUnavailable(
          'WebGL2 lens remapping is unavailable in this preview renderer.',
        )
      } else {
        try {
          lensBackend = env.createLensRemapBackend()
        } catch (cause) {
          lensOwnerTerminal = true
          lensRemapAvailability = lensUnavailable(
            errorMessage(cause),
          )
        }
      }
    }

    try {
      const profile = currentPresentationProfile()
      lensRemapProvider = createDocumentLensRemapProvider(
        nextDoc,
        lensBackend,
        profile?.outputWidth ?? nextDoc.width,
        profile?.outputHeight ?? nextDoc.height,
        false,
      )
    } catch (cause) {
      lensRemapProvider = null
      lensRemapAvailability = lensUnavailable(
        errorMessage(cause),
      )
    }

    if (lensBackend && !lensRemapAvailability) {
      lensRemapAvailability = {
        status: 'available',
        backendVersion: LENS_REMAP_BACKEND_VERSION,
        maximumTextureSize: lensBackend.maximumTextureSize,
        reason: null,
      }
    } else if (!lensRemapAvailability) {
      lensRemapAvailability = lensUnavailable(
        'This document contains a preserved unsupported lens-correction version.',
      )
    }
  }

  function failLensOwner(error: LensRemapUnavailableError): void {
    if (error.terminalOwner) {
      lensOwnerTerminal = true
      lensBackend?.dispose()
      lensBackend = null
      lensRemapProvider = null
    }
    lensRemapAvailability = lensUnavailable(error.message)
    publishRendererCapabilities()
  }

  function resizeCanvas(canvas: RenderCanvasLike, width: number, height: number): void {
    if (canvas.width === width && canvas.height === height) return
    // Avoid a temporary new-width × old-height backing on an aspect-ratio swap.
    if (canvas.width !== width && canvas.height !== height) canvas.height = 0
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
  }

  /** Size every disposable canvas to the active presentation profile. */
  function syncCanvases(): void {
    if (compositeInProgress) {
      if (!canvasSyncPending) {
        canvasSyncPending = true
        compositeChain = compositeChain.then(() => {
          canvasSyncPending = false
          syncCanvases()
        }).catch((error) => {
          env.post({ type: 'error', message: `Render surface configuration failed: ${errorMessage(error)}` })
        })
      }
      return
    }
    const profile = currentPresentationProfile()
    if (!visible || !profile) return
    const { outputWidth, outputHeight } = profile
    if (scratch && (scratch.width !== outputWidth || scratch.height !== outputHeight)) pixelEffectsGpu?.releaseStorage()
    const budget = renderWorkSurfaceBudget(outputWidth, outputHeight, {
      additionalOwnedBytes: gradingRuntime?.ledger().bytes ?? 0,
      lensReusableBytes: lensBackend?.retainedBytes() ?? 0,
    })
    if (!budget.allowed) throw new RangeError(budget.reason ?? 'Render surface work exceeds its budget.')
    resizeCanvas(visible, outputWidth, outputHeight)
    if (!scratch) {
      scratch = env.createCanvas(outputWidth, outputHeight)
      scratchCtx = scratch.getContext('2d', SRGB_2D_CONTEXT)
      if (!scratchCtx) {
        env.post({ type: 'error', message: 'scratch canvas 2d context unavailable' })
      }
    } else resizeCanvas(scratch, outputWidth, outputHeight)
    lensRemapProvider?.setOutputSurface?.(outputWidth, outputHeight, false)
    publishRendererCapabilities()
    if (transitionLeg) resizeCanvas(transitionLeg, outputWidth, outputHeight)
    if (transitionGroup) resizeCanvas(transitionGroup, outputWidth, outputHeight)
  }

  function publishRendererCapabilities(): void {
    if (scratchCtx) {
      const canvasFilter = supportsCanvasEffectFilter(scratchCtx)
      const canvasPixelAccess = supportsCanvasEffectPixels(scratchCtx)
      const lensCapabilityKey = JSON.stringify(lensRemapAvailability ?? null)
      if (
        canvasFilter !== publishedCanvasFilterCapability
        || canvasPixelAccess !== publishedCanvasPixelCapability
        || lensCapabilityKey !== publishedLensCapabilityKey
      ) {
        publishedCanvasFilterCapability = canvasFilter
        publishedCanvasPixelCapability = canvasPixelAccess
        publishedLensCapabilityKey = lensCapabilityKey
        env.post({
          type: 'rendererCapabilities',
          capabilities: {
            canvasFilter,
            canvasPixelAccess,
            ...(lensRemapAvailability ? { lensRemap: lensRemapAvailability } : {}),
          },
        })
      }
    }
  }

  function releaseVideoScopeSurface(): void {
    if (videoScopeCanvas) {
      videoScopeCanvas.width = 1
      videoScopeCanvas.height = 1
    }
    videoScopeCanvas = null
    videoScopeCtx = null
  }

  function setVideoScopes(enabled: boolean, nextGeneration: number): void {
    if (!Number.isSafeInteger(nextGeneration) || nextGeneration < 0) {
      throw new RangeError('video scope generation must be a non-negative safe integer')
    }
    videoScopesEnabled = enabled
    videoScopeGeneration = nextGeneration
    lastVideoScopeAnalysisAt = Number.NEGATIVE_INFINITY
    if (!enabled) {
      releaseVideoScopeSurface()
      void env.releaseVideoScopes?.()
    }
  }

  function scheduleVideoScopes(): void {
    if (
      !videoScopesEnabled
      || publishedCanvasPixelCapability !== true
      || videoScopeTaskPending
      || env.now() - lastVideoScopeAnalysisAt < 250
    ) return

    const scheduledGeneration = videoScopeGeneration
    const scheduledLifecycle = currentLifecycle()
    videoScopeTaskPending = true
    const run = async (): Promise<void> => {
      if (
        !videoScopesEnabled
        || videoScopeGeneration !== scheduledGeneration
        || currentLifecycle() !== scheduledLifecycle
        || !scratch
      ) {
        videoScopeTaskPending = false
        return
      }

      try {
        const sampledFrame = scratchFrame
        if (sampledFrame === null) return
        if (!videoScopeCanvas) {
          videoScopeCanvas = env.createCanvas(
            VIDEO_SCOPE_SAMPLE_WIDTH,
            VIDEO_SCOPE_SAMPLE_HEIGHT,
          )
          videoScopeCtx = videoScopeCanvas.getContext('2d', SRGB_2D_CONTEXT)
        }
        if (
          !videoScopeCtx
          || !supportsCanvasEffectPixels(videoScopeCtx)
          || !videoScopeCtx.getImageData
        ) return
        videoScopeCtx.clearRect(
          0,
          0,
          VIDEO_SCOPE_SAMPLE_WIDTH,
          VIDEO_SCOPE_SAMPLE_HEIGHT,
        )
        videoScopeCtx.drawImage(
          scratch as unknown as CanvasImageSource,
          0,
          0,
          scratch.width,
          scratch.height,
          0,
          0,
          VIDEO_SCOPE_SAMPLE_WIDTH,
          VIDEO_SCOPE_SAMPLE_HEIGHT,
        )
        const pixels = videoScopeCtx.getImageData(
          0,
          0,
          VIDEO_SCOPE_SAMPLE_WIDTH,
          VIDEO_SCOPE_SAMPLE_HEIGHT,
        )
        const analysis = env.analyzeVideoScopes
          ? await env.analyzeVideoScopes(
              pixels.data,
              VIDEO_SCOPE_SAMPLE_WIDTH,
              VIDEO_SCOPE_SAMPLE_HEIGHT,
            )
          : analyzeVideoScopes(
              pixels.data,
              VIDEO_SCOPE_SAMPLE_WIDTH,
              VIDEO_SCOPE_SAMPLE_HEIGHT,
            )
        const analyzedAt = env.now()
        if (
          !videoScopesEnabled
          || videoScopeGeneration !== scheduledGeneration
          || currentLifecycle() !== scheduledLifecycle
        ) return
        lastVideoScopeAnalysisAt = analyzedAt
        env.post({
          type: 'videoScopes',
          generation: scheduledGeneration,
          frame: sampledFrame,
          analyzedAt,
          analysis,
        })
      } catch {
        // Scopes are diagnostic only: sampling failures never fail playback.
      } finally {
        videoScopeTaskPending = false
      }
    }
    const invoke = (): void => { void run() }
    if (env.schedule) env.schedule(invoke)
    else queueMicrotask(invoke)
  }

  const transitionSurfaceProvider: TransitionSurfaceProvider = {
    pixelEffectsGpu,
    get: (): TransitionSurfaces => {
      if (!scratch) throw new Error('transition surfaces requested before setDoc')
      if (!transitionLeg) {
        transitionLeg = env.createCanvas(scratch.width, scratch.height)
        transitionLegCtx = transitionLeg.getContext('2d', { ...SRGB_2D_CONTEXT, willReadFrequently: true })
      }
      if (!transitionGroup) {
        transitionGroup = env.createCanvas(scratch.width, scratch.height)
        transitionGroupCtx = transitionGroup.getContext('2d', { ...SRGB_2D_CONTEXT, willReadFrequently: true })
      }
      if (!transitionLegCtx || !transitionGroupCtx) {
        throw new Error('transition canvas 2d context unavailable')
      }
      return {
        leg: {
          canvas: transitionLeg as unknown as CanvasImageSource,
          ctx: transitionLegCtx,
        },
        group: {
          canvas: transitionGroup as unknown as CanvasImageSource,
          ctx: transitionGroupCtx,
        },
      }
    },
  }

  function renderFrame(
    msg: RenderFrameMessage,
    myGen: number,
    retirement: Promise<PromiseSettledResult<void>[]>,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      const retirementResults = await retirement
      if (currentGeneration() !== myGen) {
        postSuperseded(msg.requestId)
        return
      }
      throwIfRejected(retirementResults, 'Failed to retire obsolete playback lanes')
      syncCanvases()
      if (!visibleCtx || !scratch || !scratchCtx || !doc) {
        env.post({
          type: 'error',
          requestId: msg.requestId,
          message: 'renderFrame before init/setDoc',
        })
        return
      }
      if (msg.plan.frame !== msg.frame) {
        throw new Error('renderFrame plan frame does not match request frame')
      }

      const startedAt = env.now()
      const renderDoc = doc
      const { source, loans, staticLoans } = borrowSources(msg, myGen)

      let result
      try {
        result = await compositeWithOwnedSurfaces(
          renderDoc,
          msg.plan,
          scratchCtx,
          source,
          transitionSurfaceProvider,
          currentPresentationProfile() ?? undefined,
          lensRemapProvider,
          pluginEffectExecutor(
            msg.generation,
            msg.requestId,
            myGen,
          ),
          gradingFrame(myGen),
        )
      } finally {
        for (const loan of loans) loan.settle()
        for (const loan of staticLoans) loan.settle()
      }

      if (currentGeneration() !== myGen) {
        postSuperseded(msg.requestId)
        return
      }
      visibleCtx.drawImage(scratch as unknown as ImageBitmap, 0, 0)
      scratchFrame = msg.frame
      env.post({
        type: 'compositeDone',
        requestId: msg.requestId,
        status: 'drawn',
        drawnClipIds: result.drawn,
        missingClipIds: result.missing,
        renderMs: env.now() - startedAt,
      })
      scheduleVideoScopes()
    }

    enterRenderQueue()
    compositeChain = compositeChain.then(() =>
      run().catch((error) => {
        if (error instanceof ColorGradingCancelledError) { postSuperseded(msg.requestId); return }
        if (error instanceof ColorGradingExecutionError) {
          pixelEffectsGpu?.releaseStorage()
          gradingRuntime?.dispose()
          gradingRuntime = null
        }
        if (error instanceof LensRemapUnavailableError) failLensOwner(error)
        env.post({
          type: 'error',
          requestId: msg.requestId,
          message: `renderFrame failed: ${describeError(error)}`,
        })
      }).finally(leaveRenderQueue),
    )
    return compositeChain
  }

  function postSuperseded(requestId: number): void {
    env.post({
      type: 'compositeDone',
      requestId,
      status: 'superseded',
      drawnClipIds: [],
      missingClipIds: [],
      renderMs: 0,
    })
  }

  function init(canvas: RenderCanvasLike): void {
    visible = canvas
    visibleCtx = visible.getContext('2d', SRGB_2D_CONTEXT)
    if (!visibleCtx) {
      env.post({ type: 'error', message: 'OffscreenCanvas 2d context unavailable' })
    }
    syncCanvases()
  }

  function clearLayouts(): void {
    clearTextLayoutCaches([visibleCtx, scratchCtx, transitionLegCtx, transitionGroupCtx])
  }

  function setColorLuts(catalog: readonly PortableColorLut[]): void {
    pixelEffectsGpu?.releaseStorage()
    colorLuts = catalog
  }

  function setDoc(nextDoc: TimelineDoc): void {
    doc = nextDoc
    prepareLensRemap(nextDoc)
    syncCanvases()
  }

  function setPresentationProfile(profile: PresentationProfile): void {
    presentationProfile = profile
    syncCanvases()
  }

  function beginClose() {
    videoScopesEnabled = false
    videoScopeGeneration++
    releaseVideoScopeSurface()
    lensRemapProvider = null
    lensBackend?.dispose()
    lensBackend = null
    return env.releaseVideoScopes?.()
  }

  function finishClose(): void {
    clearLayouts()
    pixelEffectsGpu?.dispose()
    gradingRuntime?.dispose()
    gradingRuntime = null
    colorLuts = []
  }

  function stats() {
    const scratchSurfaceBytes = scratch ? scratch.width * scratch.height * 4 : 0
    const transitionSurfaceBytes = (
      (transitionLeg ? transitionLeg.width * transitionLeg.height * 4 : 0)
      + (transitionGroup ? transitionGroup.width * transitionGroup.height * 4 : 0)
    )
    return {
      scratchSurfaceBytes,
      transitionSurfaceBytes,
      colorGrading: gradingRuntime?.ledger() ?? { bytes: 0, peakBytes: 0, entries: 0, pendingTasks: 0, active: false, ports: 0 },
    }
  }

  return {
    init,
    renderFrame,
    setColorLuts,
    clearLayouts,
    currentDocument: () => doc,
    setDoc,
    setPresentationProfile,
    setVideoScopes,
    stats,
    beginClose,
    pendingComposites: () => compositeChain,
    finishClose,
  }
}
