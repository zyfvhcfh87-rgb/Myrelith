export type LocalAccessMode = 'remember' | 'once'

export type LocalAccessAction =
  | 'Open'
  | 'Import'
  | 'Relink'
  | 'Relink folder'

export const LOCAL_ACCESS_EXPLANATION =
  'Remember access stores a browser-only permission and a file or folder label. Myrelith never copies or uploads the file. Use once keeps access only for this session.'

export function localAccessChoiceLabel(
  action: LocalAccessAction,
  mode: LocalAccessMode,
): string {
  return mode === 'remember'
    ? `${action} & remember`
    : `${action} once`
}

export function localAccessChoiceDescription(mode: LocalAccessMode): string {
  return mode === 'remember'
    ? 'Reconnect directly in future sessions when browser permission is still available.'
    : 'Do not save permission to reopen this file or folder after this session.'
}

export function portableAccessGuidance(
  { saveFilePicker, openFilePicker }: { saveFilePicker: boolean; openFilePicker: boolean },
): string {
  return [
    !saveFilePicker && 'Save downloads a portable .myrelith file. Changes won’t be saved in place.',
    !openFilePicker && 'To reconnect offline media for this session, choose Relink and select the original files.',
  ].filter(Boolean).join(' ')
}

export const BUFFERED_DOWNLOAD_GUIDANCE =
  'Browser download prepares the full export in memory before you can download it.'

export const PNG_DOWNLOAD_GUIDANCE =
  'Browser download collects the PNG files in memory as a single ZIP.'

export const LENS_UNAVAILABLE_GUIDANCE =
  'Manual lens correction is unavailable in preview. Turn it off to keep editing and grading colors on the CPU.'
