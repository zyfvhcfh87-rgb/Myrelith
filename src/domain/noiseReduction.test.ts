import { describe, expect, test } from 'vitest'
import { AUDIO_DSP_BLOCK_SAMPLES, PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES, processAudioBufferWithChain } from './audioDsp'
import { audioEffectPreset } from './audioEffectPresets'
import {
  audioEffectParamsValidationError, createAudioEffectChain, createNoiseReductionEffect, NOISE_REDUCTION_LIMITS,
} from './audioEffectStack'

const rate = 48_000
const tone = (hz: number, peak: number) => Float32Array.from(
  { length: rate }, (_, i) => peak * Math.sin(2 * Math.PI * hz * i / rate),
)

function rms(samples: Float32Array) {
  let sum = 0
  for (let i = rate / 2; i < samples.length; i++) sum += samples[i] ** 2
  return Math.sqrt(sum / (samples.length - rate / 2))
}

function processStereo(input: Float32Array, rightInput = input, blockSize = rate, params = {}) {
  const effect = createNoiseReductionEffect('clean')
  Object.assign(effect.params, params)
  const chain = createAudioEffectChain([effect], rate)
  const left = input.slice(), right = rightInput.slice()
  processAudioBufferWithChain(left, right, chain, blockSize)
  return { left, right }
}

describe('local three-band noise reduction', () => {
  test('bounds all parameters, bypasses malformed data and keeps zero amount transparent', () => {
    const effect = createNoiseReductionEffect('clean')
    expect(effect).toMatchObject({ type: 'noise-reduction', version: 1, enabled: true,
      params: { amount: 50, thresholdDb: -42, smoothingMs: 60, highPassHz: 80 } })
    expect(audioEffectPreset('clean-dialogue')?.effects[0].type).toBe(effect.type)
    for (const [key, { min, max }] of Object.entries(NOISE_REDUCTION_LIMITS)) {
      for (const value of [min - 1, max + 1, NaN, Infinity, '0']) {
        const bad = { ...effect, params: { ...effect.params, [key]: value } }
        expect(audioEffectParamsValidationError(bad)).toContain(key)
        expect(createAudioEffectChain([bad], rate).identity).toBe(true)
      }
    }
    effect.params.amount = 0
    expect(createAudioEffectChain([effect], rate).identity).toBe(true)
  })

  test('attenuates quiet broadband noise and preserves a loud voice-band tone', () => {
    let seed = 7
    const noise = Float32Array.from({ length: rate }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed / 2 ** 32 - 0.5) * 0.002
    })
    expect(rms(processStereo(noise).left) / rms(noise)).toBeCloseTo(0.25, 2)
    const voice = tone(1000, 0.3)
    const hiss = tone(10000, 0.001)
    const processed = processStereo(voice, hiss)
    // Quiet crossover tails may attenuate. The main tone must stay within 1%.
    const ratio = rms(processed.left) / rms(voice)
    expect(Math.abs(ratio - 1)).toBeLessThan(0.01)
    expect(rms(processed.right) / rms(hiss)).toBeLessThan(0.3)
    // The opposite channel's quiet signal in the *same* band follows the loud one.
    const quiet = tone(1000, 0.001)
    expect(rms(processStereo(voice, quiet).right) / rms(quiet)).toBeCloseTo(ratio, 6)
  })

  test('the high-pass attenuates rumble even when the expander is open', () => {
    const rumble = tone(40, 0.5)
    const lowCut = (highPassHz: number) => rms(processStereo(rumble, rumble, 256, { highPassHz, thresholdDb: -72 }).left)
    expect(lowCut(20)).toBeGreaterThan(rms(rumble) * 0.95)
    expect(lowCut(200)).toBeLessThan(rms(rumble) * 0.05)
  })

  test('playback, export and irregular chunk sizes produce identical samples across onsets and tails', () => {
    const voice = tone(740, 0.35), noise = tone(8100, 0.001)
    const input = voice.map((v, i) => (i > 12003 && i < 21517 ? v : 0) + noise[i])
    const full = processStereo(input, noise)
    for (const size of [PLAYBACK_AUDIO_DSP_BLOCK_SAMPLES, AUDIO_DSP_BLOCK_SAMPLES, 137]) {
      const blocks = processStereo(input, noise, size)
      expect(blocks.left.every((sample, i) => sample === full.left[i])).toBe(true)
      expect(blocks.right.every((sample, i) => sample === full.right[i])).toBe(true)
    }
  })
})
