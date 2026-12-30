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

function storage() {
  const records = new Map([model, registry, 'other-app'].map((name) => [name, new Map()]))
  const deleted = []
  return {
    records, deleted,
    async open(key) {
      if (!records.has(key)) records.set(key, new Map())
      const entries = records.get(key)
      return {
        async put(path, response) { entries.set(path, response) },
        async addAll(requests) {
          for (const request of requests) entries.set(new URL(request.url).pathname, request)
        },
      }
    },
    keys: async () => [...records.keys()],
    async delete(key) { deleted.push(key); return records.delete(key) },
    async match(path, { cacheName, ignoreVary }) {
      assert.equal(ignoreVary, true)
      const entry = records.get(cacheName)?.get(path)
      if (entry instanceof Response) return entry.clone()
      return entry && new Response(entry.integrity)
    },
  }
}

function worker(script = source, caches = storage(), network = async () => { throw new Error('Offline') }) {
  const handlers = {}
  let skipped = false
  const name = 'myrelith-pwa-' + script.match(/cacheName = prefix \+ '([a-f0-9]{64})'/)[1]
  const self = {
    location,
    addEventListener(type, handler) { handlers[type] = handler },
    clients: { claim() {} },
    skipWaiting() { skipped = true },
  }
  class LocalRequest extends Request {
    constructor(url, options) { super(new URL(url, location), options) }
  }
  runInNewContext(script, {
    self, caches, Request: LocalRequest, URL, Response,
    fetch: network,
  })
  function dispatch(type, data) {
    let result
    const capture = (promise) => { result = promise }
    handlers[type]({ ...data, waitUntil: capture, respondWith: capture })
    return result
  }
  const request = (url, options) => dispatch('fetch', {
    request: { url: new URL(url, location).href, method: 'GET', headers: new Headers(), ...options },
  })
  return { dispatch, request, name, snapshot: () => ({
    name, files: [...(caches.records.get(name)?.values() ?? [])], skipped,
  }) }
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
  const caches = storage()
  const { dispatch, snapshot } = worker(source, caches)
  await dispatch('install')
  await dispatch('message', { data: { type: 'OTHER' } })
  assert.equal(snapshot().skipped, false)
  await dispatch('message', { data: { type: 'SKIP_WAITING' } })
  assert.equal(snapshot().skipped, true)
  await dispatch('activate')
  assert.deepEqual(caches.deleted, [])
  for (const name of [model, registry, 'other-app']) assert.ok(caches.records.has(name))
})

test('offline navigation and exact static paths work without intercepting media or model requests', async () => {
  const { dispatch, request, snapshot } = worker()
  await dispatch('install')
  const integrity = (path) => snapshot().files.find((entry) => new URL(entry.url).pathname === path).integrity
  assert.equal(await (await request('/?project=private', { mode: 'navigate' })).text(), integrity('/'))
  for (const page of ['privacy', 'licenses']) {
    for (const suffix of ['', '/', '/index.html']) {
      const response = await request('/' + page + suffix, { mode: 'navigate' })
      assert.equal(await response.text(), integrity('/' + page + '/'))
    }
  }
  assert.equal(await (await request('/favicon.png')).text(), integrity('/favicon.png'))
  await assert.rejects(request('/assets/missing-12345678.js'), /Offline/)
  for (const path of ['blob:https://myrelith.test/foo', 'data:,test', 'https://huggingface.co/favicon.png',
    '/assets/private.mp4', '/favicon.png?private', '/speech-model-registry-v1']) {
    assert.equal(request(path), undefined)
  }
  assert.equal(request('/favicon.png', { method: 'POST' }), undefined)
  assert.equal(request('/favicon.png', { headers: new Headers({ Range: 'bytes=0-5' }) }), undefined)
})

// Simulate two releases with distinct HTML and immutable lazy chunks, sharing
// only CacheStorage. A fresh worker instance models a browser worker restart.
function build(version) {
  const paths = ['/', ...['ExportDialog', 'SettingsStorageDialog'].map(
    (module) => `/assets/${module}-${version.repeat(8)}.js`,
  )]
  const entries = Object.fromEntries(paths.map((path) => [
    path, 'sha256-' + createHash('sha256').update(version + path).digest('base64'),
  ]))
  const script = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
    .replace('__BUILD_HASH__', version.repeat(64))
    .replace('/* precache */ {}', JSON.stringify(entries))
  return { script, entries, paths }
}

test('online navigation while a new build waits serves the installed shell and lazy chunks', async () => {
  const caches = storage()
  const a = build('a'), b = build('b')
  const active = worker(a.script, caches, async () => new Response(b.entries['/']))
  await active.dispatch('install')
  await active.dispatch('activate')
  await worker(b.script, caches).dispatch('install')
  for (const path of ['/', '/index.html', '/?project=reopen']) {
    assert.equal(await (await active.request(path, { mode: 'navigate' })).text(), a.entries['/'])
  }
  for (const path of a.paths.slice(1)) assert.equal(await (await active.request(path)).text(), a.entries[path])
})

test('after activation both tabs can lazy-load offline and only two activated releases survive', async () => {
  const caches = storage()
  const a = build('a'), b = build('b'), c = build('c')
  const old = worker(a.script, caches)
  await old.dispatch('install')
  await old.dispatch('activate')
  const waiting = worker(b.script, caches)
  await waiting.dispatch('install')
  await waiting.dispatch('message', { data: { type: 'SKIP_WAITING' } })
  await waiting.dispatch('activate')
  const active = worker(b.script, caches)
  assert.equal(await (await active.request('/', { mode: 'navigate' })).text(), b.entries['/'])
  for (const build of [a, b]) {
    for (const path of build.paths.slice(1)) {
      assert.equal(await (await active.request(path)).text(), build.entries[path])
    }
  }
  // An installed release superseded before activation must not displace B.
  const skipped = worker(build('d').script, caches)
  await skipped.dispatch('install')
  const next = worker(c.script, caches)
  await next.dispatch('install')
  await next.dispatch('activate')
  assert.deepEqual(caches.deleted, [old.name, skipped.name])
  await assert.rejects(next.request(a.paths[1]), /Offline/)
  assert.equal(await (await next.request(b.paths[1])).text(), b.entries[b.paths[1]])
})

test('first upgrade from legacy caches preserves active legacy build even when a waiting release existed', async () => {
  const caches = storage()
  const a = build('a'), b = build('b'), c = build('c'), d = build('d')
  // Simulate legacy A (active) + waiting B (installed) with no activation metadata yet.
  await worker(a.script, caches).dispatch('install')
  await worker(b.script, caches).dispatch('install')
  const firstTracked = worker(c.script, caches)
  await firstTracked.dispatch('install')
  await firstTracked.dispatch('activate')
  assert.deepEqual(caches.deleted, [])
  assert.equal(await (await firstTracked.request(a.paths[1])).text(), a.entries[a.paths[1]])
  assert.equal(await (await firstTracked.request(b.paths[1])).text(), b.entries[b.paths[1]])
  // The next tracked activation has reliable active=C lineage and prunes legacy A and B.
  const nextTracked = worker(d.script, caches)
  await nextTracked.dispatch('install')
  await nextTracked.dispatch('activate')
  assert.deepEqual(caches.deleted.sort(), [
    'myrelith-pwa-' + 'a'.repeat(64),
    'myrelith-pwa-' + 'b'.repeat(64),
  ])
  assert.equal(await (await nextTracked.request(c.paths[1])).text(), c.entries[c.paths[1]])
})
