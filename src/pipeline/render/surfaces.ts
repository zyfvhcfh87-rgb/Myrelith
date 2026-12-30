import type { TimelineDoc } from '../../domain/schema'
import {
  DEFAULT_BLEND_MODE,
  resolveBlendMode,
  type BlendModeResolution,
} from '../../domain/blendModes'
import { probeCanvasBlendMode } from '../blendModeCapabilities'
import type { Composite2D } from './types'

export const NORMAL_BLEND_MODE = resolveBlendMode(DEFAULT_BLEND_MODE)

export function inPresentationSpace(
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

export function clearSurface(ctx: Composite2D, doc: TimelineDoc): void {
  ctx.save()
  try {
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.clearRect(0, 0, doc.width, doc.height)
  } finally {
    ctx.restore()
  }
}

export interface SurfaceSize {
  readonly width: number
  readonly height: number
}

/** Pixel size of a presentation-scaled scratch surface for this document. */
export function surfaceSize(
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
export function blitSurface(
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

/** Best-effort release of scratch pixels without transferring surface ownership. */
export function releaseSurfacePixels(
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

export function applyCanvasBlendMode(
  ctx: Composite2D,
  blendMode: BlendModeResolution,
): void {
  const capability = probeCanvasBlendMode(ctx, blendMode.effective)
  ctx.globalCompositeOperation = capability.operation
}
