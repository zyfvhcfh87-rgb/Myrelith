/** Pure audio-effect descriptor registry, validation, resolution, and shared stereo-block DSP. */

import type { AudioEffectDescriptor, EffectParamValue } from './schema'
import { numericLimitsError, type NumericParamLimits } from './effectBounds'
import {
  createAudioEffectChainFromReady,
  type AudioEffectChain,
} from './audioDsp'
import { isFiniteInRange } from './numeric'

export const PARAMETRIC_EQ_EFFECT_TYPE = 'builtin.eq' as const
export const PARAMETRIC_EQ_EFFECT_VERSION = 1 as const
export const COMPRESSOR_EFFECT_TYPE = 'builtin.compressor' as const
export const COMPRESSOR_EFFECT_VERSION = 1 as const
export const LIMITER_EFFECT_TYPE = 'builtin.limiter' as const
export const LIMITER_EFFECT_VERSION = 1 as const
export const NOISE_GATE_EFFECT_TYPE = 'builtin.noise-gate' as const
export const NOISE_GATE_EFFECT_VERSION = 1 as const
export const NOISE_REDUCTION_EFFECT_TYPE = 'noise-reduction' as const
export const NOISE_REDUCTION_EFFECT_VERSION = 1 as const
export const JS_STEREO_BLOCK_CAPABILITY = 'js-stereo-block' as const

export const EQ_BAND_TYPES = Object.freeze([
  'peak',
  'lowshelf',
  'highshelf',
  'lowpass',
  'highpass',
  'notch',
] as const)

export type EqBandType = (typeof EQ_BAND_TYPES)[number]

export interface EqParams extends Record<string, EffectParamValue> {
  band1Type: EqBandType
  band1Freq: number
  band1Q: number
  band1Gain: number
  band2Type: EqBandType
  band2Freq: number
  band2Q: number
  band2Gain: number
  band3Type: EqBandType
  band3Freq: number
  band3Q: number
  band3Gain: number
  band4Type: EqBandType
  band4Freq: number
  band4Q: number
  band4Gain: number
}

export interface CompressorParams extends Record<string, EffectParamValue> {
  thresholdDb: number
  ratio: number
  attackMs: number
  releaseMs: number
  kneeDb: number
  makeupDb: number
}

export interface LimiterParams extends Record<string, EffectParamValue> {
  ceilingDb: number
  releaseMs: number
}

export interface NoiseGateParams extends Record<string, EffectParamValue> {
  thresholdDb: number
  attackMs: number
  holdMs: number
  releaseMs: number
  rangeDb: number
}

export const EQ_BAND_FREQ_LIMITS = Object.freeze({
  min: 20,
  max: 20_000,
  step: 1,
  label: 'Frequency (Hz)',
})

export const EQ_BAND_Q_LIMITS = Object.freeze({
  min: 0.1,
  max: 18,
  step: 0.1,
  label: 'Q',
})

export const EQ_BAND_GAIN_LIMITS = Object.freeze({
  min: -24,
  max: 24,
  step: 0.1,
  label: 'Gain (dB)',
})

export const DEFAULT_EQ_PARAMS: Readonly<EqParams> = Object.freeze({
  band1Type: 'lowshelf',
  band1Freq: 100,
  band1Q: 0.7,
  band1Gain: 0,
  band2Type: 'peak',
  band2Freq: 400,
  band2Q: 1,
  band2Gain: 0,
  band3Type: 'peak',
  band3Freq: 2_500,
  band3Q: 1,
  band3Gain: 0,
  band4Type: 'highshelf',
  band4Freq: 8_000,
  band4Q: 0.7,
  band4Gain: 0,
})

export const COMPRESSOR_LIMITS = Object.freeze({
  thresholdDb: Object.freeze({ min: -60, max: 0, step: 0.1, label: 'Threshold (dB)' }),
  ratio: Object.freeze({ min: 1, max: 20, step: 0.1, label: 'Ratio' }),
  attackMs: Object.freeze({ min: 0.1, max: 200, step: 0.1, label: 'Attack (ms)' }),
  releaseMs: Object.freeze({ min: 1, max: 2_000, step: 1, label: 'Release (ms)' }),
  kneeDb: Object.freeze({ min: 0, max: 24, step: 0.1, label: 'Knee (dB)' }),
  makeupDb: Object.freeze({ min: 0, max: 24, step: 0.1, label: 'Makeup (dB)' }),
})

export const DEFAULT_COMPRESSOR_PARAMS: Readonly<CompressorParams> = Object.freeze({
  thresholdDb: 0,
  ratio: 1,
  attackMs: 10,
  releaseMs: 100,
  kneeDb: 0,
  makeupDb: 0,
})

export const LIMITER_LIMITS = Object.freeze({
  ceilingDb: Object.freeze({ min: -24, max: 0, step: 0.1, label: 'Ceiling (dB)' }),
  releaseMs: Object.freeze({ min: 1, max: 1_000, step: 1, label: 'Release (ms)' }),
})

export const DEFAULT_LIMITER_PARAMS: Readonly<LimiterParams> = Object.freeze({
  ceilingDb: 0,
  releaseMs: 50,
})

export const NOISE_GATE_LIMITS = Object.freeze({
  thresholdDb: Object.freeze({ min: -80, max: 0, step: 0.1, label: 'Threshold (dB)' }),
  attackMs: Object.freeze({ min: 0.1, max: 100, step: 0.1, label: 'Attack (ms)' }),
  holdMs: Object.freeze({ min: 0, max: 1_000, step: 1, label: 'Hold (ms)' }),
  releaseMs: Object.freeze({ min: 1, max: 2_000, step: 1, label: 'Release (ms)' }),
  rangeDb: Object.freeze({ min: 0, max: 96, step: 0.1, label: 'Range (dB)' }),
})

export const DEFAULT_NOISE_GATE_PARAMS: Readonly<NoiseGateParams> = Object.freeze({
  thresholdDb: -50,
  attackMs: 2,
  holdMs: 50,
  releaseMs: 100,
  rangeDb: 80,
})

export const NOISE_REDUCTION_LIMITS = Object.freeze({
  amount: Object.freeze({ min: 0, max: 100, step: 1, label: 'Amount (%)' }),
  thresholdDb: Object.freeze({ min: -72, max: -12, step: 0.1, label: 'Threshold (dB)' }),
  smoothingMs: Object.freeze({ min: 10, max: 250, step: 1, label: 'Smoothing (ms)' }),
  highPassHz: Object.freeze({ min: 20, max: 300, step: 1, label: 'High-pass (Hz)' }),
})

export const DEFAULT_NOISE_REDUCTION_PARAMS = Object.freeze({
  amount: 50, thresholdDb: -42, smoothingMs: 60, highPassHz: 80,
})

export type AudioEffectCapability = typeof JS_STEREO_BLOCK_CAPABILITY

export type AudioEffectResolutionStatus = 'ready' | 'disabled' | 'invalid' | 'unsupported'

export interface AudioEffectResolution {
  readonly effect: AudioEffectDescriptor
  readonly label: string
  readonly status: AudioEffectResolutionStatus
  readonly detail: string
  readonly identity: boolean
}

export interface AudioEffectRegistration {
  readonly type: string
  readonly version: number
  readonly label: string
  readonly capabilities: readonly AudioEffectCapability[]
  /** Numeric processors expose the same limits to the inspector and validator. */
  readonly numericFields?: Readonly<Record<string, {
    readonly label: string; readonly min: number; readonly max: number; readonly step: number
  }>>
  readonly defaultParams: Readonly<Record<string, EffectParamValue>>
  readonly validateParams: (params: Readonly<Record<string, EffectParamValue>>) => string | null
}

function isEqBandType(value: EffectParamValue | undefined): value is EqBandType {
  return typeof value === 'string' && (EQ_BAND_TYPES as readonly string[]).includes(value)
}

function validateEqBand(
  params: Readonly<Record<string, EffectParamValue>>,
  band: 1 | 2 | 3 | 4,
): string | null {
  const typeKey = `band${band}Type`
  const freqKey = `band${band}Freq`
  const qKey = `band${band}Q`
  const gainKey = `band${band}Gain`
  if (!isEqBandType(params[typeKey])) {
    return `${typeKey} must be peak, lowshelf, highshelf, lowpass, highpass, or notch`
  }
  if (!isFiniteInRange(params[freqKey], EQ_BAND_FREQ_LIMITS.min, EQ_BAND_FREQ_LIMITS.max)) {
    return `${freqKey} must be between ${EQ_BAND_FREQ_LIMITS.min} and ${EQ_BAND_FREQ_LIMITS.max}`
  }
  if (!isFiniteInRange(params[qKey], EQ_BAND_Q_LIMITS.min, EQ_BAND_Q_LIMITS.max)) {
    return `${qKey} must be between ${EQ_BAND_Q_LIMITS.min} and ${EQ_BAND_Q_LIMITS.max}`
  }
  if (!isFiniteInRange(params[gainKey], EQ_BAND_GAIN_LIMITS.min, EQ_BAND_GAIN_LIMITS.max)) {
    return `${gainKey} must be between ${EQ_BAND_GAIN_LIMITS.min} and ${EQ_BAND_GAIN_LIMITS.max}`
  }
  return null
}

function validateEqParams(
  params: Readonly<Record<string, EffectParamValue>>,
): string | null {
  return validateEqBand(params, 1)
    ?? validateEqBand(params, 2)
    ?? validateEqBand(params, 3)
    ?? validateEqBand(params, 4)
}

function limitsValidator(
  limits: NumericParamLimits,
): AudioEffectRegistration['validateParams'] {
  return (params) => numericLimitsError(params, limits)
}

const EQ_REGISTRATION: AudioEffectRegistration = Object.freeze({
  type: PARAMETRIC_EQ_EFFECT_TYPE,
  version: PARAMETRIC_EQ_EFFECT_VERSION,
  label: 'Parametric EQ',
  capabilities: Object.freeze([JS_STEREO_BLOCK_CAPABILITY]),
  defaultParams: DEFAULT_EQ_PARAMS,
  validateParams: validateEqParams,
})

const COMPRESSOR_REGISTRATION: AudioEffectRegistration = Object.freeze({
  type: COMPRESSOR_EFFECT_TYPE,
  version: COMPRESSOR_EFFECT_VERSION,
  label: 'Compressor',
  capabilities: Object.freeze([JS_STEREO_BLOCK_CAPABILITY]),
  defaultParams: DEFAULT_COMPRESSOR_PARAMS,
  numericFields: COMPRESSOR_LIMITS,
  validateParams: limitsValidator(COMPRESSOR_LIMITS),
})

const LIMITER_REGISTRATION: AudioEffectRegistration = Object.freeze({
  type: LIMITER_EFFECT_TYPE,
  version: LIMITER_EFFECT_VERSION,
  label: 'Limiter',
  capabilities: Object.freeze([JS_STEREO_BLOCK_CAPABILITY]),
  defaultParams: DEFAULT_LIMITER_PARAMS,
  numericFields: LIMITER_LIMITS,
  validateParams: limitsValidator(LIMITER_LIMITS),
})

const NOISE_GATE_REGISTRATION: AudioEffectRegistration = Object.freeze({
  type: NOISE_GATE_EFFECT_TYPE,
  version: NOISE_GATE_EFFECT_VERSION,
  label: 'Noise gate',
  capabilities: Object.freeze([JS_STEREO_BLOCK_CAPABILITY]),
  defaultParams: DEFAULT_NOISE_GATE_PARAMS,
  numericFields: NOISE_GATE_LIMITS,
  validateParams: limitsValidator(NOISE_GATE_LIMITS),
})

const NOISE_REDUCTION_REGISTRATION: AudioEffectRegistration = Object.freeze({
  type: NOISE_REDUCTION_EFFECT_TYPE,
  version: NOISE_REDUCTION_EFFECT_VERSION,
  label: 'Noise reduction',
  capabilities: Object.freeze([JS_STEREO_BLOCK_CAPABILITY]),
  defaultParams: DEFAULT_NOISE_REDUCTION_PARAMS,
  numericFields: NOISE_REDUCTION_LIMITS,
  validateParams: limitsValidator(NOISE_REDUCTION_LIMITS),
})

const AUDIO_EFFECT_REGISTRY = new Map<string, AudioEffectRegistration>([
  [PARAMETRIC_EQ_EFFECT_TYPE, EQ_REGISTRATION],
  [COMPRESSOR_EFFECT_TYPE, COMPRESSOR_REGISTRATION],
  [LIMITER_EFFECT_TYPE, LIMITER_REGISTRATION],
  [NOISE_GATE_EFFECT_TYPE, NOISE_GATE_REGISTRATION],
  [NOISE_REDUCTION_EFFECT_TYPE, NOISE_REDUCTION_REGISTRATION],
])

export const AUDIO_EFFECT_REGISTRATIONS = Object.freeze([...AUDIO_EFFECT_REGISTRY.values()])

export function audioEffectRegistration(type: string): AudioEffectRegistration | null {
  return AUDIO_EFFECT_REGISTRY.get(type) ?? null
}

export function cloneAudioEffectDescriptor(
  effect: AudioEffectDescriptor,
): AudioEffectDescriptor {
  return { ...effect, params: { ...effect.params } }
}

export function cloneAudioEffectStack(
  effects: readonly AudioEffectDescriptor[] | undefined,
): AudioEffectDescriptor[] {
  return (effects ?? []).map(cloneAudioEffectDescriptor)
}

export function createParametricEqEffect(id: string): AudioEffectDescriptor {
  return {
    id,
    type: PARAMETRIC_EQ_EFFECT_TYPE,
    version: PARAMETRIC_EQ_EFFECT_VERSION,
    enabled: true,
    params: { ...DEFAULT_EQ_PARAMS },
  }
}

export function createCompressorEffect(id: string): AudioEffectDescriptor {
  return {
    id,
    type: COMPRESSOR_EFFECT_TYPE,
    version: COMPRESSOR_EFFECT_VERSION,
    enabled: true,
    params: { ...DEFAULT_COMPRESSOR_PARAMS },
  }
}

export function createLimiterEffect(id: string): AudioEffectDescriptor {
  return {
    id,
    type: LIMITER_EFFECT_TYPE,
    version: LIMITER_EFFECT_VERSION,
    enabled: true,
    params: { ...DEFAULT_LIMITER_PARAMS },
  }
}

export function createNoiseGateEffect(id: string): AudioEffectDescriptor {
  return {
    id,
    type: NOISE_GATE_EFFECT_TYPE,
    version: NOISE_GATE_EFFECT_VERSION,
    enabled: true,
    params: { ...DEFAULT_NOISE_GATE_PARAMS },
  }
}

export function createNoiseReductionEffect(id: string): AudioEffectDescriptor {
  return {
    id,
    type: NOISE_REDUCTION_EFFECT_TYPE,
    version: NOISE_REDUCTION_EFFECT_VERSION,
    enabled: true,
    params: { ...DEFAULT_NOISE_REDUCTION_PARAMS },
  }
}

export function audioEffectParamsValidationError(
  effect: AudioEffectDescriptor,
): string | null {
  const registration = audioEffectRegistration(effect.type)
  if (!registration) return null
  if (effect.version !== registration.version) {
    return `unsupported ${effect.type} version ${effect.version}; expected ${registration.version}`
  }
  return registration.validateParams(effect.params)
}

export function jsStereoBlockCapabilities(): ReadonlySet<AudioEffectCapability> {
  return new Set<AudioEffectCapability>([JS_STEREO_BLOCK_CAPABILITY])
}

export function audioEffectHostCapabilities(options: {
  readonly jsStereoBlock: boolean
}): ReadonlySet<AudioEffectCapability> {
  const capabilities = new Set<AudioEffectCapability>()
  if (options.jsStereoBlock) capabilities.add(JS_STEREO_BLOCK_CAPABILITY)
  return capabilities
}

function resolveOne(
  effect: AudioEffectDescriptor,
  capabilities: ReadonlySet<AudioEffectCapability>,
): AudioEffectResolution {
  const registration = audioEffectRegistration(effect.type)
  if (!registration) {
    return {
      effect,
      label: effect.type || 'Unknown audio effect',
      status: 'unsupported',
      detail: `Audio effect type “${effect.type || '(empty)'}” is not installed; its data is preserved.`,
      identity: true,
    }
  }
  if (effect.version !== registration.version) {
    return {
      effect,
      label: registration.label,
      status: 'unsupported',
      detail: `Version ${effect.version} is not supported; expected ${registration.version}. Its data is preserved.`,
      identity: true,
    }
  }
  const validationError = audioEffectParamsValidationError(effect)
  if (validationError) {
    return {
      effect,
      label: registration.label,
      status: 'invalid',
      detail: `${validationError}; the effect is bypassed.`,
      identity: true,
    }
  }
  const missingCapability = registration.capabilities.find((capability) =>
    !capabilities.has(capability),
  )
  if (missingCapability) {
    return {
      effect,
      label: registration.label,
      status: 'unsupported',
      detail: `This audio host does not provide ${missingCapability}; the effect is bypassed.`,
      identity: true,
    }
  }
  if (!effect.enabled) {
    return {
      effect,
      label: registration.label,
      status: 'disabled',
      detail: 'Bypassed by the effect toggle.',
      identity: true,
    }
  }
  return {
    effect,
    label: registration.label,
    status: 'ready',
    detail: 'Applied in stack order.',
    identity: false,
  }
}

/** Resolve an ordered stack deterministically. Bad entries are reported and bypassed. */
export function resolveAudioEffectStack(
  effects: readonly AudioEffectDescriptor[],
  capabilities: ReadonlySet<AudioEffectCapability>,
): readonly AudioEffectResolution[] {
  return effects.map((effect) => resolveOne(effect, capabilities))
}

/** Stateful chain used by live playback and export. */
export function createAudioEffectChain(
  effects: readonly AudioEffectDescriptor[],
  sampleRate: number,
  capabilities: ReadonlySet<AudioEffectCapability> = jsStereoBlockCapabilities(),
): AudioEffectChain {
  const ready = resolveAudioEffectStack(effects, capabilities)
    .filter((resolution) => resolution.status === 'ready')
    .map((resolution) => resolution.effect)
  return createAudioEffectChainFromReady(ready, sampleRate)
}
