import { freeze } from 'immer'
import { captionRetentionError, type CaptionUsageCache } from '../../domain/captionIntentBudget'
import { captionDocumentValidationError } from '../../domain/captions'
import { retainedEffectPreviewDocuments } from '../transportStore'
import {
  animationRetentionError,
  type AnimationProjectionCache,
} from '../../domain/animationProjectBudget'
import { COLOR_LUT_LIMITS } from '../../domain/colorLut'
import { newColorLutReferenceError, retainedColorLutBytes } from '../../domain/colorLutCatalog'
import type { TimelineDoc } from '../../domain/schema'
import {
  replaceProjectSequence,
  sequenceById,
  type SequenceProject,
} from '../../domain/projectSequences'
import type { DocumentState, SetDocumentState } from './types'

/** Max undo levels; snapshots beyond this fall off the old end. */
const HISTORY_LIMIT = 100

/**
 * Fold an active-sequence edit into the complete project: push the outgoing
 * project onto `past`, clear `future`. A rejected edit changes nothing.
 */
export function commit(
  state: DocumentState,
  next: TimelineDoc,
): Partial<DocumentState> | DocumentState {
  if (next === state.doc) return state
  const project = replaceProjectSequence(
    state.project,
    state.activeSequenceId,
    next,
  )
  if (project === state.project || projectCommitError(state, project)) return state
  return pushProject(state, project, { doc: next })
}

// Finalize only admitted caption snapshots. Non-caption edits retain the
// array, so subsequent edit-budget checks can reuse validation by identity.
export function freezeProjectCaptions(project: SequenceProject): void {
  for (const { captionTracks } of project.sequences) {
    if (captionTracks) freeze(captionTracks, true)
  }
}

/**
 * Push an admitted project: the outgoing project joins `past` and redo
 * clears. Callers have already checked it with projectCommitError.
 */
export function pushProject(
  state: DocumentState,
  project: SequenceProject,
  active: Partial<Pick<DocumentState, 'activeSequenceId' | 'doc'>> = activeSequenceFor(project, state.activeSequenceId),
): Partial<DocumentState> {
  freezeProjectCaptions(project)
  return {
    project,
    ...active,
    past: [...state.past, state.project].slice(-HISTORY_LIMIT),
    future: [],
  }
}

/**
 * Retention usage of the snapshots this store holds as current/past/future.
 * The store never mutates a held snapshot, so an entry stays valid for that
 * object's lifetime; the domain helpers always measure a candidate afresh.
 * Without it every edit re-measured all ~100 history snapshots.
 */
export const heldCaptionUsage: CaptionUsageCache = new WeakMap()
const heldAnimationProjections: AnimationProjectionCache = { paths: new WeakMap(), titles: new WeakMap() }

export function projectCommitError(state: DocumentState, project: SequenceProject): string | null {
  const captionError = captionRetentionError(state, project, [], heldCaptionUsage)
  if (captionError) return captionError
  const animationError = animationRetentionError(
    { ...state, retainedTitlePreviewDocuments: retainedEffectPreviewDocuments() },
    project,
    heldAnimationProjections,
  )
  if (animationError) return animationError
  if (!state.project.colorLuts?.length && !project.colorLuts?.length && !state.retainedClipboardColorLuts.length) {
    return newColorLutReferenceError(state.project, project)
  }
  const referenceError = newColorLutReferenceError(state.project, project)
  if (referenceError) return referenceError
  if (project.colorLuts !== state.project.colorLuts && retainedColorLutBytes(
    [project, state.project, ...state.past, ...state.future], state.retainedClipboardColorLuts,
  ) > COLOR_LUT_LIMITS.retainedBytes) return 'This edit exceeds 64 MiB of LUT history and clipboard data. Start a fresh project session before importing more tables.'
  return null
}

export function activeSequenceFor(
  project: SequenceProject,
  preferredId: string,
): { activeSequenceId: string; doc: TimelineDoc } {
  const preferred = sequenceById(project, preferredId)
  if (preferred) return { activeSequenceId: preferred.id, doc: preferred }
  const root = sequenceById(project, project.rootSequenceId)
  if (!root) throw new Error('Cannot activate a project without its root sequence')
  return { activeSequenceId: root.id, doc: root }
}

/**
 * Admit one whole-project edit. `null` means history-wide admission rejected
 * it, so result-returning actions must not report success; an unchanged
 * project is an accepted no-op that keeps `state`.
 */
export function admitProject(
  state: DocumentState,
  project: SequenceProject,
  preferredActiveId = state.activeSequenceId,
): Partial<DocumentState> | DocumentState | null {
  if (project === state.project) return state
  if (projectCommitError(state, project)) return null
  return pushProject(state, project, activeSequenceFor(project, preferredActiveId))
}

/** Bind a pure operation. Rejected edits preserve document identity and history. */
export function bindDocumentEdit(set: SetDocumentState) {
  return <A extends unknown[]>(operation: (doc: TimelineDoc, ...args: A) => TimelineDoc) =>
    (...args: A): void => set((state) => commit(state, operation(state.doc, ...args)))
}

export function historyActions(set: SetDocumentState) {
  return {
    undo: () =>
      set((state) => {
        const previous = state.past[state.past.length - 1]
        if (!previous || captionRetentionError(state, undefined, [], heldCaptionUsage)
          || previous.sequences.some((sequence) => captionDocumentValidationError(sequence))) return state
        return {
          project: previous,
          ...activeSequenceFor(previous, state.activeSequenceId),
          past: state.past.slice(0, -1),
          future: [state.project, ...state.future].slice(0, HISTORY_LIMIT),
        }
      }),

    redo: () =>
      set((state) => {
        const next = state.future[0]
        if (!next || captionRetentionError(state, undefined, [], heldCaptionUsage)
          || next.sequences.some((sequence) => captionDocumentValidationError(sequence))) return state
        return {
          project: next,
          ...activeSequenceFor(next, state.activeSequenceId),
          past: [...state.past, state.project].slice(-HISTORY_LIMIT),
          future: state.future.slice(1),
        }
      }),
  } satisfies Pick<DocumentState, 'undo' | 'redo'>
}
