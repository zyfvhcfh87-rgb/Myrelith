export const STATIC_IMAGE_RESOURCE_LIMITS = Object.freeze({
  maxFileBytes: 256 * 1024 * 1024,
  maxHeaderBytes: 4 * 1024 * 1024,
  maxDimension: 16_384,
  maxPixels: 64 * 1024 * 1024,
  maxBytesPerPixel: 4,
  maxAggregateDecodedBytes: 256 * 1024 * 1024,
})

export const MAX_METADATA_STRUCTURES = 4_096

export type StaticImageFormat = 'png' | 'jpeg' | 'webp' | 'avif'
export type StaticImageMimeType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/avif'

export type StaticImageDetectedFormat =
  | StaticImageFormat
  | 'gif'
  | 'svg'
  | null

export type StaticImageInspectionFailureReason =
  | 'unsupported-format'
  | 'malformed-image'
  | 'resource-limit'

export type StaticImageInspectionErrorCode =
  | 'unsupported-format'
  | 'malformed-image'
  | 'file-size-limit'
  | 'header-scan-limit'
  | 'metadata-structure-limit'
  | 'dimension-limit'
  | 'pixel-limit'
  | 'decoded-byte-limit'

export interface StaticImageResourceLimits {
  maxFileBytes: number
  maxHeaderBytes: number
  maxDimension: number
  maxPixels: number
  maxBytesPerPixel: number
  maxAggregateDecodedBytes: number
}

export type StaticImageResourceLimitOverrides = Partial<
  Omit<StaticImageResourceLimits, 'maxBytesPerPixel'>
>

export interface StaticImageAnimationInfo {
  isAnimated: boolean
  /** Declared frame count when the container exposes one cheaply. */
  frameCount: number | null
  /**
   * The format's encoded loop field. PNG and WebP use zero for infinite
   * looping. Null means that the bounded header did not expose the field.
   */
  loopCount: number | null
}

export interface StaticImageDimensions {
  readonly width: number
  readonly height: number
}

export interface StaticImageInspection {
  format: StaticImageFormat
  mimeType: StaticImageMimeType
  /** Exact source size bound to the bytes that produced this inspection. */
  fileBytes: number
  /**
   * Conservative encoded extent used for resource budgeting before decode.
   * For AVIF collections this is the greatest-area advertised item extent,
   * which is not necessarily the primary item the browser will decode.
   */
  width: number
  height: number
  pixelCount: number
  /** Conservative RGBA allocation used at image decode boundaries. */
  decodedBytes: number
  /**
   * Bounded, unique encoded extents that a browser-decoded primary image may
   * match, before orientation. AVIF can advertise primary, auxiliary, and
   * derived item properties; the greatest-area budget extent is therefore not
   * treated as proof of the primary item's dimensions.
   */
  dimensionCandidates: readonly StaticImageDimensions[]
  animation: StaticImageAnimationInfo
}

export interface InspectStaticImageBytesOptions {
  /**
   * Full source size when `bytes` is only a bounded prefix. Defaults to the
   * supplied byte length.
   */
  totalFileBytes?: number
  /** Tests and stricter callers may lower, but never relax, policy ceilings. */
  limits?: StaticImageResourceLimitOverrides
}

export interface InspectStaticImageBlobOptions {
  signal?: AbortSignal
  /** Tests and stricter callers may lower, but never relax, policy ceilings. */
  limits?: StaticImageResourceLimitOverrides
}

export class StaticImageInspectionError extends Error {
  readonly reason: StaticImageInspectionFailureReason
  readonly code: StaticImageInspectionErrorCode
  readonly detectedFormat: StaticImageDetectedFormat

  constructor(
    reason: StaticImageInspectionFailureReason,
    code: StaticImageInspectionErrorCode,
    message: string,
    detectedFormat: StaticImageDetectedFormat = null,
    cause?: unknown,
  ) {
    super(message, { cause })
    this.name = 'StaticImageInspectionError'
    this.reason = reason
    this.code = code
    this.detectedFormat = detectedFormat
  }
}

export interface InspectionContext {
  bytes: Uint8Array
  totalFileBytes: number
  limits: StaticImageResourceLimits
}

export interface ParsedDimensions {
  width: number
  height: number
}

export function inspectionError(
  reason: StaticImageInspectionFailureReason,
  code: StaticImageInspectionErrorCode,
  message: string,
  detectedFormat: StaticImageDetectedFormat = null,
): never {
  throw new StaticImageInspectionError(
    reason,
    code,
    message,
    detectedFormat,
  )
}

export function resolvedLimits(
  overrides: StaticImageResourceLimitOverrides | undefined,
): StaticImageResourceLimits {
  if (overrides !== undefined) {
    for (const [name, value] of Object.entries(overrides)) {
      if (
        name === 'maxBytesPerPixel'
        || !Object.prototype.hasOwnProperty.call(
          STATIC_IMAGE_RESOURCE_LIMITS,
          name,
        )
      ) {
        throw new TypeError(`${name} is not an overridable image resource limit`)
      }
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new TypeError(`${name} must be a positive safe integer`)
      }
      const ceiling = STATIC_IMAGE_RESOURCE_LIMITS[
        name as keyof StaticImageResourceLimits
      ]
      if (value > ceiling) {
        throw new RangeError(
          `${name} cannot exceed Myrelith's immutable ${ceiling} ceiling`,
        )
      }
    }
  }
  const limits = {
    ...STATIC_IMAGE_RESOURCE_LIMITS,
    ...overrides,
  }
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${name} must be a positive safe integer`)
    }
  }
  return Object.freeze(limits)
}

export function hasBytes(bytes: Uint8Array, expected: readonly number[]): boolean {
  if (bytes.length < expected.length) return false
  return expected.every((value, index) => bytes[index] === value)
}

export function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let value = ''
  for (let index = 0; index < length; index += 1) {
    value += String.fromCharCode(bytes[offset + index])
  }
  return value
}

export function matchesAscii(
  bytes: Uint8Array,
  offset: number,
  value: string,
): boolean {
  if (offset < 0 || offset + value.length > bytes.length) return false
  for (let index = 0; index < value.length; index += 1) {
    if (bytes[offset + index] !== value.charCodeAt(index)) return false
  }
  return true
}

export function ensureAvailable(
  context: InspectionContext,
  offset: number,
  length: number,
  format: StaticImageDetectedFormat,
  detail: string,
): void {
  const end = offset + length
  if (
    !Number.isSafeInteger(offset)
    || !Number.isSafeInteger(length)
    || offset < 0
    || length < 0
    || !Number.isSafeInteger(end)
  ) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      `${detail} uses an invalid byte range.`,
      format,
    )
  }
  if (end <= context.bytes.length) return
  if (end > context.totalFileBytes) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      `${detail} is truncated.`,
      format,
    )
  }
  inspectionError(
    'resource-limit',
    'header-scan-limit',
    `${detail} lies beyond Myrelith's ${context.limits.maxHeaderBytes}-byte image-header scan limit.`,
    format,
  )
}

export function u16Be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

export function u16Le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

export function u24Le(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
  )
}

export function u32Be(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset] * 0x1000000
    + (bytes[offset + 1] << 16)
    + (bytes[offset + 2] << 8)
    + bytes[offset + 3]
  )
}

export function u32Le(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]
    + bytes[offset + 1] * 0x100
    + bytes[offset + 2] * 0x10000
    + bytes[offset + 3] * 0x1000000
  )
}

export function u64Be(bytes: Uint8Array, offset: number): bigint {
  let value = 0n
  for (let index = 0; index < 8; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index])
  }
  return value
}

export function validatedInspection(
  format: StaticImageFormat,
  mimeType: StaticImageMimeType,
  dimensions: ParsedDimensions,
  animation: StaticImageAnimationInfo,
  fileBytes: number,
  limits: StaticImageResourceLimits,
  dimensionCandidates: readonly ParsedDimensions[] = [dimensions],
): StaticImageInspection {
  const { pixelCount, decodedBytes } = validatedGeometry(
    dimensions,
    limits,
    format,
  )
  const { width, height } = dimensions
  const uniqueCandidates = new Map<string, StaticImageDimensions>()
  for (const candidate of dimensionCandidates) {
    validatedGeometry(candidate, limits, format)
    const key = `${candidate.width}x${candidate.height}`
    if (!uniqueCandidates.has(key)) {
      uniqueCandidates.set(
        key,
        Object.freeze({
          width: candidate.width,
          height: candidate.height,
        }),
      )
    }
  }
  const budgetKey = `${width}x${height}`
  if (!uniqueCandidates.has(budgetKey)) {
    uniqueCandidates.set(budgetKey, Object.freeze({ width, height }))
  }
  if (uniqueCandidates.size > MAX_METADATA_STRUCTURES) {
    inspectionError(
      'resource-limit',
      'metadata-structure-limit',
      'The image exposes too many distinct dimension candidates.',
      format,
    )
  }
  return Object.freeze({
    format,
    mimeType,
    fileBytes,
    width,
    height,
    pixelCount,
    decodedBytes,
    dimensionCandidates: Object.freeze([...uniqueCandidates.values()]),
    animation: Object.freeze({ ...animation }),
  })
}

export function validatedGeometry(
  dimensions: ParsedDimensions,
  limits: StaticImageResourceLimits,
  format: StaticImageDetectedFormat,
): { pixelCount: number; decodedBytes: number } {
  const { width, height } = dimensions
  if (
    !Number.isSafeInteger(width)
    || !Number.isSafeInteger(height)
    || width <= 0
    || height <= 0
  ) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The image dimensions are not positive safe integers.',
      format,
    )
  }
  if (width > limits.maxDimension || height > limits.maxDimension) {
    inspectionError(
      'resource-limit',
      'dimension-limit',
      `${width}×${height} exceeds Myrelith's ${limits.maxDimension}px image-edge limit.`,
      format,
    )
  }
  const pixelCount = width * height
  if (!Number.isSafeInteger(pixelCount) || pixelCount > limits.maxPixels) {
    inspectionError(
      'resource-limit',
      'pixel-limit',
      `${width}×${height} exceeds Myrelith's ${limits.maxPixels}-pixel image limit.`,
      format,
    )
  }
  const decodedBytes = pixelCount * limits.maxBytesPerPixel
  if (
    !Number.isSafeInteger(decodedBytes)
    || decodedBytes > limits.maxAggregateDecodedBytes
  ) {
    inspectionError(
      'resource-limit',
      'decoded-byte-limit',
      `${width}×${height} would exceed Myrelith's ${limits.maxAggregateDecodedBytes}-byte decoded-image budget.`,
      format,
    )
  }
  return { pixelCount, decodedBytes }
}
