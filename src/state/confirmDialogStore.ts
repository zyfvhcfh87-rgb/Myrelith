import { create } from 'zustand'

export interface DialogRequest {
  readonly id: number
  readonly kind: 'confirm' | 'alert'
  readonly title: string
  readonly message: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  readonly tone: 'default' | 'danger'
}

// The head is active. Only the app controller owns promise resolvers.
export const useConfirmDialogStore = create<{ queue: readonly DialogRequest[] }>(() => ({
  queue: [],
}))
