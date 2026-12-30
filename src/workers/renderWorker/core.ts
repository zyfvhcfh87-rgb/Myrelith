/** Coordinate per-worker media revisions, presentation generations and shutdown. */

import type { AssetId, ClipId } from '../../domain/schema'
import {
  videoCompositionRequests,
  videoCompositionRequestKey,
} from '../../domain/videoCompositionPlan'
import type { FrameSource, RenderFrameSource } from '../../pipeline/render'
import type {
  RenderFrameMessage,
  StreamingCompositeSourceEntry,
  ToRenderWorker,
} from '../render-protocol'
import { WorkerVideoSourceOpenError, type WorkerVideoSource } from '../video-source'
import { throwIfRejected } from '../settledResults'
import type { RenderWorkerEnv } from './contracts'
import type { ClipDecodeIdentity, StaticImageLoan, StreamingLoan } from './state'
import { describeError, createRuntimeTelemetry } from './telemetry'
import { createPluginEffects } from './pluginEffects'
import {
  type DocClipChange,
  collectClipDecodeIdentities,
  createStreamingAssets,
} from './streamingAssets'
import { staticImageFailure, createStaticImages } from './staticImages'
import { createPresentation } from './effectsAndScopes'

export function createRenderWorkerCore(env: RenderWorkerEnv): {
  handleMessage(msg: ToRenderWorker): Promise<void>
  revisionEntryCounts(): { assets: number; playbackLanes: number }
} {
  /**
   * Decode identities of `doc`'s video clips, derived once when it is
   * installed. The worker owns its structured-cloned doc and never mutates
   * it, so this stays exact until the next setDoc replaces both together.
   */
  let docClipIdentities: ReadonlyMap<ClipId, ClipDecodeIdentity> = new Map()

  /** Bumped by every render/setDoc/open/releaseAsset/close; stale
   * composites and parked seek cursors check it and unwind. */
  let generation = 0

  /** Invalidates asset opens/configures that outlive a worker-wide close. */
  let workerLifecycle = 0
  /** Worker-global tokens prevent ABA when per-key revision entries retire. */
  let revisionToken = 0

  const assetRevisions = new Map<AssetId, number>()
  const currentGeneration = () => generation
  const currentLifecycle = () => workerLifecycle
  const telemetry = createRuntimeTelemetry()
  const { countCacheHit, countCacheMiss } = telemetry
  const plugins = createPluginEffects(env, currentGeneration)
  const video = createStreamingAssets(env, telemetry, currentGeneration, nextRevisionToken)
  const images = createStaticImages(env, telemetry, {
    currentLifecycle,
    assetRevisionIsCurrent,
    retireAssetSources,
    withAssetRevision,
  })
  const presentation = createPresentation(env, telemetry, {
    currentGeneration,
    currentLifecycle,
    pluginEffectExecutor: plugins.pluginEffectExecutor,
    borrowSources,
  })

  function nextRevisionToken(): number {
    revisionToken++
    if (!Number.isSafeInteger(revisionToken)) {
      throw new RangeError('Render worker revision token overflow')
    }
    return revisionToken
  }

  function nextAssetRevision(assetId: AssetId): number {
    const revision = nextRevisionToken()
    assetRevisions.set(assetId, revision)
    return revision
  }

  function clearAssetRevision(assetId: AssetId, revision: number): void {
    if (assetRevisions.get(assetId) === revision) {
      assetRevisions.delete(assetId)
    }
  }

  function assetRevisionIsCurrent(
    assetId: AssetId,
    revision: number,
    lifecycle: number,
  ): boolean {
    return assetRevisions.get(assetId) === revision && workerLifecycle === lifecycle
  }

  /** Invalidate presentation work without cancelling persistent playback lanes. */
  function supersede(): number {
    generation++
    video.cancelActiveSeeks()
    plugins.cancelPendingPluginEffects()
    return generation
  }

  /**
   * Retire every current source for `assetId` on behalf of `revision`.
   * Resolves false when a newer operation took the asset over; a cleanup
   * failure then belongs to that stale revision and goes to `onStaleFailure`
   * instead of rejecting the newer owner's waiter.
   */
  async function retireAssetSources(
    assetId: AssetId,
    revision: number,
    lifecycle: number,
    onStaleFailure: (error: unknown) => void = () => undefined,
  ): Promise<boolean> {
    env.invalidateDecoderSource(assetId)
    supersede()
    try {
      await video.removeStreamingAsset(assetId)
      await images.removeStaticImageAsset(assetId)
    } catch (error) {
      if (!assetRevisionIsCurrent(assetId, revision, lifecycle)) {
        onStaleFailure(error)
        return false
      }
      throw error
    }
    return assetRevisionIsCurrent(assetId, revision, lifecycle)
  }

  /** Run one asset operation under a fresh revision that newer ones supersede. */
  async function withAssetRevision(
    assetId: AssetId,
    run: (revision: number, lifecycle: number) => Promise<void>,
  ): Promise<void> {
    const revision = nextAssetRevision(assetId)
    images.abortPendingStaticImageOpen(assetId)
    const lifecycle = workerLifecycle
    try {
      await run(revision, lifecycle)
    } finally {
      clearAssetRevision(assetId, revision)
    }
  }

  async function openAssetAtRevision(
    msg: Extract<ToRenderWorker, { type: 'openAsset' }>,
    revision: number,
    lifecycle: number,
  ): Promise<void> {
    if (!await retireAssetSources(msg.assetId, revision, lifecycle)) return

    let source: WorkerVideoSource
    try {
      source = await env.openVideoSource(msg.blob, msg.assetId, msg.budget)
    } catch (error) {
      if (!assetRevisionIsCurrent(msg.assetId, revision, lifecycle)) return
      env.invalidateDecoderSource(msg.assetId)
      throw error
    }
    if (!assetRevisionIsCurrent(msg.assetId, revision, lifecycle)) {
      try {
        await source.close()
      } catch {
        // This open lost its revision; never reject the newer asset waiter.
      }
      return
    }

    video.install(msg.assetId, source)
    env.post({
      type: 'assetConfigured',
      assetId: msg.assetId,
      setupId: msg.setupId,
    })
  }

  function handleOpenAsset(
    msg: Extract<ToRenderWorker, { type: 'openAsset' }>,
  ): Promise<void> {
    return withAssetRevision(msg.assetId, (revision, lifecycle) =>
      openAssetAtRevision(msg, revision, lifecycle),
    )
  }

  function handleReleaseAsset(assetId: AssetId): Promise<void> {
    return withAssetRevision(assetId, async (revision, lifecycle) => {
      await retireAssetSources(assetId, revision, lifecycle, (error) => {
        // This cleanup belonged to a source that a newer open already
        // replaced. Keep the diagnostic global so it cannot reject or
        // disconnect that newer asset generation.
        if (workerLifecycle === lifecycle) {
          env.post({
            type: 'error',
            message: `stale release cleanup failed for asset ${assetId}: ${describeError(error)}`,
          })
        }
      })
    })
  }

  function handleRenderFrame(msg: RenderFrameMessage): Promise<void> {
    // A newer request supersedes only visible presentation. Playback lanes
    // keep decoding on the serialized chain and can serve the newer request.
    const myGen = supersede()
    // Mode changes and cuts retire obsolete playback cursors immediately, so
    // a parked old decode cannot hold the latest seek behind compositeChain.
    const retirement = video.applyPlaybackPolicy(msg)
    return presentation.renderFrame(msg, myGen, retirement)
  }

  function borrowSources(msg: RenderFrameMessage, myGen: number) {
    const entriesByClip = new Map<ClipId, StreamingCompositeSourceEntry>()
    for (const entry of msg.sources) entriesByClip.set(entry.clipId, entry)

    // Queue clip-keyed entries in the exact order carried by the plan.
    const queues = new Map<string, Array<StreamingCompositeSourceEntry | null>>()
    for (const request of videoCompositionRequests(msg.plan)) {
      const entry = entriesByClip.get(videoCompositionRequestKey(request))
      const key = `${request.clip.assetId}@${request.sourceFrame}`
      const queue = queues.get(key) ?? []
      queue.push(
        entry
        && entry.assetId === request.clip.assetId
        && entry.sourceFrame === request.sourceFrame
          ? entry
          : null,
      )
      queues.set(key, queue)
    }

    const memo = new Map<ClipId, Promise<RenderFrameSource | null>>()
    const staticMemo = new Map<
      AssetId,
      Promise<RenderFrameSource | null>
    >()
    const loans: StreamingLoan[] = []
    const staticLoans: StaticImageLoan[] = []
    const source: FrameSource = {
      getFrame: (assetId, sourceFrame) => {
        const queue = queues.get(`${assetId}@${sourceFrame}`)
        const entry = queue?.shift()
        if (!entry) return Promise.resolve(null)
        if (entry.kind === 'image') {
          const staticState = images.get(entry.assetId)
          if (!staticState) {
            countCacheMiss()
            return Promise.resolve(null)
          }
          const memoizedStatic = staticMemo.get(entry.assetId)
          if (memoizedStatic) {
            countCacheHit()
            return memoizedStatic
          }
          const loan = images.borrowStaticImage(entry.assetId, staticState)
          if (loan) countCacheHit()
          else countCacheMiss()
          if (loan) staticLoans.push(loan)
          const staticSource = Promise.resolve(loan?.source ?? null)
          staticMemo.set(entry.assetId, staticSource)
          return staticSource
        }
        const memoized = memo.get(entry.clipId)
        if (memoized) {
          countCacheHit()
          return memoized
        }
        const state = video.get(entry.assetId)
        if (!state) countCacheMiss()
        const promise: Promise<RenderFrameSource | null> = !state
          ? Promise.resolve(null)
          : msg.mode === 'playback'
            ? video.resolvePlaybackEntry(state, entry, loans, msg.requestId)
            : video.resolveSeekEntry(state, entry, myGen, loans, msg.requestId)
        memo.set(entry.clipId, promise)
        return promise
      },
    }
    return { source, loans, staticLoans }
  }

  async function dispatch(msg: ToRenderWorker): Promise<void> {
    switch (msg.type) {
      case 'init': {
        presentation.init(msg.canvas)
        break
      }
      case 'setColorLuts': {
        supersede()
        presentation.setColorLuts(msg.catalog)
        break
      }
      case 'setDoc': {
        presentation.clearLayouts()
        const previousDoc = presentation.currentDocument()
        const change: DocClipChange = {
          previous: docClipIdentities,
          next: collectClipDecodeIdentities(msg.doc),
          frameRateChanged: previousDoc !== null && (
            previousDoc.frameRate.num !== msg.doc.frameRate.num
            || previousDoc.frameRate.den !== msg.doc.frameRate.den
          ),
        }
        video.invalidatePlaybackPolicyForDoc(change)
        supersede() // an in-flight composite is rendering a stale doc
        docClipIdentities = change.next
        presentation.setDoc(msg.doc)
        await video.prunePlaybackLanes(change)
        break
      }
      case 'setPresentationProfile': {
        presentation.clearLayouts()
        supersede()
        presentation.setPresentationProfile(msg.profile)
        break
      }
      case 'openAsset':
        await handleOpenAsset(msg)
        break
      case 'openImage':
        await images.handleOpenImage(msg)
        break
      case 'releaseAsset':
        await handleReleaseAsset(msg.assetId)
        break
      case 'renderFrame':
        await handleRenderFrame(msg)
        break
      case 'pluginEffectApplied':
      case 'pluginEffectBypassed':
        plugins.handlePluginEffectHostMessage(msg)
        break
      case 'setRuntimeTelemetry':
        telemetry.setRuntimeTelemetry(msg.enabled)
        break
      case 'setVideoScopes':
        presentation.setVideoScopes(msg.enabled, msg.generation)
        break
      case 'requestRuntimeTelemetry':
        env.post({
          type: 'runtimeTelemetry',
          requestId: msg.requestId,
          snapshot: telemetry.snapshot({
            ...video.stats(),
            ...presentation.stats(),
            ...images.stats(),
          }),
        })
        break
      case 'close': {
        workerLifecycle++
        const videoScopeRelease = presentation.beginClose()
        env.invalidateDecoderRuntime()
        supersede()
        assetRevisions.clear()
        const pendingImageOpens = images.abortAll()
        const streaming = video.detachAll()
        const staticRetirements = images.retireAll()
        const results = await Promise.allSettled(
          [
            ...(videoScopeRelease ? [videoScopeRelease] : []),
            presentation.pendingComposites(),
            ...streaming.map((state) => video.teardownStreamingAsset(state)),
            ...staticRetirements,
            ...pendingImageOpens.map((pending) => pending.done),
          ],
        )
        presentation.finishClose()
        env.releaseStreamingBitmapSurface?.()
        throwIfRejected(results, 'Failed to close render worker')
        break
      }
    }
  }

  async function handleMessage(msg: ToRenderWorker): Promise<void> {
    let closeFailedMessage: string | null = null
    try {
      await dispatch(msg)
    } catch (e) {
      // Uncaught async exceptions in a worker are silent to the page —
      // never let one vanish.
      const message = `worker ${msg.type} failed: ${describeError(e)}`
      env.post({
        type: 'error',
        requestId: msg.type === 'renderFrame' ? msg.requestId : undefined,
        assetId:
          msg.type === 'openAsset'
          || msg.type === 'openImage'
          || msg.type === 'releaseAsset'
            ? msg.assetId
            : undefined,
        ...(msg.type === 'openAsset' || msg.type === 'openImage'
          ? { setupId: msg.setupId }
          : {}),
        ...(msg.type === 'openAsset' && e instanceof WorkerVideoSourceOpenError
          ? { mediaFailure: e.failure }
          : msg.type === 'openImage'
            ? { mediaFailure: staticImageFailure(e) }
            : {}),
        message,
      })
      if (msg.type === 'close') closeFailedMessage = message
    } finally {
      if (msg.type === 'close') {
        if (closeFailedMessage !== null) {
          env.post({ type: 'closeFailed', message: closeFailedMessage })
        } else {
          env.post({ type: 'closed' })
        }
      }
    }
  }

  return {
    handleMessage,
    revisionEntryCounts: () => ({
      assets: assetRevisions.size,
      playbackLanes: video.revisionCount(),
    }),
  }
}
