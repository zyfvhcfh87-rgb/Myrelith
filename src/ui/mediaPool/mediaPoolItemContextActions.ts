import type { EditorContextMenuUiActions } from '../../app/editorContextMenuCommands'

export function mediaPoolItemContextActions(
  row: HTMLElement,
): EditorContextMenuUiActions {
  return {
    openAssetCollections: () => {
      const trigger = row.querySelector<HTMLButtonElement>(
        '.media-membership > button',
      )
      if (!trigger?.isConnected || trigger.disabled) return false
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click()
      requestAnimationFrame(() => trigger.focus({ preventScroll: true }))
      return true
    },
    openRelinkOnce: () => {
      const input = row.querySelector<HTMLInputElement>(
        '.media-offline-actions input[type="file"]',
      )
      if (!input?.isConnected || input.disabled) return false
      // Deliberately synchronous: the picker needs transient user activation.
      input.click()
      return true
    },
  }
}
