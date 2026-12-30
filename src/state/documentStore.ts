/**
 * state/documentStore.ts — Zustand store owning the complete sequence project,
 * its active TimelineDoc adapter, and project-wide undo/redo history.
 *
 * Layering (ARCHITECTURE.md): domain operations plus transport preview-retention facts — never ui/, engine/,
 * pipeline/, workers/, or react.
 *
 * History model: plain SequenceProject snapshot stacks. `past` holds older
 * projects (most recent last), `future` holds undone projects (next redo
 * first), both capped at HISTORY_LIMIT. Because domain operations return the
 * SAME active document reference when an edit is rejected, a rejected/no-op
 * edit pushes NO history entry — undo never has to step through non-changes.
 *
 * Design note (deviation from the plan, on purpose): the plan suggested the
 * Immer middleware, but domain/operations already returns brand-new immutable
 * docs, so Immer would add a proxy layer with nothing to do. Plain snapshot
 * swaps are simpler and behave identically. Revisit only if non-operation
 * actions ever get mutation-heavy.
 */

import { captionProjectIntentError, captionRetentionError } from '../domain/captionIntentBudget'
import { captionDocumentValidationError } from '../domain/captions'
import {
  sequenceProjectWithinEditBudget,
  replaceProjectSequence,
  sequenceProjectFromTimeline,
} from '../domain/projectSequences'
import { editVideoBus } from '../domain/videoBusEffects'
import { create } from 'zustand'
import { resetClipAttributes } from '../domain/clipAttributes'
import { createTimelineDoc, DEFAULT_PROJECT_SETTINGS } from '../domain/projectSettings'
import type { DocumentState } from './documentStore/types'
import {
  commit,
  freezeProjectCaptions,
  pushProject,
  heldCaptionUsage,
  projectCommitError,
  activeSequenceFor,
  historyActions,
} from './documentStore/historyCommit'
import {
  randomSequenceId,
  sequenceAndMulticamActions,
} from './documentStore/sequenceAndMulticamActions'
import { clipAndTrackActions } from './documentStore/clipAndTrackActions'
import { effectAndCaptionActions } from './documentStore/effectAndCaptionActions'

export type { DocumentState, SequenceNavigationEntry } from './documentStore/types'

/** Session-owned retention, navigation and history that a project replacement clears. */
function projectReplacementReset(): Pick<DocumentState,
  | 'retainedClipData' | 'retainedClipboardColorLuts' | 'retainedAttributePathTracks' | 'retainedKeyPathTracks'
  | 'retainedTitleClipboardOwners' | 'retainedTitleClipboardElements' | 'retainedTitleClipboardKeys'
  | 'sequenceNavigation' | 'past' | 'future'> {
  return {
    retainedClipData: null,
    retainedClipboardColorLuts: [],
    retainedAttributePathTracks: [],
    retainedKeyPathTracks: [],
    retainedTitleClipboardOwners: [],
    retainedTitleClipboardElements: [],
    retainedTitleClipboardKeys: [],
    sequenceNavigation: [],
    past: [],
    future: [],
  }
}

const INITIAL_DOCUMENT = createTimelineDoc(
  'Untitled',
  DEFAULT_PROJECT_SETTINGS,
  'doc_default',
)
const INITIAL_PROJECT = sequenceProjectFromTimeline(INITIAL_DOCUMENT)

export const useDocumentStore = create<DocumentState>()((set) => {
  return {
    retainedCaptionOwners: {},
    retainCaptionOwners: (ownerId, owners) => {
      let error: string | null = null
      set((state) => {
        // Old owner copies remain charged until replacement is admitted.
        error = captionRetentionError(state, undefined, owners, heldCaptionUsage)
        return error ? state : { retainedCaptionOwners: { ...state.retainedCaptionOwners, [ownerId]: owners } }
      })
      return error
    },
    releaseCaptionOwners: (ownerId) => set((state) => {
      if (!Object.hasOwn(state.retainedCaptionOwners, ownerId)) return state
      const { [ownerId]: _released, ...remaining } = state.retainedCaptionOwners
      return { retainedCaptionOwners: remaining }
    }),
    retainedClipData: null,
    retainedClipboardColorLuts: [],
    retainedAttributePathTracks: [],
    retainedKeyPathTracks: [],
    retainedTitleClipboardOwners: [],
    retainedTitleClipboardElements: [],
    retainedTitleClipboardKeys: [],
    commitAnimationEdit: (expectedProject, generation, sequenceId, next) => {
      let error: string | null = null
      set((state) => {
        if (state.project !== expectedProject || state.projectGeneration !== generation || state.activeSequenceId !== sequenceId) { error = 'The animation project or active sequence changed.'; return state }
        if (next === expectedProject) return state
        if (!sequenceProjectWithinEditBudget(next)) { error = 'The animation edit exceeds project limits.'; return state }
        error = projectCommitError(state, next)
        return error ? state : pushProject(state, next)
      })
      return error
    },
    commitProjectEdit: (expectedProject, generation, next) => {
      let error: string | null = null
      set((state) => {
        if (state.project !== expectedProject || state.projectGeneration !== generation) { error = 'The project changed. Reopen the editing controls.'; return state }
        if (!sequenceProjectWithinEditBudget(next)) { error = 'The edit exceeds project limits.'; return state }
        error = projectCommitError(state, next)
        return error || next === state.project ? state : pushProject(state, next)
      })
      return error
    },
    project: INITIAL_PROJECT,
    projectGeneration: 0,
    activeSequenceId: INITIAL_DOCUMENT.id,
    sequenceNavigation: [],
    doc: INITIAL_DOCUMENT,
    past: [],
    future: [],

    setProject: (project, activeSequenceId = project.rootSequenceId) => set((state) => {
      const error = captionProjectIntentError(project) ?? project.sequences.map(captionDocumentValidationError).find(Boolean)
        ?? captionRetentionError({ ...state, project, past: [], future: [] })
      if (error) throw new RangeError(error)
      freezeProjectCaptions(project)
      return {
        project,
        projectGeneration: state.projectGeneration + 1,
        ...projectReplacementReset(),
        ...activeSequenceFor(project, activeSequenceId),
      }
    }),

    setDoc: (doc) => set((state) => {
      const project = sequenceProjectFromTimeline(doc)
      const error = captionDocumentValidationError(doc) ?? captionProjectIntentError(project)
        ?? captionRetentionError({ ...state, project, past: [], future: [] })
      if (error) throw new RangeError(error)
      freezeProjectCaptions(project)
      return {
        project,
        projectGeneration: state.projectGeneration + 1,
        ...projectReplacementReset(),
        activeSequenceId: doc.id,
        doc,
      }
    }),

    setDocWithHistory: (doc) =>
      set((state) => commit(state, doc)),

    commitMaskEdit: (expectedProject, generation, sequenceId, doc) => {
      let error: string | null = null
      set((state) => {
        if (state.project !== expectedProject || state.projectGeneration !== generation || state.activeSequenceId !== sequenceId || doc.id !== sequenceId) {
          error = 'The project changed. Start the mask edit again.'; return state
        }
        // replaceProjectSequence returns a changed candidate only within the edit budget.
        const candidate = replaceProjectSequence(state.project, sequenceId, doc)
        if (candidate === state.project && (doc !== state.doc || !sequenceProjectWithinEditBudget(candidate))) {
          error = 'The mask edit exceeds project limits.'; return state
        }
        error = projectCommitError(state, candidate)
        return error || candidate === state.project ? state : pushProject(state, candidate, { doc })
      })
      return error
    },

    editVideoBus: (expectedProject, target, command) => {
      let error: string | null = null
      set((state) => {
        if (state.project !== expectedProject || state.activeSequenceId !== target.sequenceId) {
          error = 'The project or active sequence changed. Reopen the video-bus controls.'
          return state
        }
        const result = editVideoBus(state.project, target, command, randomSequenceId)
        if (!result.ok) { error = result.reason; return state }
        error = projectCommitError(state, result.project)
        return error || result.project === state.project ? state : pushProject(state, result.project)
      })
      return error
    },

    applyClipAttributes: (expectedProject, sequenceId, command) => {
      let error: string | null = null
      set((state) => {
        if (state.project !== expectedProject || state.activeSequenceId !== sequenceId) {
          error = 'The project or active sequence changed. Reopen the attribute dialog.'
          return state
        }
        const result = resetClipAttributes(state.project, sequenceId, command.targetIds, command.groups, command.selectedEffectIds)
        if (!result.ok) { error = result.reason; return state }
        error = projectCommitError(state, result.project)
        return error || result.project === state.project ? state : pushProject(state, result.project)
      })
      return error
    },

    ...sequenceAndMulticamActions(set),
    ...clipAndTrackActions(set),
    ...effectAndCaptionActions(set),
    ...historyActions(set),
  }
})
