# Build a signed Myrelith video effect

Copy this directory and run the commands below inside the copy. You need Node.js
20.19.x or 22.12 and later. There is no npm install, compiler or
network step. [The full v1 contract](../../docs/PLUGINS.md) and
[threat model](../../docs/PLUGIN_THREAT_MODEL.md) live in the Myrelith repository.

## 1. Test, build and sign

```sh
node --test starter.test.mjs
node pack-and-sign.mjs
```

The test instantiates [the generated Wasm](source/module.mjs) and checks two
rows, three strength settings, malformed parameters, alpha and nearby memory.
The packer builds the same module, checks Wasm validity, signs the package and
verifies the signature before writing **posterize.myrelith-plugin** in the
current directory. It prints the signer fingerprint and archive SHA-256.
Existing files are never overwritten. Use `--out another.myrelith-plugin` to
choose a new path.

The default key is **disposable**. Each run generates a fresh Ed25519 key in
memory and writes only the signed archive. To retain identity across versions,
supply your own unencrypted Ed25519 private PEM, stored outside the source
tree with access restricted to you.

```sh
node pack-and-sign.mjs --key ../private/author.pem --out posterize-1.0.0.myrelith-plugin
```

Keep a secure backup of that key. Never send or commit it. The same key and
inputs give byte-identical output. A signer change requires a new trust
decision and can conflict with an existing installation of the same ID.

## 2. Verify and install locally

1. Open a project in Myrelith in Chromium. Choose **Plugins → Inspect package…**
   and select the archive. Inspection verifies the ZIP, manifest, hashes,
   Ed25519 signature and compatibility before installation.
2. Compare **Signer fingerprint** to the CLI's **Signer** line. The separate
   **Package digest** uses the contract's framed message and signature.
   The CLI's archive hash covers the entire ZIP and will differ.
3. For your own reviewed build, select **Trust this signer for
   com.example.posterize** and **Video frame pixels**, then **Install plugin**.
   A valid signature ties bytes to a key. You still decide whether to trust the
   code with your frames.
4. Select one video clip, open **Effects → Browse effects…**, keep **Append**,
   and choose **Add plugin Posterize**. Change **Strength** under
   **Plugin parameters** in the Inspector.
   Soft keeps 16 levels per RGB channel, Bold keeps four, and Off leaves the
   image alone. For example, RGBA `[31,65,255,33]` becomes `[16,64,240,33]`
   on Soft and `[0,64,192,33]` on Bold.
5. Check a short preview and export. The worker applies additional binary
   policy checks before execution. An unavailable stage can be bypassed with
   a visible warning in preview and blocks export by default. Projects store
   effect descriptors only. Install and approve the package on each browser
   profile that needs it.

From a Myrelith checkout with dependencies installed, run the integration test
from the repository root. It builds the in-tree starter in a temporary directory
and exercises the production verifier, policy parser and parameter serializer.

```sh
npm test -- src/test/plugins/pluginStarterPackage.test.ts
```

On Node 26, prefix the command with `NODE_OPTIONS=--no-experimental-webstorage`
when running the complete suite.

## 3. Make the effect yours

- Change the reverse-DNS ID, names and semantic version in [manifest.json](manifest.json).
  Keep the contribution ID stable for saved projects. The sample's type is
  `plugin:com.example.posterize/posterize`. The contribution's `entrypoint`
  must name a unique render export. The host supplies number, boolean and enum
  controls. The required permission is `myrelith.effect.video-frame.rgba8` v1.
- Edit `posterize(offset)` in [source/module.mjs](source/module.mjs). To try
  eight levels instead of four, change the Bold mask from `0xc0` to `0xe0`.
  Update the expected RGB values in [starter.test.mjs](starter.test.mjs),
  rerun the test, bump the version and sign again with the same key.
- To use a module from another toolchain, pass both input paths explicitly.
  The manifest's `runtime.entry` is the path **inside** the ZIP. CLI paths are
  relative to your working directory. With no overrides, the packer uses its
  adjacent manifest and source.

```sh
node pack-and-sign.mjs --manifest ./manifest.json --wasm ./build/effect.wasm \
  --key ../private/author.pem --out my-effect.myrelith-plugin
```

The JavaScript emitter is build-time code. Only Wasm runs as the effect.
The standalone test targets the included emitter. Adapt it to read your own
bytes if you replace that source. The packer checks framing and Wasm syntax.
Myrelith remains the authority for manifest semantics and worker policy.

## ABI v1 at a glance

Import only non-shared `myrelith.memory`. Both import limits and the host's
initial/maximum must equal `runtime.memoryMaximumPages` (258–1,025).
One page is 65,536 bytes.

| Pages | Start | Use |
| --- | --- | --- |
| 0–127 | `0x00000000` | Passive data materialized during a call |
| 128–255 | `0x00800000` | Private stack and heap |
| 256 | `0x01000000` | Host parameters, read only during rendering |
| 257 onward | `0x01010000` | Host frame, modified in place |

Export a function taking ten `i32` arguments and returning one `i32`.

```text
render(pixels, width, height, stride, frameLow, frameHigh,
       fpsNumerator, fpsDenominator, parameters, parameterByteLength) -> status
```

- The host sends straight (unassociated) RGBA8 in nonlinear sRGB, D65,
  Rec.709 primaries, after crop/transform and before clip opacity and blending.
  Stride is exactly `width * 4`. Touch only `stride * height` frame bytes.
  Capacity is `(pages - 257) * 16384` pixels, 12,582,912 in this example.
- The global timeline frame is `u32(frameLow) + 2^32 * u32(frameHigh)`.
  Use the supplied rational rate. Preview may reuse an instance and every
  export attempt starts fresh. Avoid relying on prior calls.
- Read exactly the supplied parameter length, up to 64 KiB. The host resolves
  defaults and animation, then writes one flat RFC 8785 JCS UTF-8 object with
  every declared key, no BOM, whitespace, terminator or extra fields.
  For example, Bold receives `{"strength":"bold"}`. The starter matches complete enum records.
  Extend the parser when changing the schema. Numeric step describes the UI
  and never quantizes animated values.
- Return `0` on success, `1` for identity or another code on failure. This
  example returns `2` for a malformed record before writing any pixels.
- Empty migration lists select `myrelith-wasm-render-general-v1`. Declaring
  any migration switches the **whole module** to
  `myrelith-wasm-migration-integer-v1`, excluding floats, SIMD and table growth.
  Avoid start sections, active data, extra imports, WASI, threads, shared
  memory and relaxed SIMD. Use canonical instruction encodings and stay
  within the [parser budgets](../../docs/PLUGINS.md#offline-package-format).

## Signed bytes

[pack-and-sign.mjs](pack-and-sign.mjs) writes a stored ZIP of at most 32 MiB
with exactly three files. The two JSON entries each have a 64 KiB limit.

1. Canonicalize the manifest, preserving array order and sorting object keys
   by UTF-16 code unit. Encode as UTF-8 without a BOM or trailing newline.
2. Hash those exact `manifest.json` bytes and the Wasm bytes with SHA-256.
   Record each path, byte length and lowercase hex digest in ASCII path order.
3. Build the [v1 envelope](../../docs/PLUGINS.md#signature-envelope) with
   `format`, `formatVersion`, `algorithm`, `entries`, the raw 32-byte public key
   in unpadded base64url and its `sha256:`-prefixed lowercase hex fingerprint.
   Sign that object's JCS bytes with Ed25519. Add the unpadded base64url
   signature and serialize again as `signature.json`. This file never hashes
   itself. The ZIP contains no key file, source code or directory entries.
