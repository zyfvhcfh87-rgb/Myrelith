import { afterEach, expect, test } from 'vitest'
import { useConfirmDialogStore } from '../state/confirmDialogStore'
import { requestAlert, requestConfirm, resetConfirmDialogs, resolveDialog } from './confirmDialogController'

const options = { title: 'Leave?', message: 'Unsaved changes' }
afterEach(resetConfirmDialogs)

test('keeps only serializable facts in FIFO order and ignores out-of-order and stale replies', async () => {
  const first = requestConfirm(options)
  const second = requestAlert({ ...options, confirmLabel: 'Done' })
  const { queue } = useConfirmDialogStore.getState()
  expect(JSON.parse(JSON.stringify(queue))).toEqual(queue)
  expect(queue[0]).toMatchObject({ kind: 'confirm', tone: 'default', cancelLabel: 'Cancel' })
  expect(queue[1]).toMatchObject({ kind: 'alert', confirmLabel: 'Done' })
  resolveDialog(queue[1]!.id, true)
  expect(useConfirmDialogStore.getState().queue).toHaveLength(2)
  resolveDialog(queue[0]!.id, true)
  resolveDialog(queue[0]!.id, false)
  await expect(first).resolves.toBe(true)
  expect(useConfirmDialogStore.getState().queue).toHaveLength(1)
  resolveDialog(queue[1]!.id, false)
  await expect(second).resolves.toBeUndefined()
})

test('reset settles every caller and cannot approve a subsequent request', async () => {
  const requests = [requestConfirm(options), requestAlert(options), requestConfirm(options)]
  const old = useConfirmDialogStore.getState().queue[0]!
  resetConfirmDialogs()
  await expect(Promise.all(requests)).resolves.toEqual([false, undefined, false])
  const next = requestConfirm(options)
  resolveDialog(old.id, true)
  resetConfirmDialogs()
  await expect(next).resolves.toBe(false)
})
