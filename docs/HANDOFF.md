# Myrelith — Session Handoff

Read [ARCHITECTURE.md](../ARCHITECTURE.md) before editing. The
[MVP build record](PLAN.md) covers the completed phase gates. Choose post-MVP
work from an explicitly selected issue or the open items below.

**Need an older decision, file map or test result?** The
[complete previous handoff](HANDOFF_ARCHIVE.md) preserves every entry through
the September cleanup, including superseded instructions and intermediate
failures. Use the current source for live paths and version numbers.

## Current status

Myrelith is a local, browser-native video editor. Chromium is the supported
target. Projects use `.myrelith` files, portable format **8** and timeline
schema **25**. See [projectTypes.ts](../src/domain/projectFile/projectTypes.ts).
Keep legacy Webcut reads, preference fallbacks and existing IndexedDB names
working. Recents, grants and recovery are origin-local. Moving to a new origin
requires portable files and renewed media access.

The editor supports linked A/V edits, multiple and nested sequences, multicam,
proxies, source and program monitors, keyframes, titles, captions, grading,
audio mixing, local capture, signed video effects and queued exports.
[CHANGELOG.md](../CHANGELOG.md) covers releases. Research gates alone never
expand public codec or browser support.

### Where to start in src/

| Area | Entry points |
| --- | --- |
| Pure timeline data, edits and plans | `domain/schema.ts`, `domain/operations.ts`, `domain/videoCompositionPlan.ts`, `domain/audioMixPlan.ts` |
| Durable edits and transient state | `state/documentStore.ts`, `state/transportStore.ts`, `state/mediaStore.ts` |
| Launcher and lazy editor | `app/App.tsx`, `app/EditorShell.tsx`, `app/editorRuntimeLifecycle.ts` |
| Open, save, recovery and imports | `app/projectController.ts`, `app/projectPersistenceController.ts`, `app/mediaImportController.ts` |
| Timeline input | `ui/timeline/useClipGestureSession.ts`, `domain/timelineSnapping.ts` |
| Preview | `app/previewController.ts`, `engine/render-bridge.ts`, `workers/render.worker.ts`, `workers/video-source.ts`, `pipeline/render.ts` |
| Export | `app/exportController.ts`, `app/renderQueueController.ts`, `pipeline/export-mediabunny.ts` |
| Plugins | [Author starter](../samples/plugin-starter/README.md), [contract](PLUGINS.md), [threat model](PLUGIN_THREAT_MODEL.md) |
| Module boundaries and browser gates | `test/architecture.test.ts`, [browser specs](../tests/browser/) |

## Latest milestones

- **Cleanup, September 29.** The launcher defers editor teardown registration
  and media inspection. Initial JS fell from 1,774 to 840 kB raw and 489 to
  238 kB gzip. Keep the architecture test guarding both edges. Preview decodes
  through Mediabunny sinks. The old chunk-batch decoder and frame cache are gone.
  Shared utilities live in `domain/{errors,guards,numeric,bytes,fileNames}.ts`.
  History admission, transition lookup, audio processing and panel subscriptions
  were optimized. See the [full measurements and fixes](HANDOFF_ARCHIVE.md#codebase-cleanup-and-optimization-2026-09-29).
- **Local capture.** [Record](ISSUE_209_PLAN.md) covers voiceover, camera and
  screen capture. Workers own recoverable WAV and fragmented MP4 drafts in
  OPFS. Recovery requires an explicit import or delete decision.
- **Delivery.** [Render jobs](ISSUE_203_PLAN.md) serialize attempts behind a
  Web Lock and retain metadata in IndexedDB. Range exports use absolute source
  frames, zero-based output timestamps and audio pre-roll. [Other products](ISSUE_204_PLAN.md)
  include PNG sequences, WAV, capability-tested compressed audio and alpha
  WebM, plus chapter sidecars. [OTIO JSON](OTIO_INTERCHANGE.md) supports a
  bounded subset with loss review and offline relinking.
- **Research.** [Codec evidence](ISSUE_207_PLAN.md) and the [Firefox/Safari
  inventory](ISSUE_208_PLAN.md) document measured capabilities and gaps.
  Safari still needs a manual macOS pass. No unrestricted FFmpeg fallback.

## Milestone 9 integration (2026-09-09)

[Masks](ISSUE_198_PLAN.md) use held path keys and optional tracking.
[Animation](ISSUE_199_PLAN.md) shares its timing workspace with [titles](ISSUE_200_PLAN.md).
[Captions](ISSUE_201_PLAN.md) support SRT/VTT and bounded ASS interchange.
Optional English/French transcription requires local model installation,
one 1–300 second source window and explicit review. Untimed text needs manual
timing or exclusion. A warm app can transcribe offline, reopening can require
a connection. [HDR research](ISSUE_202_PLAN.md) did not qualify 10-bit/HDR.

See [integration evidence and limitations](HANDOFF_ARCHIVE.md#milestone-9-integration-2026-09-09),
[speech acceptance](evidence/issue201/PRODUCT_ACCEPTANCE.md) and
[staged keyboard coverage](evidence/issue200/keyboard-results.md). The native
Mac font popup remains unverified in headless Chromium.

## Invariants that must survive refactors

1. Use integer frames, rational rates and half-open ranges. Convert to seconds
   at codec and clock boundaries. Audio drives playback. Derive video from it.
2. Close each VideoFrame, AudioData, AudioSample and ImageBitmap in a finally
   block or immediately after use. A bounded cache has one owner that closes
   on replacement, eviction and shutdown. Keep live resources out of stores.
3. Rejected domain edits return the same document reference and add no history.
   Gestures write temporary transport state and commit once on pointerup.
4. UI reads state and calls app facades. Keep domain pure and worker-safe.
   The app composes runtime owners. See [architecture tests](../src/test/architecture.test.ts).
5. Match async replies to the live request and generation. Release stale
   results too. Project replacement drains the previous session.
6. Keep playhead updates isolated. See `timeline.test.tsx`, `clipdrag.test.tsx`
   and `panelRenderIsolation.test.tsx` before widening any subscription.
7. Project files retain plugin descriptors only. Verify packages offline,
   require explicit trust and grants, and parse Wasm policy inside the candidate
   worker before compilation. Every export attempt gets a fresh instance.

## Hard-won browser lessons

- **Check observable work in Chromium.** jsdom misses absent SharedArrayBuffer,
  decoder pool exhaustion and real drag/drop. A VideoDecoder reset leaves it
  unconfigured. Reconfigure before decoding. Fakes need realistic queue, reset
  and flush behavior. Retaining frames can stall the hardware decoder.
- **Keep sequential decode alive.** A CanvasSink getCanvas call can create a
  fresh iterator and decoder. Use one canvasesAtTimestamps iterator per asset
  for sequential export. Verify this again when changing Mediabunny.
- **Route input using live state.** A keypress and pointerdown can land in the
  same tick. Read getState() at dispatch, track the gesture in a session ref
  and tolerate failed pointer capture. Use explicit Apply for seam durations
  so clicking Remove cannot commit a dirty input on blur.
- **Crossfades need genuine handles.** Use exact media bounds and explain
  unavailable transitions. Keep valid seams across edits and rebind the
  outgoing seam on split. Composite both weighted premultiplied legs in one
  isolated group before applying source-over, or the middle darkens.
- **Preserve audio phase.** Derive fade gain from the whole envelope at the
  absolute sample. Carry one signed source-minus-timeline phase across NTSC
  splits and trims. AAC encoder padding can extend past the intended end.
  Recheck final packet duration and callback ordering on codec upgrades.
- **Capture clocks differ.** Chromium 151 used tick time for video and page
  time for audio. Transfer processor streams to workers and keep track ownership
  on the page. Headless tab audio and Playwright visibility are unreliable for
  lifecycle tests. See [capture evidence](evidence/issue209/).
- [Original debugging notes](HANDOFF_ARCHIVE.md#hard-won-lessons-do-not-relearn-these)
  include reproductions, sample counts and version-specific caveats.

## Dev/test toolbox

- Run `npm ci`, then `npm run dev` (default port 5173, override with `PORT`).
  Development exposes `window.__stores` for inspecting state. Worker HMR can
  reload the page and clear fixtures. Importing another copy of Mediabunny
  can cause duplicate registration. See the [fixture recipes](HANDOFF_ARCHIVE.md#devtest-toolbox).
- Run `npm test`, then `npm run build` (TypeScript and Vite), `npm run lint`
  and `git diff --check`. Focus with `npm test -- path/to/file.test.ts`.
  On Node 26 use `NODE_OPTIONS=--no-experimental-webstorage npm test` so
  Node localStorage cannot hide jsdom storage in plugin startup tests.
  TypeScript's erasableSyntaxOnly forbids constructor parameter properties.
- Install Chromium once with `npx playwright install chromium`. The
  `npm run test:browser` suite starts isolated Vite on port 41732.
  Warm first-launch dependency optimization before diagnosing browser flakes.
  The cleanup baseline recorded 19 failures, including absent
  `.tmp/issue200-baseline`, stale schema assumptions and setup overflow.
  See [the recorded run](HANDOFF_ARCHIVE.md#codebase-cleanup-and-optimization-2026-09-29).
- Use `npm run qa:issue18:fixtures` and `npm run qa:issue19:fixtures` for
  image and codec matrices. Run `npm run qa:issue195:check` and
  `npm run qa:issue207:check` for the multicam and codec contracts.
  The corresponding research commands run separate measurements.
- [Design QA](archive/design-qa.md) and the [audio automation brief](archive/issue-189-audio-automation-mixer-and-essential-effects.md)
  are historical records. The [Issue #200 archive index](evidence/issue200/failure-archives.md)
  lists the retained reports, digests and raw recovery instructions.

## Open items for owner review

These are follow-ups from the [cleanup review](HANDOFF_ARCHIVE.md#codebase-cleanup-and-optimization-2026-09-29).
Confirm scope and reproduce on the current branch before changing behavior.

- Roll edits reject offline seams because they read connected assets. Lift
  and extract reject a locked partner anywhere on the track.
- Playback holds the lower sample while export interpolates when rates differ.
  The inline export block's Review bypass action drops focus.
- Profile per-frame reads of unfrozen titles, O(T·C) seam checks and full
  caption validation on each commit. Review the unused `openAsset` rate and
  test-only single-key animation operations.
- Physical camera lip sync and whole-screen/window capture still need suitable
  hardware or OS permission. Keep the [recorded qualifications](ISSUE_209_PLAN.md).
- Inspector decimal separators follow locale. Revisit only on actual badInput
  reports. Invalid serialized seams lack a cleanup marker. Matching source FPS
  after insertion would require an explicit retime operation across the project.

## Working agreements

- Follow each change through the modules it needs. Respect the dependency
  boundaries, verify each phase, and browser-check observable behavior.
- Keep browser QA muted with `--mute-audio`, including independent research
  and lifecycle runs. Use silent scheduling fixtures and inspect audio data
  without speaker output. Avoid synthetic audible test tones.
- Use the in-app browser for visual checks and headless automation for tests.
  Visible native lifecycle checks are explicit exceptions.
- Commit as Aryel via a message file and `git commit -F`. Include
  `Co-authored-by: Codex <codex@openai.com>` for Codex-assisted changes.
  On Windows preserve UTF-8 when editing and avoid PowerShell 5.1 text pipelines.
- Keep user summaries short and plain. Report failed attempts and unresolved
  gaps honestly. Keep the detailed evidence in commits and linked records.
