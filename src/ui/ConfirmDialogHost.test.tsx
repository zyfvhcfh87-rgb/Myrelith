import { StrictMode } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { requestAlert, requestConfirm, resetConfirmDialogs } from '../app/confirmDialogController'
import ConfirmDialogHost from './ConfirmDialogHost'

const options = { title: 'Discard draft?', message: 'This is permanent.', tone: 'danger' } as const
afterEach(() => act(resetConfirmDialogs))

test('danger defaults to Cancel, traps focus both ways and restores the opener on Escape', async () => {
  render(<StrictMode><button>Open</button><ConfirmDialogHost /></StrictMode>)
  const opener = screen.getByText('Open')
  opener.focus()
  let result!: Promise<boolean>
  act(() => { result = requestConfirm({ ...options, confirmLabel: 'Discard', cancelLabel: 'Keep' }) })
  const dialog = screen.getByRole('alertdialog', { name: options.title })
  expect(dialog).toHaveAccessibleDescription(options.message)
  expect(dialog).toHaveAttribute('aria-modal', 'true')
  const keep = screen.getByRole('button', { name: 'Keep' })
  expect(keep).toHaveFocus()
  fireEvent.keyDown(keep, { key: 'Tab', shiftKey: true })
  const discard = screen.getByRole('button', { name: 'Discard' })
  expect(discard).toHaveFocus()
  fireEvent.keyDown(discard, { key: 'Tab' })
  expect(keep).toHaveFocus()
  fireEvent.keyDown(keep, { key: 'Escape' })
  await expect(result).resolves.toBe(false)
  expect(opener).toHaveFocus()
  expect(dialog).not.toBeInTheDocument()
})

test('queued alerts have a single focus stop and restore focus after the last reply', () => {
  render(<><button>Open</button><ConfirmDialogHost /></>)
  const opener = screen.getByText('Open')
  opener.focus()
  act(() => {
    void requestConfirm({ ...options, tone: 'default' })
    void requestAlert({ title: 'Blocked', message: 'Still in use' })
  })
  expect(screen.getByText('Confirm')).toHaveFocus()
  fireEvent.click(screen.getByText('Confirm'))
  const ok = screen.getByRole('button', { name: 'OK' })
  expect(ok).toHaveFocus()
  expect(fireEvent.keyDown(ok, { key: 'Tab' })).toBe(false)
  fireEvent.click(ok)
  expect(opener).toHaveFocus()
  expect(screen.queryByRole('alertdialog')).toBeNull()
})
