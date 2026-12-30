import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react'

interface ModalDialogProps {
  className: string
  role?: 'dialog' | 'alertdialog'
  labelledBy: string
  describedBy?: string
  children: ReactNode
  onDismiss(): void
}

// The browser's top layer makes underlying surfaces inert, including a parent
// dialog. Keep Tab inside the modal even at the browser chrome boundary.
export default function ModalDialog({
  className, role = 'dialog', labelledBy, describedBy, children, onDismiss,
}: ModalDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    const previous = document.activeElement
    if (dialog.showModal) dialog.showModal()
    else dialog.open = true
    dialog.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
    return () => {
      dialog.close?.()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  const handleKey = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation()
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      onDismiss()
    } else if (event.key === 'Tab') {
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled, [tabindex="0"]',
      )).filter(control => control.tabIndex >= 0 && !control.closest('[hidden]'))
      const first = controls[0]
      const last = controls.at(-1)
      if (document.activeElement === (event.shiftKey ? first : last)
        || document.activeElement === event.currentTarget) {
        event.preventDefault()
        const target = event.shiftKey ? last : first
        target?.focus()
      }
    }
  }

  return (
    <dialog ref={ref} className={className} role={role} aria-modal="true"
      aria-labelledby={labelledBy} aria-describedby={describedBy}
      onCancel={event => { event.preventDefault(); onDismiss() }}
      onKeyDown={handleKey}>
      {children}
    </dialog>
  )
}
