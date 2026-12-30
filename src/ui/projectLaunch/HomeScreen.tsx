import { requestConfirm } from '../../app/confirmDialogController'
import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ArrowClockwise,
  ArrowRight,
  DotsThreeVertical,
  FilmSlate,
  FolderOpen,
  MagnifyingGlass,
  PlusCircle,
  Trash,
} from '@phosphor-icons/react'
import {
  openRecentProject,
  openRecoveryProject,
  showNewProject,
  showResumeProject,
} from '../../app/projectController'
import {
  discardRecoveryJournal,
  discardRecoveryJournals,
  forgetRecentProject,
  refreshProjectLibrary,
} from '../../app/projectLibraryController'
import { useProjectSessionStore } from '../../state/projectSessionStore'
import { useProjectLibraryStore } from '../../state/projectLibraryStore'
import {
  groupRecoveryJournals,
  staleRecoveryJournals,
  type RecoverySort,
} from '../projectRecoveryModel'
import { FoldRevealTitle, SplitRevealHeading } from '../LaunchTextEffects'
import { formatLocalTime } from './launchFormatting'
import { LocalStorageSummary } from './LocalStorageSummary'
import { LaunchFrame } from './LaunchFrame'

const PROJECT_LAUNCH_HEADLINE_LINES = [
  'Your footage.',
  'Your space.',
  'Your cut.',
] as const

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

export function HomeScreen() {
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
