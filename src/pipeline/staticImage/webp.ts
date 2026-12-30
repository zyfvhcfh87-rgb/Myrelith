import {
  MAX_METADATA_STRUCTURES,
  type StaticImageInspection,
  type InspectionContext,
  type ParsedDimensions,
  inspectionError,
  asciiAt,
  ensureAvailable,
  u16Le,
  u24Le,
  u32Le,
  validatedInspection,
  validatedGeometry,
} from './binary'

function webpVp8Dimensions(
  context: InspectionContext,
  payloadStart: number,
  payloadLength: number,
): ParsedDimensions {
  if (payloadLength < 10) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP VP8 frame header is too short.',
      'webp',
    )
  }
  ensureAvailable(
    context,
    payloadStart,
    10,
    'webp',
    'The WebP VP8 frame header',
  )
  const bytes = context.bytes
  if (
    bytes[payloadStart + 3] !== 0x9d
    || bytes[payloadStart + 4] !== 0x01
    || bytes[payloadStart + 5] !== 0x2a
  ) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP VP8 frame signature is invalid.',
      'webp',
    )
  }
  return {
    width: u16Le(bytes, payloadStart + 6) & 0x3fff,
    height: u16Le(bytes, payloadStart + 8) & 0x3fff,
  }
}

function webpVp8lDimensions(
  context: InspectionContext,
  payloadStart: number,
  payloadLength: number,
): ParsedDimensions {
  if (payloadLength < 5) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP VP8L frame header is too short.',
      'webp',
    )
  }
  ensureAvailable(
    context,
    payloadStart,
    5,
    'webp',
    'The WebP VP8L frame header',
  )
  const bytes = context.bytes
  if (bytes[payloadStart] !== 0x2f) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP VP8L frame signature is invalid.',
      'webp',
    )
  }
  return {
    width: 1 + bytes[payloadStart + 1]
      + ((bytes[payloadStart + 2] & 0x3f) << 8),
    height: 1 + (bytes[payloadStart + 2] >> 6)
      + (bytes[payloadStart + 3] << 2)
      + ((bytes[payloadStart + 4] & 0x0f) << 10),
  }
}

function incrementWebpStructureCount(count: { value: number }): void {
  count.value += 1
  if (count.value > MAX_METADATA_STRUCTURES) {
    inspectionError(
      'resource-limit',
      'metadata-structure-limit',
      'The WebP contains too many chunks to inspect safely.',
      'webp',
    )
  }
}

function inspectWebpAnimationFrame(
  context: InspectionContext,
  payloadStart: number,
  payloadLength: number,
  canvas: ParsedDimensions,
  structureCount: { value: number },
): void {
  if (payloadLength < 16) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP animation frame header is too short.',
      'webp',
    )
  }
  ensureAvailable(
    context,
    payloadStart,
    16,
    'webp',
    'The WebP animation frame header',
  )

  const bytes = context.bytes
  const x = u24Le(bytes, payloadStart) * 2
  const y = u24Le(bytes, payloadStart + 3) * 2
  const frameDimensions = {
    width: 1 + u24Le(bytes, payloadStart + 6),
    height: 1 + u24Le(bytes, payloadStart + 9),
  }
  validatedGeometry(frameDimensions, context.limits, 'webp')
  const right = x + frameDimensions.width
  const bottom = y + frameDimensions.height
  if (
    !Number.isSafeInteger(right)
    || !Number.isSafeInteger(bottom)
    || right > canvas.width
    || bottom > canvas.height
  ) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP animation frame lies outside its canvas.',
      'webp',
    )
  }
  if ((bytes[payloadStart + 15] & 0xfc) !== 0) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP animation frame uses reserved flag bits.',
      'webp',
    )
  }

  const payloadEnd = payloadStart + payloadLength
  let offset = payloadStart + 16
  while (offset + 8 <= payloadEnd) {
    incrementWebpStructureCount(structureCount)
    ensureAvailable(
      context,
      offset,
      8,
      'webp',
      'A WebP animation frame subchunk header',
    )
    const chunkType = asciiAt(bytes, offset, 4)
    const chunkLength = u32Le(bytes, offset + 4)
    const nestedPayloadStart = offset + 8
    const paddedLength = chunkLength + (chunkLength & 1)
    const chunkEnd = nestedPayloadStart + paddedLength
    if (!Number.isSafeInteger(chunkEnd) || chunkEnd > payloadEnd) {
      inspectionError(
        'malformed-image',
        'malformed-image',
        `The WebP animation frame ${chunkType} subchunk is truncated.`,
        'webp',
      )
    }

    let nestedDimensions: ParsedDimensions | null = null
    if (chunkType === 'VP8 ') {
      nestedDimensions = webpVp8Dimensions(
        context,
        nestedPayloadStart,
        chunkLength,
      )
    } else if (chunkType === 'VP8L') {
      nestedDimensions = webpVp8lDimensions(
        context,
        nestedPayloadStart,
        chunkLength,
      )
    }
    if (nestedDimensions !== null) {
      validatedGeometry(nestedDimensions, context.limits, 'webp')
      if (
        nestedDimensions.width !== frameDimensions.width
        || nestedDimensions.height !== frameDimensions.height
      ) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The WebP animation frame dimensions disagree with its image data.',
          'webp',
        )
      }
      return
    }

    if (chunkEnd > context.bytes.length) {
      inspectionError(
        'resource-limit',
        'header-scan-limit',
        `WebP animation frame metadata extends beyond Myrelith's ${context.limits.maxHeaderBytes}-byte image-header scan limit.`,
        'webp',
      )
    }
    offset = chunkEnd
  }

  inspectionError(
    'malformed-image',
    'malformed-image',
    'The WebP animation frame has no supported image subchunk.',
    'webp',
  )
}

export function inspectWebp(context: InspectionContext): StaticImageInspection {
  const format = 'webp'
  ensureAvailable(context, 0, 12, format, 'The WebP RIFF header')
  const bytes = context.bytes
  const declaredEnd = u32Le(bytes, 4) + 8
  if (declaredEnd < 12 || declaredEnd > context.totalFileBytes) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP RIFF size is invalid or truncated.',
      format,
    )
  }

  let offset = 12
  const structureCount = { value: 0 }
  let dimensions: ParsedDimensions | null = null
  let extendedAnimation = false
  let sawImageData = false
  let loopCount: number | null = null

  while (offset + 8 <= declaredEnd) {
    incrementWebpStructureCount(structureCount)
    ensureAvailable(context, offset, 8, format, 'A WebP chunk header')
    const chunkType = asciiAt(bytes, offset, 4)
    const chunkLength = u32Le(bytes, offset + 4)
    const payloadStart = offset + 8
    const paddedLength = chunkLength + (chunkLength & 1)
    const chunkEnd = payloadStart + paddedLength
    if (!Number.isSafeInteger(chunkEnd) || chunkEnd > declaredEnd) {
      inspectionError(
        'malformed-image',
        'malformed-image',
        `The WebP ${chunkType} chunk is truncated.`,
        format,
      )
    }

    if (chunkType === 'VP8X') {
      if (dimensions || chunkLength !== 10) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The WebP extended header is invalid.',
          format,
        )
      }
      ensureAvailable(
        context,
        payloadStart,
        10,
        format,
        'The WebP extended header',
      )
      const flags = bytes[payloadStart]
      if ((flags & 0xc1) !== 0) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The WebP extended header uses reserved feature bits.',
          format,
        )
      }
      dimensions = {
        width: 1 + u24Le(bytes, payloadStart + 4),
        height: 1 + u24Le(bytes, payloadStart + 7),
      }
      extendedAnimation = (flags & 0x02) !== 0
    } else if (chunkType === 'VP8 ') {
      const frameDimensions = webpVp8Dimensions(
        context,
        payloadStart,
        chunkLength,
      )
      validatedGeometry(frameDimensions, context.limits, format)
      if (
        dimensions !== null
        && (
          dimensions.width !== frameDimensions.width
          || dimensions.height !== frameDimensions.height
        )
      ) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The WebP canvas dimensions disagree with its VP8 image data.',
          format,
        )
      }
      dimensions = frameDimensions
      sawImageData = true
    } else if (chunkType === 'VP8L') {
      const frameDimensions = webpVp8lDimensions(
        context,
        payloadStart,
        chunkLength,
      )
      validatedGeometry(frameDimensions, context.limits, format)
      if (
        dimensions !== null
        && (
          dimensions.width !== frameDimensions.width
          || dimensions.height !== frameDimensions.height
        )
      ) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The WebP canvas dimensions disagree with its VP8L image data.',
          format,
        )
      }
      dimensions = frameDimensions
      sawImageData = true
    } else if (chunkType === 'ANIM' && extendedAnimation) {
      if (chunkLength < 6) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The WebP animation header is too short.',
          format,
        )
      }
      ensureAvailable(
        context,
        payloadStart,
        6,
        format,
        'The WebP animation header',
      )
      loopCount = u16Le(bytes, payloadStart + 4)
    } else if (chunkType === 'ANMF') {
      if (!extendedAnimation || dimensions === null) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'A WebP animation frame requires an animated VP8X canvas.',
          format,
        )
      }
      inspectWebpAnimationFrame(
        context,
        payloadStart,
        chunkLength,
        dimensions,
        structureCount,
      )
      sawImageData = true
    }

    if (chunkEnd > context.bytes.length) {
      if (
        sawImageData
        && dimensions !== null
        && (!extendedAnimation || loopCount !== null)
      ) {
        break
      }
      inspectionError(
        'resource-limit',
        'header-scan-limit',
        `WebP metadata extends beyond Myrelith's ${context.limits.maxHeaderBytes}-byte image-header scan limit.`,
        format,
      )
    }
    offset = chunkEnd
    if (
      offset < declaredEnd
      && offset + 8 > context.bytes.length
      && sawImageData
      && dimensions !== null
      && (!extendedAnimation || loopCount !== null)
    ) {
      break
    }
  }

  if (!dimensions || !sawImageData) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The WebP has no supported image frame.',
      format,
    )
  }
  if (extendedAnimation && loopCount === null) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The animated WebP has no animation control header.',
      format,
    )
  }

  return validatedInspection(
    format,
    'image/webp',
    dimensions,
    {
      isAnimated: extendedAnimation,
      frameCount: extendedAnimation ? null : 1,
      loopCount,
    },
    context.totalFileBytes,
    context.limits,
  )
}
