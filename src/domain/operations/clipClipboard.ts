/** Whole-clip edits. Clipboard snapshots contain only portable data. */
import type { Clip, ClipId, TimelineDoc, Track, TrackKind, Transition } from '../schema'
import {
  replaceProjectSequence, sequenceById, sequenceProjectReservedIds,
  type SequenceEntityKind, type SequenceIdFactory, type SequenceProject,
} from '../projectSequences'
import { MAX_DOCUMENT_ID_CHARACTERS } from '../projectLimits'
import { isProceduralTitleClip, proceduralTextAssetId } from '../textOverlay'
import { copyTitleForNewOwner, titleDefinitionUsage } from '../titleOwnership'
import { rangeEnd } from '../time'
import { byStart, reconcileTransitions } from './operationInternals'

interface Lane {
  kind: TrackKind
  index: number
  clips: Clip[]
  transitions: Transition[]
}

export interface ClipClipboard {
  readonly lanes: readonly Lane[]
  readonly startFrame: number
  readonly endFrame: number
}

function selection(doc: TimelineDoc, ids: readonly ClipId[]): Set<ClipId> | null {
  const wanted = new Set(ids)
  if (!wanted.size) return null
  const groups = new Set<string>()
  let found = 0
  for (const track of doc.tracks) for (const clip of track.clips) {
    if (!wanted.has(clip.id)) continue
    found++
    if (clip.linkGroupId) groups.add(clip.linkGroupId)
  }
  if (found !== wanted.size) return null
  for (const track of doc.tracks) for (const clip of track.clips) {
    if (clip.linkGroupId && groups.has(clip.linkGroupId)) wanted.add(clip.id)
  }
  return wanted
}

export function deleteClipsDisabledReason(doc: TimelineDoc, ids: readonly ClipId[]): string | null {
  const selected = selection(doc, ids)
  if (!selected) return 'The selected clip is no longer in the timeline.'
  const roots = new Set(ids)
  for (const track of doc.tracks) {
    if (!track.locked) continue
    for (const clip of track.clips) {
      if (selected.has(clip.id)) return roots.has(clip.id)
        ? 'Unlock the selected clip’s track first.'
        : 'Unlock every track containing a linked clip first.'
    }
  }
  return null
}

export function copyClips(doc: TimelineDoc, ids: readonly ClipId[]): ClipClipboard | null {
  const selected = selection(doc, ids)
  if (!selected) return null
  const lanes: Lane[] = []
  const indexes = { video: 0, audio: 0 }
  let startFrame = Infinity
  let endFrame = 0
  for (const track of doc.tracks) {
    const index = indexes[track.kind]++
    const clips = track.clips.filter(clip => selected.has(clip.id)).sort(byStart)
    if (!clips.length) continue
    for (const clip of clips) {
      startFrame = Math.min(startFrame, clip.timelineRange.startFrame)
      endFrame = Math.max(endFrame, rangeEnd(clip.timelineRange))
    }
    const transitions = track.transitions.filter(t => selected.has(t.fromClipId) && selected.has(t.toClipId))
    lanes.push({ kind: track.kind, index, clips, transitions })
  }
  return { lanes: JSON.parse(JSON.stringify(lanes)), startFrame, endFrame }
}

/** Linear sweep over sorted ranges, including non-clip lane occupants. */
function fits(track: Track, lane: Lane, delta: number): boolean {
  if (track.locked) return false
  const occupied = [...track.clips, ...track.adjustments ?? [], ...track.sequenceInstances ?? [],
    ...track.multicamInstances ?? []].sort((a, b) => a.timelineRange.startFrame - b.timelineRange.startFrame)
  let index = 0
  for (const { timelineRange } of lane.clips) {
    const start = timelineRange.startFrame + delta
    while (index < occupied.length && rangeEnd(occupied[index].timelineRange) <= start) index++
    if (occupied[index] && occupied[index].timelineRange.startFrame < start + timelineRange.durationFrames) return false
  }
  return true
}

/** Move the entire same-kind block together so gaps between lanes survive fallback. */
function destinations(doc: TimelineDoc, clipboard: ClipClipboard, delta: number) {
  const targets = new Map<Lane, Track>()
  for (const kind of ['video', 'audio'] as const) {
    const lanes = clipboard.lanes.filter(lane => lane.kind === kind)
    if (!lanes.length) continue
    const tracks = doc.tracks.filter(track => track.kind === kind)
    const preferred = lanes[0].index
    const candidates = tracks.map((_, index) => index)
      .sort((a, b) => Math.abs(a - preferred) - Math.abs(b - preferred) || b - a)
    const first = candidates.find(index => lanes.every(lane => {
      const track = tracks[index + lane.index - preferred]
      return track && fits(track, lane, delta)
    }))
    if (first === undefined) return null
    for (const lane of lanes) targets.set(lane, tracks[first + lane.index - preferred])
  }
  return targets
}

function animationTargets(clip: Pick<Clip, 'animation'>) {
  return [...clip.animation?.effectTracks ?? [], ...clip.animation?.effectPathTracks ?? []]
}

function allocator(project: SequenceProject, clipboard: ClipClipboard, factory: SequenceIdFactory) {
  const used = new Set(sequenceProjectReservedIds(project))
  // Dormant animation lanes and copied entities removed since Copy still own IDs.
  for (const doc of project.sequences) for (const track of doc.tracks) {
    for (const item of [...track.clips, ...track.adjustments ?? []]) {
      for (const lane of animationTargets(item)) used.add(lane.effectId)
    }
  }
  for (const lane of clipboard.lanes) {
    for (const t of lane.transitions) used.add(t.id)
    for (const clip of lane.clips) {
      used.add(clip.id)
      if (clip.linkGroupId) used.add(clip.linkGroupId)
      for (const effect of [...clip.effects, ...clip.audioEffects ?? []]) used.add(effect.id)
      for (const target of animationTargets(clip)) used.add(target.effectId)
      if (clip.title) for (const id of titleDefinitionUsage(clip.title).elementIds) used.add(id)
      for (const target of clip.animation?.titleTracks ?? []) used.add(target.elementId)
    }
  }
  return (kind: SequenceEntityKind, sourceId?: string) => {
    for (let attempt = 0; attempt < 32; attempt++) {
      const id = factory(kind, sourceId)
      if (id && id.length <= MAX_DOCUMENT_ID_CHARACTERS && !used.has(id)) {
        used.add(id)
        return id
      }
    }
    throw new RangeError('Unable to allocate a unique clipboard identity.')
  }
}

export function pasteClips(
  project: SequenceProject, sequenceId: string, clipboard: ClipClipboard,
  frame: number, factory: SequenceIdFactory,
) {
  const doc = sequenceById(project, sequenceId)
  const delta = frame - clipboard.startFrame
  if (!doc || !Number.isSafeInteger(frame) || frame < 0 ||
    !Number.isSafeInteger(clipboard.endFrame + delta)) return null
  const targets = destinations(doc, clipboard, delta)
  if (!targets?.size) return null
  const tracks = doc.tracks.slice()
  const ids = new Map<string, string>()
  const groups = new Map<string, string>()
  const fresh = allocator(project, clipboard, factory)
  try {
    for (const [lane, track] of targets) {
      const { clips, transitions } = JSON.parse(JSON.stringify(lane)) as Lane
      for (const clip of clips) {
        const id = fresh('clip', clip.id)
        ids.set(clip.id, id)
        clip.id = id
        clip.timelineRange.startFrame += delta
        if (isProceduralTitleClip(clip)) clip.assetId = proceduralTextAssetId(id)
        if (clip.title || clip.animation?.titleTracks?.length) {
          const title = copyTitleForNewOwner(clip, () => fresh('title-element'))
          if (!title) return null
          Object.assign(clip, title)
        }
        if (clip.linkGroupId) {
          const group = groups.get(clip.linkGroupId) ?? fresh('link-group', clip.linkGroupId)
          groups.set(clip.linkGroupId, group)
          clip.linkGroupId = group
        }
        const effects = new Map<string, string>()
        const remap = (old: string) => {
          const next = effects.get(old) ?? fresh('effect', old)
          effects.set(old, next)
          return next
        }
        for (const effect of clip.effects) effect.id = remap(effect.id)
        for (const target of animationTargets(clip)) target.effectId = remap(target.effectId)
        for (const effect of clip.audioEffects ?? []) effect.id = fresh('audio-effect', effect.id)
      }
      for (const transition of transitions) {
        transition.id = fresh('transition', transition.id)
        transition.fromClipId = ids.get(transition.fromClipId)!
        transition.toClipId = ids.get(transition.toClipId)!
      }
      tracks[tracks.indexOf(track)] = {
        ...track, clips: [...track.clips, ...clips].sort(byStart),
        transitions: [...track.transitions, ...transitions],
      }
    }
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
  const next = replaceProjectSequence(project, sequenceId, { ...doc, tracks })
  return next === project ? null : { project: next, clipIds: [...ids.values()] }
}

export function duplicateClips(
  project: SequenceProject, sequenceId: string, ids: readonly ClipId[], factory: SequenceIdFactory,
) {
  const doc = sequenceById(project, sequenceId)
  const copy = doc && copyClips(doc, ids)
  return copy ? pasteClips(project, sequenceId, copy, copy.endFrame, factory) : null
}

function rippleShift(removed: Clip[]) {
  const shifts = [0]
  for (const clip of removed) shifts.push(shifts[shifts.length - 1] + clip.timelineRange.durationFrames)
  return (frame: number) => {
    let low = 0
    let high = removed.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (rangeEnd(removed[mid].timelineRange) <= frame) low = mid + 1
      else high = mid
    }
    return shifts[low]
  }
}

/** Remove the complete link closure, subtracting each removed span exactly once. */
export function deleteClips(doc: TimelineDoc, ids: readonly ClipId[], ripple = false): TimelineDoc {
  const selected = selection(doc, ids)
  if (!selected) return doc
  const plans = new Map<Track, (frame: number) => number>()
  const groupShifts = new Map<string, number>()
  for (const track of doc.tracks) {
    const removed = track.clips.filter(clip => selected.has(clip.id)).sort(byStart)
    if (removed.length && track.locked) return doc
    const displacement = ripple && removed.length ? rippleShift(removed) : () => 0
    if (removed.length) plans.set(track, displacement)
    if (!ripple) continue
    // An untouched lane contributes zero, even when its partner moves elsewhere.
    for (const items of [track.clips, track.sequenceInstances ?? [], track.multicamInstances ?? []]) {
      for (const item of items) {
        const group = item.linkGroupId
        if (!group || selected.has(item.id)) continue
        const delta = displacement(item.timelineRange.startFrame)
        const previous = groupShifts.get(group)
        if (previous !== undefined && previous !== delta) return doc
        groupShifts.set(group, delta)
      }
    }
  }
  const tracks = doc.tracks.map(track => {
    const displacement = plans.get(track)
    if (!displacement) return track
    const shift = <T extends Pick<Clip, 'timelineRange'>>(item: T): T => {
      const delta = displacement(item.timelineRange.startFrame)
      return delta === 0 ? item : { ...item, timelineRange: {
        ...item.timelineRange, startFrame: item.timelineRange.startFrame - delta,
      } }
    }
    return reconcileTransitions(track, {
      ...track, clips: track.clips.filter(clip => !selected.has(clip.id)).map(shift),
      ...(track.adjustments && { adjustments: track.adjustments.map(shift) }),
      ...(track.sequenceInstances && { sequenceInstances: track.sequenceInstances.map(shift) }),
      ...(track.multicamInstances && { multicamInstances: track.multicamInstances.map(shift) }),
    })
  })
  return { ...doc, tracks }
}
