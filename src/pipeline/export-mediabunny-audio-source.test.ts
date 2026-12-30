import { describe, expect, test, vi } from 'vitest'
import { foldDecodedFrameToStereo } from '../domain/audioChannelMix'
import { stereoBalanceGains } from '../domain/clipInspector'
import {
  applyStereoBalanceToSample,
  expectedParityStereo,
  isolatedParityPlanes,
  MONO_BALANCE_PARITY_CASES,
  MULTICHANNEL_FOLD_PARITY_CASES,
  PARITY_FRAME_COUNT,
  PARITY_SAMPLE_RATE,
  planeEnergy,
} from '../test/audioChannelMixParity'
import {
  adapterTestSubject,
  audioTrack,
  deferred,
  decodedAudioSample,
  inputAt,
  mb,
  resolvedAsset,
} from './export-mediabunny.test-harness'

import { projectRatePlaybackCursor } from './playback-audio'

const {
  MediaAssetRuntimeError,
  createMediabunnyExportAudioSource,
} = adapterTestSubject

async function exportFoldedParity(
  planes: readonly Float32Array[],
  balance: number,
): Promise<readonly [Float32Array, Float32Array]> {
  const decoded = decodedAudioSample(planes, PARITY_SAMPLE_RATE)
  mb.audioTracks.push(audioTrack(true, planes.length))
  mb.audioSinkSampleSequences.push([decoded])
  const source = createMediabunnyExportAudioSource(
    async () => resolvedAsset(new Blob(['multichannel-audio'])),
  )
  const reader = await source.openClip({
    clipId: 'parity',
    assetId: 'audio-asset',
    startSample: 0,
    endSample: PARITY_FRAME_COUNT,
    sampleRate: PARITY_SAMPLE_RATE,
    channelCount: 2,
  })
  const channels = await reader.read(PARITY_FRAME_COUNT)
  const [leftGain, rightGain] = stereoBalanceGains(balance)
  const left = new Float32Array(PARITY_FRAME_COUNT)
  const right = new Float32Array(PARITY_FRAME_COUNT)
  for (let frame = 0; frame < PARITY_FRAME_COUNT; frame++) {
    const balanced = applyStereoBalanceToSample(
      channels[0][frame],
      channels[1][frame],
      leftGain,
      rightGain,
    )
    left[frame] = balanced[0]
    right[frame] = balanced[1]
  }
  await reader.close()
  await source.close()
  expect(decoded.copyTo).toHaveBeenCalledTimes(planes.length)
  expect(decoded.close).toHaveBeenCalledOnce()
  return [left, right]
}

describe('createMediabunnyExportAudioSource exact ranges', () => {
  test('closes a decoded sample that fulfills after cancellation', async () => {
    const decoded = decodedAudioSample(
      [new Float32Array([0.25])],
      48_000,
    )
    const sampleGate = deferred<typeof decoded>()
    mb.audioTracks.push(audioTrack(true, 1))
    mb.audioSinkSampleSequences.push([sampleGate.promise])
    const controller = new AbortController()
    const source = createMediabunnyExportAudioSource(
      async () => resolvedAsset(new Blob(['late-cancelled-audio'])),
    )
    const reader = await source.openClip({
      clipId: 'late-cancelled',
      assetId: 'audio-asset',
      startSample: 0,
      endSample: 1,
      sampleRate: 48_000,
      channelCount: 2,
      signal: controller.signal,
    })

    const read = reader.read(1)
    await Promise.resolve()
    controller.abort(new DOMException('cancelled', 'AbortError'))
    await expect(read).rejects.toMatchObject({
      failure: { reason: 'decode-failed' },
    })
    expect(decoded.close).not.toHaveBeenCalled()

    sampleGate.resolve(decoded)
    await vi.waitFor(() => expect(decoded.close).toHaveBeenCalledOnce())
    await reader.close()
    await source.close()
  })

  test('fails an exact crossfade handle instead of zero-filling early EOF', async () => {
    const decoded = decodedAudioSample(
      [new Float32Array(4).fill(0.25)],
      48_000,
    )
    mb.audioTracks.push(audioTrack(true, 1))
    mb.audioSinkSampleSequences.push([decoded])
    const source = createMediabunnyExportAudioSource(
      async () => resolvedAsset(new Blob(['short-audio'])),
    )
    const reader = await source.openClip({
      clipId: 'exact-handle',
      assetId: 'audio-asset',
      startSample: 0,
      endSample: 10,
      sampleRate: 48_000,
      channelCount: 2,
      requireComplete: true,
    })

    const failure = await reader.read(10).catch((cause) => cause)
    expect(failure).toBeInstanceOf(MediaAssetRuntimeError)
    expect(failure).toMatchObject({
      assetId: 'audio-asset',
      failure: {
        surface: 'export',
        trackKind: 'audio',
        reason: 'decode-failed',
        detail: expect.stringContaining('source ended early'),
      },
    })

    await reader.close()
    await source.close()
    expect(decoded.close).toHaveBeenCalledOnce()
    expect(inputAt().dispose).toHaveBeenCalledOnce()
  })

  test('zero-fills decoder priming before the first exact crossfade packet', async () => {
    const decoded = decodedAudioSample(
      [new Float32Array([0.5, 0.5, 0.5, 0.5])],
      48_000,
      2 / 48_000,
    )
    mb.audioTracks.push(audioTrack(true, 1))
    mb.audioSinkSampleSequences.push([decoded])
    const source = createMediabunnyExportAudioSource(
      async () => resolvedAsset(new Blob(['primed-audio'])),
    )
    const reader = await source.openClip({
      clipId: 'exact-handle',
      assetId: 'audio-asset',
      startSample: 0,
      endSample: 6,
      sampleRate: 48_000,
      channelCount: 2,
      requireComplete: true,
    })

    const channels = await reader.read(6)
    expect([...channels[0]]).toEqual([0, 0, 0.5, 0.5, 0.5, 0.5])
    expect([...channels[1]]).toEqual([0, 0, 0.5, 0.5, 0.5, 0.5])

    await reader.close()
    await source.close()
  })

  test('fails an exact handle whose first packet is after decoder priming', async () => {
    const decoded = decodedAudioSample(
      [new Float32Array([0.5, 0.5, 0.5, 0.5])],
      48_000,
      1,
    )
    mb.audioTracks.push(audioTrack(true, 1))
    mb.audioSinkSampleSequences.push([decoded])
    const source = createMediabunnyExportAudioSource(
      async () => resolvedAsset(new Blob(['late-audio'])),
    )
    const reader = await source.openClip({
      clipId: 'exact-handle',
      assetId: 'audio-asset',
      startSample: 0,
      endSample: 48_000,
      sampleRate: 48_000,
      channelCount: 2,
      requireComplete: true,
    })

    const failure = await reader.read(1_024).catch((cause) => cause)
    expect(failure).toBeInstanceOf(MediaAssetRuntimeError)
    expect(failure).toMatchObject({
      assetId: 'audio-asset',
      failure: {
        surface: 'export',
        trackKind: 'audio',
        reason: 'decode-failed',
        detail: expect.stringContaining('decoded PCM starts after decoder priming'),
      },
    })

    await reader.close()
    await source.close()
    expect(decoded.close).toHaveBeenCalledOnce()
  })

  test('fails an exact handle that gaps after the first decoded packet', async () => {
    const first = decodedAudioSample(
      [new Float32Array([0.5, 0.5, 0.5, 0.5])],
      48_000,
    )
    const second = decodedAudioSample(
      [new Float32Array([0.25, 0.25, 0.25, 0.25])],
      48_000,
      20 / 48_000,
    )
    mb.audioTracks.push(audioTrack(true, 1))
    mb.audioSinkSampleSequences.push([first, second])
    const source = createMediabunnyExportAudioSource(
      async () => resolvedAsset(new Blob(['gapped-audio'])),
    )
    const reader = await source.openClip({
      clipId: 'exact-handle',
      assetId: 'audio-asset',
      startSample: 0,
      endSample: 24,
      sampleRate: 48_000,
      channelCount: 2,
      requireComplete: true,
    })

    const failure = await reader.read(24).catch((cause) => cause)
    expect(failure).toBeInstanceOf(MediaAssetRuntimeError)
    expect(failure).toMatchObject({
      assetId: 'audio-asset',
      failure: {
        surface: 'export',
        trackKind: 'audio',
        reason: 'decode-failed',
        detail: expect.stringContaining('decoded PCM has a gap'),
      },
    })

    await reader.close()
    await source.close()
    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).toHaveBeenCalledOnce()
  })
})

describe('multichannel preview/export fold-down parity', () => {
  test.each(MULTICHANNEL_FOLD_PARITY_CASES)(
    'export keeps $id through fold-down and balance',
    async ({ channelCount, hotChannel, balance }) => {
      const planes = isolatedParityPlanes(channelCount, hotChannel)
      const [left, right] = await exportFoldedParity(planes, balance)
      for (let frame = 0; frame < PARITY_FRAME_COUNT; frame++) {
        const expected = expectedParityStereo(planes, frame, balance)
        expect(left[frame]).toBeCloseTo(expected[0])
        expect(right[frame]).toBeCloseTo(expected[1])
      }
    },
  )

  test.each(MONO_BALANCE_PARITY_CASES)(
    'export upmixes $id before balance',
    async ({ channelCount, hotChannel, balance }) => {
      const planes = isolatedParityPlanes(channelCount, hotChannel)
      const [left, right] = await exportFoldedParity(planes, balance)
      const expectedLeft = new Float32Array(PARITY_FRAME_COUNT)
      const expectedRight = new Float32Array(PARITY_FRAME_COUNT)
      for (let frame = 0; frame < PARITY_FRAME_COUNT; frame++) {
        const expected = expectedParityStereo(planes, frame, balance)
        expectedLeft[frame] = expected[0]
        expectedRight[frame] = expected[1]
        expect(left[frame]).toBeCloseTo(expected[0])
        expect(right[frame]).toBeCloseTo(expected[1])
      }
      expect(planeEnergy(left)).toEqual(planeEnergy(expectedLeft))
      expect(planeEnergy(right)).toEqual(planeEnergy(expectedRight))
      if (balance < 1) expect(planeEnergy(left).sum).toBeGreaterThan(0)
      if (balance > -1) expect(planeEnergy(right).sum).toBeGreaterThan(0)
    },
  )

  test('export mixed 5.1 matches the shared fold before and after balance', async () => {
    const values = [0.05, 0.1, 0.05, 0.02, 0.05, 0.1]
    const planes = values.map((value) => {
      const plane = new Float32Array(PARITY_FRAME_COUNT)
      plane.fill(value)
      return plane
    })
    for (const balance of [0, 0.5]) {
      const [left, right] = await exportFoldedParity(planes, balance)
      const expected = expectedParityStereo(planes, 0, balance)
      expect(left[0]).toBeCloseTo(expected[0])
      expect(right[0]).toBeCloseTo(expected[1])
    }
  })
})

describe('createMediabunnyExportAudioSource resampled multichannel reads', () => {
  test.each([
    ...[32_000, 44_100, 88_200].map((rate) => ({ rate, start: 0, timestamps: [0, 31 / rate, 93 / rate], sizes: [31, 62, 54] })),
    { rate: 44_100, start: 1_536_480, timestamps: [32.01, 32.02], sizes: [441, 441] },
  ])('playback PCM matches export across $rate Hz decoder chunks at sample $start', async ({ rate, start, timestamps, sizes }) => {
    const chunks = sizes.map((length, index) => {
      const timestamp = timestamps[index]
      const planes = Array.from({ length: 6 }, (_, channel) =>
        Float32Array.from({ length }, (_, frame) => Math.sin(frame + index * 6 + channel)))
      return { timestamp, planes }
    })
    mb.audioTracks.push(audioTrack(true, 6))
    mb.audioSinkSampleSequences.push(chunks.map(({ planes, timestamp }) => decodedAudioSample(planes, rate, timestamp)))
    const source = createMediabunnyExportAudioSource(async () => resolvedAsset(new Blob(['audio'])))
    const count = Math.ceil(sizes.reduce((a, b) => a + b) * 48_000 / rate)
    const reader = await source.openClip({
      clipId: 'parity', assetId: 'audio', startSample: start, endSample: start + count, sampleRate: 48_000, channelCount: 2,
    })
    const buffer = (planes: Float32Array[], sampleRate: number) => ({
      length: planes[0].length, duration: planes[0].length / sampleRate, sampleRate,
      numberOfChannels: planes.length, getChannelData: (channel: number) => planes[channel],
    } as AudioBuffer)
    const decoded = chunks.map(({ planes, timestamp }) => ({
      timestamp, buffer: buffer(planes, rate), duration: planes[0].length / rate,
    }))
    const cursor = projectRatePlaybackCursor({
      createBuffer: (channels: number, length: number, sampleRate: number) =>
        buffer(Array.from({ length: channels }, () => new Float32Array(length)), sampleRate),
    } as AudioContext, {
      next: async () => {
        const value = decoded.shift()
        return value ? { done: false, value } : { done: true, value: undefined }
      },
      close: async () => {},
    }, 48_000)
    try {
      const expected = await reader.read(count)
      let offset = 0
      for (let step = await cursor.next(); !step.done; step = await cursor.next()) {
        expect(step.value.timestamp).toBeCloseTo((start + offset) / 48_000, 14)
        if (start && offset) expect(Math.round(step.value.timestamp * 48_000)).toBe(1_536_960)
        const end = offset + step.value.buffer.length
        for (const channel of [0, 1]) {
          expect(step.value.buffer.getChannelData(channel)).toEqual(expected[channel].slice(offset, end))
        }
        offset = end
      }
      expect(offset).toBe(count)
    } finally {
      await cursor.close()
      await reader.close()
      await source.close()
    }
  })

  test('match the per-sample fold and interpolation reference bit for bit', async () => {
    const sourceRate = 44_100
    const frames = 64
    let seed = 17
    const random = (): number => {
      seed = (seed * 16_807) % 2_147_483_647
      return seed / 1_073_741_823.5 - 1
    }
    const chunkPlanes = [0, 1].map(() =>
      Array.from({ length: 6 }, () => {
        const plane = new Float32Array(frames)
        for (let frame = 0; frame < frames; frame++) plane[frame] = random()
        return plane
      }),
    )
    const chunkStarts = [0, frames / sourceRate]
    mb.audioTracks.push(audioTrack(true, 6))
    mb.audioSinkSampleSequences.push(chunkPlanes.map((planes, index) =>
      decodedAudioSample(planes, sourceRate, chunkStarts[index]),
    ))
    const outputCount = Math.floor((2 * frames * PARITY_SAMPLE_RATE) / sourceRate)
    const source = createMediabunnyExportAudioSource(
      async () => resolvedAsset(new Blob(['surround-audio'])),
    )
    const reader = await source.openClip({
      clipId: 'resampled-surround',
      assetId: 'audio-asset',
      startSample: 0,
      endSample: outputCount,
      sampleRate: PARITY_SAMPLE_RATE,
      channelCount: 2,
    })
    const [left, right] = await reader.read(outputCount)
    await reader.close()
    await source.close()

    // The pre-block-fold algorithm: fold both neighbours for every sample.
    const expectedLeft = new Float32Array(outputCount)
    const expectedRight = new Float32Array(outputCount)
    for (let sample = 0; sample < outputCount; sample++) {
      const time = sample / PARITY_SAMPLE_RATE
      const chunk = time < chunkStarts[1] - 1e-10 ? 0 : 1
      const position = Math.max(0, (time - chunkStarts[chunk]) * sourceRate)
      const lower = Math.min(frames - 1, Math.floor(position))
      const fraction = Math.max(0, Math.min(1, position - lower))
      const first = foldDecodedFrameToStereo(chunkPlanes[chunk], lower)
      const second = lower + 1 < frames
        ? foldDecodedFrameToStereo(chunkPlanes[chunk], lower + 1)
        : chunk === 0 && fraction > 1e-10
          ? foldDecodedFrameToStereo(chunkPlanes[1], 0)
          : first
      expectedLeft[sample] = first[0] + (second[0] - first[0]) * fraction
      expectedRight[sample] = first[1] + (second[1] - first[1]) * fraction
    }
    expect(Array.from(left)).toEqual(Array.from(expectedLeft))
    expect(Array.from(right)).toEqual(Array.from(expectedRight))
  })
})

