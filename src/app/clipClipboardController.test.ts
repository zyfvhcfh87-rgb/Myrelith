import { afterEach, expect, test } from 'vitest'
import { useDocumentStore } from '../state/documentStore'
import { useMediaStore } from '../state/mediaStore'
import { useMulticamSelectionStore } from '../state/multicamSelectionStore'
import { useSequenceInstanceSelectionStore } from '../state/sequenceInstanceSelectionStore'
import { useTransportStore } from '../state/transportStore'
import { ATTRIBUTE_ASSET_DESCRIPTOR, attributeProject } from '../test/clipAttributeFixtures'
import { copySelectedClips, placeClips } from './clipClipboardController'

afterEach(() => {
  useMediaStore.getState().clearAssets()
  useTransportStore.getState().resetTransport()
  useSequenceInstanceSelectionStore.getState().setSelectedInstanceId(null)
  useMulticamSelectionStore.getState().setSelectedInstanceId(null)
})

test.each(['paste', 'duplicate'])('%s replaces instance selections only after a successful commit', action => {
  useDocumentStore.getState().setProject(attributeProject())
  const transport = useTransportStore.getState()
  transport.setSelectedClip('source')
  transport.setPlayheadFrame(300)
  expect(copySelectedClips()).toBeNull()
  useSequenceInstanceSelectionStore.getState().setSelectedInstanceId('compound')
  useMulticamSelectionStore.getState().setSelectedInstanceId('multicam')
  const ids = action === 'duplicate' ? ['source'] : undefined
  // Portable admission rejects the missing media descriptor.
  expect(placeClips(ids)).toBeTruthy()
  expect(useSequenceInstanceSelectionStore.getState().selectedInstanceId).toBe('compound')
  expect(useMulticamSelectionStore.getState().selectedInstanceId).toBe('multicam')
  expect(useTransportStore.getState().selectedClipIds).toEqual(['source'])
  expect(useDocumentStore.getState().past).toHaveLength(0)

  useMediaStore.getState().replaceAssets([ATTRIBUTE_ASSET_DESCRIPTOR], [])
  expect(placeClips(ids)).toBeNull()
  expect(useSequenceInstanceSelectionStore.getState().selectedInstanceId).toBeNull()
  expect(useMulticamSelectionStore.getState().selectedInstanceId).toBeNull()
  expect(useTransportStore.getState().selectedClipIds).toEqual([expect.stringMatching(/^clip_/)])
  expect(useDocumentStore.getState().past).toHaveLength(1)
})
