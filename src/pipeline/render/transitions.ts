import { isDipTransition, isVisibleTransitionLeg } from '../../domain/crossfadePlan'
import type { ColorGradingFrame } from '../colorGradingRuntime'
import type { ClipId, TimelineDoc } from '../../domain/schema'
import {
  videoCompositionRequestKey,
  type CrossfadeCompositionItem,
} from '../../domain/videoCompositionPlan'
import { rethrowLensRemapUnavailable, type LensRemapProvider } from '../lensRemap'
import { supportsCanvasEffectPixels } from '../../domain/effectStack'
import {
  VideoEffectStageExecutionError,
  type VideoEffectStageExecutor,
} from '../videoEffectStageExecution'
import type {
  RenderFrameSource,
  Composite2D,
  TransitionSurfaces,
  TransitionSurfaceProvider,
} from './types'
import {
  NORMAL_BLEND_MODE,
  inPresentationSpace,
  clearSurface,
  surfaceSize,
  blitSurface,
  releaseSurfacePixels,
} from './surfaces'
import {
  rethrowVideoEffectStageExecutionError,
  requiresPixelEffects,
  applyPlannedEffectsToSurface,
  applyPixelEffectsToSurface,
  applyVideoBusToSurface,
} from './effects'
import { correctedSourceForClip, drawClip } from './mediaLayers'

export class TransitionCompositionError extends VideoEffectStageExecutionError {
  constructor(transitionId: string, cause: unknown) {
    super(`Could not composite transition "${transitionId}".`, cause)
    this.name = 'TransitionCompositionError'
  }
}

function idsNotIn(left: ClipId[], right: ClipId[]): ClipId[] {
  const seen = new Set(left)
  return right.filter((id) => !seen.has(id))
}

/**
 * Render complete legs before weighting or spatial clipping. Apply the
 * track bus and blend the isolated transition over lower tracks once.
 */
function assertStrictTransitionContext(
  ctx: Composite2D,
  transitionId: string,
): void {
  if (ctx.isContextLost?.()) {
    throw new TransitionCompositionError(
      transitionId,
      new Error('Canvas 2D context was lost during transition composition'),
    )
  }
}

export async function compositeTransitionGroup(
  doc: TimelineDoc,
  destination: Composite2D,
  surfaceProvider: TransitionSurfaceProvider,
  item: CrossfadeCompositionItem,
  imagesByRequestKey: ReadonlyMap<string, RenderFrameSource | null>,
  drawn: ClipId[],
  missing: ClipId[],
  strict: boolean,
  presentationScale: { readonly x: number; readonly y: number },
  lensRemapProvider: LensRemapProvider | null | undefined,
  videoEffectStageExecutor: VideoEffectStageExecutor | null | undefined,
  grading?: ColorGradingFrame,
): Promise<void> {
  const { requests, transitionType, progress, blendMode, frame: timelineFrame, trackEffects = [] } = item
  const dip = isDipTransition(transitionType)
  const ready: ClipId[] = []
  const size = surfaceSize(doc, presentationScale)
  let borrowedSurfaces: TransitionSurfaces | null = null

  try {
    const surfaces = surfaceProvider.get()
    borrowedSurfaces = surfaces
    if (strict) {
      assertStrictTransitionContext(destination, item.transitionId)
      assertStrictTransitionContext(surfaces.leg.ctx, item.transitionId)
      assertStrictTransitionContext(surfaces.group.ctx, item.transitionId)
    }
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
      if (!isVisibleTransitionLeg(request)) continue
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
        if (strict) throw new TransitionCompositionError(item.transitionId, e)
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
    if (strict) {
      assertStrictTransitionContext(surfaces.leg.ctx, item.transitionId)
      assertStrictTransitionContext(surfaces.group.ctx, item.transitionId)
      assertStrictTransitionContext(destination, item.transitionId)
    }
    drawn.push(...ready)
  } catch (e) {
    rethrowLensRemapUnavailable(e)
    rethrowVideoEffectStageExecutionError(e)
    // A solid dip midpoint has no visible clip IDs to mark missing.
    if (strict || !requests.some(isVisibleTransitionLeg)) throw new TransitionCompositionError(item.transitionId, e)
    console.warn(
      '[render] drawing isolated transition group failed:',
      e instanceof Error ? e.message : e,
    )
    missing.push(...idsNotIn(
      missing,
      requests
        .filter(isVisibleTransitionLeg)
        .map((request) => request.clip.id),
    ))
  } finally {
    if (borrowedSurfaces) {
      releaseSurfacePixels(borrowedSurfaces.leg.ctx, doc, presentationScale)
      releaseSurfacePixels(borrowedSurfaces.group.ctx, doc, presentationScale)
    }
  }
}
