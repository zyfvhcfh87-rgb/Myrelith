import { useProjectSessionStore } from '../../state/projectSessionStore'

export function MediaRelinkStatus() {
  const {
    phase,
    scannedFileCount,
    processedFileCount,
    connectedCount,
    skippedCount,
    errors,
  } = useProjectSessionStore((state) => state.activeMediaRelink)

  if (phase === 'idle') return null

  const message = phase === 'scanning'
    ? `Checking ${processedFileCount} of ${scannedFileCount} source ${scannedFileCount === 1 ? 'file' : 'files'}…`
    : phase === 'awaiting-choice'
      ? `Checked ${processedFileCount} of ${scannedFileCount} · waiting for a source choice · ${connectedCount} connected so far`
      : `Relink finished · ${processedFileCount} of ${scannedFileCount} checked · ${connectedCount} connected · ${skippedCount} skipped`

  return (
    <section className="media-relink-status" aria-label="Media relink status">
      <p role="status" data-phase={phase}>{message}</p>
      {scannedFileCount > 0 ? (
        <progress
          aria-label="Folder relink progress"
          max={scannedFileCount}
          value={Math.min(processedFileCount, scannedFileCount)}
        />
      ) : null}
      {errors.length > 0 ? (
        <ul className="media-relink-errors" role="alert">
          {errors.map((error, index) => (
            <li key={`${index}-${error}`}>{error}</li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
