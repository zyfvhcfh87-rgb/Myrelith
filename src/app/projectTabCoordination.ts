import type { RecoveryOwnership } from '../state/projectSessionStore'

const CHANNEL = 'myrelith-project-tabs-v1'
type Notification = 'open' | 'claimed' | 'released' | 'request'
type Channel = Pick<BroadcastChannel, 'onmessage' | 'postMessage' | 'close'>

export interface ProjectTabDeps {
  tabId: string
  locks?: {
    request(
      name: string,
      options: LockOptions,
      callback: LockGrantedCallback<void | Promise<void>>,
    ): Promise<void>
  }
  openChannel?(name: string): Channel
}

export interface ProjectTabCoordination {
  retry(): void
  dispose(drain?: Promise<unknown>): void
}

let browserTabId: string | undefined
export function browserProjectTabDeps(): ProjectTabDeps {
  browserTabId ??= globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36)
  let locks: ProjectTabDeps['locks']
  try {
    locks = globalThis.navigator?.locks
  } catch {
    // Opaque origins can deny access to the property itself.
  }
  return {
    tabId: browserTabId,
    locks,
    openChannel: typeof window !== 'undefined' && window.BroadcastChannel
      ? (name) => new window.BroadcastChannel(name)
      : undefined,
  }
}

function projectLockName(documentId: string): string {
  return `myrelith-project-recovery:${documentId}`
}

/** Home and quota cleanup must hold the same lock as the editor until commit. */
export async function withAvailableProjectLock(
  documentId: string,
  locks: ProjectTabDeps['locks'],
  operation: () => Promise<void>,
): Promise<boolean> {
  if (!locks) return false
  let acquired = false
  await locks.request(projectLockName(documentId), { mode: 'exclusive', ifAvailable: true }, (lock) => {
    if (!lock) return
    acquired = true
    return operation()
  })
  return acquired
}

/**
 * The portable id also covers independent opens of the same file, which can
 * receive different local media bindings. Only a Web Lock grants ownership.
 * Broadcasts are hints to recheck, never permission to steal a held lock.
 */
export function coordinateProjectTabs(
  documentId: string,
  publish: (ownership: RecoveryOwnership, message?: string) => void,
  deps: ProjectTabDeps,
): ProjectTabCoordination {
  const { tabId, locks } = deps
  const name = projectLockName(documentId)
  let channel: Channel | undefined
  try {
    channel = deps.openChannel?.(CHANNEL)
  } catch {
    // Storage policy can disable messaging independently of Web Locks.
  }

  let disposed = false
  let checking = false
  let releasedDuringCheck = false
  let owner = false
  let release: (() => void) | undefined
  let pending: Promise<void> | undefined
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined

  function notify(type: Notification): void {
    try {
      channel?.postMessage({ documentId, tabId, type })
    } catch {
      // A closing page can lose the channel. The lock remains authoritative.
    }
  }

  function conflict(message?: string): void {
    clearTimeout(fallbackTimer)
    checking = false
    if (message) publish('conflict', message)
    else publish('conflict')
  }

  function claim(type: 'open' | 'request'): void {
    if (disposed || checking || owner) return
    checking = true
    releasedDuringCheck = false
    notify(type)
    if (!locks) {
      // Best effort on older browsers. Give an incumbent time to answer;
      // simultaneous candidates prefer the same tab. Never report a lock.
      const proceed = () => {
        if (disposed || !checking) return
        checking = false
        owner = true
        notify('claimed')
        publish('unavailable')
      }
      if (channel) fallbackTimer = setTimeout(proceed, 150)
      else proceed()
      return
    }

    const acquire = async (): Promise<void> => {
      try {
        await locks.request(name, { mode: 'exclusive', ifAvailable: true }, (lock) => {
          if (disposed) return
          checking = false
          if (!lock) {
            if (releasedDuringCheck) return claim('request')
            return conflict()
          }
          owner = true
          const held = new Promise<void>((resolve) => { release = resolve })
          notify('claimed')
          publish('owned')
          return held
        })
      } catch {
        // A failed request isn't evidence that the resource is free.
        if (!disposed) conflict('Could not check whether another tab owns this project.')
      }
    }
    pending = acquire()
  }

  if (channel) {
    channel.onmessage = ({ data }) => {
      if (data?.documentId !== documentId || typeof data.tabId !== 'string') return
      // A closing incumbent must still answer until its last write drains.
      if (owner && (data.type === 'open' || data.type === 'request')) {
        notify('claimed')
        return
      }
      if (disposed) return
      // A replacement session may still be waiting for this tab's old
      // writes to drain. Its release is relevant even with the same tab id.
      if (data.type === 'released') {
        if (checking) releasedDuringCheck = true
        else claim('request')
        return
      }
      if (data.tabId === tabId) return
      if (data.type === 'open' || data.type === 'request') {
        if (!locks && checking && data.tabId < tabId) conflict()
      } else if (data.type === 'claimed' && !locks && (checking || owner)) {
        owner = false
        conflict()
      }
    }
  }

  claim('open')
  return {
    retry: () => claim('request'),
    dispose(drain) {
      if (disposed) return
      disposed = true
      clearTimeout(fallbackTimer)
      const finish = async () => {
        if (drain) await drain.catch(() => undefined)
        if (channel) channel.onmessage = null
        release?.()
        // Announce only after the browser has actually relinquished the lock.
        if (pending) await pending
        if (owner) notify('released')
        channel?.close()
      }
      void finish()
    },
  }
}
