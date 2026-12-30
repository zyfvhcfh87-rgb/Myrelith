import { usePwaStore } from '../state/pwaStore'

interface InstallPrompt extends Event {
  prompt(): Promise<unknown>
}

// Browser capabilities stay here for the lifetime of the page, outside Zustand.
let initialized = false
let installPrompt: InstallPrompt | null = null
let registration: ServiceWorkerRegistration | undefined
let requestedUpdate: ServiceWorker | null = null

function clearPrompt(): void {
  installPrompt = null
  usePwaStore.setState({ installPromptAvailable: false })
}

function trackInstallation(): void {
  const display = window.matchMedia('(display-mode: standalone)')
  function syncDisplay(): void {
    const isStandalone = display.matches || (navigator as Navigator & { standalone?: boolean }).standalone === true
    if (isStandalone) clearPrompt()
    usePwaStore.setState({ isStandalone })
  }
  syncDisplay()
  display.addEventListener('change', syncDisplay)
  window.addEventListener('appinstalled', clearPrompt)
  window.addEventListener('beforeinstallprompt', (event) => {
    if (usePwaStore.getState().isStandalone) return
    event.preventDefault()
    installPrompt = event as InstallPrompt
    usePwaStore.setState({ installPromptAvailable: true })
  })
}

export async function initPwaSupport(): Promise<void> {
  if (!import.meta.env.PROD || import.meta.env.MODE === 'test' || initialized
    || typeof window === 'undefined' || !window.isSecureContext || !('serviceWorker' in navigator)) return
  initialized = true
  try {
    trackInstallation()
    const workers = navigator.serviceWorker
    const reg = await workers.register('/sw.js')
    registration = reg

    function syncUpdate(): void {
      usePwaStore.setState({ updateAvailable: Boolean(reg.active && reg.waiting) })
    }
    function watchInstall(): void {
      reg.installing?.addEventListener('statechange', syncUpdate)
      syncUpdate()
    }
    reg.addEventListener('updatefound', watchInstall)
    watchInstall()
    workers.addEventListener('controllerchange', () => {
      syncUpdate()
      // First install and updates requested by other tabs must never interrupt editing.
      if (requestedUpdate && workers.controller === requestedUpdate) {
        requestedUpdate = null
        window.location.reload()
      }
    })
    void workers.ready.then(() => usePwaStore.setState({ offlineReady: true }))
  } catch {
    // Registration can be denied by browser storage policy. Online use still works.
  }
}

export function applyPwaUpdate(): void {
  const waiting = registration?.waiting
  if (!waiting || requestedUpdate === waiting) return
  requestedUpdate = waiting
  waiting.postMessage({ type: 'SKIP_WAITING' })
}

export async function promptPwaInstall(): Promise<void> {
  const prompt = installPrompt
  if (!prompt) return
  clearPrompt()
  await prompt.prompt()
}
