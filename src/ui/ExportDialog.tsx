/**
 * ui/ExportDialog.tsx — Phase 5.2b export settings/progress/download flow.
 *
 * Preset hints and custom-profile checks stay behind the app capability
 * facade. The pre-start export controller remains authoritative; this
 * component owns only view state, progress, and download URL lifetime.
 */

import { RenderQueuePanel } from './RenderQueuePanel'
import {
  ExportConfiguration,
  ExportDialogActions,
  ExportDialogHeader,
  ExportPhaseContent,
} from './ExportDialogSections'
import { PluginExportBlockBody } from './plugins/PluginExportBlockDialog'
import { blockerIssues } from './exportDialog/exportMessages'
import { useExportDialogState } from './exportDialog/useExportDialogState'

interface ExportDialogProps {
  onClose(): void
}

export default function ExportDialog({ onClose }: ExportDialogProps) {
  const {
    configuration,
    doc, activeSequenceId, rootSequenceId, hasContent, filePickerAvailability, dialogRef,
    closeButtonRef, selectedProfileRef, startButtonRef, cancelButtonRef, phaseStatusRef,
    capabilityStatusRef, downloadLinkRef, backButtonRef,
    runDestinationRef, phase, progress, error, setError, download, savedFile, pluginBlock,
    setPluginBlock, preparingPluginExport, filePickerMessage, titleId, descriptionId,
    progressId, invalidatePluginPreparation, resetToConfigure, closeDialog, requestCancel,
    beginExport, approvePluginBlockers,
  } = useExportDialogState(onClose)
  const {
    selectionId, advancedDraftsValid, setAdvancedDraftsValid, deliveryKind, setDeliveryKind,
    chapterMode, setChapterMode, pngPrefix, setPngPrefix, pngOverwrite, setPngOverwrite,
    pngDestination, setPngDestination, audioContainer, setAudioContainer, alphaCodec,
    setAlphaCodec, alphaVp9Supported, alphaAv1Supported, alphaReason, setDeliveryCapability,
    directoryPickerAvailability, refreshCapabilities, selectRecommendedProfile,
    selectCustomProfile, applyExportSettings, capabilitySnapshot, capabilityError,
    capabilityLoading, displayProfile, selectedSupported, selectedReason, exportSettings,
    destinationReason, presetAvailability, offlineExportMessage, canStart, estimatedSize,
  } = configuration

  const busy = preparingPluginExport
    || phase === 'choosing-file'
    || phase === 'choosing-directory'
    || phase === 'running'
    || phase === 'cancelling'
  const percent = Math.round(progress * 100)

  return (
    <dialog
      ref={dialogRef}
      className="export-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault()
        if (busy) requestCancel()
        else closeDialog()
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        if (!busy) closeDialog()
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="export-dialog-card">
        <ExportDialogHeader
          titleId={titleId}
          busy={phase === 'choosing-file' || phase === 'choosing-directory' || phase === 'running' || phase === 'cancelling'}
          closeButtonRef={closeButtonRef}
          onClose={closeDialog}
        />

        <p className="export-sequence-target">
          Export target: active sequence <strong>{doc.name}</strong>
          {activeSequenceId === rootSequenceId ? ' (project root)' : ''}.
        </p>

        <div className="export-dialog-body">
          <ExportConfiguration
            descriptionId={descriptionId}
            doc={doc}
            displayProfile={displayProfile}
            outputSettings={exportSettings ?? displayProfile}
            estimatedSize={estimatedSize}
            selectionId={selectionId}
            presetAvailability={presetAvailability}
            selectedSupported={selectedSupported}
            selectedReason={selectedReason}
            filePickerAvailability={filePickerAvailability}
            phase={phase}
            selectedProfileRef={selectedProfileRef}
            capabilityStatusRef={capabilityStatusRef}
            capabilityLoading={capabilityLoading}
            capabilityError={capabilityError}
            autoPresetId={capabilitySnapshot?.autoPresetId}
            advancedDraftsValid={advancedDraftsValid}
            hasContent={hasContent}
            offlineExportMessage={offlineExportMessage}
            filePickerMessage={filePickerMessage}
            error={error}
            onSelect={selectRecommendedProfile}
            onChangeProfile={selectCustomProfile}
            onDraftValidityChange={setAdvancedDraftsValid}
            onRetryCapabilities={() => refreshCapabilities(doc)}
            deliveryKind={deliveryKind}
            onDeliveryKind={(kind) => {
              invalidatePluginPreparation('plugin-export-product-changed')
              setDeliveryKind(kind)
              setError(null)
              setDeliveryCapability({ supported: kind === 'video' ? true : null, reason: null })
            }}
            chapterMode={chapterMode}
            onChapterMode={setChapterMode}
            pngPrefix={pngPrefix}
            onPngPrefix={setPngPrefix}
            pngOverwrite={pngOverwrite}
            onPngOverwrite={setPngOverwrite}
            pngDestination={pngDestination}
            onPngDestination={setPngDestination}
            audioContainer={audioContainer}
            onAudioContainer={setAudioContainer}
            alphaCodec={alphaCodec}
            onAlphaCodec={setAlphaCodec}
            alphaVp9Supported={alphaVp9Supported}
            alphaAv1Supported={alphaAv1Supported}
            alphaReason={alphaReason}
            directoryPickerAvailability={directoryPickerAvailability}
          />

          <RenderQueuePanel
            profile={destinationReason ? null : exportSettings}
            onProfile={applyExportSettings}
            disabled={phase !== 'configure' || (deliveryKind === 'video' && !advancedDraftsValid)}
            chapters={{ mode: chapterMode }}
          />

          <ExportPhaseContent
            phase={phase}
            phaseStatusRef={phaseStatusRef}
            progressId={progressId}
            progress={progress}
            percent={percent}
            download={download}
            savedFile={savedFile}
            runDestination={runDestinationRef.current}
          />
          {pluginBlock?.status === 'blocked' ? (
            <PluginExportBlockBody
              issues={blockerIssues(pluginBlock)}
              reviewToken={pluginBlock.token}
              documentRevision={String(pluginBlock.attempt.documentGeneration)}
              busy={preparingPluginExport}
              error={error}
              onCancel={() => {
                invalidatePluginPreparation('plugin-export-review-dismissed')
                setPluginBlock(null)
                startButtonRef.current?.focus()
              }}
              onRetry={() => {
                invalidatePluginPreparation('plugin-export-review-retry')
                setPluginBlock(null)
                void beginExport()
              }}
              onExportBypassed={(reviewToken) => { void approvePluginBlockers(reviewToken) }}
            />
          ) : null}
        </div>

        <ExportDialogActions
          phase={phase}
          startButtonRef={startButtonRef}
          cancelButtonRef={cancelButtonRef}
          downloadLinkRef={downloadLinkRef}
          backButtonRef={backButtonRef}
          canStart={canStart}
          offlineExportMessage={offlineExportMessage}
          capabilityLoading={capabilityLoading}
          selectedSupported={selectedSupported}
          advancedDraftsValid={advancedDraftsValid}
          error={error}
          outputDestination={exportSettings?.destination ?? displayProfile.destination}
          download={download}
          savedFile={savedFile}
          onClose={closeDialog}
          onStart={() => void beginExport()}
          onCancel={requestCancel}
          onReset={resetToConfigure}
        />
      </div>
    </dialog>
  )
}
