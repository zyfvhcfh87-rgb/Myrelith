import { useState, type FormEvent } from 'react'
import { ArrowRight, CheckCircle } from '@phosphor-icons/react'
import { createNewProject, returnToProjectHome } from '../../app/projectController'
import {
  DEFAULT_PROJECT_ASPECT_RATIO_ID,
  DEFAULT_PROJECT_RESOLUTION_TIER,
  DEFAULT_PROJECT_SETTINGS,
  projectAspectRatioPresetById,
  projectResolutionPresetFor,
  PROJECT_ASPECT_RATIO_PRESETS,
  PROJECT_AUDIO_SAMPLE_RATE_PRESETS,
  PROJECT_FRAME_RATE_PRESETS,
  type ProjectSettings,
} from '../../domain/projectSettings'
import { MAX_PROJECT_NAME_CHARACTERS } from '../../domain/projectLimits'
import { useProjectSessionStore } from '../../state/projectSessionStore'
import { rateKey, formatRate, isBusy } from './launchFormatting'
import { LaunchFrame, type EditorEntryProps, EditorLoadNotice } from './LaunchFrame'

export function NewProjectScreen({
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
