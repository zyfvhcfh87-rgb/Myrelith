/** Stateless presentation sections for the export dialog. */

import type { RefObject } from 'react'
import {
  EXPORT_PRESETS,
  type ExportPresetId,
  type ExportProfile,
  type ExportSelectionId,
} from '../domain/exportProfile'
import type { TimelineDoc } from '../domain/schema'
import { formatProjectCanvas } from '../domain/projectSettings'
import type { ExportFilePickerAvailability } from '../app/exportFilePicker'
import type { ExportDirectoryPickerAvailability } from '../app/exportDirectoryPicker'
import {
  deliveryFileExtension,
  isDeliveryProfile,
  isImageSequenceProfile,
  type AudioOnlyContainer,
  type AlphaVideoCodec,
  type ChapterMode,
  type DeliveryKind,
  type ExportSettingsUnion,
} from '../domain/deliveryProduct'
import { BUFFERED_DOWNLOAD_GUIDANCE, PNG_DOWNLOAD_GUIDANCE } from './localAccessCopy'
import ExportProfilePicker, {
  type ExportPresetAvailability,
} from './ExportProfilePicker'
import {
  exportSettingsLabel,
  type ExportUiSelectionId,
} from './exportProfileUi'

export type ExportPhase =
  | 'configure'
  | 'choosing-file'
  | 'choosing-directory'
  | 'running'
  | 'cancelling'
  | 'download'
  | 'saved'
  | 'cancelled'

export type DeliveryKindUi = 'video' | DeliveryKind

export interface DownloadReady {
  url: string
  fileName: string
  formatLabel: string
  linkLabel: string
}

export interface SavedFileReady {
  fileName: string
  formatLabel: string
}

function selectedOutputDetail(settings: Readonly<ExportSettingsUnion>): string {
  if (isImageSequenceProfile(settings)) {
    return settings.destination === 'directory' ? 'image/png · folder' : 'image/png · .zip'
  }
  if (isDeliveryProfile(settings)) {
    return `${settings.mimeType} · .${deliveryFileExtension(settings)}`
  }
  return `${settings.mimeType} · .${settings.fileExtension}`
}

function selectedOutputSizeHint(
  settings: Readonly<ExportSettingsUnion>,
  estimatedSize: string,
): { readonly strong: string; readonly note: string } {
  if (isImageSequenceProfile(settings)) {
    return {
      strong: 'Depends on written frames',
      note: 'Each PNG is encoded locally; ZIP or folder size is not a bitrate estimate.',
    }
  }
  if (isDeliveryProfile(settings) && settings.kind === 'audio-only') {
    return {
      strong: 'Depends on range and sample rate',
      note: 'WAV uses the project sample rate and channels. Compressed audio follows the proven bitrate.',
    }
  }
  return {
    strong: `About ${estimatedSize}`,
    note: 'Bitrate-based estimate; variable bitrate and container overhead can change the final size.',
  }
}

interface ExportDialogHeaderProps {
  titleId: string
  busy: boolean
  closeButtonRef: RefObject<HTMLButtonElement | null>
  onClose(): void
}

export function ExportDialogHeader({
  titleId,
  busy,
  closeButtonRef,
  onClose,
}: ExportDialogHeaderProps) {
  return (
    <header className="export-dialog-header">
      <div>
        <span className="export-eyebrow">Deliver</span>
        <h2 id={titleId}>Export video</h2>
      </div>
      <button
        ref={closeButtonRef}
        type="button"
        className="export-close"
        aria-label="Close export dialog"
        disabled={busy}
        onClick={onClose}
      >
        ×
      </button>
    </header>
  )
}

interface ExportConfigurationProps {
  descriptionId: string
  doc: TimelineDoc
  displayProfile: Readonly<ExportProfile>
  outputSettings: Readonly<ExportSettingsUnion>
  estimatedSize: string
  selectionId: ExportUiSelectionId
  presetAvailability: readonly Readonly<ExportPresetAvailability>[]
  selectedSupported: boolean | null
  selectedReason: string | null
  filePickerAvailability: ExportFilePickerAvailability
  phase: ExportPhase
  selectedProfileRef: RefObject<HTMLInputElement | null>
  capabilityStatusRef: RefObject<HTMLDivElement | null>
  capabilityLoading: boolean
  capabilityError: string | null
  autoPresetId: ExportPresetId | null | undefined
  advancedDraftsValid: boolean
  hasContent: boolean
  offlineExportMessage: string | null
  filePickerMessage: string | null
  error: string | null
  onSelect(selectionId: ExportSelectionId): void
  onChangeProfile(profile: Readonly<ExportProfile>): void
  onDraftValidityChange(valid: boolean): void
  onRetryCapabilities(): void
  deliveryKind: DeliveryKindUi
  onDeliveryKind(kind: DeliveryKindUi): void
  chapterMode: ChapterMode
  onChapterMode(mode: ChapterMode): void
  pngPrefix: string
  onPngPrefix(value: string): void
  pngOverwrite: boolean
  onPngOverwrite(value: boolean): void
  pngDestination: 'download' | 'directory'
  onPngDestination(value: 'download' | 'directory'): void
  audioContainer: AudioOnlyContainer
  onAudioContainer(value: AudioOnlyContainer): void
  alphaCodec: AlphaVideoCodec
  onAlphaCodec(value: AlphaVideoCodec): void
  alphaVp9Supported: boolean | null
  alphaAv1Supported: boolean | null
  alphaReason: string | null
  directoryPickerAvailability: ExportDirectoryPickerAvailability
}

export function ExportConfiguration({
  descriptionId,
  doc,
  displayProfile,
  outputSettings,
  estimatedSize,
  selectionId,
  presetAvailability,
  selectedSupported,
  selectedReason,
  filePickerAvailability,
  phase,
  selectedProfileRef,
  capabilityStatusRef,
  capabilityLoading,
  capabilityError,
  autoPresetId,
  advancedDraftsValid,
  hasContent,
  offlineExportMessage,
  filePickerMessage,
  error,
  onSelect,
  onChangeProfile,
  onDraftValidityChange,
  onRetryCapabilities,
  deliveryKind,
  onDeliveryKind,
  chapterMode,
  onChapterMode,
  pngPrefix,
  onPngPrefix,
  pngOverwrite,
  onPngOverwrite,
  pngDestination,
  onPngDestination,
  audioContainer,
  onAudioContainer,
  alphaCodec,
  onAlphaCodec,
  alphaVp9Supported,
  alphaAv1Supported,
  alphaReason,
  directoryPickerAvailability,
}: ExportConfigurationProps) {
  const alphaOffered = alphaVp9Supported === true || alphaAv1Supported === true
  const sizeHint = selectedOutputSizeHint(outputSettings, estimatedSize)
  return (
    <>
      <p id={descriptionId} className="export-description">
        Export the selected range using the current project settings. Alternative
        products stay local and are offered only when this browser can produce them.
      </p>

      <fieldset className="export-delivery-kind" disabled={phase !== 'configure'}>
        <legend>Delivery product</legend>
        {([
          ['video', 'MP4 / WebM video'],
          ['image-sequence', 'PNG image sequence'],
          ['audio-only', 'Audio only'],
        ] as const).map(([kind, label]) => (
          <label key={kind} className="export-delivery-option">
            <input
              type="radio"
              name="export-delivery-kind"
              value={kind}
              checked={deliveryKind === kind}
              onChange={() => onDeliveryKind(kind)}
            />
            {label}
          </label>
        ))}
        <label className="export-delivery-option">
          <input
            type="radio"
            name="export-delivery-kind"
            value="alpha-video"
            checked={deliveryKind === 'alpha-video'}
            disabled={!alphaOffered}
            onChange={() => onDeliveryKind('alpha-video')}
          />
          Alpha video
          {!alphaOffered && (
            <span>
              {' '}
              {alphaReason ?? 'Offered only after a local encode/decode proof.'}
            </span>
          )}
        </label>
      </fieldset>

      <label className="export-delivery-option">
        <input
          type="checkbox"
          checked={chapterMode === 'sidecar'}
          disabled={phase !== 'configure'}
          onChange={(event) => onChapterMode(event.target.checked ? 'sidecar' : 'off')}
        />
        Include chapter sidecar JSON
        <span className="export-description">
          Markers in the selected range are written as integer frames and microseconds.
          This encoder cannot store chapters inside MP4 or WebM.
        </span>
      </label>

      {deliveryKind === 'image-sequence' && (
        <div className="export-delivery-options">
          <label htmlFor="export-png-prefix">PNG file prefix
            <input
              id="export-png-prefix"
              value={pngPrefix}
              maxLength={80}
              disabled={phase !== 'configure'}
              onChange={(event) => onPngPrefix(event.target.value)}
            />
          </label>
          <label htmlFor="export-png-destination">PNG destination
            <select
              id="export-png-destination"
              aria-describedby={directoryPickerAvailability.available ? undefined : 'export-png-destination-help'}
              value={pngDestination}
              disabled={phase !== 'configure'}
              onChange={(event) => onPngDestination(event.target.value as 'download' | 'directory')}
            >
              <option value="download">Browser download ZIP</option>
              <option value="directory" disabled={!directoryPickerAvailability.available}>
                Chosen folder
              </option>
            </select>
          </label>
          {!directoryPickerAvailability.available && (
            <p className="export-description" id="export-png-destination-help">
              {directoryPickerAvailability.reason} {PNG_DOWNLOAD_GUIDANCE}
            </p>
          )}
          <label className="export-delivery-option">
            <input
              type="checkbox"
              checked={pngDestination === 'directory' && pngOverwrite}
              disabled={phase !== 'configure'
                || pngDestination !== 'directory'
                || !directoryPickerAvailability.available}
              onChange={(event) => onPngOverwrite(event.target.checked)}
            />
            Overwrite existing PNG files in the chosen folder
          </label>
        </div>
      )}

      {deliveryKind === 'audio-only' && (
        <label htmlFor="export-audio-container">Audio-only format
          <select
            id="export-audio-container"
            value={audioContainer}
            disabled={phase !== 'configure'}
            onChange={(event) => onAudioContainer(event.target.value as AudioOnlyContainer)}
          >
            <option value="wav">WAV PCM (project sample rate)</option>
            <option value="mp4">AAC in M4A (if this browser can encode it)</option>
            <option value="webm">Opus in WebM (if this browser can encode it)</option>
          </select>
        </label>
      )}

      {deliveryKind === 'alpha-video' && alphaOffered && (
        <label htmlFor="export-alpha-codec">Alpha codec
          <select
            id="export-alpha-codec"
            value={alphaCodec}
            disabled={phase !== 'configure'}
            onChange={(event) => onAlphaCodec(event.target.value as AlphaVideoCodec)}
          >
            {alphaVp9Supported && <option value="vp9">VP9 in WebM</option>}
            {alphaAv1Supported && <option value="av1">AV1 in WebM</option>}
          </select>
        </label>
      )}

      {deliveryKind !== 'image-sequence' && !filePickerAvailability.available && (
        <p className="export-description" id="export-download-help">{BUFFERED_DOWNLOAD_GUIDANCE}</p>
      )}

      <dl className="export-profile">
        <div className="export-profile-row">
          <dt>Resolution</dt>
          <dd>
            <strong>{formatProjectCanvas(doc.width, doc.height)}</strong>
            <span>Timeline resolution (fixed)</span>
          </dd>
        </div>
        <div className="export-profile-row">
          <dt>Selected output</dt>
          <dd>
            <strong>{exportSettingsLabel(outputSettings)}</strong>
            <span>{selectedOutputDetail(outputSettings)}</span>
          </dd>
        </div>
        <div className="export-profile-row">
          <dt>Estimated size</dt>
          <dd>
            <strong>{sizeHint.strong}</strong>
            <span>{sizeHint.note}</span>
          </dd>
        </div>
      </dl>

      {deliveryKind === 'video' ? (
        <ExportProfilePicker
          selectionId={selectionId}
          profile={displayProfile}
          availability={presetAvailability}
          selectedSupported={selectedSupported}
          selectedReason={selectedReason}
          fileDestinationAvailability={filePickerAvailability}
          disabled={phase !== 'configure'}
          selectedInputRef={selectedProfileRef}
          onSelect={onSelect}
          onChangeProfile={onChangeProfile}
          onDraftValidityChange={onDraftValidityChange}
        />
      ) : null}

      <div
        ref={capabilityStatusRef}
        className={`export-capability-status${
          selectedSupported === false ? ' is-unavailable' : ''
        }`}
        role="status"
        aria-live="polite"
        tabIndex={-1}
      >
        {capabilityLoading && selectionId !== 'custom' ? (
          <span>Checking export support for this project…</span>
        ) : selectionId !== 'custom'
          && capabilityError ? (
          <>
            <span>Could not check export support: {capabilityError}</span>
            <button
              type="button"
              className="export-inline-retry"
              onClick={onRetryCapabilities}
            >
              Retry capability check
            </button>
          </>
        ) : !advancedDraftsValid ? (
          <span>Fix the invalid advanced value before exporting.</span>
        ) : selectedSupported === null ? (
          <span>Checking this exact custom profile…</span>
        ) : selectedSupported ? (
          <span>
            Ready to export exactly {exportSettingsLabel(outputSettings)}.
            {selectionId === 'auto' && autoPresetId
              ? ` Auto selected ${EXPORT_PRESETS.find(
                  (preset) => preset.id === autoPresetId,
                )?.label ?? autoPresetId}.`
              : ''}
          </span>
        ) : (
          <span>
            {selectedReason ?? 'The selected profile is unavailable.'}
            {' '}No codec will be substituted.
          </span>
        )}
      </div>

      {!hasContent && phase === 'configure' && (
        <p className="export-empty">Add a clip to the timeline before exporting.</p>
      )}

      {offlineExportMessage && phase === 'configure' && (
        <p className="export-error" role="alert">
          {offlineExportMessage}
        </p>
      )}

      {filePickerMessage && phase === 'configure' && (
        <p className="export-file-message" role="status">
          {filePickerMessage}
        </p>
      )}

      {error && (
        <p className="export-error" role="alert">
          {error}
        </p>
      )}
    </>
  )
}

interface ExportPhaseContentProps {
  phase: ExportPhase
  phaseStatusRef: RefObject<HTMLSpanElement | null>
  progressId: string
  progress: number
  percent: number
  download: DownloadReady | null
  savedFile: SavedFileReady | null
  runDestination: 'download' | 'file' | 'directory'
}

export function ExportPhaseContent({
  phase,
  phaseStatusRef,
  progressId,
  progress,
  percent,
  download,
  savedFile,
  runDestination,
}: ExportPhaseContentProps) {
  return (
    <>
      {phase === 'choosing-file' && (
        <section className="export-progress-panel">
          <span
            ref={phaseStatusRef}
            role="status"
            aria-live="polite"
            tabIndex={-1}
          >
            Choose the export file in your browser…
          </span>
          <p>Myrelith will begin encoding after you approve the destination.</p>
        </section>
      )}

      {phase === 'choosing-directory' && (
        <section className="export-progress-panel">
          <span
            ref={phaseStatusRef}
            role="status"
            aria-live="polite"
            tabIndex={-1}
          >
            Choose the export folder in your browser…
          </span>
          <p>Myrelith will begin encoding after you approve the destination.</p>
        </section>
      )}

      {(phase === 'running' || phase === 'cancelling') && (
        <section className="export-progress-panel" aria-labelledby={progressId}>
          <div className="export-progress-heading">
            <span
              ref={phaseStatusRef}
              id={progressId}
              role="status"
              aria-live="polite"
              tabIndex={-1}
            >
              {phase === 'cancelling' ? 'Cancelling…' : 'Encoding timeline…'}
            </span>
            <strong>{percent}%</strong>
          </div>
          <progress aria-label="Export progress" max={1} value={progress} />
          <p>Keep this tab open until encoding and cleanup finish.</p>
        </section>
      )}

      {phase === 'download' && download && (
        <section className="export-result" role="status" aria-live="polite">
          <span className="export-result-mark" aria-hidden="true">✓</span>
          <div>
            <strong>Export ready</strong>
            <span>Your {download.formatLabel} is ready to download.</span>
          </div>
        </section>
      )}

      {phase === 'saved' && savedFile && (
        <section className="export-result" role="status" aria-live="polite">
          <span className="export-result-mark" aria-hidden="true">✓</span>
          <div>
            <strong>Export saved</strong>
            <span>
              Your {savedFile.formatLabel} was written directly to{' '}
              {savedFile.fileName}.
            </span>
          </div>
        </section>
      )}

      {phase === 'cancelled' && (
        <section className="export-cancelled" role="status" aria-live="polite">
          <strong>Export cancelled</strong>
          <span>
            {runDestination === 'file'
              ? 'No video was completed; the selected file may remain empty.'
              : runDestination === 'directory'
                ? 'Already-written PNG files were kept. Later frames were not encoded.'
                : 'No download file was created.'}
          </span>
        </section>
      )}
    </>
  )
}

interface ExportDialogActionsProps {
  phase: ExportPhase
  startButtonRef: RefObject<HTMLButtonElement | null>
  cancelButtonRef: RefObject<HTMLButtonElement | null>
  downloadLinkRef: RefObject<HTMLAnchorElement | null>
  backButtonRef: RefObject<HTMLButtonElement | null>
  canStart: boolean
  offlineExportMessage: string | null
  capabilityLoading: boolean
  selectedSupported: boolean | null
  advancedDraftsValid: boolean
  error: string | null
  outputDestination: 'download' | 'file' | 'directory'
  download: DownloadReady | null
  savedFile: SavedFileReady | null
  onClose(): void
  onStart(): void
  onCancel(): void
  onReset(): void
}

export function ExportDialogActions({
  phase,
  startButtonRef,
  cancelButtonRef,
  downloadLinkRef,
  backButtonRef,
  canStart,
  offlineExportMessage,
  capabilityLoading,
  selectedSupported,
  advancedDraftsValid,
  error,
  outputDestination,
  download,
  savedFile,
  onClose,
  onStart,
  onCancel,
  onReset,
}: ExportDialogActionsProps) {
  return (
    <footer className="export-dialog-actions">
      {phase === 'configure' && (
        <>
          <button type="button" className="export-secondary" onClick={onClose}>
            Close
          </button>
          <button
            ref={startButtonRef}
            type="button"
            className="export-primary"
            disabled={!canStart}
            onClick={onStart}
          >
            {offlineExportMessage
              ? 'Reconnect media to export'
              : capabilityLoading || selectedSupported === null
                ? 'Checking export support…'
                : selectedSupported === false || !advancedDraftsValid
                  ? 'Profile unavailable'
                  : error ? 'Retry export'
                    : outputDestination === 'file'
                      ? 'Choose file and export'
                      : outputDestination === 'directory'
                        ? 'Choose folder and export'
                        : 'Start export'}
          </button>
        </>
      )}

      {phase === 'running' && (
        <button
          ref={cancelButtonRef}
          type="button"
          className="export-danger"
          onClick={onCancel}
        >
          Cancel export
        </button>
      )}

      {phase === 'choosing-file' && (
        <button type="button" className="export-primary" disabled>
          Waiting for file selection…
        </button>
      )}

      {phase === 'choosing-directory' && (
        <button type="button" className="export-primary" disabled>
          Waiting for folder selection…
        </button>
      )}

      {phase === 'cancelling' && (
        <button type="button" className="export-danger" disabled>
          Cancelling…
        </button>
      )}

      {phase === 'download' && download && (
        <>
          <button type="button" className="export-secondary" onClick={onClose}>
            Close
          </button>
          <button type="button" className="export-secondary" onClick={onReset}>
            Export another
          </button>
          <a
            ref={downloadLinkRef}
            className="export-primary export-download"
            href={download.url}
            download={download.fileName}
          >
            {download.linkLabel}
          </a>
        </>
      )}

      {phase === 'saved' && savedFile && (
        <>
          <button type="button" className="export-secondary" onClick={onClose}>
            Close
          </button>
          <button
            ref={backButtonRef}
            type="button"
            className="export-primary"
            onClick={onReset}
          >
            Export another
          </button>
        </>
      )}

      {phase === 'cancelled' && (
        <>
          <button type="button" className="export-secondary" onClick={onClose}>
            Close
          </button>
          <button
            ref={backButtonRef}
            type="button"
            className="export-primary"
            onClick={onReset}
          >
            Back to settings
          </button>
        </>
      )}
    </footer>
  )
}
