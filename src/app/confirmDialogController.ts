import { useConfirmDialogStore, type DialogRequest } from '../state/confirmDialogStore'

type DialogOptions = Pick<DialogRequest, 'title' | 'message'>
  & Partial<Pick<DialogRequest, 'confirmLabel' | 'cancelLabel' | 'tone'>>

let nextId = 0
const pending = new Map<number, (accepted: boolean) => void>()

function enqueue(kind: DialogRequest['kind'], options: DialogOptions): Promise<boolean> {
  const request: DialogRequest = {
    id: ++nextId,
    kind,
    title: options.title,
    message: options.message,
    tone: options.tone ?? 'default',
    confirmLabel: options.confirmLabel ?? (kind === 'alert' ? 'OK' : 'Confirm'),
    cancelLabel: options.cancelLabel ?? 'Cancel',
  }
  return new Promise((resolve) => {
    pending.set(request.id, resolve)
    useConfirmDialogStore.setState(({ queue }) => ({ queue: [...queue, request] }))
  })
}

export function requestConfirm(options: DialogOptions): Promise<boolean> {
  return enqueue('confirm', options)
}

export async function requestAlert(options: Omit<DialogOptions, 'cancelLabel'>): Promise<void> {
  await enqueue('alert', options)
}

export function resolveDialog(id: number, accepted: boolean): void {
  const { queue } = useConfirmDialogStore.getState()
  if (queue[0]?.id !== id) return
  pending.get(id)?.(accepted)
  pending.delete(id)
  useConfirmDialogStore.setState({ queue: queue.slice(1) })
}

export function resetConfirmDialogs(): void {
  for (const resolve of pending.values()) resolve(false)
  pending.clear()
  useConfirmDialogStore.setState({ queue: [] })
}
