import type { Transition } from '../schema';

/** Which clip edge a trim moves. */
export type TrimEdge = 'start' | 'end'

export interface CrossfadeSettings {
  /** Defaults to crossfade on creation and preserves the existing type on edit. */
  type?: Transition['type']
  durationFrames: number
  audio: Transition['audio']
}
