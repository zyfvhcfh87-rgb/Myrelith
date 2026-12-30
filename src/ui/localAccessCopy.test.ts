import { describe, expect, test } from 'vitest'
import {
  LOCAL_ACCESS_EXPLANATION,
  localAccessChoiceDescription,
  localAccessChoiceLabel,
  portableAccessGuidance,
} from './localAccessCopy'

describe('local access copy', () => {
  test('shows only the guidance needed for each missing picker', () => {
    expect(portableAccessGuidance({ saveFilePicker: true, openFilePicker: true })).toBe('')
    const saveOnly = portableAccessGuidance({ saveFilePicker: true, openFilePicker: false })
    expect(saveOnly).toContain('Relink')
    expect(saveOnly).not.toContain('Save downloads')
    const openOnly = portableAccessGuidance({ saveFilePicker: false, openFilePicker: true })
    expect(openOnly).toContain('Save downloads a portable .myrelith file')
    expect(openOnly).not.toContain('Relink')
  })

  test('uses the same remember and once nouns for every local-file action', () => {
    expect(localAccessChoiceLabel('Open', 'remember')).toBe('Open & remember')
    expect(localAccessChoiceLabel('Import', 'once')).toBe('Import once')
    expect(localAccessChoiceLabel('Relink folder', 'remember'))
      .toBe('Relink folder & remember')
    expect(localAccessChoiceDescription('once')).toContain('Do not save')
    expect(LOCAL_ACCESS_EXPLANATION).toContain('never copies or uploads')
    expect(LOCAL_ACCESS_EXPLANATION).toContain('browser-only')
  })
})
