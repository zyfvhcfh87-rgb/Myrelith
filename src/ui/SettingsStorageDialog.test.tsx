import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { EDITOR_COMMAND_DEFINITIONS } from '../app/editorCommands'
import { applyPwaUpdate, promptPwaInstall } from '../app/pwaController'
import { clearAllProxies } from '../app/proxyController'
import { proxyStorage } from '../app/proxyStorage'
import { usePreferencesStore } from '../state/preferencesStore'
import { usePwaStore } from '../state/pwaStore'
import ConfirmDialogHost from './ConfirmDialogHost'
import SettingsStorageDialog from './SettingsStorageDialog'

vi.mock('../app/pwaController', () => ({
  promptPwaInstall: vi.fn(async () => {}), applyPwaUpdate: vi.fn(),
}))
vi.mock('../app/proxyController', () => ({ clearAllProxies: vi.fn(async () => {}) }))
vi.mock('../app/voiceoverDraftRecovery', () => ({
  getVoiceoverDraftRecovery: () => ({ survey: async () => ({ drafts: [] }) }),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  usePreferencesStore.setState(usePreferencesStore.getInitialState())
  usePwaStore.setState(usePwaStore.getInitialState())
})

function openSettings() {
  const close = vi.fn()
  const view = render(<button>Opener</button>)
  const opener = screen.getByText('Opener')
  opener.focus()
  view.rerender(<><button>Opener</button><SettingsStorageDialog onClose={close} /><ConfirmDialogHost /></>)
  return { close, opener, view }
}

test('supports tab navigation, Escape, focus return and synchronized shortcut labels', () => {
  const { close, opener, view } = openSettings()
  expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true')
  const tabs = within(screen.getByRole('tablist', { name: 'Settings sections' })).getAllByRole('tab')
  expect(tabs[0]).toHaveFocus()
  fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
  expect(tabs[1]).toHaveFocus()
  expect(tabs[1]).toHaveAttribute('aria-selected', 'true')
  const panel = screen.getByRole('tabpanel', { name: 'Shortcuts' })
  const commands = EDITOR_COMMAND_DEFINITIONS.filter(command => command.shortcut)
  expect([...panel.querySelectorAll('kbd')].map(key => key.textContent).sort())
    .toEqual([...commands.map(command => command.shortcut!.label), 'J', 'K', 'L', 'Home', 'End'].sort())
  const search = screen.getByRole('searchbox')
  fireEvent.change(search, { target: { value: 'UnDo' } })
  expect(within(screen.getByRole('region', { name: 'History' })).getByText('Undo')).toBeVisible()
  expect(screen.queryByText('Redo')).toBeNull()
  fireEvent.change(search, { target: { value: 'unassigned chord' } })
  expect(screen.getByRole('status')).toHaveTextContent('No shortcuts')
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(close).toHaveBeenCalledOnce()
  view.rerender(<button>Opener</button>)
  expect(opener).toHaveFocus()
})

test.each(['Program', 'Source'])('finds all five %s monitor shortcuts regardless of current focus', monitor => {
  openSettings()
  fireEvent.click(screen.getByRole('tab', { name: 'Shortcuts' }))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: monitor } })
  for (const [label, key] of [
    [`${monitor} shuttle reverse`, 'J'], [`${monitor} shuttle pause`, 'K'], [`${monitor} shuttle forward`, 'L'],
    [`Jump to ${monitor} start`, 'Home'], [`Jump to ${monitor} end`, 'End'],
  ]) {
    const row = screen.getByText(label, { exact: false }).parentElement!
    expect(row.querySelector('kbd')).toHaveTextContent(key)
  }
})

test('updates preferences, rejects invalid input, and keeps installation and update actions explicit', async () => {
  usePwaStore.setState({ offlineReady: true, installPromptAvailable: true, updateAvailable: true })
  openSettings()
  const duration = screen.getByRole('spinbutton')
  fireEvent.change(duration, { target: { value: '2.25' } })
  fireEvent.change(duration, { target: { value: '0' } })
  expect(duration).toHaveAttribute('aria-invalid', 'true')
  fireEvent.blur(duration)
  expect(duration).toHaveValue(2.25)
  fireEvent.click(screen.getByRole('checkbox', { name: /Enable timeline snapping by default/i }))
  fireEvent.click(screen.getByRole('checkbox', { name: /Follow playhead during playback/i }))
  expect(usePreferencesStore.getState()).toMatchObject({
    defaultStillImageDurationMicroseconds: 2_250_000,
    snappingEnabled: false,
    followPlayhead: false,
  })
  expect(screen.getByText(/Offline access ready/)).toBeVisible()
  fireEvent.click(screen.getByText('Install App'))
  expect(promptPwaInstall).toHaveBeenCalledOnce()
  act(() => usePwaStore.setState({ isStandalone: true }))
  expect(screen.getByText(/Standalone app/)).toBeVisible()
  expect(screen.queryByText('Install App')).toBeNull()
  fireEvent.click(screen.getByText('Apply Update'))
  expect(applyPwaUpdate).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByText('Reload and update')) })
  expect(applyPwaUpdate).toHaveBeenCalledOnce()
})

test('reads storage on demand, confirms before clearing, and refreshes the byte count', async () => {
  const estimate = vi.spyOn(proxyStorage, 'estimate').mockResolvedValue({
    cacheBytes: 123, itemCount: 1, originUsageBytes: null, originQuotaBytes: null, persisted: null,
  })
  const { close } = openSettings()
  expect(estimate).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('tab', { name: 'Storage & Capabilities' }))
  expect(await screen.findByText('123 bytes')).toBeVisible()
  expect(screen.getByText('Browser capabilities')).toBeVisible()
  const button = screen.getByRole('button', { name: 'Clear proxies' })
  button.focus()
  fireEvent.click(button)
  await act(async () => { fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' }) })
  expect(close).not.toHaveBeenCalled()
  expect(clearAllProxies).not.toHaveBeenCalled()
  expect(button).toHaveFocus()
  estimate.mockResolvedValue({
    cacheBytes: 456, itemCount: 1, originUsageBytes: null, originQuotaBytes: null, persisted: null,
  })
  fireEvent.click(button)
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Clear proxies'))
  await waitFor(() => expect(clearAllProxies).toHaveBeenCalledOnce())
  expect(await screen.findByText('456 bytes')).toBeVisible()
  expect(screen.getByText('Cleanup complete.')).toBeVisible()
})

test('surfaces a failed cleanup and releases the action for retry', async () => {
  vi.mocked(clearAllProxies).mockRejectedValueOnce(new Error('Storage permission denied'))
  openSettings()
  fireEvent.click(screen.getByRole('tab', { name: 'Storage & Capabilities' }))
  const clear = screen.getByRole('button', { name: 'Clear proxies' })
  fireEvent.click(clear)
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Clear proxies'))
  expect(await screen.findByText(/Storage permission denied/)).toBeVisible()
  expect(clear).toHaveAttribute('aria-disabled', 'false')
})
