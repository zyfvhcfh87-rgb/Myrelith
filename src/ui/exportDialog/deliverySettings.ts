import type { ExportProfile } from '../../domain/exportProfile'
import {
  DEFAULT_ALPHA_VIDEO_PROFILE,
  DEFAULT_AUDIO_ONLY_PROFILE,
  DEFAULT_IMAGE_SEQUENCE_PROFILE,
  parseExportSettings,
  type AlphaVideoCodec,
  type AudioOnlyContainer,
  type ChapterMode,
  type ExportSettingsUnion,
} from '../../domain/deliveryProduct'
import type { DeliveryKindUi } from '../ExportDialogSections'

export function deliverySettings(
  kind: DeliveryKindUi,
  drafts: {
    readonly pngPrefix: string
    readonly pngOverwrite: boolean
    readonly pngDestination: 'download' | 'directory'
    readonly audioContainer: AudioOnlyContainer
    readonly alphaCodec: AlphaVideoCodec
    readonly chapterMode: ChapterMode
    readonly videoAudio: Readonly<ExportProfile>
  },
): ExportSettingsUnion {
  if (kind === 'image-sequence') {
    return parseExportSettings({
      ...DEFAULT_IMAGE_SEQUENCE_PROFILE,
      fileNamePrefix: drafts.pngPrefix,
      overwriteExisting: drafts.pngDestination === 'directory' && drafts.pngOverwrite,
      destination: drafts.pngDestination,
      chapters: { mode: drafts.chapterMode },
    })
  }
  if (kind === 'audio-only') {
    const base = drafts.audioContainer === 'wav'
      ? DEFAULT_AUDIO_ONLY_PROFILE
      : drafts.audioContainer === 'mp4'
        ? {
            ...DEFAULT_AUDIO_ONLY_PROFILE,
            container: 'mp4' as const,
            codec: 'aac' as const,
            audioBitrate: 192_000,
            audioBitrateMode: 'variable' as const,
            mimeType: 'audio/mp4' as const,
            fileExtension: 'm4a' as const,
          }
        : {
            ...DEFAULT_AUDIO_ONLY_PROFILE,
            container: 'webm' as const,
            codec: 'opus' as const,
            audioBitrate: 128_000,
            audioBitrateMode: 'variable' as const,
            mimeType: 'audio/webm' as const,
            fileExtension: 'webm' as const,
          }
    return parseExportSettings({
      ...base,
      destination: drafts.videoAudio.destination === 'file' ? 'file' : 'download',
      chapters: { mode: drafts.chapterMode },
    })
  }
  if (kind === 'alpha-video') {
    const audioOff = drafts.videoAudio.audioChannelLayout === 'off'
    return parseExportSettings({
      ...DEFAULT_ALPHA_VIDEO_PROFILE,
      videoCodec: drafts.alphaCodec,
      audioCodec: audioOff ? null : 'opus',
      audioChannelLayout: audioOff ? 'off' : drafts.videoAudio.audioChannelLayout,
      audioBitrate: audioOff ? null : (drafts.videoAudio.audioBitrate ?? 192_000),
      audioBitrateMode: audioOff ? null : (drafts.videoAudio.audioBitrateMode ?? 'variable'),
      destination: drafts.videoAudio.destination,
      chapters: { mode: drafts.chapterMode },
    })
  }
  return drafts.videoAudio
}
