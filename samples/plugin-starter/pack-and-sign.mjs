import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { buildModule } from './source/module.mjs'

// RFC 8785 for JSON data. Sort keys by UTF-16 code unit, never by locale.
// Serialize directly: JS would reorder integer-like keys on a rebuilt object.
function canonical(value) {
  if (typeof value === 'string' && !value.isWellFormed()) throw new Error('Unpaired surrogate')
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite number')
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return '{' + Object.keys(value).sort().map(key => (
    canonical(key) + ':' + canonical(value[key])
  )).join(',') + '}'
}

const jcs = value => Buffer.from(canonical(value))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function readManifest(path) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
  const manifest = JSON.parse(text)
  // JSON.parse collapses duplicate names. Every colon outside a JSON string
  // represents exactly one member, so any lost member is a duplicate.
  const countMembers = json => json.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1
  const bytes = jcs(manifest)
  if (countMembers(text) !== countMembers(bytes.toString())) throw new Error('Duplicate JSON member')
  if (bytes.length > 65536) throw new Error('Manifest exceeds 64 KiB')
  const entry = manifest.runtime?.entry
  if (typeof entry !== 'string' || entry.length > 240 || !entry.endsWith('.wasm')
    || entry.split('/').some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) {
    throw new Error('Expected a relative ASCII runtime.entry ending in .wasm')
  }
  return { bytes, entry }
}

// Keep the kit usable on Node 20, including versions without zlib.crc32.
function crc32(bytes) {
  let crc = 0xffff_ffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb8_8320 : 0)
  }
  return (crc ^ 0xffff_ffff) >>> 0
}

// Stored ZIP with matching CRCs, lengths and local offsets. Zero timestamps,
// no directory records, extras, compression, descriptors or comments.
function storedZip(files) {
  const locals = [], directory = []
  let offset = 0
  for (const { path, bytes } of files) {
    const name = Buffer.from(path)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc32(bytes), 14)
    local.writeUInt32LE(bytes.length, 18)
    local.writeUInt32LE(bytes.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, bytes)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    local.copy(central, 6, 4) // version needed through extra-field length
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    offset += local.length + name.length + bytes.length
  }
  const index = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(index.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, index, end])
}

const { values } = parseArgs({ options: {
  manifest: { type: 'string' },
  wasm: { type: 'string' },
  key: { type: 'string' },
  out: { type: 'string', default: 'posterize.myrelith-plugin' },
} })
const manifest = readManifest(values.manifest ?? new URL('manifest.json', import.meta.url))
const wasm = values.wasm === undefined ? buildModule() : readFileSync(values.wasm)
if (wasm.length > 32 * 1024 * 1024 || !WebAssembly.validate(wasm)) {
  throw new Error('Expected a valid Wasm module within 32 MiB')
}
const files = [
  { path: 'manifest.json', bytes: manifest.bytes },
  { path: manifest.entry, bytes: wasm },
].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))

const privateKey = values.key === undefined
  ? generateKeyPairSync('ed25519').privateKey
  : createPrivateKey(readFileSync(values.key))
if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 private key')
const publicKey = createPublicKey(privateKey)
const raw = publicKey.export({ format: 'jwk' }).x
const payload = {
  format: 'myrelith-plugin-signature',
  formatVersion: 1,
  algorithm: 'Ed25519',
  publicKey: raw,
  fingerprint: 'sha256:' + sha256(Buffer.from(raw, 'base64url')),
  entries: files.map(({ path, bytes }) => ({ path, length: bytes.length, sha256: sha256(bytes) })),
}
const message = jcs(payload)
const signature = sign(null, message, privateKey)
if (!verify(null, message, publicKey, signature)) throw new Error('Signature verification failed')
const envelope = jcs({ ...payload, signature: signature.toString('base64url') })
const archive = storedZip([...files, { path: 'signature.json', bytes: envelope }])
if (archive.length > 32 * 1024 * 1024) throw new Error('Archive exceeds 32 MiB')
writeFileSync(values.out, archive, { flag: 'wx' })
console.log('Package', values.out)
console.log('Signer', payload.fingerprint)
console.log('Archive SHA-256', sha256(archive))
