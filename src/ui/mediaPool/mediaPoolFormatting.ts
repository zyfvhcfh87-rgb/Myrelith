import type { PortableAssetDescriptor } from '../../domain/projectFile'
import type { MediaCompatibilityItem, MediaTrackCompatibility } from '../../domain/mediaCompatibility'
import type { FrameRate } from '../../domain/schema'
import { formatTimecode, microsecondsDurationToFrames } from '../../domain/time'
import { formatBytes } from '../../app/proxyController'
import { formatFrameRate } from '../frameRateLabel'

export function formatAssetMetadata(
  descriptor: PortableAssetDescriptor,
  projectRate: FrameRate,
  compatibilityItem?: MediaCompatibilityItem,
): string {
  const duration = formatTimecode(
    microsecondsDurationToFrames(
      descriptor.durationMicroseconds,
      projectRate,
    ),
    projectRate,
  )
  if (descriptor.kind === 'video') {
    const dimensions = descriptor.width && descriptor.height
      ? `${descriptor.width}×${descriptor.height}`
      : 'Video'
    const projection = descriptor.partialTrackSelection === 'video-only'
      ? ' · Video only'
      : ''
    return `${dimensions} · ${duration}${projection}`
  }
  if (descriptor.kind === 'audio') {
    const quality = descriptor.audioSampleRate
      ? `${descriptor.audioSampleRate / 1_000} kHz`
      : 'Audio'
    const projection = descriptor.partialTrackSelection === 'audio-only'
      ? ' · Audio only'
      : ''
    return `${quality} · ${duration}${projection}`
  }
  const dimensions = descriptor.width && descriptor.height
    ? `${descriptor.width}×${descriptor.height}`
    : 'Still image'
  const animation = compatibilityItem?.report?.image?.firstFrameOnly
    ? ' · First frame only'
    : ''
  return `${dimensions} · ${duration}${animation}`
}

const DECODER_PATH_LABELS: Record<
  NonNullable<MediaTrackCompatibility['decoderPath']>,
  string
> = {
  native: 'Native browser decoder',
  'local-prores': 'Local fallback (ProRes)',
  'local-ac3': 'Local fallback (AC-3/E-AC-3)',
}

export function formatSelectedFile(item: MediaCompatibilityItem): string {
  return `${item.declaredMimeType || 'Unknown file type'} · ${formatBytes(item.size)}`
}

export function trackLabel(track: MediaTrackCompatibility): string {
  const kind = track.kind === 'video' ? 'Video' : 'Audio'
  return `${kind} track ${track.number}${track.primary ? ' (primary)' : ''}`
}

export function formatTrack(track: MediaTrackCompatibility): string {
  const parts: string[] = []
  if (track.kind === 'video') {
    if (track.width && track.height) parts.push(`${track.width}×${track.height}`)
    if (track.frameRate) parts.push(`${formatFrameRate(track.frameRate)} fps`)
  } else {
    if (track.sampleRate) parts.push(`${track.sampleRate / 1_000} kHz`)
    if (track.channels) {
      parts.push(`${track.channels} ${track.channels === 1 ? 'channel' : 'channels'}`)
    }
  }
  parts.push(
    track.codecParameter
      ?? track.decoderConfig?.codec
      ?? track.codec
      ?? track.internalCodecId
      ?? 'Unknown codec',
  )
  if (track.decoderPath) parts.push(DECODER_PATH_LABELS[track.decoderPath])
  return parts.join(' · ')
}
