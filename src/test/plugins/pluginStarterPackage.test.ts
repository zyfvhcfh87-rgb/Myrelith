import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { verifyPluginPackageArchive } from '../../app/pluginPackage'
import { PLUGIN_MANIFEST_LIMITS } from '../../domain/pluginManifest'
import { canonicalPluginVideoEffectParameterJson } from '../../domain/pluginVideoEffectStagePlan'
import { selectPluginWasmProfile } from '../../domain/pluginWasmPolicy'
import { parsePluginWasmModule } from '../../workers/plugin-wasm/moduleParser'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../samples/plugin-starter')
const packer = join(root, 'pack-and-sign.mjs')

test('the standalone author test passes without the editor or npm dependencies', () => {
  execFileSync(process.execPath, ['--test', join(root, 'starter.test.mjs')])
})

test('the CLI package passes production signature, manifest and Wasm checks and renders host parameters', async ({ onTestFinished }) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myrelith-starter-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const output = execFileSync(process.execPath, [packer], { cwd, encoding: 'utf8' })
  expect(readdirSync(cwd)).toEqual(['posterize.myrelith-plugin'])
  const archive = readFileSync(join(cwd, 'posterize.myrelith-plugin'))
  const verified = await verifyPluginPackageArchive(new Uint8Array(archive))
  expect(output).toContain(verified.signerFingerprint)
  expect(verified.compatibility.status).toBe('compatible')
  const { runtime, contributions } = verified.manifest
  expect(contributions).toHaveLength(1)
  const [{ entrypoint, parameters, migrations }] = contributions
  expect(migrations).toEqual([])
  expect(parameters).toMatchObject([{ key: 'strength', kind: 'enum', default: 'soft' }])
  const policy = selectPluginWasmProfile(verified.manifest)
  expect(policy.profileId).toBe('myrelith-wasm-render-general-v1')
  const pages = runtime.memoryMaximumPages
  const facts = parsePluginWasmModule(verified.moduleBytes, {
    policy, memoryMaximumPages: pages, renderEntrypoints: [entrypoint], migrationEntrypoints: [],
  })
  expect(facts.importedMemory).toEqual({ minimumPages: pages, maximumPages: pages })
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages })
  const { instance } = await WebAssembly.instantiate(new Uint8Array(verified.moduleBytes), { myrelith: { memory } })
  const render = instance.exports[entrypoint]
  if (typeof render !== 'function') throw new Error('Missing render function')
  const { parameterRegionOffsetBytes: params, pixelRegionOffsetBytes: pixels } = PLUGIN_MANIFEST_LIMITS
  const bytes = new Uint8Array(memory.buffer)
  const record = canonicalPluginVideoEffectParameterJson({ strength: parameters[0].default })
  const encoded = new TextEncoder().encode(record)
  bytes.set(encoded, params)
  bytes.set([31, 65, 255, 33], pixels)
  expect(render(pixels, 1, 1, 4, 0, 0, 30, 1, params, encoded.length)).toBe(0)
  expect([...bytes.slice(pixels, pixels + 4)]).toEqual([16, 64, 240, 33])
})

test('reuses a PEM key and signs external modules in ASCII path order without overwriting files', async ({ onTestFinished }) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myrelith-signing-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync(process.execPath, [packer], { cwd })
  const verified = await verifyPluginPackageArchive(new Uint8Array(readFileSync(join(cwd, 'posterize.myrelith-plugin'))))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(join(cwd, 'key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  writeFileSync(join(cwd, 'input.wasm'), verified.moduleBytes)
  const manifest = { ...verified.manifest, runtime: { ...verified.manifest.runtime, entry: 'a.wasm' } }
  writeFileSync(join(cwd, 'custom.json'), JSON.stringify(manifest))
  const args = [packer, '--key', 'key.pem', '--manifest', 'custom.json', '--wasm', 'input.wasm']
  for (const name of ['one', 'two']) {
    execFileSync(process.execPath, [...args, '--out', name], { cwd })
  }
  const first = readFileSync(join(cwd, 'one'))
  expect(first.equals(readFileSync(join(cwd, 'two')))).toBe(true)
  const custom = await verifyPluginPackageArchive(new Uint8Array(first))
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
  expect(custom.signerFingerprint).toBe('sha256:' + createHash('sha256').update(raw).digest('hex'))
  expect(custom.modulePath).toBe('a.wasm')
  expect(spawnSync(process.execPath, [...args, '--out', 'key.pem'], { cwd }).status).not.toBe(0)
  expect(readFileSync(join(cwd, 'key.pem'), 'utf8')).toBe(privateKey.export({ type: 'pkcs8', format: 'pem' }))
})
