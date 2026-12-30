import type { Clip, TimelineDoc } from '../../domain/schema'
import type { VideoFrameRequest } from '../../domain/crossfadePlan'
import { clipVisualSettings } from '../../domain/clipInspector'
import {
  canvasImageSourceSize,
  LensRemapUnavailableError,
  type LensRemapProvider,
} from '../lensRemap'
import type { BlendModeResolution } from '../../domain/blendModes'
import type { Composite2D, TransitionSurfaces, PixelEffectsGpuProvider } from './types'
import {
  NORMAL_BLEND_MODE,
  inPresentationSpace,
  clearSurface,
  type SurfaceSize,
  surfaceSize,
  blitSurface,
  releaseSurfacePixels,
  applyCanvasBlendMode,
} from './surfaces'
import { applyCanvasEffectStack } from './effects'

export function correctedSourceForClip(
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

/**
 * Draw one clip's image with its Transform + opacity. The image's natural
 * size is its pixel size; the default placement (identity Transform)
 * centers it in the composition. Order around the anchor: scale, then
 * rotate, then translate — expressed to Canvas2D in reverse because
 * context transforms compose right-to-left.
 */
export function drawClip(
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
export async function compositeIsolatedMediaLayer(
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
