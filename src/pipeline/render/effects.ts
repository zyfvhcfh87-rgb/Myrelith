import {
  ColorGradingExecutionError,
  ColorGradingCancelledError,
  type ColorGradingFrame,
} from '../colorGradingRuntime'
import {
  EMPTY_COLOR_GRADING_CONTEXT,
  isColorGradingPixel,
  isColorGradingType,
} from '../../domain/colorGradingEffects'
import type { VideoCompositionPlan } from '../../domain/videoCompositionPlan'
import { resolveVideoBusEffects } from '../../domain/videoBusStage'
import type { AdjustmentItem, Clip, EffectDescriptor, TimelineDoc } from '../../domain/schema'
import type { BlendModeResolution } from '../../domain/blendModes'
import {
  type CanvasPixelEffect,
  resolveCanvasEffectStack,
  resolvePostCompositeEffectStack,
  supportsCanvasEffectFilter,
  supportsCanvasEffectPixels,
} from '../../domain/effectStack'
import { applyOrderedPixelEffectsToRgba, type PixelEffectGeometry } from '../../domain/effectPixels'
import type { VideoEffectStagePlan } from '../../domain/pluginVideoEffectStagePlan'
import {
  applyVideoEffectStagePlanToRgba,
  VideoEffectStageExecutionError,
  type VideoEffectStageExecutor,
} from '../videoEffectStageExecution'
import type {
  Composite2D,
  TransitionSurfaces,
  TransitionSurfaceProvider,
  PixelEffectsGpuProvider,
} from './types'
import {
  NORMAL_BLEND_MODE,
  clearSurface,
  surfaceSize,
  blitSurface,
  releaseSurfacePixels,
} from './surfaces'

export function rethrowVideoEffectStageExecutionError(error: unknown): void {
  if (error instanceof VideoEffectStageExecutionError || error instanceof ColorGradingExecutionError || error instanceof ColorGradingCancelledError) throw error
}

function orderedPlanEffectStacks(plan: VideoCompositionPlan): readonly (readonly EffectDescriptor[])[] {
  const stacks: (readonly EffectDescriptor[])[] = []
  for (const item of plan.items) {
    if (item.kind === 'title' && !item.title.elements.length) continue
    if (item.kind === 'clip') {
      stacks.push(item.request.clip.effects)
      if (item.trackEffects?.length) stacks.push(item.trackEffects)
    } else if (item.kind === 'crossfade') {
      for (const request of item.requests) {
        if (request.weight > 0 && request.opacity > 0) stacks.push(request.clip.effects)
      }
      if (item.trackEffects?.length) stacks.push(item.trackEffects)
    } else if (item.kind === 'text' || item.kind === 'title') {
      stacks.push(item.clip.effects)
      if (item.trackEffects?.length) stacks.push(item.trackEffects)
    } else if (item.kind === 'adjustment') {
      stacks.push(item.adjustment.effects)
    } else if (item.kind === 'video-bus') {
      stacks.push(item.effects)
    }
  }
  return stacks
}

/**
 * A 3D LUT in one stack can feed a downstream pixel effect in a track,
 * adjustment or master stack that amplifies ±1/255 float32 rounding deltas
 * (such as an RGB curve, color wheel, color adjust, sharpen or another LUT).
 * Contractive spatial passes (vignette, box-blur) have Lipschitz constant <= 1
 * and stay GPU-accelerated with <= 1/255 error.
 */
export function requiresCpuLutComposition(plan: VideoCompositionPlan, grading: ColorGradingFrame): boolean {
  let seen3dLut = false
  for (const stack of orderedPlanEffectStacks(plan)) {
    const pixelEffects = resolveCanvasEffectStack(stack, true, true, grading.context).pixelEffects
    if (pixelEffects.length === 0) continue
    if (
      seen3dLut
      && pixelEffects.some((effect) => effect.kind !== 'vignette' && effect.kind !== 'box-blur')
    ) {
      return true
    }
    if (!seen3dLut) {
      for (const effect of pixelEffects) {
        if (effect.kind !== 'cube-lut') continue
        const lookup = grading.runtime.borrowLookup(effect)
        if (lookup.kind === 'lut' && lookup.value.kind === '3d') {
          seen3dLut = true
          break
        }
      }
    }
  }
  return false
}

/** Null selects the visible legacy built-in path without calling the plugin. */
export function orderedPixelSurfaces(
  provider: TransitionSurfaceProvider,
): TransitionSurfaces | null {
  const surfaces = provider.get()
  return supportsCanvasEffectPixels(surfaces.leg.ctx) ? surfaces : null
}

/**
 * Apply an ordered effect chain to the next draw only. The caller owns a
 * save/restore boundary. Empty, disabled, invalid, and unsupported stacks do
 * not write `filter`, preserving the exact historical no-effect path.
 */
export function applyCanvasEffectStack(ctx: Composite2D, clip: Clip): void {
  const supportsCanvasFilter = supportsCanvasEffectFilter(ctx)
  const resolution = resolveCanvasEffectStack(
    clip.effects.filter((effect) => !isColorGradingType(effect.type)),
    supportsCanvasFilter,
    supportsCanvasEffectPixels(ctx),
  )
  if (resolution.filter !== null && supportsCanvasFilter) ctx.filter = resolution.filter
}

export function requiresPixelEffects(ctx: Composite2D, clip: Clip, grading?: ColorGradingFrame): boolean {
  return resolveCanvasEffectStack(
    clip.effects,
    supportsCanvasEffectFilter(ctx),
    supportsCanvasEffectPixels(ctx),
    grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT,
  ).pixelEffects.length > 0
}

export async function applyPlannedEffectsToSurface(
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

export async function applyPixelEffectsToSurface(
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
export async function compositePostCompositeAdjustment(
  doc: TimelineDoc,
  destination: Composite2D,
  surfaceProvider: TransitionSurfaceProvider,
  adjustment: AdjustmentItem,
  presentationScale: { readonly x: number; readonly y: number },
  strict: boolean,
  grading?: ColorGradingFrame,
): Promise<void> {
  const resolution = resolvePostCompositeEffectStack(
    adjustment.effects,
    true,
    grading?.context ?? EMPTY_COLOR_GRADING_CONTEXT,
  )
  if (resolution.pixelEffects.length === 0) return
  const surfaces = surfaceProvider.get()
  if (!destination.canvas) {
    throw new Error('destination canvas access is unavailable')
  }
  if (!supportsCanvasEffectPixels(surfaces.leg.ctx)) {
    if (strict) throw new Error('Canvas pixel access is unavailable for adjustment composition.')
    return
  }

  const size = surfaceSize(doc, presentationScale)
  try {
    if (strict && (destination.isContextLost?.() || surfaces.leg.ctx.isContextLost?.())) {
      throw new Error('Adjustment canvas context was lost.')
    }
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
    if (strict && (destination.isContextLost?.() || surfaces.leg.ctx.isContextLost?.())) {
      throw new Error('Adjustment canvas context was lost.')
    }
  } finally {
    releaseSurfacePixels(surfaces.leg.ctx, doc, presentationScale)
  }
}

/** Process the opacity-complete bus after all source/plugin work settles. */
export async function applyVideoBusToSurface(ctx: Composite2D, effects: readonly EffectDescriptor[], doc: TimelineDoc, scale: { readonly x: number; readonly y: number }, grading?: ColorGradingFrame, gpu?: PixelEffectsGpuProvider): Promise<void> {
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
export async function compositeVideoTrackBus(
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
export async function compositeOpaqueVideoBus(doc: TimelineDoc, destination: Composite2D, provider: TransitionSurfaceProvider, effects: readonly EffectDescriptor[], scale: { readonly x: number; readonly y: number }, grading?: ColorGradingFrame): Promise<void> {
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
