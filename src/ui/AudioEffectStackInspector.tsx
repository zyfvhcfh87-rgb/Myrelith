import { useId, useMemo, type KeyboardEvent } from 'react'
import type { AudioEffectDescriptor, TimelineDoc } from '../domain/schema'
import type { AudioEffectTarget } from '../domain/operations'
import {
  clipAudioEffects,
  masterAudioEffects,
  trackAudioEffects,
  audioEffectAppendBudgetError,
} from '../state/editorUi'
import {
  AUDIO_EFFECT_REGISTRATIONS,
  EQ_BAND_GAIN_LIMITS,
  EQ_BAND_FREQ_LIMITS,
  EQ_BAND_Q_LIMITS,
  EQ_BAND_TYPES,
  PARAMETRIC_EQ_EFFECT_TYPE,
  PARAMETRIC_EQ_EFFECT_VERSION,
  audioEffectRegistration,
  type EqBandType,
} from '../state/editorUi'
import {
  PENDING_AUDIO_EFFECT_DETAIL,
  useAudioEffectStatusStore,
} from '../state/audioEffectStatusStore'
import { useDocumentStore } from '../state/documentStore'
import { AUDIO_EFFECT_PRESETS } from '../state/editorUi'
import { NumberField } from './inspector/InspectorFields'

const NO_AUDIO_EFFECTS: readonly AudioEffectDescriptor[] = Object.freeze([])

function findStack(
  doc: TimelineDoc,
  target: AudioEffectTarget,
): readonly AudioEffectDescriptor[] {
  if (target.kind === 'master') return masterAudioEffects(doc.masterAudio)
  if (target.kind === 'track') {
    const track = doc.tracks.find((item) => item.id === target.trackId)
    return track ? trackAudioEffects(track) : []
  }
  for (const track of doc.tracks) {
    const clip = track.clips.find((item) => item.id === target.clipId)
    if (clip) return clipAudioEffects(clip)
  }
  return []
}

/** Empty stacks share one array, so a stack's identity is stable per document. */
function stackForTarget(
  doc: TimelineDoc,
  target: AudioEffectTarget,
): readonly AudioEffectDescriptor[] {
  const stack = findStack(doc, target)
  return stack.length === 0 ? NO_AUDIO_EFFECTS : stack
}

function toggle(
  label: string,
  checked: boolean,
  disabled: boolean,
  testId: string,
  onChange: (checked: boolean) => void,
) {
  return (
    <label className="inspector-field inspector-toggle-field">
      <span className="inspector-field-label">{label}</span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        data-testid={testId}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    </label>
  )
}

function bandTypeLabel(type: EqBandType): string {
  if (type === 'lowshelf') return 'Low shelf'
  if (type === 'highshelf') return 'High shelf'
  if (type === 'lowpass') return 'Low pass'
  if (type === 'highpass') return 'High pass'
  if (type === 'notch') return 'Notch'
  return 'Peak'
}

function EqFields({
  effect,
  locked,
  onPatch,
}: {
  effect: AudioEffectDescriptor
  locked: boolean
  onPatch: (patch: Record<string, string | number>) => void
}) {
  return (
    <div className="inspector-effect-params">
      {([1, 2, 3, 4] as const).map((band) => {
        const typeKey = `band${band}Type`
        const freqKey = `band${band}Freq`
        const qKey = `band${band}Q`
        const gainKey = `band${band}Gain`
        const typeValue = String(effect.params[typeKey])
        return (
          <div className="inspector-audio-eq-band" key={band}>
            <label className="inspector-field">
              <span className="inspector-field-label">{`Band ${band} type`}</span>
              <select
                value={typeValue}
                disabled={locked}
                data-testid={`inspector-audio-effect-${typeKey}-${effect.id}`}
                onChange={(event) => onPatch({ [typeKey]: event.currentTarget.value })}
              >
                {EQ_BAND_TYPES.map((type) => (
                  <option key={type} value={type}>{bandTypeLabel(type)}</option>
                ))}
              </select>
            </label>
            <NumberField
              label={EQ_BAND_FREQ_LIMITS.label}
              value={Number(effect.params[freqKey])}
              min={EQ_BAND_FREQ_LIMITS.min}
              max={EQ_BAND_FREQ_LIMITS.max}
              step={EQ_BAND_FREQ_LIMITS.step}
              disabled={locked}
              testId={`inspector-audio-effect-${freqKey}-${effect.id}`}
              clamp
              onCommit={(value) => onPatch({ [freqKey]: value })}
            />
            <NumberField
              label={EQ_BAND_Q_LIMITS.label}
              value={Number(effect.params[qKey])}
              min={EQ_BAND_Q_LIMITS.min}
              max={EQ_BAND_Q_LIMITS.max}
              step={EQ_BAND_Q_LIMITS.step}
              disabled={locked}
              testId={`inspector-audio-effect-${qKey}-${effect.id}`}
              clamp
              onCommit={(value) => onPatch({ [qKey]: value })}
            />
            <NumberField
              label={EQ_BAND_GAIN_LIMITS.label}
              value={Number(effect.params[gainKey])}
              min={EQ_BAND_GAIN_LIMITS.min}
              max={EQ_BAND_GAIN_LIMITS.max}
              step={EQ_BAND_GAIN_LIMITS.step}
              disabled={locked}
              testId={`inspector-audio-effect-${gainKey}-${effect.id}`}
              clamp
              onCommit={(value) => onPatch({ [gainKey]: value })}
            />
          </div>
        )
      })}
    </div>
  )
}

export default function AudioEffectStackInspector({
  doc,
  target,
  locked,
  heading,
}: {
  doc: TimelineDoc
  target: AudioEffectTarget
  locked: boolean
  heading: string
}) {
  const stack = stackForTarget(doc, target)
  const statuses = useAudioEffectStatusStore((state) => state.statuses)
  // Each probe walks every audio effect in the document; the document
  // snapshot and this stack (stable per snapshot) fully determine the result.
  const choices = useMemo(() => AUDIO_EFFECT_REGISTRATIONS.map((registration) => {
    const { type, version, defaultParams } = registration
    const effect = { id: `__audio-effect-budget-${type}__`, type, version, enabled: true, params: { ...defaultParams } }
    return {
      effect,
      label: type === PARAMETRIC_EQ_EFFECT_TYPE ? 'EQ' : registration.label.toLowerCase(),
      reason: audioEffectAppendBudgetError(doc, stack, effect),
    }
  }), [doc, stack])
  const addBudgetReasonBaseId = useId()
  const addBudgetReasons = [...new Set(
    choices.map((choice) => choice.reason)
      .filter((reason): reason is string => reason !== null),
  )]
  const addBudgetReasonId = (reason: string | null): string | undefined => {
    if (reason === null) return undefined
    const index = addBudgetReasons.indexOf(reason)
    return index < 0 ? undefined : `${addBudgetReasonBaseId}-${index}`
  }
  const store = useDocumentStore.getState
  const add = (effect: AudioEffectDescriptor): void => store().addAudioEffect(target, effect)
  const newId = (): string => `afx_${crypto.randomUUID()}`
  const headingId = useId()
  const onCardKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') event.currentTarget.blur()
  }

  return (
    <section className="inspector-section inspector-effects" aria-labelledby={headingId}>
      <div className="inspector-section-bar">
        <h3 id={headingId}>{heading}</h3>
        <div className="inspector-effect-actions" aria-label={`Add ${heading.toLowerCase()}`}>
          {choices.map(({ effect, label, reason }) => (
            <button
              key={effect.type}
              type="button"
              className="inspector-effect-add"
              disabled={locked || reason !== null}
              aria-describedby={addBudgetReasonId(reason)}
              onClick={() => add({ ...effect, id: newId(), params: { ...effect.params } })}
            >
              Add {label}
            </button>
          ))}
          {AUDIO_EFFECT_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="inspector-effect-add"
              disabled={locked}
              title={preset.detail}
              onClick={() => store().applyAudioEffectPreset(target, preset.id)}
            >
              {preset.label} preset
            </button>
          ))}
        </div>
      </div>
      <span className="inspector-note">
        Audio effects run in authored order at this mix stage. Live playback and
        export share the same processors; bypass, reorder, reset, and unknown
        descriptors are preserved.
      </span>
      {addBudgetReasons.map((reason, index) => (
        <span
          className="inspector-note"
          id={`${addBudgetReasonBaseId}-${index}`}
          key={reason}
          role="status"
        >
          {reason}.
        </span>
      ))}
      {stack.length === 0
        ? <span className="inspector-effect-empty">No audio effects on this stack.</span>
        : (
            <ol className="inspector-effect-list" aria-label={`Ordered ${heading.toLowerCase()}`}>
              {stack.map((effect, index) => {
                const registration = audioEffectRegistration(effect.type)
                const pending = {
                  label: registration?.label ?? effect.type,
                  status: 'unsupported' as const,
                  detail: PENDING_AUDIO_EFFECT_DETAIL,
                }
                const hostStatuses = statuses.get(effect.id) ?? {
                  playback: pending,
                  export: pending,
                }
                const label = hostStatuses.playback.label
                const editableEq = effect.type === PARAMETRIC_EQ_EFFECT_TYPE
                  && effect.version === PARAMETRIC_EQ_EFFECT_VERSION
                const resettable = registration?.version === effect.version
                const fields = resettable && registration.numericFields
                const patch = (next: Record<string, string | number>): void => {
                  store().updateAudioEffectParams(target, effect.id, next)
                }
                return (
                  <li
                    className="inspector-effect-card"
                    key={effect.id}
                    onKeyDown={onCardKeyDown}
                  >
                    <div className="inspector-effect-card-heading">
                      <span>
                        <strong>{label}</strong>
                        <small>{index + 1} of {stack.length}</small>
                      </span>
                      <span className="inspector-effect-host-statuses">
                        <span
                          className={`inspector-effect-status is-${hostStatuses.playback.status}`}
                          aria-label={`Live audio effect status: ${hostStatuses.playback.status}`}
                        >
                          Live {hostStatuses.playback.status}
                        </span>
                        <span
                          className={`inspector-effect-status is-${hostStatuses.export.status}`}
                          aria-label={`Export audio effect status: ${hostStatuses.export.status}`}
                        >
                          Export {hostStatuses.export.status}
                        </span>
                      </span>
                    </div>
                    {toggle(
                      effect.enabled ? 'Enabled' : 'Bypassed',
                      effect.enabled,
                      locked,
                      `inspector-audio-effect-enabled-${effect.id}`,
                      (enabled) => store().setAudioEffectEnabled(target, effect.id, enabled),
                    )}
                    {editableEq && <EqFields effect={effect} locked={locked} onPatch={patch} />}
                    {fields && (
                      <div className="inspector-effect-params">
                        {Object.entries(fields).map(([parameter, spec]) => (
                          <NumberField
                            key={parameter}
                            {...spec}
                            value={Number(effect.params[parameter])}
                            disabled={locked}
                            testId={`inspector-audio-effect-${parameter}-${effect.id}`}
                            clamp
                            onCommit={(value) => patch({ [parameter]: value })}
                          />
                        ))}
                      </div>
                    )}
                    <span className="inspector-note">Live: {hostStatuses.playback.detail}</span>
                    <span className="inspector-note">Export: {hostStatuses.export.detail}</span>
                    <div className="inspector-effect-actions" aria-label={`${label} actions`}>
                      <button
                        type="button"
                        disabled={locked || index === 0}
                        aria-label={`Move ${label} up`}
                        onClick={() => store().reorderAudioEffect(target, effect.id, index - 1)}
                      >
                        Move up
                      </button>
                      <button
                        type="button"
                        disabled={locked || index === stack.length - 1}
                        aria-label={`Move ${label} down`}
                        onClick={() => store().reorderAudioEffect(target, effect.id, index + 1)}
                      >
                        Move down
                      </button>
                      <button
                        type="button"
                        disabled={locked || !resettable}
                        aria-label={`Reset ${label}`}
                        onClick={() => store().resetAudioEffect(target, effect.id)}
                      >
                        Reset
                      </button>
                      <button
                        type="button"
                        disabled={locked}
                        aria-label={`Remove ${label}`}
                        onClick={() => store().removeAudioEffect(target, effect.id)}
                      >
                        Remove
                      </button>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
    </section>
  )
}
