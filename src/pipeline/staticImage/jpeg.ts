import {
  MAX_METADATA_STRUCTURES,
  type StaticImageInspection,
  type InspectionContext,
  inspectionError,
  ensureAvailable,
  u16Be,
  validatedInspection,
} from './binary'

const JPEG_START_OF_FRAME_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
])

export function inspectJpeg(context: InspectionContext): StaticImageInspection {
  const format = 'jpeg'
  const bytes = context.bytes
  let offset = 2
  let structureCount = 0

  while (offset < context.totalFileBytes) {
    structureCount += 1
    if (structureCount > MAX_METADATA_STRUCTURES) {
      inspectionError(
        'resource-limit',
        'metadata-structure-limit',
        'The JPEG contains too many metadata segments to inspect safely.',
        format,
      )
    }
    ensureAvailable(context, offset, 2, format, 'A JPEG marker')
    if (bytes[offset] !== 0xff) {
      inspectionError(
        'malformed-image',
        'malformed-image',
        'The JPEG contains invalid data before its frame header.',
        format,
      )
    }
    while (offset < context.bytes.length && bytes[offset] === 0xff) offset += 1
    ensureAvailable(context, offset, 1, format, 'A JPEG marker code')
    const marker = bytes[offset]
    offset += 1

    if (marker === 0xd9 || marker === 0xda) {
      inspectionError(
        'malformed-image',
        'malformed-image',
        'The JPEG has no supported start-of-frame header.',
        format,
      )
    }
    if (
      marker === 0x01
      || marker === 0xd8
      || (marker >= 0xd0 && marker <= 0xd7)
    ) {
      continue
    }

    ensureAvailable(context, offset, 2, format, 'A JPEG segment length')
    const segmentLength = u16Be(bytes, offset)
    if (segmentLength < 2) {
      inspectionError(
        'malformed-image',
        'malformed-image',
        'The JPEG contains an invalid segment length.',
        format,
      )
    }
    const segmentEnd = offset + segmentLength
    if (!Number.isSafeInteger(segmentEnd) || segmentEnd > context.totalFileBytes) {
      inspectionError(
        'malformed-image',
        'malformed-image',
        'A JPEG segment is truncated.',
        format,
      )
    }

    if (JPEG_START_OF_FRAME_MARKERS.has(marker)) {
      if (segmentLength < 8) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The JPEG start-of-frame header is too short.',
          format,
        )
      }
      ensureAvailable(
        context,
        offset,
        8,
        format,
        'The JPEG start-of-frame header',
      )
      return validatedInspection(
        format,
        'image/jpeg',
        {
          width: u16Be(bytes, offset + 5),
          height: u16Be(bytes, offset + 3),
        },
        { isAnimated: false, frameCount: 1, loopCount: null },
        context.totalFileBytes,
        context.limits,
      )
    }

    if (segmentEnd > context.bytes.length) {
      inspectionError(
        'resource-limit',
        'header-scan-limit',
        `JPEG metadata extends beyond Myrelith's ${context.limits.maxHeaderBytes}-byte image-header scan limit.`,
        format,
      )
    }
    offset = segmentEnd
  }

  inspectionError(
    'malformed-image',
    'malformed-image',
    'The JPEG ends before a start-of-frame header.',
    format,
  )
}
