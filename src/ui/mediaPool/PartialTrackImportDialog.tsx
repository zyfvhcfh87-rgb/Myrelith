import { useEffect, useRef } from 'react'
import type { MediaCompatibilityItem } from '../../domain/mediaCompatibility'
import type { PartialTrackImportSelection } from '../../domain/schema'
import { trackLabel, formatTrack } from './mediaPoolFormatting'

export interface PartialTrackImportReview {
  itemId: string
  selection: PartialTrackImportSelection
}

export function PartialTrackImportDialog({
  item,
  selection,
  busy,
  onCancel,
  onConfirm,
}: {
  item: MediaCompatibilityItem
  selection: PartialTrackImportSelection
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const keptKind = selection === 'video-only' ? 'video' : 'audio'
  const omittedKind = keptKind === 'video' ? 'audio' : 'video'
  const keptTracks = item.report?.tracks.filter(
    (track) => track.kind === keptKind,
  ) ?? []
  const omittedTracks = item.report?.tracks.filter(
    (track) => track.kind === omittedKind,
  ) ?? []
  const keptLabels = keptTracks.map(trackLabel).join(', ')
  const omittedLabels = omittedTracks.map(trackLabel).join(', ')
  const titleId = 'media-partial-import-title'
  const descriptionId = 'media-partial-import-description'

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal()
    } else {
      dialog.setAttribute('open', '')
    }
    return () => {
      if (typeof dialog.close === 'function') {
        if (dialog.open) dialog.close()
      } else {
        dialog.removeAttribute('open')
      }
    }
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className="media-partial-import-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onCancel()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="media-partial-import-card">
        <header className="media-partial-import-header">
          <span className="media-import-eyebrow">Track choice</span>
          <h2 id={titleId}>
            Import “{item.fileName}” without {omittedKind}?
          </h2>
        </header>
        <div className="media-partial-import-body">
          <p id={descriptionId}>
            The original file stays unchanged. Myrelith will use {keptLabels} and
            {' '}omit {omittedLabels}. Omitted {omittedKind} will not appear on
            {' '}the timeline or in exports.
          </p>
          <dl className="media-partial-import-facts">
            {keptTracks.map((track) => (
              <div key={`keep-${track.kind}-${track.number}`}>
                <dt>Keep</dt>
                <dd>
                  <strong>{trackLabel(track)}</strong>
                  <span>{formatTrack(track)}</span>
                </dd>
              </div>
            ))}
            {omittedTracks.map((track) => (
              <div key={`omit-${track.kind}-${track.number}`} data-action="omit">
                <dt>Omit</dt>
                <dd>
                  <strong>{trackLabel(track)}</strong>
                  <span>{formatTrack(track)}</span>
                  <span>{track.detail ?? 'This track is not usable in this browser.'}</span>
                </dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="media-partial-import-dialog-actions">
          <button
            type="button"
            className="media-import-secondary"
            autoFocus
            disabled={busy}
            onClick={onCancel}
          >
            Keep as Limited
          </button>
          <button
            type="button"
            className="media-import-primary"
            disabled={busy}
            onClick={onConfirm}
          >
            Import {selection === 'video-only' ? 'video only' : 'audio only'}
          </button>
        </div>
      </div>
    </dialog>
  )
}
