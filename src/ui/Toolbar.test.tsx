import ConfirmDialogHost from './ConfirmDialogHost'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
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
    recoveryOwnership: 'owned',
    hasUnsavedChanges: true,
  })
})

afterEach(() => vi.unstubAllGlobals())

function projectAction(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Project' }))
  return screen.getByRole('menuitem', { name })
}

describe('Toolbar project persistence', () => {
  test('keeps secondary actions in keyboard menus and returns focus to their openers', async () => {
    render(<Toolbar />)
    const project = screen.getByRole('button', { name: 'Project' })
    const tools = screen.getByRole('button', { name: 'Tools' })
    expect(project).toHaveAttribute('aria-haspopup', 'menu')
    expect(screen.queryByText(/S splits/)).toBeNull()
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.keyDown(project, { key: 'ArrowUp' })
    expect(project).toHaveAttribute('aria-expanded', 'true')
    const items = screen.getAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual(['Projects', 'Save As', 'Collect media', 'OTIO'])
    expect(items[3]).toHaveFocus()
    fireEvent.keyDown(items[3], { key: 'ArrowDown' })
    expect(items[0]).toHaveFocus()
    fireEvent.keyDown(items[0], { key: 'End' })
    expect(items[3]).toHaveFocus()
    fireEvent.keyDown(items[3], { key: 'Home' })
    expect(items[0]).toHaveFocus()
    fireEvent.keyDown(items[0], { key: 'ArrowUp' })
    expect(items[3]).toHaveFocus()
    fireEvent.keyDown(items[3], { key: 'Escape' })
    expect(project).toHaveFocus()
    expect(project).toHaveAttribute('aria-expanded', 'false')
    fireEvent.keyDown(tools, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: 'Captions' })).toHaveFocus()
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: 'Plugins' })).toBeNull()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(tools).toHaveFocus())
  })

  test('describes download copies for both save actions and for reopened portable files', () => {
    vi.stubGlobal('showSaveFilePicker', undefined)
    useProjectSessionStore.setState({ activeProjectFileName: 'Opened.myrelith', hasUnsavedChanges: false })
    render(<Toolbar />)
    expect(screen.getByText('Opened · Save downloads a copy')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAccessibleDescription(/Download .*copy.*won’t be saved in place/)
    expect(projectAction('Save As')).toHaveAccessibleDescription(/Download .*copy.*won’t be saved in place/)
  })

  test('conflicted tabs explain both downloads even with the file picker available', () => {
    vi.stubGlobal('showSaveFilePicker', vi.fn())
    useProjectSessionStore.setState({
      recoveryOwnership: 'conflict',
      hasUnsavedChanges: false,
      activeProjectFileName: 'Other tab.myrelith',
    })
    render(<Toolbar />)
    expect(screen.getByText('Opened · Save downloads a copy')).toBeVisible()
    const hint = /Another tab.*Download a separate .myrelith copy/
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAccessibleDescription(hint)
    expect(projectAction('Save As')).toHaveAccessibleDescription(hint)
  })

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
    fireEvent.click(projectAction('Save As'))
    expect(saveActiveProject).toHaveBeenCalledOnce()
    expect(saveActiveProjectAs).toHaveBeenCalledOnce()

    fireEvent.click(projectAction('Collect media'))
    expect(await screen.findByRole('dialog', { name: 'Collect media' }))
      .toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Export' }))
    expect(await screen.findByRole('dialog', { name: 'Export project' }))
      .toBeInTheDocument()

    fireEvent.click(projectAction('OTIO'))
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

    fireEvent.click(projectAction('Projects'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })) })
    expect(leaveActiveProject).not.toHaveBeenCalled()
    fireEvent.click(projectAction('Projects'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Leave project' })) })
    expect(leaveActiveProject).toHaveBeenCalledOnce()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Project' })).toBeEnabled()
    })
  })

  test('clean projects leave directly and explain the first Save grants write access', async () => {
    vi.stubGlobal('showSaveFilePicker', vi.fn())
    useProjectSessionStore.setState({
      activeProjectFileName: 'Opened.myrelith',
      hasUnsavedChanges: false,
    })
    render(<><Toolbar /><ConfirmDialogHost /></>)

    expect(screen.getByText(
      'Opened · Save to enable live save',
    )).toBeInTheDocument()
    fireEvent.click(projectAction('Projects'))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(leaveActiveProject).toHaveBeenCalledOnce()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Project' })).toBeEnabled()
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
    expect(projectAction('Projects')).toBeDisabled()
    expect(screen.getByRole('menuitem', { name: 'Save As' })).toBeDisabled()
    expect(screen.getByRole('menuitem', { name: 'Collect media' })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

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

    fireEvent.click(projectAction('Projects'))
    expect(screen.getByText('Returning to Projects…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tools' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Project' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled()

    await act(async () => {
      finish()
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: 'Project' })).toBeEnabled()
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
