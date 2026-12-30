/** Contextual Inspector. Only the current panel owns live controls and previews. */
import { lazy, useId, useState, type KeyboardEvent, type ReactNode } from 'react'
import { FileAudio, FileVideo } from '@phosphor-icons/react'
import '../app/styles/toolbar-inspector-menus.css'
import { findAdjustment, findClip, linkedPartners, trackOfClip } from '../state/editorUi'
import type { Clip, TimelineDoc } from '../domain/schema'
import { isProceduralTitleClip } from '../domain/textOverlay'
import { useDocumentStore } from '../state/documentStore'
import { useTransportStore } from '../state/transportStore'
import LazySurfaceBoundary from './LazySurfaceBoundary'
import AudioInspectorSection from './inspector/AudioInspectorSection'
import AudioEffectStackInspector from './AudioEffectStackInspector'
import LoudnessInspectorSection from './inspector/LoudnessInspectorSection'
import LinkSelectionControls from './inspector/LinkSelectionControls'
import TextOverlayFields from './inspector/TextOverlayFields'
import TimingInspectorSection from './inspector/TimingInspectorSection'
import VideoInspectorSections, { ClipEffects } from './inspector/VideoInspectorSections'
import AdjustmentInspector from './AdjustmentInspector'
import ClipAttributeControls from './ClipAttributeControls'
import AnimationEntry from './animation/AnimationEntry'
import VideoBusInspector from './VideoBusInspector'
import TitleInspector from './TitleInspector'

const DynamicZoomEditor = lazy(() => import('./DynamicZoomEditor'))
const StabilizationEditor = lazy(() => import('./StabilizationEditor'))
const MotionTrackingEditor = lazy(() => import('./MotionTrackingEditor'))

function MasterAudio({ doc }: { doc: TimelineDoc }) {
  return (
    <>
      <AudioEffectStackInspector
        doc={doc}
        target={{ kind: 'master' }}
        locked={false}
        heading="Master audio effects"
      />
      <LoudnessInspectorSection />
    </>
  )
}

function InspectorGroup({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="inspector-group">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> {label}
      </button>
      {open && children}
    </div>
  )
}

function TimingAndAttributes({ clip, doc }: { clip: Clip; doc: TimelineDoc }) {
  return (
    <InspectorGroup label="Timing & Attributes">
      <ClipAttributeControls clipId={clip.id} />
      <TimingInspectorSection clip={clip} doc={doc} />
    </InspectorGroup>
  )
}

function AnimationPanel({ clip, locked }: { clip: Clip; locked: boolean }) {
  return (
    <>
      <AnimationEntry lane={{ kind: 'scalar', owner: { kind: 'clip', id: clip.id }, property: 'opacity', propertyVersion: 1 }} />
      {clip.title && <span className="inspector-note">Use Title elements to edit base values or generate roll / crawl motion.</span>}
      {!isProceduralTitleClip(clip) && (
        <LazySurfaceBoundary loadingLabel="Loading animation controls…" failureTitle="Animation controls could not load">
          <DynamicZoomEditor clip={clip} locked={locked} />
          <StabilizationEditor clip={clip} locked={locked} />
          <MotionTrackingEditor clip={clip} locked={locked} />
        </LazySurfaceBoundary>
      )}
    </>
  )
}

type Tab = 'Video' | 'Audio' | 'Effects' | 'Animation' | 'Bus'

function ClipTabs({ doc, clip, video, audio }: {
  doc: TimelineDoc
  clip: Clip
  video: Clip | null
  audio: Clip | null
}) {
  const id = useId()
  const tabs: Tab[] = []
  if (video) tabs.push('Video')
  if (audio) tabs.push('Audio')
  if (video) tabs.push('Effects', 'Animation')
  tabs.push('Bus')
  const [selected, setSelected] = useState<Tab>(tabs[0])
  const active = tabs.includes(selected) ? selected : tabs[0]
  const videoLocked = video ? trackOfClip(doc, video.id)?.locked ?? true : true
  const audioTrack = audio && trackOfClip(doc, audio.id)

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % tabs.length; break
      case 'ArrowLeft': next = (index - 1 + tabs.length) % tabs.length; break
      case 'Home': next = 0; break
      case 'End': next = tabs.length - 1; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    setSelected(tabs[next])
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }

  return (
    <>
      <div className="inspector-tabs" role="tablist" aria-label="Inspector sections">
        {tabs.map((tab, index) => (
          <button
            key={tab}
            id={`${id}-${tab}`}
            type="button"
            role="tab"
            aria-selected={active === tab}
            aria-controls={`${id}-panel`}
            tabIndex={active === tab ? 0 : -1}
            className={active === tab ? 'active' : ''}
            onClick={() => setSelected(tab)}
            onKeyDown={(event) => navigate(event, index)}
          >
            {tab}
          </button>
        ))}
      </div>
      <div className="inspector-tab-panel" id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${active}`}>
        {active === 'Video' && video && (
          <>
            {(video.text || video.title) && (
              <details key={video.id} className="inspector-group" open>
                <summary>Titles &amp; Text</summary>
                {video.text && <TextOverlayFields clip={video} locked={videoLocked} />}
                <TitleInspector clip={video} locked={videoLocked} />
              </details>
            )}
            <VideoInspectorSections clip={video} locked={videoLocked} />
            <TimingAndAttributes clip={clip} doc={doc} />
          </>
        )}
        {active === 'Effects' && video && <ClipEffects key={video.id} doc={doc} clip={video} locked={videoLocked} />}
        {active === 'Animation' && video && <AnimationPanel key={video.id} clip={video} locked={videoLocked} />}
        {active === 'Audio' && audio && audioTrack && (
          <>
            <AudioInspectorSection clip={audio} locked={audioTrack.locked} />
            <AnimationEntry label="Open audio animation" lane={{ kind: 'scalar', owner: { kind: 'clip', id: audio.id }, property: 'volume', propertyVersion: 1 }} />
            {!video && <TimingAndAttributes clip={clip} doc={doc} />}
            <AudioEffectStackInspector doc={doc} target={{ kind: 'clip', clipId: audio.id }} locked={audioTrack.locked} heading="Clip audio effects" />
            <AudioEffectStackInspector doc={doc} target={{ kind: 'track', trackId: audioTrack.id }} locked={audioTrack.locked} heading={`${audioTrack.name} audio effects`} />
            <MasterAudio doc={doc} />
          </>
        )}
        {active === 'Bus' && (
          <>
            <VideoBusInspector />
            {!audio && <MasterAudio doc={doc} />}
          </>
        )}
      </div>
    </>
  )
}

export default function Inspector() {
  const selectedClipId = useTransportStore((s) => s.selectedClipId)
  const selectedAdjustmentId = useTransportStore((s) => s.selectedAdjustmentId)
  const doc = useDocumentStore((s) => s.doc)
  const adjustment = selectedAdjustmentId ? findAdjustment(doc, selectedAdjustmentId) : null
  if (adjustment) return <AdjustmentInspector adjustment={adjustment} doc={doc} />

  const clip = selectedClipId ? findClip(doc, selectedClipId) : null
  let video: Clip | null = null
  let audio: Clip | null = null
  if (clip) {
    for (const member of [clip, ...linkedPartners(doc, clip.id)]) {
      const kind = trackOfClip(doc, member.id)?.kind
      if (kind === 'video') video ??= member
      if (kind === 'audio') audio ??= member
    }
  }

  return (
    <div className="inspector-panel contextual-inspector" data-testid="inspector-panel">
      {clip ? (
        <div className="inspector-clip-summary">
          <span className="inspector-clip-icon" aria-hidden="true">
            {video ? <FileVideo size={20} /> : <FileAudio size={20} />}
          </span>
          <span>
            <strong title={clip.name}>{clip.name}</strong>
            <small>{video && audio ? 'Linked video and audio' : video ? 'Video clip' : 'Audio clip'}</small>
          </span>
        </div>
      ) : (
        <div className="inspector-empty-state">
          <div className="inspector-empty-title">Inspector</div>
          <span>Select a clip to edit it</span> or choose an adjustment layer.
        </div>
      )}
      <LinkSelectionControls />
      {clip ? <ClipTabs doc={doc} clip={clip} video={video} audio={audio} /> : (
        <InspectorGroup label="Buses & Loudness">
          <VideoBusInspector />
          <MasterAudio doc={doc} />
        </InspectorGroup>
      )}
    </div>
  )
}
