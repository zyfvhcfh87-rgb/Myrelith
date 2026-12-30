import { requestConfirm } from '../app/confirmDialogController'
import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  ArrowClockwise,
  ArrowRight,
  CheckCircle,
  Database,
  DotsThreeVertical,
  File,
  FilmSlate,
  FolderOpen,
  Key,
  MagnifyingGlass,
  PlusCircle,
  ShieldCheck,
  Trash,
} from '@phosphor-icons/react'
import {
  activateResumedProject,
  canRememberProjectFiles,
  canRememberProjectMedia,
  chooseProjectFile,
  chooseProjectMedia,
  connectProjectMedia,
  createNewProject,
  openCollectedProject,
  openProjectFile,
  openRecentProject,
  openRecoveryProject,
  returnToProjectHome,
  showNewProject,
  showResumeProject,
} from '../app/projectController'
import {
  clearDisposableLocalData,
  discardRecoveryJournal,
  discardRecoveryJournals,
  forgetRecentProject,
  refreshProjectLibrary,
} from '../app/projectLibraryController'
import { MEDIA_FILE_INPUT_ACCEPT } from '../app/localMediaHandles'
import { loadEditorShell } from '../app/editorModuleLoader'
import {
  DEFAULT_PROJECT_ASPECT_RATIO_ID,
  DEFAULT_PROJECT_RESOLUTION_TIER,
  DEFAULT_PROJECT_SETTINGS,
  formatProjectCanvas,
  projectAspectRatioPresetById,
  projectResolutionPresetFor,
  PROJECT_ASPECT_RATIO_PRESETS,
  PROJECT_AUDIO_SAMPLE_RATE_PRESETS,
  PROJECT_FRAME_RATE_PRESETS,
  type ProjectSettings,
} from '../domain/projectSettings'
import { MAX_PROJECT_NAME_CHARACTERS } from '../domain/projectLimits'
import type { FrameRate } from '../domain/schema'
import { useProjectSessionStore } from '../state/projectSessionStore'
import { useProjectLibraryStore } from '../state/projectLibraryStore'
import {
  LOCAL_ACCESS_EXPLANATION,
  localAccessChoiceDescription,
  localAccessChoiceLabel,
} from './localAccessCopy'
import {
  groupRecoveryJournals,
  staleRecoveryJournals,
  type RecoverySort,
} from './projectRecoveryModel'
import { FoldRevealTitle, SplitRevealHeading } from './LaunchTextEffects'
import { formatFrameRate } from './frameRateLabel'

const PROJECT_LAUNCH_HEADLINE_LINES = [
  'Your footage.',
  'Your space.',
  'Your cut.',
] as const

function rateKey(rate: FrameRate): string {
  return `${rate.num}/${rate.den}`
}

function formatRate(rate: FrameRate): string {
  const decimal = formatFrameRate(rate)
  return rate.den === 1
    ? `${decimal} fps`
    : `${decimal} fps (${rate.num}/${rate.den})`
}

function formatLocalTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(timestamp))
}

function isBusy(phase: string): boolean {
  return phase === 'reading-project'
    || phase === 'relinking'
    || phase === 'activating'
}

function updateProjectLaunchSpecularLight(
  event: ReactPointerEvent<HTMLButtonElement>,
): void {
  const button = event.currentTarget
  const bounds = button.getBoundingClientRect()
  if (bounds.width <= 0 || bounds.height <= 0) return

  const x = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width))
  const y = Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height))
  const angle = Math.atan2(y - 0.5, x - 0.5) * (180 / Math.PI) + 90

  button.style.setProperty('--project-launch-specular-x', `${x * 100}%`)
  button.style.setProperty('--project-launch-specular-y', `${y * 100}%`)
  button.style.setProperty('--project-launch-specular-angle', `${angle}deg`)
}

function resetProjectLaunchSpecularLight(
  event: ReactPointerEvent<HTMLButtonElement>,
): void {
  const button = event.currentTarget
  button.style.removeProperty('--project-launch-specular-x')
  button.style.removeProperty('--project-launch-specular-y')
  button.style.removeProperty('--project-launch-specular-angle')
}

function confirmRecoveryDiscard(projectName: string): Promise<boolean> {
  return requestConfirm({
    title: 'Discard recovery copy?',
    message: `Discard the recovery copy for "${projectName}"? This permanently removes its local unsaved safety copies.`,
    confirmLabel: 'Discard copy',
    tone: 'danger',
  })
}

function confirmStaleRecoveryCleanup(count: number): Promise<boolean> {
  return requestConfirm({
    title: 'Discard older recovery copies?',
    message: `Discard ${count} recovery ${count === 1 ? 'copy' : 'copies'} older than 30 days? This permanently removes only those local unsaved safety copies. It does not delete .myrelith files, source media, remembered access, or newer recovery copies.`,
    confirmLabel: 'Discard older copies',
    tone: 'danger',
  })
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'Unavailable'
  if (bytes < 1_024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB'] as const
  let value = bytes / 1_024
  let unit: (typeof units)[number] = units[0]
  for (const nextUnit of units.slice(1)) {
    if (value < 1_024) break
    value /= 1_024
    unit = nextUnit
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`
}

function LocalStorageSummary() {
  const storage = useProjectLibraryStore((state) => state.storage)
  const recentCount = useProjectLibraryStore(
    (state) => state.recentProjects.length,
  )
  const recoveryCount = useProjectLibraryStore(
    (state) => state.recoveries.length,
  )
  const [clearing, setClearing] = useState(false)
  const hasDisposableData = storage.disposableBytes > 0
    || storage.disposableItemCount > 0
    || storage.error !== null

  const clearDisposable = async (): Promise<void> => {
    if (!hasDisposableData || clearing) return
    const confirmed = await requestConfirm({
      title: 'Clear disposable data?',
      message: `Clear ${formatBytes(storage.disposableBytes)} of disposable derived data? Only registered Myrelith cache or proxy data will be removed. Project files, recovery copies, remembered access, and source media will stay untouched.`,
      confirmLabel: 'Clear cache',
      tone: 'danger',
    })
    if (!confirmed) return
    setClearing(true)
    void clearDisposableLocalData().finally(() => setClearing(false))
  }

  return (
    <section className="project-storage" aria-labelledby="project-storage-title">
      <header>
        <div>
          <h3 id="project-storage-title">Local storage</h3>
          <p>Project files stay separate from browser recovery and cache.</p>
        </div>
        <strong>
          {storage.browserUsageBytes === null
            ? 'Browser estimate unavailable'
            : storage.browserQuotaBytes === null
              ? `${formatBytes(storage.browserUsageBytes)} used by this site`
              : `${formatBytes(storage.browserUsageBytes)} of ${formatBytes(storage.browserQuotaBytes)}`}
        </strong>
      </header>
      <dl className="project-storage-list">
        <div data-storage-kind="project-truth">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <File size={19} weight="regular" />
            </span>
            <span>Project files</span>
          </dt>
          <dd>Portable .myrelith · on your disk</dd>
        </div>
        <div data-storage-kind="recovery">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <ShieldCheck size={19} weight="regular" />
            </span>
            <span>Recovery</span>
          </dt>
          <dd>{recoveryCount} {recoveryCount === 1 ? 'copy' : 'copies'} · {formatBytes(storage.recoveryBytes)} protected</dd>
        </div>
        <div data-storage-kind="access">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <Key size={19} weight="regular" />
            </span>
            <span>Remembered access</span>
          </dt>
          <dd>{recentCount} project {recentCount === 1 ? 'shortcut' : 'shortcuts'} · files aren&apos;t copied</dd>
        </div>
        <div data-storage-kind="disposable">
          <dt>
            <span className="project-storage-icon" aria-hidden="true">
              <Database size={19} weight="regular" />
            </span>
            <span>Cache &amp; proxies</span>
          </dt>
          <dd>
            {formatBytes(storage.disposableBytes)} · {storage.disposableItemCount === 0
              ? 'empty'
              : `${storage.disposableItemCount} derived ${storage.disposableItemCount === 1 ? 'item' : 'items'}`}
          </dd>
          <button
            type="button"
            aria-label={clearing ? 'Clearing disposable data' : 'Clear disposable data'}
            disabled={!hasDisposableData || clearing}
            onClick={clearDisposable}
          >
            {clearing ? 'Clearing…' : 'Clear cache & proxies'}
          </button>
        </div>
      </dl>
      <p className="project-storage-note">
        Projects and source media stay on your device. Recovery copies contain no source media;
        cache and proxies are disposable.
      </p>
      {storage.error ? <p className="project-storage-error">{storage.error}</p> : null}
    </section>
  )
}

function LaunchFrame({
  children,
  home = false,
  setup = false,
}: {
  children: ReactNode
  home?: boolean
  setup?: boolean
}) {
  const frameClassName = [
    'project-launch-frame',
    home ? 'project-launch-frame-home' : '',
    setup ? 'project-launch-frame-setup' : '',
  ].filter(Boolean).join(' ')
  const launchClassName = [
    'project-launch',
    setup ? 'project-launch-setup' : '',
  ].filter(Boolean).join(' ')

  return (
    <main className={launchClassName}>
      <section className={frameClassName}>
        {children}
      </section>
      <footer className="project-launch-footer">
        <span>Private by design. Portable by default.</span>
        <nav aria-label="Project information">
          <a className="project-button project-button-secondary" href="/privacy/">
            Privacy
          </a>
          <a className="project-button project-button-secondary" href="/licenses/">
            Licenses
          </a>
          <a
            className="project-button project-button-secondary"
            href="https://github.com/zyfvhcfh87-rgb/Myrelith"
            rel="noreferrer"
            target="_blank"
          >
            GitHub
          </a>
        </nav>
      </footer>
    </main>
  )
}

function HomeScreen() {
  const libraryPhase = useProjectLibraryStore((state) => state.phase)
  const recentSupported = useProjectLibraryStore(
    (state) => state.recentProjectsSupported,
  )
  const recentProjects = useProjectLibraryStore((state) => state.recentProjects)
  const recoveries = useProjectLibraryStore((state) => state.recoveries)
  const libraryError = useProjectLibraryStore((state) => state.error)
  const homeError = useProjectSessionStore((state) => state.error)
  const [libraryTab, setLibraryTab] = useState<'recent' | 'recovery' | null>(null)
  const [recoveryQuery, setRecoveryQuery] = useState('')
  const [recoverySort, setRecoverySort] = useState<RecoverySort>('newest')
  const [recoveryNow] = useState(() => Date.now())
  const recoveryGroups = useMemo(() => groupRecoveryJournals(recoveries, {
    query: recoveryQuery,
    sort: recoverySort,
    now: recoveryNow,
  }), [recoveries, recoveryNow, recoveryQuery, recoverySort])
  const staleRecoveries = useMemo(
    () => staleRecoveryJournals(recoveries, recoveryNow),
    [recoveries, recoveryNow],
  )

  useEffect(() => {
    void refreshProjectLibrary().catch((cause) => {
      console.warn('Could not refresh the local project library', cause)
    })
  }, [])

  const libraryEmpty = libraryPhase !== 'loading'
    && recentProjects.length === 0
    && recoveries.length === 0
  const activeLibraryTab = libraryTab
    ?? (recoveries.length > 0 ? 'recovery' : 'recent')

  const handleLibraryTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ): void => {
    let nextTab: 'recent' | 'recovery' | null = null
    if (event.key === 'ArrowLeft' || event.key === 'Home') nextTab = 'recent'
    if (event.key === 'ArrowRight' || event.key === 'End') nextTab = 'recovery'
    if (nextTab === null) return

    event.preventDefault()
    setLibraryTab(nextTab)
    document.getElementById(`project-library-tab-${nextTab}`)?.focus()
  }

  return (
    <LaunchFrame home>
      <section className="project-launch-hero" aria-labelledby="project-home-title">
        <header className="project-launch-home-nav">
          <div className="project-launch-brand">
            <FoldRevealTitle text="Myrelith" />
            <span>Browser video editor</span>
          </div>
        </header>

        <div className="project-launch-hero-copy">
          <SplitRevealHeading
            id="project-home-title"
            lines={PROJECT_LAUNCH_HEADLINE_LINES}
          />
          <p>Edit locally in your browser—no upload, no account, no rush.</p>
          <div className="project-launch-actions" aria-label="Project actions">
            <button
              className="project-launch-card project-launch-card-primary project-launch-card-specular"
              type="button"
              onClick={showNewProject}
              onPointerMove={updateProjectLaunchSpecularLight}
              onPointerLeave={resetProjectLaunchSpecularLight}
            >
              <PlusCircle aria-hidden="true" size={28} weight="regular" />
              <strong>Start a new project</strong>
              <ArrowRight
                className="project-launch-card-arrow"
                aria-hidden="true"
                size={21}
                weight="bold"
              />
            </button>
            <button
              className="project-launch-card"
              type="button"
              onClick={showResumeProject}
            >
              <FolderOpen aria-hidden="true" size={27} weight="regular" />
              <strong>Open a project</strong>
            </button>
          </div>
        </div>

        <figure className="project-launch-story">
          <img
            className="project-launch-story-main"
            src="/landing/coast-main.webp"
            alt="A traveler looking over a rugged coast at dusk"
          />
          <img
            className="project-launch-story-cliffs"
            src="/landing/coast-cliffs.webp"
            alt=""
          />
          <img
            className="project-launch-story-path"
            src="/landing/coast-path.webp"
            alt=""
          />
          <figcaption>From first frame to final cut.</figcaption>
        </figure>
      </section>

      <section className="project-library" aria-labelledby="project-library-title">
        <header className="project-library-header">
          <div>
            <h2 id="project-library-title">Back to your projects</h2>
          </div>
          <div className="project-library-header-actions">
            {recoveries.length > 0 && (
              <a
                className="project-library-recovery-link"
                href="#recovery-copies"
                aria-label="Show recovery copies — local unsaved work"
                onClick={() => setLibraryTab('recovery')}
              >
                <span>Recovery copies</span>
                <small>Local unsaved work</small>
                <ArrowRight aria-hidden="true" size={17} weight="bold" />
              </a>
            )}
            <button
              className="project-library-refresh"
              type="button"
              disabled={libraryPhase === 'loading'}
              onClick={() => void refreshProjectLibrary()}
            >
              <ArrowClockwise aria-hidden="true" size={17} weight="bold" />
              Refresh
            </button>
          </div>
        </header>

        {libraryPhase === 'loading' && (
          <p className="project-library-status" role="status">
            Checking recent projects and recovery copies…
          </p>
        )}
        {(libraryError || homeError) && (
          <p className="project-launch-error" role="alert">
            {homeError ?? libraryError}
          </p>
        )}

        {libraryPhase !== 'loading' ? (
          <>
            <div className="project-library-tabs-bar">
              <div
                className="project-library-tabs"
                role="tablist"
                aria-label="Project library"
              >
                <button
                  className="project-library-tab"
                  id="project-library-tab-recent"
                  type="button"
                  role="tab"
                  aria-controls="project-library-panel-recent"
                  aria-selected={activeLibraryTab === 'recent'}
                  tabIndex={activeLibraryTab === 'recent' ? 0 : -1}
                  onClick={() => setLibraryTab('recent')}
                  onKeyDown={handleLibraryTabKeyDown}
                >
                  Recent projects
                </button>
                <button
                  className="project-library-tab"
                  id="project-library-tab-recovery"
                  type="button"
                  role="tab"
                  aria-controls="recovery-copies"
                  aria-label={`Recovery copies, ${recoveries.length}`}
                  aria-selected={activeLibraryTab === 'recovery'}
                  tabIndex={activeLibraryTab === 'recovery' ? 0 : -1}
                  onClick={() => setLibraryTab('recovery')}
                  onKeyDown={handleLibraryTabKeyDown}
                >
                  <span>Recovery copies</span>
                  <span className="project-library-tab-count" aria-hidden="true">
                    {recoveries.length}
                  </span>
                </button>
              </div>
              {activeLibraryTab === 'recovery' && staleRecoveries.length > 0 ? (
                <button
                  className="project-recovery-cleanup"
                  type="button"
                  onClick={async () => {
                    if (await confirmStaleRecoveryCleanup(staleRecoveries.length)) {
                      void discardRecoveryJournals(
                        staleRecoveries.map((recovery) => recovery.journalId),
                      )
                    }
                  }}
                >
                  <Trash aria-hidden="true" size={16} weight="bold" />
                  Clean up {staleRecoveries.length} older than 30 days
                </button>
              ) : null}
            </div>

            {activeLibraryTab === 'recent' ? (
              <div
                className="project-library-group project-library-panel"
                id="project-library-panel-recent"
                role="tabpanel"
                aria-labelledby="project-library-tab-recent"
                tabIndex={0}
              >
                {recentProjects.length > 0 ? (
                  <ul className="project-library-list project-recent-list">
                    {recentProjects.map((project, index) => (
                      <li key={project.documentId} data-kind="recent">
                        <img
                          className="project-library-thumbnail"
                          src={index % 2 === 0
                            ? '/landing/project-coast.webp'
                            : '/landing/project-city.webp'}
                          alt=""
                        />
                        <button
                          className="project-library-open"
                          type="button"
                          aria-label={`Open ${project.projectName}`}
                          onClick={() => void openRecentProject(project.documentId)}
                        >
                          <span className="project-library-copy">
                            <strong>{project.projectName}</strong>
                            <span>{project.fileName}</span>
                          </span>
                          <time dateTime={new Date(project.lastOpenedAt).toISOString()}>
                            <small>Last edited</small>
                            {formatLocalTime(project.lastOpenedAt)}
                          </time>
                          <span className="project-library-open-action">
                            Open
                            <ArrowRight aria-hidden="true" size={17} weight="bold" />
                          </span>
                        </button>
                        <button
                          className="project-library-remove"
                          type="button"
                          aria-label={`Remove ${project.projectName} from Recent`}
                          title="Remove this shortcut only — the .myrelith file stays on disk"
                          onClick={() => void forgetRecentProject(project.documentId)}
                        >
                          <DotsThreeVertical aria-hidden="true" size={20} weight="bold" />
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="project-library-empty">
                    {recentSupported
                      ? 'No recent project shortcuts yet.'
                      : 'Recent-file shortcuts need Chrome file access.'}
                  </p>
                )}
              </div>
            ) : (
              <div
                className="project-library-group project-library-panel project-library-recovery-panel"
                id="recovery-copies"
                role="tabpanel"
                aria-labelledby="project-library-tab-recovery"
                tabIndex={0}
              >
                {recoveries.length > 0 ? (
                  <>
                    <p className="project-launch-text-sr-only">
                      Unsaved project snapshots · no source media · never opened automatically
                    </p>
                    <div className="project-recovery-controls" role="search" aria-label="Find recovery copies">
                      <label className="project-recovery-search">
                        <MagnifyingGlass aria-hidden="true" size={20} weight="regular" />
                        <span>Search</span>
                        <input
                          aria-label="Search recovery copies"
                          type="search"
                          value={recoveryQuery}
                          placeholder="Project or .myrelith name"
                          onChange={(event) => setRecoveryQuery(event.target.value)}
                        />
                      </label>
                      <label className="project-recovery-sort">
                        <span>Sort</span>
                        <select
                          value={recoverySort}
                          onChange={(event) => setRecoverySort(
                            event.target.value as RecoverySort,
                          )}
                        >
                          <option value="newest">Newest first</option>
                          <option value="oldest">Oldest first</option>
                          <option value="name">Project name</option>
                        </select>
                      </label>
                      <span className="project-recovery-count" aria-live="polite">
                        {recoveryGroups.reduce(
                          (count, group) => count + group.recoveries.length,
                          0,
                        )} of {recoveries.length}
                      </span>
                    </div>
                    {recoveryGroups.map((group) => (
                      <section
                        className="project-recovery-age-group"
                        aria-labelledby={`recovery-age-${group.id}`}
                        key={group.id}
                      >
                        <h4 id={`recovery-age-${group.id}`}>{group.label}</h4>
                        <ul className="project-library-list project-recovery-list">
                          {group.recoveries.map((recovery) => (
                            <li key={recovery.journalId} data-kind="recovery">
                              <button
                                className="project-library-open"
                                type="button"
                                aria-label={`Recover ${recovery.projectName}`}
                                onClick={() => void openRecoveryProject(recovery.journalId)}
                              >
                                <span className="project-library-type-icon" aria-hidden="true">
                                  <FilmSlate size={22} weight="regular" />
                                </span>
                                <span className="project-library-copy">
                                  <strong>{recovery.projectName}</strong>
                                  <span>
                                    {recovery.projectFileName ?? 'Not saved to a .myrelith yet'}
                                  </span>
                                </span>
                                <time dateTime={new Date(recovery.updatedAt).toISOString()}>
                                  <small>{recovery.generationCount} safety {recovery.generationCount === 1 ? 'copy' : 'copies'}</small>
                                  {formatLocalTime(recovery.updatedAt)}
                                </time>
                                <span className="project-library-open-action project-library-recover-action">
                                  Recover
                                  <ArrowRight aria-hidden="true" size={17} weight="bold" />
                                </span>
                              </button>
                              <button
                                className="project-library-remove"
                                type="button"
                                aria-label={`Discard recovery for ${recovery.projectName}`}
                                title="Permanently discard this recovery copy only"
                                onClick={async () => {
                                  if (await confirmRecoveryDiscard(recovery.projectName)) {
                                    void discardRecoveryJournal(recovery.journalId)
                                  }
                                }}
                              >
                                <DotsThreeVertical aria-hidden="true" size={20} weight="bold" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                    {recoveryGroups.length === 0 ? (
                      <p className="project-library-empty" role="status">
                        No recovery copies match that search.
                      </p>
                    ) : null}
                  </>
                ) : (
                  <p className="project-library-empty">
                    {libraryEmpty
                      ? 'No recent projects or recovery copies yet.'
                      : 'No recovery copies yet.'}
                  </p>
                )}
              </div>
            )}
          </>
        ) : null}

        {libraryPhase !== 'loading' ? <LocalStorageSummary /> : null}
      </section>
    </LaunchFrame>
  )
}

interface EditorEntryProps {
  editorLoading: boolean
  editorReady: boolean
  editorLoadError: string | null
  onEnterEditor(action: () => Promise<unknown>): void
}

function EditorLoadNotice({
  message,
}: {
  message: string
}) {
  return (
    <div className="project-launch-error project-editor-load-error" role="alert">
      <span>{message}</span>
      <div className="project-editor-load-actions">
        <button type="button" onClick={() => window.location.reload()}>Reload Myrelith</button>
      </div>
    </div>
  )
}

function NewProjectScreen({
  editorLoading,
  editorLoadError,
  onEnterEditor,
}: EditorEntryProps) {
  const phase = useProjectSessionStore((state) => state.phase)
  const error = useProjectSessionStore((state) => state.error)
  const busy = isBusy(phase) || editorLoading
  const [name, setName] = useState('Untitled project')
  const [aspectRatioId, setAspectRatioId] = useState(
    DEFAULT_PROJECT_ASPECT_RATIO_ID,
  )
  const [resolutionTier, setResolutionTier] = useState(
    DEFAULT_PROJECT_RESOLUTION_TIER,
  )
  const [frameRate, setFrameRate] = useState(
    rateKey(DEFAULT_PROJECT_SETTINGS.frameRate),
  )
  const [audioSampleRate, setAudioSampleRate] = useState(
    String(DEFAULT_PROJECT_SETTINGS.audioSampleRate),
  )
  const selectedAspectRatio = projectAspectRatioPresetById(aspectRatioId)
  const selectedResolution = projectResolutionPresetFor(
    aspectRatioId,
    resolutionTier,
  )
  const selectedFrameRate = PROJECT_FRAME_RATE_PRESETS.find(
    (preset) => rateKey(preset) === frameRate,
  )

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const selectedAudioRate = Number(audioSampleRate)
    if (!selectedResolution || !selectedFrameRate) return
    const settings: ProjectSettings = {
      width: selectedResolution.width,
      height: selectedResolution.height,
      frameRate: { ...selectedFrameRate },
      audioSampleRate: selectedAudioRate,
    }
    onEnterEditor(() => createNewProject(name, settings))
  }

  return (
    <LaunchFrame setup>
      <div className="project-setup-layout">
        <div className="project-setup-intro">
          <h1>Set up your canvas</h1>
          <p>Choose the shape your story needs.</p>
        </div>

        <form className="project-form project-form-setup" onSubmit={submit}>
          <fieldset className="project-ratio-fieldset" disabled={busy}>
            <legend>Choose your canvas shape</legend>
            <div className="project-ratio-grid">
              {PROJECT_ASPECT_RATIO_PRESETS.map((aspectRatio) => {
                const selected = aspectRatio.id === aspectRatioId
                return (
                  <label
                    className={`project-ratio-card${selected ? ' is-selected' : ''}`}
                    key={aspectRatio.id}
                  >
                    <input
                      type="radio"
                      name="aspect-ratio"
                      value={aspectRatio.id}
                      checked={selected}
                      onChange={() => setAspectRatioId(aspectRatio.id)}
                    />
                    <span
                      className="project-ratio-preview"
                      data-ratio={aspectRatio.id}
                    >
                      <span
                        className="project-ratio-shape"
                        style={{
                          aspectRatio: `${aspectRatio.ratioWidth} / ${aspectRatio.ratioHeight}`,
                        }}
                      />
                      {selected && (
                        <CheckCircle
                          className="project-ratio-check"
                          aria-hidden="true"
                          size={27}
                          weight="fill"
                        />
                      )}
                    </span>
                    <strong>
                      {aspectRatio.label} <span>{aspectRatio.ratioLabel}</span>
                    </strong>
                  </label>
                )
              })}
            </div>
          </fieldset>

        <label className="project-field project-field-wide">
          <span>Project name</span>
          <input
            autoFocus
            type="text"
            value={name}
            maxLength={MAX_PROJECT_NAME_CHARACTERS}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="project-field project-field-resolution">
          <span>Resolution</span>
          <select
            value={resolutionTier}
            disabled={busy}
            onChange={(event) => {
              const tier = Number(event.target.value)
              if (projectResolutionPresetFor(aspectRatioId, tier)) {
                setResolutionTier(tier as typeof resolutionTier)
              }
            }}
          >
            {selectedAspectRatio?.resolutions.map((preset) => (
              <option
                key={preset.tier}
                value={preset.tier}
              >
                {preset.width} × {preset.height}
              </option>
            ))}
          </select>
        </label>
        <label className="project-field project-field-frame-rate">
          <span>Frame rate</span>
          <select
            value={frameRate}
            disabled={busy}
            onChange={(event) => setFrameRate(event.target.value)}
          >
            {PROJECT_FRAME_RATE_PRESETS.map((preset) => (
              <option key={rateKey(preset)} value={rateKey(preset)}>
                {formatRate(preset)}
              </option>
            ))}
          </select>
        </label>
        <label className="project-field project-field-audio">
          <span>Audio quality</span>
          <select
            value={audioSampleRate}
            disabled={busy}
            onChange={(event) => setAudioSampleRate(event.target.value)}
          >
            {PROJECT_AUDIO_SAMPLE_RATE_PRESETS.map((preset) => (
              <option key={preset} value={preset}>
                {preset / 1_000} kHz
              </option>
            ))}
          </select>
        </label>
        <section className="project-create-summary" aria-labelledby="project-create-summary-title">
          <CheckCircle
            className="project-create-summary-icon"
            aria-hidden="true"
            size={32}
            weight="regular"
          />
          <div>
            <span id="project-create-summary-title">Ready to create</span>
          </div>
          <dl>
            <div>
              <dt>Canvas</dt>
              <dd>{selectedAspectRatio
                ? `${selectedAspectRatio.label} ${selectedAspectRatio.ratioLabel}`
                : 'Choose a canvas'}</dd>
            </div>
            <div>
              <dt>Resolution</dt>
              <dd>{selectedResolution
                ? `${selectedResolution.width} × ${selectedResolution.height}`
                : 'Choose a resolution'}</dd>
            </div>
            <div>
              <dt>Frame rate</dt>
              <dd>{selectedFrameRate
                ? formatRate(selectedFrameRate)
                : 'Choose a frame rate'}</dd>
            </div>
            <div>
              <dt>Audio quality</dt>
              <dd>{Number(audioSampleRate) / 1_000} kHz</dd>
            </div>
          </dl>
        </section>
        {error && <p className="project-launch-error" role="alert">{error}</p>}
        {editorLoadError && (
          <EditorLoadNotice
            message={editorLoadError}
          />
        )}
        {editorLoading && (
          <p className="project-launch-status" role="status">
            Loading the editing tools…
          </p>
        )}
        {phase === 'activating' && (
          <p className="project-launch-status" role="status">
            Preparing your project…
          </p>
        )}
        <div className="project-form-actions">
          <button
            className="project-button project-button-secondary"
            type="button"
            disabled={busy}
            onClick={returnToProjectHome}
          >
            Back
          </button>
          <button
            className="project-button project-button-primary"
            type="submit"
            disabled={busy || editorLoadError !== null}
          >
            {editorLoading ? 'Loading editor…' : 'Create project'}
            <ArrowRight aria-hidden="true" size={18} weight="bold" />
          </button>
        </div>
        </form>
      </div>
    </LaunchFrame>
  )
}

function ResumeProjectScreen({
  editorLoading,
  editorReady,
  editorLoadError,
  onEnterEditor,
}: EditorEntryProps) {
  const phase = useProjectSessionStore((state) => state.phase)
  const candidate = useProjectSessionStore((state) => state.candidate)
  const error = useProjectSessionStore((state) => state.error)
  const busy = isBusy(phase)
  const mediaHandlePickerAvailable = canRememberProjectMedia()
  const projectHandlePickerAvailable = canRememberProjectFiles()
  const recovering = candidate?.origin === 'recovery'
  const needsPermission = candidate?.assets.some(
    (asset) => asset.status === 'remembered',
  ) ?? false
  const missingCount = candidate?.assets.filter(
    (asset) => asset.status === 'missing',
  ).length ?? 0
  const reusableChoiceTarget = candidate ? 'another project file' : '.myrelith'
  const ordinaryProjectChoice = projectHandlePickerAvailable
    ? localAccessChoiceLabel('Open', 'once')
    : candidate ? 'Choose another project file' : 'Choose a .myrelith file'

  return (
    <LaunchFrame>
      <div className="project-launch-heading">
        <span className="project-launch-eyebrow">
          {recovering ? 'Recovery copy' : 'Resume project'}
        </span>
        <h1>{recovering ? 'Review recovered work' : 'Reconnect your work'}</h1>
        <p>
          {recovering
            ? 'This local safety copy is checked before you choose to restore it.'
            : 'The project is checked before it opens. Missing sources can stay offline and be reconnected later.'}
        </p>
      </div>

      <div className="project-resume-body">
        <div
          className="project-file-actions"
          role="group"
          aria-label="Project file choices"
        >
          {projectHandlePickerAvailable ? (
            <button
              className={`project-file-choice project-file-choice-remembered${
                busy ? ' is-disabled' : ''
              }`}
              aria-label="Open and remember a Myrelith project file"
              type="button"
              disabled={busy}
              onClick={() => void chooseProjectFile()}
            >
              <strong>{localAccessChoiceLabel('Open', 'remember')} {reusableChoiceTarget}</strong>
              <span>
                {localAccessChoiceDescription('remember')}
              </span>
            </button>
          ) : null}
          <button
            className={`project-file-choice${busy ? ' is-disabled' : ''}`}
            aria-label="Open a collected project folder"
            type="button"
            disabled={busy}
            onClick={() => void openCollectedProject()}
          >
            <strong>Open a collected project</strong>
            <span>
              Choose a collect-media folder. Complete archives reconnect copied sources without the original locations.
            </span>
          </button>
          <label
            className={`project-file-choice${projectHandlePickerAvailable
              ? ' project-file-choice-quick'
              : ''}${busy ? ' is-disabled' : ''}`}
          >
            <strong>{ordinaryProjectChoice}</strong>
            <span>
              {projectHandlePickerAvailable
                ? localAccessChoiceDescription('once')
                : 'Only a validated portable Myrelith project will continue.'}
            </span>
            <input
              className="project-file-input"
              aria-label={projectHandlePickerAvailable
                ? 'Open a Myrelith project file once'
                : 'Choose a Myrelith project file'}
              type="file"
              accept=".myrelith,.webcut"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void openProjectFile(file)
              }}
            />
          </label>
        </div>
        {projectHandlePickerAvailable ? (
          <p className="project-access-explanation">
            {LOCAL_ACCESS_EXPLANATION}
          </p>
        ) : null}

        {candidate && (
          <section className="project-candidate" aria-label="Project summary">
            <div className="project-candidate-title">
              <div>
                <span>{candidate.projectFileName}</span>
                <h2>{candidate.projectName}</h2>
              </div>
              <strong>
                {candidate.origin === 'recovery'
                  ? 'Recovery ready'
                  : candidate.origin === 'recent'
                    ? 'Recent'
                    : candidate.origin === 'collected-archive'
                      ? candidate.collectedArchiveStatus === 'partial'
                        ? 'Incomplete archive'
                        : 'Collected archive'
                      : 'Validated'}
              </strong>
            </div>
            <dl className="project-profile">
              <div>
                <dt>Canvas</dt>
                <dd>{formatProjectCanvas(candidate.width, candidate.height)}</dd>
              </div>
              <div>
                <dt>Frame rate</dt>
                <dd>{formatRate(candidate.frameRate)}</dd>
              </div>
              <div>
                <dt>Audio</dt>
                <dd>{candidate.audioSampleRate / 1_000} kHz</dd>
              </div>
            </dl>

            <div className="project-relink-heading">
              <div>
                <h3>Source media</h3>
                <p>
                  {candidate.assets.length === 0
                    ? 'This project does not need any source files.'
                    : needsPermission
                      ? 'Myrelith remembers these files. Open the project once to allow access again.'
                      : missingCount > 0
                        ? `${missingCount} source${missingCount === 1 ? '' : 's'} will open offline. You can reconnect them now or from the editor.`
                        : 'Every source is ready. Remembered files reconnect automatically.'}
                </p>
              </div>
              {candidate.assets.length > 0 && (
                <div className="project-relink-actions">
                  {mediaHandlePickerAvailable ? (
                    <button
                      className="project-button project-button-secondary project-relink-button"
                      type="button"
                      disabled={busy}
                      onClick={() => void chooseProjectMedia()}
                    >
                      {localAccessChoiceLabel('Relink', 'remember')}
                    </button>
                  ) : null}
                  <label className={`project-button project-button-secondary project-relink-button${busy ? ' is-disabled' : ''}`}>
                    {mediaHandlePickerAvailable
                      ? localAccessChoiceLabel('Relink', 'once')
                      : 'Relink files'}
                    <input
                      className="project-file-input"
                      aria-label={mediaHandlePickerAvailable
                        ? 'Relink project source media once'
                        : 'Relink project source media'}
                      type="file"
                      accept={MEDIA_FILE_INPUT_ACCEPT}
                      multiple
                      disabled={busy}
                      onChange={(event) => {
                        const files = [...(event.target.files ?? [])]
                        event.target.value = ''
                        if (files.length > 0) void connectProjectMedia(files)
                      }}
                    />
                  </label>
                </div>
              )}
            </div>

            {candidate.assets.length > 0 && mediaHandlePickerAvailable ? (
              <p className="project-access-explanation">
                {LOCAL_ACCESS_EXPLANATION}
              </p>
            ) : null}

            {candidate.assets.length > 0 && (
              <ul className="project-source-list">
                {candidate.assets.map((asset) => (
                  <li key={asset.id} data-status={asset.status}>
                    <div>
                      <strong>{asset.fileName}</strong>
                      <span>
                        {asset.partialTrackSelection === 'video-only'
                          ? 'video only'
                          : asset.partialTrackSelection === 'audio-only'
                            ? 'audio only'
                            : asset.kind}
                      </span>
                    </div>
                    <span>
                      {asset.status === 'ready'
                        ? 'Connected'
                        : asset.status === 'remembered'
                          ? 'Permission needed'
                          : 'Offline · relink needed'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {error && <p className="project-launch-error" role="alert">{error}</p>}
        {editorLoadError && (
          <EditorLoadNotice
            message={editorLoadError}
          />
        )}
        {editorLoading && (
          <p className="project-launch-status" role="status">
            Loading the editing tools…
          </p>
        )}
        {phase !== 'idle' && phase !== 'error' && (
          <p className="project-launch-status" role="status">
            {phase === 'reading-project' && 'Checking the project file…'}
            {phase === 'relinking' && 'Checking the selected source media…'}
            {phase === 'activating' && 'Opening the project…'}
          </p>
        )}

        <div className="project-form-actions">
          <button
            className="project-button project-button-secondary"
            type="button"
            disabled={busy}
            onClick={returnToProjectHome}
          >
            Back
          </button>
          <button
            className="project-button project-button-primary"
            type="button"
            disabled={busy || !candidate || !editorReady || editorLoadError !== null}
            onClick={() => onEnterEditor(() => activateResumedProject())}
          >
            {needsPermission
              ? recovering ? 'Allow media & recover' : 'Allow media & open'
              : missingCount > 0
                ? recovering
                  ? `Recover with ${missingCount} offline`
                  : `Open with ${missingCount} offline`
                : recovering ? 'Recover project' : 'Open project'}
          </button>
        </div>
      </div>
    </LaunchFrame>
  )
}

export default function ProjectLaunch() {
  const screen = useProjectSessionStore((state) => state.screen)
  const hasResumeCandidate = useProjectSessionStore(
    (state) => state.candidate !== null,
  )
  const [editorLoading, setEditorLoading] = useState(false)
  const [editorReady, setEditorReady] = useState(false)
  const [editorLoadError, setEditorLoadError] = useState<string | null>(null)

  useEffect(() => {
    if (
      screen !== 'resume'
      || !hasResumeCandidate
      || editorReady
      || editorLoadError !== null
    ) return

    let active = true
    setEditorLoading(true)
    void loadEditorShell().then(
      () => {
        if (!active) return
        setEditorReady(true)
        setEditorLoading(false)
      },
      () => {
        if (!active) return
        setEditorLoading(false)
        setEditorLoadError(
          'The editing tools could not load. Your project has not been changed.',
        )
      },
    )
    return () => {
      active = false
      setEditorLoading(false)
    }
  }, [editorLoadError, editorReady, hasResumeCandidate, screen])

  const enterEditor = (action: () => Promise<unknown>): void => {
    if (editorReady) {
      void action()
      return
    }
    setEditorLoading(true)
    setEditorLoadError(null)
    void loadEditorShell().then(
      () => {
        setEditorReady(true)
        setEditorLoading(false)
        void action()
      },
      () => {
        setEditorLoading(false)
        setEditorLoadError(
          'The editing tools could not load. Your project has not been changed.',
        )
      },
    )
  }

  const entryProps: EditorEntryProps = {
    editorLoading,
    editorReady,
    editorLoadError,
    onEnterEditor: enterEditor,
  }
  if (screen === 'new-project') return <NewProjectScreen {...entryProps} />
  if (screen === 'resume') return <ResumeProjectScreen {...entryProps} />
  return <HomeScreen />
}
