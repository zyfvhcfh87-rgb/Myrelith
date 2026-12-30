import type { RenderWorkerRuntimeTelemetrySnapshot } from '../render-protocol'

/** `Name: message` for Errors, so posted diagnostics keep the error class. */
export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

type ResourceStats = {
  videoSources: number
  videoDecoders: number
  pendingBitmapCopies: number
  streamingFrameBitmaps: number
  estimatedStreamingFrameBytes: number
  pendingStaticImageOpens: number
  retainedStaticImages: number
  retainedStaticImageBytes: number
  scratchSurfaceBytes: number
  transitionSurfaceBytes: number
  colorGrading: RenderWorkerRuntimeTelemetrySnapshot['colorGrading']
}

export type RuntimeTelemetry = ReturnType<typeof createRuntimeTelemetry>

/** Per-worker counters. Sample the live resource ledgers only on request. */
export function createRuntimeTelemetry() {
  let runtimeTelemetryEnabled = false
  let renderQueueDepth = 0
  let renderQueueMaxDepth = 0
  let decodeQueueDepth = 0
  let decodeQueueMaxDepth = 0
  let cacheHits = 0
  let cacheMisses = 0
  let decodedVideoFrameCloses = 0
  let streamingBitmapCloses = 0
  let staticImageSourceCloses = 0

  function setRuntimeTelemetry(enabled: boolean): void {
    runtimeTelemetryEnabled = enabled
    renderQueueDepth = 0
    renderQueueMaxDepth = 0
    decodeQueueDepth = 0
    decodeQueueMaxDepth = 0
    cacheHits = 0
    cacheMisses = 0
    decodedVideoFrameCloses = 0
    streamingBitmapCloses = 0
    staticImageSourceCloses = 0
  }

  function enterRenderQueue(): void {
    if (!runtimeTelemetryEnabled) return
    renderQueueDepth++
    renderQueueMaxDepth = Math.max(renderQueueMaxDepth, renderQueueDepth)
  }

  function leaveRenderQueue(): void {
    if (!runtimeTelemetryEnabled) return
    renderQueueDepth = Math.max(0, renderQueueDepth - 1)
  }

  async function trackedDecode<T>(run: () => Promise<T>): Promise<T> {
    if (!runtimeTelemetryEnabled) return run()
    decodeQueueDepth++
    decodeQueueMaxDepth = Math.max(decodeQueueMaxDepth, decodeQueueDepth)
    try {
      return await run()
    } finally {
      decodeQueueDepth--
    }
  }

  function countCacheHit(): void {
    if (runtimeTelemetryEnabled) cacheHits++
  }

  function countCacheMiss(): void {
    if (runtimeTelemetryEnabled) cacheMisses++
  }

  function countStreamingBitmapClose(): void {
    if (runtimeTelemetryEnabled) streamingBitmapCloses++
  }

  function countStaticImageSourceClose(): void {
    if (runtimeTelemetryEnabled) staticImageSourceCloses++
  }

  function countDecodedFrameClose(): void {
    if (runtimeTelemetryEnabled) decodedVideoFrameCloses++
  }

  function snapshot(stats: ResourceStats): RenderWorkerRuntimeTelemetrySnapshot {
    const {
      videoSources, videoDecoders, pendingBitmapCopies, pendingStaticImageOpens,
      retainedStaticImages, retainedStaticImageBytes, colorGrading,
      streamingFrameBitmaps, estimatedStreamingFrameBytes,
      scratchSurfaceBytes, transitionSurfaceBytes,
    } = stats
    return {
      enabled: runtimeTelemetryEnabled,
      colorGrading,
      active: {
        videoSources,
        videoDecoders,
        pendingBitmapCopies,
        pendingStaticImageOpens,
      },
      queues: {
        renderDepth: renderQueueDepth,
        renderMaxDepth: renderQueueMaxDepth,
        decodeDepth: decodeQueueDepth,
        decodeMaxDepth: decodeQueueMaxDepth,
      },
      caches: { hits: cacheHits, misses: cacheMisses },
      decodedMedia: {
        retainedStaticImages,
        retainedStaticImageBytes,
      },
      derivedCaches: {
        streamingFrameBitmaps,
        estimatedStreamingFrameBytes,
        scratchSurfaceBytes,
        transitionSurfaceBytes,
      },
      closes: {
        decodedVideoFrames: decodedVideoFrameCloses,
        streamingBitmaps: streamingBitmapCloses,
        staticImageSources: staticImageSourceCloses,
      },
    }
  }

  return {
    setRuntimeTelemetry,
    enterRenderQueue,
    leaveRenderQueue,
    trackedDecode,
    countCacheHit,
    countCacheMiss,
    countStreamingBitmapClose,
    countStaticImageSourceClose,
    countDecodedFrameClose,
    snapshot,
  }
}
