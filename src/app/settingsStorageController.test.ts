import { afterEach, expect, test, vi } from 'vitest'
import { SPEECH_CACHE_PREFIX, SPEECH_MODEL, SPEECH_REGISTRY } from '../domain/speechModel'
import { useConfirmDialogStore } from '../state/confirmDialogStore'
import { captionTranscription } from './captionTranscriptionController'
import { analysisStorage } from './analysisStorage'
import { resetConfirmDialogs, resolveDialog } from './confirmDialogController'
import { derivedDataIsClearing, registerDerivedDataOwner } from './derivedDataOwners'
import { localProjectStorage } from './localProjectStorage'
import { clearAllProxies } from './proxyController'
import { proxyStorage } from './proxyStorage'
import { browserCapabilities, clearSettingsStorage, readSettingsStorage } from './settingsStorageController'
import { getVoiceoverDraftRecovery } from './voiceoverDraftRecovery'

vi.mock('./proxyController', () => ({ clearAllProxies: vi.fn(async () => {}) }))
vi.mock('./localRenderStorage', () => ({
  renderTransaction: async (key: string) => ({
    version: 1, revision: 1, records: [{ id: key }],
  }),
}))

const cacheName = SPEECH_CACHE_PREFIX + 'a'.repeat(36)
const cacheDelete = vi.fn(async () => true)

function mockCaches() {
  vi.stubGlobal('caches', {
    keys: async () => [cacheName, SPEECH_REGISTRY, 'unrelated-app-cache'],
    delete: cacheDelete,
  })
}

afterEach(() => {
  resetConfirmDialogs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

test('measures owner payloads, isolates blocked caches and never opens recent files', async () => {
  mockCaches()
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ usage: 1500, quota: 2000 }) } })
  const getFile = vi.fn()
  const metadata = { version: 1, documentId: 'd', projectName: 'É', fileName: 'a', lastOpenedAt: 1, projectBindingId: 'b' } as const
  vi.spyOn(localProjectStorage, 'listRecentProjects').mockResolvedValue([
    { ...metadata, handle: { kind: 'file', name: 'a', getFile } },
  ])
  vi.spyOn(localProjectStorage, 'listRecoveryJournals').mockResolvedValue([{
    version: 1, journalId: 'j', documentId: 'd', projectName: 'É', projectFileName: 'a', updatedAt: 1,
    projectBindingId: 'b', generations: [
      { snapshotId: 's', capturedAt: 1, projectBindingId: 'b', serializedProject: 'é' },
      { snapshotId: 't', capturedAt: 2, projectBindingId: 'b', serializedProject: 'abc' },
    ],
  }])
  vi.spyOn(proxyStorage, 'estimate').mockResolvedValue({
    cacheBytes: 96, itemCount: 2, originUsageBytes: null, originQuotaBytes: null, persisted: null,
  })
  vi.spyOn(analysisStorage, 'estimate').mockRejectedValue(new Error('blocked'))
  vi.spyOn(getVoiceoverDraftRecovery(), 'survey').mockResolvedValue({
    drafts: ['take.wav', 'camera.mp4'].map(fileName => ({
      fileName, id: fileName, sizeBytes: 10, state: 'orphaned', hasJournal: false, assetIds: [], references: [],
    })),
  })
  const snapshot = await readSettingsStorage()
  expect(snapshot).toMatchObject({ usage: 1500, quota: 2000 })
  expect(snapshot.rows.map(row => row.usage)).toEqual([
    { bytes: 5, itemCount: 1 },
    { bytes: new TextEncoder().encode(JSON.stringify(metadata)).length, itemCount: 1 },
    { bytes: 96, itemCount: 2 },
    null,
    { bytes: 20, itemCount: 2 },
    { bytes: SPEECH_MODEL.bytes, itemCount: 1 },
    { bytes: JSON.stringify({ version: 1, revision: 1, records: [{ id: 'jobs' }] }).length, itemCount: 1 },
    { bytes: JSON.stringify({ version: 1, revision: 1, records: [{ id: 'presets' }] }).length, itemCount: 1 },
  ])
  expect(getFile).not.toHaveBeenCalled()
  expect(cacheDelete).not.toHaveBeenCalled()
})

test('reports missing capabilities, denied estimates and locked recordings honestly', async () => {
  vi.stubGlobal('navigator', { storage: { estimate: async () => { throw new Error('denied') } } })
  vi.stubGlobal('VideoEncoder', class {})
  vi.stubGlobal('AudioEncoder', undefined)
  vi.spyOn(getVoiceoverDraftRecovery(), 'survey').mockResolvedValue({
    drafts: [{ id: 'live', fileName: 'live.wav', sizeBytes: null, state: 'live', hasJournal: true, assetIds: [], references: [] }],
  })
  expect(browserCapabilities()).toMatchObject({ VideoEncoder: true, AudioEncoder: false, OPFS: false })
  const snapshot = await readSettingsStorage()
  expect(snapshot).toMatchObject({ usage: null, quota: null })
  expect(snapshot.rows.find(row => row.label.startsWith('Voiceovers'))?.usage).toEqual({ itemCount: 1, bytes: null })
})

test.each(['analysis', 'speech', 'proxies', 'all'] as const)('confirms and limits %s cleanup to its owners', async kind => {
  mockCaches()
  const analysis = vi.spyOn(analysisStorage, 'clear').mockResolvedValue()
  const journal = vi.spyOn(localProjectStorage, 'deleteRecoveryJournal')
  const recent = vi.spyOn(localProjectStorage, 'forgetRecentProject')
  const drain = vi.fn(async () => { expect(derivedDataIsClearing()).toBe(true) })
  const unregister = registerDerivedDataOwner(drain)
  const speech = vi.spyOn(captionTranscription, 'cancel').mockResolvedValue()
  try {
    const cancel = clearSettingsStorage(kind)
    const active = () => useConfirmDialogStore.getState().queue[0]!
    expect(active().tone).toBe('danger')
    resolveDialog(active().id, false)
    await expect(cancel).resolves.toBe(false)
    expect(drain).not.toHaveBeenCalled()

    const clear = clearSettingsStorage(kind)
    resolveDialog(active().id, true)
    await expect(clear).resolves.toBe(true)
    expect(drain).toHaveBeenCalledTimes(Number(kind !== 'speech'))
    if (kind === 'speech') {
      expect(speech).toHaveBeenCalledOnce()
      expect(speech).toHaveBeenCalledBefore(cacheDelete)
    }
    expect(derivedDataIsClearing()).toBe(false)
    expect(analysis).toHaveBeenCalledTimes(Number(kind === 'all' || kind === 'analysis'))
    expect(clearAllProxies).toHaveBeenCalledTimes(Number(kind === 'all' || kind === 'proxies'))
    expect(cacheDelete.mock.calls).toEqual(kind === 'all' || kind === 'speech' ? [[cacheName], [SPEECH_REGISTRY]] : [])
    expect(journal).not.toHaveBeenCalled()
    expect(recent).not.toHaveBeenCalled()
  } finally {
    unregister()
  }
})

test('failed speech retirement keeps the model and releases the scoped cleanup owner', async () => {
  mockCaches()
  const cancel = vi.spyOn(captionTranscription, 'cancel').mockRejectedValueOnce(new Error('Speech still running'))
    .mockResolvedValue()
  const clear = clearSettingsStorage('speech')
  resolveDialog(useConfirmDialogStore.getState().queue[0]!.id, true)
  await expect(clear).rejects.toThrow('Speech still running')
  expect(cacheDelete).not.toHaveBeenCalled()
  expect(derivedDataIsClearing()).toBe(false)
  const retry = clearSettingsStorage('speech')
  resolveDialog(useConfirmDialogStore.getState().queue[0]!.id, true)
  await expect(retry).resolves.toBe(true)
  expect(cancel).toHaveBeenCalledTimes(2)
  expect(cacheDelete.mock.calls).toEqual([[cacheName], [SPEECH_REGISTRY]])
})
