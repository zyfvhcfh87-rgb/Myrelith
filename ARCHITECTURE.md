# Architecture Rules (read before editing)

This file is the single source of truth for module boundaries and the
non-negotiable rules. Re-read it at the start of every coding session.

## Dependency direction (one-way only)

```
  ui/  →  state/  →  domain/
  engine/, pipeline/, workers/  →  codecs/  →  domain/
  engine/, pipeline/, workers/  →  domain/   (never import React)
  domain/  →  nothing (pure TS, no browser APIs)
```

- `domain/` is pure TypeScript: no React, no DOM, no WebCodecs, no browser
  globals. It must run unchanged in Node (Vitest) and in a worker.
- `state/` may import `domain/`. It must NOT import `ui/`, `engine/`,
  `pipeline/`, or `workers/`.
- `ui/` may import `state/` (and `domain/` types). It must NOT import
  `pipeline/`, `workers/`, or `engine/` directly from a `.tsx` file.
- `engine/`, `pipeline/`, `workers/` may import `domain/`. They must never
  import React or anything from `ui/` or `state/`.
- `codecs/` is a browser/worker-safe runtime leaf for reviewed local decoder
  registration and policy. It may import `domain/` types and external codec
  packages, but never `state/`, `ui/`, `app/`, `engine/`, `pipeline/`, or
  `workers/`.
- `app/` is the COMPOSITION ROOT: non-component `.ts` controllers there
  (e.g. `app/previewController.ts`) may import state/ AND engine/pipeline
  to wire them together. ui components may import those controllers as
  their facade — but still never engine/, pipeline/, or workers/ directly.
- The opt-in Issue #54 and Issue #70 evidence panels plus the checked-in Issue
  #77, Issue #108, Issue #109, Issue #110, Issue #111, and Issue #208 browser gates have narrow,
  architecture-guarded dev exceptions. `dev/performance/runtime.ts` may compose
  existing `app/` controllers with `state/` and its bounded Mediabunny fixture
  generator;
  `dev/performance/framePlanningBenchmark.ts` may import only browser-free
  `domain/` planners to produce the Issue #59 legacy/indexed parity and timing
  evidence;
  `PerformanceBenchmarkApp.tsx` may reuse existing `ui/` surfaces.
  `ProxyEditingBenchmarkPanel.tsx` may read the selected document/media state
  and call the app-owned preview/proxy/transport facades solely to measure the
  exact live source path. Issue #77's disposable acceptance gate has exactly
  two privileged dev modules. `dev/issue77/pluginAcceptanceGate.ts` may compose
  only the app-owned plugin facades needed to drive the audited local package
  through the real install, runtime, preview, export, and terminal-cleanup
  paths. `dev/issue77/pluginLifecycleEvidence.ts` may import only the app-owned
  lifecycle observer and its serializable snapshots; the acceptance gate may
  import that sibling recorder. Neither module may reconstruct package, trust,
  runtime, or export policy; import UI, state, engine, pipeline, or worker
  internals directly; expose controllers or owned resources globally; or enter
  the ordinary production graph. Only
  `scripts/issue77/plugin-acceptance-gate.html` may import the acceptance gate.
  The standalone `scripts/issue77/run-plugin-acceptance.mjs` runner may only
  serve, launch, and record bounded evidence; it must not import production
  source, reconstruct policy, or expose private state or owned resources.
  Production builds must exclude the gate and its complete closure.
  `dev/issue108/motionAnalysisFoundation.ts` may compose
  only the production `app/` motion-analysis facade, browser-free `domain/`
  cache constants, and the serializable `pipeline/` protocol to run the
  source-bound Issue #108 gate; only `scripts/issue108/foundation-gate.html`
  imports it. `dev/issue109/videoStabilizationGate.ts` may compose only the
  production stabilization `app/` facade, browser-free `domain/` facts, and
  document/media/provenance `state/` needed to install and verify its isolated
  encoded fixture; only `scripts/issue109/stabilization-gate.html` imports it.
  `dev/issue110/motionTrackingGate.ts` has the same narrow app/domain/state
  composition exception for its isolated encoded point/box fixture; only
  `scripts/issue110/motion-tracking-gate.html` imports it.
  Issue #111's disposable manual lens-remap gate remains contained under
  `dev/issue111/`: its CPU oracle, worker, and serializable contract may import
  browser-free `domain/` facts only, while the narrow WebGL test adapter may
  re-export the promoted production backend from `pipeline/lensRemapWebgl.ts`.
  Its gate may import only those sibling dev modules. Only
  `scripts/issue111/lens-remap-gate.html` imports the gate.
  Issue #208's disposable Firefox/Safari capability inventory lives under
  `dev/issue208/`. The serializable contract and pure decision import nothing
  from production layers. The browser gate may compose existing `app/`
  capability owners, browser-free `domain/` export presets, and the
  production Mediabunny export-capability probe to record facts; its worker
  may import only the sibling contract. Only
  `scripts/issue208/compatibility-inventory-gate.html` may import the gate.
  The standalone `scripts/issue208/run-inventory.mjs` runner may only serve,
  launch, and record bounded evidence; it must not import production source
  or treat Playwright Linux WebKit as Safari. The inventory never changes
  the public Chromium support claim, adds a WebCodecs polyfill, or
  introduces a server fallback.
  No ordinary application entry may import any gate, and no other `dev/`
  module may reach those layers. Only
  the build-gated exact route in `main.tsx` may import the Issue #54 UI, and
  only `EditorShell.tsx` may dynamically import the Issue #70 panel behind its
  development-only query guard. Ordinary production builds remove both
  dynamic imports and their complete closures.
- Sanctioned exceptions between those three (and nothing more):
  - `engine/render-bridge.ts` alone may runtime-import
    `workers/plugin-effect-bridge-protocol.ts`, the pure, versioned exact-key
    validator and ownership contract for its render-worker RPC; this allowance
    does not generalize to any other engine-to-worker runtime import,
  - anyone may import `workers/decode-types.ts` and
    `workers/render-protocol.ts` (types only, no runtime),
  - `workers/render.worker.ts` remains the sole browser wiring entry and may
    import only `pipeline/lensRemapWebgl.ts` and `pipeline/static-image.ts` to
    construct the injected production backends. Its owned
    `workers/renderWorker/core.ts` may import `pipeline/render.ts` (the pure
    compositing core: imports domain/ only, no browser I/O — the render worker
    is its runtime host, as `export.ts` is the finite export host),
    `pipeline/colorGradingRuntime.ts` (one bounded lookup cache and disposable
    task queue, shared with finite export; replacement waits for the serial
    composite chain), `pipeline/lensRemap.ts` and `pipeline/lensRemapWebgl.ts` (the bounded
    source-space WebGL2 contract/backend owned by that worker),
    `pipeline/pixelEffectsWebgl.ts` (the optional pixel accelerator owned by
    the worker and separately by each finite export sink),
    `pipeline/static-image.ts` (the bounded browser/worker-safe still-image
    inspection + decode boundary). The focused
    `workers/renderWorker/contracts.ts` and `workers/renderWorker/state.ts`
    collaborators may type-import only the corresponding render/lens/static
    contracts they describe; they add no runtime pipeline edge,
  - `workers/motion-analysis.worker.ts` may import only
    `pipeline/motionAnalysisDecode.ts` (the bounded sequential decode and
    grayscale core) and `pipeline/motionAnalysisProtocol.ts` (its serializable
    worker contract); the worker is their sole production runtime host,
  - `workers/caption-transcription.worker.ts` may import only
    `pipeline/speechAudioDecode.ts` and `pipeline/speechProtocol.ts`, browser-free
    speech domain contracts, and the pinned `codecs/speech/` runtime leaf.
    It owns one sequential source iterator and the exact reviewed whisper.cpp
    model/runtime. Every sample closes in finally. Cancellation rejects the
    request immediately, but analysis admission remains until cooperative native
    cleanup is acknowledged. Essential playback/source/export admission awaits
    that cleanup; a failed acknowledgement blocks further speech/admission until
    reload. Complete transcript review retains text only, never the native model.
    Production imports no issue laboratory or evidence module,
  - `workers/audio-alignment.worker.ts` may import only
    `pipeline/audioAlignmentDecode.ts` and `pipeline/audioAlignmentProtocol.ts`;
    it owns one sequential audio iterator, closes samples in finally, and is
    terminated by the app bridge before releasing decoder admission,
  - `workers/multicam-monitor.worker.ts` may import only
    `pipeline/multicamMonitorDecode.ts` and `pipeline/multicamMonitorProtocol.ts`;
    it owns bounded finite native decoders, demux inputs and one scratch surface.
    The app bridge drains or terminates it before releasing shared optional-media
    admission. Monitoring never supplies authored switch timing or export frames,
  - `workers/voiceover-wav.worker.ts` may import only
    `pipeline/voiceoverWavDraft.ts` (the bounded OPFS WAV draft writer: checked
    sync writes, two-slot checkpoint journal, tail-truncating recovery, and
    bounded header finalization) and `pipeline/voiceoverWavProtocol.ts` (its
    serializable worker contract); it owns the recordings directory, one
    serialized draft, and bounded writes, and is their sole production runtime
    host. It never assembles a whole take in memory,
  - `workers/av-capture.worker.ts` may import only
    `pipeline/avCaptureRecorder.ts` (the camera/screen recorder: capture-clock
    A/V timestamp rules from `domain/avCaptureClock`, Mediabunny encoding, and
    a fragmented MP4 written through one synchronous OPFS file with bounded
    writes and periodic flushes), `pipeline/avCaptureProtocol.ts` (its
    serializable contract), and `pipeline/fragmentedMp4Recovery.ts` (the
    browser-free last-complete-fragment scan). It owns the captures directory
    and the transferred MediaStreamTrackProcessor streams; the app owner keeps
    and stops the tracks (Chromium cannot transfer a track to a worker). Video
    stamps are moved onto page time with an offset the app measures from the
    browser's frame capture times before recording (`app/avClockCalibration`),
    never from main-thread arrival time,
  - `engine/render-bridge.ts` references the render worker FILE via
    `new Worker(new URL(...))` — a URL, not a module import.

## Non-negotiable rules

1. **Close every frame.** Every `VideoFrame` / `AudioData` / `ImageBitmap`
   MUST be `.close()`'d in a `finally` block or immediately after use. The
   only resource allowed to outlive one draw is a bounded source/cache entry
   with one explicit non-React owner and exact replacement/release/shutdown
   cleanup. Never store one in React state or an unowned closure.
2. **Integer frames, not floats.** All timeline math uses integer frame
   counts + `RationalTime`, never raw floating-point seconds. Convert to
   seconds only at the boundary (encoder/decoder/audio-clock).
3. **Audio is the master clock.** Playback is driven by the audio clock
   (`AudioContext.currentTime`). Video always re-derives "which frame to
   show" from that clock — it never free-runs on its own timer.
4. **UI reads state only.** UI components import from `state/` only. A `.tsx`
   file never imports `pipeline/`, `workers/`, or `engine/` directly.

Changes may span multiple modules or layers when that is the smallest complete
solution. The dependency direction above and all ownership/timing rules remain
binding across the whole change.

## Portable color grading

Project format 8 owns one immutable `SequenceProject.colorLuts` catalog; timeline
schema 21 keeps primitive versioned effect descriptors. Files and parser workers
belong to `app/colorLutController.ts`. Import validates before one table-plus-effect
commit, and full-file/history/clipboard bounds are checked before clearing redo.
Ordinary history and sequence edits share table records; missing or future intent
is preserved and visibly unavailable. Preset library version 2 copies exact
referenced tables into the receiving project, independently of library deletion.

`pipeline/colorGradingRuntime.ts` owns a serialized 2 MiB/256-entry derived cache
and disposable task queue for each render owner. Clip, adjustment, track/master,
expanded child composition and trusted-plugin stages use the same evaluator.
Replacement and disposal wait for borrowed work. CPU grading yields every 4,096
pixels and enters the aggregate frame/surface budget. Enabled unavailable grading
blocks export. Preview bypass reports its reason without rewriting descriptors.
App-owned gestures publish temporary data-only documents through transport state,
then commit one validated edit. See [the grading contract](docs/COLOR_GRADING.md)
for exact math, supported LUTs, limits and qualification evidence.

The compositor may borrow `pipeline/pixelEffectsWebgl.ts` through the scratch
surface provider. One synchronous upload and copy handles a complete eligible
stack of corrections, curves, wheels, 1D/3D LUTs, box blur, sharpen and vignette.
RGBA8 ping-pong passes preserve descriptor and blur-axis rounding. CPU lookup
tokens identify a separate 2 MiB/256-entry texture LRU including upload scratch.
Program reserves the larger of CPU and GPU work. GPU admission counts three
RGBA8 surfaces, both lookup caches, retained lens surfaces and export readback.
Before CPU work, lens reallocation or a resize, the owner releases optional
storage. Plugin and unsupported stacks stay on the CPU. GL errors or context
loss retire the backend and retry the untouched input on the CPU. Worker close
and sink release dispose all GL resources and the owned canvas.

## Optional multicam monitoring

`app/mediaResourceAdmission.ts` is the shared admission authority for the
optional angle wall. Program and audio reserve before opening resources and
retain their leases through disposal. Source Monitor, scheduler-owned media
jobs and export suspend the wall before their own allocations. Essential work
keeps its subsystem limits; it is never rejected to preserve a thumbnail wall.
Program reserves conservative high-water decoder and RGBA-equivalent surface
allowances for its current bridge lifetime. Audio reserves its complete planned
clip count because delayed lookahead work can overlap multiple clip cursors.
These conservative reservations can deny monitoring on complex compositions.
During an audio restart, the old and replacement reservations overlap until
old-session cleanup settles. If that temporary overlap exceeds the allowance,
the wall yields before replacement audio starts; it can be retried after
cleanup. Releasing the old lease early or delaying essential playback merely
to keep thumbnails active would violate this ownership/priority contract.

`app/multicamMonitorSession.ts` owns the optional lease, worker bridge and
registered canvases. Normal off keeps the lease until an observed zero ledger
or its 100 ms deadline. Priority work, stale sources, project teardown and
suspension synchronously terminate the old worker before releasing admission;
late transferred bitmaps are still closed. Termination is recorded separately
from cooperative native-zero acknowledgement. Never infer a zero native ledger
from an unacknowledged worker termination.

The wall admits one worker and at most seven inactive-angle lanes, with one
pending request per lane. The shared allowance is 12 declared decoder slots
and 256 MiB of known RGBA-equivalent surfaces; the wall itself is limited to
64 MiB. Encoded payload, bounded demux caches, source Blobs and opaque native/GPU
allocations are additional. These limits must never be described as total
browser memory. Five to eight angles require provenance-fresh 720p proxies;
bounded 8-bit AVC originals up to 1080p may serve smaller groups. Unsupported
media/configurations preserve existing manual and on-demand previews.

The selected instance, integer playhead and existing authored multicam planner
determine every requested source time. The monitor never advances transport,
writes a cut, supplies export media or stores resources in Zustand. A complete
healthy Program baseline is required before starting; subsequent Program/audio
budget failures pause the wall, while tile-only failure reduces cadence once.
Initial hidden state and freshness after asynchronous preparation are admission
conditions, not just event handlers. Browser pressure notifications are not a
reliable admission mechanism.

## Scrubbing-vs-committed pattern

Drag/scrub interactions update only `transportStore` preview state during the
gesture (coalesced to one update per animation frame). The `documentStore`
mutation — which creates an undo-history entry — happens once, on `pointerup`.
Never write to `documentStore` on every `pointermove`.

Timeline snapping follows the same boundary. `domain/timelineSnapping.ts`
collects eligible playhead, clip-edge, transition-edge, and marker candidates
from an immutable document snapshot, then resolves a bounded signed delta with
deterministic distance/kind/frame/track/id ordering. Locked and hidden tracks,
the moving linked group, and wrong-kind track candidates are excluded. The
8px interaction threshold is converted with authoritative pixels-per-frame
`zoom`, so it stays visually stable without introducing fractional authored
frames. Pointer and keyboard moves call this same resolver. Their alignment
guide lives only in `transportStore`; Alt bypasses snapping for the current
move, while the persistent preference remains unchanged.

## Browser-safe timeline geometry

- `zoom` is the one and only pixels-per-frame scale. The logical timeline
  runway is `max(docDurationFrames(doc), 12 hours at the document rate)` and
  keeps its exact logical endpoint at every zoom level; browser layout limits
  must never shorten it or impose a duration-dependent maximum zoom.
- The DOM exposes at most one 16,000,000px physical timeline surface at a
  time. `timelineOriginFrame` is an ephemeral non-negative integer translation:
  local x for a global frame is `(frame - timelineOriginFrame) * zoom`. It is
  NOT another scale, never changes `playheadFrame` or document geometry, and
  never enters persistence or undo/redo history.
- `ui/timeline/timelineViewport.ts` owns the pure bounded-window math. Its
  final legal origin is `totalFrames - surfaceFrames`, so the exact logical
  endpoint remains reachable. Near a native-scroll edge, `Timeline`
  rebases the origin and applies the opposite scroll displacement before
  paint; the logical viewport and every on-screen frame stay fixed while
  ordinary scrolling remains one logical pixel per CSS pixel.
- Ruler ticks, pointer-to-frame conversion, clips, transition seams, and the
  playhead all use the same `zoom` plus the shared origin translation. A clip
  is intersected with the current physical window before it emits DOM width.
  Timed filmstrip buckets retain their source-frame offset within that slice;
  still clips repeat their one generated tile across the visible timeline
  slice. Waveforms use a normalized source-time SVG viewBox rather than a
  gigantic duration-scaled background. Long clips therefore stay aligned
  without recreating the browser-width problem inside one visual element.

## Data model — `src/domain/schema.ts` (canonical, implemented)

`domain/schema.ts` defines the authoritative interfaces every phase
references: `FrameRate`, `RationalTime`, `TimeRange`, `MediaAsset`,
`TimelineDoc`, `Track`, `Clip`, `AdjustmentItem`, `Transform`, `Effect`,
`Transition`, `TextProps`. Read that file for field-level docs. Key invariants:

- `domain/projectSequences.ts` owns the portable `SequenceProject` collection
  introduced by project format 6: one stable project id/name, a deterministic
  ordered set of stable `TimelineDoc` sequence definitions, and one portable
  `rootSequenceId`. Every sequence has the same exact rational frame rate,
  dimensions, and audio sample rate. The root is the project's default
  render/delivery target; the active sequence is session-only navigation. A
  format-5 project migrates by wrapping its existing document unchanged as the
  sole root. Validation covers active and dormant sequences before stores or
  resources change, including the root, global ids, per-sequence invariants,
  and aggregate project budgets. Media descriptors, connected resources, and
  collections remain project-owned once, outside all sequences. Project format
  7 adds bounded, resource-free `MulticamDefinition` records alongside those
  sequences. Schema 19 adds live `Track.sequenceInstances` referencing central
  sequence definitions with
  exact same-settings, integer-frame source/parent ranges. Whole-project graph
  admission includes dormant definitions, rejects cycles and missing references,
  and bounds depth to eight and worst-case expansion to 4,096 leaves per media
  kind, including hidden/muted tracks. Shared project visual/audio planners
  flatten immutable leaves; uncovered ranges remain explicit black/silence.
  Preview effect status uses those same resolved child-frame visual leaves for
  active instances. Schema 20 adds `Track.multicamInstances`; linked video/audio
  instances reference one project-owned definition whose two-to-eight manually
  aligned angles, exact coverage, ordered switches, and fixed/follow-video audio
  policy are validated before admission. The same immutable project planners
  resolve multicam video and audio for preview, playback, nested sequences, and
  export. Mixed-settings nesting, automatic sync, unlimited angles, and a live
  simultaneous angle wall remain unsupported.
- Schema 21 adds static `Track.videoEffects` and `TimelineDoc.masterVideoEffects`
  using ordinary versioned descriptors; old documents migrate to empty arrays.
  All stacks count toward global effect ids and budgets, including dormant
  sequences. Track processing follows source effects, opacity and transition
  mixing, before the track's outer blend. Adjustment items keep their existing
  accumulated-picture stage. Captions precede each sequence master. Nested
  plans carry sequence id, local frame and instance path; child master precedes
  enclosing track processing. Current equal-size opaque sequence instances and
  explicit `preservesOpaqueInput` registration permit sequential destination/
  leg/group reuse. Future alpha-reducing stages cannot use this optimization.
  Bus pixels borrow existing scratch after source/plugin completion, with one
  readback plus bounded spatial scratch admitted in Program and exact lens
  source/output budgets before allocation. No browser resources enter stacks.
- `TimeRange` is **half-open** `[startFrame, startFrame + durationFrames)`;
  ranges that merely touch do not overlap. All ranges are integer frames at
  the document rate.
- `Clip.sourceMode` and `Clip.sourceTimeMap` make source mapping explicit.
  Timed clips retain an exact affine fallback: integer micro-frame source ticks
  plus a reduced rational rate in whole 25-percentage-point steps across the
  inclusive 1/4×–4× range. Schema 12 may add a bounded piecewise speed curve
  over that fallback. Its strictly ordered integer-frame points use the same
  rational steps plus explicit 0× freezes; each left point owns `hold`, `linear`,
  or fixed `smooth` easing. One integer-valued segment primitive makes direct,
  split, and trimmed evaluation telescope exactly without a float accumulator
  or hidden remainder state. The map retains its
  exact source span independently from the whole-frame timeline duration, so
  changing speed repeatedly cannot discard a fractional source tail. All
  preview, playback, export, transition, thumbnail, waveform, seeking, trim,
  split, slip, slide, move, and keyframe-remap paths delegate to
  `domain/sourceTimeMap.ts`; no consumer reconstructs `sourceStart + offset`.
  Timeline schema 11 adds the affine contract. Schema 9 first migrates effect
  descriptors through schema 10, then the 10→11 migration installs an exact 1×
  identity map and durable keyframe source-time intent. The 11→12 migration adds
  an empty curve, preserving every constant-speed document byte-behaviorally.
  Still and text clips retain their fixed source semantics and cannot be
  retimed.
- Text overlays are procedural timed video clips. They use a reserved
  `__myrelith_text__:` asset id, carry their full supported appearance in
  `Clip.text`, and require no `MediaAsset`, durable descriptor, Blob, file
  handle, decoder, or relink state. Their source range is always
  `[0, timeline duration)`; trim, ripple, split, move, slide, and linked edits
  preserve that identity, while Slip is an intentional no-op. Unsupported
  font/color/geometry values fail validation instead of being substituted.
  Project-file migration accepts the legacy `__webcut_text__:` prefix only to
  normalize it to the current prefix before validation and editing.
- Visual media clips may carry `Clip.animation`, a canonical list of scalar
  tracks for position X/Y, scale X/Y, rotation, and opacity. Keyframe times are
  exact clip-local integer frames, sorted strictly with no duplicates; an edit
  at an existing time replaces it. Boundaries hold the nearest value. Each
  left keyframe owns the outgoing `hold`, `linear`, or bounded CSS-style cubic
  Bézier easing into the next keyframe. `domain/clipAnimation.ts` is the one
  pure, bounded validator/evaluator/editor authority. Static clip fields remain
  the fallback and are unchanged when a property animation is reset. Schema 16
  extends that same canonical contract with clip volume and balance tracks;
  text styling, crop, flips, and effects remain outside it. Authored keys and
  all persisted timeline geometry stay integer-frame. Audio hosts may evaluate
  an ephemeral fractional position only at the decoder/audio-clock boundary;
  that coordinate is never persisted or reused as timeline geometry. Timeline
  schema 6 adds the original visual contract; schema-5 migration installs an
  empty animation without changing appearance.
- `TimelineDoc.markers` holds sequence-level annotations as stable ids, exact
  non-negative integer frames, bounded labels/optional notes, and one color
  from the portable marker palette. `domain/timelineMarkers.ts` is the pure
  add/edit/move/duplicate/delete/navigation authority and keeps the array
  strictly sorted by `(frame, id)`, making equal-frame behavior deterministic.
  Markers are independent of tracks and never extend preview/export duration;
  `timelineDisplayDurationFrames()` is the UI-only extent used to reveal far
  markers. Timeline schema 7 adds the explicit array, and schema-6 migration
  installs an empty default. Selection/editor state stays ephemeral in
  `transportStore`; the ruler clusters only its visible pixel window.
- `TimelineDoc.captionTracks` holds semantic captions separately from video
  clips. Tracks own stable ids, a bounded name, BCP-47-compatible language,
  subtitle/caption role, style preset, visibility, and sorted cue arrays. Cues
  own globally stable ids, non-empty plain text, and half-open integer-frame
  ranges; overlap is legal up to the document-wide visible-active bound.
  `domain/captions.ts` is the pure validation/edit authority and
  `domain/captionFiles.ts` is the pure SRT/WebVTT authority. The compositor
  may reuse the procedural-text layout and paint path, but caption identity,
  timing, metadata, import/export, and editing must never be converted into
  synthetic clips. Caption cues extend derived preview/export duration.
  Timeline schema 8 adds the explicit array, and schema-7 migration installs
  an empty default.
- `Clip.blendMode` is explicit in timeline schema 9. The current serialized
  allow-list is `normal`, `multiply`, `screen`, and `overlay`; schema-8
  migration installs `normal`, which maps to source-over. Unknown bounded
  strings remain durable author intent but resolve to the normal compatibility
  path. `domain/blendModes.ts` is the browser-free vocabulary, transition-group
  resolver, and sRGB premultiplied-alpha reference authority. The complete
  layer/transition contract is normative in `docs/BLEND_MODES.md`.
- `Clip.effects` is a durable ordered list of versioned `EffectDescriptor`
  records in timeline schema 10. `domain/effectStack.ts` is the browser-free
  registry, validation, migration, capability, and evaluation authority.
  `domain/effectBounds.ts` is the one browser-free descriptor and aggregate
  budget contract used by both live operations and portable validation: no
  successful edit may create a document that save/recovery must reject.
  Schema-9 migration assigns the reserved legacy version zero to unknown types
  without changing their payload; registry-owned legacy descriptors migrate to
  their current version. Unknown types, versions, and parameter keys must remain
  ordered and serializable, while evaluation reports and bypasses anything it
  cannot safely execute. The normative contract is in `docs/EFFECTS.md`.
- `Track.adjustments` is the resource-free full-frame video-only adjustment
  lane added by timeline schema 15. Each `AdjustmentItem` owns a stable id,
  bounded name and half-open timeline range, enabled flag, opacity, bounded
  adjustment-local opacity/effect animation, and an ordered portable effect
  stack. It owns no asset id, source-time map, audio intent, proxy/cache input,
  decoder, file handle, or relink state. `domain/adjustmentItems.ts` is the one
  browser-free validation/edit/evaluation authority; schema-14 migration adds
  empty arrays without changing existing output. Adjustment effects must be
  declared safe for the `post-composite` surface. Source geometry, masks,
  chroma keys, and current plugin contributions are source-layer-only and are
  rejected at authoring; bounded unknown/future descriptors remain ordered and
  serializable but are visibly bypassed.
- `Clip.lensCorrection` is the nullable versioned source-geometry intent in
  timeline schema 14. The current version-1 Brown-Conrady record stores
  normalized principal point/focal values, radial `k1`/`k2`/`k3`, tangential
  `p1`/`p2`, strength, and explicit output scale. Schema-13 migration installs
  `null`. Current-version records are bounded and foldover-validated; bounded
  future objects remain opaque durable intent and are never interpreted as
  version 1. Audio and procedural-text clips cannot carry this field.
- `domain/editorStructureResearch.ts` is the build-unreferenced, browser-free
  Issue #78 feasibility contract for adjustment ordering, project-level
  sequence graphs, exact same-rate nested frame mapping, multicam video/audio
  switching, and candidate surface accounting. It does NOT change
  `TimelineDoc`, project files, planners, stores, UI, preview, export, or audio.
  No production entry may import it. Follow-up issues must replace the relevant
  prototype with separately reviewed production contracts rather than shipping
  through the research module.
- Issue #194's approved `domain/multicamAlignment.ts`, `multicamTimecode.ts`
  and `multicamAlignmentProvenance.ts` own pure bounded correlation, exact
  normalized timecode arithmetic and separate audio cache identities. Synthetic
  fixtures remain outside product imports. The shared derived manifest migrates
  schema 1 motion entries to schema 2 with explicit motion/audio-feature kinds;
  audio never invents video or clip facts. `pipeline/multicamTimecodeMetadata.ts`
  admits only the documented bounded QuickTime profile, with explicit shared
  clock/day confirmation. Runtime buffers, cache keys and metadata evidence stay
  outside portable projects/recovery. See `docs/MULTICAM_ALIGNMENT.md`.
- Issue #195's unshipped laboratory lives only under `scripts/issue195/`.
  Its explicit browser runner may compose existing app/state facades and the
  production worker video-source adapter or an isolated finite WebCodecs owner
  to measure real Program playback,
  fresh proxies and disposable thumbnail owners. No production source may
  import this laboratory, including through dynamic imports or re-exports.
  It introduces no product decoder admission policy or angle-wall UI. Research
  decisions and limitations live in `docs/MULTICAM_MONITOR_RESEARCH.md`.
- Issue #207's codec/container evidence program lives only under
  `scripts/issue207/` and `docs/evidence/issue207/`. The runner may open
  Mediabunny `ALL_FORMATS` on local fixture bytes and, in Chromium, register
  the already-shipped ProRes/AC-3 decoder packages to measure the existing
  fallback path. It must not import production UI/state/pipeline, add a
  decoder path, encoder fallback, README format claim, or unrestricted
  FFmpeg surface. No production source may import this laboratory. Decisions
  live in `docs/ISSUE_207_PLAN.md`.
- `domain/pluginManifest.ts` is the pure, non-executing structural validator and
  compatibility negotiator for the proposed plugin manifest. It reuses the
  durable effect-number/key bounds, requires one package-unique render export per
  contribution as the WebAssembly-call discriminator, keeps those render names
  disjoint from differently typed migration exports, and declares bounded
  descriptor-migration ABI facts. It may define only serializable data and must
  never read packages, verify signatures, mutate trust/permission state, register
  runtime code, or instantiate WebAssembly. Descriptor migration ABI version 1
  is static-instance-only: before any migration export runs, the future host must
  reject an instance targeted by any owning `ClipAnimation.effectTracks` entry
  and preserve its original descriptor plus complete animation. Existing keys
  that happen to fit new ranges are not proof of schema or unit compatibility;
  animated migration requires a future, separately versioned contract.
  Frame capability version 1 has one input/output representation: four-byte
  straight RGBA with nonlinear IEC sRGB OETF code values, sRGB/Rec.709 primaries,
  D65 white, and independent 8-bit alpha; it is neither linear-light nor
  Display-P3. The future host owns conversion into and out of that encoding,
  preview/export share the boundary, and no ICC/profile metadata enters plugin
  memory.
  Each future render call also receives one immutable parameter record at the
  fixed ABI parameter page: exactly one property per selected contribution
  declaration and no other fields, serialized with RFC 8785 JCS and encoded as
  UTF-8 without a BOM, whitespace, terminator, or trailing bytes. A present
  authored value must match its declared number/boolean/enum kind and bounds;
  invalid values fail/bypass without calling plugin code. An absent declared
  value is completed ephemerally from the manifest default without mutating the
  document, while an undeclared durable key keeps the descriptor unsupported
  and never crosses the call boundary. Before serialization, the future Issue
  #77 host must expose plugin `animatable: true` number declarations to the same
  pure effect-track authority used by the composition plan, resolve them at the
  exact requested global integer timeline frame, and use the materialized base
  number (valid authored value, otherwise the manifest default) as the static
  fallback; control `step` never quantizes render evaluation.
  Preview/scrub/playback/export using the same immutable snapshot and frame must
  produce byte-identical records. Descriptor migration remains a separate,
  static-record ABI and never receives this frame-resolved render record.
  Package-signature version 1 is one closed RFC 8785 JCS envelope with exact
  `format: "myrelith-plugin-signature"`, `formatVersion: 1`, and
  `algorithm: "Ed25519"` literals; a canonical unpadded-base64url 32-byte public
  key and 64-byte signature; a `sha256:` plus lowercase-hex public-key
  fingerprint; and exactly two strictly ASCII-path-sorted expanded-entry
  records for `manifest.json` and the manifest's normalized Wasm entry. The
  Ed25519 message is the UTF-8 JCS encoding of that exact envelope without its
  `signature` member. The package digest is a separately domain-separated,
  `u32`-length-framed SHA-256 over those message bytes and the decoded signature
  bytes, represented as `sha256:` plus lowercase hex. Exact member sets, entry
  length bounds, digest encodings, framing bytes, and the self-verifying golden
  vector in `docs/PLUGINS.md` are the authoritative wire contract; duplicate
  keys, noncanonical bytes, extra entries/members, or alternate encodings fail.
  The future trusted parent owns bounded archive/manifest parsing, exact module-
  entry framing and the 32 MiB byte-length check, digest/signature/trust preflight,
  one non-resetting five-second activation deadline, and termination. It treats
  the framed WebAssembly bytes as opaque and never synchronously iterates
  attacker-driven sections, bodies, instructions, or initializer expressions.
  The parent starts that deadline before creating a fresh disposable activation-
  candidate worker. Entirely inside the candidate, the host-authored byte-policy
  parser rejects every start section and enforces the exact per-module
  declaration, segment, memory, and table ceilings in `docs/PLUGINS.md` before
  any engine API. Compressed function signatures and code-local groups are
  charged by expanded multiplicity, including each defined function's reused
  parameter vector; raw declarations, expanded signatures, expanded runtime
  slots, and their combined checked sum are all bounded before engine work.
  Unsupported value types/features fail at this candidate-worker parser boundary.
  The candidate selects one exact binary-policy profile from the already-
  validated signed manifest facts before it scans the module. A module whose
  every contribution has an empty `migrations` array uses
  `myrelith-wasm-render-general-v1`, the wider render-only profile described in
  `docs/PLUGINS.md`. That wider profile preserves common render toolchains and
  fixed-width-SIMD performance, but version 1 does not promise bit-identical
  third-party plugin pixels across different browser engines or hardware; the
  exact host input/parameter encoding, call ordering, and lifecycle boundaries
  remain shared. If any contribution declares one or more migration steps,
  the entire signed module instead uses
  `myrelith-wasm-migration-integer-v1`: `f32`, `f64`, and `v128` types are
  forbidden in every signature, block type, typed-`select` result, local, and
  global. Every float
  constant/load/store/arithmetic/comparison/conversion/reinterpretation form,
  every float-related prefixed conversion, and the complete fixed-width SIMD
  prefix/table are absent from its closed table. Only the existing deterministic
  `i32`/`i64`, control, variable, parametric, fixed-memory, bulk-memory, and
  bounded `funcref` table subset remains, except `table.grow` is forbidden so
  allocation-dependent success cannot affect migration output; no host clock,
  randomness, or callable import exists. This whole-module rule deliberately
  constrains render exports in migration-bearing packages too, so an unreachable
  helper, `call_indirect`, or table entry cannot evade deterministic migration policy.
  Each profile has its own exact id and normative opcode/immediate-table digest;
  both enter the raw-module cache identity, and a prior general-profile parse can
  never authorize a migration-bearing activation.
  Executable bytes are independently bounded too: a defined-function body is at
  most 256 KiB and all bodies total at most 16 MiB; canonical instruction
  decoding admits at most 65,536 opcodes per body and 1,048,576 per module,
  256 simultaneously open explicit control constructs, and `br_table` vectors
  of at most 1,024 labels/16,384 per body/65,536 per module. Constant and
  initializer expressions admit 64 opcodes each and 16,384 per module. The
  selected profile's binary-policy-versioned opcode/immediate table is closed;
  the parser bounds
  every immediate vector before allocation, validates branch/control structure,
  and requires the final `end` to consume the exact body/expression with no
  trailing bytes. These byte/opcode/depth gates and declaration charges all pass
  independently before validation, compilation, or instantiation.
  The imported memory is fixed-size from 258 through 1,025 pages. Its first
  8 MiB is reserved for passive-data materialization, the next 8 MiB for the
  module stack/heap, page 256 for host parameters or migration input, and pages
  257 onward for host pixels or migration output. Active data segments are
  forbidden before instantiation; the only accepted initialization is bounded
  lazy `memory.init`/`data.drop` from consistent passive data into the first
  region during a watchdog-protected call. Both imported limits and both host
  memory limits equal the manifest request, so growth is impossible. A request
  of `P` pages supports at most
  `(P - 257) * 16,384` RGBA pixels; the maximum is 48 MiB or
  12,582,912 pixels at 1,025 pages. A larger compositor surface remains valid
  project/render input but makes that plugin stage preview-unavailable and
  export-blocking under the existing explicit bypass policy. The host refreshes
  and validates its fixed I/O regions for every call; these regions constrain
  conforming module allocation but do not pretend to isolate an untrusted
  module from its own imported memory.
  Only after the complete byte-policy parse succeeds may that same candidate
  worker perform engine validation, compilation, and instantiation. The parent
  deadline was already running before worker creation, never resets between
  those phases, and expires after five seconds. Parse rejection invokes no
  engine API; every parse/engine failure or timeout destroys the candidate and
  sandbox. A ready candidate promotes in place to the lifecycle's dedicated
  runtime worker, so attacker-driven parsing cannot block the app/UI realm.
  Every explicit descriptor migration separately activates one fresh migration-
  owned worker, instance, imported memory, private port, queue, and generation
  for exactly one descriptor chain after current trust/revocation/static-target
  preflight. Steps in that chain may run serially in the same instance, but it
  receives no pixel/editor/export traffic and shares no mutable state with any
  other descriptor. A multi-descriptor action processes fresh owners serially in
  stable document order, stages validated candidates, and commits once only if
  all chains and final document budgets pass against the unchanged starting
  generation. Every success, failure, cancellation, watchdog, or stale-state
  path terminates the owner and preserves all originals unless that final atomic
  commit succeeds; retry is fresh. An activation may receive a fresh copy of
  exact-key verified raw module bytes, but it always repeats candidate parsing,
  engine validation, asynchronous compilation, and fresh instantiation.
  Editor preview/scrub may reuse only its editor-owned runtime instance. Every
  export attempt, including a retry, must instead create a fresh export-owned
  worker, `WebAssembly.Instance`, and imported memory. It may receive only a
  private fresh copy of digest-bound verified raw module bytes; it shares no
  worker, instance, compiled artifact, memory, port, queue, request generation,
  or other mutable plugin state with preview/scrub. Calls to one export sandbox
  are serialized by ascending requested timeline frame and authored plan order.
  Terminal success destroys that sandbox; failure, cancellation, or watchdog
  expiry makes the trusted parent terminate it without waiting for plugin
  cooperation. A retry begins at the first requested frame with another fresh
  instance.
  An optional trusted-parent session cache may retain only verified raw module
  bytes: at most eight private, write-once `Uint8Array` entries and at most
  64 MiB of their actual checked `byteLength` sum. Its exact identity binds the
  plugin/signing/package/module facts plus every negotiated ABI and binary-policy
  fact. The retained backing buffer is never exposed, shared, transferred, or
  detached; each activation receives another fresh copy. Consequently an entry
  has no in-use lease, and deterministic oldest-access-sequence then key LRU may
  evict it after that copy is made. A hit skips no candidate-worker parse,
  `WebAssembly.validate`, compilation, or instantiation gate. Myrelith retains
  no `WebAssembly.Module`, compiled/JIT/native/engine artifact, instance, memory,
  table, global, worker, port, queue, or request state across lifecycles.
  Revocation, disable/uninstall, package replacement, policy/ABI change, and app
  teardown invalidate the relevant raw-byte entries; cache pressure may bypass
  insertion without weakening activation.
  Plugin packages, sandboxes, ports, workers, watchdogs, grants, and revocations
  remain future app-owned Issue #77 resources. Projects may retain only bounded
  namespaced effect descriptors; package bytes, URLs, trust, grants, and runtime
  state never enter `TimelineDoc`, Zustand, recovery, or portable saves. The
  reviewed design and complete boundary are normative in `docs/PLUGINS.md` and
  `docs/PLUGIN_THREAT_MODEL.md`; this Issue #76 prototype executes nothing.
- Clips on one track are sorted by `timelineRange.startFrame` and pairwise
  non-overlapping; `operations.ts` rejects violations.
- `TimelineDoc.tracks[0]` composites first (bottom layer).
- Document duration is derived (selectors), never stored.
- `TimelineDoc` must survive `JSON.stringify`/`parse` losslessly (undo
  history depends on it); `MediaAsset.objectUrl` is session-scoped.
- Each durable media descriptor carries independent video/audio source bounds.
  `exact` bounds use signed integer microsecond timestamps, `unknown` is the
  conservative migration state, and `null` means the stream is absent. Handle
  planning must use these facts; a renderer or mixer must never invent media
  by clamping a video endpoint, freezing audio, or padding an exact handle.
- A present `Clip.linkGroupId` identifies exactly one video clip plus one
  audio clip. `domain/linking.ts` owns the pure manual-link contract:
  `getLinkClipsEligibility` returns stable rejection reasons and `linkClips`
  links only two distinct, existing, unlocked, currently unlinked clips in
  video-then-audio order. It changes no asset, range, or clip metadata;
  manually linked partners may have different assets and ranges. Link-group
  ids are minted against the current document so a UUID collision cannot
  merge unrelated pairs. Re-linking requires an explicit unlink first.
  Track removal must never leave a one-clip link group: removing an unlocked
  track dissolves the group id on each lone unlocked survivor in the same
  document mutation; if a required survivor is on a locked track, the entire
  removal rejects by returning the original document reference.
- `domain/projectSettings.ts` is the pure creation-time authority for reviewed
  canvas sizes. It exposes Horizontal 16:9, Vertical 9:16, Square 1:1, and
  Social portrait 4:5 at the 720, 1080, 1440, and 2160 tiers. Every selectable
  pair is an exact allow-listed integer width/height within the current 4K
  pixel envelope; the default remains Horizontal 1920 × 1080.
- The same creation-time authority gives every fresh document exactly four
  empty video tracks (`V1`–`V4`) followed by four empty audio tracks
  (`A1`–`A4`). Each track and its clip/transition arrays are independently
  owned. Resume, recovery, migration, and file loading preserve the saved track
  count, order, and identities; the default is not a minimum-track invariant.
- Aspect-ratio identity is derived from exact `TimelineDoc.width` and
  `TimelineDoc.height` and is never persisted as another source of truth.
  Portable projects and export profiles retain their existing schemas; resume,
  preview, render, and export consume the document dimensions unchanged.
- `domain/renderSurfaceBudget.ts` is the shared browser-free allocation gate
  for parsed projects, preview-worker canvas synchronization, and export. It
  bounds each dimension, total pixels, and the aggregate memory represented by
  the compositor's reusable RGBA surfaces before any canvas is resized or
  created. Creation presets stay inside that envelope; hostile portable files
  fail closed instead of reaching a browser allocation. A source-space lens
  remap adds exactly two reusable RGBA source surfaces; finite export adds one
  output-sized readback surface. Adjustment evaluation borrows an existing
  compositor leg and adds zero surfaces. Seven 4K surfaces represent the
  232,243,200-byte baseline; pixel-stage buffers are additional owned work.
  `domain/maskPixelWork.ts` shares clipped Bezier geometry with raster scratch
  allocation. `domain/pixelWorkBudget.ts` models readback, transactional working
  copies, per-plugin input/result, retained mask arrays, spatial scratch and
  grading cache according to the actual execution lane. A shared mask list
  retains its arrays during later spatial stages; only a stack containing active
  grading uses separate built-in calls. `domain/videoPixelWorkBudget.ts` covers
  every flattened frame stack and conservative stored/held/animated document
  possibilities before Program reservation. The common surface gate adds that
  work, retained lens/cache bytes and the distinct export allowance before
  provider/readback allocation. It rejects over-budget work without changing
  authored data or quality. Native driver/encoder queues are not represented
  as measured heap usage by this logical owned-buffer model.
  The canonical plugin stage copies and wipes each freshly caller-owned,
  whole-buffer result before proceeding; preview/export must not retain a
  frame-wide list of those results. Renderer configuration cannot resize
  surfaces borrowed by an unfinished async composite. Lens frame reservations
  pin output dimensions and retain source high-water accounting until release.
- `domain/presentationProfile.ts` is the browser-free authority for disposable
  Program Monitor presentation. It resolves Auto/Full/Half/Quarter into one
  uniform project-to-output scale plus an explainable reason and device-pixel
  policy. The app may combine session quality, transport state, and measured
  monitor size, but authored transforms/crops/text/keyframes remain in project
  coordinates. The render worker may resize and reuse only preview surfaces;
  export always requests an explicit full-resolution profile.

## Transition planning, composition, and audio

- `domain/crossfadePlan.ts` is the pure authority for one authored seam: exact
  centered integer-frame geometry, genuine per-stream handle capacity, visual
  source requests, unique aligned linked-audio partners, and typed fallback
  reasons. Preview, live playback, and export receive the same immutable
  document plus source-bounds facts and do not reconstruct seam geometry.
- `domain/videoCompositionPlan.ts` carries ordinary paint items, grouped
  crossfade items, procedural text items, and resource-free adjustment items
  through the preview bridge, worker protocol, and export. For each visible
  video track it emits that track's clips and adjustments at the same stack
  position: completed lower tracks are composited first, then the adjustment,
  then upper tracks; captions remain topmost. Multiple adjustments therefore
  stack deterministically in document track order. It resolves clip and
  adjustment animation at the requested timeline frame before emitting every
  item, so scrub, playback, and export cannot choose different interpolation
  paths. Text layout is one bounded shared Canvas2D path
  for preview and export; it never emits a media request. The compositor
  renders each complete transformed/effected/opacity-adjusted leg
  to a reusable transparent surface, combines premultiplied weighted pixels in
  declared Canvas2D sRGB, then composites the isolated group over lower tracks
  exactly once. Schema 25 keeps the same group for every visual transition.
  Dips weight one clip against a solid fill, skipping zero-weight requests.
  Wipes and slides crop the finished legs at one physical pixel boundary,
  with slides moving the source edges. All types share linked audio curves.
  Scratch surfaces, cached text layouts, and borrowed frames
  retain explicit bounded owners.
- `pipeline/render.ts` evaluates each active adjustment in the same shared
  compositor used by preview and export. It borrows the existing transition-leg
  surface, copies the completed destination, applies only registry-approved
  post-composite pixel effects, and mixes the result back exactly once at the
  resolved adjustment opacity. Unknown/unavailable effects are stable no-ops;
  adjustment items never enter source-request, audio, offline, or export-media
  ownership sets, and the borrowed surface is cleared/reused on every path.
- `domain/sourceTimeMap.ts` is the browser-free authority for constant and
  piecewise-speed retiming. It maps integer timeline offsets to exact source
  ticks and only
  floors at a decoder/frame-selection boundary. `sourceRange` remains the
  integer envelope used for asset-bound validation; `sourceDurationTicks`
  preserves the exact authored out-point. Retime keeps the timeline start
  fixed, chooses the greatest whole-frame timeline duration whose mapped span
  fits the preserved source interval, rejects unsafe timeline ends and overlaps
  atomically, and remaps keyframes from durable exact source-time intent. If two
  authored instants would occupy the same integer timeline frame, the whole
  retime rejects instead of destructively dropping either key. Invalid in-memory
  curve intent is never partially interpreted: visual mapping uses the preserved
  constant fallback, audio fails closed, and portable validation rejects it.
- The unsupported timing-audio policy removes muted audio-only contributors from
  `outputMediaAssetIds`, export/offline preflight, retained Blob ownership, and
  source fetches. A video clip using that same asset remains an output
  contributor, so its visual media is still required.
- Every composition item carries resolved blend intent. Ordinary decoded media
  applies its ordered effect stack during the source draw, then blends after
  transform/crop and opacity. Procedural text paints background, outline, and
  fill unfiltered into one isolated source-over layer, then applies the ordered
  stack once while drawing that completed layer before opacity/blend. A
  crossfade keeps source-over
  legs plus premultiplied `lighter` weighting and applies a non-normal mode to
  the isolated group only when both legs agree on the same supported name;
  mixed/unknown intent uses normal without rewriting either clip. The concrete
  Canvas operation is capability-probed and restored in `finally`; the adapter
  permits a future parity-verified WebGL backend but never selects an implicit
  shader fallback. Canvas filters use the existing saved context and reusable
  text/transition surfaces; effects never allocate per-frame scratch resources.
  Preview and export share this exact plan/compositor path.
- Expanded `Clip.title` contributes a resource-free `title` composition item.
  The domain planner resolves ordered elements, scalar values and explicit
  generic-font intent; enabled unavailable elements or animation produce named
  preview status and block strict export. Nested occurrences count toward the
  4,096 visible-element bound before layout or source/surface acquisition.
  Supported text elements reuse the compact text/caption painter. Elements with
  opacity 1 paint directly into the existing leg; translucent elements borrow
  the existing group, copy once at element opacity, and release it before any
  clip effect or track bus begins. The complete leg then receives clip effects,
  clip opacity/blend and the existing enclosing bus exactly once. There are no
  per-element canvases or synthetic media owners.
- `titleEffectAnimationParameterSpec` is the canonical title effect boundary:
  only supported expanded owners and exact registered numeric post-composite
  parameters are available. Compact text authoring stays static; its existing
  evaluation remains unchanged. Stored unavailable title lanes stay portable.
  Upgrade refuses potentially active bound plugin animation and actually
  resolved source-only scalar changes so it cannot silently change compact
  text's animation. Registry/property/evaluator authority stays below owner
  composition; no effectStack-to-titleOwnership-to-clipAnimation cycle is added.
- Title-definition caches admit only deeply frozen JSON graphs. Mutable and
  shallow-frozen inputs are revalidated; cached parsed copies are also frozen.
  Text layout retains at most 64 entries / 8 MiB of conservatively priced data
  per context, with 512 lines per element. Document/font intent replacement,
  presentation resize and completed worker disposal invalidate derived layouts.
  Generic font aliases remain platform dependent; no font bytes or remote font
  service enters this owner.
- Manual lens correction is the first authored source-geometry operation. A
  decoded, orientation-normalized visual source is remapped before crop,
  transform, masks/chroma, ordered effects, opacity/blend, and transitions.
  `pipeline/lensRemapWebgl.ts` owns one reusable
  `webgl2-rgba8-manual-bilinear-v1` backend per render owner; preview and export
  inject its provider into the same `compositeFrame` path. Transparent-edge
  bilinear sampling and explicit output scale are the only coverage policy.
  WebGL2/context/readback/texture/budget failures are explicit; authored intent
  is never silently bypassed and the CPU oracle is never a product fallback.
  Context loss is terminal for that owner, preview retries only with a fresh
  worker, and dispose releases every GPU object and retained canvas exactly
  once.
- Preview capability is runtime fact, not a UI constant. The render worker
  probes its actual Program Monitor compositor context and reports the result
  through the worker protocol/bridge. `app/previewController.ts` evaluates the
  document against that report and publishes a session-only status projection;
  the Inspector only reads it. Export uses the same compositor but separately
  probes its own export-owned context, so preview and export capability status
  may differ without either path inventing support.
- Issue #75 keeps video-scope compute behind the existing post-presentation
  analysis boundary. `domain/videoScopes.ts` is the browser-free integer/fixed-
  point CPU oracle. The ordinary dedicated analysis worker calls it directly;
  only a build explicitly marked with the internal WebGPU experiment flag may
  dynamically import `workers/video-scopes-webgpu.ts`. That adapter owns one
  device/pipeline plus request-scoped buffers, parity-checks itself before use,
  observes device loss, falls back to CPU on every unsupported/failure path,
  and releases through the child-worker shutdown handshake. Release is terminal
  across every awaited opt-in module, session-request, and parity-self-test
  boundary: late candidates are released, and neither self-test resolution nor
  rejection may restore ready/fallback state or permit a later CPU result. The
  render worker does not acknowledge its own close until that child acknowledges
  release or reaches its bounded termination fallback. It never changes
  preview/export composition, state, project data, or the production default.
- `domain/audioMixPlan.ts` is the shared live/export audible-contributor and
  envelope contract. Valid linked fades open real virtual handle ranges and
  apply clip volume/balance, including integer-frame automation, then an
  absolute linear or equal-power envelope. Track gain/pan multiply after
  those envelopes; the master bus multiplies after the sum. Clip, track, and
  master audio-effect stacks are ordered descriptors on those same buses.
  Ready EQ, compressor, limiter, noise gate and three-band noise reduction share one JS stereo block
  processor for live playback and export; unknown, invalid, and disabled
  entries stay preserved and bypassed. Web Audio
  schedules that plan against the shared audio anchor; export evaluates it
  on the exact BigInt-derived sample grid before one final clamp. Invalid or
  unavailable audio falls back to the ordinary hard cut without weakening a
  valid visual crossfade. The ordered stages live in
  `docs/AUDIO_SIGNAL_FLOW.md`. Derived loudness owns the same cancellable
  decoder/mixer path and measures inter-sample true peak with the fixed
  four-phase FIR from ITU-R BS.1770 Annex 2; analysis never mutates gain.
- `domain/audioChannelMix.ts` is the one browser-free decoded-channel fold-down
  authority. Preview and export fold 1–32 channels into stereo with the same
  canonical Web Audio layouts before applying clip `stereoBalanceGains`:
  1=M/M, 2=L/R, 3=L/R/C, 4=L/R/SL/SR, 5=L/R/C/SL/SR, 6=L/R/C/LFE/SL/SR. Extra
  discrete channels fold alternately at -6 dB. The live graph must never drop
  channels 2+ or a valid mono source at a two-output ChannelSplitter; mono is
  duplicated into both stereo legs before meter or balance routing.
- Timing audio keeps exact integer-origin 1×, including an all-1× curve, on
  the existing decode path. Constant 0.25×–4× maps other than 1× share one
  first-party WSOLA implementation with variable-speed ramps for live playback
  and export. Every ramp grain reads the canonical `SourceTimeMap`; pitch stays
  put and pull boundaries cannot change PCM. Do not approximate stretch with
  browser `playbackRate`. Authored 0× holds fade to silence, and a fully frozen
  window opens no decoder or stretch session. Source retention/preflight also
  excludes a whole-clip freeze unless the asset remains a visual contributor
  or a structurally complete linked crossfade expands it into an audible
  source-time window. Merely being linked, or being a still-silent incoming
  pre-roll leg, retains nothing. Export builds one lazy O(n log n), per-track
  indexed link/transition-window plan for this decision and reuses its required
  asset set through preflight. Source capacity is resolved before cross-track
  conflicts, in the same order as the final mixer. Its `SourceBoundsCatalog`
  comes from immutable durable descriptors, separately from connected Blob
  ownership, so an offline silent leg can still preserve the handle bounds of
  its connected partner. The public 96,000-sample pull and eight-session gates
  are paired with code-derived 5 MiB/session and 40 MiB aggregate stretch
  working allowances. Live ramp
  intervals subtract
  absolute document sample boundaries; they never round a floating clip-
  relative duration.
  Invalid maps and sub-frame 1× origins, including all-1× curves, stay silent
  with a named reason. The Inspector prints
  `clipAudioPresentation` for every map.

## Editing-proxy representation and cache

- `domain/proxyCache.ts` is the browser-free authority for proxy provenance,
  profile parameters, strict manifest parsing, and preview/export representation
  selection. Preview may select only a fresh proxy; final export always selects
  and revalidates the original. Every current entry also carries the opaque
  local-project binding that owns it. Same asset ids in copied or unrelated
  portable projects cannot select each other's offline sidecars. Schema-1
  entries load as quarantined legacy data and may be adopted only after a
  connected original proves the saved fingerprint. A proxy is never project
  truth.
- `app/proxyStorage.ts` owns the versioned origin-local OPFS sidecar and
  manifest-first replacement/LRU transactions. Strict parsing rejects unknown
  or unbounded fields before cache-byte arithmetic. Replacement exposes an
  explicit finalize/rollback transaction; remove and clear serialize through
  the same mutation tail. Its registry entry is the only derived-storage
  clearing capability. Project files, recovery, media handles, and portable
  schemas cannot reference or clear through this boundary.
- `app/proxyController.ts` composes exact source/output capability probes, a
  one-job/one-decoder `MediaJobScheduler`, provenance checks, serializable UI
  facts, source replacement/removal cancellation, awaitable cache quiescence,
  async editor-lifecycle leases, and representation facades. A late cache
  commit is rolled back unless the source, job, and controller lifecycle still
  match after commit. `pipeline/proxyGeneration.ts` alone owns the temporary
  Input/decoder, CanvasSource/encoder, muxer, direct OPFS writer, and their exact
  cleanup. It uses the durable primary-video PTS span, normalizes proxy output
  to zero, and probes the exact encoder configuration including frame rate.
- `previewController.ts` and `exportController.ts` both call the shared pure
  representation policy. Preview worker runtime tokens distinguish proxy
  failures from original-media failures; export cannot resolve a proxy when an
  original is offline. The exact supported codec/profile matrix is published in
  `docs/PROXY_CODEC_SUPPORT.md` and is runtime-probed before generation enables.

## Motion-analysis foundation and research boundary

- Issue #108 is the production motion-analysis job, decode, and derived-cache
  foundation. `app/motionAnalysisRuntime.ts` is leased from `EditorShell` and
  composes `app/motionAnalysisController.ts`, which alone owns the one-job/
  one-decoder `MediaJobScheduler`, support facts, source/document-currentness
  checks, cancellation, and serializable status snapshots. React and Zustand
  never receive `File`, `Blob`, `VideoFrame`, worker, decoder, OPFS, or result
  byte ownership, and the controller never mutates the timeline document. The
  controller status retains motion-specific remediation while scheduler failure
  history uses the scheduler's matching canonical class: unsupported runtime,
  quota, and cache corruption map to resource unavailable; decode/readback maps
  to decode failed; unsupported codec and resource limit remain exact.
- `pipeline/motionAnalysisDecode.ts` owns sequential source decode and grayscale
  downsampling after applying each decoded frame's 0/90/180/270-degree source
  orientation into display space. Its dedicated
  `workers/motion-analysis.worker.ts` closes every decoded `VideoFrame` in the
  same operation that acquired it, streams at most 300 tightly owned grayscale
  planes / 32 MiB through one acknowledged window, preserves source-open codec,
  resource-limit, resource-unavailable, and decode-readback failure classes,
  accepts the signed exact primary-stream timestamp bounds carried by project
  metadata, and reports decoded-frame progress independently of whether the
  current frame is sampled. It attempts both cursor and source closure before
  terminal settlement; any close rejection makes the run fail, and a decode
  plus cleanup failure preserves both causes in one aggregate. The app bridge owns
  abort/error/messageerror/send failure, terminates the worker exactly once,
  detaches every identifiable transferred plane before rejecting a malformed
  window or mismatched request identity, detaches accepted planes when their
  consumer settles, and does not
  settle the run or release scheduler admission while an acknowledged window
  remains consumer-owned. A terminal completion with zero decoded samples is a
  typed decode/readback failure before processor finalization or cache staging;
  only positive-sample completions may become cache provenance. The production
  contract currently admits only primary video stream index `0`, carries that
  index explicitly through the worker protocol, and rejects any other stream
  before cache lookup or worker creation. Cache reads and processor results are
  app-owned transferable bytes: cancellation/deadline late arrivals detach
  immediately, and every unsuccessful post-result path detaches before
  scheduler admission can be reused.
- `app/analysisStorage.ts` implements the strict schema-1 origin-local OPFS
  sidecar under `myrelith-derived/analysis-cache-v1`. `domain/analysisCache.ts`
  owns the exact key, provenance, freshness, and stale-rejection policy. Writes
  stage result bytes before the manifest, publish only after a final currentness
  check, and roll back late commits. Abort or the manifest-write deadline may
  reject the caller, but the admitted scheduler operation continues to own the
  staged sidecar until the underlying commit settles and any required rollback
  finishes; no later job may observe an entry whose sidecar was discarded early.
  Capacity checks reject a single result larger than the computed cache ceiling
  before LRU mutation, so an impossible allocation cannot evict usable entries.
  Corrupt, unavailable, quota-exhausted, or stale entries are recoverable
  derived-data failures rather than project loss.
- Issue #109 is the first production consumer of that foundation.
  `app/videoStabilizationController.ts` binds one exact clip/source/project
  snapshot to the production analysis request and cache identity, converts its
  strict result bytes into browser-free facts, and rechecks the binding before
  preview or Apply. `domain/videoStabilization.ts` alone owns SourceTimeMap
  inversion, O(n) product smoothing, analysis-to-source similarity projection,
  exact crop/anchor/flip/rotation project geometry, bounded key simplification,
  and safe-zoom planning. Aspect-rounded downsampling that cannot be projected
  back to a similarity within 0.25 project px is unavailable rather than
  silently authored. Safe zoom is solved after simplification against the
  interpolated transform at every integer clip frame; its displayed crop is
  the total cropped span `1 - 1 / safeZoom`, and the shared envelope is at most
  1.35x. Coverage interpolation is a single-pass stream that accumulates the
  reciprocal crop interval and maximum scale together; it must never retain an
  array with one transform object per admitted clip frame. Product runs admit
  at most 1,000,000 clip frames, 65,534 retained
  analysis samples, 1,024 keys per transform track, four million simplification
  comparisons, and 100,000 document keys. Before retaining each sample, the
  adapter enforces a 512-byte serialized-sample ceiling inside a 32 MiB working
  result budget derived from the shared 256 MiB cache-entry envelope; cached
  bytes are rejected before decode when they exceed the same product ceiling.
  Pair estimation checks cancellation before every pair and cooperatively yields
  after at most 16 pairs or eight milliseconds of synchronous pair work.
  `scheduler.yield()` is preferred, with a non-clamped `MessageChannel` task
  fallback; the zero-delay timer fallback is reached only when neither browser
  primitive exists and is batch/deadline-driven rather than unconditional per
  retained sample.
  SourceTimeMap ticks are conformed project-frame units. Product analysis walks
  the bounded clip timeline with the same canonical selector as preview:
  containing conformed project frame first, then that frame's direct
  project-rate timestamp. Preview, export, and analysis all submit this same
  time and let the decoder select the containing native media sample; none may
  round to or deduplicate with an average native frame rate first. Analysis
  submits every distinct conformed request through one sparse
  `samplesAtTimestamps` decode lane and uses the returned sample timestamp as
  the only displayed-media identity, including when a container's first
  presentation timestamp is positive or negative. Exact
  container bounds are normalized to their checked duration; the first PTS is
  never added to render requests. The half-open admitted bounds encompass the
  first through last direct request timestamps, including fractional trim
  starts; they are never raw fractional SourceTimeMap tick conversions. Result
  schema 3 stores every submitted request's exact SourceTimeMap tick and
  returned sample timestamp. Equal adjacent returned timestamps are explicit
  null-motion identity steps; every later distinct timestamp retains its
  measured motion. Planning indexes corrections and repeated-run `hold`
  boundaries through the complete request-to-returned-timestamp map. This is
  mandatory for variable and mismatched native/project rates, slow conforming
  repeats, and fast retiming that skips nonuniform native-frame counts.
- Stabilization Apply is one immutable document operation and one history
  entry. It writes only ordinary Position X/Y, Rotation, and equal Scale X/Y
  tracks, preserves unrelated tracks, and requires explicit consent before
  replacing any owned property. Moving spans use ordinary linear easing. Every
  run of timeline frames that resolves to the same canonical decoded source
  frame receives matching keys at its first and last frames, with `hold` owned
  by the first key. That covers exact 0× plateaus and repeated frames below 1×,
  so the displayed image cannot interpolate stabilization motion. On any map
  that can repeat, analyzed corrections are indexed by decoded source frame and
  rematerialized at the timeline frame that actually displays it; floor-style
  timestamp inversion cannot place a 0.75× correction on the preceding image.
  Repeated-run boundaries are protected from simplification and remain inside
  the same 1,024-key track envelope; excess structural boundaries reject the
  plan. The operation independently rechecks the document key budget. Preview is
  transport-only session state and never mutates history; cancel, failure,
  cache hit, and parameter tuning likewise do not mutate the project. Preview
  and export therefore continue through the shared ordinary animation
  evaluator, with no stabilization-only render path.
  Reset has no hidden ownership provenance: it removes every ordinary Position,
  Rotation, and Scale track on the clip, including manual or other-tool
  animation, and the Inspector must disclose that complete scope before action.
- Issue #44 remains build-unreferenced feasibility work for the algorithms and
  quality gates. Its browser runtime is owned by
  `app/motionAnalysisResearchController.ts`; its disposable dedicated worker
  imports only browser-free domain modules. Production/editor entry graphs do
  not import the research controller, and the research adds no portable project
  schema, effect descriptor, or document mutation.
- `domain/motionAnalysis.ts` owns bounded grayscale feature detection, patch
  matching, deterministic similarity fitting, stabilization smoothing, and
  conservative crop estimates. Every retained grayscale `Uint8Array` must be a
  zero-offset view covering its complete backing buffer, so the reviewed byte
  gate accounts for the allocation actually pinned by each frame rather than
  only a smaller visible view. `domain/motionTrackingResearch.ts` owns bounded
  point and similarity-box tracking plus conversion to existing Position X/Y
  and Scale X/Y tracks. `domain/lensCorrection.ts` owns only the versioned,
  normalized manual lens model and its fixed-grid safety validation.
- Issue #110's production point/box workflow is composed only by
  `app/motionTrackingController.ts`. The Program Monitor selection store is
  session-only and pins the normalized source selection to the exact integer
  project frame where pointer-up committed it. Forward and backward requests
  use one strict monotonic sparse timestamp lane; a processor retains only the
  previous tightly owned grayscale frame, checks cancellation before work and
  after bounded cooperative yields, and stops on the first rejected pair
  without extrapolation. Result schema 1 and `point-box-product-v1` cache
  provenance bind the source clip, canonical SourceTimeMap, resolved projection,
  direction, selection frame/geometry, shared estimator, and work budget.
  Parsed cache samples must match the exact requested frame/tick schedule,
  remain inside the decoded frame, and report the exact shared bounded decode
  dimensions derived from the connected source. A mismatch fails as corrupt
  cache or decode/readback before product-space normalization.
- Tracking preview is transport-only and must clear outside the inclusive first
  through last accepted sample keys; ordinary endpoint hold must never present
  unaccepted frames as tracked. Planning rechecks the latest source,
  media connection, project binding, target overlap/lock/dimensions, ordinary
  animation validity and exact selection snapshot. Clip-transform attachment
  requires distinct source and target clip identities. The Inspector must never
  offer the tracked source as its own transform target. Accepted samples map
  through each frame's resolved source crop, flips, anchor, and transform into
  project space. For clip-transform attachment, preserved target Rotation and, when Scale is not authored,
  target Scale are resolved again at every accepted frame so cropped/anchored
  compensation and box extents use the actual target-local axes. Point tracking
  may author Position X/Y; box tracking may also author Scale X/Y, but never
  Rotation. Backward analysis is reordered only
  after directional validation and remains anchored to the selected sample.
  Retaining every accepted sample is the zero-error simplification; duplicate
  projected frames, non-finite/out-of-range values, per-track limits, and the
  document aggregate key budget reject before mutation. Apply replaces only
  the explicitly confirmed owned properties in one immutable history entry and
  leaves unrelated clip/effect animation unchanged.
- A separately validated mask-effect attachment may address an enabled, supported
  mask on the source clip or another eligible media clip that overlaps the complete
  accepted tracking range and the exact selection frame. It authors only that
  effect's ordinary x/y and optional width/height scalar tracks; it never changes
  clip transforms or retiming. Masks remain in project space, so source motion is
  mapped once and target transforms do not rebase the mask. Each accepted sample
  uses freshly resolved source geometry. A point outside the resolved source crop,
  or a box not wholly inside it, rejects the complete attachment proposal. No
  accepted sample may be clamped, dropped or extrapolated to obtain an attachment.
- Motion-tracking selection and analysis are unavailable while the source clip
  owns any manual or preserved-future lens-correction intent. The picker and
  marker overlay operate in decoded-source coordinates, so the UI suppresses
  them and the domain/controller reject analysis until an accepted inverse lens
  projection is implemented; tracking must never silently target a different
  raw feature than the corrected Program Monitor pixel.
- User cancellation is analysis-kind scoped. Motion tracking may cancel only
  point- and box-tracking jobs for its source clip, and stabilization may
  cancel only stabilization jobs. Whole-clip cancellation remains reserved for
  attachment removal and controller disposal, where every child must drain
  before storage ownership changes.
- Both the production controller and research controller admit at most one
  analysis job and reserve at most one decoder slot. Each child operation must
  own and close every VideoFrame, decoder, temporary surface, worker, and OPFS
  handle it creates. Cancellation and bounded support/storage deadlines settle
  the caller without abandoning late ownership; original promises remain
  observed and late-created resources are cleaned without publishing results.
- Analysis results remain preview-only until an explicit Apply operation writes
  ordinary canonical tracks through normal history. Issue #119 promotes only
  Issue #111's bounded `webgl2-rgba8-manual-bilinear-v1` candidate and retains
  the pure CPU implementation as a build-unreferenced parity oracle. It adds no
  bundled/downloaded camera-profile catalog, metadata auto-detection,
  auto-calibration, cloud service, or AI path; those remain separate research
  and product decisions.

## Export profile and delivery contracts

- `domain/exportProfile.ts` is the sole browser-free authority for allowed
  concrete container, video/audio codec, channel-layout, bitrate, key-frame,
  MIME, extension, and destination shapes. `auto` is selection policy only and
  resolves Modern → Web → Compatibility; HEVC is explicit-only. Dimensions,
  exact rational FPS, and audio sample rate remain `TimelineDoc` facts.
  Mix math stays on that document rate. At the encoder boundary, 96 kHz is an
  exact 2:1 anti-aliased downsample to 48 kHz so AAC/Opus WebCodecs configs
  stay native;
  capability probes and AAC padding use that encoder rate.
- `app/exportController.ts` pauses live playback before allocating export
  decoders so preview and export do not share a hardware decoder budget.
- `pipeline/export-mediabunny-visual-source.ts` walks document frames
  cooperatively and does not retain one composition plan per exported frame.
  Per-asset timestamp streams stay one long-lived `canvasesAtTimestamps`
  iterator; `openFrame` recomputes the matching plan.
- `domain/exportWorkBudget.ts` rejects unbounded finite work before a sink,
  encoder, or frame lease exists. The current ceiling is five million frames,
  24 hours, a conservative bitrate-derived four-GiB buffered-output estimate,
  or a 256-GiB direct-file estimate. Long but valid projects remain openable;
  the limit applies only when export is requested.
- `pipeline/export-capabilities.ts` validates containment and native encoder
  support. Cached catalog checks are hints; `app/exportController.ts` reruns
  the exact disposable preflight before allocating an output writer or
  encoder. An explicit unavailable profile fails with its reason; no profile
  or codec substitution and no local encoder fallback are permitted.
- `pipeline/export-mediabunny.ts` is the stable composition facade for the
  real browser adapters. `export-mediabunny-visual-source.ts` exclusively owns
  timed-video/static-image decode sessions and frame leases;
  `export-mediabunny-audio-source.ts` exclusively owns sequential decoded PCM
  readers; and `export-mediabunny-sink.ts` exclusively owns encoder/muxer
  resources plus buffered/direct-file output transactions. Shared asset
  resolver/error types live in `export-mediabunny-common.ts`; resource
  lifecycles remain inside their owner module and never move into the facade.
- Buffered output owns a `BufferTarget` result. Direct-file output begins with
  a user-gesture picker in `app/`, passes only a one-shot opaque capability,
  and uses `StreamTarget` with at most 1 MiB of awaited positioned writes.
  Myrelith commits only after successful mux finalization; cancellation or
  failure aborts, and uncertain abort cleanup is a terminal integrity error.
- `domain/exportRange.ts` is the single half-open `[startFrame, endFrame)` range
  contract. Ranged export renders absolute project frames but rebases video and
  audio output to zero; audio pre-roll advances the mixer from frame zero and
  discards its encoded prefix so stateful effects keep their full-timeline
  history. Range admission charges pre-roll work separately from output-size
  estimates and preserves integer/rational frame and sample boundaries.
- `domain/deliveryProduct.ts` is the tagged-union authority for PNG sequences,
  audio-only masters, and proven alpha WebM. Classic `ExportProfile` keys stay
  exact. Image-sequence names use `{prefix}_{zeroPad(absoluteFrame)}.png` over
  `[startFrame, endFrame)` with pad width `max(5, String(endFrame-1).length)`.
  WAV/PCM is the first audio-only product and keeps the document sample rate
  and channel layout with no video track. Compressed AAC-in-M4A / Opus-in-WebM
  and VP9/AV1 alpha WebM are offered only after an exact capability proof;
  Mediabunny `canEncodeVideo` cannot prove alpha (`alpha:'discard'`), so alpha
  requires an encode/decode round-trip. Muxers do not write chapter atoms;
  marker timing is a JSON sidecar with integer frames plus microseconds.
  File destination + sidecar is rejected. Download + sidecar is a ZIP.
  PNG folder export may write `{name}.chapters.json`. Cancel/quota keep already
  written PNG files and report partial completion. Directory handles stay
  one-shot in `app/exportDirectoryPicker.ts` and never enter Zustand.
- `domain/renderJobs.ts`, `app/localRenderStorage.ts`, and
  `app/renderQueueController.ts` own the browser-local render library. IndexedDB
  stores bounded metadata, concrete profiles, ranges, revision/source facts and
  delivery status only; project snapshots, media bytes, handles, URLs and plugin
  tokens never enter the library. `app/renderSnapshot.ts` retains bounded
  in-memory project references, hashes the validated portable project
  representation so recovery round trips keep identity, and requires the same
  local-project binding plus connected descriptors after reload. Queue attempts
  are serialized under the origin-wide Web Lock, prepare fresh plugin attempts,
  retain ownership through cancellation cleanup, and stop on uncertain output
  cleanup. React reads serializable queue facts from `renderQueueStore` only.
- AAC and Opus must preserve the exact scheduled presentation length. The
  exact-version Mediabunny patch writes and reopens Opus `CodecDelay`, 80 ms
  `SeekPreRoll`, final `DiscardPadding`, source-rate metadata, and exact
  duration; malformed or unrepresentable timing fails closed.
- Only a validated export selection may persist in its dedicated local
  preference. Capability results, file handles, and output bytes never enter
  project or Zustand state. Project dimensions, FPS, and sample rate remain
  authoritative `TimelineDoc` facts and are not duplicated into that export
  preference.
- Export deliberately targets the active sequence. Project activation begins
  on the portable root, and `ui/ExportDialog.tsx` names the selected sequence
  while identifying whether it is the project root, so changing the delivery
  target is an explicit session action rather than an inferred fallback.
- `ui/ExportDialog.tsx` exclusively owns export view state, lazy controller
  loading, capability generations, cancellation, focus scheduling, and result
  URL lifetime. `ui/ExportDialogSections.tsx` is stateless presentation;
  `ExportProfilePicker.tsx` owns only profile-editing drafts. Presentation must
  not acquire an export resource or bypass the app-layer facades.
- `app/App.tsx` is the eager launcher composition root. It must reach the
  editor only through `app/editorModuleLoader.ts`; project creation/open/recovery
  preloads that boundary before changing session truth. `app/EditorShell.tsx`
  owns editor-only panels, shortcuts, runtime lifecycles, and styles. Export,
  text-overlay, and animation surfaces remain first-use dynamic imports.
- `app/exportLifecycle.ts` is the lightweight project-replacement seam for the
  lazy export controller. It may call a disposer only after that controller has
  registered itself; project exit must never import export code just to learn
  that no export was started.
- `app/editorRuntimeLifecycle.ts` is the same kind of seam for the editor-only
  runtime owners (preview, transport, source playback/preview, multicam
  monitor, voiceover and camera/screen capture, media visuals, media import).
  Each registers its teardown when its module evaluates; the editor chunk
  evaluates them all before a project activates. `projectController/dependencies.ts`
  owns the teardown order and skips owners that never loaded. Media inspection
  (Mediabunny, still images, codec fallbacks) loads on first use. The launcher
  graph must not statically reach these runtimes or any `mediabunny` import;
  `src/test/architecture.test.ts` enforces this.
- `app/launcher.css` eagerly imports launcher and lazy-state rules;
  `app/layout.css` is the lazy editor stylesheet manifest. Together their
  `styles/` imports retain the original global cascade order. Changing either
  boundary or import order is a behavior change and requires production visual
  and network validation.

## Store action contracts

- `DocumentState` — implemented in `src/state/documentStore.ts` (canonical):
  owns the whole `SequenceProject`, a session-only `activeSequenceId`, and a
  `doc` adapter exposing that active sequence to existing consumers.
  `setProject`, `switchSequence`, `createSequence`, `duplicateSequence`,
  `renameSequence`, `deleteSequence`, `chooseRootSequence`, and
  `matchProjectFrameRate` own collection
  navigation and mutation. The root cannot be deleted; deleting the active
  non-root falls back to the root. Navigation does not enter history or mark
  the project dirty. `setDoc` remains a narrow sole-root compatibility adapter
  for tests and legacy callers. Editing actions include
  `createMulticam(command)` (manual-sync definition plus linked video/audio
  placement as one atomic project edit), `editMulticamInstance(command)`
  (move/trim/split/duplicate/delete across a linked pair atomically), and
  `editMulticamDefinition(command)` (shared cut/roll/audio/angle intent;
  rejected while any referencing lane is locked). Successful mutations push
  one project-history snapshot; rejected and idempotent commands preserve the
  exact project reference and push none.
  `splitClipAtPlayhead(frame)`, `splitClipAt(clipId, frame)`,
  `insertClip(trackId, clip)`, `insertClips([{trackId, clip}...])` (atomic
  batch, one history entry — the A/V drop path), `trimClip(clipId, edge,
  delta)`,
  `rippleTrim(clipId, edge, delta)`, `slipClip(clipId, delta)`,
  `slideClip(clipId, delta)`, `moveClip(clipId, toTrackId, toFrame)`,
  `moveClips(clipIds, deltaFrames)` (same-lane horizontal group move; selected
  roots and their linked partners validate and commit atomically as one history
  entry),
  `retimeClip(clipId, rate)` (timed decoded media only; linked groups retime
  atomically through the pure linking wrapper), `setClipSpeedPoint(clipId,
  frame, rate, easing)`, `removeClipSpeedPoint(clipId, frame)`,
  `clearClipSpeedRamp(clipId)` (all three link-aware and atomic),
  `rippleDelete(clipId)`, `addEffect(clipId, effect)`,
  `setEffectEnabled(clipId, effectId, enabled)`,
  `updateEffectParams(clipId, effectId, patch)`,
  `reorderEffect(clipId, effectId, targetIndex)`,
  `resetEffect(clipId, effectId)`, `removeEffect(clipId, effectId)`,
  `addTrack(kind)`, `setTrackFlags(trackId, {hidden?, muted?, solo?,
  locked?})` (idempotent patches push no history entry; flags and
  renames WORK on locked tracks — metadata, not content),
  `renameTrack(trackId, name)`, `removeTrack(trackId)` (a locked target
  rejects; surviving linked partners are unlinked atomically, while a locked
  survivor rejects the whole removal),
  `addCrossfadeWithSourceBounds(fromClipId, toClipId, settings, catalog)`,
  `setCrossfadeSettings(trackId, transitionId, settings, catalog)`,
  `removeTransition(trackId, transitionId)`,
  `setClipVolume(clipId, volume)` (clamped [0,2]),
  `updateClipVisualAtFrame(clipId, timelineFrame, patch)` (static properties
  update their base fields; properties with a curve replace/add one keyframe at
  that playhead), `setClipKeyframe`, `moveClipKeyframe`,
  `removeClipKeyframe`, `resetClipAnimationTrack` (each successful call is one
  history entry; rejected/idempotent calls are none),
  `linkClips(videoClipId, audioClipId)` (one history entry; delegates to the
  pure domain contract, so rejection preserves the entire state and redo
  branch by reference; undo/redo restore the exact generated group id),
  `unlinkClip(clipId)` (dissolves the clip's whole link group), `undo`,
  `redo`. The geometry/timing actions (move/trim/rippleTrim/slip/slide/retime/
  setClipSpeedPoint/removeClipSpeedPoint/clearClipSpeedRamp/rippleDelete/
  splitClipAt/splitClipAtPlayhead) are LINK-AWARE: they
  delegate to domain/linking wrappers, so edits apply to every member of
  a `Clip.linkGroupId` group atomically (any member rejecting rolls the
  whole edit back); transform/volume edits deliberately do NOT follow
  links. History: `past`/`future` whole-project snapshot stacks capped at 100,
  so edits and sequence CRUD undo across the project as one linear history.
  Rejected domain ops return the SAME doc reference, so they push no
  history entry. Actions take the frame as a parameter — documentStore
  never reads transportStore (UI wiring passes the playhead in).
- `TransportState` — `src/state/transportStore.ts`: `playheadFrame` (int,
  setter rounds + clamps >= 0), `isPlaying`, `isScrubbing`, authoritative
  `zoom` (px/frame, > 0), `zoomMode` ('full'|'detail'|'custom'), and
  `customZoom` (remembered custom px/frame), plus `timelineOriginFrame` (the
  integer global frame represented by local x=0 in the bounded DOM surface).
  `setZoom` atomically updates rendered + remembered zoom and activates Custom;
  `setPresetZoom` updates rendered zoom + Full/Detail mode without overwriting
  `customZoom`; `setTimelineOriginFrame` changes translation only. These
  geometry fields are ephemeral/non-history and reset deterministically. Also
  `inOut`,
  `dragPreview` ({clipId, clipIds?, deltaFrames,
  targetTrackId?, trackOffsetY?, linkGroupId?} | null — the live half of
  the scrubbing-vs-committed pattern for select-tool moves; every participating
  ClipView renders its own committed `timelineRange.startFrame + deltaFrames`.
  The optional target fields ghost only the gesture owner over a same-kind lane
  while a linked partner stays on its own lane. `clipIds` identifies the exact
  multi-selection/link closure for a same-lane horizontal group preview;
  pointerup commits ONE `documentStore.moveClip` or `moveClips` and clears it),
  `selectionMarquee` (local surface rectangle plus intersecting clip ids; the
  live, non-history box-selection preview), `tool`
  ('select'|'razor'|'trim'|'slip'|'slide'), `selectedClipIds` (ordered,
  unique, ephemeral, never in undo) plus `selectedClipId` (the primary member
  retained for single-clip surfaces such as Inspector), `editPreview`
  ({clipId, kind, deltaFrames,
  linkGroupId?} | null — same live-preview contract for trim/ripple/
  slip/slide gestures). The optional linkGroupId lets partner ClipViews
  ghost a linked gesture live. `textOverlayPreview` and `clipVisualPreview`
  hold rAF-coalesced Program Monitor drafts for procedural text geometry and
  visual-media transform/settings respectively. Every concurrently mounted
  media-preview producer publishes a named candidate through transport-owned
  arbitration. The most recently activated owner is visible; updating a hidden
  candidate does not steal priority, and releasing the visible candidate
  immediately restores the newest still-live sibling. Stabilization, motion
  tracking, and direct Program Monitor manipulation therefore never erase or
  strand one another's enabled draft. Project reset clears the complete
  candidate registry. `app/previewController.ts`
  projects those drafts into the immutable document snapshot sent to the
  shared preview renderer; neither enters document history until the gesture
  owner dispatches its single pointerup mutation. `snapGuide`
  (`{frame, kind} | null`) is the equally ephemeral visible-alignment result;
  it is published with a drag/edit/ruler preview and cleared on commit, cancel,
  lost capture, or reset. It never enters project data or history.
  `ui/timeline/useTimelineMarqueeSelection.ts` owns Select-tool left-button
  drags that begin on an empty lane. It computes intersections against rendered
  unlocked/visible clips, publishes only the ephemeral marquee preview while
  moving, and commits ordered selection state on release; a window-level
  release fallback prevents a marquee from sticking when the pointer crosses
  the sticky track-header gutter. It never mutates the document or history.
  `ui/timeline/useClipGestureSession.ts` is the
  single owner of clip pointer/keyboard routing, pointer capture, cancellation,
  rAF-coalesced previews, and the one pointerup document dispatch. At
  pointerdown it delegates to pure `ui/timeline/gestureBounds.ts`, using one
  fresh document/media snapshot to intersect every participating selected and
  linked member's legal signed-delta interval, so no owner can preview beyond a
  partner's timeline, source, duration, and headroom bounds. It snapshots
  snapping candidates from that same document and uses the domain resolver for
  pointer previews, pointer commits, and applicable Ctrl/Cmd+Arrow moves.
  Multi-clip moves stay on their current lanes; the existing single-clip path
  alone may target another compatible lane. A
  snapped zero-delta keyboard move may show the guide but dispatches no
  document action. The gesture
  session retains that exact pointer-down document reference and group
  identity; if the committed document changes before pointerup, the preview is
  cleared and no stale commit is dispatched. Normal pointer or unmodified
  keyboard selection replaces both selection fields; Ctrl/Cmd pointer or
  keyboard activation toggles membership and promotes the newly added clip to
  primary. The
  Inspector resolves the live selection against the current document. Its
  native Link/Unlink commands remain keyboard-focusable and expose
  `aria-disabled` while unavailable; activation dispatches only for the exact
  rendered eligible pair after a latest-state preflight, and adjacent visible
  `aria-describedby` status explains unavailable states while a live status
  announces raced/rejected actions. Selection has no history, no persistence,
  and no side effects; transportStore never touches documentStore. The app-only
  `selectionReconciliationController` is the composition bridge: on each
  document-reference change it supplies the current clip-id set to
  `reconcileClipSelection`, which synchronously removes stale ids while
  preserving survivor order and the current primary (or promoting the latest
  survivor). Undo can restore document clips but never resurrects selection.
  `resetTransport()` restores every field to its initial value when a different
  project or active sequence is selected.
  The same app bridge re-conforms the single connected-media catalog when
  undo/redo changes the common project frame rate.
- `MediaState` — `src/state/mediaStore.ts`: `descriptors: Map<AssetId,
  PortableAssetDescriptor>` is the durable project catalog, while
  `assets: Map<AssetId, MediaAsset>` is only the currently connected subset.
  `addAsset`/`connectAsset` install a fully analyzed source and take ownership
  of its URL; `disconnectAsset` keeps the descriptor but releases the source;
  `replaceAssets` atomically installs a project catalog plus its connected
  subset; and `removeAsset` deletes both. `collections: MediaCollection[]` is
  the durable ordered Media Pool organization layer: each collection owns only
  a unique name plus stable descriptor ids, and one id may belong to multiple
  collections. Collection create/rename/reorder/delete/membership changes have
  a bounded collection-only undo/redo history. Deleting a collection never
  deletes a descriptor or connected source; deleting a descriptor prunes that
  id from current and historical collection snapshots so undo cannot resurrect
  a ghost membership. `visuals: Map<AssetId, AssetVisuals>`
  + `setAssetVisuals(id, v)` owns filmstrip/waveform URLs. Replacement,
  disconnection, removal, late visual results, and `clearAssets()` revoke each
  owned source/generated URL exactly once. Project persistence serializes the
  descriptors, never the session-only connected resources or URLs.
  `compatibility: Map<AssetId, MediaCompatibilityItem>` is also session-only:
  `startCompatibility` accepts only an uncommitted id with no active check,
  `setCompatibility` accepts only the request generation that still owns that
  row, and removal/project replacement invalidates late results. Reports are
  small serializable facts with no live resources. Files, handles, Inputs, and
  abort controllers stay app-layer; a Ready object URL transfers only to the
  existing asset/visual owners, never into compatibility state.
  `src/app/mediaJobScheduler.ts` is the app-layer owner for disposable media
  analysis queue state. `mediaVisualsController` submits one generation-safe
  job per connected asset with a conservative two-job/two-decoder default
  budget; selected-clip media outranks exact on-screen timeline or Media Pool
  media, which outranks background media, while aging prevents starvation.
  Timeline and Media Pool UI may publish only their transient visible ranges
  through app facades; neither viewport is document or session truth.
  Removal, replacement, project teardown, or supersession aborts queued/active
  work; each pipeline owner must close its Input/decoder and revoke any URL
  that did not transfer to `mediaStore`. Scheduler snapshots are bounded,
  serializable diagnostics only—never document truth or live resources.
- `ProjectSessionState` — `src/state/projectSessionStore.ts`: serializable
  launch/editor screen, operation phase, active-project labels, resume and
  active-editor relink summaries (including ambiguity choices), and the
  serializable dirty/save/recovery-status projection. Parsed projects,
  selected Files, folder entries, MediaAssets, readable/writable file handles,
  recovery payloads, timers, and all object URLs stay in app-layer
  controllers/adapters; they never enter this store.
- `ProjectLibraryState` — `src/state/projectLibraryStore.ts`: serializable Home
  summaries for recent project files and recovery journals. Opaque handles and
  serialized recovery snapshots remain controller-local; this store may only
  expose labels, timestamps, permission state, and stable local record ids.
- Project persistence — `src/app/projectPersistenceController.ts`: builds a
  validated portable snapshot from the complete `documentStore.project` plus
  `mediaStore`, including every sequence, the root id, descriptors, and ordered
  collection membership in project format v6, owns the
  current writable handle, debounces live saves, serializes overlapping edits
  by revision, and attaches `beforeunload` only while work is dirty. `Save`
  and `Save As` request an explicit user-gesture grant when no writable handle
  exists; that grant enables later in-place live saves. A browser without the
  writable-file picker may download a copy, but that unobservable fallback
  never marks dirty work as safely persisted. A separate recovery sink writes
  bounded, versioned local snapshots while work is dirty; recovery success
  never clears dirty state or updates saved-at truth. Project replacement first
  pauses this controller, cancels both timers, and drains any open file or
  recovery write before media or session state can be released.
- Local project library — `src/app/localProjectStorage.ts` stores recent
  `FileSystemFileHandle` capabilities and bounded recovery journals in
  origin-local IndexedDB. `src/app/projectLibraryController.ts` retains those
  opaque values outside Zustand and publishes Home summaries. Recovery keeps
  several complete generations, is offered explicitly, and never stores media
  bytes. Intentional project exit or a revision-current successful `.myrelith`
  save removes the active journal before session resources are released.
  New saves use `.myrelith` and `myrelith-project`; parsing also accepts the
  legacy `.webcut` filename and `webcut-project` marker, then returns only a
  current normalized project. The historical IndexedDB database names are
  durable compatibility identifiers and must not be renamed without an atomic
  record migration.
- Media import policy — `src/app/mediaImportDecisions.ts` is the store-free
  authority for FPS-prompt eligibility, partial-track choice reapplication,
  active-document/rate validation, and Keep/Match rate resolution. It accepts
  only serializable document, asset, report, and rate facts; it never owns a
  File, handle, object URL, abort signal, store, or browser capability.
  `src/app/mediaImportController.ts` remains the public composition facade and
  the sole import resource/mutation owner. It publishes guarded compatibility
  generations, retains retry Files/handles outside Zustand, revalidates the
  active document before commit, transfers a Ready URL only through the media
  store, and revokes every analyzed-but-uncommitted URL in its outer `finally`.
  Cancellation, a rejected decision, project replacement, and failed retry
  must not bypass that exact cleanup owner.
  OS file drops never invent a second importer: `src/ui/fileDrag.ts` copies
  File objects only in the drop tick, `src/domain/mediaPlacement.ts` owns
  integer-frame capture, one-file timeline policy, and linked placement
  planning, and `src/app/mediaPlacementController.ts` imports through the
  existing controller before a live-state recheck commits `insertClip`(s).
  Transport may hold only serializable ghost geometry and status strings —
  never a File, handle, blob, or object URL.
- Local media reconnection — `src/app/localMediaHandles.ts` stores opaque
  `FileSystemFileHandle` capabilities in an origin-local IndexedDB sidecar,
  keyed by opaque local-project binding + asset ids. The binding lives only in
  Recent/recovery/session storage and never enters domain data or `.myrelith`
  JSON. Reopening the exact remembered `FileSystemFileHandle` preserves it;
  opening a copied or independently selected file creates a fresh binding even
  when its portable document id matches. Legacy records retain a narrowly
  derived migration binding. Resume may query permission silently; prompting
  must originate in a user click. Remembered-handle reads use a bounded
  eight-worker pool and stop scheduling after cancellation. Missing, denied,
  moved, changed, or unsupported sources remain offline and may be reconnected
  individually or through one recursively enumerated folder. Folder scans are
  deterministically bounded;
  conservative filename/size/modified-time/media-metadata matching accepts
  unique sources, while ambiguous candidates require an explicit user choice.
  Accepted sources keep the original asset id and are re-analyzed before
  transfer into `MediaState`; relative folder paths are display-only, and
  Files, handles, and object URLs remain controller-local.
  `src/app/projectMediaMatching.ts` is the store-free authority for descriptor
  comparison, saved partial-track reapplication, deterministic ambiguity
  narrowing, and stable asset reconstruction. Active individual Relink and
  accepted folder matches share the dependency-injected transaction in
  `src/app/activeMediaRelinkCoordinator.ts`; `projectController.ts` remains the
  public facade and owns project generations plus staged folder selections.
  The transaction must revalidate that exact controller-local selection before
  `MediaState` takes its object URL. Remembering its handle happens only after
  that transfer, so cancellation or project replacement must never revoke a
  store-owned source.
- Collect-media archives — `src/domain/collectMedia.ts` plans collision-safe
  relative paths, completeness, and a versioned `myrelith-collect-media`
  manifest without touching Save/Save As. `src/app/collectMediaArchive.ts`
  streams copies into a user-authorized folder and refuses path escape,
  occupied destinations, and complete-vs-partial confusion. The incomplete
  marker stays until a validated complete manifest is written.
  `src/app/collectMediaController.ts` preflights included/excluded/offline/
  unresolved items from the current session, then writes a project copy plus
  manifest. Reopen uses `openCollectedProject` / `openLoadedCollectedArchive`
  so collected originals resolve through the existing relink matching without
  the original locations. Directory handles and file bytes stay app-local.
  The UI reads only session summaries and controller facades.

Local effect presets use the exact versioned, bounded data contract in
`domain/effectPresets.ts`. `app/localEffectPresetStorage.ts` owns one IndexedDB
read/write transaction per mutation and closes each connection on completion
or failure. Only transaction completion confirms a write. Valid siblings and
unrecognized raw records survive mutations; a future envelope is read-only.
`effectPresetStore` contains serializable presentation facts only. Presets
capture resolved static effect values, carry no media or trust authority, and
apply through the same atomic clip-attribute operation with fresh identities.
They are independent of project save/recovery and timeline history.

## Folder layout

Clip attribute workflows use `domain/clipAttributes.ts` for atomic candidate
construction and validation. Fresh effect ids reserve all project sequences
and orphan animation targets; copied keys keep local frame offsets while
recomputing source-time intent through each destination map. The app clipboard
is a defensive data snapshot scoped to `documentStore.projectGeneration`.
That generation is session-only, advances on document replacement, and never
enters history or portable files. Dialogs pin project, generation, sequence and
explicit selection; the store commits the complete validated batch once.

```
src/
  domain/      time, schema, operations, selectors      (pure TS)
  state/       document, transport, media, project-session/library stores
  engine/      playback-engine, render bridge
  workers/     protocols/types, render worker
  pipeline/    demux, render, export
  codecs/      realm-local lazy decoder registration and resource policy
  ui/          ProjectLaunch, Toolbar, MediaPool, Preview, Inspector,
               ExportDialog lifecycle owner + stateless export sections
  ui/timeline/ Timeline, Track, ClipView presentation root,
               useClipGestureSession pointer owner, presentation plan/layer,
               Ruler, Playhead
  app/         eager App launcher, lazy EditorShell, module/lifecycle seams,
               project/persistence/controllers, split CSS manifests
  app/styles/  launcher then editor feature styles in binding cascade order
  dev/         explicitly guarded, build-gated benchmark UI/runtime only
```

### Expanded title authoring and retained preview admission (Issue #200 G3)

`domain/titleEditing.ts` owns bounded immutable element edits and geometry;
`domain/titleTemplates.ts` owns data-only capture, explicit canvas fitting and
independent identity remapping. App controllers pin project/generation/sequence,
clip/element selection and playhead, and use the canonical animation planners.
UI controls consume these facades; safe guides and motion samples are ephemeral.
Local template storage publishes summaries only, preserves unknown siblings and
future read-only envelopes, and reports success at IDB transaction completion.

The transport arbiter now has five named document owners: color grading, mask
gesture, animation gesture, mask tracking and title authoring. Title replacement
can release its document while retaining its activation order. Hidden previews
still own data. `retainedEffectPreviewDocuments()` exposes their immutable
references for accounting, without transport reading/writing documentStore.
The app `projectAnimationRetention.ts` facade and actual document-store commit
boundary include all retained previews in the existing 64 MiB title budget;
shared immutable subtrees count once. Every app preview publisher admits its
candidate against these other owners. A rejection never clears project redo.
