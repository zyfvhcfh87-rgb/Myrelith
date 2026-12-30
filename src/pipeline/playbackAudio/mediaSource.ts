import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from 'mediabunny'
import { mediaAssetRuntimeError } from '../../domain/mediaCompatibility'
import {
  ensureMediaDecoderSupport,
  refineAudioDecoderBudget,
} from '../../codecs/mediaCodecFallbacks'
import type { AssetId } from '../../domain/schema'
import { audioStretchSourceLeadSamples, isSupportedStretchSampleRate } from '../audioStretch'
import type {
  ResolvedPlaybackAsset,
  PlaybackAssetResolver,
  PlaybackAudioBuffer,
  PlaybackAudioCursor,
  PlaybackAudioClipRequest,
  PlaybackAudioMediaSource,
} from './types'
import { assertFiniteTime } from './clipPlans'

interface DecodedAudioAsset {
  input: Input
  sink: AudioBufferSink
  sampleRate: number
  activeCursors: number
  disposed: boolean
}

/**
 * One lazy Input/Sink per concurrently active asset and one sequential cursor
 * per active clip. The last cursor releases the Input so long timelines do not
 * retain every Blob they have ever touched.
 */
export function createMediabunnyPlaybackAudioSource(
  resolveAsset: PlaybackAssetResolver,
): PlaybackAudioMediaSource {
  const sessions = new Map<AssetId, Promise<DecodedAudioAsset>>()
  const resolvedAssets = new Map<AssetId, DecodedAudioAsset>()
  const openInputs = new Set<Input>()
  const cursors = new Set<PlaybackAudioCursor>()
  let closed = false
  let closePromise: Promise<void> | null = null

  const disposeInputOnce = (input: Input): void => {
    if (!openInputs.delete(input)) return
    input.dispose()
  }

  const disposeAsset = (
    assetId: AssetId,
    asset: DecodedAudioAsset,
  ): void => {
    if (asset.disposed) return
    asset.disposed = true
    sessions.delete(assetId)
    resolvedAssets.delete(assetId)
    disposeInputOnce(asset.input)
  }

  const releaseAsset = (
    assetId: AssetId,
    asset: DecodedAudioAsset,
  ): void => {
    asset.activeCursors = Math.max(0, asset.activeCursors - 1)
    if (asset.activeCursors === 0) disposeAsset(assetId, asset)
  }

  const openAsset = (assetId: AssetId): Promise<DecodedAudioAsset> => {
    const existing = sessions.get(assetId)
    if (existing) return existing

    const pending = (async () => {
      if (closed) throw new Error('Playback audio source is closed')
      let resolved: ResolvedPlaybackAsset
      try {
        resolved = await resolveAsset(assetId)
      } catch (cause) {
        throw mediaAssetRuntimeError(assetId, 'audio-playback', null, 'resource-unavailable', cause)
      }
      const { blob } = resolved
      if (closed) throw new Error('Playback audio source is closed')

      let input: Input
      try {
        input = new Input({
          source: new BlobSource(blob),
          formats: ALL_FORMATS,
        })
      } catch (cause) {
        throw mediaAssetRuntimeError(assetId, 'audio-playback', null, 'resource-unavailable', cause)
      }
      openInputs.add(input)
      try {
        const track = await input.getPrimaryAudioTrack()
        if (!track) {
          throw new Error(`Playback asset "${assetId}" has no audio track`)
        }
        const codec = await track.getCodec()
        const configuration = await track.getDecoderConfig()
        const support = await ensureMediaDecoderSupport({
          codec,
          canDecode: () => track.canDecode(),
          configuration,
          trackKind: 'audio',
          sourceId: assetId,
          boundary: 'audio-playback',
          policy: 'revalidate',
          budget: refineAudioDecoderBudget(
            resolved.budget,
            blob.size,
            configuration,
          ),
        })
        if (!support.decodable) {
          throw mediaAssetRuntimeError(
            assetId,
            'audio-playback',
            'audio',
            support.failure.reason,
            new Error(support.failure.detail),
          )
        }
        if (closed) throw new Error('Playback audio source is closed')
        const asset: DecodedAudioAsset = {
          input,
          sink: new AudioBufferSink(track),
          sampleRate: await track.getSampleRate(),
          activeCursors: 0,
          disposed: false,
        }
        resolvedAssets.set(assetId, asset)
        return asset
      } catch (cause) {
        try {
          disposeInputOnce(input)
        } catch {
          // Preserve the decode/open failure over disposal cleanup.
        }
        throw cause
      }
    })()
    sessions.set(assetId, pending)
    // A failed open belongs to the caller that requested it. Do not cache or
    // re-surface that rejection later during otherwise unrelated cleanup.
    void pending.catch(() => {
      if (sessions.get(assetId) === pending) sessions.delete(assetId)
    })
    return pending
  }

  const openClip = async (
    request: PlaybackAudioClipRequest,
  ): Promise<PlaybackAudioCursor> => {
    if (closed) throw new Error('Playback audio source is closed')
    assertFiniteTime(request.startTime, 'Playback audio start time')
    assertFiniteTime(request.endTime, 'Playback audio end time')
    if (request.endTime <= request.startTime) {
      throw new RangeError('Playback audio clip range must be non-empty')
    }

    let asset: DecodedAudioAsset
    while (true) {
      const candidate = await openAsset(request.assetId)
      if (closed) throw new Error('Playback audio source is closed')
      if (candidate.disposed) continue

      // Reserve the shared Input before creating the iterator. An adjacent
      // clip may be closing the asset's previous last cursor in another
      // microtask; once this count is incremented, that close cannot dispose
      // the Input underneath the new cursor.
      candidate.activeCursors++
      asset = candidate
      break
    }
    let iterator: AsyncIterator<PlaybackAudioBuffer, void>
    try {
      const stretchSampleRate = request.stretchSampleRate ?? asset.sampleRate
      const supportedStretchRate = isSupportedStretchSampleRate(stretchSampleRate)
      const startTime = request.stretchLead && supportedStretchRate
        ? Math.max(
            0,
            request.startTime
              - audioStretchSourceLeadSamples(stretchSampleRate) / stretchSampleRate,
          )
        : request.startTime
      iterator = asset.sink.buffers(
        startTime,
        request.endTime,
      )[Symbol.asyncIterator]()
    } catch (cause) {
      try {
        releaseAsset(request.assetId, asset)
      } catch {
        // Preserve the iterator-creation failure as the primary error.
      }
      throw cause
    }
    let cursorClosed = false
    let cursorClosePromise: Promise<void> | null = null
    let cursor!: PlaybackAudioCursor
    cursor = {
      next: () =>
        cursorClosed
          ? Promise.resolve({ done: true, value: undefined })
          : iterator.next(),
      close: () => {
        if (cursorClosePromise) return cursorClosePromise
        cursorClosed = true
        cursorClosePromise = (async () => {
          let failure: unknown
          try {
            await iterator.return?.()
          } catch (cause) {
            failure = cause
          } finally {
            cursors.delete(cursor)
            try {
              releaseAsset(request.assetId, asset)
            } catch (cause) {
              failure ??= cause
            }
          }
          if (failure !== undefined) throw failure
        })()
        return cursorClosePromise
      },
    }
    cursors.add(cursor)
    return cursor
  }

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closed = true
    closePromise = (async () => {
      let failure: unknown

      // Begin iterator cancellation and Input disposal together. A decoder
      // read may be pending, and disposing its Input is what lets it unwind.
      const cursorClosures = [...cursors].map((cursor) => cursor.close())
      const pendingSessions = [...sessions.values()]
      for (const [assetId, asset] of [...resolvedAssets]) {
        try {
          disposeAsset(assetId, asset)
        } catch (cause) {
          failure ??= cause
        }
      }
      for (const input of [...openInputs]) {
        try {
          disposeInputOnce(input)
        } catch (cause) {
          failure ??= cause
        }
      }

      const cursorResults = await Promise.allSettled(cursorClosures)
      await Promise.allSettled(pendingSessions)
      for (const entry of cursorResults) {
        if (entry.status === 'rejected') failure ??= entry.reason
      }
      if (failure !== undefined) throw failure
    })()
    return closePromise
  }

  return { openClip, close }
}
