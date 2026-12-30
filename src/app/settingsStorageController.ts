import { parseCustomExportPreset, parseRenderJob, type RenderLibrary } from '../domain/renderJobs'
import { registerDerivedDataOwner, withDerivedDataOwnersDrained } from './derivedDataOwners'
import { requestConfirm } from './confirmDialogController'
import { createDisposableStorageController, derivedStorageProviders } from './localDerivedStorage'
import { localProjectStorage, supportsLocalProjectFiles } from './localProjectStorage'
import { renderTransaction } from './localRenderStorage'
import { estimateBrowserStorage, recoveryPayloadBytes } from './projectLibraryController'
import { clearAllProxies } from './proxyController'
import { getVoiceoverDraftRecovery } from './voiceoverDraftRecovery'

interface Usage {
  bytes: number | null
  itemCount: number
}

export interface StorageRow {
  label: string
  usage: Usage | null
}

export interface StorageSnapshot {
  usage: number | null
  quota: number | null
  rows: StorageRow[]
}

// Isolate denied or corrupt stores. Unknown sizes must never look like zero.
async function measure(label: string, read: () => Promise<Usage>): Promise<StorageRow> {
  try {
    return { label, usage: await read() }
  } catch {
    return { label, usage: null }
  }
}

function payloadBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

function renderUsage(library: RenderLibrary<unknown>): Usage {
  return {
    bytes: library.revision || library.records.length ? payloadBytes(library) : 0,
    itemCount: library.records.length,
  }
}

export async function readSettingsStorage(): Promise<StorageSnapshot> {
  const [origin, ...rows] = await Promise.all([
    estimateBrowserStorage().catch(() => null),
    measure('Recovery journals', async () => {
      const journals = await localProjectStorage.listRecoveryJournals()
      return { bytes: recoveryPayloadBytes(journals), itemCount: journals.length }
    }),
    measure('Recent project shortcuts', async () => {
      const records = await localProjectStorage.listRecentProjects()
      // Opaque handles have no measurable byte size. Count only label metadata.
      const bytes = records.reduce((sum, { handle: _handle, ...metadata }) => sum + payloadBytes(metadata), 0)
      return { bytes, itemCount: records.length }
    }),
    measure('Editing proxies', derivedStorageProviders.proxies.estimate),
    measure('Motion and alignment analysis', derivedStorageProviders.analysis.estimate),
    measure('Voiceovers and video captures', async () => {
      const { drafts } = await getVoiceoverDraftRecovery().survey()
      const bytes = drafts.some(draft => draft.sizeBytes === null)
        ? null : drafts.reduce((sum, draft) => sum + draft.sizeBytes!, 0)
      return { bytes, itemCount: drafts.length }
    }),
    measure('Whisper speech model', derivedStorageProviders.speech.estimate),
    measure('Render queue', async () => renderUsage(await renderTransaction('jobs', parseRenderJob))),
    measure('Export presets', async () => renderUsage(await renderTransaction('presets', parseCustomExportPreset))),
  ])
  return { usage: origin?.usage ?? null, quota: origin?.quota ?? null, rows }
}

// An open editor must retire live proxy jobs, tokens and preview references.
const editorProviders = {
  ...derivedStorageProviders,
  proxies: { ...derivedStorageProviders.proxies, clear: clearAllProxies },
}

export const cleanupLabels = {
  proxies: 'Clear proxies',
  analysis: 'Clear analysis caches',
  speech: 'Clear speech model',
  all: 'Clear disposable data',
} as const
export type CleanupKind = keyof typeof cleanupLabels

const cleanupMessages: Record<CleanupKind, string> = {
  proxies: 'Editing proxies will need to be generated again.',
  analysis: 'Motion and audio alignment results will need to be calculated again.',
  speech: 'Local transcription will require reinstalling the Whisper model.',
  all: 'This removes editing proxies, motion and alignment caches, and the Whisper speech model.',
}

export async function clearSettingsStorage(kind: CleanupKind): Promise<boolean> {
  const label = cleanupLabels[kind]
  if (!await requestConfirm({
    title: label + '?',
    confirmLabel: label,
    tone: 'danger',
    message: cleanupMessages[kind]
      + (kind === 'speech' ? ' Active transcription will stop.' : ' Active analysis may stop.')
      + ' Projects, recovery copies, recordings and original media will stay untouched.',
  })) return false
  if (kind === 'speech') {
    // The caption editor registers for full disposable cleanup while mounted.
    // Bind its lazy singleton to this narrower request without loading the editor UI.
    const unregister = registerDerivedDataOwner(async () => {
      const { captionTranscription } = await import('./captionTranscriptionController')
      await captionTranscription.cancel('Clearing the local speech model')
    }, 'speech')
    try {
      await withDerivedDataOwnersDrained(editorProviders.speech.clear, 'speech')
    } finally { unregister() }
    return true
  }
  const providers = kind === 'all' ? Object.values(editorProviders) : [editorProviders[kind]]
  await createDisposableStorageController(providers).clear()
  return true
}

function supportsWebGL2(): boolean {
  if (typeof WebGL2RenderingContext === 'undefined') return false
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return gl !== null
  } catch {
    return false
  }
}

export function browserCapabilities(): Record<string, boolean> {
  return {
    VideoDecoder: typeof VideoDecoder === 'function',
    VideoEncoder: typeof VideoEncoder === 'function',
    AudioDecoder: typeof AudioDecoder === 'function',
    AudioEncoder: typeof AudioEncoder === 'function',
    OffscreenCanvas: typeof OffscreenCanvas === 'function',
    WebGL2: supportsWebGL2(),
    OPFS: typeof navigator.storage?.getDirectory === 'function',
    'File System Access': supportsLocalProjectFiles(),
    'Web Locks': typeof navigator.locks?.request === 'function',
    'Service Worker': 'serviceWorker' in navigator,
  }
}
