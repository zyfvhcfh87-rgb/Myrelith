import { useId } from 'react'
import { useConfirmDialogStore } from '../state/confirmDialogStore'
import { resolveDialog } from '../app/confirmDialogController'
import ModalDialog from './ModalDialog'
import '../app/styles/confirm-dialog.css'

export default function ConfirmDialogHost() {
  const request = useConfirmDialogStore(state => state.queue[0])
  const id = useId()
  if (!request) return null
  const cancelFirst = request.kind === 'confirm' && request.tone === 'danger'
  const dismiss = () => resolveDialog(request.id, false)
  return (
    <ModalDialog key={request.id} className="confirm-dialog" role="alertdialog"
      labelledBy={id} describedBy={id + '-message'} onDismiss={dismiss}>
      <h2 id={id}>{request.title}</h2>
      <p id={id + '-message'}>{request.message}</p>
      <div>
        {request.kind === 'confirm' && (
          <button type="button" data-initial-focus={cancelFirst || undefined} onClick={dismiss}>
            {request.cancelLabel}
          </button>
        )}
        <button type="button" data-tone={request.tone} data-initial-focus={!cancelFirst || undefined}
          onClick={() => resolveDialog(request.id, true)}>
          {request.confirmLabel}
        </button>
      </div>
    </ModalDialog>
  )
}
