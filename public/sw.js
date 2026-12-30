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

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys()
    await Promise.all(names.filter((name) => name.startsWith(prefix) && name !== cacheName)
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

async function navigate(request, path) {
  let response
  try {
    response = await fetch(request)
    if (response.status < 500) return response
  } catch {
    // Offline. Never replace the installed shell with a newer network page.
  }
  const page = path.replace(/\/index\.html$/, '/')
  const key = page === '/privacy/' || page === '/licenses/' ? page : '/'
  return await cached(key) ?? response ?? Response.error()
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET' || request.headers.has('range')) return
  const url = new URL(request.url)
  if (url.protocol !== self.location.protocol || url.origin !== self.location.origin) return

  if (request.mode === 'navigate') {
    event.respondWith(navigate(request, url.pathname))
  } else if (Object.hasOwn(precache, url.pathname) && !url.search) {
    event.respondWith(cached(url.pathname).then((hit) => hit ?? fetch(request)))
  }
})
