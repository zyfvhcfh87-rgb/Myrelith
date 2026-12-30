import { afterEach, describe, expect, test, vi } from 'vitest'
import { coordinateProjectTabs, type ProjectTabDeps } from './projectTabCoordination'

function browsers() {
  const held = new Set<string>()
  const locks: ProjectTabDeps['locks'] = {
    request: vi.fn(async (name, options, callback) => {
      expect(options).toEqual({ mode: 'exclusive', ifAvailable: true })
      await Promise.resolve()
      if (held.has(name)) return callback(null)
      held.add(name)
      try {
        await callback({ name, mode: 'exclusive' })
      } finally {
        held.delete(name)
      }
    }),
  }
  interface Channel {
    onmessage: ((event: MessageEvent) => void) | null
    postMessage(data: unknown): void
    close(): void
  }
  const peers = new Set<Channel>()
  const messages: unknown[] = []
  const openChannel = vi.fn((name: string) => {
    expect(name).toBe('myrelith-project-tabs-v1')
    const channel: Channel = {
      onmessage: null,
      postMessage(data: unknown) {
        messages.push(data)
        for (const other of peers) {
          if (other !== channel) {
            queueMicrotask(() => other.onmessage?.(new MessageEvent('message', { data })))
          }
        }
      },
      close: () => peers.delete(channel),
    }
    peers.add(channel)
    return channel
  })
  const tab = (tabId: string): ProjectTabDeps => ({ locks, openChannel, tabId })
  return { tab, held, peers, messages, locks, openChannel }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

afterEach(() => vi.useRealTimers())

describe('project recovery coordination', () => {
  test('an exclusive lock spans writes and only its release lets the other tab claim', async () => {
    const { tab, locks, held, peers, messages, openChannel } = browsers()
    const first = vi.fn()
    const second = vi.fn()
    const a = coordinateProjectTabs('doc', first, tab('a'))
    const b = coordinateProjectTabs('doc', second, tab('b'))
    await flush()
    expect(held).toEqual(new Set(['myrelith-project-recovery:doc']))
    expect(openChannel).toHaveBeenCalledWith('myrelith-project-tabs-v1')
    expect(first).toHaveBeenCalledWith('owned')
    expect(second).toHaveBeenCalledWith('conflict')
    b.retry()
    b.retry()
    await flush()
    expect(locks.request).toHaveBeenCalledTimes(3)
    expect(second).not.toHaveBeenCalledWith('owned')

    let finish!: () => void
    a.dispose(new Promise<void>((resolve) => { finish = resolve }))
    await flush()
    expect(held.size).toBe(1)
    expect(second).not.toHaveBeenCalledWith('owned')
    finish()
    await flush()
    expect(second).toHaveBeenLastCalledWith('owned')
    expect(peers.size).toBe(1)
    expect(messages).toEqual(expect.arrayContaining([
      { type: 'open', tabId: 'b', documentId: 'doc' },
      { type: 'claimed', tabId: 'a', documentId: 'doc' },
      { type: 'request', tabId: 'b', documentId: 'doc' },
      { type: 'released', tabId: 'a', documentId: 'doc' },
    ]))
    b.dispose()
    b.dispose()
    await flush()
    expect(held.size).toBe(0)
    expect(peers.size).toBe(0)
  })

  test('different documents are independent and a late grant after exit is dropped', async () => {
    const { tab, held, peers, locks } = browsers()
    const stale = vi.fn()
    const a = coordinateProjectTabs('old', stale, tab('a'))
    a.dispose()
    const b = coordinateProjectTabs('new', vi.fn(), tab('a'))
    const c = coordinateProjectTabs('other', vi.fn(), tab('b'))
    await flush()
    expect(stale).not.toHaveBeenCalled()
    expect(held.size).toBe(2)
    expect(peers.size).toBe(2)
    c.dispose()
    await flush()
    expect(locks.request).toHaveBeenCalledTimes(3)
    b.dispose()
    await flush()
    expect(peers.size).toBe(0)
  })

  test('reopening in the same tab can reclaim after its previous generation finishes draining', async () => {
    const { tab, held } = browsers()
    const previous = coordinateProjectTabs('doc', vi.fn(), tab('same'))
    await flush()
    let finish!: () => void
    previous.dispose(new Promise<void>((resolve) => { finish = resolve }))
    const publish = vi.fn()
    const next = coordinateProjectTabs('doc', publish, tab('same'))
    await flush()
    expect(publish).toHaveBeenLastCalledWith('conflict')
    finish()
    await flush()
    expect(publish).toHaveBeenLastCalledWith('owned')
    next.dispose()
    await flush()
    expect(held.size).toBe(0)
  })

  test('without messaging explicit retry can acquire a released lock and never steals it', async () => {
    const { locks } = browsers()
    const a = coordinateProjectTabs('doc', vi.fn(), { locks, tabId: 'a' })
    const publish = vi.fn()
    const b = coordinateProjectTabs('doc', publish, {
      locks, tabId: 'b', openChannel: () => { throw new Error('denied') },
    })
    await flush()
    expect(publish).toHaveBeenCalledWith('conflict')
    a.dispose()
    await flush()
    b.retry()
    await flush()
    expect(publish).toHaveBeenLastCalledWith('owned')
    b.dispose()
  })

  test('a rejected request cannot grant write access', async () => {
    const publish = vi.fn()
    const tab = coordinateProjectTabs('doc', publish, {
      tabId: 'a', locks: { request: async () => { throw new Error('denied') } },
    })
    await flush()
    expect(publish).toHaveBeenCalledWith('conflict', expect.stringContaining('Could not check'))
    tab.dispose()
  })

  test('without either API the session remains usable and does not report a lock', () => {
    const publish = vi.fn()
    const tab = coordinateProjectTabs('doc', publish, { tabId: 'a' })
    expect(publish).toHaveBeenCalledWith('unavailable')
    tab.dispose()
  })

  test('a channel-only peer still answers ownership queries until the last write drains', async () => {
    vi.useFakeTimers()
    const { openChannel, peers } = browsers()
    const a = coordinateProjectTabs('doc', vi.fn(), { tabId: 'a', openChannel })
    await vi.runAllTimersAsync()
    let finish!: () => void
    a.dispose(new Promise<void>((resolve) => { finish = resolve }))
    const second = vi.fn()
    const b = coordinateProjectTabs('doc', second, { tabId: 'b', openChannel })
    await vi.runAllTimersAsync()
    expect(second).toHaveBeenCalledExactlyOnceWith('conflict')
    expect(peers.size).toBe(2)
    finish()
    await vi.runAllTimersAsync()
    expect(second).toHaveBeenLastCalledWith('unavailable')
    expect(peers.size).toBe(1)
    b.dispose()
  })

  test('channel-only peers defer to the incumbent and clean up their fallback timers', async () => {
    vi.useFakeTimers()
    const { openChannel, peers } = browsers()
    const primary = vi.fn()
    const secondary = vi.fn()
    const a = coordinateProjectTabs('doc', primary, { tabId: 'a', openChannel })
    await vi.runAllTimersAsync()
    const b = coordinateProjectTabs('doc', secondary, { tabId: 'b', openChannel })
    await vi.runAllTimersAsync()
    expect(primary).toHaveBeenCalledWith('unavailable')
    expect(secondary).toHaveBeenCalledWith('conflict')
    expect(secondary).not.toHaveBeenCalledWith('unavailable')
    a.dispose()
    await vi.runAllTimersAsync()
    expect(secondary).toHaveBeenLastCalledWith('unavailable')
    b.dispose()
    expect(peers.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
