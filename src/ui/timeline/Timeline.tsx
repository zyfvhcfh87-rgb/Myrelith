/**
 * ui/timeline/Timeline.tsx — Timeline container. Phase 3.2+3.3; header
 * gutter + track display order since the timeline tracks upgrade.
 *
 * Two sticky-aligned columns inside the horizontal scroll container:
 *   [ headers gutter | lanes ]
 * The GUTTER (position: sticky, left: 0) holds a TrackHeader per track and
 * the add-track buttons; the LANES column hosts Ruler, Track lanes and
 * Playhead as before — its left edge is the x-origin for frame 0, so all
 * px→frame math (ruler seeks, drops, clip drags) is untouched by the
 * gutter's existence.
 *
 * Tracks render in domain tracksInDisplayOrder: video tracks TOP-DOWN from
 * the topmost composite layer (V2 above V1 — doc order is compositing
 * order, tracks[0] = bottom), then audio tracks below. Both columns map
 * the same ordered array, so header row i always faces lane row i.
 *
 * Subscribes to the doc, active tool, authoritative zoom, the rare
 * bounded-surface origin, and session track targets. It never subscribes to
 * playhead movement (Phase 3 gate) or drag previews; those stay inside their
 * narrow consumers until commit. memo'd TrackHeader/Track rows plus
 * structural sharing mean an edit re-renders just the affected row pair.
 */

import { useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import './timeline.css'
import { useDocumentStore } from '../../state/documentStore'
import {
  getTransportResetRevision,
  useTransportStore,
} from '../../state/transportStore'
import { usePreferencesStore } from '../../state/preferencesStore'
import { timelineDisplayDurationFrames, tracksInDisplayOrder } from '../../domain/selectors'
import {
  defaultTrackTargets,
  reconcileTrackTargets,
} from '../../domain/threePointEdit'
import Ruler from './Ruler'
import Track from './Track'
import TrackHeader from './TrackHeader'
import Playhead from './Playhead'
import AlignmentGuide from './AlignmentGuide'
import { calculateTimelineZoomGeometry, clampTimelineZoom, timelineDocumentRunwayFrames } from './timelineZoom'
import {
  calculateTimelineViewport,
  measureTimelineLaneWidth,
  planTimelineEdgeRebase,
  planTimelineAnchor,
} from './timelineViewport'
import { setMediaVisualTimelineViewport } from '../../app/mediaVisualsController'
import SelectionMarquee from './SelectionMarquee'
import { useTimelineMarqueeSelection } from './useTimelineMarqueeSelection'
import { focusProgramMonitor } from '../../app/sequenceEditController'

export default function Timeline() {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const doc = useDocumentStore((s) => s.doc)
  // Tool-specific cursors via a root class; changes only on tool switch.
  const tool = useTransportStore((s) => s.tool)
  const zoom = useTransportStore((s) => s.zoom)
  const requestedOriginFrame = useTransportStore(
    (s) => s.timelineOriginFrame,
  )
  const setTimelineOriginFrame = useTransportStore(
    (s) => s.setTimelineOriginFrame,
  )
  const trackTargetsTouched = useTransportStore((s) => s.trackTargetsTouched)
  const videoTargetTrackId = useTransportStore((s) => s.videoTargetTrackId)
  const audioTargetTrackId = useTransportStore((s) => s.audioTargetTrackId)
  const { surfaceRef, marqueePointerHandlers } = useTimelineMarqueeSelection()

  const totalFrames = timelineDocumentRunwayFrames(doc)
  const viewport = calculateTimelineViewport(
    totalFrames,
    zoom,
    requestedOriginFrame,
  )

  // Duration/zoom changes can reduce the legal origin range. Publish the
  // clamped integer origin before paint; the physical surface stays bounded.
  useLayoutEffect(() => {
    if (requestedOriginFrame !== viewport.originFrame) {
      setTimelineOriginFrame(viewport.originFrame)
    }
  }, [requestedOriginFrame, setTimelineOriginFrame, viewport.originFrame])

  // Native scrolling remains 1:1. Only when an edge of the bounded surface
  // approaches do we move the global frame origin and apply the exact
  // opposite scroll delta in one pre-paint commit.
  useLayoutEffect(() => {
    const scroller = rootRef.current?.closest('[data-timeline-scroll]')
    if (!(scroller instanceof HTMLElement)) return

    let resetRevision = getTransportResetRevision()
    let laneWidth = measureTimelineLaneWidth(scroller)
    let pagingTo: number | null = null
    const finishPaging = () => { pagingTo = null }
    const publishVisibleRange = () => {
      const transport = useTransportStore.getState()
      laneWidth = measureTimelineLaneWidth(scroller)
      const startFrame = transport.timelineOriginFrame
        + scroller.scrollLeft / transport.zoom
      setMediaVisualTimelineViewport({
        startFrame,
        endFrame: startFrame + laneWidth / transport.zoom,
      })
    }
    const onScroll = () => {
      const transport = useTransportStore.getState()
      const liveViewport = calculateTimelineViewport(
        timelineDocumentRunwayFrames(useDocumentStore.getState().doc),
        transport.zoom,
        transport.timelineOriginFrame,
      )
      const plan = planTimelineEdgeRebase(
        liveViewport,
        transport.zoom,
        measureTimelineLaneWidth(scroller),
        scroller.scrollLeft,
      )
      if (plan) {
        scroller.scrollLeft = plan.scrollLeft
        flushSync(() => transport.setTimelineOriginFrame(plan.originFrame))
      }
      publishVisibleRange()
    }

    const onWheel = (event: WheelEvent) => {
      finishPaging()
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      if (!event.deltaY) return
      const transport = useTransportStore.getState()
      const doc = useDocumentStore.getState().doc
      laneWidth = measureTimelineLaneWidth(scroller)
      const { minZoom, maxZoom } = calculateTimelineZoomGeometry(
        laneWidth, timelineDisplayDurationFrames(doc), doc.frameRate,
      )
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? laneWidth : 1
      const zoom = clampTimelineZoom(transport.zoom * Math.exp(-event.deltaY * unit * 0.003), minZoom, maxZoom)
      if (zoom === transport.zoom) return
      const laneLeft = scroller.getBoundingClientRect().left + scroller.clientLeft + scroller.clientWidth - laneWidth
      const x = Math.min(laneWidth, Math.max(0, event.clientX - laneLeft))
      // Keep sub-frame pixel precision here. Only the integer surface origin
      // and the new zoom enter the store, never a fractional playhead.
      const anchor = transport.timelineOriginFrame + (scroller.scrollLeft + x) / transport.zoom
      const plan = planTimelineAnchor(timelineDocumentRunwayFrames(doc), zoom, laneWidth, anchor, x)
      flushSync(() => {
        transport.setZoom(zoom)
        transport.setTimelineOriginFrame(plan.originFrame)
      })
      scroller.scrollLeft = plan.scrollLeft
      publishVisibleRange()
    }

    const unsubscribe = useTransportStore.subscribe((current, previous) => {
      const nextRevision = getTransportResetRevision()
      const resetChanged = nextRevision !== resetRevision
      if (resetChanged) {
        resetRevision = nextRevision
        scroller.scrollLeft = 0
      }
      if (current.isPlaying && !current.isScrubbing && laneWidth > 1
        && (current.playheadFrame !== previous.playheadFrame || !previous.isPlaying)
        && usePreferencesStore.getState().followPlayhead) {
        const x = (current.playheadFrame - current.timelineOriginFrame) * current.zoom - scroller.scrollLeft
        if (x < 0 || x >= laneWidth) {
          const frameX = x + scroller.scrollLeft
          const nearby = x >= -laneWidth && x < 2 * laneWidth
          const anchor = laneWidth * (x < 0 && nearby ? 0.9 : 0.1)
          const target = frameX - anchor
          // Do not restart a native smooth scroll on every playback tick.
          // A distant seek or wrap instead jumps straight to a fresh window.
          if (pagingTo !== null && frameX >= pagingTo && frameX < pagingTo + laneWidth) return
          if (nearby && target >= 0 && target <= scroller.scrollWidth - scroller.clientWidth
            && typeof scroller.scrollTo === 'function' && 'onscrollend' in scroller
            && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            pagingTo = target
            scroller.scrollTo({ left: target, behavior: 'smooth' })
          } else {
            finishPaging()
            const plan = planTimelineAnchor(timelineDocumentRunwayFrames(useDocumentStore.getState().doc),
              current.zoom, laneWidth, current.playheadFrame, anchor)
            scroller.scrollLeft = plan.scrollLeft
            if (plan.originFrame !== current.timelineOriginFrame) current.setTimelineOriginFrame(plan.originFrame)
          }
        }
      }
      if (
        resetChanged
        || current.zoom !== previous.zoom
        || current.timelineOriginFrame !== previous.timelineOriginFrame
      ) publishVisibleRange()
    })
    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(publishVisibleRange)
      : null
    resizeObserver?.observe(scroller)
    scroller.addEventListener('scrollend', finishPaging)
    scroller.addEventListener('wheel', onWheel, { passive: false })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    publishVisibleRange()
    return () => {
      unsubscribe()
      resizeObserver?.disconnect()
      scroller.removeEventListener('scrollend', finishPaging)
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('scroll', onScroll)
      setMediaVisualTimelineViewport(null)
    }
  }, [])

  // Derived per render (cheap): stable Track references keep memo rows idle.
  const ordered = tracksInDisplayOrder(doc)
  // Solo is cross-track state (one solo dims every OTHER audio lane), so
  // the container derives it and hands each lane a boolean; the actual
  // mix rule lives in domain selectors.audibleTracks.
  const anyAudioSolo = doc.tracks.some((t) => t.kind === 'audio' && t.solo)
  // Same resolution as sequenceEditController.resolvedTrackTargets, from the
  // subscribed values: a lock/delete on one track can retarget another row.
  const targets = reconcileTrackTargets(
    doc,
    trackTargetsTouched
      ? { videoTrackId: videoTargetTrackId, audioTrackId: audioTargetTrackId }
      : defaultTrackTargets(doc),
  )
  const addTrack = (kind: 'video' | 'audio') =>
    useDocumentStore.getState().addTrack(kind)

  return (
    <div
      ref={rootRef}
      className={`timeline-root tool-${tool}`}
      data-testid="timeline-root"
      onPointerDownCapture={focusProgramMonitor}
      onFocus={focusProgramMonitor}
      data-timeline-origin-frame={viewport.originFrame}
      data-timeline-window-end-frame={viewport.endFrame}
      data-timeline-total-frames={viewport.totalFrames}
    >
      <div
        className="timeline-headers"
        data-timeline-headers
        data-testid="timeline-headers"
      >
        {/* Corner spacer: same height as the ruler so header/lane rows align. */}
        <div className="timeline-headers-corner" />
        {ordered.map((track) => (
          <TrackHeader
            key={track.id}
            track={track}
            targeted={
              track.id === (track.kind === 'video'
                ? targets.videoTrackId
                : targets.audioTrackId)
            }
          />
        ))}
        <div className="track-add-row">
          <button
            type="button"
            className="track-add-button"
            title="Add a video track — composites above the existing video tracks"
            aria-label="add video track"
            onClick={() => addTrack('video')}
          >
            + Video
          </button>
          <button
            type="button"
            className="track-add-button"
            title="Add an audio track"
            aria-label="add audio track"
            onClick={() => addTrack('audio')}
          >
            + Audio
          </button>
        </div>
      </div>
      <div className="timeline-lanes">
        <Ruler />
        <div
          ref={surfaceRef}
          className="timeline-tracks"
          data-testid="timeline-tracks"
          {...marqueePointerHandlers}
        >
          {ordered.map((track) => (
            <Track
              key={track.id}
              track={track}
              documentId={doc.id}
              soloDimmed={anyAudioSolo && track.kind === 'audio' && !track.solo}
              timelineOriginFrame={viewport.originFrame}
              timelineWindowEndFrame={viewport.endFrame}
            />
          ))}
          <SelectionMarquee />
        </div>
        <AlignmentGuide
          timelineOriginFrame={viewport.originFrame}
          timelineWindowEndFrame={viewport.endFrame}
        />
        <Playhead
          timelineOriginFrame={viewport.originFrame}
          timelineWindowEndFrame={viewport.endFrame}
        />
      </div>
    </div>
  )
}
