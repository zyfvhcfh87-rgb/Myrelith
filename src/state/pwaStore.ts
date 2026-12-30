import { create } from 'zustand'

export interface PwaState {
  offlineReady: boolean
  updateAvailable: boolean
  installPromptAvailable: boolean
  isStandalone: boolean
}

export const usePwaStore = create<PwaState>(() => ({
  offlineReady: false,
  updateAvailable: false,
  installPromptAvailable: false,
  isStandalone: false,
}))
