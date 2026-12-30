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

import { ColorGradingCancelledError, ColorGradingExecutionError, type ColorGradingFrame } from './colorGradingRuntime'
import { colorGradingPlanError, colorGradingPlanNeedsPixels } from '../domain/colorGradingBudget'
import { videoPixelWorkBudget } from '../domain/videoPixelWorkBudget'
import { renderWorkSurfaceBudget } from '../domain/renderSurfaceBudget'
import { EMPTY_COLOR_GRADING_CONTEXT } from '../domain/colorGradingEffects'
import { titleCompositionBudgetError } from '../domain/titleComposition'
import type { ClipId, TimelineDoc } from '../domain/schema'
import type { PresentationProfile } from '../domain/presentationProfile'
import {
  videoCompositionRequests,
  videoCompositionRequestKey,
  type VideoCompositionPlan,
} from '../domain/videoCompositionPlan'
import { rethrowLensRemapUnavailable, type LensRemapProvider } from './lensRemap'
import { supportsCanvasEffectPixels } from '../domain/effectStack'
import {
  VideoEffectStageExecutionError,
  type VideoEffectStageExecutor,
} from './videoEffectStageExecution'
import type {
  RenderFrameSource,
  FrameSource,
  Composite2D,
  TransitionSurfaceProvider,
  CompositeResult,
} from './render/types'
import { NORMAL_BLEND_MODE } from './render/surfaces'
import {
  rethrowVideoEffectStageExecutionError,
  orderedPixelSurfaces,
  requiresPixelEffects,
  requiresCpuLutComposition,
  applyPlannedEffectsToSurface,
  applyPixelEffectsToSurface,
  compositePostCompositeAdjustment,
  compositeVideoTrackBus,
  compositeOpaqueVideoBus,
} from './render/effects'
import { correctedSourceForClip, drawClip, compositeIsolatedMediaLayer } from './render/mediaLayers'
import { drawTextPayload, compositeProceduralLayer } from './render/textAndTitles'
import { compositeTransitionGroup } from './render/transitions'

export type { VideoEffectStageExecutor } from './videoEffectStageExecution'

export type {
  RenderFrameSource,
  FrameSource,
  Composite2D,
  CompositeSurface,
  TransitionSurfaces,
  TransitionSurfaceProvider,
  PixelEffectsGpuProvider,
  CompositeResult,
} from './render/types'
export { clearTextLayoutCaches } from './render/textAndTitles'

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
  // Retain the strict export policy even when this frame has no grading
  // pixels and can release its grading owner below.
  const strict = presentation?.reason === 'export' || grading?.policy === 'fail'
    || videoEffectStageExecutor?.bypassPolicy === 'fail'
  const gradingPixels = colorGradingPlanNeedsPixels(plan, gradingContext)
  let pixelsAvailable = true
  if (gradingPixels) {
    try {
      pixelsAvailable = supportsCanvasEffectPixels(transitionSurfaceProvider.get().leg.ctx)
    } catch (cause) {
      rethrowVideoEffectStageExecutionError(cause)
      throw new VideoEffectStageExecutionError('Could not acquire grading surfaces.', cause)
    }
  }
  const gradingError = colorGradingPlanError(plan, presentation?.outputWidth ?? doc.width, presentation?.outputHeight ?? doc.height,
    gradingContext, grading?.policy ?? 'fail', pixelsAvailable)
  if (gradingError) throw new ColorGradingExecutionError(gradingError)
  if (!gradingPixels) { grading?.runtime.clearCache(); grading = undefined }
  if (grading && transitionSurfaceProvider.pixelEffectsGpu && requiresCpuLutComposition(plan, grading)) {
    transitionSurfaceProvider.pixelEffectsGpu.releaseStorage()
    const owner = transitionSurfaceProvider
    transitionSurfaceProvider = { get: () => owner.get() }
  }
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
            strict,
            grading,
          )
        } catch (e) {
          if (e instanceof ColorGradingCancelledError || e instanceof VideoEffectStageExecutionError) throw e
          if (strict) throw new VideoEffectStageExecutionError(`Adjustment "${item.adjustment.id}" failed.`, e)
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
          strict,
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
