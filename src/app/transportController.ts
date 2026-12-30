import { beginSpeechRetirement } from './speechRetirement'
/**
 * app/transportController.ts — Composition root for playback transport.
 * Phase 4.0.5 (transport bar).
 *
 * Same pattern as previewController: NOT a component, NOT engine/ — the
 * one sanctioned place where the playback engine meets the stores.
 * ui/TransportBar.tsx calls play/pause/toggle/stepFrame as its facade and
 * never touches engine/ itself.
 *
 * Wiring: live audio is primed through pipeline/playback-audio, which returns
 * the exact AudioContext anchor used by its scheduled buffers. PlaybackEngine
 * receives that SAME anchor, so video always derives its frame from the audio
 * clock (ARCHITECTURE rule 3). Scrubbing pauses playback: both would write the
 * playhead and the last writer would flicker-fight the other.
 *
 * Mid-play safety: every emitted frame is clamped against the CURRENT doc
 * duration (edits can shorten the doc while playing); hitting the end
 * pauses with the playhead on the last frame.
 */

import type { AssetId, MediaAsset, TimelineDoc, TrackId } from '../domain/schema'
import {
  createSourceBoundsCatalog,
  type SourceBoundsCatalog,
} from '../domain/crossfadePlan'
import { nextShuttleStep } from '../domain/sourceMonitor'
import { docDurationFrames } from '../domain/selectors'
import { voiceoverCountInCues, voiceoverCountInWindow } from '../domain/voiceoverClock'
import { audioSampleBoundary } from '../domain/time'
import { VOICEOVER_WAV_LIMITS } from '../pipeline/voiceoverWavDraft'
import { createProjectTimelineAudioMixPlan } from '../domain/projectAudioMixPlan'
import type { TimelineAudioMixPlan } from '../domain/audioMixPlan'
import {
  AUDIO_METER_FFT_SIZE,
  AUDIO_METER_UPDATE_INTERVAL_MS,
  advanceAudioMeterBallistics,
  audioMeterReadout,
  clearAudioMeterOverload,
  createAudioMeterBallistics,
  silenceAudioMeterBallistics,
  type AudioMeterBallisticsState,
} from '../domain/audioMeter'
import { PlaybackEngine } from '../engine/playback-engine'
import { mediaResourceAdmission, type MediaResourceLease } from './mediaResourceAdmission'
import type { PlaybackClock } from '../engine/playback-engine'
import {
  audioPlaybackAssetIds,
  audioPlaybackPlanKey,
  hasAudioPlaybackContent,
} from '../pipeline/playback-audio'
import type {
  PlaybackAssetResolver,
  StartTimelineAudioOptions,
  TimelineAudioPlaybackDiagnostics,
  TimelineAudioPlaybackSession,
} from '../pipeline/playback-audio'
import { useDocumentStore } from '../state/documentStore'
import { useMediaStore } from '../state/mediaStore'
import { useSourceMonitorStore } from '../state/sourceMonitorStore'
import { useTransportStore } from '../state/transportStore'
import {
  useAudioMeterStore,
  type AudioMeterStatus,
} from '../state/audioMeterStore'
import {
  captureMediaRuntimeGuard,
  mediaRuntimeFailure,
  reportMediaRuntimeFailure,
  type MediaRuntimeGuard,
} from './mediaCompatibilityController'
import { createMediaBlobFetcher } from './objectUrlBlob'
import { drainSourcePreviewPlayback } from './sourceMonitorPreviewController'
import {
  PlaybackTasks,
  createPlaybackAssetResolver,
  descriptorSourceBoundsCatalog,
  playbackAudioWarningMessage,
  startPlaybackAudio,
  stopPlaybackAudioSession,
} from './playbackAudioShared'
import { registerLoadedEditorRuntime } from './editorRuntimeLifecycle'

/** The slice of AudioContext we use (fake-able in tests). */
export interface ClockContext extends PlaybackClock {
  resume(): Promise<unknown>
  close?(): Promise<unknown>
}

/** Injection points so tests run without AudioContext/rAF. */
export interface TransportDeps {
  createContext(sampleRate: number): ClockContext
  scheduleTick(cb: () => void): number
  cancelTick(id: number): void
  scheduleMeterPoll(cb: () => void, delayMs: number): number
  cancelMeterPoll(id: number): void
  now(): number
  subscribeDeviceChange(cb: () => void): () => void
  fetchBlob(url: string): Promise<Blob>
  startAudio(
    context: ClockContext,
    doc: TimelineDoc,
    fromFrame: number,
    resolveAsset: PlaybackAssetResolver,
    options: StartTimelineAudioOptions,
  ): Promise<TimelineAudioPlaybackSession>
}

const realDeps: TransportDeps = {
  createContext: (sampleRate) => new AudioContext({ sampleRate }),
  scheduleTick: (cb) => requestAnimationFrame(cb),
  cancelTick: (id) => cancelAnimationFrame(id),
  scheduleMeterPoll: (cb, delayMs) => window.setTimeout(cb, delayMs),
  cancelMeterPoll: (id) => window.clearTimeout(id),
  now: () => performance.now(),
  subscribeDeviceChange: (cb) => {
    const mediaDevices = navigator.mediaDevices
    if (!mediaDevices?.addEventListener) return () => undefined
    mediaDevices.addEventListener('devicechange', cb)
    return () => mediaDevices.removeEventListener('devicechange', cb)
  },
  fetchBlob: createMediaBlobFetcher('playback media'),
  startAudio: startPlaybackAudio,
}

interface ControllerState {
  deps: TransportDeps
  engine: PlaybackEngine | null
  clockCtx: ClockContext | null
  audioSession: TimelineAudioPlaybackSession | null
  audioLease: MediaResourceLease | null
  startupAbort: AbortController | null
  internalPlayheadWrite: boolean
  playbackRate: number
  playGeneration: number
  audioPlanKey: string
  audioAssetsKey: string
  meterTimer: number | null
  meterBallistics: AudioMeterBallisticsState
  trackMeterBallistics: Map<TrackId, AudioMeterBallisticsState>
  meterSequence: number
  meterSampleWindowSize: number
  unsubscribes: Array<() => void>
  /** Async playback startups and stop work that project switching must drain. */
  tasks: PlaybackTasks
  voiceover: VoiceoverPlayback | null
}

interface VoiceoverPlayback {
  /** The play/pause toggle ends the take normally instead of interrupting it. */
  requestStop(): void
  release(): void
  interrupt(reason: 'transport-changed' | 'destination-changed'): void
}

export interface VoiceoverTransportLease {
  readonly context: AudioContext
  readonly anchorSample: number
  readonly countInStartSample: number
  readonly startFrame: number
  release(): void
}

const state: ControllerState = {
  deps: realDeps,
  engine: null,
  clockCtx: null,
  audioSession: null,
  audioLease: null,
  startupAbort: null,
  internalPlayheadWrite: false,
  playbackRate: 1,
  playGeneration: 0,
  audioPlanKey: '',
  audioAssetsKey: '',
  meterTimer: null,
  meterBallistics: createAudioMeterBallistics(),
  trackMeterBallistics: new Map(),
  meterSequence: 0,
  meterSampleWindowSize: AUDIO_METER_FFT_SIZE,
  unsubscribes: [],
  tasks: new PlaybackTasks(),
  voiceover: null,
}

// Monitor ownership changes immediately, but the retired decoders can outlive it.
let sourceDrain: Promise<void> | null = null
let stopSourcePlaybackClock = (): void => {}
let drainSourcePlaybackClock = async (): Promise<void> => {}
let hasSourcePlaybackWork = (): boolean => false

/**
 * Source Monitor registers its clock halt and decoder drain here so Program
 * play/drain/dispose can stop Source first without importing the source
 * controller (cycle).
 */
export function registerSourcePlaybackStop(
  stop: () => void,
  drain: () => Promise<void> = async () => undefined,
  hasWork: () => boolean = () => false,
): void {
  stopSourcePlaybackClock = stop
  drainSourcePlaybackClock = drain
  hasSourcePlaybackWork = hasWork
}

function haltSourcePlaybackClock(): void {
  stopSourcePlaybackClock()
}

function ensureClock(): ClockContext {
  if (!state.clockCtx) {
    state.clockCtx = state.deps.createContext(
      useDocumentStore.getState().doc.audioSampleRate,
    )
  }
  return state.clockCtx
}

/** Shared audio-master clock. Source playback reuses this; never a second context. */
export function getPlaybackClockContext(): ClockContext {
  return ensureClock()
}

/** Last frame the playhead may rest on; 0 for an empty doc. */
function lastFrame(): number {
  return Math.max(0, docDurationFrames(useDocumentStore.getState().doc) - 1)
}

/** Missing marks extend to the sequence boundaries. Ignore stale/inverted ranges. */
function playbackRange(duration: number) {
  const { loopPlayback, timelineInFrame, timelineOutExclusive } = useTransportStore.getState()
  const loop = loopPlayback && state.playbackRate === 1 && duration > 0
  const start = timelineInFrame ?? 0
  const end = Math.min(timelineOutExclusive ?? duration, duration)
  if (loop && Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && start < end) return { loop, start, end }
  return { loop, start: 0, end: duration }
}

function warnAudio(message: string, cause: unknown): void {
  console.warn(
    `[transportController] ${message}:`,
    cause instanceof Error ? cause.message : cause,
  )
}

function trackMeterReadouts(nowMs: number): Readonly<Record<TrackId, ReturnType<typeof audioMeterReadout>>> {
  const readouts: Record<TrackId, ReturnType<typeof audioMeterReadout>> = {}
  for (const [trackId, ballistics] of state.trackMeterBallistics) {
    readouts[trackId] = audioMeterReadout(ballistics, nowMs)
  }
  return readouts
}

function publishAudioMeter(status: AudioMeterStatus, reason: string): void {
  const nowMs = state.deps.now()
  state.meterSequence += 1
  useAudioMeterStore.getState().publishAudioMeter({
    status,
    reason,
    readout: audioMeterReadout(state.meterBallistics, nowMs),
    trackReadouts: trackMeterReadouts(nowMs),
    sequence: state.meterSequence,
    updatedAtMs: nowMs,
    sampleWindowSize: state.meterSampleWindowSize,
  })
}

function stopAudioMeter(status: AudioMeterStatus, reason: string): void {
  if (state.meterTimer !== null) {
    state.deps.cancelMeterPoll(state.meterTimer)
    state.meterTimer = null
  }
  state.meterBallistics = silenceAudioMeterBallistics(state.meterBallistics)
  for (const [trackId, ballistics] of state.trackMeterBallistics) {
    state.trackMeterBallistics.set(
      trackId,
      silenceAudioMeterBallistics(ballistics),
    )
  }
  publishAudioMeter(status, reason)
}

function pollAudioMeter(
  generation: number,
  session: TimelineAudioPlaybackSession,
): void {
  if (
    generation !== state.playGeneration
    || session !== state.audioSession
    || !useTransportStore.getState().isPlaying
  ) return

  const nowMs = state.deps.now()
  try {
    const diagnostics = session.diagnostics()
    state.meterSampleWindowSize = diagnostics.meterSampleSize
    state.meterBallistics = advanceAudioMeterBallistics(
      state.meterBallistics,
      {
        left: diagnostics.peakLeft,
        right: diagnostics.peakRight,
        master: diagnostics.peakMaster,
      },
      nowMs,
    )
    const seen = new Set<TrackId>()
    for (const strip of diagnostics.trackMeters ?? []) {
      seen.add(strip.trackId)
      const previous = state.trackMeterBallistics.get(strip.trackId)
        ?? createAudioMeterBallistics()
      state.trackMeterBallistics.set(
        strip.trackId,
        advanceAudioMeterBallistics(
          previous,
          {
            left: strip.peakLeft,
            right: strip.peakRight,
            master: strip.peakMaster,
          },
          nowMs,
        ),
      )
    }
    for (const trackId of [...state.trackMeterBallistics.keys()]) {
      if (seen.has(trackId)) continue
      const previous = state.trackMeterBallistics.get(trackId)
      if (!previous) continue
      state.trackMeterBallistics.set(
        trackId,
        silenceAudioMeterBallistics(previous),
      )
    }
    publishAudioMeter('active', 'Live playback levels')
  } catch (cause) {
    warnAudio('audio meter telemetry failed', cause)
    stopAudioMeter('unavailable', 'Playback levels unavailable')
    return
  }

  state.meterTimer = state.deps.scheduleMeterPoll(
    () => pollAudioMeter(generation, session),
    AUDIO_METER_UPDATE_INTERVAL_MS,
  )
}

function startAudioMeter(
  generation: number,
  session: TimelineAudioPlaybackSession,
): void {
  if (state.meterTimer !== null) {
    state.deps.cancelMeterPoll(state.meterTimer)
    state.meterTimer = null
  }
  pollAudioMeter(generation, session)
}

function captureAudioRuntimeGuards(
  doc: TimelineDoc,
  fromFrame: number,
  assets: ReadonlyMap<AssetId, MediaAsset>,
  catalog: SourceBoundsCatalog,
  mixPlan?: TimelineAudioMixPlan,
): Map<AssetId, MediaRuntimeGuard> {
  const guards = new Map<AssetId, MediaRuntimeGuard>()
  for (const assetId of audioPlaybackAssetIds(doc, fromFrame, catalog, mixPlan)) {
    const asset = assets.get(assetId)
    const guard = captureMediaRuntimeGuard(assetId)
    if (asset && guard?.objectUrl === asset.objectUrl) {
      guards.set(assetId, guard)
    }
  }
  return guards
}

function audioAssetsKey(
  doc: TimelineDoc,
  fromFrame: number,
  assets: ReadonlyMap<AssetId, MediaAsset>,
  catalog: SourceBoundsCatalog,
  mixPlan?: TimelineAudioMixPlan,
): string {
  return audioPlaybackAssetIds(doc, fromFrame, catalog, mixPlan)
    .map((id) => `${id}:${assets.get(id)?.objectUrl ?? '<missing>'}`)
    .join('|')
}

function currentProjectAudioMixPlan(
  catalog: SourceBoundsCatalog,
): TimelineAudioMixPlan {
  const documentState = useDocumentStore.getState()
  return createProjectTimelineAudioMixPlan(
    documentState.project,
    documentState.activeSequenceId,
    catalog,
  )
}

function stopAudioSession(): void {
  state.startupAbort?.abort()
  state.startupAbort = null
  const session = state.audioSession
  const lease = state.audioLease
  state.audioLease = null
  state.audioSession = null
  if (!session) return
  void state.tasks.trackCleanup(
    stopPlaybackAudioSession(session, lease),
    (cause) => warnAudio('audio cleanup failed', cause),
  )
}

function cancelPlaybackWork(): void {
  state.playGeneration++
  state.engine?.stop()
  stopAudioMeter('idle', 'Playback is paused')
  stopAudioSession()
}

function publishPlaybackFrame(frame: number): void {
  state.internalPlayheadWrite = true
  try { useTransportStore.getState().setPlayheadFrame(frame) }
  finally { state.internalPlayheadWrite = false }
}

function ensureEngine(): PlaybackEngine {
  if (state.engine) return state.engine

  const clock = ensureClock()
  state.engine = new PlaybackEngine({
    clock,
    scheduleTick: state.deps.scheduleTick,
    cancelTick: state.deps.cancelTick,
    onFrame: (frame) => {
      // Clamp against the CURRENT duration — edits may have shortened the
      // doc since start(). Reaching the end (either way) parks and pauses.
      const last = state.voiceover ? frame : lastFrame()
      publishPlaybackFrame(Math.min(frame, last))
      if (frame > last) pause()
    },
    onEnded: () => {
      if (state.voiceover) { state.voiceover.interrupt('transport-changed'); return }
      pause()
    },
  })
  state.unsubscribes.push(
    // Scrubs and direct UI seeks (e.g. clicking a ruler marker) take precedence
    // over a running clock or an audio session already primed for another frame.
    useTransportStore.subscribe((s, prev) => {
      const externalSeek = !state.voiceover && !state.internalPlayheadWrite
        && s.playheadFrame !== prev.playheadFrame && (state.engine?.isRunning || state.startupAbort !== null)
      if (externalSeek || (s.isScrubbing && !prev.isScrubbing)) pause()
      else if (!state.voiceover && s.isPlaying && state.playbackRate === 1 && (
        s.loopPlayback !== prev.loopPlayback || (s.loopPlayback && (
          s.timelineInFrame !== prev.timelineInFrame || s.timelineOutExclusive !== prev.timelineOutExclusive
        ))
      )) restartPlayback()
    }),
    useDocumentStore.subscribe((s, prev) => {
      if (state.voiceover && (s.project !== prev.project || s.activeSequenceId !== prev.activeSequenceId)) {
        state.voiceover.interrupt('destination-changed')
        return
      }
      if (s.activeSequenceId !== prev.activeSequenceId) {
        cancelPlaybackWork()
        useTransportStore.getState().setIsPlaying(false)
        return
      }
      if (
        s.project !== prev.project
        && useTransportStore.getState().isPlaying
      ) {
        const catalog = descriptorSourceBoundsCatalog()
        const mixPlan = createProjectTimelineAudioMixPlan(
          s.project,
          s.activeSequenceId,
          catalog,
        )
        if (audioPlaybackPlanKey(s.doc, catalog, mixPlan) !== state.audioPlanKey) {
          restartPlayback()
        }
      }
    }),
    useMediaStore.subscribe((s, prev) => {
      if (state.voiceover && (s.assets !== prev.assets || s.descriptors !== prev.descriptors)) {
        state.voiceover.interrupt('transport-changed')
        return
      }
      if (
        (s.assets !== prev.assets || s.descriptors !== prev.descriptors)
        && useTransportStore.getState().isPlaying
      ) {
        const doc = useDocumentStore.getState().doc
        const catalog = createSourceBoundsCatalog(s.descriptors.values())
        const mixPlan = currentProjectAudioMixPlan(catalog)
        if (
          audioPlaybackPlanKey(doc, catalog, mixPlan) !== state.audioPlanKey
          || audioAssetsKey(doc, 0, s.assets, catalog, mixPlan)
          !== state.audioAssetsKey
        ) {
          restartPlayback()
        }
      }
    }),
    state.deps.subscribeDeviceChange(() => {
      if (state.voiceover) { state.voiceover.interrupt('transport-changed'); return }
      if (useTransportStore.getState().isPlaying) restartPlayback()
    }),
  )
  return state.engine
}

/**
 * Swap the injected deps (tests). Must run before the first play() of a
 * controller lifetime; disposeTransport() restores the real ones.
 */
export function configureTransport(deps: Partial<TransportDeps>): void {
  state.deps = { ...realDeps, ...deps }
}

function startAdmittedPlayback(
  engine: PlaybackEngine,
  unlockedContext?: Promise<unknown>,
): void {
  const transport = useTransportStore.getState()
  const fromFrame = transport.playheadFrame
  const documentState = useDocumentStore.getState()
  const doc = documentState.doc
  const durationFrames = docDurationFrames(doc)
  if (durationFrames <= 0) {
    transport.setIsPlaying(false)
    stopAudioMeter('idle', 'Playback is paused')
    return
  }

  const { start, end, loop } = playbackRange(durationFrames)
  const loopStartFrame = loop ? start : undefined
  const from = loop && (fromFrame < start || fromFrame >= end)
    ? start : Math.min(end - 1, Math.max(0, fromFrame))
  if (from !== transport.playheadFrame) transport.setPlayheadFrame(from)
  const context = state.clockCtx
  if (!context) {
    transport.setIsPlaying(false)
    stopAudioMeter('unavailable', 'Playback levels unavailable')
    return
  }

  const generation = ++state.playGeneration
  const abort = new AbortController()
  state.startupAbort = abort
  const media = useMediaStore.getState()
  const assets = new Map(media.assets)
  const catalog = createSourceBoundsCatalog(media.descriptors.values())
  const mixPlan = createProjectTimelineAudioMixPlan(
    documentState.project,
    documentState.activeSequenceId,
    catalog,
  )
  const runtimeGuards = captureAudioRuntimeGuards(
    doc,
    loopStartFrame ?? from,
    assets,
    catalog,
    mixPlan,
  )
  state.audioPlanKey = audioPlaybackPlanKey(doc, catalog, mixPlan)
  // Keep the media fingerprint stable as the playhead advances; otherwise an
  // unrelated media-pool edit after an early clip ends would look like a
  // playback-asset removal and cause an unnecessary restart.
  state.audioAssetsKey = audioAssetsKey(doc, 0, assets, catalog, mixPlan)
  publishAudioMeter('priming', 'Preparing playback levels')

  let resumePromise: Promise<unknown>
  try {
    // Called synchronously inside the Play click so browser autoplay policy
    // can unlock the context before any asynchronous decode work.
    resumePromise = unlockedContext ?? Promise.resolve(context.resume())
  } catch (cause) {
    resumePromise = Promise.reject(cause)
  }
  void resumePromise.catch((cause) => {
    if (
      generation !== state.playGeneration
      || !useTransportStore.getState().isPlaying
    ) return
    warnAudio('AudioContext resume failed', cause)
    cancelPlaybackWork()
    publishAudioMeter('unavailable', 'Playback levels unavailable')
    useTransportStore.getState().setIsPlaying(false)
  })

  // Signed shuttle uses the same AudioContext clock but never schedules
  // decoded audio at a mismatched speed.
  if (state.playbackRate !== 1 || !hasAudioPlaybackContent(doc, loopStartFrame ?? from, catalog, mixPlan)) {
    state.startupAbort = null
    stopAudioMeter('unavailable', 'No audible audio at the playhead')
    engine.start(from, end, doc.frameRate, context.currentTime, state.playbackRate, loopStartFrame)
    return
  }

  const resolveAsset = createPlaybackAssetResolver(assets, state.deps.fetchBlob, 'Playback')
  const lease = mediaResourceAdmission.reserve({ kind: 'audio', decoderSlots: mixPlan.clips.length, surfaceBytes: 0, monitorCompatible: true })
  let adoptedLease = false
  const playbackTask = (async () => {
    const session = await state.deps.startAudio(
      context,
      doc,
      from,
      resolveAsset,
      {
        signal: abort.signal,
        endFrameExclusive: end,
        loopStartFrame,
        sourceBoundsCatalog: catalog,
        mixPlan,
        onWarning: (warning) => {
          warnAudio(playbackAudioWarningMessage(warning), warning.cause)
          if (warning.scope !== 'media') return
          const guard = runtimeGuards.get(warning.assetId)
          if (!guard) return
          reportMediaRuntimeFailure(
            guard,
            mediaRuntimeFailure(
              'audio-playback',
              warning.trackKind,
              warning.cause,
              warning.reason,
            ),
          )
        },
      },
    )
    if (
      abort.signal.aborted
      || generation !== state.playGeneration
      || !useTransportStore.getState().isPlaying
    ) {
      try {
        await session.stop()
      } catch (cause) {
        warnAudio('stale audio cleanup failed', cause)
      }
      return
    }

    state.startupAbort = null
    state.audioSession = session
    state.audioLease = lease
    adoptedLease = true
    startAudioMeter(generation, session)
    engine.start(from, end, doc.frameRate, session.anchorTime, 1, loopStartFrame)
  })().catch((cause) => {
    if (
      abort.signal.aborted
      || generation !== state.playGeneration
      || !useTransportStore.getState().isPlaying
    ) return
    state.startupAbort = null
    warnAudio('audio playback disabled; continuing with video', cause)
    stopAudioMeter('unavailable', 'Playback levels unavailable')
    engine.start(from, end, doc.frameRate, context.currentTime, state.playbackRate, loopStartFrame)
  }).finally(() => { if (!adoptedLease) lease.release() })
  state.tasks.track(playbackTask)
}

/** Keep both sides of a handoff pending even if one of them fails first. */
async function drainPlaybackOwners(owners: Array<Promise<void> | null>): Promise<void> {
  const results = await Promise.allSettled(owners)
  for (const result of results) if (result.status === 'rejected') throw result.reason
}

/** Every start and restart passes this barrier, including a second shuttle key. */
function startPlayback(sourceWasPlaying = false): void {
  const transport = useTransportStore.getState()
  if (transport.isScrubbing) { pause(); return }
  // Install scrub and sequence cancellation before the first asynchronous handoff.
  let engine: PlaybackEngine
  try {
    engine = ensureEngine()
  } catch (cause) {
    warnAudio('playback clock initialization failed', cause)
    transport.setIsPlaying(false)
    stopAudioMeter('unavailable', 'Playback levels unavailable')
    return
  }
  const generation = ++state.playGeneration
  const { activeSequenceId } = useDocumentStore.getState()
  if (sourceWasPlaying || hasSourcePlaybackWork()) {
    const drain = drainPlaybackOwners([sourceDrain, drainSourcePreviewPlayback(), drainSourcePlaybackClock()])
    sourceDrain = drain
    const release = () => { if (sourceDrain === drain) sourceDrain = null }
    void drain.then(release, release)
  }
  const speechDrain = beginSpeechRetirement('Program playback')
  if (!sourceDrain && !speechDrain) { startAdmittedPlayback(engine); return }

  // Unlock from the original user gesture, even when decoder admission must wait.
  let resumed: Promise<unknown>
  try { resumed = Promise.resolve(ensureClock().resume()) }
  catch (cause) { resumed = Promise.reject(cause) }
  void resumed.catch(() => undefined)
  const admissionTask = drainPlaybackOwners([sourceDrain, speechDrain]).then(() => {
    const live = useTransportStore.getState()
    if (generation !== state.playGeneration || !live.isPlaying) return
    if (live.isScrubbing || useDocumentStore.getState().activeSequenceId !== activeSequenceId) {
      pause()
      return
    }
    // Read the live playhead and loop bounds after both drains have settled.
    startAdmittedPlayback(engine, resumed)
  }).catch(cause => {
    if (generation !== state.playGeneration || !useTransportStore.getState().isPlaying) return
    warnAudio('Playback resource handoff failed', cause)
    pause()
  })
  state.tasks.track(admissionTask)
}

function restartPlayback(): void {
  if (state.voiceover) { state.voiceover.interrupt('transport-changed'); return }
  const transport = useTransportStore.getState()
  if (!transport.isPlaying) return
  cancelPlaybackWork()
  startPlayback()
}

/**
 * Start playback from the current playhead; from the beginning when the
 * playhead already rests at/after the last frame. No-op on an empty doc.
 */
export function play(): void {
  if (state.playbackRate !== 1 && useTransportStore.getState().isPlaying) pause()
  playAtRate(1)
}

export function stepProgramShuttle(key: 'j' | 'k' | 'l'): void {
  if (key === 'k' || state.voiceover) { pause(); return }
  const current = useTransportStore.getState().isPlaying ? state.playbackRate : 0
  const next = nextShuttleStep(current, key === 'j' ? -1 : 1)
  if (current === next) return
  if (current !== 0) pause()
  playAtRate(next)
}

function playAtRate(rate: number): void {
  if (state.voiceover) { state.voiceover.interrupt('transport-changed'); return }
  if (useTransportStore.getState().isScrubbing) return
  const source = useSourceMonitorStore.getState()
  const sourceWasPlaying = source.playbackOwner === 'source'
    || (source.session?.shuttleStep ?? 0) !== 0
  haltSourcePlaybackClock()
  useSourceMonitorStore.getState().requestPlayback('program')
  const transport = useTransportStore.getState()
  if (transport.isPlaying) return

  const doc = useDocumentStore.getState().doc
  if (docDurationFrames(doc) <= 0) return
  state.playbackRate = rate
  const last = lastFrame()
  const range = playbackRange(last + 1)
  let from = transport.playheadFrame
  if (rate < 0) from = from === 0 ? last : Math.min(from, last)
  else if (from < range.start || from >= range.end || (!range.loop && from >= last)) from = range.start
  if (from !== transport.playheadFrame) transport.setPlayheadFrame(from)

  transport.setIsPlaying(true)
  startPlayback(sourceWasPlaying)
}

/** Stop advancing; the playhead stays exactly where it is. */
export function pause(): void {
  if (state.voiceover) { state.voiceover.interrupt('transport-changed'); return }
  cancelPlaybackWork()
  state.playbackRate = 1
  useTransportStore.getState().setIsPlaying(false)
}

/** Wait until Program's startup and audio-cleanup work has retired. */
export function drainProgramPlayback(): Promise<void> {
  return state.tasks.drain()
}

/** Avoid an async handoff when Program has no outstanding resource owner. */
export function beginProgramPlaybackDrain(): Promise<void> | null {
  return state.tasks.hasWork() ? drainProgramPlayback() : null
}

/** Pause immediately, then wait until every playback decoder owner is gone. */
export async function pauseAndDrainPlayback(): Promise<void> {
  haltSourcePlaybackClock()
  pause()
  const sourceDrain = drainSourcePlaybackClock()
  await Promise.all([sourceDrain, drainProgramPlayback()])
}

function scheduleVoiceoverCountIn(
  context: AudioContext,
  anchorSample: number,
  countInFrames: number,
  doc: TimelineDoc,
): () => void {
  if (countInFrames === 0) return () => {}
  const sources: AudioBufferSourceNode[] = []
  try {
    const length = Math.round(context.sampleRate * 0.012)
    const buffer = context.createBuffer(1, length, context.sampleRate)
    const channel = buffer.getChannelData(0)
    for (let index = 0; index < length; index++) {
      channel[index] = 0.16 * Math.sin(2 * Math.PI * 1_200 * index / context.sampleRate)
        * Math.exp(-index / (context.sampleRate * 0.0025))
    }
    for (const sample of voiceoverCountInCues(anchorSample, countInFrames, doc)) {
      if (sample / context.sampleRate <= context.currentTime) {
        throw new Error('Count-in cue missed its audio clock deadline')
      }
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(context.destination)
      source.onended = () => source.disconnect()
      sources.push(source)
      source.start(sample / context.sampleRate)
    }
  } catch (cause) {
    for (const source of sources) {
      try { source.stop() } catch { /* Already ended or not yet scheduled. */ }
      source.disconnect()
    }
    throw cause
  }
  return () => {
    for (const source of sources) {
      try { source.stop() } catch { /* Already ended. */ }
      source.disconnect()
    }
  }
}

/** Arm Program playback and count-in against one exact context sample anchor. */
export function armVoiceoverTransport(options: {
  context: AudioContext
  startFrame: number
  countInFrames: number
  /** Leave timeline audio silent; count-in cues and video still run. */
  mutePlayback?: boolean
  /** Extra lead before the anchor for capture that starts early (negative compensation). */
  preRollSamples?: number
  onInterrupted(reason: 'transport-changed' | 'destination-changed'): void
  onStopRequested?(): void
}): Promise<VoiceoverTransportLease> {
  const { context, startFrame, countInFrames, onInterrupted } = options
  const preRollSamples = options.preRollSamples ?? 0
  const documentState = useDocumentStore.getState()
  const doc = documentState.doc
  const transport = useTransportStore.getState()
  if (!Number.isSafeInteger(startFrame) || startFrame < 0 ||
    !Number.isSafeInteger(countInFrames) || countInFrames < 0 ||
    countInFrames > Math.ceil(doc.frameRate.num * 5 / doc.frameRate.den) ||
    !Number.isSafeInteger(preRollSamples) || preRollSamples < 0 ||
    preRollSamples > VOICEOVER_WAV_LIMITS.sampleRate) {
    return Promise.reject(new RangeError('Voiceover frame or count-in is outside its bound'))
  }
  if (doc.audioSampleRate !== VOICEOVER_WAV_LIMITS.sampleRate ||
    context !== ensureClock() || context.sampleRate !== doc.audioSampleRate) {
    return Promise.reject(new Error('Voiceover must use the active 48 kHz playback clock'))
  }
  if (state.voiceover || transport.isPlaying || transport.isScrubbing) {
    return Promise.reject(new Error('Pause playback and scrubbing before recording'))
  }

  const pendingPlayback = state.tasks.pending()
  const abort = new AbortController()
  let stopCues = () => {}
  let unsubscribe = () => {}
  let retired = false
  const mode: VoiceoverPlayback = {
    requestStop: () => {
      if (retired) return
      if (options.onStopRequested) options.onStopRequested()
      else mode.interrupt('transport-changed')
    },
    release: () => {
      if (retired) return
      retired = true
      abort.abort()
      stopCues()
      unsubscribe()
      if (state.voiceover === mode) {
        state.voiceover = null
        cancelPlaybackWork()
        useTransportStore.getState().setIsPlaying(false)
      }
    },
    interrupt: (reason) => {
      if (retired) return
      mode.release()
      onInterrupted(reason)
    },
  }
  state.voiceover = mode
  // Install project/media/device listeners before asynchronous audio priming.
  ensureEngine()
  unsubscribe = useTransportStore.subscribe((next, previous) => {
    if (state.voiceover !== mode || state.internalPlayheadWrite) return
    if (next.playheadFrame !== previous.playheadFrame ||
      (next.isScrubbing && !previous.isScrubbing) ||
      (!next.isPlaying && previous.isPlaying)) mode.interrupt('transport-changed')
  })
  publishPlaybackFrame(startFrame)
  transport.setIsPlaying(true)
  const generation = ++state.playGeneration
  state.startupAbort = abort

  const task = (async (): Promise<VoiceoverTransportLease> => {
    let localLease: MediaResourceLease | null = null
    let adopted = false
    try {
      haltSourcePlaybackClock()
      useSourceMonitorStore.getState().requestPlayback('program')
      const speechDrain = beginSpeechRetirement('Program playback')
      await Promise.all([
        ...pendingPlayback,
        drainSourcePlaybackClock(),
        drainSourcePreviewPlayback(),
        ...(speechDrain ? [speechDrain] : []),
      ])
      if (retired || generation !== state.playGeneration) throw new DOMException('Voiceover arm cancelled', 'AbortError')
      await context.resume()
      if (retired || generation !== state.playGeneration) throw new DOMException('Voiceover arm cancelled', 'AbortError')
      const countInSamples = audioSampleBoundary(countInFrames, doc)
      const leadSeconds = (Math.max(countInSamples, preRollSamples) + 12_000) / doc.audioSampleRate
      const assets = new Map(useMediaStore.getState().assets)
      const catalog = descriptorSourceBoundsCatalog()
      const mixPlan = createProjectTimelineAudioMixPlan(documentState.project,
        documentState.activeSequenceId, catalog)
      const duration = docDurationFrames(doc)
      let anchorTime: number
      if (!options.mutePlayback && startFrame < duration &&
        hasAudioPlaybackContent(doc, startFrame, catalog, mixPlan)) {
        localLease = mediaResourceAdmission.reserve({ kind: 'audio', decoderSlots: mixPlan.clips.length,
          surfaceBytes: 0, monitorCompatible: true })
        const session = await state.deps.startAudio(context, doc, startFrame,
          createPlaybackAssetResolver(assets, state.deps.fetchBlob, 'Playback'), {
            signal: abort.signal, sourceBoundsCatalog: catalog, mixPlan,
            minimumStartLeadSeconds: leadSeconds,
          })
        if (retired || generation !== state.playGeneration) {
          await session.stop()
          throw new DOMException('Voiceover arm cancelled', 'AbortError')
        }
        state.audioSession = session
        state.audioLease = localLease
        adopted = true
        state.audioPlanKey = audioPlaybackPlanKey(doc, catalog, mixPlan)
        state.audioAssetsKey = audioAssetsKey(doc, 0, assets, catalog, mixPlan)
        startAudioMeter(generation, session)
        anchorTime = session.anchorTime
      } else {
        anchorTime = Math.ceil((context.currentTime + leadSeconds) * context.sampleRate) / context.sampleRate
      }
      const anchorSample = Math.round(anchorTime * context.sampleRate)
      const countInStartSample = voiceoverCountInWindow(anchorSample, countInFrames, doc).startSample
      const nowSample = Math.ceil(context.currentTime * context.sampleRate)
      if (!Number.isSafeInteger(anchorSample) ||
        Math.min(countInStartSample, anchorSample - preRollSamples) - nowSample < 4_800) {
        throw new Error('Voiceover missed its count-in setup deadline')
      }
      stopCues = scheduleVoiceoverCountIn(context, anchorSample, countInFrames, doc)
      if (retired || generation !== state.playGeneration) throw new DOMException('Voiceover arm cancelled', 'AbortError')
      state.startupAbort = null
      const maximumFrames = Number((BigInt(VOICEOVER_WAV_LIMITS.maxDurationSamples) *
        BigInt(doc.frameRate.num) + BigInt(doc.audioSampleRate * doc.frameRate.den) - 1n) /
        BigInt(doc.audioSampleRate * doc.frameRate.den))
      const endFrame = Math.max(duration, startFrame + maximumFrames + 1)
      ensureEngine().start(startFrame, endFrame, doc.frameRate, anchorTime)
      return { context, anchorSample, countInStartSample, startFrame, release: mode.release }
    } catch (cause) {
      mode.release()
      throw cause
    } finally {
      if (!adopted) localLease?.release()
    }
  })()
  state.tasks.track(task.then(() => undefined, () => undefined))
  return task
}

/** The play/pause button behavior. */
export function togglePlayback(): void {
  if (state.voiceover) { state.voiceover.requestStop(); return }
  if (useTransportStore.getState().isPlaying) pause()
  else play()
}

/** Explicit jumps also cancel any pending startup. Markers may lie beyond content. */
export function seekToFrame(frame: number): void {
  pause()
  useTransportStore.getState().setPlayheadFrame(frame)
}

/**
 * Nudge the playhead by a signed number of frames (buttons use ±1),
 * clamped to [0, last content frame]. Stepping while playing pauses
 * first — the standard NLE gesture for "let me look at this frame".
 */
export function stepFrame(delta: number): void {
  const frame = useTransportStore.getState().playheadFrame
  seekToFrame(Math.min(lastFrame(), Math.max(0, frame + delta)))
}

/**
 * Tear down engine + subscriptions and wait for every old audio consumer.
 * Project activation awaits this before revoking the outgoing media URLs.
 */
export async function disposeTransport(): Promise<void> {
  state.voiceover?.release()
  haltSourcePlaybackClock()
  const sourceDrain = drainSourcePlaybackClock()
  cancelPlaybackWork()
  const context = state.clockCtx
  state.engine = null
  state.clockCtx = null
  for (const unsubscribe of state.unsubscribes) unsubscribe()
  state.unsubscribes = []
  state.audioPlanKey = ''
  state.audioAssetsKey = ''
  state.meterBallistics = createAudioMeterBallistics()
  state.trackMeterBallistics = new Map()
  state.meterSequence = 0
  state.meterSampleWindowSize = AUDIO_METER_FFT_SIZE
  useAudioMeterStore.getState().resetAudioMeter()
  state.playbackRate = 1
  state.deps = realDeps

  await Promise.all([
    sourceDrain,
    ...state.tasks.pending(),
  ])
  if (context?.close) {
    try {
      await context.close()
    } catch (cause) {
      warnAudio('AudioContext close failed', cause)
    }
  }
}
registerLoadedEditorRuntime('transport', disposeTransport)

/** Dev/browser verification hook; null while silent or still priming. */
export function getAudioPlaybackDiagnostics():
  | TimelineAudioPlaybackDiagnostics
  | null {
  return state.audioSession?.diagnostics() ?? null
}

/** Clear held/latched overload feedback without changing playback gain. */
export function resetAudioMeterOverload(): void {
  state.meterBallistics = clearAudioMeterOverload(state.meterBallistics)
  for (const [trackId, ballistics] of state.trackMeterBallistics) {
    state.trackMeterBallistics.set(
      trackId,
      clearAudioMeterOverload(ballistics),
    )
  }
  const meter = useAudioMeterStore.getState()
  publishAudioMeter(meter.status, meter.reason)
}
