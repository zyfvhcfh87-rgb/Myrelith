/**
 * pipeline/playback-audio.ts — bounded live timeline audio playback.
 *
 * Mediabunny decodes short, sequential AudioBuffer windows. Playback first
 * normalizes decoded PCM onto the document sample grid, then schedules every
 * buffer against one AudioContext anchor. Refill timers only maintain a rolling
 * lookahead; they never drive timeline position. The shared AudioContext clock
 * remains the master clock.
 */

export {
  PLAYBACK_AUDIO_LOOKAHEAD_SECONDS,
  PLAYBACK_AUDIO_START_LEAD_SECONDS,
  PLAYBACK_AUDIO_PUMP_INTERVAL_MS,
  PLAYBACK_EQUAL_POWER_CURVE_POINTS,
} from './playbackAudio/types'
export type {
  ResolvedPlaybackAsset,
  PlaybackAssetResolver,
  PlaybackAudioBuffer,
  PlaybackAudioCursor,
  PlaybackAudioClipRequest,
  PlaybackAudioMediaSource,
  ScheduledPlaybackAudio,
  PlaybackAudioEnvelope,
  PlaybackAudioTrackMeter,
  PlaybackAudioOutputDiagnostics,
  PlaybackAudioMixerGraph,
  PlaybackAudioOutput,
  TimelineAudioPlaybackDiagnostics,
  TimelineAudioPlaybackSession,
  PlaybackAudioDeps,
  TimelineAudioPlaybackWarning,
  StartTimelineAudioOptions,
} from './playbackAudio/types'
export { projectRatePlaybackCursor } from './playbackAudio/resampling'
export {
  audioPlaybackPlanKey,
  audioPlaybackAssetIds,
  hasAudioPlaybackContent,
} from './playbackAudio/clipPlans'
export { createMediabunnyPlaybackAudioSource } from './playbackAudio/mediaSource'
export { createEqualPowerPlaybackCurve } from './playbackAudio/dspAndEnvelopes'
export { createWebAudioPlaybackOutput } from './playbackAudio/webAudioOutput'
export { startTimelineAudioPlayback } from './playbackAudio/session'
