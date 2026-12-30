import {
  mediaCompatibilityStatusText,
  mediaRuntimeSurfaceLabel,
  omittedPartialImportTracks,
  partialTrackImportOption,
  type MediaCompatibilityItem,
} from '../../domain/mediaCompatibility'
import type { PartialTrackImportSelection } from '../../domain/schema'
import { trackLabel, formatTrack } from './mediaPoolFormatting'

export function CompatibilityDiagnostics({
  item,
  busy,
  onReviewPartial,
  onRetry,
}: {
  item: MediaCompatibilityItem
  busy: boolean
  onReviewPartial?: (
    selection: PartialTrackImportSelection,
    trigger: HTMLButtonElement,
  ) => void
  onRetry?: () => void
}) {
  const report = item.report
  const partialOption = partialTrackImportOption(report)
  const acceptedOmissions = report ? omittedPartialImportTracks(report) : []
  const retryable = item.status === 'limited'
    || item.status === 'unsupported'
    || item.status === 'error'
  const runtimeFailures = report?.runtimeFailures ?? []
  const failedTracks = report?.tracks.filter((track) => (
    !track.decodable
    && !acceptedOmissions.includes(track)
    && !runtimeFailures.some((failure) =>
      failure.trackKind === track.kind
      && failure.reason === track.reason
      && failure.detail === track.detail,
    )
  )) ?? []

  return (
    <section
      role="gridcell"
      className="media-compatibility"
      data-status={item.status}
      aria-label={`${item.fileName} compatibility`}
    >
      <div className="media-compatibility-heading">
        <p
          className="media-compatibility-status"
          role="status"
          aria-label={`${item.fileName} compatibility status`}
          aria-live="polite"
          aria-atomic="true"
        >
          {mediaCompatibilityStatusText(item)}
        </p>
        {retryable && onRetry ? (
          <button
            className="media-compatibility-retry"
            type="button"
            aria-label={`Retry compatibility check for ${item.fileName}`}
            disabled={busy}
            onClick={onRetry}
          >
            Retry
          </button>
        ) : null}
      </div>

      {!report ? (
        <p className="media-compatibility-note">
          Reading file bytes and media metadata…
        </p>
      ) : (
        <>
          <dl className="media-compatibility-grid">
            <div>
              <dt>Container</dt>
              <dd>
                {report.container
                  ? `${report.container.name} · ${report.container.fullMimeType}`
                  : 'Not detected'}
              </dd>
            </div>
            {report.tracks.map((track) => (
              <div key={`${track.kind}-${track.number}`}>
                <dt>{trackLabel(track)}</dt>
                <dd>{formatTrack(track)}</dd>
              </div>
            ))}
            {report.image ? (
              <div>
                <dt>Still image</dt>
                <dd>
                  {report.image.format.toUpperCase()}
                  {' · '}
                  {report.image.width}×{report.image.height}
                  {' · '}
                  {report.image.decodePath === 'image-decoder'
                    ? 'ImageDecoder'
                    : 'ImageBitmap'}
                  {report.image.firstFrameOnly ? ' · First frame only' : ''}
                </dd>
              </div>
            ) : null}
          </dl>
          {report.detail && runtimeFailures.length === 0 ? (
            <p
              className="media-compatibility-summary"
              data-partial-import={report.partialImport ? 'accepted' : undefined}
            >
              {report.detail}
            </p>
          ) : null}
          {acceptedOmissions.length > 0 ? (
            <ul className="media-partial-import-omissions">
              {acceptedOmissions.map((track) => (
                <li key={`${track.kind}-${track.number}`}>
                  <strong>{trackLabel(track)} omitted:</strong>{' '}
                  {track.detail ?? 'Omitted by the explicit partial-import choice.'}
                </li>
              ))}
            </ul>
          ) : null}
          {failedTracks.length > 0 ? (
            <ul className="media-compatibility-failures">
              {failedTracks.map((track) => (
                <li key={`${track.kind}-${track.number}`}>
                  <strong>{trackLabel(track)}:</strong>{' '}
                  {track.detail ?? 'This track is not usable in this browser.'}
                </li>
              ))}
            </ul>
          ) : null}
          {runtimeFailures.length > 0 ? (
            <ul className="media-compatibility-failures">
              {runtimeFailures.map((failure, index) => (
                <li key={`${failure.surface}-${failure.trackKind}-${index}`}>
                  <strong>{mediaRuntimeSurfaceLabel(failure.surface)}:</strong>{' '}
                  {failure.detail}
                </li>
              ))}
            </ul>
          ) : null}
          {partialOption && onReviewPartial ? (
            <div className="media-partial-import-action">
              <p>
                Importing {partialOption === 'video-only' ? 'video only' : 'audio only'} will
                omit{' '}
                {report.tracks
                  .filter((track) => track.kind !== (
                    partialOption === 'video-only' ? 'video' : 'audio'
                  ))
                  .map(trackLabel)
                  .join(', ')}.
                {' '}The omitted track content will not appear on the timeline or in exports.
              </p>
              <button
                className="media-partial-import-button"
                type="button"
                aria-label={`Review ${partialOption} import for ${item.fileName}`}
                aria-haspopup="dialog"
                disabled={busy}
                onClick={(event) => onReviewPartial(
                  partialOption,
                  event.currentTarget,
                )}
              >
                Review {partialOption === 'video-only' ? 'video only' : 'audio only'}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}
