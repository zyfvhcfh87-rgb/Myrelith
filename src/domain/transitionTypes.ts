import type { TransitionType } from './schema'

/** One closed vocabulary for file validation, seam planning and authoring. */
export const TRANSITION_LABELS: Readonly<Record<TransitionType, string>> = Object.freeze({
  crossfade: 'Crossfade',
  'dip-to-black': 'Dip to black',
  'dip-to-white': 'Dip to white',
  'wipe-left': 'Wipe left',
  'wipe-right': 'Wipe right',
  'slide-left': 'Slide left',
  'slide-right': 'Slide right',
})

export function isTransitionType(value: unknown): value is TransitionType {
  return typeof value === 'string' && Object.hasOwn(TRANSITION_LABELS, value)
}

/** Missing or malformed in-memory seams must still have accessible controls. */
export function transitionName(type: TransitionType | undefined): string {
  return isTransitionType(type) ? TRANSITION_LABELS[type].toLowerCase() : 'transition'
}
