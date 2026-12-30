/** Count every retained descriptor occurrence, including dormant sequences. */
import { CAPTION_INTENT_LIMITS, inspectCaptionIntent, type CaptionIntentDescriptor } from './captionIntent'
import { captionTracksValidationError } from './captions'
import { isPlainRecord } from './guards'
import type { SequenceProject } from './projectSequences'
import type { CaptionItem, CaptionTrack } from './schema'

export interface CaptionIntentOwner { readonly style?: CaptionIntentDescriptor; readonly origin?: CaptionIntentDescriptor }
export function captionIntentOwners(project: SequenceProject): readonly (CaptionItem | CaptionTrack)[] {
  return project.sequences.flatMap((sequence) => (sequence.captionTracks ?? []).flatMap((track) => [track, ...track.items]))
}
function bytes(owners: readonly CaptionIntentOwner[]): number {
  let total = 0
  for (const owner of owners) for (const descriptor of [owner.style, owner.origin]) {
    if (descriptor === undefined) continue
    const inspected = inspectCaptionIntent(descriptor)
    if (inspected.kind === 'invalid') throw new RangeError(inspected.reason)
    total += inspected.serializedUtf8Bytes
  }
  return total
}
// Only track data enters validation and byte accounting. Document settings
// and cross-sequence identity/aggregate checks remain outside this cache.
const validatedTracks = new WeakMap<readonly CaptionTrack[], number>()

function deeplyFrozenData(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== 'object') return typeof value !== 'function'
  // tracks -> track -> items -> cue -> descriptor -> params
  if (depth > 5 || !Object.isFrozen(value)) return false
  if (Array.isArray(value) ? Object.getPrototypeOf(value) !== Array.prototype : !isPlainRecord(value)) return false
  return Reflect.ownKeys(value).every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    return field !== undefined && 'value' in field && deeplyFrozenData(field.value, depth + 1)
  })
}

function projectBytes(project: SequenceProject, validateTracks = false): number {
  let total = 0
  for (const { captionTracks: tracks } of project.sequences) {
    if (!tracks?.length) continue
    let usage = validatedTracks.get(tracks)
    if (usage === undefined) {
      usage = bytes(tracks.flatMap((track) => [track, ...track.items]))
      if (validateTracks) {
        const error = captionTracksValidationError(tracks)
        if (error) throw new RangeError(error)
        if (deeplyFrozenData(tracks)) validatedTracks.set(tracks, usage)
      }
    }
    total += usage
  }
  return total
}

export function captionProjectIntentError(
  project: SequenceProject,
  { validateTracks = false }: { validateTracks?: boolean } = {},
): string | null {
  try { return projectBytes(project, validateTracks) > CAPTION_INTENT_LIMITS.maxProjectIntentBytes ? 'Caption style and origin exceed the 2 MiB project limit' : null }
  catch (cause) { return cause instanceof Error ? cause.message : 'Invalid caption intent' }
}
export interface CaptionRetentionState {
  readonly project: SequenceProject
  readonly past: readonly SequenceProject[]
  readonly future: readonly SequenceProject[]
  /** Each app owner registers every snapshot/preview/clipboard occurrence it holds. */
  readonly retainedCaptionOwners: Readonly<Record<string, readonly CaptionIntentOwner[]>>
}
/**
 * Per-snapshot descriptor bytes kept by the caller. Only an owner that never
 * mutates its held snapshots (the document store's current/past/future) may
 * supply one; the admission candidate is always measured afresh.
 */
export type CaptionUsageCache = WeakMap<SequenceProject, number>
export function captionRetentionError(state: CaptionRetentionState, candidate?: SequenceProject,
  additional: readonly CaptionIntentOwner[] = [], heldUsage?: CaptionUsageCache): string | null {
  try {
    let retained = bytes(additional)
    for (const project of [...(candidate ? [candidate] : []), state.project, ...state.past, ...state.future]) {
      const cache = project === candidate ? undefined : heldUsage
      let usage = cache?.get(project)
      if (usage === undefined) {
        usage = projectBytes(project)
        cache?.set(project, usage)
      }
      if (usage > CAPTION_INTENT_LIMITS.maxProjectIntentBytes) return 'Caption style and origin exceed the 2 MiB project limit'
      retained += usage
    }
    for (const owners of Object.values(state.retainedCaptionOwners)) retained += bytes(owners)
    return retained > CAPTION_INTENT_LIMITS.maxRetainedIntentBytes ? 'Caption style and origin exceed 32 MiB across the candidate, project, history and previews' : null
  } catch (cause) { return cause instanceof Error ? cause.message : 'Invalid retained caption intent' }
}
