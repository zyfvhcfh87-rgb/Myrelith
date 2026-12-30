/**
 * ui/Toolbar.tsx — Project identity, persistence, menus, and export.
 * The heavy export workflow mounts only while its dialog is open.
 */

import '../app/styles/toolbar-inspector-menus.css'
import ToolbarMenu from './ToolbarMenu'
import { browserCapabilitySummary } from '../app/browserCapabilitySummary'
import { requestConfirm } from '../app/confirmDialogController'
import { lazy, useCallback, useRef, useState } from 'react'
import { Command } from '@phosphor-icons/react'
import {
  saveActiveProject,
  saveActiveProjectAs,
} from '../app/projectPersistenceController'
import { leaveActiveProject } from '../app/projectController'
import {
  COMMAND_PALETTE_SHORTCUT,
  useCommandPaletteShortcut,
} from '../app/useCommandPaletteShortcut'
import { useProjectSessionStore } from '../state/projectSessionStore'
import LazySurfaceBoundary from './LazySurfaceBoundary'
import EditorCommandPalette from './EditorCommandPalette'
import { useOptionalPluginUi } from './plugins/PluginUiHooks'
import VoiceoverIndicator from './VoiceoverIndicator'
import { useVoiceoverSetupStore } from '../state/voiceoverCaptureStore'

const SettingsStorageDialog = lazy(() => import('./SettingsStorageDialog'))
const ExportDialog = lazy(() => import('./ExportDialog'))
const CollectMediaDialog = lazy(() => import('./CollectMediaDialog'))
const CaptionEditor = lazy(() => import('./CaptionEditor'))
const OtioInterchangeDialog = lazy(() => import('./OtioInterchangeDialog'))
const RecordPanel = lazy(() => import('./RecordPanel'))

function saveStatus(
  phase: 'idle' | 'saving' | 'error',
  dirty: boolean,
  liveSaveEnabled: boolean,
  lastSavedAt: number | null,
  fileName: string | null,
  saveFilePicker: boolean,
): string {
  if (phase === 'saving') return 'Saving…'
  if (phase === 'error') return 'Save failed'
  if (dirty) {
    if (liveSaveEnabled) return 'Unsaved · live save queued'
    return lastSavedAt === null
      ? 'Unsaved changes'
      : 'Copy downloaded · unsaved changes'
  }
  if (lastSavedAt !== null) {
    return liveSaveEnabled ? 'Saved · live save on' : 'Saved copy'
  }
  if (!fileName) return 'Not saved yet'
  return saveFilePicker ? 'Opened · Save to enable live save' : 'Opened · Save downloads a copy'
}

function recoveryStatus(
  phase: 'idle' | 'saving' | 'error',
  lastRecoveryAt: number | null,
): string | null {
  if (phase === 'saving') return 'Updating recovery copy…'
  if (phase === 'error') return 'Recovery copy failed'
  return lastRecoveryAt === null ? null : 'Recovery copy updated'
}

export default function Toolbar() {
  const ownership = useProjectSessionStore((state) => state.recoveryOwnership)
  const saveFilePicker = ownership === 'owned' && browserCapabilitySummary(window).saveFilePicker
  const downloadHint = ownership === 'conflict'
    ? 'Another tab owns this project. Download a separate .myrelith copy without changing its file.'
    : 'Download a portable .myrelith copy. Changes won’t be saved in place.'
  const pluginUi = useOptionalPluginUi()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const toolsButtonRef = useRef<HTMLButtonElement>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [collectOpen, setCollectOpen] = useState(false)
  const [captionsOpen, setCaptionsOpen] = useState(false)
  const [otioOpen, setOtioOpen] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [leaveError, setLeaveError] = useState<string | null>(null)
  const exportButtonRef = useRef<HTMLButtonElement | null>(null)
  const projectButtonRef = useRef<HTMLButtonElement | null>(null)
  const commandButtonRef = useRef<HTMLButtonElement | null>(null)
  const voiceoverButtonRef = useRef<HTMLButtonElement | null>(null)
  const voiceoverOpen = useVoiceoverSetupStore((state) => state.panelOpen)
  const commandReturnFocusRef = useRef<HTMLElement | null>(null)
  const projectName = useProjectSessionStore((state) => state.activeProjectName)
  const projectFile = useProjectSessionStore(
    (state) => state.activeProjectFileName,
  )
  const dirty = useProjectSessionStore((state) => state.hasUnsavedChanges)
  const projectPhase = useProjectSessionStore((state) => state.phase)
  const phase = useProjectSessionStore((state) => state.savePhase)
  const liveSaveEnabled = useProjectSessionStore(
    (state) => state.liveSaveEnabled,
  )
  const lastSavedAt = useProjectSessionStore((state) => state.lastSavedAt)
  const saveError = useProjectSessionStore((state) => state.saveError)
  const recoveryPhase = useProjectSessionStore((state) => state.recoveryPhase)
  const lastRecoveryAt = useProjectSessionStore((state) => state.lastRecoveryAt)
  const recoveryError = useProjectSessionStore((state) => state.recoveryError)
  const saving = phase === 'saving'
  const closing = leaving || projectPhase === 'closing'
  const busy = saving || closing
  const statusError = closing ? null : leaveError ?? saveError
  const recoveryCopyStatus = recoveryStatus(recoveryPhase, lastRecoveryAt)

  const openCommandPalette = useCallback((): void => {
    if (useProjectSessionStore.getState().phase === 'closing') return
    commandReturnFocusRef.current = document.activeElement instanceof HTMLElement
      && document.activeElement !== document.body
      ? document.activeElement
      : commandButtonRef.current
    setCommandPaletteOpen(true)
  }, [])

  const closeCommandPalette = useCallback((): void => {
    setCommandPaletteOpen(false)
    requestAnimationFrame(() => {
      const target = commandReturnFocusRef.current
      if (target?.isConnected) target.focus()
      else commandButtonRef.current?.focus()
    })
  }, [])

  useCommandPaletteShortcut(openCommandPalette)

  const closeSettings = (): void => {
    setSettingsOpen(false)
    requestAnimationFrame(() => toolsButtonRef.current?.focus())
  }

  const closeExport = (): void => {
    setExportOpen(false)
    requestAnimationFrame(() => exportButtonRef.current?.focus())
  }

  const closeCollect = (): void => {
    setCollectOpen(false)
    requestAnimationFrame(() => projectButtonRef.current?.focus())
  }

  const closeCaptions = (): void => {
    setCaptionsOpen(false)
    requestAnimationFrame(() => toolsButtonRef.current?.focus())
  }

  const closeOtio = (): void => {
    setOtioOpen(false)
    requestAnimationFrame(() => projectButtonRef.current?.focus())
  }

  const closeVoiceover = (): void => {
    useVoiceoverSetupStore.setState({ panelOpen: false })
    requestAnimationFrame(() => voiceoverButtonRef.current?.focus())
  }

  const openProjects = async (): Promise<void> => {
    if (
      dirty
      && !await requestConfirm({
        title: 'Leave this project?',
        message: 'This project has unsaved changes. Leave them behind and return to Projects?',
        confirmLabel: 'Leave project',
        tone: 'danger',
      })
    ) {
      return
    }
    setLeaveError(null)
    setLeaving(true)
    const result = await leaveActiveProject()
    if (result.status === 'failed') setLeaveError(result.message)
    setLeaving(false)
  }

  return (
    <div className="toolbar">
      <strong className="toolbar-brand">Myrelith</strong>
      <div className="toolbar-project" title={projectFile ?? undefined}>
        <strong>{projectName ?? 'Untitled project'}</strong>
        <span
          className="toolbar-save-status"
          data-state={statusError ? 'error' : dirty ? 'dirty' : 'clean'}
          role={statusError ? 'alert' : undefined}
          aria-live="polite"
          aria-atomic="true"
          title={statusError ?? undefined}
        >
          {closing
            ? 'Returning to Projects…'
            : leaveError
              ? 'Could not return to Projects'
              : saveStatus(phase, dirty, liveSaveEnabled, lastSavedAt, projectFile, saveFilePicker)}
        </span>
        {!closing && recoveryCopyStatus && (
          <span
            className="toolbar-recovery-status"
            data-state={recoveryPhase}
            role={recoveryPhase === 'error' ? 'alert' : undefined}
            aria-live="polite"
            aria-atomic="true"
            title={recoveryError ?? undefined}
          >
            {recoveryCopyStatus}
          </span>
        )}
      </div>
      <div className="toolbar-actions">
        <button
          ref={commandButtonRef}
          type="button"
          className="toolbar-button toolbar-commands"
          aria-label="Commands"
          aria-haspopup="dialog"
          aria-expanded={commandPaletteOpen}
          aria-keyshortcuts={COMMAND_PALETTE_SHORTCUT.ariaKeyShortcuts}
          disabled={closing}
          title={`Find editor commands (${COMMAND_PALETTE_SHORTCUT.label})`}
          onClick={openCommandPalette}
        >
          <Command aria-hidden="true" size={15} weight="bold" />
          <span>Commands</span>
          <kbd>{COMMAND_PALETTE_SHORTCUT.label}</kbd>
        </button>
        <button
          type="button"
          className="toolbar-button"
          disabled={busy}
          title={saveFilePicker
            ? 'Save to the current .myrelith file or choose a location on first save'
            : downloadHint}
          onClick={() => void saveActiveProject()}
        >
          Save
        </button>
        <ToolbarMenu
          label="Project"
          trigger={projectButtonRef}
          disabled={closing}
          actions={[
            { label: 'Projects', disabled: busy, run: () => void openProjects() },
            {
              label: 'Save As',
              disabled: busy,
              title: saveFilePicker ? 'Choose a new .myrelith file and enable live save' : downloadHint,
              run: () => void saveActiveProjectAs(),
            },
            {
              label: 'Collect media',
              dialog: true,
              title: 'Copy referenced media into a local archive folder without changing Save',
              run: () => setCollectOpen(true),
            },
            {
              label: 'OTIO',
              dialog: true,
              title: 'Import or export OpenTimelineIO JSON',
              run: () => setOtioOpen(true),
            },
          ]}
        />
        <ToolbarMenu
          label="Tools"
          trigger={toolsButtonRef}
          disabled={closing}
          actions={[
            { label: 'Captions', dialog: true, run: () => setCaptionsOpen(true) },
            ...(pluginUi ? [{ label: 'Plugins', dialog: true, run: () => pluginUi.manager.openManager() }] : []),
            { label: 'Settings', dialog: true, run: () => setSettingsOpen(true) },
          ]}
        />
        <VoiceoverIndicator
          buttonRef={voiceoverButtonRef}
          open={voiceoverOpen}
          disabled={closing}
          onOpen={() => useVoiceoverSetupStore.setState({ panelOpen: !voiceoverOpen })}
        />
        <button
          ref={exportButtonRef}
          type="button"
          className="toolbar-export"
          aria-haspopup="dialog"
          aria-expanded={exportOpen}
          disabled={closing}
          onClick={() => setExportOpen(true)}
        >
          Export
        </button>
      </div>
      {commandPaletteOpen && <EditorCommandPalette onClose={closeCommandPalette} />}
      {settingsOpen && (
        <LazySurfaceBoundary
          variant="dialog"
          loadingLabel="Loading settings…"
          failureTitle="Settings could not load"
          onClose={closeSettings}
        >
          <SettingsStorageDialog onClose={closeSettings} />
        </LazySurfaceBoundary>
      )}
      {captionsOpen && (
        <LazySurfaceBoundary
          variant="dialog"
          loadingLabel="Loading caption tools…"
          failureTitle="Caption tools could not load"
          onClose={closeCaptions}
        >
          <CaptionEditor onClose={closeCaptions} />
        </LazySurfaceBoundary>
      )}
      {otioOpen && (
        <LazySurfaceBoundary
          variant="dialog"
          loadingLabel="Loading OTIO interchange…"
          failureTitle="OTIO interchange could not load"
          onClose={closeOtio}
        >
          <OtioInterchangeDialog onClose={closeOtio} />
        </LazySurfaceBoundary>
      )}
      {collectOpen && (
        <LazySurfaceBoundary
          variant="dialog"
          loadingLabel="Loading collect media…"
          failureTitle="Collect media could not load"
          onClose={closeCollect}
        >
          <CollectMediaDialog onClose={closeCollect} />
        </LazySurfaceBoundary>
      )}
      {voiceoverOpen && !closing && (
        <LazySurfaceBoundary
          loadingLabel="Loading recording controls…"
          failureTitle="Recording controls could not load"
          onClose={closeVoiceover}
        >
          <RecordPanel onClose={closeVoiceover} />
        </LazySurfaceBoundary>
      )}
      {exportOpen && (
        <LazySurfaceBoundary
          variant="dialog"
          loadingLabel="Loading export tools…"
          failureTitle="Export tools could not load"
          onClose={closeExport}
        >
          <ExportDialog onClose={closeExport} />
        </LazySurfaceBoundary>
      )}
    </div>
  )
}
