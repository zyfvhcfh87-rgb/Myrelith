import ConfirmDialogHost from './ConfirmDialogHost'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  saveActiveProject,
  saveActiveProjectAs,
} from '../app/projectPersistenceController'
import { leaveActiveProject } from '../app/projectController'
import {
  INITIAL_PROJECT_SESSION_STATE,
  useProjectSessionStore,
} from '../state/projectSessionStore'
import { useDocumentStore } from '../state/documentStore'
import { useTransportStore } from '../state/transportStore'
import Toolbar from './Toolbar'

vi.mock('../app/projectPersistenceController', () => ({
  saveActiveProject: vi.fn(async () => ({ status: 'saved' })),
  saveActiveProjectAs: vi.fn(async () => ({ status: 'saved' })),
}))

vi.mock('../app/projectController', () => ({
  leaveActiveProject: vi.fn(async () => ({ status: 'ready' })),
}))

vi.mock('./ExportDialog', () => ({
  default: () => <div role="dialog" aria-label="Export project" />,
}))

vi.mock('./OtioInterchangeDialog', () => ({
  default: () => <div role="dialog" aria-label="OTIO interchange" />,
}))

vi.mock('./CollectMediaDialog', () => ({
  default: () => <div role="dialog" aria-label="Collect media" />,
}))

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.mocked(leaveActiveProject).mockResolvedValue({ status: 'ready' })
  useProjectSessionStore.setState({
    ...INITIAL_PROJECT_SESSION_STATE,
    screen: 'editor',
    activeProjectName: 'Toolbar edit',
    hasUnsavedChanges: true,
  })
})

describe('Toolbar project persistence', () => {
  test('shows project state and routes Save, Save As, and Export', async () => {
    render(<Toolbar />)

    expect(screen.getByText('Toolbar edit')).toBeInTheDocument()
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    act(() => {
      useProjectSessionStore.setState({ lastSavedAt: 123 })
    })
    expect(screen.getByText(
      'Copy downloaded · unsaved changes',
    )).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save As' }))
    expect(saveActiveProject).toHaveBeenCalledOnce()
    expect(saveActiveProjectAs).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: 'Collect media' }))
    expect(await screen.findByRole('dialog', { name: 'Collect media' }))
      .toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    expect(await screen.findByRole('dialog', { name: 'Export project' }))
      .toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'OTIO' }))
    expect(await screen.findByRole('dialog', { name: 'OTIO interchange' }))
      .toBeInTheDocument()
  })

  test('opens command discovery from the button or Ctrl/Cmd+K and restores exact focus', async () => {
    render(<Toolbar />)
    const commands = screen.getByRole('button', { name: 'Commands' })
    expect(commands).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K')
    fireEvent.click(commands)
    expect(screen.getByRole('dialog', { name: 'Find a command' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(commands).toHaveFocus())

    const save = screen.getByRole('button', { name: 'Save' })
    save.focus()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    expect(screen.getByRole('searchbox', { name: 'Search commands' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(save).toHaveFocus())
  })

  test('keeps command discovery off document and transport render subscriptions', () => {
    const documentSubscribe = vi.spyOn(useDocumentStore, 'subscribe')
    const transportSubscribe = vi.spyOn(useTransportStore, 'subscribe')
    render(<Toolbar />)
    expect(documentSubscribe).not.toHaveBeenCalled()
    expect(transportSubscribe).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Commands' }))
    expect(documentSubscribe).not.toHaveBeenCalled()
    expect(transportSubscribe).not.toHaveBeenCalled()
  })

  test('guards dirty work before returning to Projects', async () => {
    render(<><Toolbar /><ConfirmDialogHost /></>)

    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })) })
    expect(leaveActiveProject).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave project' })) })
    expect(leaveActiveProject).toHaveBeenCalledOnce()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Projects' })).toBeEnabled()
    })
  })

  test('clean projects leave directly and explain the first Save grants write access', async () => {
    useProjectSessionStore.setState({
      activeProjectFileName: 'Opened.myrelith',
      hasUnsavedChanges: false,
    })
    render(<><Toolbar /><ConfirmDialogHost /></>)

    expect(screen.getByText(
      'Opened · Save to enable live save',
    )).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(leaveActiveProject).toHaveBeenCalledOnce()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Projects' })).toBeEnabled()
    })
  })

  test('disables replacement and save controls during a write, then reports live save', () => {
    render(<Toolbar />)
    act(() => {
      useProjectSessionStore.setState({
        savePhase: 'saving',
        liveSaveEnabled: true,
      })
    })

    expect(screen.getByText('Saving…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Projects' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save As' })).toBeDisabled()

    act(() => {
      useProjectSessionStore.setState({
        savePhase: 'idle',
        hasUnsavedChanges: false,
        lastSavedAt: 123,
      })
    })
    expect(screen.getByText('Saved · live save on')).toBeInTheDocument()
  })

  test('locks project actions while editor cleanup is still running', async () => {
    useProjectSessionStore.setState({ hasUnsavedChanges: false })
    let finish!: () => void
    vi.mocked(leaveActiveProject).mockImplementationOnce(() => new Promise(
      (resolve) => {
        finish = () => resolve({ status: 'ready' })
      },
    ))
    render(<Toolbar />)

    fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
    expect(screen.getByText('Returning to Projects…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Projects' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save As' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled()

    await act(async () => {
      finish()
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: 'Projects' })).toBeEnabled()
  })

  test('surfaces save failures without hiding the detailed cause', () => {
    useProjectSessionStore.setState({
      savePhase: 'error',
      saveError: 'Could not save the project: disk full',
    })
    render(<Toolbar />)

    expect(screen.getByRole('alert')).toHaveTextContent('Save failed')
    expect(screen.getByRole('alert')).toHaveAttribute(
      'title',
      'Could not save the project: disk full',
    )
  })

  test('reports recovery separately without claiming the project was saved', () => {
    render(<Toolbar />)

    act(() => {
      useProjectSessionStore.setState({ recoveryPhase: 'saving' })
    })
    expect(screen.getByText('Updating recovery copy…')).toBeInTheDocument()
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()

    act(() => {
      useProjectSessionStore.setState({
        recoveryPhase: 'idle',
        lastRecoveryAt: 123,
      })
    })
    expect(screen.getByText('Recovery copy updated')).toBeInTheDocument()
    expect(screen.queryByText(/^Saved/)).not.toBeInTheDocument()
  })

  test('surfaces a recovery failure without turning it into a save failure', () => {
    useProjectSessionStore.setState({
      recoveryPhase: 'error',
      recoveryError: 'IndexedDB is unavailable',
    })
    render(<Toolbar />)

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent('Recovery copy failed')
    expect(alerts[0]).toHaveAttribute('title', 'IndexedDB is unavailable')
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })
})
