import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { CaretDown } from '@phosphor-icons/react'

interface MenuAction {
  label: string
  title?: string
  dialog?: boolean
  disabled?: boolean
  run(): void
}

function enabledItems(menu: HTMLElement) {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled'))
}

export default function ToolbarMenu({ label, trigger, disabled, actions }: {
  label: string
  trigger: RefObject<HTMLButtonElement | null>
  disabled: boolean
  actions: MenuAction[]
}) {
  const id = useId()
  const menu = useRef<HTMLDivElement>(null)
  const [start, setStart] = useState<'first' | 'last' | null>(null)
  const open = start !== null && !disabled

  useLayoutEffect(() => {
    const list = menu.current
    const button = trigger.current
    if (!list || !button) return
    // The toolbar scrolls horizontally on small screens. Keep the popup outside its clip.
    const position = () => {
      const rect = button.getBoundingClientRect()
      list.style.top = `${rect.bottom + 5}px`
      list.style.left = `${Math.max(6, Math.min(rect.left, window.innerWidth - list.offsetWidth - 6))}px`
    }
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !list.contains(event.target) && !button.contains(event.target)) {
        setStart(null)
        // Let another control take focus. Blank space would leave focus on the body.
        requestAnimationFrame(() => {
          if (button.isConnected && document.activeElement === document.body) button.focus()
        })
      }
    }
    position()
    enabledItems(list).at(start === 'last' ? -1 : 0)?.focus()
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [open, start, trigger])

  function close() {
    setStart(null)
    // Dialogs capture their opener synchronously. The menu item is about to unmount.
    trigger.current?.focus()
  }

  return (
    <div className="toolbar-menu" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setStart(null)
    }}>
      <button
        ref={trigger}
        type="button"
        className="toolbar-button toolbar-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        disabled={disabled}
        onClick={() => open ? close() : setStart('first')}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          event.stopPropagation()
          setStart(event.key === 'ArrowUp' ? 'last' : 'first')
        }}
      >
        {label}<CaretDown aria-hidden="true" size={12} weight="bold" />
      </button>
      {open && (
        <div ref={menu} id={id} role="menu" aria-label={label} onKeyDown={(event) => {
          event.stopPropagation()
          if (event.key === 'Tab') {
            close()
            return
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            close()
            return
          }
          const items = enabledItems(event.currentTarget)
          const index = items.findIndex((item) => item === event.target)
          let next: number
          switch (event.key) {
            case 'Home': next = 0; break
            case 'End': next = items.length - 1; break
            case 'ArrowDown': next = (index + 1) % items.length; break
            case 'ArrowUp': next = (index - 1 + items.length) % items.length; break
            default: return
          }
          event.preventDefault()
          items[next]?.focus()
        }}>
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              disabled={action.disabled}
              aria-haspopup={action.dialog ? 'dialog' : undefined}
              title={action.title}
              onClick={() => { close(); action.run() }}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
