/**
 * Bounded, content-based inspection for raster-image sources.
 *
 * This module deliberately does not decode pixels. It establishes a small,
 * immutable policy boundary before a Blob reaches ImageDecoder or
 * createImageBitmap. The eventual decoder must still verify its output
 * dimensions because encoded metadata is not proof that decoding will agree.
 */

import { abortError, throwIfAborted } from '../domain/errors'
import {
  type StaticImageDetectedFormat,
  type StaticImageResourceLimits,
  type StaticImageInspection,
  type InspectStaticImageBytesOptions,
  type InspectStaticImageBlobOptions,
  inspectionError,
  resolvedLimits,
  hasBytes,
  matchesAscii,
} from './staticImage/binary'
import { inspectPng } from './staticImage/png'
import { inspectJpeg } from './staticImage/jpeg'
import { inspectWebp } from './staticImage/webp'
import { inspectAvif, hasAvifBrand } from './staticImage/avif'

export { STATIC_IMAGE_RESOURCE_LIMITS, StaticImageInspectionError } from './staticImage/binary'
export type {
  StaticImageFormat,
  StaticImageMimeType,
  StaticImageDetectedFormat,
  StaticImageInspectionFailureReason,
  StaticImageInspectionErrorCode,
  StaticImageResourceLimits,
  StaticImageResourceLimitOverrides,
  StaticImageAnimationInfo,
  StaticImageDimensions,
  StaticImageInspection,
  InspectStaticImageBytesOptions,
  InspectStaticImageBlobOptions,
} from './staticImage/binary'

const INSPECTION_CANCELLED = 'Static image inspection was cancelled'

function asciiLower(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte
}

function looksLikeSvg(bytes: Uint8Array): boolean {
  const scanLength = Math.min(bytes.length, 4_096)
  for (let offset = 0; offset + 4 <= scanLength; offset += 1) {
    if (
      bytes[offset] === 0x3c
      && asciiLower(bytes[offset + 1]) === 0x73
      && asciiLower(bytes[offset + 2]) === 0x76
      && asciiLower(bytes[offset + 3]) === 0x67
    ) {
      const next = bytes[offset + 4]
      if (
        offset + 4 === scanLength
        || next === 0x3e
        || next === 0x2f
        || next === 0x20
        || next === 0x09
        || next === 0x0a
        || next === 0x0d
      ) return true
    }
  }
  return false
}

function detectStaticImageFormat(
  bytes: Uint8Array,
): StaticImageDetectedFormat {
  if (hasBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'png'
  }
  if (hasBytes(bytes, [0xff, 0xd8])) return 'jpeg'
  if (matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP')) {
    return 'webp'
  }
  if (hasAvifBrand(bytes)) return 'avif'
  if (matchesAscii(bytes, 0, 'GIF87a') || matchesAscii(bytes, 0, 'GIF89a')) {
    return 'gif'
  }
  if (looksLikeSvg(bytes)) return 'svg'
  return null
}

function inspectStaticImageBytesWithLimits(
  sourceBytes: Uint8Array,
  totalFileBytes: number,
  limits: StaticImageResourceLimits,
): StaticImageInspection {
  if (
    !Number.isSafeInteger(totalFileBytes)
    || totalFileBytes < sourceBytes.byteLength
    || totalFileBytes < 0
  ) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The static-image source size is invalid.',
    )
  }
  const bytes = sourceBytes.subarray(
    0,
    Math.min(sourceBytes.byteLength, limits.maxHeaderBytes),
  )
  const detectedFormat = detectStaticImageFormat(bytes)
  if (totalFileBytes > limits.maxFileBytes) {
    inspectionError(
      'resource-limit',
      'file-size-limit',
      `${totalFileBytes} bytes exceeds Myrelith's ${limits.maxFileBytes}-byte static-image file limit.`,
      detectedFormat,
    )
  }
  const context = { bytes, totalFileBytes, limits }

  if (detectedFormat === 'png') {
    return inspectPng(context)
  }
  if (detectedFormat === 'jpeg') return inspectJpeg(context)
  if (detectedFormat === 'webp') return inspectWebp(context)
  if (detectedFormat === 'avif') {
    const avif = inspectAvif(context)
    if (avif) return avif
  }
  if (detectedFormat === 'gif') {
    inspectionError(
      'unsupported-format',
      'unsupported-format',
      'Animated GIF is not supported. Use PNG, JPEG, WebP, or AVIF.',
      'gif',
    )
  }
  if (detectedFormat === 'svg') {
    inspectionError(
      'unsupported-format',
      'unsupported-format',
      'SVG is not supported because Myrelith accepts decoded raster images only.',
      'svg',
    )
  }
  inspectionError(
    'unsupported-format',
    'unsupported-format',
    'The file bytes are not a supported PNG, JPEG, WebP, or AVIF image.',
  )
}

/**
 * Inspect a full image byte array or a bounded prefix plus `totalFileBytes`.
 * Declared filename and MIME are intentionally not accepted as inputs.
 */
export function inspectStaticImageBytes(
  sourceBytes: Uint8Array,
  options: InspectStaticImageBytesOptions = {},
): StaticImageInspection {
  const limits = resolvedLimits(options.limits)
  return inspectStaticImageBytesWithLimits(
    sourceBytes,
    options.totalFileBytes ?? sourceBytes.byteLength,
    limits,
  )
}

/**
 * Read at most the configured header budget from a Blob/File and inspect it.
 * Blob.arrayBuffer() cannot be cancelled, so abort wins the public promise and
 * the abandoned bounded read is allowed to settle without retaining results.
 */
export async function inspectStaticImageBlob(
  blob: Blob,
  options: InspectStaticImageBlobOptions = {},
): Promise<StaticImageInspection> {
  const limits = resolvedLimits(options.limits)
  throwIfAborted(options.signal, INSPECTION_CANCELLED)
  if (!Number.isSafeInteger(blob.size) || blob.size < 0) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The static-image Blob size is invalid.',
    )
  }

  const read = blob.slice(0, limits.maxHeaderBytes).arrayBuffer()
  let removeAbortListener = (): void => {}
  const aborted = options.signal
    ? new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => reject(abortError(INSPECTION_CANCELLED))
        options.signal?.addEventListener('abort', onAbort, { once: true })
        removeAbortListener = () => {
          options.signal?.removeEventListener('abort', onAbort)
        }
      })
    : null
  try {
    const buffer = await (aborted ? Promise.race([read, aborted]) : read)
    throwIfAborted(options.signal, INSPECTION_CANCELLED)
    return inspectStaticImageBytesWithLimits(
      new Uint8Array(buffer),
      blob.size,
      limits,
    )
  } finally {
    removeAbortListener()
  }
}
