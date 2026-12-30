import { CURRENT_TIMELINE_SCHEMA_VERSION } from '../domain/projectFile'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Clip, TimelineDoc } from '../domain/schema'
import { useDocumentStore } from '../state/documentStore'
import {
  INITIAL_PROJECT_SESSION_STATE,
  useProjectSessionStore,
} from '../state/projectSessionStore'
import { useTransportStore } from '../state/transportStore'
import {
  INITIAL_WORKSPACE_LAYOUT,
  useWorkspaceLayoutStore,
} from '../state/workspaceLayoutStore'
import {
  resetDocumentStoreForTest,
  resetTransportStoreForTest,
} from '../test/storeFixtures'
import EditorShell from './EditorShell'

const previewMocks = vi.hoisted(() => ({
  setPreviewPluginBinding: vi.fn(),
}))

const multicamAlignmentMocks = vi.hoisted(() => ({
  release: null as (() => Promise<void>) | null,
}))

vi.mock('./multicamAlignmentController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./multicamAlignmentController')>()
  return {
    ...actual,
    initMulticamAlignment: () => multicamAlignmentMocks.release
      ? Promise.resolve(multicamAlignmentMocks.release)
      : actual.initMulticamAlignment(),
  }
})

vi.mock('../app/previewController', () => ({
  disposePreview: vi.fn(),
  initPreview: vi.fn(),
  setPreviewViewport: vi.fn(),
  setPreviewPluginBinding: previewMocks.setPreviewPluginBinding,
}))

function makeClip(id: string, startFrame: number): Clip {
  return {
    id,
    assetId: 'asset-editor-shell-selection',
    name: id,
    sourceMode: 'timed',
    sourceRange: { startFrame: 0, durationFrames: 30 },
    timelineRange: { startFrame, durationFrames: 30 },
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

function makeDocument(): TimelineDoc {
  return {
    schemaVersion: CURRENT_TIMELINE_SCHEMA_VERSION,
    id: 'doc-editor-shell-selection',
    name: 'Editor shell selection fixture',
    frameRate: { num: 30, den: 1 },
    width: 1920,
    height: 1080,
    audioSampleRate: 48_000,
    tracks: [
      {
        id: 'V1',
        kind: 'video',
        name: 'V1',
        clips: [makeClip('clipA', 0), makeClip('clipB', 60)],
        transitions: [],
        hidden: false,
        muted: false,
        solo: false,
        locked: false,
      },
    ],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectSessionStore.setState({
    ...INITIAL_PROJECT_SESSION_STATE,
    screen: 'editor',
  })
  resetTransportStoreForTest()
  resetDocumentStoreForTest(makeDocument())
  useWorkspaceLayoutStore.setState({ ...INITIAL_WORKSPACE_LAYOUT })
})

// Mount effects load project capabilities and publish asynchronous updates.
function renderShell(closing = false) {
  return act(async () => render(<EditorShell closing={closing} />))
}

describe('EditorShell', () => {
  test('binds the production plugin controller to preview for the editor lifetime', () => {
    const { unmount } = render(<EditorShell closing={false} />)

    expect(previewMocks.setPreviewPluginBinding).toHaveBeenCalledWith(
      expect.objectContaining({
        getContributionSnapshot: expect.any(Function),
        getEffectBridgeHandler: expect.any(Function),
      }),
    )
    unmount()
    expect(previewMocks.setPreviewPluginBinding).toHaveBeenLastCalledWith(null)
  })

  test('logs a failed multicam alignment release instead of leaving it unhandled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    multicamAlignmentMocks.release = async () => { throw new Error('dispose failed') }
    try {
      const { unmount } = render(<EditorShell closing={false} />)
      await act(async () => { await Promise.resolve() })
      unmount()
      await act(async () => { await Promise.resolve() })
      expect(warn).toHaveBeenCalledWith(
        '[EditorShell] multicam alignment cleanup failed:',
        expect.objectContaining({ message: 'dispose failed' }),
      )
    } finally {
      multicamAlignmentMocks.release = null
      warn.mockRestore()
    }
  })

  test('renders every editor panel area', async () => {
    const { container } = await renderShell()

    expect(screen.getByText('Myrelith')).toBeInTheDocument()
    expect(container.querySelector('.media-pool')).not.toBeNull()
    expect(screen.getByTestId('preview-canvas')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Insert edit' })).toBeInTheDocument()
    expect(container.querySelector('.inspector-empty-title')).not.toBeNull()
    expect(screen.getByRole('region', { name: 'Audio mixer' })).toBeInTheDocument()
    expect(screen.getByTestId('timeline-root')).toBeInTheDocument()
    expect(
      screen.getByRole('group', { name: 'Timeline zoom controls' }),
    ).toBeInTheDocument()

    const shell = container.querySelector('.app-shell')
    expect(shell).not.toBeNull()
    for (const area of [
      'area-toolbar',
      'area-workspace',
      'area-media-pool',
      'area-preview',
      'area-inspector',
      'area-timeline',
    ]) {
      expect(shell?.querySelector(`.${area}`)).not.toBeNull()
    }
    expect(
      shell?.querySelector('.area-transport > .timeline-zoom-controls'),
    ).not.toBeNull()
    expect(screen.getAllByRole('separator')).toHaveLength(3)
  })

  test('docks multicam controls in the scrollable inspector instead of covering the monitor', async () => {
    const { container } = await renderShell()

    const controls = screen.getByRole('region', { name: 'Manual-sync multicam' })
    expect(container.querySelector('#workspace-inspector-panel')).toContainElement(controls)
    expect(container.querySelector('.area-preview')).not.toContainElement(controls)
    expect(container.querySelector('.area-workspace')).not.toContainElement(controls)
  })

  test('file drags over the editor never navigate, while link drags stay untouched', async () => {
    await renderShell()
    const fileOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(fileOver, 'dataTransfer', {
      value: {
        types: ['Files'],
        items: [{ kind: 'file', type: 'video/mp4' }],
        dropEffect: 'none',
      },
    })
    window.dispatchEvent(fileOver)
    expect(fileOver.defaultPrevented).toBe(true)

    const fileDrop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(fileDrop, 'dataTransfer', {
      value: {
        types: ['Files'],
        items: [{ kind: 'file', type: 'video/mp4' }],
        files: [],
        dropEffect: 'none',
      },
    })
    window.dispatchEvent(fileDrop)
    expect(fileDrop.defaultPrevented).toBe(true)

    const linkOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(linkOver, 'dataTransfer', {
      value: {
        types: ['text/uri-list'],
        items: [{ kind: 'string', type: 'text/uri-list' }],
        dropEffect: 'none',
      },
    })
    window.dispatchEvent(linkOver)
    expect(linkOver.defaultPrevented).toBe(false)
  })

  test('dropping a file outside a valid editor target clears the placement marker', async () => {
    const { container } = render(<EditorShell closing={false} />)
    const file = new File(['video'], 'take.mp4', { type: 'video/mp4' })
    const dataTransfer = {
      types: ['Files'],
      items: [{
        kind: 'file',
        type: file.type,
        getAsFile: () => file,
      }],
      files: [file],
      getData: () => '',
      setData: () => {},
      dropEffect: 'none',
      effectAllowed: 'copy',
    }

    fireEvent.dragOver(screen.getByTestId('track-V1'), {
      dataTransfer,
      clientX: 240,
    })
    expect(await screen.findByTestId('media-placement-ghost')).toBeInTheDocument()

    const invalidTarget = container.querySelector('.area-preview')
    expect(invalidTarget).not.toBeNull()
    fireEvent.drop(invalidTarget as Element, { dataTransfer })

    expect(useTransportStore.getState().mediaPlacementPreview).toBeNull()
    expect(screen.queryByTestId('media-placement-ghost')).not.toBeInTheDocument()
  })

  test('collapses and restores mounted panels without losing editor state', async () => {
    useTransportStore.getState().setSelectedClip('clipA')
    const documentBefore = useDocumentStore.getState()
    const { container } = await renderShell()
    const panels = [
      { name: 'Media', selector: '.area-media-pool', scrollTop: 72 },
      { name: 'Inspector', selector: '.area-inspector', scrollTop: 48 },
      { name: 'Timeline', selector: '.area-timeline', scrollTop: 31 },
    ] as const

    for (const panel of panels) {
      const area = container.querySelector<HTMLElement>(panel.selector)
      if (!area) throw new Error(`${panel.name} area missing`)
      area.scrollTop = panel.scrollTop
      const toggle = screen.getByRole('button', { name: panel.name })
      toggle.focus()
      fireEvent.click(toggle)

      expect(toggle).toHaveFocus()
      expect(area).toHaveAttribute('data-collapsed', 'true')
      expect(area).toHaveAttribute('inert')
      expect(area.scrollTop).toBe(panel.scrollTop)
      expect(useTransportStore.getState().selectedClipId).toBe('clipA')
      expect(useDocumentStore.getState().doc).toBe(documentBefore.doc)
      expect(useDocumentStore.getState().past).toBe(documentBefore.past)
      expect(useDocumentStore.getState().future).toBe(documentBefore.future)

      fireEvent.click(toggle)
      expect(toggle).toHaveFocus()
      expect(area).not.toHaveAttribute('data-collapsed')
      expect(area).not.toHaveAttribute('inert')
      expect(area.scrollTop).toBe(panel.scrollTop)
      expect(useTransportStore.getState().selectedClipId).toBe('clipA')
      expect(useDocumentStore.getState().doc).toBe(documentBefore.doc)
      expect(useDocumentStore.getState().past).toBe(documentBefore.past)
      expect(useDocumentStore.getState().future).toBe(documentBefore.future)
    }
  })

  test('applies presets and temporarily expands the focused Inspector', async () => {
    const { container } = await renderShell()
    const shell = container.querySelector<HTMLElement>('.app-shell')
    const mediaArea = container.querySelector('.area-media-pool')
    if (!shell || !mediaArea) throw new Error('Editor workspace missing')

    fireEvent.change(screen.getByRole('combobox', { name: 'Workspace preset' }), {
      target: { value: 'media' },
    })
    expect(useWorkspaceLayoutStore.getState()).toMatchObject({
      preset: 'media',
      mediaWidth: 460,
      inspectorWidth: 240,
    })
    expect(container.querySelector('.workspace-status'))
      .toHaveTextContent('Media workspace applied.')

    const focusInspector = screen.getByRole('button', {
      name: 'Focus Inspector',
    })
    focusInspector.focus()
    fireEvent.click(focusInspector)
    expect(focusInspector).toHaveFocus()
    expect(focusInspector).toHaveAttribute('aria-pressed', 'true')
    expect(mediaArea).toHaveAttribute('data-collapsed', 'true')
    expect(shell.style.getPropertyValue('--workspace-inspector-width'))
      .toBe('520px')

    fireEvent.click(focusInspector)
    expect(mediaArea).not.toHaveAttribute('data-collapsed')
    expect(useWorkspaceLayoutStore.getState().inspectorWidth).toBe(240)
    expect(Number.parseInt(
      shell.style.getPropertyValue('--workspace-inspector-width'),
      10,
    )).toBeGreaterThanOrEqual(180)
  })

  test('keeps Add text with the timeline tools', async () => {
    const { container } = render(<EditorShell closing={false} />)

    const addText = screen.getByRole('button', { name: 'Add text' })
    expect(addText.closest('.transport-tools')).not.toBeNull()
    expect(container.querySelector('.toolbar-actions')?.contains(addText))
      .toBe(false)

    fireEvent.click(addText)
    expect(await screen.findByRole('heading', { name: 'Add text overlay' }))
      .toBeInTheDocument()
  })

  test('docks Animation with timeline tools and opens it without changing the project or clip selection', async () => {
    useTransportStore.getState().setSelectedClip('clipA')
    render(<EditorShell closing={false} />)
    const entry = screen.getByRole('button', { name: 'Animation' })
    expect(screen.getByRole('group', { name: 'timeline tools' })).toContainElement(entry)
    const project = useDocumentStore.getState().project
    fireEvent.click(entry)
    expect(await screen.findByRole('region', { name: 'Animation workspace' })).toBeInTheDocument()
    expect(useDocumentStore.getState().project).toBe(project)
    expect(useTransportStore.getState().selectedClipIds).toEqual(['clipA'])
    expect(entry).toHaveAttribute('aria-expanded', 'true')
  })

  test.each(['Timeline', 'Inspector'])('returns focus to the Timeline Animation entry after closing from %s', async (source) => {
    useTransportStore.getState().setSelectedClip('clipA')
    render(<EditorShell closing={false} />)
    const entry = screen.getByRole('button', { name: 'Animation' })
    const project = useDocumentStore.getState().project
    if (source === 'Inspector') {
      fireEvent.click(screen.getByRole('tab', { name: 'Animation' }))
      fireEvent.click(screen.getByRole('button', { name: 'Open Animation workspace' }))
    } else fireEvent.click(entry)
    expect(await screen.findByRole('region', { name: 'Animation workspace' })).toBeInTheDocument()
    const close = screen.getByRole('button', { name: 'Back to Timeline' })
    close.focus()
    expect(close).toHaveFocus()
    const before = useTransportStore.getState()

    fireEvent.click(close)

    expect(screen.queryByRole('region', { name: 'Animation workspace' })).not.toBeInTheDocument()
    expect(entry).toHaveFocus()
    expect(entry).toHaveAttribute('aria-expanded', 'false')
    expect(useDocumentStore.getState().project).toBe(project)
    expect(useTransportStore.getState()).toMatchObject({
      selectedClipIds: before.selectedClipIds,
      zoom: before.zoom,
      timelineOriginFrame: before.timelineOriginFrame,
    })
  })

  test('does not restore Animation focus into an inert editor while the project closes', async () => {
    const { rerender } = render(<EditorShell closing={false} />)
    const entry = screen.getByRole('button', { name: 'Animation' })
    fireEvent.click(entry)
    expect(await screen.findByRole('region', { name: 'Animation workspace' })).toBeInTheDocument()
    screen.getByRole('button', { name: 'Back to Timeline' }).focus()
    rerender(<EditorShell closing />)
    act(() => useTransportStore.getState().setAnimationWorkspaceOpen(false))
    expect(entry).not.toHaveFocus()
  })

  test('does not steal focus when transport teardown closes Animation without the Back command', async () => {
    render(<EditorShell closing={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Animation' }))
    expect(await screen.findByRole('region', { name: 'Animation workspace' })).toBeInTheDocument()
    const commands = screen.getByRole('button', { name: 'Commands' })
    commands.focus()
    act(() => useTransportStore.getState().setAnimationWorkspaceOpen(false))
    expect(commands).toHaveFocus()
  })

  test.each(['playback', 'viewport'])('does not move focus during unrelated %s updates with Animation open', async (change) => {
    render(<EditorShell closing={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Animation' }))
    expect(await screen.findByRole('region', { name: 'Animation workspace' })).toBeInTheDocument()
    const commands = screen.getByRole('button', { name: 'Commands' })
    commands.focus()
    act(() => {
      if (change === 'playback') useTransportStore.getState().setIsPlaying(true)
      else useTransportStore.getState().setZoom(3)
    })
    expect(commands).toHaveFocus()
  })

  test('owns and releases document-to-selection reconciliation', () => {
    useTransportStore.getState().setSelectedClip('clipA')
    useTransportStore.getState().toggleClipSelection('clipB')
    const { unmount } = render(<EditorShell closing={false} />)

    act(() => useDocumentStore.getState().rippleDelete('clipB'))

    expect(useTransportStore.getState()).toMatchObject({
      selectedClipIds: ['clipA'],
      selectedClipId: 'clipA',
    })

    unmount()
    act(() => useDocumentStore.getState().removeTrack('V1'))
    expect(useTransportStore.getState()).toMatchObject({
      selectedClipIds: ['clipA'],
      selectedClipId: 'clipA',
    })
  })

  test('makes every editing surface inert while the project is closing', async () => {
    const { container } = await renderShell(true)

    const shell = container.querySelector('.app-shell')
    expect(shell).toHaveAttribute('aria-busy', 'true')
    for (const area of [
      'area-media-pool',
      'area-workspace',
      'area-preview',
      'area-inspector',
      'area-transport',
      'area-timeline',
    ]) {
      expect(shell?.querySelector(`.${area}`)).toHaveAttribute('inert')
    }
    expect(shell?.querySelector('.area-toolbar')).not.toHaveAttribute('inert')
    for (const handle of screen.getAllByRole('separator')) {
      expect(handle).toHaveAttribute('aria-disabled', 'true')
      expect(handle).toHaveAttribute('tabindex', '-1')
    }
  })

  test('clears a hover placement preview when the project is replaced', async () => {
    await renderShell()
    act(() => {
      useTransportStore.getState().setMediaPlacementPreview({
        trackId: 'V1',
        startFrame: 12,
        durationFrames: null,
        valid: true,
        phase: 'hover',
      })
      useTransportStore.getState().setMediaPlacementStatus('Importing 1 file.')
    })

    act(() => useDocumentStore.getState().setDoc({
      ...makeDocument(),
      id: 'doc-editor-shell-next',
    }))

    expect(useTransportStore.getState().mediaPlacementPreview).toBeNull()
    expect(useTransportStore.getState().mediaPlacementStatus).toBe('')
  })

  test('window file dragleave invalidates a queued hover preview', async () => {
    await renderShell()
    act(() => {
      useTransportStore.getState().setMediaPlacementPreview({
        trackId: 'V1',
        startFrame: 12,
        durationFrames: null,
        valid: true,
        phase: 'hover',
      })
    })

    const leave = new Event('dragleave', { bubbles: true, cancelable: true })
    Object.defineProperty(leave, 'relatedTarget', { value: null })
    Object.defineProperty(leave, 'dataTransfer', {
      value: {
        types: ['Files'],
        items: [{ kind: 'file', type: 'image/png' }],
      },
    })
    act(() => { window.dispatchEvent(leave) })

    expect(useTransportStore.getState().mediaPlacementPreview).toBeNull()
  })
})
