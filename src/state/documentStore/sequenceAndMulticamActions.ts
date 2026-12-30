import {
  chooseProjectRootSequence,
  createProjectSequence,
  deleteProjectSequence,
  duplicateProjectSequence,
  matchEmptyProjectFrameRate,
  renameProjectSequence,
  sequenceById,
  type SequenceEntityKind,
} from '../../domain/projectSequences'
import {
  applySequenceInstanceEdit as applyProjectSequenceInstanceEdit,
  createCompoundSequenceFromClips,
  makeSequenceInstanceIndependent as makeProjectSequenceInstanceIndependent,
} from '../../domain/sequenceInstanceOperations'
import {
  applyMulticamDefinitionEdit as applyProjectMulticamDefinitionEdit,
  applyMulticamInstanceEdit as applyProjectMulticamInstanceEdit,
  createMulticamFromAssets,
} from '../../domain/multicamOperations'
import type { DocumentState, SequenceNavigationEntry, SetDocumentState } from './types'
import { admitProject } from './historyCommit'

export function randomSequenceId(
  kind: SequenceEntityKind,
): string {
  return `${kind.replace('-', '_')}_${crypto.randomUUID()}`
}

export function sequenceAndMulticamActions(set: SetDocumentState) {
  return {
    switchSequence: (sequenceId) => {
      let switched = false
      set((state) => {
        const doc = sequenceById(state.project, sequenceId)
        if (!doc || sequenceId === state.activeSequenceId) return state
        switched = true
        return { activeSequenceId: sequenceId, doc, sequenceNavigation: [] }
      })
      return switched
    },

    openSequenceInstance: (instanceId, parentPlayheadFrame) => {
      let childPlayheadFrame: number | null = null
      set((state) => {
        const instance = state.doc.tracks.flatMap((track) => (
          track.sequenceInstances ?? []
        )).find((candidate) => candidate.id === instanceId)
        if (!instance) return state
        const doc = sequenceById(state.project, instance.sequenceId)
        if (!doc) return state
        const offset = parentPlayheadFrame >= instance.timelineRange.startFrame
          && parentPlayheadFrame < instance.timelineRange.startFrame
            + instance.timelineRange.durationFrames
          ? parentPlayheadFrame - instance.timelineRange.startFrame
          : 0
        childPlayheadFrame = instance.sourceStartFrame + offset
        return {
          activeSequenceId: doc.id,
          doc,
          sequenceNavigation: [
            ...state.sequenceNavigation,
            Object.freeze({
              sequenceId: state.activeSequenceId,
              playheadFrame: Math.max(0, Math.round(parentPlayheadFrame)),
            }),
          ],
        }
      })
      return childPlayheadFrame
    },

    returnToParentSequence: () => {
      let returned: SequenceNavigationEntry | null = null
      set((state) => {
        const parent = state.sequenceNavigation.at(-1)
        if (!parent) return state
        const doc = sequenceById(state.project, parent.sequenceId)
        if (!doc) return { sequenceNavigation: [] }
        returned = parent
        return {
          activeSequenceId: parent.sequenceId,
          doc,
          sequenceNavigation: state.sequenceNavigation.slice(0, -1),
        }
      })
      return returned
    },

    createCompoundFromClips: (selectedClipIds, name) => {
      let created: Readonly<{ sequenceId: string; instanceId: string }> | null = null
      set((state) => {
        const result = createCompoundSequenceFromClips(
          state.project,
          state.activeSequenceId,
          selectedClipIds,
          name,
          randomSequenceId,
        )
        if (result.failure || !result.sequenceId || !result.instanceId) return state
        const next = admitProject(state, result.project)
        if (!next) return state
        created = Object.freeze({
          sequenceId: result.sequenceId,
          instanceId: result.instanceId,
        })
        return next
      })
      return created
    },

    editSequenceInstance: (command) => {
      let edited = false
      set((state) => {
        const result = applyProjectSequenceInstanceEdit(
          state.project,
          state.activeSequenceId,
          command,
          randomSequenceId,
        )
        const next = result.failure ? null : admitProject(state, result.project)
        edited = next !== null
        return next ?? state
      })
      return edited
    },

    createMulticam: (command) => {
      let created: Readonly<{
        definitionId: string
        videoInstanceId: string
        audioInstanceId: string | null
      }> | null = null
      set((state) => {
        const result = createMulticamFromAssets(
          state.project,
          state.activeSequenceId,
          command,
          randomSequenceId,
        )
        if (result.failure || !result.definitionId || !result.videoInstanceId) return state
        const next = admitProject(state, result.project)
        if (!next) return state
        created = Object.freeze({
          definitionId: result.definitionId,
          videoInstanceId: result.videoInstanceId,
          audioInstanceId: result.audioInstanceId,
        })
        return next
      })
      return created
    },

    editMulticamInstance: (command) => {
      let edited = false
      set((state) => {
        const result = applyProjectMulticamInstanceEdit(
          state.project,
          state.activeSequenceId,
          command,
          randomSequenceId,
        )
        const next = result.failure ? null : admitProject(state, result.project)
        edited = next !== null
        return next ?? state
      })
      return edited
    },

    editMulticamDefinition: (command) => {
      let edited = false
      set((state) => {
        const result = applyProjectMulticamDefinitionEdit(state.project, command)
        const next = result.failure ? null : admitProject(state, result.project)
        edited = next !== null
        return next ?? state
      })
      return edited
    },

    makeSequenceInstanceIndependent: (instanceId) => {
      let sequenceId: string | null = null
      set((state) => {
        const result = makeProjectSequenceInstanceIndependent(
          state.project,
          state.activeSequenceId,
          instanceId,
          randomSequenceId,
        )
        if (result.failure || !result.sequenceId) return state
        const next = admitProject(state, result.project)
        if (!next) return state
        sequenceId = result.sequenceId
        return next
      })
      return sequenceId
    },

    createSequence: (name) => {
      let createdId: string | null = null
      set((state) => {
        const result = createProjectSequence(state.project, name, randomSequenceId)
        const next = result.failure || !result.sequenceId
          ? null
          : admitProject(state, result.project, result.sequenceId)
        if (next) createdId = result.sequenceId
        return next ?? state
      })
      return createdId
    },

    duplicateSequence: (sequenceId, name) => {
      let duplicateId: string | null = null
      set((state) => {
        const result = duplicateProjectSequence(
          state.project,
          sequenceId,
          name,
          randomSequenceId,
        )
        const next = result.failure || !result.sequenceId
          ? null
          : admitProject(state, result.project, result.sequenceId)
        if (next) duplicateId = result.sequenceId
        return next ?? state
      })
      return duplicateId
    },

    renameSequence: (sequenceId, name) => {
      let renamed = false
      set((state) => {
        const result = renameProjectSequence(state.project, sequenceId, name)
        const next = result.failure ? null : admitProject(state, result.project)
        renamed = next !== null
        return next ?? state
      })
      return renamed
    },

    deleteSequence: (sequenceId) => {
      let deleted = false
      set((state) => {
        const result = deleteProjectSequence(state.project, sequenceId)
        const next = result.failure ? null : admitProject(state, result.project)
        deleted = next !== null
        return next ?? state
      })
      return deleted
    },

    chooseRootSequence: (sequenceId) => {
      let chosen = false
      set((state) => {
        const result = chooseProjectRootSequence(state.project, sequenceId)
        const next = result.failure ? null : admitProject(state, result.project)
        chosen = next !== null
        return next ?? state
      })
      return chosen
    },

    matchProjectFrameRate: (rate) => {
      let matched = false
      set((state) => {
        const project = matchEmptyProjectFrameRate(state.project, rate)
        const next = project ? admitProject(state, project) : null
        matched = next !== null
        return next ?? state
      })
      return matched
    },
  } satisfies Partial<DocumentState>
}
