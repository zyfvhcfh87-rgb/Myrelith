import {
  MAX_METADATA_STRUCTURES,
  type StaticImageAnimationInfo,
  type StaticImageInspection,
  type InspectionContext,
  inspectionError,
  asciiAt,
  matchesAscii,
  ensureAvailable,
  u32Be,
  validatedInspection,
  validatedGeometry,
} from './binary'

export function inspectPng(context: InspectionContext): StaticImageInspection {
  const format = 'png'
  ensureAvailable(context, 0, 33, format, 'The PNG header')
  const bytes = context.bytes
  const ihdrLength = u32Be(bytes, 8)
  if (ihdrLength !== 13 || !matchesAscii(bytes, 12, 'IHDR')) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The PNG does not begin with a valid IHDR chunk.',
      format,
    )
  }
  const dimensions = {
    width: u32Be(bytes, 16),
    height: u32Be(bytes, 20),
  }
  let offset = 8
  let structureCount = 0
  let animation: StaticImageAnimationInfo = {
    isAnimated: false,
    frameCount: 1,
    loopCount: null,
  }
  let sawAnimationControl = false
  let sawFirstFrameControl = false

  while (offset < context.totalFileBytes) {
    structureCount += 1
    if (structureCount > MAX_METADATA_STRUCTURES) {
      inspectionError(
        'resource-limit',
        'metadata-structure-limit',
        'The PNG contains too many metadata chunks to inspect safely.',
        format,
      )
    }
    ensureAvailable(context, offset, 8, format, 'A PNG chunk header')
    const chunkLength = u32Be(bytes, offset)
    const chunkType = asciiAt(bytes, offset + 4, 4)
    const chunkEnd = offset + 12 + chunkLength
    if (!Number.isSafeInteger(chunkEnd) || chunkEnd > context.totalFileBytes) {
      inspectionError(
        'malformed-image',
        'malformed-image',
        `The PNG ${chunkType} chunk is truncated.`,
        format,
      )
    }

    if (chunkType === 'acTL') {
      if (sawAnimationControl || chunkLength !== 8) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The PNG animation control chunk is invalid.',
          format,
        )
      }
      ensureAvailable(
        context,
        offset + 8,
        8,
        format,
        'The PNG animation control chunk',
      )
      const frameCount = u32Be(bytes, offset + 8)
      if (frameCount === 0) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The PNG animation declares zero frames.',
          format,
        )
      }
      animation = {
        isAnimated: true,
        frameCount,
        loopCount: u32Be(bytes, offset + 12),
      }
      sawAnimationControl = true
    }

    if (chunkType === 'fcTL') {
      if (
        !sawAnimationControl
        || sawFirstFrameControl
        || chunkLength !== 26
      ) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The PNG first-frame control chunk is invalid or out of order.',
          format,
        )
      }
      ensureAvailable(
        context,
        offset + 8,
        26,
        format,
        'The PNG first-frame control chunk',
      )
      const payloadStart = offset + 8
      if (u32Be(bytes, payloadStart) !== 0) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The PNG first-frame control sequence must begin at zero.',
          format,
        )
      }
      const frameDimensions = {
        width: u32Be(bytes, payloadStart + 4),
        height: u32Be(bytes, payloadStart + 8),
      }
      validatedGeometry(frameDimensions, context.limits, format)
      const x = u32Be(bytes, payloadStart + 12)
      const y = u32Be(bytes, payloadStart + 16)
      const right = x + frameDimensions.width
      const bottom = y + frameDimensions.height
      if (
        !Number.isSafeInteger(right)
        || !Number.isSafeInteger(bottom)
        || right > dimensions.width
        || bottom > dimensions.height
      ) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The PNG first animation frame lies outside its canvas.',
          format,
        )
      }
      const disposeOperation = bytes[payloadStart + 24]
      const blendOperation = bytes[payloadStart + 25]
      if (disposeOperation > 2 || blendOperation > 1) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The PNG first animation frame uses invalid disposal or blend operations.',
          format,
        )
      }
      sawFirstFrameControl = true
    }

    // Slice 1 intentionally validates only the default/first frame metadata
    // before IDAT. Later fcTL/fdAT chunks remain outside this bounded gate.
    if (chunkType === 'IDAT' || chunkType === 'IEND') break
    if (chunkEnd > context.bytes.length) {
      inspectionError(
        'resource-limit',
        'header-scan-limit',
        `PNG metadata extends beyond Myrelith's ${context.limits.maxHeaderBytes}-byte image-header scan limit.`,
        format,
      )
    }
    offset = chunkEnd
  }

  return validatedInspection(
    format,
    'image/png',
    dimensions,
    animation,
    context.totalFileBytes,
    context.limits,
  )
}
