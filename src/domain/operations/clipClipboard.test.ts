import { expect, test } from 'vitest'
import { attributeClip, attributeProject } from '../../test/clipAttributeFixtures'
import { documentAtAggregateEffectBudget } from '../../test/effectBudgetFixtures'
import { sequenceProjectFromTimeline } from '../projectSequences'
import { copyClips, deleteClips, duplicateClips, pasteClips } from './clipClipboard'

function factory() {
  let index = 0
  return () => `new-${++index}`
}

function linkedProject() {
  const project = attributeProject()
  const tracks = project.sequences[0].tracks
  const audio = attributeClip('partner', 5)
  audio.linkGroupId = tracks[0].clips[0].linkGroupId = 'av'
  audio.audio!.fadeOutFrames = 14
  audio.audioEffects = [{ type: 'future', version: 1, id: 'fx', enabled: false, params: {} }]
  tracks.find(t => t.kind === 'audio')!.clips = [audio]
  return project
}

test('copy is isolated and repeatable and remaps linked partners, settings, owned and orphan keys', () => {
  const project = linkedProject()
  const doc = project.sequences[0]
  const source = doc.tracks[0].clips[0]
  const copied = copyClips(doc, ['source', 'partner', 'source'])!
  source.transform.x = 7
  const first = pasteClips(project, doc.id, copied, 300, factory())!
  const second = pasteClips(first.project, doc.id, copied, 500, factory())!
  expect(first.clipIds).toHaveLength(2)
  expect(new Set([...first.clipIds, ...second.clipIds]).size).toBe(4)
  const tracks = second.project.sequences[0].tracks
  const pasted = tracks[0].clips.at(-1)!
  const partner = tracks.find(t => t.kind === 'audio')!.clips.at(-1)!
  expect(pasted.timelineRange.startFrame).toBe(500)
  expect(partner.timelineRange.startFrame).toBe(505)
  expect(partner.linkGroupId).toBe(pasted.linkGroupId)
  expect(partner.linkGroupId).not.toBe('av')
  expect(partner.audioEffects![0].id).not.toBe('fx')
  expect(partner.audio?.fadeOutFrames).toBe(14)
  expect(pasted.transform.x).toBe(123)
  expect(pasted.animation?.tracks).toEqual(source.animation?.tracks)
  const targets = pasted.animation!.effectTracks!.map(t => t.effectId)
  expect(targets.slice(0, 2)).toEqual(pasted.effects.map(e => e.id))
  expect(targets[2]).not.toBe('orphan')
  expect(pasted.effects[0].params).toEqual(source.effects[0].params)
  expect(pasted.effects[0].params).not.toBe(source.effects[0].params)
})

test('fallback preserves sparse lane offsets and a blocked lane rejects the whole batch', () => {
  const project = attributeProject()
  const doc = project.sequences[0]
  const v1 = doc.tracks[0]
  doc.tracks = [v1, ...[2, 3, 4].map(n => ({
    ...v1, id: 'v' + n, clips: n === 3 ? [attributeClip('upper', 10)] : [],
  }))]
  const copy = copyClips(doc, ['source', 'upper'])!
  const placed = pasteClips(project, doc.id, copy, 0, factory())!
  expect(placed.project.sequences[0].tracks.map(t => t.clips.length)).toEqual([3, 1, 1, 1])
  doc.tracks[3].locked = true
  expect(pasteClips(project, doc.id, copy, 0, factory())).toBeNull()
  expect(pasteClips(project, doc.id, copy, 500, () => 'source')).toBeNull()
  expect(pasteClips(project, doc.id, copy, Number.MAX_SAFE_INTEGER, factory())).toBeNull()
  expect(doc.tracks[1].clips).toHaveLength(0)
})

test('duplicate uses the rightmost linked edge, and rejects aggregate budget overflow', () => {
  const project = linkedProject()
  const result = duplicateClips(project, project.rootSequenceId, ['source'], factory())!
  const clips = result.project.sequences[0].tracks.flatMap(track => track.clips)
  expect(clips.filter(c => result.clipIds.includes(c.id)).map(c => c.timelineRange.startFrame)).toEqual([65, 70])
  const doc = documentAtAggregateEffectBudget('params')
  expect(duplicateClips(sequenceProjectFromTimeline(doc), doc.id, [doc.tracks[0].clips[0].id], factory())).toBeNull()
})

test('delete and ripple close linked selections atomically, counting each duration only once', () => {
  const doc = linkedProject().sequences[0]
  const audio = doc.tracks.find(track => track.kind === 'audio')!
  const ids = ['first', 'source', 'partner']
  const next = deleteClips(doc, ids, true)
  expect(next.tracks[0].clips[0].timelineRange.startFrame).toBe(80)
  expect(next.tracks.find(track => track.kind === 'audio')!.clips).toEqual([])
  expect(deleteClips(doc, ids).tracks[0].clips[0].timelineRange.startFrame).toBe(200)
  audio.locked = true
  expect(deleteClips(doc, ['first', 'source'], true)).toBe(doc)
  expect(deleteClips(doc, ['first', 'missing'])).toBe(doc)
})

test.each([true, false])('ripple cannot move one compound lane past an untouched audio partner (locked %s)', locked => {
  const doc = attributeProject().sequences[0]
  const video = doc.tracks[0]
  const audio = doc.tracks.find(track => track.kind === 'audio')!
  const pair = {
    kind: 'sequence' as const, sequenceId: 'child', name: 'Compound', sourceStartFrame: 0,
    linkGroupId: 'pair', timelineRange: { startFrame: 60, durationFrames: 100 },
  }
  video.clips = [attributeClip('intro')]
  video.sequenceInstances = [{ ...pair, id: 'video' }]
  audio.sequenceInstances = [{ ...pair, id: 'audio' }]
  audio.locked = locked
  expect(deleteClips(doc, ['intro'], true)).toBe(doc)
  expect(deleteClips(doc, ['intro']).tracks[0].clips).toEqual([])
  expect(video.sequenceInstances[0].timelineRange.startFrame).toBe(60)

  audio.clips = [attributeClip('lead')]
  const result = deleteClips(doc, ['intro', 'lead'], true)
  if (locked) expect(result).toBe(doc)
  else expect(result.tracks.flatMap(track => track.sequenceInstances ?? [])
    .map(item => item.timelineRange.startFrame)).toEqual([0, 0])
})

test('ripple checks surviving ordinary and multicam links, including lanes with unequal removals', () => {
  const doc = attributeProject().sequences[0]
  const video = doc.tracks[0]
  const audio = doc.tracks.find(track => track.kind === 'audio')!
  video.clips = [attributeClip('intro'), attributeClip('second', 60), { ...attributeClip('v', 120), linkGroupId: 'av' }]
  audio.clips = [attributeClip('lead'), { ...attributeClip('a', 130), linkGroupId: 'av' }]
  const ids = ['intro', 'second', 'lead']
  expect(deleteClips(doc, ids, true)).toBe(doc)
  video.clips.pop()
  audio.clips.pop()
  const pair = {
    kind: 'multicam' as const, multicamId: 'cameras', name: 'Multicam', sourceStartFrame: 0,
    linkGroupId: 'av', timelineRange: { startFrame: 120, durationFrames: 60 },
  }
  video.multicamInstances = [{ ...pair, id: 'video' }]
  audio.multicamInstances = [{ ...pair, id: 'audio' }]
  expect(deleteClips(doc, ids, true)).toBe(doc)
})
