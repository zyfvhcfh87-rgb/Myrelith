# Issue #208 — Firefox and Safari portable core

The inventory and Chromium portable workflow are implemented. Chromium remains the advertised target.
Issue: https://github.com/zyfvhcfh87-rgb/Myrelith/issues/208

## Scope

Record live capability facts for a bounded desktop Firefox and Safari 26 path.
Chromium stays the advertised product. There is no WebCodecs polyfill, no
server fallback, and no README support change until a later live gate for the
named engines actually passes.

The inventory lives in `src/dev/issue208/` and is imported only by
`scripts/issue208/compatibility-inventory-gate.html`. Decisions use capability
facts, never a user-agent string.

## What the inventory records

- WebCodecs constructors plus `isConfigSupported` and one-frame native
  encode/decode round trips for AVC, VP9, AV1, HEVC, Opus, and AAC
- Myrelith's existing Mediabunny `canEncode` and `freshEncode` probes for
  Compatibility, Web, Modern, and HEVC
- OffscreenCanvas 2D, `transferControlToOffscreen`, and a module dedicated worker
- AudioContext construct and resume from the Run-inventory gesture
- IndexedDB, Cache Storage, OPFS `getDirectory` / `createWritable`
- File System Access pickers through the existing app owners
- Worker WebGL2
- Plugin srcdoc sandbox, `wasm-unsafe-eval`, opaque origin, and negative
  network/storage/OPFS/DOM probes

Pickers, Recents, live save, folder PNG output, OPFS caches, worker WebGL2, and
plugin isolation stay optional. Missing ones are recorded as disabled, not
polyfilled.

A core `go` means the portable editor envelope is present on that engine: full
WebCodecs constructors, worker decode, OffscreenCanvas transfer, AudioContext,
and at least one honest download profile. It is not permission to advertise
Firefox or Safari.

## How to run

```bash
npm run qa:issue208:inventory -- --channel chromium
npm run qa:issue208:inventory -- --channel firefox
```

Safari 26+ is a macOS manual run of the same HTML. Playwright Linux WebKit is
not Safari and the runner refuses that channel.

Headless Firefox can stall if the runner clicks before the gate module is
Ready, if `AudioContext.resume()` never settles after the click, or if a
native encode probe hangs. The runner waits for Ready. The gate bounds
resume/close, skips round-trips when `isConfigSupported` is false, aborts
stuck encoders, drains a timed-out probe before the next codec starts, and
does not post a transferred OffscreenCanvas into the worker. Those bounds
are for evidence collection. They are not a Firefox product claim.

## Portable workflow and fallback audit

The editor checks API presence without opening a picker, allocating a graphics
context, or requesting storage. Constructor presence cannot prove codec support,
a writable store, or a working worker context. Existing export probes and the
render worker remain authoritative. Production code never imports the dev gate.

- Without the save picker, the Media panel explains that Save downloads a
  portable `.myrelith` file. Save and Save As keep dirty work recoverable and
  leave live save off. The download cannot confirm a write to disk.
- Without remembered file access, Relink uses the original files for the
  current session. A one-time folder input can also reconnect matching files.
- Export explains the memory cost of browser downloads. Direct file output
  and PNG folder output are disabled independently. The PNG selector describes
  the unavailable folder and offers a ZIP download. A saved unavailable
  destination requires an explicit change before export or adding a new job.
- The lens inspector uses the worker's actual report. If manual lens correction
  is unavailable, the user can turn it off and continue editing and grading on
  the CPU. The editor keeps the authored correction until the user changes it.

`src/app/portableCoreFallback.test.ts` covers missing and partial capabilities,
both save commands, and file and folder reconnection without reusable handles.
UI tests exercise partial picker availability, saved destinations, and an
unavailable worker lens renderer.

```bash
npm run qa:issue208:portable -- --channel chromium
npm run qa:issue208:portable -- --channel firefox
npx playwright test tests/browser/portable-core-workflow.spec.ts
```

## Observed on 2026-12-30 (macOS arm64)

- Headless Chromium 151.0.7922.34 passed the portable runner with all three
  pickers masked. The runner recorded a ready VP9 import, split/undo/redo,
  visible preview, advancing audio clock and playhead, a downloaded project
  with unsaved changes, two clips restored from the recovery journal, manual
  relink and a decodable Modern export selected by Auto.
- The separate Chromium spec uses a synthetic VP9/Opus file and real file
  inputs. It splits a clip, downloads the project, leaves for Projects, opens
  that download with the source offline, relinks it and decodes a 1280 × 720
  frame from the downloaded export. The page emitted zero warnings or errors.
  Offline here refers to missing source media.
- The Firefox runner stopped at launch because Playwright's `firefox-1538`
  executable was absent. No Firefox workflow ran. Safari 26+ remains untested
  and needs a manual macOS run. No browser was installed for this check.

The toolbar now describes download-copy saving on both Save actions and in
the reopened-project status when the writable-file picker is unavailable.

## Remaining work

- Verify the live Firefox and macOS Safari 26+ inventory and workflow gates
  before considering any public support change.
- Playwright Firefox in CI and any README/CHANGELOG support edits remain open.
