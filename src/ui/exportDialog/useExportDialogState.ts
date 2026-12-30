import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  requestExportFileDestination,
  type ExportFileDestinationCapability,
} from '../../app/exportFilePicker'
import {
  requestExportDirectoryDestination,
  type ExportDirectoryDestinationCapability,
} from '../../app/exportDirectoryPicker'
import type { DownloadReady, ExportPhase, SavedFileReady } from '../ExportDialogSections'
import { exportFileName } from '../exportProfileUi'
import type { PluginPreparedExportPort } from '../../app/pluginPreparedExportOwner'
import {
  type PluginPreparedExportSnapshot,
  loadPreparedExportPort,
  loadExportController,
} from './exportModules'
import { errorMessage, resultLabel, directFileFailureMessage } from './exportMessages'
import { useExportInputs, useExportConfiguration } from './useExportConfiguration'

/** Owned by the lazy dialog for its entire lifetime, including controller cleanup. */
export function useExportDialogState(onClose: () => void) {
  const inputs = useExportInputs()
  const {
    doc, activeSequenceId, rootSequenceId, hasContent, initialPreference,
    filePickerAvailability,
  } = inputs
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const selectedProfileRef = useRef<HTMLInputElement | null>(null)
  const startButtonRef = useRef<HTMLButtonElement | null>(null)
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null)
  const phaseStatusRef = useRef<HTMLSpanElement | null>(null)
  const capabilityStatusRef = useRef<HTMLDivElement | null>(null)
  const downloadLinkRef = useRef<HTMLAnchorElement | null>(null)
  const backButtonRef = useRef<HTMLButtonElement | null>(null)
  const mountedRef = useRef(false)
  const runningRef = useRef(false)
  const controllerRunStartedRef = useRef(false)
  const cancelRequestedRef = useRef(false)
  const runTokenRef = useRef(0)
  const progressFrameRef = useRef<number | null>(null)
  const latestProgressRef = useRef(0)
  const downloadUrlRef = useRef<string | null>(null)
  const preparedPortRef = useRef<PluginPreparedExportPort | null>(null)
  const preparedTokenRef = useRef<string | null>(null)
  const preparationGenerationRef = useRef(0)
  const preparationAbortRef = useRef<AbortController | null>(null)
  const preparationInFlightRef = useRef(false)
  const capabilityTokenRef = useRef(0)
  const customCapabilityTokenRef = useRef(0)
  const previousSelectedSupportedRef = useRef<boolean | null>(null)
  const runDestinationRef = useRef<'download' | 'file' | 'directory'>('download')
  const [phase, setPhase] = useState<ExportPhase>('configure')
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [download, setDownload] = useState<DownloadReady | null>(null)
  const [savedFile, setSavedFile] = useState<SavedFileReady | null>(null)
  const [pluginBlock, setPluginBlock] = useState<PluginPreparedExportSnapshot | null>(null)
  const [preparingPluginExport, setPreparingPluginExport] = useState(false)
  const [filePickerMessage, setFilePickerMessage] = useState<string | null>(
    () => initialPreference.profile?.destination === 'file'
      && !filePickerAvailability.available
      ? `${filePickerAvailability.reason} Choose Browser download explicitly to use it here.`
      : null,
  )

  const titleId = useId()
  const descriptionId = useId()
  const progressId = useId()

  const cancelProgressFrame = useCallback((): void => {
    if (progressFrameRef.current === null) return
    cancelAnimationFrame(progressFrameRef.current)
    progressFrameRef.current = null
  }, [])

  const revokeDownload = useCallback((): void => {
    const url = downloadUrlRef.current
    if (!url) return
    downloadUrlRef.current = null
    URL.revokeObjectURL(url)
  }, [])

  const publishProgress = useCallback(
    (token: number, value: number): void => {
      if (token !== runTokenRef.current || !Number.isFinite(value)) return
      const next = Math.min(1, Math.max(0, value))
      latestProgressRef.current = next
      if (next === 1) {
        cancelProgressFrame()
        if (mountedRef.current) setProgress(1)
        return
      }
      if (progressFrameRef.current !== null) return
      progressFrameRef.current = requestAnimationFrame(() => {
        progressFrameRef.current = null
        if (mountedRef.current && token === runTokenRef.current) {
          setProgress(latestProgressRef.current)
        }
      })
    },
    [cancelProgressFrame],
  )

  const invalidateRun = useCallback((): void => {
    runTokenRef.current++
  }, [])

  const invalidatePluginPreparation = useCallback((reason: string): void => {
    preparationGenerationRef.current++
    preparationInFlightRef.current = false
    preparationAbortRef.current?.abort(reason)
    preparationAbortRef.current = null
    preparedTokenRef.current = null
    if (mountedRef.current) setPreparingPluginExport(false)
    if (preparedPortRef.current) void preparedPortRef.current.cancel(reason).catch(() => undefined)
  }, [])

  const cancelActiveControllerRun = useCallback((): void => {
    if (!runningRef.current || !controllerRunStartedRef.current) return
    if (preparedPortRef.current) {
      void preparedPortRef.current.cancel('user-cancel').catch(() => undefined)
    } else {
      void loadExportController().then((controller) => controller.cancelExport()).catch(() => undefined)
    }
  }, [])

  // Open the native modal safely under StrictMode. jsdom lacks showModal(),
  // so the attribute fallback keeps focused RTL tests faithful to the UI.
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

  useEffect(() => {
    const capabilityToken = capabilityTokenRef
    const customCapabilityToken = customCapabilityTokenRef
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      capabilityToken.current++
      customCapabilityToken.current++
      invalidateRun()
      invalidatePluginPreparation('plugin-export-dialog-unmounted')
      cancelProgressFrame()
      revokeDownload()
      cancelActiveControllerRun()
    }
  }, [
    cancelActiveControllerRun,
    cancelProgressFrame,
    invalidatePluginPreparation,
    invalidateRun,
    revokeDownload,
  ])

  const configuration = useExportConfiguration(inputs, {
    mountedRef, capabilityTokenRef, customCapabilityTokenRef, setError, setPluginBlock,
    preparingPluginExport, setFilePickerMessage, invalidatePluginPreparation,
  })
  const { canStart, chapterMode, exportSettings, requiresPreparedExport, selectedSupported } = configuration

  const resetToConfigure = (): void => {
    invalidatePluginPreparation('plugin-export-reset')
    invalidateRun()
    cancelProgressFrame()
    revokeDownload()
    setDownload(null)
    setSavedFile(null)
    setProgress(0)
    latestProgressRef.current = 0
    setError(null)
    setFilePickerMessage(null)
    setPhase('configure')
  }

  const closeDialog = (): void => {
    if (runningRef.current) return
    invalidatePluginPreparation('plugin-export-dialog-closed')
    invalidateRun()
    cancelProgressFrame()
    revokeDownload()
    onClose()
  }

  const requestCancel = (): void => {
    if (preparationInFlightRef.current) {
      invalidatePluginPreparation('user-cancel')
      setPluginBlock(null)
      return
    }
    if (!runningRef.current || cancelRequestedRef.current) return
    cancelRequestedRef.current = true
    // If the export-only controller chunk has not started a run yet, there is
    // no external resource to clean up. Cancel locally and invalidate the
    // pending import continuation instead of waiting on the network.
    if (!controllerRunStartedRef.current) {
      runningRef.current = false
      cancelRequestedRef.current = false
      invalidateRun()
      cancelProgressFrame()
      setPhase('cancelled')
      return
    }
    setPhase('cancelling')
    // startExport's original promise is the terminal-state owner and surfaces
    // the shared cleanup error. Swallow this duplicate observer promise.
    cancelActiveControllerRun()
  }

  const beginExport = async (): Promise<void> => {
    const runSettings = exportSettings
    if (
      runningRef.current
      || preparationInFlightRef.current
      || !canStart
      || runSettings === null
    ) return
    if (requiresPreparedExport && preparedTokenRef.current === null) {
      preparationInFlightRef.current = true
      const generation = ++preparationGenerationRef.current
      const abort = new AbortController()
      preparationAbortRef.current?.abort('plugin-export-replaced')
      preparationAbortRef.current = abort
      setPreparingPluginExport(true)
      try {
        const port = await loadPreparedExportPort()
        if (!mountedRef.current || generation !== preparationGenerationRef.current) {
          void port.cancel('plugin-export-stale-load').catch(() => undefined)
          return
        }
        preparedPortRef.current = port
        const prepared = await port.prepare(runSettings, abort.signal)
        if (!mountedRef.current || generation !== preparationGenerationRef.current) {
          void port.cancel('plugin-export-stale-prepare').catch(() => undefined)
          return
        }
        if (prepared.status === 'blocked') {
          setPluginBlock(prepared)
          return
        }
        if (prepared.status !== 'ready') throw new Error('Plugin export checks did not produce a ready attempt.')
        preparedTokenRef.current = prepared.token
        if (runSettings.destination === 'file') {
          setFilePickerMessage('Plugin checks complete. Choose a file to begin this prepared export.')
          return
        }
      } catch (cause) {
        if (!mountedRef.current || generation !== preparationGenerationRef.current) return
        setError(errorMessage(cause))
        return
      } finally {
        if (generation === preparationGenerationRef.current) {
          preparationAbortRef.current = null
          preparationInFlightRef.current = false
          if (mountedRef.current) setPreparingPluginExport(false)
        }
      }
    }
    const preparedPort = preparedPortRef.current
    const preparedToken = preparedTokenRef.current
    if (requiresPreparedExport && (!preparedPort || !preparedToken)) return
    runningRef.current = true
    cancelRequestedRef.current = false
    runDestinationRef.current = runSettings.destination
    const token = ++runTokenRef.current
    cancelProgressFrame()
    revokeDownload()
    setDownload(null)
    setSavedFile(null)
    setProgress(0)
    latestProgressRef.current = 0
    setError(null)
    setFilePickerMessage(null)

    let fileDestination: ExportFileDestinationCapability | undefined
    let directoryDestination: ExportDirectoryDestinationCapability | undefined

    try {
      if (runSettings.destination === 'file') {
        const extension = 'fileExtension' in runSettings ? runSettings.fileExtension : 'bin'
        const pickerPromise = requestExportFileDestination(
          runSettings,
          exportFileName(doc.name, extension),
        )
        setPhase('choosing-file')
        const pickerResult = await pickerPromise
        if (!mountedRef.current || token !== runTokenRef.current) return
        if (pickerResult.status === 'cancelled') {
          runningRef.current = false
          setFilePickerMessage('No file selected.')
          setPhase('configure')
          return
        }
        if (pickerResult.status !== 'selected') {
          runningRef.current = false
          setError(pickerResult.reason)
          setPhase('configure')
          return
        }
        fileDestination = pickerResult.destination
      }

      if (runSettings.destination === 'directory') {
        const pickerPromise = requestExportDirectoryDestination()
        setPhase('choosing-directory')
        const pickerResult = await pickerPromise
        if (!mountedRef.current || token !== runTokenRef.current) return
        if (pickerResult.status === 'cancelled') {
          runningRef.current = false
          setFilePickerMessage('No folder selected.')
          setPhase('configure')
          return
        }
        if (pickerResult.status !== 'selected') {
          runningRef.current = false
          setError(pickerResult.reason)
          setPhase('configure')
          return
        }
        directoryDestination = pickerResult.destination
      }

      setPhase('running')
      const controller = requiresPreparedExport ? null : await loadExportController()
      if (!mountedRef.current || token !== runTokenRef.current) {
        return
      }
      // Cancel may win while the export-only chunk is loading. In that case
      // no controller run exists yet, so finish locally without starting one.
      if (cancelRequestedRef.current) {
        runningRef.current = false
        cancelRequestedRef.current = false
        setPhase('cancelled')
        return
      }

      controllerRunStartedRef.current = true
      const callbacks = {
        onProgress: (value: number) => publishProgress(token, value),
        ...(chapterMode === 'sidecar' ? { chapters: { mode: 'sidecar' as const } } : {}),
        ...(fileDestination ? { fileDestination } : {}),
        ...(directoryDestination ? { directoryDestination } : {}),
      }
      if (requiresPreparedExport) preparedTokenRef.current = null
      const result = requiresPreparedExport
        ? await preparedPort!.start(preparedToken!, callbacks)
        : await controller!.startExport(runSettings, callbacks)
      controllerRunStartedRef.current = false
      runningRef.current = false
      cancelRequestedRef.current = false
      if (!mountedRef.current || token !== runTokenRef.current) return
      cancelProgressFrame()

      if (result === undefined) {
        setPhase('cancelled')
        return
      }

      setProgress(1)
      latestProgressRef.current = 1
      const formatLabel = resultLabel(result)
      if (result.destination === 'directory') {
        setSavedFile({
          fileName: result.directoryName,
          formatLabel,
        })
        setPhase('saved')
        return
      }
      if (result.destination === 'file') {
        setSavedFile({
          fileName: result.fileName,
          formatLabel,
        })
        setPhase('saved')
        return
      }
      const url = URL.createObjectURL(
        new Blob([result.buffer], { type: result.mimeType }),
      )
      downloadUrlRef.current = url
      setDownload({
        url,
        fileName: exportFileName(doc.name, result.fileExtension),
        formatLabel,
        linkLabel: `Download ${formatLabel}`,
      })
      setPhase('download')
    } catch (cause) {
      if (!mountedRef.current || token !== runTokenRef.current) return
      if (requiresPreparedExport) {
        invalidatePluginPreparation('plugin-export-start-failed')
      }
      controllerRunStartedRef.current = false
      runningRef.current = false
      cancelRequestedRef.current = false
      cancelProgressFrame()
      setProgress(0)
      latestProgressRef.current = 0
      setError(fileDestination
        ? directFileFailureMessage(cause)
        : errorMessage(cause))
      setPhase('configure')
    }
  }

  const approvePluginBlockers = async (reviewToken: string): Promise<void> => {
    const port = preparedPortRef.current
    if (!port || preparationInFlightRef.current) return
    preparationInFlightRef.current = true
    const generation = ++preparationGenerationRef.current
    const abort = new AbortController()
    preparationAbortRef.current?.abort('plugin-export-approval-replaced')
    preparationAbortRef.current = abort
    setPreparingPluginExport(true)
    let startPreparedExport = false
    try {
      const prepared = await port.approveReviewedBlockers(reviewToken, abort.signal)
      if (!mountedRef.current || generation !== preparationGenerationRef.current) {
        void port.cancel('plugin-export-stale-approval').catch(() => undefined)
        return
      }
      if (prepared.status === 'blocked') {
        setPluginBlock(prepared)
        return
      }
      if (prepared.status !== 'ready') throw new Error('Plugin export review did not produce a ready attempt.')
      setPluginBlock(null)
      preparedTokenRef.current = prepared.token
      if (prepared.attempt.settings.destination === 'file') {
        setFilePickerMessage('Plugin review complete. Choose a file to begin this prepared export.')
      } else {
        startPreparedExport = true
      }
    } catch (cause) {
      if (!mountedRef.current || generation !== preparationGenerationRef.current) return
      setError(errorMessage(cause))
    } finally {
      if (generation === preparationGenerationRef.current) {
        preparationAbortRef.current = null
        preparationInFlightRef.current = false
        if (mountedRef.current) setPreparingPluginExport(false)
      }
    }
    if (
      startPreparedExport
      && mountedRef.current
      && generation === preparationGenerationRef.current
    ) {
      void beginExport()
    }
  }

  useEffect(() => {
    const focusFrame = requestAnimationFrame(() => {
      switch (phase) {
        case 'configure':
          selectedProfileRef.current?.focus()
          break
        case 'choosing-file':
          phaseStatusRef.current?.focus()
          break
        case 'running':
          cancelButtonRef.current?.focus()
          break
        case 'cancelling':
          phaseStatusRef.current?.focus()
          break
        case 'download':
          downloadLinkRef.current?.focus()
          break
        case 'saved':
          backButtonRef.current?.focus()
          break
        case 'cancelled':
          backButtonRef.current?.focus()
          break
      }
    })
    return () => cancelAnimationFrame(focusFrame)
  }, [phase])

  useEffect(() => {
    const previous = previousSelectedSupportedRef.current
    previousSelectedSupportedRef.current = selectedSupported
    if (
      phase !== 'configure'
      || selectedSupported !== false
      || previous === false
    ) return
    const focusFrame = requestAnimationFrame(() => {
      const active = document.activeElement
      if (active === selectedProfileRef.current || active === document.body) {
        capabilityStatusRef.current?.focus()
      }
    })
    return () => cancelAnimationFrame(focusFrame)
  }, [phase, selectedSupported])

  return {
    configuration,
    doc, activeSequenceId, rootSequenceId, hasContent, filePickerAvailability, dialogRef,
    closeButtonRef, selectedProfileRef, startButtonRef, cancelButtonRef, phaseStatusRef,
    capabilityStatusRef, downloadLinkRef, backButtonRef,
    runDestinationRef, phase, progress, error, setError, download, savedFile, pluginBlock,
    setPluginBlock, preparingPluginExport, filePickerMessage, titleId, descriptionId,
    progressId, invalidatePluginPreparation, resetToConfigure, closeDialog, requestCancel,
    beginExport, approvePluginBlockers,
  }
}
