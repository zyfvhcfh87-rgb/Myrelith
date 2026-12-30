import type { TimelineDoc } from '../../domain/schema'
import { timelineAudioMixerGraph } from '../../domain/audioMixer'
import { docDurationFrames } from '../../domain/selectors'
import { framesToSeconds } from '../../domain/time'
import { throwIfAborted } from '../../domain/errors'
import {
  PLAYBACK_AUDIO_LOOKAHEAD_SECONDS,
  PLAYBACK_AUDIO_START_LEAD_SECONDS,
  PLAYBACK_AUDIO_PUMP_INTERVAL_MS,
  TIME_EPSILON,
  EMPTY_SOURCE_BOUNDS,
  type PlaybackAssetResolver,
  type TimelineAudioPlaybackSession,
  type PlaybackAudioDeps,
  type TimelineAudioPlaybackWarning,
  type StartTimelineAudioOptions,
  type PreparedAudioEvent,
} from './types'
import { buildAudioClipPlans } from './clipPlans'
import { createMediabunnyPlaybackAudioSource } from './mediaSource'
import { createWebAudioPlaybackOutput } from './webAudioOutput'
import { createClipReader } from './clipReader'

const realDeps: PlaybackAudioDeps = {
  createMediaSource: createMediabunnyPlaybackAudioSource,
  createOutput: createWebAudioPlaybackOutput,
  schedulePump: (callback, delayMs) => window.setTimeout(callback, delayMs),
  cancelPump: (id) => window.clearTimeout(id),
  lookaheadSeconds: PLAYBACK_AUDIO_LOOKAHEAD_SECONDS,
  startLeadSeconds: PLAYBACK_AUDIO_START_LEAD_SECONDS,
  pumpIntervalMs: PLAYBACK_AUDIO_PUMP_INTERVAL_MS,
}

function validateDeps(deps: PlaybackAudioDeps): void {
  if (!Number.isFinite(deps.lookaheadSeconds) || deps.lookaheadSeconds <= 0) {
    throw new RangeError('Audio lookahead must be positive')
  }
  if (!Number.isFinite(deps.startLeadSeconds) || deps.startLeadSeconds < 0) {
    throw new RangeError('Audio start lead must be non-negative')
  }
  if (!Number.isFinite(deps.pumpIntervalMs) || deps.pumpIntervalMs <= 0) {
    throw new RangeError('Audio pump interval must be positive')
  }
}

/**
 * Prime and start one immutable timeline-audio session. The returned anchor
 * is the exact AudioContext time the video engine must share.
 */
export async function startTimelineAudioPlayback(
  context: AudioContext,
  doc: TimelineDoc,
  fromFrame: number,
  resolveAsset: PlaybackAssetResolver,
  options: StartTimelineAudioOptions = {},
  deps: PlaybackAudioDeps = realDeps,
): Promise<TimelineAudioPlaybackSession> {
  validateDeps(deps)
  const durationFrames = Math.min(options.endFrameExclusive ?? Infinity, docDurationFrames(doc))
  if (
    !Number.isSafeInteger(durationFrames)
    || (options.loopStartFrame !== undefined && (!Number.isSafeInteger(options.loopStartFrame)
      || options.loopStartFrame < 0 || options.loopStartFrame > fromFrame))
    || !Number.isSafeInteger(fromFrame)
    || fromFrame < 0
    || fromFrame >= durationFrames
  ) {
    throw new RangeError('Audio playback start frame is outside the timeline')
  }

  const plans = buildAudioClipPlans(
    doc,
    options.sourceBoundsCatalog ?? EMPTY_SOURCE_BOUNDS,
    options.mixPlan,
  ).filter(
    (plan) => plan.timelineEndFrame > (options.loopStartFrame ?? fromFrame),
  )
  const fromTime = framesToSeconds(fromFrame, doc.frameRate)
  const durationTime = framesToSeconds(durationFrames, doc.frameRate)
  const loopStart = options.loopStartFrame === undefined
    ? null : framesToSeconds(options.loopStartFrame, doc.frameRate)
  const loopDuration = loopStart === null ? 0
    : framesToSeconds(durationFrames - options.loopStartFrame!, doc.frameRate)
  const output = deps.createOutput(
    context,
    options.mixPlan ?? timelineAudioMixerGraph(doc),
  )
  const media = deps.createMediaSource(resolveAsset)

  let anchorTime = output.currentTime()
  let scheduledThroughTime = fromTime
  let pumpTimer: number | null = null
  let stopped = false
  let closePromise: Promise<void> | null = null
  let abortHandler: (() => void) | null = null

  const warnGlobal = (
    stage: Extract<TimelineAudioPlaybackWarning, { scope: 'global' }>['stage'],
    cause: unknown,
  ): void => {
    options.onWarning?.({ scope: 'global', stage, cause })
  }

  const reader = createClipReader(context, doc, media, options, () => stopped, warnGlobal)

  const prepareInterval = async (
    intervalStart: number,
    intervalEnd: number,
  ): Promise<PreparedAudioEvent[]> => {
    const relevant = plans.filter(
      (plan) =>
        plan.timelineStartTime < intervalEnd - TIME_EPSILON
        && plan.timelineEndTime > intervalStart + TIME_EPSILON,
    )
    const batches = await Promise.all(
      relevant.map((plan) => reader.readPlanInterval(plan, intervalStart, intervalEnd)),
    )
    return batches.flat().sort((left, right) =>
      left.timelineStartTime - right.timelineStartTime
      || left.clipId.localeCompare(right.clipId),
    )
  }

  // Keep the scheduling horizon monotonic in context time. Each batch
  // retains its authored timeline coordinates for fades, DSP and automation.
  // Never wait for a video tick at Out to prime the next audible cycle.
  let cycle = 0
  let shortLoop: PreparedAudioEvent[] | undefined
  const prepareWindow = async (start: number, end: number) => {
    if (loopStart === null) return [{ events: await prepareInterval(start, end), shift: 0 }]
    const batches: { events: PreparedAudioEvent[]; shift: number }[] = []
    let position = start
    while (!stopped && position < end - TIME_EPSILON) {
      const index = Math.floor((position - loopStart + TIME_EPSILON) / loopDuration)
      const shift = index * loopDuration
      const localStart = Math.max(loopStart, position - shift)
      const localEnd = Math.min(durationTime, end - shift)
      if (index !== cycle) {
        cycle = index
        await Promise.all(reader.closeCursors())
        reader.resetExhausted()
      }
      if (stopped) break
      if (loopDuration <= deps.lookaheadSeconds) {
        // A tiny loop may repeat many times within one lookahead. Decode
        // once, then borrow only the intersecting part of each buffer.
        shortLoop ??= await prepareInterval(loopStart, durationTime)
        const events: PreparedAudioEvent[] = []
        for (const event of shortLoop) {
          const begin = Math.max(localStart, event.timelineStartTime)
          const finish = Math.min(localEnd, event.timelineStartTime + event.duration)
          if (begin < finish - TIME_EPSILON) events.push({
            ...event, timelineStartTime: begin, duration: finish - begin,
            offset: event.offset + (begin - event.timelineStartTime),
          })
        }
        batches.push({ events, shift })
      } else {
        batches.push({ events: await prepareInterval(localStart, localEnd), shift })
      }
      const next = loopStart + (index + 1) * loopDuration
      if (next <= position) throw new RangeError('Invalid playback loop duration')
      position = next
    }
    return batches
  }

  const scheduleEvents = (events: readonly PreparedAudioEvent[], shift: number): void => {
    for (const event of events) {
      if (stopped) return
      let when = anchorTime + shift + (event.timelineStartTime - fromTime)
      let timelineStartTime = event.timelineStartTime
      let offset = event.offset
      let duration = event.duration
      const now = output.currentTime()
      if (when < now) {
        const lateness = now - when
        when = now
        timelineStartTime += lateness
        offset += lateness
        duration -= lateness
      }
      duration = Math.min(duration, event.buffer.duration - offset)
      if (duration <= TIME_EPSILON) continue

      try {
        output.schedule({
          ...event,
          timelineStartTime,
          when,
          offset,
          duration,
        })
      } catch (cause) {
        warnGlobal('output-schedule', cause)
      }
    }
  }

  const stop = (): Promise<void> => {
    if (closePromise) return closePromise
    stopped = true
    shortLoop = undefined
    if (abortHandler) {
      options.signal?.removeEventListener('abort', abortHandler)
      abortHandler = null
    }
    if (pumpTimer !== null) {
      deps.cancelPump(pumpTimer)
      pumpTimer = null
    }
    let failure: unknown
    try {
      output.stop()
    } catch (cause) {
      failure = cause
    }

    // Start all cancellation immediately. In particular, do not wait behind
    // a pending decoder read: media.close() disposes the Input that unblocks it.
    const cursorClosures = reader.closeCursors()
    let mediaClosure: Promise<void>
    try {
      mediaClosure = media.close()
    } catch (cause) {
      mediaClosure = Promise.reject(cause)
    }
    closePromise = (async () => {
      const settled = await Promise.allSettled([
        ...cursorClosures,
        mediaClosure,
      ])
      for (const entry of settled) {
        if (entry.status === 'rejected') failure ??= entry.reason
      }
      if (failure !== undefined) throw failure
    })()
    return closePromise
  }

  const runPump = async (): Promise<void> => {
    if (stopped) return
    const elapsed = Math.max(0, output.currentTime() - anchorTime)
    const now = fromTime + elapsed
    const target = Math.min(loopStart === null ? durationTime : Infinity, now + deps.lookaheadSeconds)
    if (target <= scheduledThroughTime + TIME_EPSILON) return
    // A throttled/background tab must not decode every missed loop.
    const start = loopStart === null ? scheduledThroughTime : Math.max(now, scheduledThroughTime)
    const batches = await prepareWindow(start, target)
    if (stopped) return
    for (const { events, shift } of batches) scheduleEvents(events, shift)
    scheduledThroughTime = target
  }

  const queuePump = (): void => {
    if (stopped || (loopStart === null && scheduledThroughTime >= durationTime - TIME_EPSILON)) return
    pumpTimer = deps.schedulePump(() => {
      pumpTimer = null
      void (async () => {
        let failure: unknown
        try {
          await runPump()
        } catch (cause) {
          failure = cause
        }
        if (failure !== undefined) {
          warnGlobal('pump', failure)
          void stop().catch((cause) => warnGlobal('cleanup', cause))
        } else {
          queuePump()
        }
      })()
    }, deps.pumpIntervalMs)
  }

  abortHandler = () => {
    void stop().catch((cause) => warnGlobal('cleanup', cause))
  }
  options.signal?.addEventListener('abort', abortHandler, { once: true })

  try {
    throwIfAborted(options.signal, 'Playback audio startup was cancelled')
    const initialEnd = Math.min(
      loopStart === null ? durationTime : Infinity,
      fromTime + deps.lookaheadSeconds,
    )
    const initialBatches = await prepareWindow(fromTime, initialEnd)
    throwIfAborted(options.signal, 'Playback audio startup was cancelled')

    const minimumLead = options.minimumStartLeadSeconds ?? 0
    if (!Number.isFinite(minimumLead) || minimumLead < 0) {
      throw new RangeError('Requested playback start lead must be non-negative')
    }
    const scheduled = output.currentTime() + Math.max(deps.startLeadSeconds, minimumLead)
    anchorTime = options.minimumStartLeadSeconds === undefined
      ? scheduled
      : Math.ceil(scheduled * context.sampleRate) / context.sampleRate
    for (const { events, shift } of initialBatches) scheduleEvents(events, shift)
    scheduledThroughTime = initialEnd
    queuePump()
  } catch (cause) {
    try {
      await stop()
    } catch {
      // Preserve startup/abort as the primary failure.
    }
    throw cause
  }

  return {
    anchorTime,
    stop,
    diagnostics: () => ({
      ...output.diagnostics(),
      ...reader.diagnostics(),
      anchorTime,
      fromFrame,
      scheduledThroughTimelineTime: scheduledThroughTime,
      scheduledThroughContextTime:
        anchorTime + (scheduledThroughTime - fromTime),
    }),
  }
}
