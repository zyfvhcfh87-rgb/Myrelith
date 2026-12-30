import {
  activateResumedProject,
  canRememberProjectFiles,
  canRememberProjectMedia,
  chooseProjectFile,
  chooseProjectMedia,
  connectProjectMedia,
  openCollectedProject,
  openProjectFile,
  returnToProjectHome,
} from '../../app/projectController'
import { MEDIA_FILE_INPUT_ACCEPT } from '../../app/localMediaHandles'
import { formatProjectCanvas } from '../../domain/projectSettings'
import { useProjectSessionStore } from '../../state/projectSessionStore'
import {
  LOCAL_ACCESS_EXPLANATION,
  localAccessChoiceDescription,
  localAccessChoiceLabel,
} from '../localAccessCopy'
import { formatRate, isBusy } from './launchFormatting'
import { LaunchFrame, type EditorEntryProps, EditorLoadNotice } from './LaunchFrame'

export function ResumeProjectScreen({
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
