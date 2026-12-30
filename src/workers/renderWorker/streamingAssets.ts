import type { AssetId, ClipId, TimelineDoc } from '../../domain/schema'
import { errorMessage } from '../../domain/errors'
import type { BitmapLike } from '../decode-types'
import type { RenderFrameMessage, StreamingVideoSourceEntry } from '../render-protocol'
import type { DecodedVideoFrame, VideoFrameCursor, WorkerVideoSource } from '../video-source'
import { throwIfRejected } from '../settledResults'
import { PLAYBACK_RESTART_GAP_US, type RenderWorkerEnv } from './contracts'
import type {
  ClipDecodeIdentity,
  OwnedStreamingFrame,
  PlaybackLaneState,
  StreamingAssetState,
  StreamingLoan,
} from './state'
import type { RuntimeTelemetry } from './telemetry'

/** Video-clip decode identities before and after one setDoc. */
export interface DocClipChange {
  readonly previous: ReadonlyMap<ClipId, ClipDecodeIdentity>
  readonly next: ReadonlyMap<ClipId, ClipDecodeIdentity>
  readonly frameRateChanged: boolean
}

export function collectClipDecodeIdentities(
  value: TimelineDoc,
): Map<ClipId, ClipDecodeIdentity> {
  const identities = new Map<ClipId, ClipDecodeIdentity>()
  for (const track of value.tracks) {
    if (track.kind !== 'video') continue
    for (const clip of track.clips) {
      identities.set(clip.id, {
        assetId: clip.assetId,
        sourceStart: clip.sourceRange.startFrame,
        sourceDuration: clip.sourceRange.durationFrames,
        timelineStart: clip.timelineRange.startFrame,
        timelineDuration: clip.timelineRange.durationFrames,
      })
    }
  }
  return identities
}

function sameClipDecodeIdentity(
  left: ClipDecodeIdentity | undefined,
  right: ClipDecodeIdentity | undefined,
): boolean {
  return (
    left !== undefined
    && right !== undefined
    && left.assetId === right.assetId
    && left.sourceStart === right.sourceStart
    && left.sourceDuration === right.sourceDuration
    && left.timelineStart === right.timelineStart
    && left.timelineDuration === right.timelineDuration
  )
}

/** Persistent playback lanes and presentation-scoped seeks share one source per asset. */
export function createStreamingAssets(
  env: RenderWorkerEnv,
  telemetry: RuntimeTelemetry,
  currentGeneration: () => number,
  nextRevisionToken: () => number,
) {
  const { trackedDecode, countCacheHit, countCacheMiss } = telemetry
  /** Blob-backed streaming asset states. */
  const streamingAssets = new Map<AssetId, StreamingAssetState>()

  /** Only seek cursors are presentation-scoped and cancelled on supersession. */
  const activeSeekCursors = new Set<VideoFrameCursor>()
  /** Latest playback request's active clip lanes; updated at message arrival. */
  let desiredPlaybackLaneKeys = new Set<string>()
  const playbackLaneRevisions = new Map<string, number>()

  function cancelActiveSeeks(): void {
    const cursors = [...activeSeekCursors]
    activeSeekCursors.clear()
    for (const cursor of cursors) {
      void cursor.close().catch(() => undefined)
    }
  }

  function closeStreamingBitmap(bitmap: BitmapLike | null): void {
    if (!bitmap) return
    bitmap.close()
    telemetry.countStreamingBitmapClose()
  }

  function closeDecodedFrame(frame: DecodedVideoFrame | null): void {
    if (!frame) return
    frame.frame.close()
    telemetry.countDecodedFrameClose()
  }

  function closeOwnedStreamingFrame(frame: OwnedStreamingFrame | null): void {
    closeStreamingBitmap(frame?.bitmap ?? null)
  }

  async function disposePlaybackLane(lane: PlaybackLaneState): Promise<void> {
    if (lane.closed) return
    lane.closed = true
    lane.epoch++
    closeOwnedStreamingFrame(lane.current)
    closeOwnedStreamingFrame(lane.lookahead)
    lane.current = null
    lane.lookahead = null
    await lane.cursor.close()
  }

  async function closePlaybackLane(
    state: StreamingAssetState,
    clipId: ClipId,
  ): Promise<void> {
    const lane = state.lanes.get(clipId)
    if (!lane) return
    state.lanes.delete(clipId)
    await disposePlaybackLane(lane)
  }

  async function teardownStreamingAsset(state: StreamingAssetState): Promise<void> {
    state.epoch++
    const lanes = [...state.lanes.values()]
    state.lanes.clear()
    const closeResults = await Promise.allSettled([
      ...lanes.map((lane) => disposePlaybackLane(lane)),
      state.source.close(),
    ])
    while (state.pendingCopies.size > 0) {
      await Promise.allSettled([...state.pendingCopies])
    }
    throwIfRejected(closeResults, 'Failed to close streaming render asset')
  }

  async function removeStreamingAsset(assetId: AssetId): Promise<void> {
    const state = streamingAssets.get(assetId)
    if (!state) return
    streamingAssets.delete(assetId)
    await teardownStreamingAsset(state)
  }

  function invalidatePlaybackPolicyForDoc(change: DocClipChange): void {
    for (const [clipId, identity] of change.previous) {
      const key = playbackLaneKey(identity.assetId, clipId)
      if (
        desiredPlaybackLaneKeys.has(key)
        && (
          change.frameRateChanged
          || !sameClipDecodeIdentity(identity, change.next.get(clipId))
        )
      ) {
        const revision = bumpPlaybackLaneRevision(key)
        desiredPlaybackLaneKeys.delete(key)
        clearPlaybackLaneRevision(key, revision)
      }
    }
  }

  async function prunePlaybackLanes(change: DocClipChange): Promise<void> {
    const closes: Promise<void>[] = []
    for (const [assetId, state] of streamingAssets) {
      for (const clipId of state.lanes.keys()) {
        const next = change.next.get(clipId)
        const compatible = (
          !change.frameRateChanged
          && sameClipDecodeIdentity(change.previous.get(clipId), next)
          && next?.assetId === assetId
        )
        if (!compatible) {
          desiredPlaybackLaneKeys.delete(playbackLaneKey(assetId, clipId))
          closes.push(closePlaybackLane(state, clipId))
        }
      }
    }
    throwIfRejected(
      await Promise.allSettled(closes),
      'Failed to prune streaming playback lanes',
    )
  }

  async function copyDecodedFrame(
    state: StreamingAssetState,
    decoded: DecodedVideoFrame,
  ): Promise<OwnedStreamingFrame> {
    const job = (async (): Promise<OwnedStreamingFrame> => {
      try {
        return {
          timestampUs: decoded.timestampUs,
          bitmap: await env.createStreamingBitmap(decoded),
        }
      } finally {
        closeDecodedFrame(decoded)
      }
    })()
    state.pendingCopies.add(job)
    try {
      return await job
    } finally {
      state.pendingCopies.delete(job)
    }
  }

  function playbackLaneKey(assetId: AssetId, clipId: ClipId): string {
    return `${assetId}\u0000${clipId}`
  }

  function bumpPlaybackLaneRevision(key: string): number {
    const revision = nextRevisionToken()
    playbackLaneRevisions.set(key, revision)
    return revision
  }

  function clearPlaybackLaneRevision(key: string, revision: number): void {
    if (playbackLaneRevisions.get(key) === revision) {
      playbackLaneRevisions.delete(key)
    }
  }

  function sameLaneKeySet(left: Set<string>, right: Set<string>): boolean {
    if (left.size !== right.size) return false
    for (const key of left) {
      if (!right.has(key)) return false
    }
    return true
  }

  function playbackPolicyAllows(
    entry: StreamingVideoSourceEntry,
    revision: number,
  ): boolean {
    const key = playbackLaneKey(entry.assetId, entry.clipId)
    return (
      (playbackLaneRevisions.get(key) ?? 0) === revision
      && desiredPlaybackLaneKeys.has(key)
    )
  }

  function applyPlaybackPolicy(
    msg: RenderFrameMessage,
  ): Promise<PromiseSettledResult<void>[]> {
    const videoSources = msg.sources.filter(
      (entry): entry is StreamingVideoSourceEntry =>
        entry.kind === 'video' && streamingAssets.has(entry.assetId),
    )
    const nextKeys = msg.mode === 'playback'
      ? new Set(videoSources.map((entry) =>
          playbackLaneKey(entry.assetId, entry.clipId),
        ))
      : new Set<string>()
    const retiredRevisions = new Map<string, number>()
    if (!sameLaneKeySet(desiredPlaybackLaneKeys, nextKeys)) {
      const changedKeys = new Set([...desiredPlaybackLaneKeys, ...nextKeys])
      for (const key of changedKeys) {
        if (desiredPlaybackLaneKeys.has(key) !== nextKeys.has(key)) {
          const revision = bumpPlaybackLaneRevision(key)
          if (!nextKeys.has(key)) retiredRevisions.set(key, revision)
        }
      }
    }
    desiredPlaybackLaneKeys = nextKeys
    for (const [key, revision] of retiredRevisions) {
      clearPlaybackLaneRevision(key, revision)
    }

    const closes: Promise<void>[] = []
    for (const [assetId, state] of streamingAssets) {
      for (const clipId of state.lanes.keys()) {
        if (!nextKeys.has(playbackLaneKey(assetId, clipId))) {
          closes.push(closePlaybackLane(state, clipId))
        }
      }
    }
    return Promise.allSettled(closes)
  }

  function streamingStateIsCurrent(
    assetId: AssetId,
    state: StreamingAssetState,
  ): boolean {
    return streamingAssets.get(assetId) === state
  }

  function playbackLaneIsCurrent(
    entry: StreamingVideoSourceEntry,
    state: StreamingAssetState,
    lane: PlaybackLaneState,
  ): boolean {
    return (
      streamingStateIsCurrent(entry.assetId, state)
      && state.lanes.get(entry.clipId) === lane
      && !lane.closed
    )
  }

  function shouldRestartPlaybackLane(
    lane: PlaybackLaneState,
    entry: StreamingVideoSourceEntry,
  ): boolean {
    if (lane.lastSourceFrame === null || lane.lastTargetTimestampUs === null) {
      return false
    }
    return (
      entry.sourceFrame < lane.lastSourceFrame
      || entry.targetTimestampUs < lane.lastTargetTimestampUs
      || entry.targetTimestampUs - lane.lastTargetTimestampUs > PLAYBACK_RESTART_GAP_US
    )
  }

  function createPlaybackLane(
    state: StreamingAssetState,
    entry: StreamingVideoSourceEntry,
  ): PlaybackLaneState {
    const lane: PlaybackLaneState = {
      clipId: entry.clipId,
      cursor: state.source.openPlaybackLane({
        startTimestampUs: entry.targetTimestampUs,
      }),
      current: null,
      lookahead: null,
      lastSourceFrame: null,
      lastTargetTimestampUs: null,
      epoch: 0,
      ended: false,
      closed: false,
    }
    state.lanes.set(entry.clipId, lane)
    return lane
  }

  async function resolvePlaybackEntry(
    state: StreamingAssetState,
    entry: StreamingVideoSourceEntry,
    loans: StreamingLoan[],
    requestId: number,
  ): Promise<BitmapLike | null> {
    const key = playbackLaneKey(entry.assetId, entry.clipId)
    const policyRevision = playbackLaneRevisions.get(key) ?? 0
    if (!playbackPolicyAllows(entry, policyRevision)) return null
    try {
      let lane = state.lanes.get(entry.clipId)
      if (lane && shouldRestartPlaybackLane(lane, entry)) {
        await closePlaybackLane(state, entry.clipId)
        lane = undefined
      }
      if (
        !streamingStateIsCurrent(entry.assetId, state)
        || !playbackPolicyAllows(entry, policyRevision)
      ) {
        return null
      }
      lane ??= createPlaybackLane(state, entry)
      if (
        lane.current
        && lane.current.timestampUs <= entry.targetTimestampUs
        && (
          lane.lookahead === null
          || lane.lookahead.timestampUs > entry.targetTimestampUs
        )
      ) countCacheHit()
      else countCacheMiss()

      let candidate: DecodedVideoFrame | null = null
      let pendingFuture: DecodedVideoFrame | null = null
      try {
        while (
          playbackLaneIsCurrent(entry, state, lane)
          && playbackPolicyAllows(entry, policyRevision)
        ) {
          const lookahead = lane.lookahead
          if (lookahead) {
            if (lookahead.timestampUs > entry.targetTimestampUs) break
            closeOwnedStreamingFrame(lane.current)
            lane.current = lookahead
            lane.lookahead = null
            continue
          }
          if (lane.ended) break

          const decoded = await trackedDecode(() => lane.cursor.next())
          if (
            !playbackLaneIsCurrent(entry, state, lane)
            || !playbackPolicyAllows(entry, policyRevision)
          ) {
            closeDecodedFrame(decoded)
            try {
              await closePlaybackLane(state, entry.clipId)
            } catch {
              // Intentional invalidation is already taking ownership down.
            }
            return null
          }
          if (!decoded) {
            lane.ended = true
            break
          }
          if (decoded.timestampUs <= entry.targetTimestampUs) {
            closeDecodedFrame(candidate)
            candidate = decoded
            continue
          }
          pendingFuture = decoded

          if (candidate) {
            const selected = candidate
            candidate = null
            const current = await copyDecodedFrame(state, selected)
            if (
              !playbackLaneIsCurrent(entry, state, lane)
              || !playbackPolicyAllows(entry, policyRevision)
            ) {
              closeStreamingBitmap(current.bitmap)
              closeDecodedFrame(pendingFuture)
              pendingFuture = null
              return null
            }
            closeOwnedStreamingFrame(lane.current)
            lane.current = current
          }

          const selectedFuture = pendingFuture
          pendingFuture = null
          const future = await copyDecodedFrame(state, selectedFuture)
          if (
            !playbackLaneIsCurrent(entry, state, lane)
            || !playbackPolicyAllows(entry, policyRevision)
          ) {
            closeStreamingBitmap(future.bitmap)
            return null
          }
          lane.lookahead = future
          break
        }

        if (candidate) {
          const selected = candidate
          candidate = null
          const current = await copyDecodedFrame(state, selected)
          if (
            !playbackLaneIsCurrent(entry, state, lane)
            || !playbackPolicyAllows(entry, policyRevision)
          ) {
            closeStreamingBitmap(current.bitmap)
            return null
          }
          closeOwnedStreamingFrame(lane.current)
          lane.current = current
        }
      } finally {
        closeDecodedFrame(candidate)
        closeDecodedFrame(pendingFuture)
      }

      if (
        !playbackLaneIsCurrent(entry, state, lane)
        || !playbackPolicyAllows(entry, policyRevision)
      ) {
        return null
      }
      lane.lastSourceFrame = entry.sourceFrame
      lane.lastTargetTimestampUs = entry.targetTimestampUs
      const current = lane.current
      if (!current) return null

      const assetEpoch = state.epoch
      const laneEpoch = lane.epoch
      lane.current = null
      loans.push({
        bitmap: current.bitmap,
        settle: () => {
          if (
            streamingStateIsCurrent(entry.assetId, state)
            && state.epoch === assetEpoch
            && state.lanes.get(entry.clipId) === lane
            && lane.epoch === laneEpoch
            && !lane.closed
            && lane.current === null
            && playbackPolicyAllows(entry, policyRevision)
          ) {
            lane.current = current
          } else {
            closeStreamingBitmap(current.bitmap)
          }
        },
      })
      return current.bitmap
    } catch (error) {
      try {
        await closePlaybackLane(state, entry.clipId)
      } catch {
        // The original decode/copy error is the useful one to report.
      }
      if (
        !streamingStateIsCurrent(entry.assetId, state)
        || !playbackPolicyAllows(entry, policyRevision)
      ) {
        return null
      }
      env.post({
        type: 'error',
        requestId,
        assetId: entry.assetId,
        message: `streaming playback failed: ${errorMessage(error)}`,
      })
      return null
    }
  }

  async function resolveSeekEntry(
    state: StreamingAssetState,
    entry: StreamingVideoSourceEntry,
    myGen: number,
    loans: StreamingLoan[],
    requestId: number,
  ): Promise<BitmapLike | null> {
    let cursor: VideoFrameCursor | null = null
    try {
      // A scrub is an intentional mode discontinuity for this clip.
      await closePlaybackLane(state, entry.clipId)
      if (currentGeneration() !== myGen || !streamingStateIsCurrent(entry.assetId, state)) {
        return null
      }

      cursor = state.source.openSeekLane(entry.targetTimestampUs)
      activeSeekCursors.add(cursor)
      countCacheMiss()
      const activeCursor = cursor
      const decoded = await trackedDecode(() => activeCursor.next())
      if (!decoded) return null
      if (currentGeneration() !== myGen || !streamingStateIsCurrent(entry.assetId, state)) {
        closeDecodedFrame(decoded)
        return null
      }
      const frame = await copyDecodedFrame(state, decoded)
      if (currentGeneration() !== myGen || !streamingStateIsCurrent(entry.assetId, state)) {
        closeStreamingBitmap(frame.bitmap)
        return null
      }

      loans.push({
        bitmap: frame.bitmap,
        settle: () => closeStreamingBitmap(frame.bitmap),
      })
      return frame.bitmap
    } catch (error) {
      if (currentGeneration() === myGen && streamingStateIsCurrent(entry.assetId, state)) {
        env.post({
          type: 'error',
          requestId,
          assetId: entry.assetId,
          message: `streaming seek failed: ${errorMessage(error)}`,
        })
      }
      return null
    } finally {
      if (cursor) {
        activeSeekCursors.delete(cursor)
        try {
          await cursor.close()
        } catch {
          // A source replacement/cancellation may already be closing it.
        }
      }
    }
  }

  function install(assetId: AssetId, source: WorkerVideoSource): void {
    streamingAssets.set(assetId, {
      source,
      lanes: new Map(),
      pendingCopies: new Set(),
      epoch: 0,
    })
  }

  function detachAll() {
    desiredPlaybackLaneKeys.clear()
    playbackLaneRevisions.clear()
    const streaming = [...streamingAssets.values()]
    streamingAssets.clear()
    return streaming
  }

  function stats() {
    let videoDecoders = activeSeekCursors.size
    let pendingBitmapCopies = 0
    let streamingFrameBitmaps = 0
    let estimatedStreamingFrameBytes = 0
    for (const state of streamingAssets.values()) {
      videoDecoders += state.lanes.size
      pendingBitmapCopies += state.pendingCopies.size
      for (const lane of state.lanes.values()) {
        for (const frame of [lane.current, lane.lookahead]) {
          if (!frame) continue
          streamingFrameBitmaps++
          estimatedStreamingFrameBytes += frame.bitmap.width * frame.bitmap.height * 4
        }
      }
    }
    return {
      videoSources: streamingAssets.size,
      videoDecoders,
      pendingBitmapCopies,
      streamingFrameBitmaps,
      estimatedStreamingFrameBytes,
    }
  }

  return {
    install,
    get: (assetId: AssetId) => streamingAssets.get(assetId),
    revisionCount: () => playbackLaneRevisions.size,
    stats,
    cancelActiveSeeks,
    applyPlaybackPolicy,
    invalidatePlaybackPolicyForDoc,
    prunePlaybackLanes,
    resolvePlaybackEntry,
    resolveSeekEntry,
    removeStreamingAsset,
    detachAll,
    teardownStreamingAsset,
  }
}
