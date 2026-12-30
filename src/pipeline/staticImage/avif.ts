import {
  MAX_METADATA_STRUCTURES,
  type StaticImageInspection,
  type InspectionContext,
  type ParsedDimensions,
  inspectionError,
  asciiAt,
  matchesAscii,
  ensureAvailable,
  u32Be,
  u64Be,
  validatedInspection,
  validatedGeometry,
} from './binary'

const MAX_BMFF_DEPTH = 8

interface BmffBox {
  type: string
  payloadStart: number
  end: number
}

function readBmffBox(
  context: InspectionContext,
  offset: number,
  containerEnd: number,
): BmffBox {
  ensureAvailable(context, offset, 8, 'avif', 'An AVIF box header')
  const bytes = context.bytes
  const size32 = u32Be(bytes, offset)
  const type = asciiAt(bytes, offset + 4, 4)
  let headerBytes = 8
  let size: number

  if (size32 === 1) {
    ensureAvailable(context, offset + 8, 8, 'avif', 'An AVIF extended box size')
    const size64 = u64Be(bytes, offset + 8)
    if (size64 > BigInt(Number.MAX_SAFE_INTEGER)) {
      inspectionError(
        'resource-limit',
        'header-scan-limit',
        'An AVIF box size exceeds JavaScript safe-integer bounds.',
        'avif',
      )
    }
    size = Number(size64)
    headerBytes = 16
  } else if (size32 === 0) {
    size = containerEnd - offset
  } else {
    size = size32
  }

  if (size < headerBytes) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      `The AVIF ${type} box has an invalid size.`,
      'avif',
    )
  }
  const end = offset + size
  if (!Number.isSafeInteger(end) || end > containerEnd) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      `The AVIF ${type} box is truncated.`,
      'avif',
    )
  }
  return { type, payloadStart: offset + headerBytes, end }
}

function findAvifDimensions(
  context: InspectionContext,
  start: number,
  end: number,
  depth: number,
  count: { value: number },
  candidates: Map<string, ParsedDimensions>,
): ParsedDimensions | null {
  if (depth > MAX_BMFF_DEPTH) {
    inspectionError(
      'resource-limit',
      'metadata-structure-limit',
      'The AVIF metadata nesting is too deep to inspect safely.',
      'avif',
    )
  }
  let offset = start
  let largest: ParsedDimensions | null = null
  while (offset + 8 <= end) {
    count.value += 1
    if (count.value > MAX_METADATA_STRUCTURES) {
      inspectionError(
        'resource-limit',
        'metadata-structure-limit',
        'The AVIF contains too many metadata boxes to inspect safely.',
        'avif',
      )
    }
    const box = readBmffBox(context, offset, end)
    if (box.type === 'ispe') {
      ensureAvailable(
        context,
        box.payloadStart,
        12,
        'avif',
        'The AVIF image-spatial-extent box',
      )
      if (box.end - box.payloadStart < 12) {
        inspectionError(
          'malformed-image',
          'malformed-image',
          'The AVIF image-spatial-extent box is too short.',
          'avif',
        )
      }
      const candidate = {
        width: u32Be(context.bytes, box.payloadStart + 4),
        height: u32Be(context.bytes, box.payloadStart + 8),
      }
      const { pixelCount } = validatedGeometry(
        candidate,
        context.limits,
        'avif',
      )
      const candidateKey = `${candidate.width}x${candidate.height}`
      if (!candidates.has(candidateKey)) {
        candidates.set(candidateKey, candidate)
      }
      const largestPixels = largest
        ? largest.width * largest.height
        : -1
      if (pixelCount > largestPixels) largest = candidate
    }

    let childStart: number | null = null
    if (box.type === 'meta') {
      ensureAvailable(
        context,
        box.payloadStart,
        4,
        'avif',
        'The AVIF meta full-box header',
      )
      childStart = box.payloadStart + 4
    } else if (box.type === 'iprp' || box.type === 'ipco') {
      childStart = box.payloadStart
    }
    if (childStart !== null) {
      const found = findAvifDimensions(
        context,
        childStart,
        box.end,
        depth + 1,
        count,
        candidates,
      )
      if (found) {
        const foundPixels = found.width * found.height
        const largestPixels = largest
          ? largest.width * largest.height
          : -1
        if (foundPixels > largestPixels) largest = found
      }
    }

    offset = box.end
  }
  return largest
}

export function inspectAvif(
  context: InspectionContext,
): StaticImageInspection | null {
  if (!matchesAscii(context.bytes, 4, 'ftyp')) return null
  const ftyp = readBmffBox(context, 0, context.totalFileBytes)
  if (ftyp.type !== 'ftyp' || ftyp.end - ftyp.payloadStart < 8) return null
  ensureAvailable(
    context,
    ftyp.payloadStart,
    ftyp.end - ftyp.payloadStart,
    null,
    'The ISO BMFF file-type box',
  )
  const brands = new Set<string>()
  brands.add(asciiAt(context.bytes, ftyp.payloadStart, 4))
  for (
    let offset = ftyp.payloadStart + 8;
    offset + 4 <= ftyp.end;
    offset += 4
  ) {
    brands.add(asciiAt(context.bytes, offset, 4))
  }
  if (!brands.has('avif') && !brands.has('avis')) return null

  const dimensionCandidates = new Map<string, ParsedDimensions>()
  const dimensions = findAvifDimensions(
    context,
    ftyp.end,
    context.totalFileBytes,
    0,
    { value: 0 },
    dimensionCandidates,
  )
  if (!dimensions) {
    inspectionError(
      'malformed-image',
      'malformed-image',
      'The AVIF has no bounded image-spatial-extent metadata.',
      'avif',
    )
  }
  const isAnimated = brands.has('avis')
  return validatedInspection(
    'avif',
    'image/avif',
    dimensions,
    {
      isAnimated,
      frameCount: isAnimated ? null : 1,
      loopCount: null,
    },
    context.totalFileBytes,
    context.limits,
    [...dimensionCandidates.values()],
  )
}

export function hasAvifBrand(bytes: Uint8Array): boolean {
  if (bytes.length < 12 || !matchesAscii(bytes, 4, 'ftyp')) return false
  const declaredSize = u32Be(bytes, 0)
  const availableEnd = Math.min(
    declaredSize >= 16 ? declaredSize : bytes.length,
    bytes.length,
  )
  if (
    matchesAscii(bytes, 8, 'avif')
    || matchesAscii(bytes, 8, 'avis')
  ) {
    return true
  }
  for (let offset = 16; offset + 4 <= availableEnd; offset += 4) {
    if (
      matchesAscii(bytes, offset, 'avif')
      || matchesAscii(bytes, offset, 'avis')
    ) {
      return true
    }
  }
  return false
}
