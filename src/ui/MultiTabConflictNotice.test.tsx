import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { takeOverProjectRecoveryOwnership } from '../app/projectPersistenceController'
import { INITIAL_PROJECT_SESSION_STATE, useProjectSessionStore } from '../state/projectSessionStore'
import MultiTabConflictNotice from './MultiTabConflictNotice'

vi.mock('../app/projectPersistenceController', () => ({
  takeOverProjectRecoveryOwnership: vi.fn(),
}))

afterEach(() => {
  act(() => useProjectSessionStore.setState(INITIAL_PROJECT_SESSION_STATE))
})

test('only a conflict announces paused writes, offers a retry and clears on ownership', () => {
  render(<MultiTabConflictNotice />)
  expect(screen.queryByRole('alert')).toBeNull()
  act(() => useProjectSessionStore.setState({
    recoveryOwnership: 'conflict',
    multiTabConflictMessage: 'This project is open in another tab.',
  }))
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent(/another tab.*recovery and live save are paused/i)
  expect(alert).toHaveTextContent(/Save As/)
  const retry = screen.getByRole('button', { name: 'Retry recovery' })
  fireEvent.click(retry)
  expect(takeOverProjectRecoveryOwnership).toHaveBeenCalledOnce()
  act(() => useProjectSessionStore.setState({ phase: 'closing' }))
  expect(retry).toBeDisabled()
  act(() => useProjectSessionStore.setState({ recoveryOwnership: 'owned' }))
  expect(screen.queryByRole('alert')).toBeNull()
})
