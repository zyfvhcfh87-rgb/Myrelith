import type { ColorGradingFrame } from '../colorGradingRuntime'
import type {
  Clip,
  ClipVisualSettings,
  TextProps,
  TimelineDoc,
  Transform,
} from '../../domain/schema'
import { textCanvasFont, textLayoutMetrics, wrapTextLines } from '../../domain/textLayout'
import type { TitlePaintElement } from '../../domain/titleComposition'
import { textPropsValidationError } from '../../domain/textOverlay'
import type {
  TextOverlayPlanItem,
  TitleCompositionPlanItem,
} from '../../domain/videoCompositionPlan'
import { clipVisualSettings } from '../../domain/clipInspector'
import type { BlendModeResolution } from '../../domain/blendModes'
import { supportsCanvasEffectPixels } from '../../domain/effectStack'
import {
  VideoEffectStageExecutionError,
  type VideoEffectStageExecutor,
} from '../videoEffectStageExecution'
import type { Composite2D, TransitionSurfaces, TransitionSurfaceProvider } from './types'
import {
  NORMAL_BLEND_MODE,
  inPresentationSpace,
  clearSurface,
  surfaceSize,
  blitSurface,
  releaseSurfacePixels,
  applyCanvasBlendMode,
} from './surfaces'
import {
  applyCanvasEffectStack,
  requiresPixelEffects,
  applyPlannedEffectsToSurface,
  applyPixelEffectsToSurface,
  compositeVideoTrackBus,
} from './effects'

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
export function drawTextPayload(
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

/** Render procedural text into one transparent layer, then blend it once. */
export async function compositeProceduralLayer(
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
