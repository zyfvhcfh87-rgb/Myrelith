import { afterEach, describe, expect, test, vi } from 'vitest'
import { parseProjectFile } from '../domain/projectFile'
import { createTimelineDoc, DEFAULT_PROJECT_SETTINGS } from '../domain/projectSettings'
import { useDocumentStore } from '../state/documentStore'
import { useMediaStore } from '../state/mediaStore'
import { INITIAL_PROJECT_SESSION_STATE, useProjectSessionStore } from '../state/projectSessionStore'
import { alignmentAsset } from '../test/fixtures/alignmentAssets'
import { browserCapabilitySummary } from './browserCapabilitySummary'
import { getExportDirectoryPickerAvailability } from './exportDirectoryPicker'
import { getExportFilePickerAvailability } from './exportFilePicker'
import {
  clearActiveLocalProjectBindingId,
  createLocalProjectBindingId,
  setActiveLocalProjectBindingId,
} from './localProjectProvenance'
import {
  canChooseActiveMediaFolder,
  canRememberProjectMedia,
  connectActiveAssetMedia,
  connectActiveMediaFolderFiles,
} from './projectController'
import { projectControllerRealDeps } from './projectController/dependencies'
import { ProjectPersistenceController, type ProjectPersistenceDeps } from './projectPersistenceController'

function portableSession() {
  for (const name of ['showOpenFilePicker', 'showSaveFilePicker', 'showDirectoryPicker']) {
    vi.stubGlobal(name, undefined)
  }
  useDocumentStore.getState().setDoc(createTimelineDoc('Portable', DEFAULT_PROJECT_SETTINGS, 'portable'))
  useProjectSessionStore.setState({ ...INITIAL_PROJECT_SESSION_STATE, screen: 'editor', activeProjectName: 'Portable' })
  setActiveLocalProjectBindingId(createLocalProjectBindingId())
}

afterEach(() => {
  useMediaStore.getState().clearAssets()
  clearActiveLocalProjectBindingId()
  useProjectSessionStore.setState(INITIAL_PROJECT_SESSION_STATE)
  vi.unstubAllGlobals()
})

describe('portable core without reusable file access', () => {
  test('reports absent and partial capabilities independently, without invoking pickers or storage', () => {
    expect(browserCapabilitySummary({})).toEqual({
      openFilePicker: false, saveFilePicker: false, directoryPicker: false,
      storageDirectory: false, webCodecsConstructors: false,
      offscreenCanvas: false, webgl2Constructor: false,
    })
    const api = vi.fn()
    const host = {
      showOpenFilePicker: api, showSaveFilePicker: api, showDirectoryPicker: api,
      navigator: { storage: { getDirectory: api } },
      VideoDecoder: api, VideoEncoder: api, VideoFrame: api,
      AudioDecoder: api, AudioEncoder: api, AudioData: api,
      OffscreenCanvas: api, WebGL2RenderingContext: api,
    }
    expect(browserCapabilitySummary(host)).toEqual({
      openFilePicker: true, saveFilePicker: true, directoryPicker: true,
      storageDirectory: true, webCodecsConstructors: true,
      offscreenCanvas: true, webgl2Constructor: true,
    })
    expect(browserCapabilitySummary({ ...host, AudioEncoder: undefined, showSaveFilePicker: null }))
      .toMatchObject({ openFilePicker: true, saveFilePicker: false, webCodecsConstructors: false })
    expect(api).not.toHaveBeenCalled()
    const secure = { isSecureContext: true }
    expect(getExportFilePickerAvailability(secure)).toMatchObject({ available: false, reason: expect.any(String) })
    expect(getExportDirectoryPickerAvailability(secure)).toMatchObject({ available: false, reason: expect.any(String) })
  })

  test('Save and Save As download current snapshots without clearing dirty work or recording a grant', async () => {
    portableSession()
    const download = vi.fn<ProjectPersistenceDeps['download']>()
    const deps: ProjectPersistenceDeps = {
      supportsSavePicker: () => browserCapabilitySummary(globalThis).saveFilePicker,
      pickSaveFile: vi.fn(), download, now: Date.now,
      setTimer: vi.fn(() => 1), clearTimer: vi.fn(),
      addBeforeUnload: vi.fn(), removeBeforeUnload: vi.fn(),
      createRecoveryJournalId: () => 'journal', createRecoverySnapshotId: () => 'snapshot',
      appendRecoverySnapshot: vi.fn(), deleteRecoveryJournal: vi.fn(), rememberRecentProject: vi.fn(),
    }
    const controller = new ProjectPersistenceController(deps)
    controller.startSession({ fileName: null, persisted: false })
    try {
      const expected = { status: 'downloaded', fileName: 'Portable.myrelith', liveSaveEnabled: false }
      expect(await controller.save()).toEqual(expected)
      useMediaStore.getState().addAsset(alignmentAsset('original'))
      expect(await controller.saveAs()).toEqual(expected)
      expect(download.mock.calls.map(([json, name]) => [name, parseProjectFile(json).assets.length]))
        .toEqual([['Portable.myrelith', 0], ['Portable.myrelith', 1]])
      expect(useProjectSessionStore.getState()).toMatchObject({ hasUnsavedChanges: true, liveSaveEnabled: false })
      expect(deps.pickSaveFile).not.toHaveBeenCalled()
      expect(deps.rememberRecentProject).not.toHaveBeenCalled()
      expect(deps.deleteRecoveryJournal).not.toHaveBeenCalled()
      expect(deps.removeBeforeUnload).not.toHaveBeenCalled()
    } finally {
      controller.suspendSession()
    }
  })

  test.each(['file', 'folder'])('reconnects a %s input to the original asset without remembering a handle', async (kind) => {
    portableSession()
    expect(canRememberProjectMedia()).toBe(false)
    expect(canChooseActiveMediaFolder()).toBe(false)
    const asset = alignmentAsset('original')
    const file = new File(['12345'], asset.fileName, { type: asset.mimeType, lastModified: asset.lastModified })
    const media = useMediaStore.getState()
    media.addAsset(asset)
    media.disconnectAsset(asset.id)
    const descriptor = useMediaStore.getState().descriptors.get(asset.id)
    const deps = {
      ...projectControllerRealDeps,
      pickMediaFiles: vi.fn(), pickMediaFolder: vi.fn(), rememberMediaHandle: vi.fn(),
      inspectMedia: vi.fn<typeof projectControllerRealDeps.inspectMedia>(async () => ({
        status: 'ready',
        asset: { ...asset, id: 'temporary', objectUrl: 'blob:reconnected' },
        compatibility: {
          status: 'ready', container: null, durationMicroseconds: asset.durationMicroseconds,
          tracks: [], reason: null, detail: null,
        },
      })),
    }
    const result = kind === 'file'
      ? await connectActiveAssetMedia(asset.id, file, deps)
      : await connectActiveMediaFolderFiles([file], deps)
    expect(result.status).toBe('ready')
    expect(deps.inspectMedia.mock.calls[0][0]).toBe(file)
    expect(useMediaStore.getState().assets.get(asset.id)?.objectUrl).toBe('blob:reconnected')
    expect(useMediaStore.getState().descriptors.get(asset.id)).toBe(descriptor)
    expect(deps.pickMediaFiles).not.toHaveBeenCalled()
    expect(deps.pickMediaFolder).not.toHaveBeenCalled()
    expect(deps.rememberMediaHandle).not.toHaveBeenCalled()
  })
})
