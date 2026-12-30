// Run after npm run build with node --test scripts/pwa-build.test.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const dist = new URL('../dist/', import.meta.url)
const source = readFileSync(new URL('sw.js', dist), 'utf8')
const location = new URL('https://myrelith.test/')
const speech = readFileSync(new URL('../src/domain/speechModel.ts', import.meta.url), 'utf8')
const model = speech.match(/SPEECH_CACHE_PREFIX = '([^']+)'/)[1] + '00000000-0000-0000-0000-000000000000'
const registry = speech.match(/SPEECH_REGISTRY = '([^']+)'/)[1]

function worker() {
  const handlers = {}
  let name
  let files
  let skipped = false
  const deleted = []
  const old = 'myrelith-pwa-' + '0'.repeat(64)
  const caches = {
    open(key) {
      name = key
      return Promise.resolve({ addAll(requests) { files = Array.from(requests) } })
    },
    keys: async () => [name, old, model, registry, 'other-app'],
    delete: async (key) => deleted.push(key),
    match: async (path, options) => {
      assert.equal(options.cacheName, name)
      assert.equal(options.ignoreVary, true)
      return path
    },
  }
  const self = {
    location,
    addEventListener(type, handler) { handlers[type] = handler },
    clients: { claim() {} },
    skipWaiting() { skipped = true },
  }
  class LocalRequest extends Request {
    constructor(url, options) { super(new URL(url, location), options) }
  }
  runInNewContext(source, {
    self, caches, Request: LocalRequest, URL, Response,
    fetch: async () => { throw new Error('Offline') },
  })
  function dispatch(type, data) {
    let result
    const capture = (promise) => { result = promise }
    handlers[type]({ ...data, waitUntil: capture, respondWith: capture })
    return result
  }
  return { dispatch, deleted, old, snapshot: () => ({ name, files, skipped }) }
}

test('the built shell includes the manifest, icons, lazy modules, workers and local speech runtime', async () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.webmanifest', dist), 'utf8'))
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.match(readFileSync(new URL('index.html', dist), 'utf8'), /rel="manifest" href="\/manifest.webmanifest"/)
  const { dispatch, snapshot } = worker()
  await dispatch('install')
  const { files, name, skipped } = snapshot()
  assert.match(name, /^myrelith-pwa-[a-f0-9]{64}$/)
  assert.equal(skipped, false)
  const expected = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !['sw.js', '_headers'].includes(entry.name))
    .map((entry) => relative(fileURLToPath(dist), join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort()
  assert.ok(expected.some((file) => file.endsWith('.wasm')))
  assert.ok(expected.some((file) => file.includes('.worker-')))
  assert.deepEqual(files.map((file) => file.url), expected.map((file) =>
    new URL(file.replace(/(^|\/)index\.html$/, '$1'), location).href))
  for (const [index, path] of expected.entries()) {
    const hash = createHash('sha256').update(readFileSync(new URL(path, dist))).digest('base64')
    assert.equal(files[index].integrity, 'sha256-' + hash, path)
    assert.equal(files[index].redirect, 'error')
  }
  for (const icon of manifest.icons) assert.ok(files.some((file) => new URL(file.url).pathname === icon.src))
})

test('only explicit updates skip waiting and activation preserves both speech caches', async () => {
  const { dispatch, deleted, old, snapshot } = worker()
  await dispatch('install')
  await dispatch('message', { data: { type: 'OTHER' } })
  assert.equal(snapshot().skipped, false)
  await dispatch('message', { data: { type: 'SKIP_WAITING' } })
  assert.equal(snapshot().skipped, true)
  await dispatch('activate')
  assert.deepEqual(deleted, [old])
})

test('offline navigation and exact static paths work without intercepting media or model requests', async () => {
  const { dispatch } = worker()
  await dispatch('install')
  const request = (url, options) => dispatch('fetch', {
    request: { url: new URL(url, location).href, method: 'GET', headers: new Headers(), ...options },
  })
  assert.equal(await request('/?project=private', { mode: 'navigate' }), '/')
  assert.equal(await request('/privacy/', { mode: 'navigate' }), '/privacy/')
  assert.equal(await request('/favicon.png'), '/favicon.png')
  for (const path of ['blob:https://myrelith.test/foo', 'data:,test', 'https://huggingface.co/favicon.png',
    '/assets/private.mp4', '/favicon.png?private', '/speech-model-registry-v1']) {
    assert.equal(request(path), undefined)
  }
  assert.equal(request('/favicon.png', { method: 'POST' }), undefined)
  assert.equal(request('/favicon.png', { headers: new Headers({ Range: 'bytes=0-5' }) }), undefined)
})
