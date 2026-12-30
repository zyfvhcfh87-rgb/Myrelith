import { foldPlanarBlockToStereo } from '../../domain/audioChannelMix'
import type { PlaybackAudioBuffer, PlaybackAudioCursor } from './types'

// Decoder timestamps are in seconds. Apply the same tolerance before
// converting both ends of a half-open packet to the project sample grid.
const TIMESTAMP_EPSILON_SECONDS = 1e-10
export function decodedSampleBoundary(seconds: number, sampleRate: number): number {
  const sample = Math.ceil((seconds - TIMESTAMP_EPSILON_SECONDS) * sampleRate)
  return sample === 0 ? 0 : sample
}

export function audioBufferPlanes(buffer: AudioBuffer): Float32Array[] {
  const planes: Float32Array[] = []
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    planes.push(buffer.getChannelData(channel))
  }
  return planes
}

/**
 * Convert decoded PCM to the same project-rate grid used by export before any
 * time stretch or clip DSP. Only aligned, complete same-rate packets can pass through unchanged.
 */
export function projectRatePlaybackCursor(
  context: AudioContext,
  inner: PlaybackAudioCursor,
  targetSampleRate: number,
): PlaybackAudioCursor {
  let lookahead: IteratorResult<PlaybackAudioBuffer, void> | null = null
  let nextOutputSample: number | null = null
  let closed = false
  const epsilon = 1e-10
  // Grow-only stereo fold of the current decoded buffer. Float64 keeps each
  // multichannel fold sum exact until the interpolation below.
  let foldedLeft = new Float64Array(0)
  let foldedRight = new Float64Array(0)
  const nextLeft = new Float64Array(1)
  const nextRight = new Float64Array(1)

  const pull = async (): Promise<IteratorResult<PlaybackAudioBuffer, void>> => {
    if (lookahead) {
      const step = lookahead
      lookahead = null
      return step
    }
    return inner.next()
  }

  return {
    next: async (): Promise<IteratorResult<PlaybackAudioBuffer, void>> => {
      if (closed) return { done: true, value: undefined }
      while (true) {
        const step = await pull()
        if (step.done) return step
        const wrapped = step.value
        const buffer = wrapped.buffer
        const sourceRate = buffer.sampleRate
        if (
          !Number.isSafeInteger(sourceRate)
          || sourceRate <= 0
          || !Number.isSafeInteger(buffer.length)
          || buffer.length < 1
          || !Number.isSafeInteger(buffer.numberOfChannels)
          || buffer.numberOfChannels < 1
          || buffer.numberOfChannels > 32
        ) {
          return step
        }

        const usableDuration = Math.min(wrapped.duration, buffer.duration)
        if (
          !Number.isFinite(wrapped.timestamp)
          || !Number.isFinite(usableDuration)
          || usableDuration <= 0
        ) return step
        const sourceEndTime = wrapped.timestamp + usableDuration
        const firstSample = decodedSampleBoundary(wrapped.timestamp, targetSampleRate)
        const endSample = decodedSampleBoundary(sourceEndTime, targetSampleRate)
        const outputStart = Math.max(nextOutputSample ?? firstSample, firstSample)
        const outputLength = endSample - outputStart
        if (outputLength <= 0) continue
        nextOutputSample = endSample
        if (
          sourceRate === targetSampleRate
          && outputStart === firstSample
          && outputLength === buffer.length
          && Math.abs(wrapped.timestamp - firstSample / targetSampleRate) <= TIMESTAMP_EPSILON_SECONDS
          && Math.abs(wrapped.duration - buffer.duration) <= TIMESTAMP_EPSILON_SECONDS
        ) return step

        if (foldedLeft.length < buffer.length) {
          foldedLeft = new Float64Array(buffer.length)
          foldedRight = new Float64Array(buffer.length)
        }
        foldPlanarBlockToStereo(
          audioBufferPlanes(buffer),
          0,
          buffer.length,
          foldedLeft,
          foldedRight,
        )
        const output = context.createBuffer(2, outputLength, targetSampleRate)
        const left = output.getChannelData(0)
        const right = output.getChannelData(1)
        let nextBuffer: PlaybackAudioBuffer | null | undefined
        // Folded first frame of a contiguous next buffer, resolved once.
        let hasNextFolded = false

        for (let outputIndex = 0; outputIndex < outputLength; outputIndex++) {
          const outputSample = outputStart + outputIndex
          const sourcePosition = Math.max(
            0,
            (outputSample / targetSampleRate - wrapped.timestamp) * sourceRate,
          )
          const lower = Math.min(buffer.length - 1, Math.floor(sourcePosition))
          const fraction = Math.max(0, Math.min(1, sourcePosition - lower))
          const firstLeft = foldedLeft[lower]!
          const firstRight = foldedRight[lower]!
          let secondLeft = firstLeft
          let secondRight = firstRight
          if (lower + 1 < buffer.length) {
            secondLeft = foldedLeft[lower + 1]!
            secondRight = foldedRight[lower + 1]!
          } else if (fraction > epsilon) {
            if (nextBuffer === undefined) {
              lookahead = await inner.next()
              nextBuffer = lookahead.done ? null : lookahead.value
              if (nextBuffer) {
                const gap = Math.abs(nextBuffer.timestamp - sourceEndTime)
                if (
                  gap <= 1.5 / sourceRate
                  && nextBuffer.buffer.numberOfChannels >= 1
                  && nextBuffer.buffer.numberOfChannels <= 32
                  && nextBuffer.buffer.length >= 1
                ) {
                  foldPlanarBlockToStereo(
                    audioBufferPlanes(nextBuffer.buffer),
                    0,
                    1,
                    nextLeft,
                    nextRight,
                  )
                  hasNextFolded = true
                }
              }
            }
            if (hasNextFolded) {
              secondLeft = nextLeft[0]!
              secondRight = nextRight[0]!
            } else if (nextBuffer) {
              // Export interpolates toward silence across gaps and holds at EOF.
              secondLeft = secondRight = 0
            }
          }
          left[outputIndex] = firstLeft + (secondLeft - firstLeft) * fraction
          right[outputIndex] = firstRight + (secondRight - firstRight) * fraction
        }

        return {
          done: false,
          value: {
            buffer: output,
            timestamp: outputStart / targetSampleRate,
            duration: outputLength / targetSampleRate,
          },
        }
      }
    },
    close: async () => {
      if (closed) return
      closed = true
      lookahead = null
      await inner.close()
    },
  }
}

/** Fold 1 and 3–32 channel buffers to stereo before live routing. */
export function foldPlaybackBufferToStereo(
  context: AudioContext,
  buffer: AudioBuffer,
): AudioBuffer {
  const channelCount = buffer.numberOfChannels
  // Already-stereo buffers stay as-is. A missing/non-integer channel count
  // is left unchanged rather than inventing a fold.
  if (!Number.isSafeInteger(channelCount) || channelCount === 2) return buffer
  if (channelCount < 1 || channelCount > 32) {
    throw new RangeError('Playback audio buffer has an invalid channel count')
  }
  const stereo = context.createBuffer(2, buffer.length, buffer.sampleRate)
  foldPlanarBlockToStereo(
    audioBufferPlanes(buffer),
    0,
    buffer.length,
    stereo.getChannelData(0),
    stereo.getChannelData(1),
  )
  return stereo
}
