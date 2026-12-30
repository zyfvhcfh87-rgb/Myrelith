// Vite injects only build-owned paths. Never write runtime requests to disk.
const prefix = 'myrelith-pwa-'
const cacheName = prefix + '__BUILD_HASH__'
const precache = /* precache */ {}

self.addEventListener('install', (event) => {
  if (!Object.hasOwn(precache, '/')) throw new Error('Unbuilt service worker')
  const requests = Object.entries(precache).map(([url, integrity]) => new Request(url, {
    integrity, cache: 'reload', mode: 'same-origin', redirect: 'error',
  }))
  event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(requests)))
})

// Record activation order, not installation order. A waiting worker can be
// replaced without ever serving a page, and the active worker can restart.
const versions = prefix + 'versions'
async function installedVersions() {
  const response = await caches.match('/sw.js', { cacheName: versions, ignoreVary: true })
  return response ? response.json() : {}
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = (await caches.keys()).filter((name) => /^myrelith-pwa-[a-f0-9]{64}$/.test(name))
    const { active } = await installedVersions()
    // Without activation history (first upgrade from a legacy release),
    // preserve every existing release cache as a fallback candidate until the
    // next tracked activation establishes exact release lineage.
    const fallback = active
      ? (active !== cacheName ? [active] : [])
      : names.filter((name) => name !== cacheName)
    const previous = fallback[0] ?? null
    const keep = new Set([cacheName, ...fallback])
    const metadata = await caches.open(versions)
    await metadata.put('/sw.js', Response.json({ active: cacheName, previous, fallback }))
    await Promise.all(names.filter((name) => !keep.has(name))
      .map((name) => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') event.waitUntil(self.skipWaiting())
})

// Vite can send Vary: Origin. Module requests differ from install requests,
// but this cache holds just one integrity-checked representation per path.
function cached(path) {
  return caches.match(path, { cacheName, ignoreVary: true })
}

async function navigate(path) {
  // While an update waits, only this worker's shell references its precache.
  const page = path.replace(/\/index\.html$/, '/').replace(/^\/(privacy|licenses)$/, '/$1/')
  const key = page === '/privacy/' || page === '/licenses/' ? page : '/'
  return await cached(key) ?? Response.error()
}

async function previousAsset(request, path) {
  // Another tab may still be editing with the preceding build. Only immutable
  // Vite assets may cross versions, never HTML or unversioned public files.
  const { previous, fallback } = await installedVersions()
  const candidates = Array.isArray(fallback)
    ? fallback
    : (previous ? [previous] : [])
  for (const name of candidates) {
    const hit = await caches.match(path, { cacheName: name, ignoreVary: true })
    if (hit) return hit
  }
  return fetch(request)
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET' || request.headers.has('range')) return
  const url = new URL(request.url)
  if (url.protocol !== self.location.protocol || url.origin !== self.location.origin) return

  if (request.mode === 'navigate') {
    event.respondWith(navigate(url.pathname))
  } else if (Object.hasOwn(precache, url.pathname) && !url.search) {
    event.respondWith(cached(url.pathname).then((hit) => hit ?? fetch(request)))
  } else if (!url.search && /^\/assets\/[^/]+-[\w-]{8}\.[\w.]+$/.test(url.pathname)) {
    event.respondWith(previousAsset(request, url.pathname))
  }
})
