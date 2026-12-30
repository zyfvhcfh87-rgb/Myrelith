import { CURRENT_TIMELINE_SCHEMA_VERSION } from '../domain/projectFile'
/**
 * Capability-aware export-flow integration at Toolbar.
 *
 * Codec discovery and export execution stay behind lazy app controllers. The
 * mocks below keep this suite deterministic while exercising the rendered
 * preset/custom UI, exact-profile handoff, lifecycle, and Blob URL ownership.
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  checkCurrentExportProfile,
  checkCurrentExportSettings,
  getExportPresetCapabilities,
  type ExportCapabilitySnapshot,
} from '../app/exportCapabilitiesController'
import {
  cancelExport,
  startExport,
  type ExportCallbacks,
  type ExportResult,
} from '../app/exportController'
import {
  getExportFilePickerAvailability,
  requestExportFileDestination,
  type ExportFileDestinationCapability,
} from '../app/exportFilePicker'
import {
  DEFAULT_EXPORT_PROFILE,
  EXPORT_PRESETS,
  exportPresetById,
  updateExportProfile,
  type ExportPresetId,
  type ExportProfile,
} from '../domain/exportProfile'
import {
  DEFAULT_ALPHA_VIDEO_PROFILE,
  DEFAULT_AUDIO_ONLY_PROFILE,
  isAlphaVideoProfile,
  parseExportSettings,
} from '../domain/deliveryProduct'
import type { Clip, MediaAsset, TimelineDoc, Track } from '../domain/schema'
import { DirectFileAbortError } from '../pipeline/export-file-target'
import { useDocumentStore } from '../state/documentStore'
import { useMediaStore } from '../state/mediaStore'
import {
  INITIAL_PREFERENCES_STATE,
  usePreferencesStore,
} from '../state/preferencesStore'
import { useRenderQueueStore } from '../state/renderQueueStore'
import Toolbar from './Toolbar'
import { PluginUiProvider } from './plugins/PluginUiContext'
import type { PluginAppController } from '../app/pluginAppController'
import type { PluginPreparedExportPort } from '../app/pluginPreparedExportOwner'

const preparedPortMocks = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  prepare: vi.fn(),
  approveReviewedBlockers: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
}))

vi.mock('../app/pluginPreparedExportOwner', () => ({
  getPluginPreparedExportPort: () => preparedPortMocks,
}))

vi.mock('../app/exportController', () => ({
  startExport: vi.fn(),
  cancelExport: vi.fn(),
}))

vi.mock('../app/exportCapabilitiesController', () => ({
  getExportPresetCapabilities: vi.fn(),
  checkCurrentExportProfile: vi.fn(),
  checkCurrentExportSettings: vi.fn(),
}))

vi.mock('../app/exportFilePicker', () => ({
  getExportFilePickerAvailability: vi.fn(),
  requestExportFileDestination: vi.fn(),
}))

function capabilitySnapshot({
  autoPresetId = 'modern',
  unsupported = {},
}: {
  autoPresetId?: ExportPresetId | null
  unsupported?: Partial<Record<ExportPresetId, string>>
} = {}): Readonly<ExportCapabilitySnapshot> {
  return {
    autoPresetId,
    presets: EXPORT_PRESETS.map((preset) => {
      const reason = unsupported[preset.id]
      return {
        presetId: preset.id,
        profile: preset.profile,
        supported: reason === undefined,
        reason: reason ?? null,
      }
    }),
  }
}

const SUPPORTED_CAPABILITIES = capabilitySnapshot()

function exportResult(
  profile: Readonly<ExportProfile>,
): ExportResult {
  return {
    destination: 'download',
    buffer: new Uint8Array([1, 2, 3, 4]).buffer,
    mimeType: profile.mimeType,
    fileExtension: profile.fileExtension,
    profile,
  }
}

function directFileResult(
  profile: Readonly<ExportProfile>,
  fileName = `chosen.${profile.fileExtension}`,
): ExportResult {
  return {
    destination: 'file',
    fileName,
    byteLength: 4,
    mimeType: profile.mimeType,
    fileExtension: profile.fileExtension,
    profile,
  }
}

function clip(): Clip {
  return {
    id: 'clip-1',
    assetId: 'asset-1',
    name: 'source.mp4',
    sourceMode: 'timed',
    sourceRange: { startFrame: 0, durationFrames: 90 },
    timelineRange: { startFrame: 0, durationFrames: 90 },
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      anchorX: 0.5,
      anchorY: 0.5,
    },
    opacity: 1,
    volume: 1,
    effects: [],
  }
}

function track(clips: Clip[]): Track {
  return {
    id: 'V1',
    kind: 'video',
    name: 'V1',
    clips,
    transitions: [],
    hidden: false,
    muted: false,
    solo: false,
    locked: false,
  }
}

function audioTrack(clips: Clip[]): Track {
  return {
    ...track(clips),
    id: 'A1',
    kind: 'audio',
    name: 'A1',
  }
}

function doc(withContent = true): TimelineDoc {
  return {
    schemaVersion: CURRENT_TIMELINE_SCHEMA_VERSION,
    id: 'export-ui-doc',
    name: 'My / Rough: Cut.mp4',
    frameRate: { num: 30, den: 1 },
    width: 1280,
    height: 720,
    audioSampleRate: 48_000,
    tracks: [track(withContent ? [clip()] : [])],
  }
}

function asset(): MediaAsset {
  return {
    id: 'asset-1',
    fileName: 'source.mp4',
    mimeType: 'video/mp4',
    size: 1_024,
    lastModified: 1_725_000_000_000,
    objectUrl: 'blob:source',
    kind: 'video',
    durationFrames: 90,
    durationMicroseconds: 3_000_000,
    sourceBounds: {
      video: { status: 'exact', firstTimestampUs: 0, endTimestampUs: 3_000_000 },
      audio: { status: 'exact', firstTimestampUs: 0, endTimestampUs: 3_000_000 },
    },
    frameRate: { num: 30, den: 1 },
    width: 1280,
    height: 720,
    hasAudio: true,
    audioSampleRate: 48_000,
    audioChannels: 2,
    decoderConfigB64: null,
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

let rafId = 0
let rafCallbacks: Map<number, FrameRequestCallback>

function flushAnimationFrame(): void {
  act(() => {
    const callbacks = [...rafCallbacks.values()]
    rafCallbacks.clear()
    for (const callback of callbacks) callback(performance.now())
  })
}

const startMock = vi.mocked(startExport)
const cancelMock = vi.mocked(cancelExport)
const presetCapabilitiesMock = vi.mocked(getExportPresetCapabilities)
const customCapabilityMock = vi.mocked(checkCurrentExportProfile)
const settingsCapabilityMock = vi.mocked(checkCurrentExportSettings)
const pickerAvailabilityMock = vi.mocked(getExportFilePickerAvailability)
const requestFileDestinationMock = vi.mocked(requestExportFileDestination)
function pluginClip(): Clip {
  return {
    ...clip(),
    effects: [{
      id: 'plugin-effect',
      type: 'plugin:com.example.fixture/invert',
      version: 1,
      enabled: true,
      params: {},
    }],
  }
}

function renderPluginToolbar() {
  useDocumentStore.getState().setDoc({
    ...doc(),
    tracks: [track([pluginClip()])],
  })
  const controller = {
    getEditorSnapshot: () => ({ effects: [{ effectInstanceId: 'plugin-effect' }] }),
    subscribe: () => () => {},
    getSnapshot: () => ({ startup: {}, startupActions: {}, installedPackages: [], contributions: [], review: null, inspectionPhase: 'idle', managementPhase: 'ready', managementDetail: '', catalogGeneration: null, inspectionDetail: '', action: {} }),
    subscribeEditor: () => () => {},
  } as unknown as PluginAppController
  return render(<PluginUiProvider controller={controller}><Toolbar /></PluginUiProvider>)
}

function preparedPort(
  overrides: Partial<PluginPreparedExportPort> = {},
): PluginPreparedExportPort {
  preparedPortMocks.getSnapshot.mockReset()
  preparedPortMocks.prepare.mockReset()
  preparedPortMocks.approveReviewedBlockers.mockReset()
  preparedPortMocks.start.mockReset()
  preparedPortMocks.cancel.mockReset()
  preparedPortMocks.cancel.mockResolvedValue(undefined)
  if (overrides.getSnapshot) preparedPortMocks.getSnapshot.mockImplementation(overrides.getSnapshot)
  if (overrides.prepare) preparedPortMocks.prepare.mockImplementation(overrides.prepare)
  if (overrides.approveReviewedBlockers) {
    preparedPortMocks.approveReviewedBlockers.mockImplementation(overrides.approveReviewedBlockers)
  }
  if (overrides.start) preparedPortMocks.start.mockImplementation(overrides.start)
  if (overrides.cancel) preparedPortMocks.cancel.mockImplementation(overrides.cancel)
  return preparedPortMocks as unknown as PluginPreparedExportPort
}

function readyPrepared(token = 'prepared-token') {
  return { status: 'ready', token } as never
}

function blockedPrepared(token = 'review-token') {
  return {
    status: 'blocked',
    token,
    attempt: {
      documentGeneration: 1,
      settings: DEFAULT_EXPORT_PROFILE,
      blockers: [{
        key: 'clip/effect',
        descriptorId: 'effect',
        pluginId: 'com.example.fixture',
        contributionId: 'invert',
        status: 'disabled',
        reason: 'Disabled.',
      }],
      effects: [{
        key: 'clip/effect',
        descriptorId: 'effect',
        effectType: 'plugin:com.example.fixture/invert',
        pluginVersion: '1.0.0',
        packageDigest: `sha256:${'1'.repeat(64)}`,
      }],
    },
  } as never
}

beforeEach(() => {
  rafId = 0
  rafCallbacks = new Map()
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: FrameRequestCallback) => {
      const id = ++rafId
      rafCallbacks.set(id, callback)
      return id
    }),
  )
  vi.stubGlobal(
    'cancelAnimationFrame',
    vi.fn((id: number) => {
      rafCallbacks.delete(id)
    }),
  )
  URL.createObjectURL = vi.fn(() => 'blob:finished-export') as typeof URL.createObjectURL
  URL.revokeObjectURL = vi.fn() as typeof URL.revokeObjectURL

  startMock.mockReset()
  startMock.mockResolvedValue(undefined)
  cancelMock.mockReset()
  cancelMock.mockResolvedValue(undefined)
  presetCapabilitiesMock.mockReset()
  presetCapabilitiesMock.mockResolvedValue(SUPPORTED_CAPABILITIES)
  customCapabilityMock.mockReset()
  customCapabilityMock.mockImplementation(async (profile) => ({
    profile,
    supported: true,
    reason: null,
  }))
  settingsCapabilityMock.mockReset()
  settingsCapabilityMock.mockImplementation(async (settings) => {
    const parsed = parseExportSettings(settings)
    if (isAlphaVideoProfile(parsed)) {
      return {
        settings: parsed,
        supported: false,
        reason: 'Alpha video is offered only after a local encode/decode proof.',
      }
    }
    return { settings: parsed, supported: true, reason: null }
  })
  pickerAvailabilityMock.mockReset()
  pickerAvailabilityMock.mockReturnValue({ available: true, reason: null })
  requestFileDestinationMock.mockReset()
  preparedPort()

  usePreferencesStore.setState({ ...INITIAL_PREFERENCES_STATE })
  useDocumentStore.getState().setDoc(doc())
  useMediaStore.setState({
    descriptors: new Map(),
    assets: new Map(),
    visuals: new Map(),
  })
  useMediaStore.getState().addAsset(asset())
})

afterEach(() => {
  cleanup()
  useRenderQueueStore.setState({ presets: [] })
  vi.unstubAllGlobals()
})

async function openDialog(): Promise<HTMLDialogElement> {
  fireEvent.click(screen.getByRole('button', { name: 'Export' }))
  return await screen.findByRole('dialog', {
    name: 'Export video',
  }) as HTMLDialogElement
}

async function readyStartButton(): Promise<HTMLButtonElement> {
  return await screen.findByRole('button', {
    name: 'Start export',
  }) as HTMLButtonElement
}

function profileRadio(label: string): HTMLInputElement {
  return screen.getByRole('radio', {
    name: label === 'Auto' ? /^Auto(?![a-z])/ : new RegExp(`^${label}`),
  }) as HTMLInputElement
}

describe('Export dialog configuration', () => {
  test('keeps a stored file destination selected when this browser cannot write it', async () => {
    const fileProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      destination: 'file',
    })
    const reason = 'Direct files require a secure supported browser.'
    usePreferencesStore.setState({
      exportSelection: { selectionId: 'custom', profile: fileProfile },
    })
    pickerAvailabilityMock.mockReturnValue({ available: false, reason })

    render(<Toolbar />)
    await openDialog()

    const destination = screen.getByRole('combobox', {
      name: 'Export destination',
    })
    expect(destination).toHaveValue('file')
    expect(screen.getByRole('option', { name: 'Choose a file' })).toBeDisabled()
    expect(await screen.findByText(`${reason} No codec will be substituted.`))
      .toBeInTheDocument()
    expect(screen.getByText(
      `${reason} Choose Browser download explicitly to use it here.`,
    )).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Profile unavailable' }))
      .toBeDisabled()
    expect(usePreferencesStore.getState().exportSelection).toEqual({
      selectionId: 'custom',
      profile: fileProfile,
    })

    fireEvent.click(screen.getByRole('radio', { name: 'Audio only' }))
    expect(await screen.findByText(/choose Browser download in Advanced settings/))
      .toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Profile unavailable' })).toBeDisabled()
    expect(screen.getByText('Add render job')).toBeDisabled()
  })

  test.each([DEFAULT_AUDIO_ONLY_PROFILE, DEFAULT_ALPHA_VIDEO_PROFILE])(
    'preserves a saved $kind file destination with a recommended video profile',
    async (profile) => {
      pickerAvailabilityMock.mockReturnValue({ available: false, reason: 'File picker unavailable.' })
      render(<Toolbar />)
      await openDialog()
      await readyStartButton()
      act(() => useRenderQueueStore.setState({
        presets: [{ id: 'direct', name: 'Direct', profile: { ...profile, destination: 'file' } }],
      }))
      fireEvent.click(screen.getByText('Saved export presets'))
      fireEvent.change(screen.getByLabelText('Saved preset'), { target: { value: 'direct' } })
      fireEvent.click(screen.getByRole('button', { name: 'Use preset' }))
      expect(await screen.findByText(/File picker unavailable.*choose Browser download/)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Profile unavailable' })).toBeDisabled()
      expect(screen.getByText('Add render job')).toBeDisabled()
      await waitFor(() => expect(settingsCapabilityMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: profile.kind, destination: 'file' }),
      ))
      fireEvent.click(screen.getByRole('radio', { name: 'MP4 / WebM video' }))
      expect(screen.getByLabelText('Export destination')).toHaveValue('file')
      fireEvent.change(screen.getByLabelText('Export destination'), { target: { value: 'download' } })
      expect(await readyStartButton()).toBeEnabled()
    },
  )

  test('defaults to Compatibility, shows Auto resolution, isolates shortcuts, and restores focus', async () => {
    render(<Toolbar />)
    const trigger = screen.getByRole('button', { name: 'Export' })
    const dialog = await openDialog()
    const start = await readyStartButton()

    expect(screen.getByText('Horizontal 16:9 · 1280 × 720')).toBeInTheDocument()
    expect(screen.getByText('Timeline resolution (fixed)')).toBeInTheDocument()
    expect(screen.getByText('MP4 · H.264/AVC · AAC · stereo')).toBeInTheDocument()
    expect(screen.getByText(/Export target: active sequence.*project root/u))
      .toHaveTextContent('My / Rough: Cut.mp4')
    expect(profileRadio('Compatibility')).toBeChecked()
    expect(profileRadio('Auto')).not.toBeChecked()
    expect(screen.getByText('Available — selects Modern')).toBeInTheDocument()

    flushAnimationFrame()
    expect(profileRadio('Compatibility')).toHaveFocus()

    const escapedKey = vi.fn()
    window.addEventListener('keydown', escapedKey)
    fireEvent.keyDown(start, { key: 's' })
    expect(escapedKey).not.toHaveBeenCalled()
    window.removeEventListener('keydown', escapedKey)

    const cancelEvent = new Event('cancel', { cancelable: true })
    fireEvent(dialog, cancelEvent)
    expect(cancelEvent.defaultPrevented).toBe(true)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    flushAnimationFrame()
    expect(trigger).toHaveFocus()
  })

  test('derives a portrait ratio label from the fixed timeline dimensions', async () => {
    useDocumentStore.getState().setDoc({ ...doc(), width: 1080, height: 1920 })
    render(<Toolbar />)
    await openDialog()

    expect(screen.getByText('Vertical 9:16 · 1080 × 1920'))
      .toBeInTheDocument()
    expect(screen.getByText('Timeline resolution (fixed)')).toBeInTheDocument()
  })

  test('documents a deliberately active non-root sequence as the export target', async () => {
    useDocumentStore.getState().createSequence('Social cut')
    render(<Toolbar />)
    await openDialog()

    expect(screen.getByText(/Export target: active sequence/u))
      .toHaveTextContent('Social cut')
    expect(screen.getByText(/Export target: active sequence/u))
      .not.toHaveTextContent('project root')
  })

  test('shows an explicit unsupported reason without silently falling back', async () => {
    const reason = 'AVC is disabled by this browser policy.'
    presetCapabilitiesMock.mockResolvedValue(capabilitySnapshot({
      autoPresetId: 'modern',
      unsupported: { compatibility: reason },
    }))
    render(<Toolbar />)
    await openDialog()

    await screen.findByText(`${reason} No codec will be substituted.`)
    expect(profileRadio('Compatibility')).toBeChecked()
    expect(profileRadio('Compatibility')).toBeDisabled()
    expect(profileRadio('Modern')).not.toBeChecked()
    expect(screen.getByText('MP4 · H.264/AVC · AAC · stereo')).toBeInTheDocument()
    expect(screen.queryByText('WebM · AV1 · Opus · stereo')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Profile unavailable' })).toBeDisabled()
    flushAnimationFrame()
    expect(screen.getByText(
      `${reason} No codec will be substituted.`,
    ).closest('[role="status"]')).toHaveFocus()
    expect(startMock).not.toHaveBeenCalled()
  })

  test('keeps Auto unavailable instead of inventing a profile when nothing is supported', async () => {
    presetCapabilitiesMock.mockResolvedValue(capabilitySnapshot({
      autoPresetId: null,
      unsupported: {
        compatibility: 'AVC unavailable.',
        web: 'VP9 unavailable.',
        modern: 'AV1 unavailable.',
        hevc: 'HEVC unavailable.',
      },
    }))
    usePreferencesStore.setState({
      exportSelection: { selectionId: 'auto', profile: null },
    })
    render(<Toolbar />)
    await openDialog()

    await screen.findByText(
      'No export profile supports this project in this browser. No codec will be substituted.',
    )
    expect(profileRadio('Auto')).toBeChecked()
    expect(screen.getByRole('button', { name: 'Profile unavailable' })).toBeDisabled()
    expect(startMock).not.toHaveBeenCalled()
  })

  test('visibly resolves Auto and passes that exact profile to export', async () => {
    const modernProfile = exportPresetById('modern').profile
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()

    fireEvent.click(profileRadio('Auto'))

    expect(await screen.findByText(/Auto selected Modern\.$/)).toBeInTheDocument()
    expect(profileRadio('Auto')).toBeChecked()
    expect(screen.getByText('WEBM · AV1 · OPUS · stereo')).toBeInTheDocument()
    fireEvent.click(await readyStartButton())

    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    expect(startMock).toHaveBeenCalledWith(
      modernProfile,
      { onProgress: expect.any(Function) },
    )
  })

  test('checks an advanced edit as one exact custom profile before starting', async () => {
    const expectedProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      videoBitrate: 12_000_000,
    })
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()

    fireEvent.change(screen.getByRole('spinbutton', {
      name: 'Export video bitrate in megabits per second',
    }), { target: { value: '12' } })

    await waitFor(() => {
      expect(customCapabilityMock).toHaveBeenCalledWith(expectedProfile)
    })
    expect(profileRadio('Custom')).toBeChecked()
    expect(await screen.findByText(
      'Ready to export exactly MP4 · H.264/AVC · AAC · stereo.',
    )).toBeInTheDocument()

    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    expect(startMock).toHaveBeenCalledWith(
      expectedProfile,
      { onProgress: expect.any(Function) },
    )
  })

  test('checks and exports the exact audio-off custom profile', async () => {
    const expectedProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      audioCodec: null,
      audioChannelLayout: 'off',
      audioBitrate: null,
      audioBitrateMode: null,
    })
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()

    fireEvent.change(screen.getByRole('combobox', {
      name: 'Export audio channel layout',
    }), { target: { value: 'off' } })

    await waitFor(() => {
      expect(customCapabilityMock).toHaveBeenCalledWith(expectedProfile)
    })
    expect(screen.getByRole('combobox', {
      name: 'Export audio codec',
    })).toBeDisabled()
    expect(screen.getByRole('spinbutton', {
      name: 'Export audio bitrate in kilobits per second',
    })).toBeDisabled()
    expect(await screen.findByText(
      'Ready to export exactly MP4 · H.264/AVC · No audio.',
    )).toBeInTheDocument()

    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    expect(startMock).toHaveBeenCalledWith(
      expectedProfile,
      { onProgress: expect.any(Function) },
    )
  })

  test('keeps an invalid numeric draft accessible and disables Start', async () => {
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()
    const bitrate = screen.getByRole('spinbutton', {
      name: 'Export video bitrate in megabits per second',
    })

    fireEvent.change(bitrate, { target: { value: '0.05' } })

    expect(bitrate).toHaveAttribute('aria-invalid', 'true')
    expect(bitrate).toHaveAccessibleDescription('Enter 0.1–200 Mbps.')
    expect(screen.getByText(
      'Fix the invalid advanced value before exporting.',
    )).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Profile unavailable' })).toBeDisabled()
    expect(customCapabilityMock).not.toHaveBeenCalled()
    expect(startMock).not.toHaveBeenCalled()
  })

  test('shows a capability load error and retries the check', async () => {
    presetCapabilitiesMock
      .mockRejectedValueOnce(new Error('Capability worker failed'))
      .mockResolvedValueOnce(SUPPORTED_CAPABILITIES)
    render(<Toolbar />)
    await openDialog()

    expect(await screen.findByText(
      'Could not check export support: Capability worker failed',
    )).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Profile unavailable' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', {
      name: 'Retry capability check',
    }))

    expect(await readyStartButton()).toBeEnabled()
    expect(presetCapabilitiesMock).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/Could not check export support/)).not.toBeInTheDocument()
  })

  test('ignores a stale custom result after a newer edit resolves', async () => {
    const first = deferred<{
      profile: Readonly<ExportProfile>
      supported: boolean
      reason: string | null
    }>()
    const second = deferred<{
      profile: Readonly<ExportProfile>
      supported: boolean
      reason: string | null
    }>()
    customCapabilityMock.mockImplementation((profile) => {
      if (profile.videoBitrate === 10_000_000) return first.promise
      if (profile.videoBitrate === 12_000_000) return second.promise
      throw new Error(`Unexpected bitrate ${profile.videoBitrate}`)
    })
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()
    const bitrate = screen.getByRole('spinbutton', {
      name: 'Export video bitrate in megabits per second',
    })

    fireEvent.change(bitrate, { target: { value: '10' } })
    await waitFor(() => expect(customCapabilityMock).toHaveBeenCalledTimes(1))
    fireEvent.change(bitrate, { target: { value: '12' } })
    await waitFor(() => expect(customCapabilityMock).toHaveBeenCalledTimes(2))
    const oldProfile = customCapabilityMock.mock.calls[0][0]
    const currentProfile = customCapabilityMock.mock.calls[1][0]

    await act(async () => {
      second.resolve({
        profile: currentProfile,
        supported: true,
        reason: null,
      })
      await second.promise
    })
    expect(await readyStartButton()).toBeEnabled()

    await act(async () => {
      first.resolve({
        profile: oldProfile,
        supported: false,
        reason: 'Stale encoder rejection',
      })
      await first.promise
    })
    expect(screen.queryByText(/Stale encoder rejection/)).not.toBeInTheDocument()
    expect(screen.getByText(
      'Ready to export exactly MP4 · H.264/AVC · AAC · stereo.',
    )).toBeInTheDocument()
    expect(await readyStartButton()).toBeEnabled()
  })

  test('explains an empty timeline and never starts the controller', async () => {
    useDocumentStore.getState().setDoc(doc(false))
    render(<Toolbar />)
    await openDialog()

    expect(screen.getByText(/add a clip to the timeline/i)).toBeInTheDocument()
    expect(await readyStartButton()).toBeDisabled()
    fireEvent.click(await readyStartButton())
    expect(startMock).not.toHaveBeenCalled()
  })

  test('lists referenced offline media and disables export until relinked', async () => {
    useMediaStore.getState().disconnectAsset('asset-1')
    render(<Toolbar />)
    await openDialog()

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Reconnect 1 offline source before exporting: source.mp4.',
    )
    expect(screen.getByRole('button', {
      name: 'Reconnect media to export',
    })).toBeDisabled()
    expect(startMock).not.toHaveBeenCalled()
  })

  test('audio off does not require an offline audio-only source', async () => {
    const voiceClip: Clip = {
      ...clip(),
      id: 'clip-audio',
      assetId: 'asset-audio',
      name: 'voice.wav',
    }
    const voiceAsset: MediaAsset = {
      ...asset(),
      id: 'asset-audio',
      fileName: 'voice.wav',
      mimeType: 'audio/wav',
      objectUrl: 'blob:voice',
      kind: 'audio',
      frameRate: null,
      width: null,
      height: null,
      decoderConfigB64: null,
    }
    useDocumentStore.getState().setDoc({
      ...doc(),
      tracks: [track([clip()]), audioTrack([voiceClip])],
    })
    useMediaStore.getState().addAsset(voiceAsset)
    useMediaStore.getState().disconnectAsset('asset-audio')
    render(<Toolbar />)
    await openDialog()

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Reconnect 1 offline source before exporting: voice.wav.',
    )
    fireEvent.change(screen.getByRole('combobox', {
      name: 'Export audio channel layout',
    }), { target: { value: 'off' } })

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
    expect(await readyStartButton()).toBeEnabled()
  })
})

describe('Export dialog lifecycle', () => {
  test('picks before loading the controller and reports a committed direct file', async () => {
    const fileProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      destination: 'file',
    })
    const capability: ExportFileDestinationCapability = {
      fileName: 'final-cut.mp4',
      takeFileHandle: vi.fn(() => {
        throw new Error('The UI must not consume the native file handle')
      }),
    }
    const picker = deferred<Awaited<ReturnType<
      typeof requestExportFileDestination
    >>>()
    const order: string[] = []
    requestFileDestinationMock.mockImplementation(() => {
      order.push('picker')
      return picker.promise
    })
    startMock.mockImplementation(async () => {
      order.push('start')
      return directFileResult(fileProfile, 'final-cut.mp4')
    })
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()

    fireEvent.change(screen.getByRole('combobox', {
      name: 'Export destination',
    }), { target: { value: 'file' } })
    await waitFor(() => expect(customCapabilityMock).toHaveBeenCalledWith(
      fileProfile,
    ))
    const start = await screen.findByRole('button', {
      name: 'Choose file and export',
    })
    fireEvent.click(start)

    expect(requestFileDestinationMock).toHaveBeenCalledWith(
      fileProfile,
      'My - Rough- Cut.mp4',
    )
    expect(order).toEqual(['picker'])
    expect(startMock).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', {
      name: 'Waiting for file selection…',
    })).toBeDisabled()

    await act(async () => {
      picker.resolve({ status: 'selected', destination: capability })
      await picker.promise
    })

    await screen.findByText('Export saved')
    expect(order).toEqual(['picker', 'start'])
    expect(startMock).toHaveBeenCalledWith(fileProfile, {
      onProgress: expect.any(Function),
      fileDestination: capability,
    })
    expect(screen.getByText(
      'Your MP4 was written directly to final-cut.mp4.',
    )).toBeInTheDocument()
    await waitFor(() => expect(rafCallbacks.size).toBeGreaterThan(0))
    flushAnimationFrame()
    expect(screen.getByRole('button', { name: 'Export another' })).toHaveFocus()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  test('reuses the file profile after picker cancellation and starts from a fresh selection', async () => {
    const fileProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      destination: 'file',
    })
    const capability: ExportFileDestinationCapability = {
      fileName: 'retry.mp4',
      takeFileHandle: vi.fn(() => {
        throw new Error('The UI must not consume the native file handle')
      }),
    }
    requestFileDestinationMock
      .mockResolvedValueOnce({ status: 'cancelled' })
      .mockResolvedValueOnce({ status: 'selected', destination: capability })
    startMock.mockResolvedValue(directFileResult(fileProfile, 'retry.mp4'))
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()
    fireEvent.change(screen.getByRole('combobox', {
      name: 'Export destination',
    }), { target: { value: 'file' } })
    await waitFor(() => expect(customCapabilityMock).toHaveBeenCalledWith(
      fileProfile,
    ))

    fireEvent.click(await screen.findByRole('button', {
      name: 'Choose file and export',
    }))

    expect(await screen.findByText('No file selected.')).toBeInTheDocument()
    expect(startMock).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox', { name: 'Export destination' }))
      .toHaveValue('file')
    expect(screen.getByRole('button', { name: 'Choose file and export' }))
      .toBeEnabled()

    fireEvent.click(screen.getByRole('button', {
      name: 'Choose file and export',
    }))

    expect(await screen.findByText('Export saved')).toBeInTheDocument()
    expect(requestFileDestinationMock).toHaveBeenCalledTimes(2)
    expect(requestFileDestinationMock).toHaveBeenNthCalledWith(
      2,
      fileProfile,
      'My - Rough- Cut.mp4',
    )
    expect(startMock).toHaveBeenCalledOnce()
    expect(startMock).toHaveBeenCalledWith(fileProfile, {
      onProgress: expect.any(Function),
      fileDestination: capability,
    })
    expect(screen.getByText(
      'Your MP4 was written directly to retry.mp4.',
    )).toBeInTheDocument()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  test.each([
    {
      label: 'a discarded ordinary failure',
      failure: new Error('disk full'),
      expected:
        'disk full No partial video was kept; the selected file may remain empty.',
      forbidden: 'selected file may be incomplete',
    },
    {
      label: 'a failed abort',
      failure: new DirectFileAbortError(
        new Error('disk full'),
        new Error('abort failed'),
      ),
      expected:
        'Could not discard the selected export file; the selected file may be incomplete.',
      forbidden: 'No partial video was kept',
    },
  ])('keeps direct-file failure copy honest for $label', async ({
    failure,
    expected,
    forbidden,
  }) => {
    const fileProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, {
      destination: 'file',
    })
    const capability: ExportFileDestinationCapability = {
      fileName: 'failed.mp4',
      takeFileHandle: vi.fn(() => {
        throw new Error('The UI must not consume the native file handle')
      }),
    }
    requestFileDestinationMock.mockResolvedValue({
      status: 'selected',
      destination: capability,
    })
    startMock.mockRejectedValue(failure)
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()
    fireEvent.change(screen.getByRole('combobox', {
      name: 'Export destination',
    }), { target: { value: 'file' } })
    await waitFor(() => expect(customCapabilityMock).toHaveBeenCalledWith(
      fileProfile,
    ))

    fireEvent.click(await screen.findByRole('button', {
      name: 'Choose file and export',
    }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(expected)
    expect(alert).not.toHaveTextContent(forbidden)
    expect(startMock).toHaveBeenCalledWith(fileProfile, {
      onProgress: expect.any(Function),
      fileDestination: capability,
    })
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  test('starts once, coalesces progress bursts, and waits for the real result', async () => {
    const completion = deferred<ExportResult | undefined>()
    let callbacks: ExportCallbacks | undefined
    startMock.mockImplementation((_settings, nextCallbacks) => {
      callbacks = nextCallbacks
      return completion.promise
    })
    render(<Toolbar />)
    await openDialog()
    const start = await readyStartButton()
    flushAnimationFrame()

    act(() => {
      start.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      start.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    flushAnimationFrame()
    expect(screen.getByRole('button', { name: 'Cancel export' })).toHaveFocus()
    expect(startMock).toHaveBeenCalledWith(
      DEFAULT_EXPORT_PROFILE,
      { onProgress: expect.any(Function) },
    )
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('progressbar')).toHaveValue(0)

    act(() => {
      callbacks?.onProgress?.(0.1)
      callbacks?.onProgress?.(0.2)
      callbacks?.onProgress?.(0.3)
    })
    expect(rafCallbacks.size).toBe(1)
    expect(screen.getByRole('progressbar')).toHaveValue(0)
    flushAnimationFrame()
    expect(screen.getByRole('progressbar')).toHaveValue(0.3)
    expect(screen.getByText('30%')).toBeInTheDocument()

    act(() => callbacks?.onProgress?.(1))
    expect(screen.getByRole('progressbar')).toHaveValue(1)
    expect(screen.getByText('100%')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Download/ })).not.toBeInTheDocument()
    expect(URL.createObjectURL).not.toHaveBeenCalled()

    await act(async () => {
      completion.resolve(undefined)
      await completion.promise
    })
    expect(screen.getByText('Export cancelled')).toBeInTheDocument()
  })

  test('creates a typed WebM download with a dynamic filename and revokes it on close', async () => {
    const webProfile = exportPresetById('web').profile
    useDocumentStore.getState().setDoc({ ...doc(), name: 'CON.txt' })
    startMock.mockResolvedValue(exportResult(webProfile))
    render(<Toolbar />)
    const trigger = screen.getByRole('button', { name: 'Export' })
    await openDialog()
    await readyStartButton()
    fireEvent.click(profileRadio('Web'))
    fireEvent.click(await readyStartButton())

    const download = await screen.findByRole('link', { name: 'Download WebM' })
    await waitFor(() => expect(rafCallbacks.size).toBeGreaterThan(0))
    flushAnimationFrame()
    expect(download).toHaveFocus()
    expect(screen.getByText('Your WebM is ready to download.')).toBeInTheDocument()
    expect(startMock).toHaveBeenCalledWith(
      webProfile,
      { onProgress: expect.any(Function) },
    )
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob
    expect(blob).toBeInstanceOf(Blob)
    expect(blob).toMatchObject({ size: 4, type: 'video/webm' })
    expect(download).toHaveAttribute('href', 'blob:finished-export')
    expect(download).toHaveAttribute('download', 'myrelith-CON.txt.webm')

    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:finished-export')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    flushAnimationFrame()
    expect(trigger).toHaveFocus()
  })

  test('cancels once, stays visible through cleanup, and creates no download', async () => {
    const completion = deferred<ExportResult | undefined>()
    startMock.mockReturnValue(completion.promise)
    render(<Toolbar />)
    await openDialog()
    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())

    const dialog = screen.getByRole('dialog')
    fireEvent.click(dialog)
    expect(cancelMock).not.toHaveBeenCalled()
    expect(dialog).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }))
    await waitFor(() => expect(cancelMock).toHaveBeenCalledOnce())
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled()

    await act(async () => {
      completion.resolve(undefined)
      await completion.promise
    })
    expect(screen.getByText('Export cancelled')).toBeInTheDocument()
    flushAnimationFrame()
    expect(screen.getByRole('button', { name: 'Back to settings' })).toHaveFocus()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(screen.queryByRole('link', { name: /Download/ })).not.toBeInTheDocument()
  })

  test('shows the pipeline error and a retry clears it', async () => {
    startMock
      .mockRejectedValueOnce(new Error('AVC encoding is not supported'))
      .mockResolvedValueOnce(undefined)
    render(<Toolbar />)
    await openDialog()
    fireEvent.click(await readyStartButton())

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'AVC encoding is not supported',
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Retry export' }))
    await waitFor(() => expect(startMock).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(await screen.findByText('Export cancelled')).toBeInTheDocument()
  })

  test('unmounting an active export requests controller cleanup', async () => {
    const completion = deferred<ExportResult | undefined>()
    startMock.mockReturnValue(completion.promise)
    const { unmount } = render(<Toolbar />)
    await openDialog()
    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())

    unmount()
    await waitFor(() => expect(cancelMock).toHaveBeenCalledOnce())
    await act(async () => {
      completion.resolve(undefined)
      await completion.promise
    })
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  test('cancels locally before the lazy controller has started a run', async () => {
    const completion = deferred<ExportResult | undefined>()
    startMock.mockReturnValue(completion.promise)
    render(<Toolbar />)
    await openDialog()

    fireEvent.click(await readyStartButton())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }))

    expect(screen.getByText('Export cancelled')).toBeInTheDocument()
    expect(startMock).not.toHaveBeenCalled()
    expect(cancelMock).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(startMock).not.toHaveBeenCalled()
  })

  test('a stale pre-controller cancellation cannot disable a same-tick retry', async () => {
    const completion = deferred<ExportResult | undefined>()
    startMock.mockReturnValue(completion.promise)
    render(<Toolbar />)
    await openDialog()

    fireEvent.click(await readyStartButton())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start export' }))

    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }))
    await waitFor(() => expect(cancelMock).toHaveBeenCalledOnce())
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled()

    await act(async () => {
      completion.resolve(undefined)
      await completion.promise
    })
    expect(screen.getByText('Export cancelled')).toBeInTheDocument()
  })

  test('owns one plugin preparation across same-tick Start activations', async () => {
    const preparation = deferred<ReturnType<typeof readyPrepared>>()
    const port = preparedPort({ prepare: vi.fn(() => preparation.promise) })
    renderPluginToolbar()
    await openDialog()
    const start = await readyStartButton()

    fireEvent.click(start)
    fireEvent.click(start)

    await waitFor(() => expect(port.prepare).toHaveBeenCalledOnce())
    expect(start).toBeDisabled()
    await act(async () => {
      preparation.resolve(readyPrepared())
      await preparation.promise
    })
    await waitFor(() => expect(port.start).toHaveBeenCalledOnce())
  })

  test('lets Close cancel a prepared attempt while it is still fenced', async () => {
    const preparation = deferred<ReturnType<typeof readyPrepared>>()
    const port = preparedPort({ prepare: vi.fn(() => preparation.promise) })
    renderPluginToolbar()
    await openDialog()
    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(port.prepare).toHaveBeenCalledOnce())

    fireEvent.click(screen.getByRole('button', { name: 'Close export dialog' }))
    await waitFor(() => expect(port.cancel).toHaveBeenCalledWith('plugin-export-dialog-closed'))
    await act(async () => {
      preparation.resolve(readyPrepared())
      await preparation.promise
    })

    expect(port.start).not.toHaveBeenCalled()
  })

  test('cancels a deferred prepared attempt during unmount', async () => {
    const preparation = deferred<ReturnType<typeof readyPrepared>>()
    const port = preparedPort({ prepare: vi.fn(() => preparation.promise) })
    const { unmount } = renderPluginToolbar()
    await openDialog()
    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(port.prepare).toHaveBeenCalledOnce())

    unmount()
    await waitFor(() => expect(port.cancel).toHaveBeenCalledOnce())
    await act(async () => {
      preparation.resolve(readyPrepared())
      await preparation.promise
    })
    expect(port.start).not.toHaveBeenCalled()
  })

  test('invalidates a deferred prepared attempt when its profile changes', async () => {
    const preparation = deferred<ReturnType<typeof readyPrepared>>()
    const port = preparedPort({ prepare: vi.fn(() => preparation.promise) })
    renderPluginToolbar()
    await openDialog()
    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(port.prepare).toHaveBeenCalledOnce())

    fireEvent.click(profileRadio('Web'))
    await waitFor(() => expect(port.cancel).toHaveBeenCalledOnce())
    await act(async () => {
      preparation.resolve(readyPrepared('stale-profile-token'))
      await preparation.promise
    })

    expect(port.start).not.toHaveBeenCalled()
    expect(screen.queryByText('Plugin checks complete. Choose a file to begin this prepared export.')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  test('ignores stale prepared errors and blocker reviews after Close', async () => {
    const errorPreparation = deferred<ReturnType<typeof readyPrepared>>()
    const port = preparedPort({ prepare: vi.fn(() => errorPreparation.promise) })
    renderPluginToolbar()
    await openDialog()
    fireEvent.click(await readyStartButton())
    cleanup()
    await act(async () => {
      errorPreparation.reject(new Error('stale prepare failure'))
      await errorPreparation.promise.catch(() => undefined)
    })

    renderPluginToolbar()
    await openDialog()
    const blockPreparation = deferred<ReturnType<typeof blockedPrepared>>()
    ;(port.prepare as ReturnType<typeof vi.fn>).mockImplementationOnce(() => blockPreparation.promise)
    fireEvent.click(await readyStartButton())
    cleanup()
    await act(async () => {
      blockPreparation.resolve(blockedPrepared())
      await blockPreparation.promise
    })
    expect(screen.queryByText(/Plugin export review/)).not.toBeInTheDocument()
  })

  test('keeps direct-file selection as the separate prepared-export gesture', async () => {
    const fileProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, { destination: 'file' })
    usePreferencesStore.setState({ exportSelection: { selectionId: 'custom', profile: fileProfile } })
    const destination = {
      fileName: `chosen.${fileProfile.fileExtension}`,
      takeFileHandle: () => ({}) as FileSystemFileHandle,
    } satisfies ExportFileDestinationCapability
    requestFileDestinationMock.mockResolvedValue({ status: 'selected', destination })
    const port = preparedPort({
      prepare: vi.fn().mockResolvedValue(readyPrepared()),
      start: vi.fn().mockResolvedValue(directFileResult(fileProfile)),
    })
    renderPluginToolbar()
    await openDialog()
    const choose = await screen.findByRole('button', { name: 'Choose file and export' })

    fireEvent.click(choose)
    await waitFor(() => expect(port.prepare).toHaveBeenCalledOnce())
    expect(requestFileDestinationMock).not.toHaveBeenCalled()
    fireEvent.click(choose)
    await waitFor(() => expect(requestFileDestinationMock).toHaveBeenCalledOnce())
    await waitFor(() => expect(port.start).toHaveBeenCalledOnce())
  })

  test('refreshes a retained direct-file preparation after its profile changes', async () => {
    const fileProfile = updateExportProfile(DEFAULT_EXPORT_PROFILE, { destination: 'file' })
    const webFileProfile = updateExportProfile(exportPresetById('modern').profile, {
      destination: 'file',
    })
    usePreferencesStore.setState({ exportSelection: { selectionId: 'custom', profile: fileProfile } })
    const destination = {
      fileName: 'chosen.webm',
      takeFileHandle: () => ({}) as FileSystemFileHandle,
    } satisfies ExportFileDestinationCapability
    requestFileDestinationMock.mockResolvedValue({ status: 'selected', destination })
    const port = preparedPort({
      prepare: vi.fn()
        .mockResolvedValueOnce(readyPrepared('old-file-token'))
        .mockResolvedValueOnce(readyPrepared('new-file-token')),
      start: vi.fn().mockResolvedValue(directFileResult(webFileProfile)),
    })
    renderPluginToolbar()
    await openDialog()
    fireEvent.click(await screen.findByRole('button', { name: 'Choose file and export' }))
    await waitFor(() => expect(port.prepare).toHaveBeenCalledOnce())

    fireEvent.change(screen.getByRole('combobox', { name: 'Export container' }), {
      target: { value: 'webm' },
    })
    await waitFor(() => expect(port.cancel).toHaveBeenCalledOnce())
    const choose = await screen.findByRole('button', { name: 'Choose file and export' })
    fireEvent.click(choose)
    await waitFor(() => expect(port.prepare).toHaveBeenCalledTimes(2))
    expect(preparedPortMocks.prepare.mock.calls[1]?.[0]).toMatchObject({
      container: 'webm',
      destination: 'file',
      fileExtension: 'webm',
    })
    expect(requestFileDestinationMock).not.toHaveBeenCalled()

    fireEvent.click(choose)
    await waitFor(() => expect(requestFileDestinationMock).toHaveBeenCalledWith(
      expect.objectContaining({ container: 'webm', fileExtension: 'webm' }),
      'My - Rough- Cut.webm',
    ))
    await waitFor(() => expect(port.start).toHaveBeenCalledWith('new-file-token', expect.objectContaining({
      fileDestination: destination,
    })))
  })

  test('refreshes a consumed prepared token after its start rejects', async () => {
    const rejection = deferred<ExportResult>()
    const port = preparedPort({
      prepare: vi.fn()
        .mockResolvedValueOnce(readyPrepared('invalid-token'))
        .mockResolvedValueOnce(readyPrepared('fresh-token')),
      start: vi.fn()
        .mockImplementationOnce(() => rejection.promise)
        .mockResolvedValueOnce(exportResult(DEFAULT_EXPORT_PROFILE)),
    })
    renderPluginToolbar()
    await openDialog()
    fireEvent.click(await readyStartButton())
    await waitFor(() => expect(port.start).toHaveBeenCalledWith('invalid-token', expect.any(Object)))
    await act(async () => {
      rejection.reject(new Error('prepared attempt expired'))
      await rejection.promise.catch(() => undefined)
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Retry export' }))

    await waitFor(() => expect(port.prepare).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(port.start).toHaveBeenCalledWith('fresh-token', expect.any(Object)))
    expect(port.cancel).toHaveBeenCalledWith('plugin-export-start-failed')
  })

  test('dismissing the inline plugin block returns focus to the export trigger', async () => {
    preparedPort({ prepare: vi.fn().mockResolvedValue(blockedPrepared()) })
    renderPluginToolbar()
    await openDialog()
    const start = await readyStartButton()
    fireEvent.click(start)
    const back = await screen.findByRole('button', { name: 'Back to editor' })
    back.focus()
    fireEvent.click(back)
    expect(start).toHaveFocus()
  })

  test('fences a deferred reviewed bypass approval through unmount', async () => {
    const approval = deferred<ReturnType<typeof readyPrepared>>()
    const port = preparedPort({
      prepare: vi.fn().mockResolvedValue(blockedPrepared()),
      approveReviewedBlockers: vi.fn(() => approval.promise),
    })
    const { unmount } = renderPluginToolbar()
    await openDialog()
    fireEvent.click(await readyStartButton())
    fireEvent.click(await screen.findByRole('button', { name: /Review bypass/ }))
    fireEvent.click(screen.getByRole('checkbox', {
      name: /I understand these exact effects will be omitted/i,
    }))
    fireEvent.click(screen.getByRole('button', { name: 'Export with listed plugins bypassed' }))
    await waitFor(() => expect(port.approveReviewedBlockers).toHaveBeenCalledOnce())
    expect(screen.getByRole('button', { name: 'Back to blocked effects' })).toBeDisabled()

    unmount()
    await waitFor(() => expect(port.cancel).toHaveBeenCalled())
    await act(async () => {
      approval.resolve(readyPrepared())
      await approval.promise
    })
    expect(port.start).not.toHaveBeenCalled()
  })
})

describe('Export dialog alternative delivery', () => {
  test('offers PNG and audio-only, and keeps alpha disabled until a local proof exists', async () => {
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()

    expect(screen.getByRole('radio', { name: 'MP4 / WebM video' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'PNG image sequence' })).toBeEnabled()
    expect(screen.getByRole('radio', { name: 'Audio only' })).toBeEnabled()
    expect(screen.getByRole('radio', { name: /Alpha video/ })).toBeDisabled()
    expect(screen.getByRole('checkbox', {
      name: /Include chapter sidecar JSON/,
    })).not.toBeChecked()
  })

  test('starts a PNG sequence download with the tagged image-sequence profile', async () => {
    startMock.mockResolvedValue({
      destination: 'download',
      kind: 'image-sequence',
      buffer: new Uint8Array([1, 2, 3, 4]).buffer,
      mimeType: 'application/zip',
      fileExtension: 'zip',
      label: 'PNG sequence',
      completion: 'complete',
    })
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()
    fireEvent.click(screen.getByRole('radio', { name: 'PNG image sequence' }))
    expect(await screen.findByText('image/png · .zip')).toBeInTheDocument()
    expect(screen.getByText('Depends on written frames')).toBeInTheDocument()
    fireEvent.click(await readyStartButton())

    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'image-sequence',
        format: 'png',
        destination: 'download',
        fileNamePrefix: 'frame',
      }),
      { onProgress: expect.any(Function) },
    )
    expect(await screen.findByRole('link', { name: 'Download PNG sequence' })).toBeInTheDocument()
  })

  test('starts WAV audio-only without a video profile', async () => {
    startMock.mockResolvedValue({
      destination: 'download',
      kind: 'audio-only',
      buffer: new Uint8Array([1, 2, 3, 4]).buffer,
      mimeType: 'audio/wav',
      fileExtension: 'wav',
      label: 'WAV',
      completion: 'complete',
    })
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()
    fireEvent.click(screen.getByRole('radio', { name: 'Audio only' }))
    expect(await screen.findByText('audio/wav · .wav')).toBeInTheDocument()
    fireEvent.click(await readyStartButton())

    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    expect(startMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'audio-only',
        codec: 'pcm-s16',
        container: 'wav',
      }),
      { onProgress: expect.any(Function) },
    )
    expect(settingsCapabilityMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'audio-only', codec: 'pcm-s16' }),
    )
  })

  test('passes chapter sidecar on classic video only when the checkbox is on', async () => {
    startMock.mockResolvedValue(exportResult(DEFAULT_EXPORT_PROFILE))
    render(<Toolbar />)
    await openDialog()
    await readyStartButton()
    fireEvent.click(screen.getByRole('checkbox', {
      name: /Include chapter sidecar JSON/,
    }))
    fireEvent.click(await readyStartButton())

    await waitFor(() => expect(startMock).toHaveBeenCalledOnce())
    expect(startMock).toHaveBeenCalledWith(
      DEFAULT_EXPORT_PROFILE,
      {
        onProgress: expect.any(Function),
        chapters: { mode: 'sidecar' },
      },
    )
  })
})
