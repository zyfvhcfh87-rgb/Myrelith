import { ColorGradingExecutionError, ColorGradingCancelledError, type ColorGradingFrame, type ColorGradingRuntime } from './colorGradingRuntime'
import { colorGradingPlanError, colorGradingPlanNeedsPixels } from '../domain/colorGradingBudget'
import { videoPixelWorkBudget } from '../domain/videoPixelWorkBudget'
import { renderWorkSurfaceBudget } from '../domain/renderSurfaceBudget'
import { EMPTY_COLOR_GRADING_CONTEXT, isColorGradingPixel, isColorGradingType } from '../domain/colorGradingEffects'
/**
 * pipeline/render.ts — compositeFrame(doc, frame): draw one timeline frame.
 * Phase 4.1.
 *
 * The single compositing implementation for BOTH live preview (inside
 * workers/render.worker.ts) and export (pipeline/export.ts, Phase 5): one
 * code path means the export can never look different from the preview.
 *
 * Layering: pipeline/ → domain/ only. No React, no stores, no Worker
 * globals. The drawing surface and the pixel supplier are INJECTED behind
 * structural interfaces, so unit tests run in jsdom with recording fakes
 * and the render worker passes its real OffscreenCanvas 2D context.
 *
 * Contracts (callers rely on these; keep them true):
 * - The canvas must already match the requested presentation output size with
 *   an IDENTITY transform and default state. Authored geometry remains in
 *   project space; this compositor applies the presentation scale and restores
 *   whatever state it changes (per-clip save/restore, try/finally — a bad
 *   bitmap cannot poison the transform stack for the next composite).
 * - Ownership: compositeFrame never closes images. The FrameSource owns
 *   frame lifetime/caching (single-owner rule); returned images must stay
 *   valid until compositeFrame's returned promise settles. Ordered plugin
 *   stages may yield after the fetch phase, so every borrowed image remains
 *   loaned across those awaited draws and is released only by the caller
 *   after this promise settles.
 * - All getFrame calls for one composite are issued CONCURRENTLY (decoders
 *   for different assets work in parallel), and two clips may request the
 *   SAME asset at different frames in one composite (picture-in-picture).
 *   A FrameSource must therefore resolve every request — per-asset
 *   latest-wins supersession across composites is fine, but dropping
 *   requests WITHIN one composite is not.
 * - Visual selection, including crossfade source frames, intrinsic opacity,
 *   and transition weights, arrives as an explicit VideoCompositionPlan.
 *   Preview and export consume that same
 *   ordered plan; this compositor never reconstructs groups by adjacency.
 */
import { resolveVideoBusEffects } from '../domain/videoBusStage'
import { titleCompositionBudgetError } from '../domain/titleComposition'

import type {
  AssetId,
  AdjustmentItem,
  Clip,
  ClipId,
  ClipVisualSettings,
  TextProps,
  EffectDescriptor,
  TimelineDoc,
  Transform,
} from '../domain/schema'
import type { PresentationProfile } from '../domain/presentationProfile'
import { textCanvasFont, textLayoutMetrics, wrapTextLines } from '../domain/textLayout'
import type { TitlePaintElement } from '../domain/titleComposition'
import { textPropsValidationError } from '../domain/textOverlay'
import {
  videoCompositionRequests,
  videoCompositionRequestKey,
  type CrossfadeCompositionItem,
  type VideoCompositionPlan,
  type TextOverlayPlanItem,
  type TitleCompositionPlanItem,
} from '../domain/videoCompositionPlan'
import type { VideoFrameRequest } from '../domain/crossfadePlan'
import { clipVisualSettings } from '../domain/clipInspector'
import {
  canvasImageSourceSize,
  LensRemapUnavailableError,
  rethrowLensRemapUnavailable,
  type LensRemapProvider,
} from './lensRemap'
import {
  DEFAULT_BLEND_MODE,
  resolveBlendMode,
  type BlendModeResolution,
} from '../domain/blendModes'
import { probeCanvasBlendMode } from './blendModeCapabilities'
import {
  type CanvasPixelEffect,
  resolveCanvasEffectStack,
  resolvePostCompositeEffectStack,
  supportsCanvasEffectFilter,
  supportsCanvasEffectPixels,
} from '../domain/effectStack'
import { applyOrderedPixelEffectsToRgba, type PixelEffectGeometry } from '../domain/effectPixels'
import type { VideoEffectStagePlan } from '../domain/pluginVideoEffectStagePlan'
import {
  applyVideoEffectStagePlanToRgba,
  VideoEffectStageExecutionError,
  type VideoEffectStageExecutor,
} from './videoEffectStageExecution'

export type { VideoEffectStageExecutor } from './videoEffectStageExecution'

const NORMAL_BLEND_MODE = resolveBlendMode(DEFAULT_BLEND_MODE)

/**
 * A compositor-ready browser image. VideoFrame is retained here because the
 * bounded static-image decoder can transfer frame zero directly when a Blob
 * createImageBitmap path is unavailable; Canvas2D renders both natively.
 */
export type RenderFrameSource = ImageBitmap | VideoFrame

/**
 * Supplies decoded pixels for an asset's source frame; null when the frame
 * is not (yet) available. Cache misses should kick off decoding so a later
 * composite of the same frame succeeds — the CompositeResult tells the
 * caller whether a repaint will be needed.
 */
export interface FrameSource {
  getFrame(
    assetId: AssetId,
    sourceFrame: number,
  ): Promise<RenderFrameSource | null>
}

/**
 * Structural subset of CanvasRenderingContext2D / OffscreenCanvas-
 * RenderingContext2D that compositing needs. Both real context types
 * satisfy this; tests inject a recording fake.
 */
export interface Composite2D {
  /** Present on real Canvas2D contexts; optional only for lightweight test fakes. */
  readonly canvas?: CanvasImageSource
  globalAlpha: number
  globalCompositeOperation: GlobalCompositeOperation
  /** Optional on test fakes; present on modern Canvas2D/OffscreenCanvas contexts. */
  filter?: string
  isContextLost?(): boolean
  getImageData?(sx: number, sy: number, sw: number, sh: number): ImageData
  putImageData?(imageData: ImageData, dx: number, dy: number): void
  fillStyle: string | CanvasGradient | CanvasPattern
  strokeStyle?: string | CanvasGradient | CanvasPattern
  font?: string
  textAlign?: CanvasTextAlign
  textBaseline?: CanvasTextBaseline
  lineWidth?: number
  lineJoin?: CanvasLineJoin
  shadowColor?: string
  shadowBlur?: number
  shadowOffsetX?: number
  shadowOffsetY?: number
  save(): void
  restore(): void
  translate(x: number, y: number): void
  rotate(angleRad: number): void
  scale(x: number, y: number): void
  clearRect(x: number, y: number, w: number, h: number): void
  fillRect(x: number, y: number, w: number, h: number): void
  drawImage(
    image: CanvasImageSource,
    sxOrDx: number,
    syOrDy: number,
    sWidth?: number,
    sHeight?: number,
    dx?: number,
    dy?: number,
    dWidth?: number,
    dHeight?: number,
  ): void
  beginPath?(): void
  ellipse?(x: number, y: number, radiusX: number, radiusY: number, rotation: number, startAngle: number, endAngle: number): void
  fill?(): void
  stroke?(): void
  rect?(x: number, y: number, w: number, h: number): void
  clip?(): void
  measureText?(text: string): Pick<TextMetrics, 'width'>
  fillText?(text: string, x: number, y: number): void
  strokeText?(text: string, x: number, y: number): void
}

type TextComposite2D = Composite2D & Required<Pick<Composite2D,
  | 'strokeStyle'
  | 'font'
  | 'textAlign'
  | 'textBaseline'
  | 'lineWidth'
  | 'lineJoin'
  | 'shadowColor'
  | 'shadowBlur'
  | 'shadowOffsetX'
  | 'shadowOffsetY'
  | 'beginPath'
  | 'rect'
  | 'clip'
  | 'measureText'
  | 'fillText'
  | 'strokeText'
>>

function supportsTextDrawing(ctx: Composite2D): ctx is TextComposite2D {
  return typeof ctx.beginPath === 'function'
    && typeof ctx.rect === 'function'
    && typeof ctx.clip === 'function'
    && typeof ctx.measureText === 'function'
    && typeof ctx.fillText === 'function'
    && typeof ctx.strokeText === 'function'
}

/** One transparent, output-sized scratch surface owned by the caller. */
export interface CompositeSurface {
  canvas: CanvasImageSource
  ctx: Composite2D
}

/**
 * Persistent scratch surfaces for isolated layer/transition composition.
 * Preview and export own separate pairs so concurrent owners cannot overwrite
 * one another. A returned pair is borrowed exclusively until compositeFrame's
 * promise settles because ordered plugin execution may await while its pixels
 * remain live. The compositor clears and reuses surfaces on every borrowed path.
 */
export interface TransitionSurfaces {
  /** Renders one complete transformed clip with ordinary source-over rules. */
  leg: CompositeSurface
  /** Adds weighted premultiplied legs before one destination source-over. */
  group: CompositeSurface
}

/**
 * Lazily supplies caller-owned persistent surfaces. The caller must serialize
 * compositeFrame uses that share a provider so each async borrow stays exclusive.
 */
export interface TransitionSurfaceProvider {
  get(): TransitionSurfaces
  readonly pixelEffectsGpu?: PixelEffectsGpuProvider
}

/** Synchronous scratch loan. Null leaves the source untouched for CPU retry. */
export interface PixelEffectsGpuProvider {
  render(source: CanvasImageSource, effects: readonly CanvasPixelEffect[],
    geometry: PixelEffectGeometry, runtime?: ColorGradingRuntime): CanvasImageSource | null
  releaseStorage(): void
}

/** What one composite accomplished, in bottom-to-top track order. */
export interface CompositeResult {
  /** Clips whose pixels were painted this composite. */
  drawn: ClipId[]
  /**
   * Active clips that could NOT be painted (frame not decoded yet, source
   * error, dead bitmap). Non-empty means the caller should re-composite
   * once sources have warmed up.
   */
  missing: ClipId[]
}

function correctedSourceForClip(
  clip: Readonly<Clip>,
  source: CanvasImageSource,
  provider: LensRemapProvider | null | undefined,
  gpu?: PixelEffectsGpuProvider,
): CanvasImageSource {
  if ((clip.lensCorrection ?? null) === null) return source
  if (!provider) {
    throw new LensRemapUnavailableError(
      'Manual lens correction is authored but unavailable in this renderer.',
    )
  }
  gpu?.releaseStorage()
  return provider.remap(clip, source)
}

function rethrowVideoEffectStageExecutionError(error: unknown): void {
  if (error instanceof VideoEffectStageExecutionError || error instanceof ColorGradingExecutionError || error instanceof ColorGradingCancelledError) throw error
}

/** Null selects the visible legacy built-in path without calling the plugin. */
function orderedPixelSurfaces(
  provider: TransitionSurfaceProvider,
): TransitionSurfaces | null {
  const surfaces = provider.get()
  return supportsCanvasEffectPixels(surfaces.leg.ctx) ? surfaces : null
}

/**
 * Composite timeline `frame` of `doc` onto `ctx`: black background, then
 * each visible video track's active clip bottom-to-top (tracks[0] first),
 * with the clip Transform (scale → rotate → translate around the anchor)
 * and opacity applied. Ordinary per-item failures land in `missing`; authored
 * lens unavailability and typed video-effect execution failures reject so the
 * owning preview/export policy can respond explicitly.
 */
export type CompositeBackground = 'opaque' | 'transparent'

export async function compositeFrame(
  doc: TimelineDoc,
  plan: VideoCompositionPlan,
  ctx: Composite2D,
  source: FrameSource,
  transitionSurfaceProvider: TransitionSurfaceProvider,
  presentation?: PresentationProfile,
  lensRemapProvider?: LensRemapProvider | null,
  videoEffectStageExecutor?: VideoEffectStageExecutor | null,
  grading?: ColorGradingFrame,
  background: CompositeBackground = 'opaque',
): Promise<CompositeResult> {
  const titleBudgetError = titleCompositionBudgetError(plan)
  if (titleBudgetError) throw new RangeError(titleBudgetError)
  grading?.check()
  const gradingContext = grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT
  const geometry = { surfaceWidth: presentation?.outputWidth ?? doc.width,
    surfaceHeight: presentation?.outputHeight ?? doc.height, projectWidth: doc.width, projectHeight: doc.height }
  const pixelWork = videoPixelWorkBudget(plan, geometry, gradingContext)
  if (!pixelWork.readbackBytes) transitionSurfaceProvider.pixelEffectsGpu?.releaseStorage()
  // A preceding frame can leave the grading cache alive even when this frame
  // executes only masks/spatial effects. Count that actual retained owner too.
  const additionalOwnedBytes = pixelWork.peakAdditionalBytes
    + Math.max(0, (grading?.runtime.ledger().bytes ?? 0) - pixelWork.gradingCacheBytes)
  const workBudget = renderWorkSurfaceBudget(geometry.surfaceWidth, geometry.surfaceHeight, {
    additionalOwnedBytes, includeExportReadback: presentation?.reason === 'export',
  })
  const workError = pixelWork.reason ?? workBudget.reason
  if (workError) throw new VideoEffectStageExecutionError(workError)
  // Pin all resolved child stacks before provider surfaces or readback exist.
  // The lens owner also checks its already-retained source allocation here and
  // rechecks exact new source dimensions immediately before remapping.
  const releaseFrameWork = lensRemapProvider?.reserveFrameWork?.({
    additionalOwnedBytes,
    outputWidth: geometry.surfaceWidth, outputHeight: geometry.surfaceHeight,
    includeExportReadback: presentation?.reason === 'export',
  })
  try {
    return await compositeAdmittedFrame(doc, plan, ctx, source, transitionSurfaceProvider,
      presentation, lensRemapProvider, videoEffectStageExecutor, grading, background)
  } finally { releaseFrameWork?.() }
}

async function compositeAdmittedFrame(
  doc: TimelineDoc,
  plan: VideoCompositionPlan,
  ctx: Composite2D,
  source: FrameSource,
  transitionSurfaceProvider: TransitionSurfaceProvider,
  presentation?: PresentationProfile,
  lensRemapProvider?: LensRemapProvider | null,
  videoEffectStageExecutor?: VideoEffectStageExecutor | null,
  grading?: ColorGradingFrame,
  background: CompositeBackground = 'opaque',
): Promise<CompositeResult> {
  const gradingContext = grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT
  const gradingPixels = colorGradingPlanNeedsPixels(plan, gradingContext)
  const gradingError = colorGradingPlanError(plan, presentation?.outputWidth ?? doc.width, presentation?.outputHeight ?? doc.height,
    gradingContext, grading?.policy ?? 'fail', !gradingPixels || supportsCanvasEffectPixels(transitionSurfaceProvider.get().leg.ctx))
  if (gradingError) throw new ColorGradingExecutionError(gradingError)
  if (!gradingPixels) { grading?.runtime.clearCache(); grading = undefined }
  // Phase 1 — collect what needs pixels, bottom-to-top.
  const requests = videoCompositionRequests(plan)

  // Phase 2 — fetch every needed frame concurrently.
  const images = await Promise.all(
    requests.map((request) =>
      source.getFrame(request.clip.assetId, request.sourceFrame).catch((e) => {
        console.warn(
          `[render] getFrame failed for clip "${request.clip.id}":`,
          e instanceof Error ? e.message : e,
        )
        return null
      }),
    ),
  )
  // videoCompositionRequests deliberately removes compositor-only plan fields,
  // so request object identity is not stable for plugin-planned items.
  const imagesByRequestKey = new Map<string, RenderFrameSource | null>()
  for (let index = 0; index < requests.length; index++) {
    imagesByRequestKey.set(videoCompositionRequestKey(requests[index]), images[index])
  }

  // Phase 3 — draw in paint order. Ordered plugin stages may yield; FrameSource
  // loans remain valid until this compositeFrame promise settles.
  const drawn: ClipId[] = []
  const missing: ClipId[] = []
  const presentationScale = {
    x: presentation?.scale ?? 1,
    y: presentation?.scale ?? 1,
  }

  ctx.save()
  try {
    if (presentationScale.x !== 1 || presentationScale.y !== 1) {
      ctx.scale(presentationScale.x, presentationScale.y)
    }
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    if (background === 'transparent') {
      ctx.clearRect(0, 0, doc.width, doc.height)
    } else {
      ctx.fillStyle = '#000000'
      ctx.fillRect(0, 0, doc.width, doc.height)
    }

    for (const item of plan.items) {
      grading?.check()
      if (item.kind === 'video-bus') {
        await compositeOpaqueVideoBus(doc, ctx, transitionSurfaceProvider, item.effects, presentationScale, grading)
        continue
      }
      if (
        item.kind === 'sequence-background'
        || item.kind === 'multicam-background'
      ) {
        ctx.save()
        try {
          ctx.globalAlpha = 1
          ctx.globalCompositeOperation = 'source-over'
          ctx.fillStyle = '#000000'
          ctx.fillRect(0, 0, doc.width, doc.height)
        } finally {
          ctx.restore()
        }
        continue
      }
      if (item.kind === 'adjustment') {
        try {
          await compositePostCompositeAdjustment(
            doc,
            ctx,
            transitionSurfaceProvider,
            item.adjustment,
            presentationScale,
            grading,
          )
        } catch (e) {
          rethrowVideoEffectStageExecutionError(e)
          console.warn(
            `[render] applying adjustment "${item.adjustment.id}" failed:`,
            e instanceof Error ? e.message : e,
          )
        }
        continue
      }

      if (item.kind === 'crossfade') {
        await compositeTransitionGroup(
          doc,
          ctx,
          transitionSurfaceProvider,
          item,
          imagesByRequestKey,
          drawn,
          missing,
          presentationScale,
          lensRemapProvider,
          videoEffectStageExecutor,
          grading,
        )
        continue
      }

      if (item.kind === 'title') {
        if (item.title.elements.length > 0) await compositeProceduralLayer(doc, ctx, transitionSurfaceProvider, item, item.blendMode, presentationScale, videoEffectStageExecutor, grading)
        drawn.push(item.clip.id)
        continue
      }

      if (item.kind === 'text') {
        try {
          await compositeVideoTrackBus(doc, ctx, transitionSurfaceProvider, item.trackEffects, item.blendMode, presentationScale, async (target, blend) => {
            await compositeProceduralLayer(
              doc, target, transitionSurfaceProvider, item, blend,
              presentationScale, videoEffectStageExecutor, grading,
            )
          }, grading)
          drawn.push(item.clip.id)
        } catch (e) {
          rethrowVideoEffectStageExecutionError(e)
          console.warn(
            `[render] drawing text clip "${item.clip.id}" failed:`,
            e instanceof Error ? e.message : e,
          )
          missing.push(item.clip.id)
        }
        continue
      }

      if (item.kind === 'caption') {
        try {
          drawTextPayload(
            ctx,
            doc,
            item.paint.text,
            item.paint.transform,
            item.paint.visual,
            item.paint.opacity,
            NORMAL_BLEND_MODE,
          )
          drawn.push(item.paint.id)
        } catch (e) {
          console.warn(
            `[render] drawing caption "${item.paint.id}" failed:`,
            e instanceof Error ? e.message : e,
          )
          missing.push(item.paint.id)
        }
        continue
      }

      const request = item.request
      const clip = request.clip
      const image = imagesByRequestKey.get(videoCompositionRequestKey(request)) ?? null
      if (!image) {
        missing.push(clip.id)
        continue
      }
      try {
        await compositeVideoTrackBus(doc, ctx, transitionSurfaceProvider, item.trackEffects, item.blendMode, presentationScale, async (target, blend) => {
          const correctedImage = correctedSourceForClip(clip, image, lensRemapProvider, transitionSurfaceProvider.pixelEffectsGpu)
          const effectStagePlan = request.effectStagePlan
          const plannedSurfaces = effectStagePlan?.requiresOrderedPixelPath
            ? orderedPixelSurfaces(transitionSurfaceProvider)
            : null
          if (plannedSurfaces && effectStagePlan) {
            await compositeIsolatedMediaLayer(
              doc,
              target,
              plannedSurfaces,
              request,
              correctedImage,
              blend,
              presentationScale,
              (legCtx, size) => applyPlannedEffectsToSurface(
                legCtx,
                effectStagePlan,
                videoEffectStageExecutor,
                size.width,
                size.height,
                doc,
                item.frame,
                grading,
                transitionSurfaceProvider.pixelEffectsGpu,
              ),
            )
          } else if (
            effectStagePlan?.requiresOrderedPixelPath
            && videoEffectStageExecutor?.bypassPolicy === 'fail'
          ) {
            throw new VideoEffectStageExecutionError(
              'Canvas pixel access is unavailable for fail-closed plugin composition',
            )
          } else if (requiresPixelEffects(gradingPixels ? transitionSurfaceProvider.get().leg.ctx : target, clip, grading)) {
            await compositeIsolatedMediaLayer(
              doc,
              target,
              transitionSurfaceProvider.get(),
              request,
              correctedImage,
              blend,
              presentationScale,
              (legCtx, size) => applyPixelEffectsToSurface(
                legCtx,
                clip,
                size.width,
                size.height,
                doc,
                grading,
                transitionSurfaceProvider.pixelEffectsGpu,
              ),
            )
          } else {
            drawClip(target, doc, request, correctedImage, blend)
          }
        }, grading)
        drawn.push(clip.id)
      } catch (e) {
        rethrowLensRemapUnavailable(e)
        rethrowVideoEffectStageExecutionError(e)
        // e.g. the bitmap was closed under us — record and keep compositing.
        console.warn(
          `[render] drawing clip "${clip.id}" failed:`,
          e instanceof Error ? e.message : e,
        )
        missing.push(clip.id)
      }
    }
  } finally {
    ctx.restore()
  }

  return { drawn, missing }
}

const MAX_CACHED_TEXT_LAYOUTS_PER_CONTEXT = 64
const MAX_CACHED_TEXT_BYTES_PER_CONTEXT = 8 * 1024 * 1024
interface TextLayoutCache {
  readonly owner: WeakRef<TimelineDoc>
  readonly entries: Map<string, { readonly lines: readonly string[]; readonly bytes: number }>
  bytes: number
}
const textLayoutCaches = new WeakMap<object, TextLayoutCache>()

/** Called by a render owner on replacement, resize and completed disposal. */
export function clearTextLayoutCaches(contexts: readonly (Composite2D | null)[]): void {
  for (const context of contexts) if (context) textLayoutCaches.delete(context)
}

function textLines(
  ctx: TextComposite2D,
  text: TextProps,
  doc: TimelineDoc,
): readonly string[] {
  const { innerWidth, maxLines } = textLayoutMetrics(text)
  const key = [
    text.content,
    text.fontFamily,
    text.fontSizePx,
    text.bold,
    text.italic,
    innerWidth,
    maxLines,
  ].join('\u0000')
  let cache = textLayoutCaches.get(ctx as object)
  if (!cache || cache.owner.deref() !== doc) {
    cache = { owner: new WeakRef(doc), entries: new Map(), bytes: 0 }
    textLayoutCaches.set(ctx as object, cache)
  }
  const cached = cache.entries.get(key)
  if (cached) return cached.lines
  const lines = wrapTextLines(
    text.content,
    innerWidth,
    maxLines,
    (value) => ctx.measureText(value).width,
  )
  // UTF-16 payload plus conservative string/array/map entry headers. This is a
  // retained-data bound, not a claim about the browser's actual heap allocator.
  const bytes = 96 + key.length * 2 + lines.reduce((total, line) => total + 32 + line.length * 2, 0)
  if (bytes <= MAX_CACHED_TEXT_BYTES_PER_CONTEXT) {
    cache.entries.set(key, { lines, bytes })
    cache.bytes += bytes
  }
  while (cache.entries.size > MAX_CACHED_TEXT_LAYOUTS_PER_CONTEXT || cache.bytes > MAX_CACHED_TEXT_BYTES_PER_CONTEXT) {
    const oldest = cache.entries.keys().next().value
    if (oldest === undefined) break
    cache.bytes -= cache.entries.get(oldest)!.bytes
    cache.entries.delete(oldest)
  }
  return lines
}

/** Paint one procedural overlay with the same transform model as media. */
function drawTextClip(
  ctx: Composite2D,
  doc: TimelineDoc,
  clip: Clip,
  opacity: number,
  blendMode: BlendModeResolution,
): void {
  const text = clip.text
  if (!text) throw new TypeError('Text composition item has no text payload.')
  drawTextPayload(
    ctx,
    doc,
    text,
    clip.transform,
    clipVisualSettings(clip),
    opacity,
    blendMode,
  )
}

/** Shared Canvas2D text layout/composition for text clips and captions. */
function drawTextPayload(
  ctx: Composite2D,
  doc: TimelineDoc,
  text: TextProps,
  transform: Transform,
  visual: ClipVisualSettings,
  opacity: number,
  blendMode: BlendModeResolution,
): void {
  if (!supportsTextDrawing(ctx)) {
    throw new TypeError('The compositor context does not support text drawing.')
  }
  const validationError = textPropsValidationError(text)
  if (validationError) throw new RangeError(validationError)

  const anchorX = transform.anchorX * text.boxWidthPx
  const anchorY = transform.anchorY * text.boxHeightPx
  const canvasX = (doc.width - text.boxWidthPx) / 2 + anchorX + transform.x
  const canvasY = (doc.height - text.boxHeightPx) / 2 + anchorY + transform.y
  const { lineHeight } = textLayoutMetrics(text)
  const x = text.align === 'left'
    ? text.paddingPx
    : text.align === 'right'
      ? text.boxWidthPx - text.paddingPx
      : text.boxWidthPx / 2

  ctx.save()
  try {
    ctx.globalAlpha = opacity
    applyCanvasBlendMode(ctx, blendMode)
    ctx.translate(canvasX, canvasY)
    ctx.rotate((transform.rotation * Math.PI) / 180)
    ctx.scale(
      transform.scaleX * (visual.flipHorizontal ? -1 : 1),
      transform.scaleY * (visual.flipVertical ? -1 : 1),
    )
    ctx.translate(-anchorX, -anchorY)
    const cropX = visual.crop.left * text.boxWidthPx
    const cropY = visual.crop.top * text.boxHeightPx
    const cropWidth = text.boxWidthPx * (1 - visual.crop.left - visual.crop.right)
    const cropHeight = text.boxHeightPx * (1 - visual.crop.top - visual.crop.bottom)
    ctx.beginPath()
    ctx.rect(cropX, cropY, cropWidth, cropHeight)
    ctx.clip()
    if (text.backgroundEnabled) {
      ctx.fillStyle = text.backgroundColor
      ctx.fillRect(0, 0, text.boxWidthPx, text.boxHeightPx)
    }
    ctx.font = textCanvasFont(text)
    ctx.textAlign = text.align
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    const lines = textLines(ctx, text, doc)
    for (let index = 0; index < lines.length; index++) {
      const y = text.paddingPx + index * lineHeight
      if (text.outlineEnabled && text.outlineWidthPx > 0) {
        ctx.shadowColor = '#00000000'
        ctx.shadowBlur = 0
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = 0
        ctx.strokeStyle = text.outlineColor
        ctx.lineWidth = text.outlineWidthPx
        ctx.strokeText(lines[index], x, y)
      }
      ctx.fillStyle = text.color
      ctx.shadowColor = text.shadowEnabled ? text.shadowColor : '#00000000'
      ctx.shadowBlur = text.shadowEnabled ? text.shadowBlurPx : 0
      ctx.shadowOffsetX = text.shadowEnabled ? text.shadowOffsetXPx : 0
      ctx.shadowOffsetY = text.shadowEnabled ? text.shadowOffsetYPx : 0
      ctx.fillText(lines[index], x, y)
    }
  } finally {
    ctx.restore()
  }
}

function drawTitleElement(ctx: Composite2D, doc: TimelineDoc, paint: TitlePaintElement): void {
  const { element } = paint
  if (paint.kind === 'text') {
    drawTextPayload(ctx, doc, paint.text, element.transform, element.visual, 1, NORMAL_BLEND_MODE)
    return
  }
  if (!ctx.beginPath || !ctx.rect || !ctx.clip || !ctx.fill || !ctx.stroke || !ctx.ellipse) {
    throw new TypeError('The compositor context does not support title shape drawing.')
  }
  const { transform, visual, shape } = paint.element
  const width = shape.boxWidthPx, height = shape.boxHeightPx
  const anchorX = transform.anchorX * width, anchorY = transform.anchorY * height
  ctx.save()
  try {
    ctx.globalAlpha = 1
    applyCanvasBlendMode(ctx, NORMAL_BLEND_MODE)
    ctx.translate((doc.width - width) / 2 + anchorX + transform.x, (doc.height - height) / 2 + anchorY + transform.y)
    ctx.rotate(transform.rotation * Math.PI / 180)
    ctx.scale(transform.scaleX * (visual.flipHorizontal ? -1 : 1), transform.scaleY * (visual.flipVertical ? -1 : 1))
    ctx.translate(-anchorX, -anchorY)
    ctx.beginPath()
    ctx.rect(visual.crop.left * width, visual.crop.top * height,
      width * (1 - visual.crop.left - visual.crop.right), height * (1 - visual.crop.top - visual.crop.bottom))
    ctx.clip()
    ctx.beginPath()
    if (paint.element.kind === 'rectangle') ctx.rect(0, 0, width, height)
    else ctx.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, Math.PI * 2)
    ctx.fillStyle = shape.fillColor
    ctx.fill()
    if (shape.outlineEnabled && shape.outlineWidthPx > 0) {
      ctx.strokeStyle = shape.outlineColor
      ctx.lineWidth = shape.outlineWidthPx
      ctx.lineJoin = 'round'
      ctx.stroke()
    }
  } finally { ctx.restore() }
}

/** Opacity belongs to the complete element. Reuse group before any track bus
 * starts borrowing it; element opacity one preserves the legacy direct draw.
 */
function drawTitleElements(
  surfaces: TransitionSurfaces, doc: TimelineDoc, elements: readonly TitlePaintElement[],
  scale: { readonly x: number; readonly y: number },
): void {
  const size = surfaceSize(doc, scale)
  inPresentationSpace(surfaces.leg.ctx, scale, () => {
    clearSurface(surfaces.leg.ctx, doc)
    for (const paint of elements) {
      if (paint.element.opacity <= 0) continue
      if (paint.element.opacity === 1) {
        drawTitleElement(surfaces.leg.ctx, doc, paint)
        continue
      }
      try {
        inPresentationSpace(surfaces.group.ctx, scale, () => {
          clearSurface(surfaces.group.ctx, doc)
          drawTitleElement(surfaces.group.ctx, doc, paint)
        })
        blitSurface(
          surfaces.leg.ctx,
          surfaces.group.canvas,
          size,
          doc,
          paint.element.opacity,
          NORMAL_BLEND_MODE,
        )
      } finally { releaseSurfacePixels(surfaces.group.ctx, doc, scale) }
    }
  })
}

function idsNotIn(left: ClipId[], right: ClipId[]): ClipId[] {
  const seen = new Set(left)
  return right.filter((id) => !seen.has(id))
}

/**
 * Render complete legs before weighting or spatial clipping. Apply the
 * track bus and blend the isolated transition over lower tracks once.
 */
async function compositeTransitionGroup(
  doc: TimelineDoc,
  destination: Composite2D,
  surfaceProvider: TransitionSurfaceProvider,
  item: CrossfadeCompositionItem,
  imagesByRequestKey: ReadonlyMap<string, RenderFrameSource | null>,
  drawn: ClipId[],
  missing: ClipId[],
  presentationScale: { readonly x: number; readonly y: number },
  lensRemapProvider: LensRemapProvider | null | undefined,
  videoEffectStageExecutor: VideoEffectStageExecutor | null | undefined,
  grading?: ColorGradingFrame,
): Promise<void> {
  const { requests, transitionType, progress, blendMode, frame: timelineFrame, trackEffects = [] } = item
  const dip = transitionType === 'dip-to-black' || transitionType === 'dip-to-white'
  const ready: ClipId[] = []
  const size = surfaceSize(doc, presentationScale)
  let borrowedSurfaces: TransitionSurfaces | null = null

  try {
    const surfaces = surfaceProvider.get()
    borrowedSurfaces = surfaces
    inPresentationSpace(surfaces.group.ctx, presentationScale, () => {
      const group = surfaces.group.ctx
      clearSurface(group, doc)
      if (dip) {
        // A third, solid leg needs no surface. Add the weighted clip below
        // using plus so transparent pixels still show the lower tracks.
        group.globalAlpha = 1 - Math.abs(2 * progress - 1)
        group.globalCompositeOperation = 'source-over'
        group.fillStyle = transitionType === 'dip-to-black' ? '#000000' : '#ffffff'
        group.fillRect(0, 0, doc.width, doc.height)
      }
    })

    for (const request of requests) {
      if (request.opacity <= 0 || request.weight <= 0) continue
      const image = imagesByRequestKey.get(videoCompositionRequestKey(request)) ?? null
      if (!image) {
        missing.push(request.clip.id)
        continue
      }

      try {
        const correctedImage = correctedSourceForClip(
          request.clip,
          image,
          lensRemapProvider,
          surfaceProvider.pixelEffectsGpu,
        )
        const orderedPixelPath = request.effectStagePlan?.requiresOrderedPixelPath === true
          && supportsCanvasEffectPixels(surfaces.leg.ctx)
        if (
          request.effectStagePlan?.requiresOrderedPixelPath
          && !orderedPixelPath
          && videoEffectStageExecutor?.bypassPolicy === 'fail'
        ) {
          throw new VideoEffectStageExecutionError(
            'Canvas pixel access is unavailable for fail-closed plugin transition composition',
          )
        }
        const pixelEffects = orderedPixelPath
          || requiresPixelEffects(surfaces.leg.ctx, request.clip, grading)
        inPresentationSpace(surfaces.leg.ctx, presentationScale, () => {
          clearSurface(surfaces.leg.ctx, doc)
          drawClip(
            surfaces.leg.ctx,
            doc,
            request,
            correctedImage,
            NORMAL_BLEND_MODE,
            !pixelEffects,
            pixelEffects ? 1 : request.opacity,
          )
        })
        if (orderedPixelPath) {
          await applyPlannedEffectsToSurface(
            surfaces.leg.ctx,
            request.effectStagePlan!,
            videoEffectStageExecutor,
            size.width,
            size.height,
            doc,
            timelineFrame,
            grading,
            surfaceProvider.pixelEffectsGpu,
          )
        } else {
          await applyPixelEffectsToSurface(
            surfaces.leg.ctx,
            request.clip,
            size.width,
            size.height,
            doc,
            grading,
            surfaceProvider.pixelEffectsGpu,
          )
        }

        const group = surfaces.group.ctx
        const opacity = request.weight * (pixelEffects ? request.opacity : 1)
        if (transitionType === 'crossfade' || dip) {
          inPresentationSpace(group, presentationScale, () => {
            group.globalAlpha = opacity
            group.globalCompositeOperation = 'lighter'
            group.drawImage(surfaces.leg.canvas, 0, 0, size.width, size.height, 0, 0, doc.width, doc.height)
          })
        } else {
          // Crop both completed legs at one shared physical pixel boundary.
          // Wipes keep source coordinates, pushes take the opposite edge.
          const leftward = transitionType === 'wipe-left' || transitionType === 'slide-left'
          const slide = transitionType === 'slide-left' || transitionType === 'slide-right'
          const incoming = request.role === 'to'
          const reveal = Math.round(progress * size.width)
          const width = incoming ? reveal : size.width - reveal
          const dx = incoming === leftward ? size.width - width : 0
          const sx = slide ? size.width - width - dx : dx
          group.save()
          try {
            group.globalAlpha = opacity
            group.globalCompositeOperation = 'source-over'
            if (width > 0) group.drawImage(surfaces.leg.canvas, sx, 0, width, size.height, dx, 0, width, size.height)
          } finally { group.restore() }
        }
        ready.push(request.clip.id)
      } catch (e) {
        rethrowLensRemapUnavailable(e)
        rethrowVideoEffectStageExecutionError(e)
        console.warn(
          `[render] drawing transition clip "${request.clip.id}" failed:`,
          e instanceof Error ? e.message : e,
        )
        missing.push(request.clip.id)
      }
    }

    if (ready.length === 0 && !dip) return
    await applyVideoBusToSurface(surfaces.group.ctx, trackEffects, doc, presentationScale, grading, surfaceProvider.pixelEffectsGpu)

    blitSurface(destination, surfaces.group.canvas, size, doc, 1, blendMode)
    drawn.push(...ready)
  } catch (e) {
    rethrowLensRemapUnavailable(e)
    rethrowVideoEffectStageExecutionError(e)
    console.warn(
      '[render] drawing isolated transition group failed:',
      e instanceof Error ? e.message : e,
    )
    missing.push(...idsNotIn(
      missing,
      requests
        .filter((request) => request.opacity > 0 && request.weight > 0)
        .map((request) => request.clip.id),
    ))
  } finally {
    if (borrowedSurfaces) {
      releaseSurfacePixels(borrowedSurfaces.leg.ctx, doc, presentationScale)
      releaseSurfacePixels(borrowedSurfaces.group.ctx, doc, presentationScale)
    }
  }
}

function inPresentationSpace(
  ctx: Composite2D,
  scale: { readonly x: number; readonly y: number },
  draw: () => void,
): void {
  ctx.save()
  try {
    if (scale.x !== 1 || scale.y !== 1) ctx.scale(scale.x, scale.y)
    draw()
  } finally {
    ctx.restore()
  }
}

function clearSurface(ctx: Composite2D, doc: TimelineDoc): void {
  ctx.save()
  try {
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.clearRect(0, 0, doc.width, doc.height)
  } finally {
    ctx.restore()
  }
}

interface SurfaceSize {
  readonly width: number
  readonly height: number
}

/** Pixel size of a presentation-scaled scratch surface for this document. */
function surfaceSize(
  doc: Pick<TimelineDoc, 'width' | 'height'>,
  scale: { readonly x: number; readonly y: number },
): SurfaceSize {
  return {
    width: Math.max(1, Math.round(doc.width * scale.x)),
    height: Math.max(1, Math.round(doc.height * scale.y)),
  }
}

/**
 * Paint one completed presentation-sized scratch surface over the whole
 * document. A null blend mode writes plain source-over without a probe.
 */
function blitSurface(
  target: Composite2D,
  source: CanvasImageSource,
  size: SurfaceSize,
  doc: Pick<TimelineDoc, 'width' | 'height'>,
  opacity: number,
  blendMode: BlendModeResolution | null,
): void {
  target.save()
  try {
    target.globalAlpha = opacity
    if (blendMode) applyCanvasBlendMode(target, blendMode)
    else target.globalCompositeOperation = 'source-over'
    target.drawImage(
      source,
      0,
      0,
      size.width,
      size.height,
      0,
      0,
      doc.width,
      doc.height,
    )
  } finally {
    target.restore()
  }
}

/**
 * Draw one clip's image with its Transform + opacity. The image's natural
 * size is its pixel size; the default placement (identity Transform)
 * centers it in the composition. Order around the anchor: scale, then
 * rotate, then translate — expressed to Canvas2D in reverse because
 * context transforms compose right-to-left.
 */
function drawClip(
  ctx: Composite2D,
  doc: TimelineDoc,
  request: VideoFrameRequest,
  image: CanvasImageSource,
  blendMode: BlendModeResolution,
  applyEffects = true,
  opacity = request.opacity,
): void {
  const clip: Clip = request.clip
  const t = clip.transform
  const visual = clipVisualSettings(clip)
  const { width: imageWidth, height: imageHeight } = canvasImageSourceSize(image)
  if (
    typeof imageWidth !== 'number'
    || typeof imageHeight !== 'number'
    || !Number.isFinite(imageWidth)
    || !Number.isFinite(imageHeight)
  ) {
    throw new Error('render source dimensions are unavailable')
  }
  // Anchor point in image pixels.
  const anchorX = t.anchorX * imageWidth
  const anchorY = t.anchorY * imageHeight
  // Where the anchor lands on the canvas: centered default + x/y offset.
  const canvasX = (doc.width - imageWidth) / 2 + anchorX + t.x
  const canvasY = (doc.height - imageHeight) / 2 + anchorY + t.y

  ctx.save()
  try {
    ctx.globalAlpha = opacity
    applyCanvasBlendMode(ctx, blendMode)
    if (applyEffects) applyCanvasEffectStack(ctx, clip)
    ctx.translate(canvasX, canvasY)
    ctx.rotate((t.rotation * Math.PI) / 180)
    ctx.scale(
      t.scaleX * (visual.flipHorizontal ? -1 : 1),
      t.scaleY * (visual.flipVertical ? -1 : 1),
    )
    const crop = visual.crop
    if (crop.left === 0 && crop.right === 0 && crop.top === 0 && crop.bottom === 0) {
      ctx.drawImage(image, -anchorX, -anchorY)
    } else {
      const sourceX = crop.left * imageWidth
      const sourceY = crop.top * imageHeight
      const sourceWidth = imageWidth * (1 - crop.left - crop.right)
      const sourceHeight = imageHeight * (1 - crop.top - crop.bottom)
      ctx.drawImage(
        image,
        sourceX,
        sourceY,
        sourceWidth,
        sourceHeight,
        -anchorX + sourceX,
        -anchorY + sourceY,
        sourceWidth,
        sourceHeight,
      )
    }
  } finally {
    ctx.restore()
  }
}

/**
 * Isolate one complete media layer on the leg surface, run its pixel effect
 * step there, then blend the finished layer onto `destination` once.
 */
async function compositeIsolatedMediaLayer(
  doc: TimelineDoc,
  destination: Composite2D,
  surfaces: TransitionSurfaces,
  request: VideoFrameRequest,
  image: CanvasImageSource,
  blendMode: BlendModeResolution,
  presentationScale: { readonly x: number; readonly y: number },
  applyEffects: (ctx: Composite2D, size: SurfaceSize) => Promise<void>,
): Promise<void> {
  const size = surfaceSize(doc, presentationScale)
  try {
    inPresentationSpace(surfaces.leg.ctx, presentationScale, () => {
      clearSurface(surfaces.leg.ctx, doc)
      drawClip(
        surfaces.leg.ctx,
        doc,
        request,
        image,
        NORMAL_BLEND_MODE,
        false,
        1,
      )
    })
    await applyEffects(surfaces.leg.ctx, size)
    blitSurface(
      destination,
      surfaces.leg.canvas,
      size,
      doc,
      request.opacity,
      blendMode,
    )
  } finally {
    releaseSurfacePixels(surfaces.leg.ctx, doc, presentationScale)
  }
}

/** Best-effort release of scratch pixels without transferring surface ownership. */
function releaseSurfacePixels(
  ctx: Composite2D,
  doc: TimelineDoc,
  presentationScale: { readonly x: number; readonly y: number },
): void {
  try {
    inPresentationSpace(ctx, presentationScale, () => clearSurface(ctx, doc))
  } catch {
    // The render result already records the drawing failure; cleanup must not mask it.
  }
}

/** Render procedural text into one transparent layer, then blend it once. */
async function compositeProceduralLayer(
  doc: TimelineDoc,
  destination: Composite2D,
  surfaceProvider: TransitionSurfaceProvider,
  item: TextOverlayPlanItem | TitleCompositionPlanItem,
  blendMode: BlendModeResolution,
  presentationScale: { readonly x: number; readonly y: number },
  videoEffectStageExecutor: VideoEffectStageExecutor | null | undefined,
  grading?: ColorGradingFrame,
): Promise<void> {
  const { clip, opacity, effectStagePlan, frame: timelineFrame } = item
  const surfaces = surfaceProvider.get()
  const size = surfaceSize(doc, presentationScale)
  try {
    if (item.kind === 'title') {
      drawTitleElements(surfaces, doc, item.title.elements, presentationScale)
    } else {
      inPresentationSpace(surfaces.leg.ctx, presentationScale, () => {
        clearSurface(surfaces.leg.ctx, doc)
        drawTextClip(surfaces.leg.ctx, doc, clip, 1, NORMAL_BLEND_MODE)
      })
    }

    const orderedPixelPath = effectStagePlan?.requiresOrderedPixelPath === true
      && supportsCanvasEffectPixels(surfaces.leg.ctx)
    if (
      effectStagePlan?.requiresOrderedPixelPath
      && !orderedPixelPath
      && videoEffectStageExecutor?.bypassPolicy === 'fail'
    ) {
      throw new VideoEffectStageExecutionError(
        'Canvas pixel access is unavailable for fail-closed plugin text composition',
      )
    }
    const pixelCorrection = orderedPixelPath || requiresPixelEffects(surfaces.leg.ctx, clip, grading)
    if (orderedPixelPath) {
      await applyPlannedEffectsToSurface(
        surfaces.leg.ctx,
        effectStagePlan,
        videoEffectStageExecutor,
        size.width,
        size.height,
        doc,
        timelineFrame,
        grading,
        surfaceProvider.pixelEffectsGpu,
      )
    } else if (pixelCorrection) {
      await applyPixelEffectsToSurface(
        surfaces.leg.ctx,
        clip,
        size.width,
        size.height,
        doc,
        grading,
        surfaceProvider.pixelEffectsGpu,
      )
    }

    const paintCompletedLayer = async (target: Composite2D, blend: BlendModeResolution) => {
      target.save()
      try {
        target.globalAlpha = opacity
        applyCanvasBlendMode(target, blend)
        // Filter the completed transparent text layer once. Applying filters
        // while painting its background/stroke/fill primitives changes their
        // overlap semantics and compounds the authored stack.
        if (!pixelCorrection) applyCanvasEffectStack(target, clip)
        target.drawImage(
          surfaces.leg.canvas,
          0,
          0,
          size.width,
          size.height,
          0,
          0,
          doc.width,
          doc.height,
        )
      } finally { target.restore() }
    }
    // Title element scratch is fully released before the track bus borrows group.
    if (item.kind === 'title') await compositeVideoTrackBus(doc, destination, surfaceProvider, item.trackEffects, blendMode, presentationScale, paintCompletedLayer, grading)
    else await paintCompletedLayer(destination, blendMode)
  } finally {
    releaseSurfacePixels(surfaces.leg.ctx, doc, presentationScale)
  }
}

function applyCanvasBlendMode(
  ctx: Composite2D,
  blendMode: BlendModeResolution,
): void {
  const capability = probeCanvasBlendMode(ctx, blendMode.effective)
  ctx.globalCompositeOperation = capability.operation
}

/**
 * Apply an ordered effect chain to the next draw only. The caller owns a
 * save/restore boundary. Empty, disabled, invalid, and unsupported stacks do
 * not write `filter`, preserving the exact historical no-effect path.
 */
function applyCanvasEffectStack(ctx: Composite2D, clip: Clip): void {
  const supportsCanvasFilter = supportsCanvasEffectFilter(ctx)
  const resolution = resolveCanvasEffectStack(
    clip.effects.filter((effect) => !isColorGradingType(effect.type)),
    supportsCanvasFilter,
    supportsCanvasEffectPixels(ctx),
  )
  if (resolution.filter !== null && supportsCanvasFilter) ctx.filter = resolution.filter
}

function requiresPixelEffects(ctx: Composite2D, clip: Clip, grading?: ColorGradingFrame): boolean {
  return resolveCanvasEffectStack(
    clip.effects,
    supportsCanvasEffectFilter(ctx),
    supportsCanvasEffectPixels(ctx),
    grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT,
  ).pixelEffects.length > 0
}

async function applyPlannedEffectsToSurface(
  ctx: Composite2D,
  plan: VideoEffectStagePlan,
  executor: VideoEffectStageExecutor | null | undefined,
  width: number,
  height: number,
  doc: Pick<TimelineDoc, 'width' | 'height' | 'frameRate'>,
  timelineFrame: number,
  grading?: ColorGradingFrame,
  gpu?: PixelEffectsGpuProvider,
): Promise<void> {
  if (
    !supportsCanvasEffectPixels(ctx)
    || !ctx.getImageData
    || !ctx.putImageData
  ) {
    throw new Error('Canvas pixel access is unavailable for ordered effect composition')
  }
  // Plugins own a single transactional working copy across the entire stack.
  gpu?.releaseStorage()
  const pixelGrading = plan.stages.some((stage) => stage.kind === 'builtin' && stage.effect.enabled && isColorGradingType(stage.effect.type)) ? grading : undefined
  const imageData = readEffectPixels(ctx, width, height, pixelGrading)
  await applyVideoEffectStagePlanToRgba(imageData.data, plan, executor, {
    timelineFrame,
    frameRate: doc.frameRate,
    surfaceWidth: width,
    surfaceHeight: height,
    projectWidth: doc.width,
    projectHeight: doc.height,
  }, grading)
  grading?.check()
  writeEffectPixels(ctx, imageData, pixelGrading)
}

async function applyPixelEffectsToSurface(
  ctx: Composite2D,
  clip: Clip,
  width: number,
  height: number,
  doc: Pick<TimelineDoc, 'width' | 'height'>,
  grading?: ColorGradingFrame,
  gpu?: PixelEffectsGpuProvider,
): Promise<void> {
  const resolution = resolveCanvasEffectStack(
    clip.effects,
    supportsCanvasEffectFilter(ctx),
    supportsCanvasEffectPixels(ctx),
    grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT,
  )
  if (resolution.pixelEffects.length === 0) return
  if (
    !supportsCanvasEffectPixels(ctx)
    || !ctx.getImageData
    || !ctx.putImageData
  ) {
    throw new Error('Canvas pixel access became unavailable during effect composition')
  }
  await applySurfacePixelEffects(ctx, resolution.pixelEffects, {
    surfaceWidth: width, surfaceHeight: height, projectWidth: doc.width, projectHeight: doc.height,
  }, grading, gpu)
}

/**
 * Apply one full-frame adjustment by borrowing the existing leg surface.
 * This adds no persistent 4K allocation: the same scratch surface already
 * owned by transition, text, lens, and ordered-effect composition is reused.
 */
async function compositePostCompositeAdjustment(
  doc: TimelineDoc,
  destination: Composite2D,
  surfaceProvider: TransitionSurfaceProvider,
  adjustment: AdjustmentItem,
  presentationScale: { readonly x: number; readonly y: number },
  grading?: ColorGradingFrame,
): Promise<void> {
  const surfaces = surfaceProvider.get()
  const resolution = resolvePostCompositeEffectStack(
    adjustment.effects,
    supportsCanvasEffectPixels(surfaces.leg.ctx),
    grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT,
  )
  if (resolution.pixelEffects.length === 0) return
  if (!destination.canvas) {
    throw new Error('destination canvas access is unavailable')
  }
  if (
    !supportsCanvasEffectPixels(surfaces.leg.ctx)
    || !surfaces.leg.ctx.getImageData
    || !surfaces.leg.ctx.putImageData
  ) return

  const size = surfaceSize(doc, presentationScale)
  try {
    surfaces.leg.ctx.save()
    try {
      surfaces.leg.ctx.globalAlpha = 1
      surfaces.leg.ctx.globalCompositeOperation = 'source-over'
      surfaces.leg.ctx.clearRect(0, 0, size.width, size.height)
      surfaces.leg.ctx.drawImage(
        destination.canvas,
        0,
        0,
        size.width,
        size.height,
        0,
        0,
        size.width,
        size.height,
      )
    } finally {
      surfaces.leg.ctx.restore()
    }

    await applySurfacePixelEffects(surfaces.leg.ctx, resolution.pixelEffects, {
      surfaceWidth: size.width, surfaceHeight: size.height, projectWidth: doc.width, projectHeight: doc.height,
    }, grading, surfaceProvider.pixelEffectsGpu)

    blitSurface(
      destination,
      surfaces.leg.canvas,
      size,
      doc,
      adjustment.opacity,
      null,
    )
  } finally {
    releaseSurfacePixels(surfaces.leg.ctx, doc, presentationScale)
  }
}

/** Process the opacity-complete bus after all source/plugin work settles. */
async function applyVideoBusToSurface(ctx: Composite2D, effects: readonly EffectDescriptor[], doc: TimelineDoc, scale: { readonly x: number; readonly y: number }, grading?: ColorGradingFrame, gpu?: PixelEffectsGpuProvider): Promise<void> {
  const resolution = resolveVideoBusEffects(effects, true, grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT)
  if (resolution.pixelEffects.length === 0) return
  if (!ctx.getImageData || !ctx.putImageData) throw new VideoEffectStageExecutionError('Canvas pixel access is unavailable for video-bus effects.')
  const { width, height } = surfaceSize(doc, scale)
  try {
    await applySurfacePixelEffects(ctx, resolution.pixelEffects, {
      surfaceWidth: width, surfaceHeight: height, projectWidth: doc.width, projectHeight: doc.height,
    }, grading, gpu)
  } catch (cause) { rethrowVideoEffectStageExecutionError(cause); throw new VideoEffectStageExecutionError('Video-bus pixel processing failed.', cause) }
}

/** Leg/source helpers settle before this owner processes the opacity-complete group. */
async function compositeVideoTrackBus(
  doc: TimelineDoc, destination: Composite2D, provider: TransitionSurfaceProvider,
  effects: readonly EffectDescriptor[] | undefined, blend: BlendModeResolution,
  scale: { readonly x: number; readonly y: number },
  paint: (target: Composite2D, blend: BlendModeResolution) => Promise<void>,
  grading?: ColorGradingFrame,
): Promise<void> {
  if (!effects?.length || resolveVideoBusEffects(effects, true, grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT).pixelEffects.length === 0) { await paint(destination, blend); return }
  const { group } = provider.get()
  try {
    group.ctx.save()
    try {
      group.ctx.scale(scale.x, scale.y)
      clearSurface(group.ctx, doc)
      await paint(group.ctx, NORMAL_BLEND_MODE)
    } finally { group.ctx.restore() }
    await applyVideoBusToSurface(group.ctx, effects, doc, scale, grading, provider.pixelEffectsGpu)
    blitSurface(destination, group.canvas, surfaceSize(doc, scale), doc, 1, blend)
  } finally { releaseSurfacePixels(group.ctx, doc, scale) }
}

/** Opaque sequence/instance results borrow the existing readback-friendly leg. */
async function compositeOpaqueVideoBus(doc: TimelineDoc, destination: Composite2D, provider: TransitionSurfaceProvider, effects: readonly EffectDescriptor[], scale: { readonly x: number; readonly y: number }, grading?: ColorGradingFrame): Promise<void> {
  if (resolveVideoBusEffects(effects, true, grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT).pixelEffects.length === 0) return
  if (!destination.canvas) throw new VideoEffectStageExecutionError('Canvas source access is unavailable for video-bus effects.')
  const { leg } = provider.get()
  const size = surfaceSize(doc, scale)
  try {
    leg.ctx.save()
    try {
      leg.ctx.globalAlpha = 1; leg.ctx.globalCompositeOperation = 'source-over'
      leg.ctx.clearRect(0, 0, size.width, size.height)
      leg.ctx.drawImage(destination.canvas, 0, 0, size.width, size.height, 0, 0, size.width, size.height)
    } finally { leg.ctx.restore() }
    await applyVideoBusToSurface(leg.ctx, effects, doc, scale, grading, provider.pixelEffectsGpu)
    blitSurface(destination, leg.canvas, size, doc, 1, null)
  } finally { releaseSurfacePixels(leg.ctx, doc, scale) }
}

/** Scratch contexts have identity transforms here. Publish exactly once, synchronously,
 * before a non-preserved WebGL drawing buffer can be invalidated. */
async function applySurfacePixelEffects(
  ctx: Composite2D,
  effects: readonly CanvasPixelEffect[],
  geometry: PixelEffectGeometry,
  grading?: ColorGradingFrame,
  gpu?: PixelEffectsGpuProvider,
): Promise<void> {
  const hasGrading = effects.some(isColorGradingPixel)
  const pixelGrading = hasGrading ? grading : undefined
  if (hasGrading && !grading) throw new ColorGradingExecutionError('Color grading has no active render owner.')
  grading?.check()
  if (gpu && ctx.canvas && !ctx.isContextLost?.()) {
    let output: CanvasImageSource | null = null
    try {
      output = gpu.render(ctx.canvas, effects, geometry, grading?.runtime)
    } catch (error) {
      // Preserve cancellation and authoritative grading failures, even with
      // an injected provider that throws on a browser capability failure.
      rethrowVideoEffectStageExecutionError(error)
    }
    if (output && !ctx.isContextLost?.()) {
      grading?.check()
      ctx.save()
      try {
        ctx.globalAlpha = 1
        ctx.globalCompositeOperation = 'copy'
        ctx.drawImage(output, 0, 0)
        return
      } catch {
        // A rejected source draw leaves the original scratch available for CPU retry.
      } finally { ctx.restore() }
    }
  }
  gpu?.releaseStorage()
  const data = readEffectPixels(ctx, geometry.surfaceWidth, geometry.surfaceHeight, pixelGrading)
  if (pixelGrading) await pixelGrading.runtime.apply(data.data, effects, geometry, pixelGrading.check)
  else applyOrderedPixelEffectsToRgba(data.data, effects, geometry)
  grading?.check()
  writeEffectPixels(ctx, data, pixelGrading)
}

function readEffectPixels(ctx: Composite2D, width: number, height: number, grading?: ColorGradingFrame): ImageData {
  try {
    grading?.check()
    if (grading && ctx.isContextLost?.()) throw new Error('Canvas context was lost.')
    if (!ctx.getImageData) throw new Error('Canvas pixel readback is unavailable.')
    return ctx.getImageData(0, 0, width, height)
  } catch (cause) { if (cause instanceof ColorGradingCancelledError) throw cause; if (grading) throw new ColorGradingExecutionError('Color grading cannot read Canvas pixels.', cause); throw cause }
}
function writeEffectPixels(ctx: Composite2D, data: ImageData, grading?: ColorGradingFrame): void {
  try {
    grading?.check()
    if (grading && ctx.isContextLost?.()) throw new Error('Canvas context was lost.')
    if (!ctx.putImageData) throw new Error('Canvas pixel writeback is unavailable.')
    ctx.putImageData(data, 0, 0)
  } catch (cause) { if (cause instanceof ColorGradingCancelledError) throw cause; if (grading) throw new ColorGradingExecutionError('Color grading cannot publish Canvas pixels.', cause); throw cause }
}
