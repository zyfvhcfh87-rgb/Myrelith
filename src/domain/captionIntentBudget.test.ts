import { freeze } from 'immer'
import { describe, expect, test } from 'vitest'
import { captionIntentOwners, captionRetentionError, type CaptionUsageCache } from './captionIntentBudget'
import type { SequenceProject } from './projectSequences'
import { captionBudgetProject, opaqueCaptionBytes } from '../test/captionIntentFixtures'

/** Current + 7 past + 7 future snapshots at exactly 2 MiB each: 30 MiB held. */
function heldHistory() {
  const project = freeze(captionBudgetProject(2_097_152), true)
  const copy = (name: string): SequenceProject => ({ ...project, name })
  return {
    project,
    past: Array.from({ length: 7 }, (_, i) => copy(`Past ${i}`)),
    future: Array.from({ length: 7 }, (_, i) => copy(`Future ${i}`)),
    retainedCaptionOwners: {},
  }
}

describe('owner-held caption usage cache', () => {
  test('matches uncached admission at the 32 MiB boundary, cold and warm', () => {
    const state = heldHistory()
    const candidate = { ...state.project, name: 'Candidate' }
    const oneMore = [{ style: { version: 1, params: {} } }]
    const oversized = captionBudgetProject(2_097_153)
    const invalid = { ...state, future: [...state.future.slice(1), captionBudgetProject(0)] }
    invalid.future[6].sequences[0].captionTracks![0].style = { version: 1, params: { color: 'x'.repeat(129) } }
    const cases = [
      [state, candidate, []],
      [state, candidate, oneMore],
      [state, oversized, []],
      [invalid, candidate, []],
    ] as const
    const cache: CaptionUsageCache = new WeakMap()
    for (const pass of ['cold', 'warm']) {
      for (const [held, next, owners] of cases) {
        expect(captionRetentionError(held, next, owners, cache), pass)
          .toBe(captionRetentionError(held, next, owners))
      }
    }
    expect(captionRetentionError(state, candidate, [], cache)).toBeNull()
    expect(captionRetentionError(state, candidate, oneMore, cache)).toMatch(/32 MiB/)
    expect(captionRetentionError(state, oversized, [], cache)).toMatch(/2 MiB/)
    expect(captionRetentionError(invalid, candidate, [], cache)).toMatch(/character bound|primitive/)
  })

  test('shares immutable track usage while measuring candidates and replaced track references afresh', () => {
    const state = heldHistory()
    const candidate = captionBudgetProject(2_097_152)
    const cache: CaptionUsageCache = new WeakMap()
    expect(captionRetentionError(state, candidate, [], cache)).toBeNull()
    for (const sequence of state.project.sequences) expect(cache.get(sequence.captionTracks!)).toBe(1_048_576)
    expect(cache.has(candidate.sequences[0].captionTracks!)).toBe(false)
    state.past[0].sequences = captionBudgetProject(2_097_153).sequences
    expect(captionRetentionError(state, candidate, [], cache)).toMatch(/2 MiB/)
  })

  test('shallow-frozen tracks cannot hide a mutated nested cue style in held history', () => {
    const project = captionBudgetProject(2_097_152)
    const tracks = project.sequences[0].captionTracks!
    Object.freeze(tracks)
    const state = { project, past: [], future: [], retainedCaptionOwners: {} }
    const cache: CaptionUsageCache = new WeakMap()
    expect(captionRetentionError(state, undefined, [], cache)).toBeNull()
    tracks[0].items[0].origin = opaqueCaptionBytes(64)
    expect(captionRetentionError(state, undefined, [], cache)).toMatch(/2 MiB/)
    delete tracks[0].items[0].origin
    Object.assign(tracks[0].items[0].style!.params, { invalid: 'x'.repeat(129) })
    expect(captionRetentionError(state, undefined, [], cache)).toBe(captionRetentionError(state))
    expect(captionRetentionError(state, undefined, [], cache)).not.toBeNull()
  })

  test('recounts a valid cue mutation that tips shared shallow-frozen history over 32 MiB', () => {
    const project = captionBudgetProject(2_097_151)
    const tracks = project.sequences[1].captionTracks!
    Object.freeze(tracks)
    const state = { project, past: Array<SequenceProject>(15).fill(project), future: [], retainedCaptionOwners: {} }
    const cache: CaptionUsageCache = new WeakMap()
    const additional = [{ style: opaqueCaptionBytes(32) }]
    const cue = tracks[0].items.at(-1)!
    cue.style = opaqueCaptionBytes(4093)
    expect(captionRetentionError(state, undefined, additional, cache)).toBeNull()
    cue.style = opaqueCaptionBytes(4096)
    expect(captionRetentionError(state, undefined, additional, cache)).toMatch(/32 MiB/)
  })

  test('undo-style checks without a candidate charge every held occurrence', () => {
    const state = heldHistory()
    const repeated = { ...state, past: [...state.past, state.project] }
    const cache: CaptionUsageCache = new WeakMap()
    const extra = captionIntentOwners(captionBudgetProject(2_097_152))
    expect(captionRetentionError(repeated, undefined, [], cache)).toBeNull()
    expect(captionRetentionError(repeated, undefined, extra, cache)).toMatch(/32 MiB/)
    expect(captionRetentionError(repeated, undefined, extra)).toMatch(/32 MiB/)
  })
})
