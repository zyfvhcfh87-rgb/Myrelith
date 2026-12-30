import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function browser() {
  const display = Object.assign(new EventTarget(), { matches: false })
  const reload = vi.fn()
  const page = Object.assign(new EventTarget(), {
    isSecureContext: true, location: { reload }, matchMedia: () => display,
  })
  const worker = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  const reg = Object.assign(new EventTarget(), {
    active: null as typeof worker | null,
    waiting: null as typeof worker | null,
    installing: null as typeof worker | null,
  })
  let ready!: () => void
  const workers = Object.assign(new EventTarget(), {
    register: vi.fn().mockResolvedValue(reg),
    ready: new Promise<void>((resolve) => { ready = resolve }),
    controller: null as typeof worker | null,
  })
  vi.stubGlobal('window', page)
  vi.stubGlobal('navigator', { serviceWorker: workers })
  vi.stubEnv('PROD', true)
  vi.stubEnv('MODE', 'production')
  const { usePwaStore } = await import('../state/pwaStore')
  const controller = await import('./pwaController')
  return { ...controller, page, reload, display, workers, worker, ready, reg, state: usePwaStore.getState }
}

it('does not register in tests, dev, insecure contexts or unsupported browsers', async () => {
  const { initPwaSupport, page, workers } = await browser()
  vi.stubEnv('MODE', 'test')
  await initPwaSupport()
  vi.stubEnv('MODE', 'development')
  vi.stubEnv('PROD', false)
  await initPwaSupport()
  vi.stubEnv('PROD', true)
  vi.stubEnv('MODE', 'production')
  page.isSecureContext = false
  await initPwaSupport()
  page.isSecureContext = true
  vi.stubGlobal('navigator', {})
  await initPwaSupport()
  expect(workers.register).not.toHaveBeenCalled()
})

it('registers once and waits for readiness without reloading on first control', async () => {
  const { initPwaSupport, state, workers, worker, ready, reload } = await browser()
  await initPwaSupport()
  await initPwaSupport()
  expect(workers.register).toHaveBeenCalledExactlyOnceWith('/sw.js')
  expect(state().offlineReady).toBe(false)
  ready()
  await workers.ready
  workers.controller = worker
  workers.dispatchEvent(new Event('controllerchange'))
  expect(state().offlineReady).toBe(true)
  expect(state().updateAvailable).toBe(false)
  expect(reload).not.toHaveBeenCalled()
})

it('leaves online use available when registration is denied', async () => {
  const { initPwaSupport, workers, state } = await browser()
  workers.register.mockRejectedValue(new Error('Storage disabled'))
  await initPwaSupport()
  expect(state().offlineReady).toBe(false)
})

it.each(['already waiting', 'newly installed'])('applies an %s update only on request', async (kind) => {
  const { reg, worker, workers, initPwaSupport, applyPwaUpdate, state, reload } = await browser()
  reg.active = workers.controller = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  if (kind === 'already waiting') reg.waiting = worker
  await initPwaSupport()
  if (!reg.waiting) {
    reg.installing = worker
    reg.dispatchEvent(new Event('updatefound'))
    expect(state().updateAvailable).toBe(false)
    reg.waiting = worker
    worker.dispatchEvent(new Event('statechange'))
  }
  expect(state().updateAvailable).toBe(true)
  expect(worker.postMessage).not.toHaveBeenCalled()
  applyPwaUpdate()
  applyPwaUpdate()
  expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'SKIP_WAITING' })
  expect(reload).not.toHaveBeenCalled()
  reg.waiting = null
  workers.controller = worker
  workers.dispatchEvent(new Event('controllerchange'))
  expect(state().updateAvailable).toBe(false)
  expect(reload).toHaveBeenCalledOnce()
})

it('consumes prompts once and tracks installation separately from standalone display', async () => {
  const { page, display, initPwaSupport, promptPwaInstall, state } = await browser()
  await initPwaSupport()
  const prompt = vi.fn()
  const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt })
  page.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  expect(state().installPromptAvailable).toBe(true)
  await promptPwaInstall()
  await promptPwaInstall()
  expect(prompt).toHaveBeenCalledOnce()
  expect(state().installPromptAvailable).toBe(false)
  page.dispatchEvent(event)
  page.dispatchEvent(new Event('appinstalled'))
  expect(state().installPromptAvailable).toBe(false)
  expect(state().isStandalone).toBe(false)
  display.matches = true
  display.dispatchEvent(new Event('change'))
  expect(state().isStandalone).toBe(true)
})
