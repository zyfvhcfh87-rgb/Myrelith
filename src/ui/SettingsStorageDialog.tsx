import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { EDITOR_COMMAND_DEFINITIONS, shortcutForCommand, type EditorCommandDefinition } from '../app/editorCommands'
import { applyPwaUpdate, promptPwaInstall } from '../app/pwaController'
import { requestConfirm } from '../app/confirmDialogController'
import {
  browserCapabilities,
  cleanupLabels,
  clearSettingsStorage,
  readSettingsStorage,
  type CleanupKind,
  type StorageSnapshot,
} from '../app/settingsStorageController'
import { errorMessage } from '../domain/errors'
import { isValidStillImageDurationMicroseconds, STILL_IMAGE_DURATION_PREFERENCE_LIMITS } from '../domain/staticImage'
import { usePreferencesStore } from '../state/preferencesStore'
import { usePwaStore } from '../state/pwaStore'
import ModalDialog from './ModalDialog'
import '../app/styles/settings-dialog.css'

function AppStatus() {
  const { offlineReady, isStandalone } = usePwaStore()
  return (
    <p>Offline access {offlineReady ? 'ready' : 'not ready'} · {isStandalone ? 'Standalone app' : 'Browser tab'}</p>
  )
}

function Preferences() {
  const duration = usePreferencesStore(state => state.defaultStillImageDurationMicroseconds)
  const snapping = usePreferencesStore(state => state.snappingEnabled)
  const followPlayhead = usePreferencesStore(state => state.followPlayhead)
  const { installPromptAvailable, updateAvailable, isStandalone } = usePwaStore()
  const [error, setError] = useState('')
  const [seconds, setSeconds] = useState(String(duration / 1_000_000))
  const min = STILL_IMAGE_DURATION_PREFERENCE_LIMITS.minMicroseconds / 1_000_000
  const max = STILL_IMAGE_DURATION_PREFERENCE_LIMITS.maxMicroseconds / 1_000_000
  const valid = isValidStillImageDurationMicroseconds(Math.round(Number(seconds) * 1_000_000))
  const help = useId()

  return (
    <>
      <h3>Editing defaults</h3>
      <div className="settings-card">
        <label className="settings-row">
          <span>Default still-image duration (seconds)</span>
          <input type="number" step="any" min={min} max={max} value={seconds}
            aria-invalid={!valid} aria-describedby={help} onChange={event => {
              const value = event.currentTarget.value
              setSeconds(value)
              usePreferencesStore.getState().setDefaultStillImageDurationMicroseconds(Math.round(Number(value) * 1_000_000))
            }} onBlur={() => setSeconds(String(duration / 1_000_000))} />
        </label>
        <p id={help}>{valid ? 'Applies to future imports only.' : `Enter ${min} to ${max} seconds. The previous value is still in use.`}</p>
        <label className="settings-row">
          <span>Enable timeline snapping by default</span>
          <input type="checkbox" checked={snapping} onChange={event => {
            usePreferencesStore.getState().setSnappingEnabled(event.currentTarget.checked)
          }} />
        </label>
        <p>Hold Alt while moving a clip to bypass snapping.</p>
        <label className="settings-row">
          <span>Follow playhead during playback</span>
          <input type="checkbox" checked={followPlayhead} onChange={event => {
            usePreferencesStore.getState().setFollowPlayhead(event.currentTarget.checked)
          }} />
        </label>
        <p>Automatically page the timeline when playback passes the visible edge.</p>
      </div>
      <h3>Offline &amp; installation</h3>
      <div className="settings-card">
        <AppStatus />
        {installPromptAvailable && !isStandalone && (
          <button type="button" onClick={() => {
            void promptPwaInstall().catch(cause => setError(errorMessage(cause)))
          }}>Install App</button>
        )}
        {updateAvailable && (
          <button type="button" onClick={async () => {
            if (await requestConfirm({
              title: 'Reload Myrelith?',
              message: 'Applying the update reloads the editor. Save your project and finish any recording or export first.',
              tone: 'danger',
              confirmLabel: 'Reload and update',
            })) applyPwaUpdate()
          }}>Apply Update</button>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </>
  )
}

function Shortcuts() {
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const groups = new Map<string, EditorCommandDefinition[]>()
  for (const command of EDITOR_COMMAND_DEFINITIONS) {
    const { category, label, keywords } = command
    const shortcut = shortcutForCommand(command.id)
    if (!shortcut) continue
    const terms = [category, label, ...keywords, shortcut.label, shortcut.ariaKeyShortcuts]
    if (!terms.some(term => term.toLowerCase().includes(query))) continue
    const group = groups.get(category) ?? []
    group.push({ ...command, shortcut })
    groups.set(category, group)
  }

  return (
    <>
      <input type="search" aria-label="Search shortcuts" placeholder="Search commands or keys"
        value={search} onChange={event => setSearch(event.currentTarget.value)} />
      {groups.size === 0 && <p role="status">No shortcuts match your search.</p>}
      {Array.from(groups, ([category, commands]) => (
        <section key={category} aria-label={category}>
          <h3>{category}</h3>
          <dl className="settings-card">
            {commands.map(command => (
              <div key={command.id} className="settings-row">
                <dt>{command.label}</dt>
                <dd><kbd>{command.shortcut?.label}</kbd></dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </>
  )
}

function bytes(value: number | null): string {
  return value === null ? 'Unavailable' : `${value.toLocaleString()} bytes`
}

function Storage() {
  const [capabilities] = useState(browserCapabilities)
  const [snapshot, setSnapshot] = useState<StorageSnapshot | null>(null)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  useEffect(() => {
    let current = true
    void readSettingsStorage().then(next => {
      if (current) setSnapshot(next)
    })
    return () => { current = false }
  }, [revision])

  const clear = async (kind: CleanupKind) => {
    if (busy) return
    setBusy(true)
    setStatus('')
    try {
      if (!await clearSettingsStorage(kind)) return
      setStatus('Cleanup complete.')
    } catch (cause) {
      setStatus('Cleanup could not finish. ' + errorMessage(cause))
    } finally {
      setBusy(false)
    }
    setRevision(value => value + 1)
  }

  return (
    <>
      <h3>Local storage</h3>
      {snapshot ? (
        <div className="settings-card">
          <div className="settings-row">
            <strong>Browser estimate</strong>
            <span>{bytes(snapshot.usage)}{snapshot.quota !== null && ` of ${bytes(snapshot.quota)}`}</span>
          </div>
          {snapshot.usage !== null && !!snapshot.quota && (
            <progress aria-label="Browser storage used" max={snapshot.quota} value={snapshot.usage} />
          )}
          <p>Counts cover local files and serialized data. The browser estimate also includes app files and storage overhead.</p>
          <dl>
            {snapshot.rows.map(({ label, usage }) => (
              <div className="settings-row" key={label}>
                <dt>{label}{usage && <small> · {usage.itemCount}</small>}</dt>
                <dd>{bytes(usage?.bytes ?? null)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : <p role="status">Checking local storage…</p>}
      <h3>Cache cleanup</h3>
      <p>Cleanup preserves projects, recovery copies, recordings, source files and render jobs.</p>
      <div className="settings-cleanup">
        {(Object.keys(cleanupLabels) as CleanupKind[]).map(kind => (
          <button type="button" key={kind} aria-disabled={busy} onClick={() => void clear(kind)}>
            {cleanupLabels[kind]}
          </button>
        ))}
      </div>
      <p role="status">{busy ? 'Waiting for cleanup…' : status}</p>
      <h3>Browser capabilities</h3>
      <div className="settings-card">
        <AppStatus />
        <ul className="settings-capabilities">
          {Object.entries(capabilities).map(([name, available]) => (
            <li key={name}><span data-available={available} aria-hidden="true">{available ? '✓' : '–'}</span>
              {name}<span className="visually-hidden">{available ? ' supported' : ' unavailable'}</span>
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}

const sections = ['Preferences & App', 'Shortcuts', 'Storage & Capabilities']

export default function SettingsStorageDialog({ onClose }: { onClose(): void }) {
  const id = useId()
  const [active, setActive] = useState(0)
  const tabs = useRef<(HTMLButtonElement | null)[]>([])
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = sections.length
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : event.key === 'ArrowLeft' ? (index + count - 1) % count
        : event.key === 'ArrowRight' ? (index + 1) % count : null
    if (next === null) return
    event.preventDefault()
    setActive(next)
    tabs.current[next]?.focus()
  }

  return (
    <ModalDialog className="settings-dialog" labelledBy={id} onDismiss={onClose}>
      <header>
        <h2 id={id}>Settings, Shortcuts &amp; Storage</h2>
        <button type="button" aria-label="Close settings" onClick={onClose}>×</button>
      </header>
      <div role="tablist" aria-label="Settings sections">
        {sections.map((label, index) => (
          <button type="button" key={label} role="tab" ref={tab => { tabs.current[index] = tab }}
            id={id + '-tab-' + index} aria-selected={active === index} aria-controls={id + '-panel-' + index}
            tabIndex={active === index ? 0 : -1} data-initial-focus={active === index || undefined}
            onClick={() => setActive(index)} onKeyDown={event => navigate(event, index)}>
            {label}
          </button>
        ))}
      </div>
      {sections.map((label, index) => (
        <div key={label} role="tabpanel" tabIndex={0} hidden={active !== index}
          id={id + '-panel-' + index} aria-labelledby={id + '-tab-' + index}>
          {index === active && (index === 0 ? <Preferences /> : index === 1 ? <Shortcuts /> : <Storage />)}
        </div>
      ))}
    </ModalDialog>
  )
}
