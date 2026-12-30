import AnimationEntry from './animation/AnimationEntry'
import ColorGradingAdd from './ColorGradingAdd'
import ColorGradingFields from './ColorGradingFields'
import ColorGradingAnimation from './ColorGradingAnimation'
import EffectBrowser from './EffectBrowser'
import MaskEditorToggle from './MaskEditorToggle'
import MaskPathAnimation from './MaskPathAnimation'
import { commitMaskParams } from '../app/maskEditingController'
import { SPATIAL_EFFECT_PARAMETERS, spatialEffectKind, spatialEffectParams } from '../state/editorUi'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type {
  Clip,
  EffectDescriptor,
  EffectParamValue,
  TimelineDoc,
} from '../domain/schema'
import { effectAnimationTrack } from '../domain/clipAnimation'
import {
  CHROMA_KEY_EFFECT_TYPE,
  CHROMA_KEY_EFFECT_VERSION,
  CHROMA_KEY_LIMITS,
  COLOR_ADJUST_EFFECT_TYPE,
  COLOR_ADJUST_EFFECT_VERSION,
  COLOR_ADJUST_LIMITS,
  createChromaKeyEffect,
  createColorAdjustEffect,
  createMaskEffect,
  effectAnimationParameterSpec,
  effectRegistration,
  MASK_EFFECT_TYPE,
  MASK_EFFECT_VERSION,
  MASK_LIMITS,
  type EffectAnimationParameterSpec,
  type MaskShape,
} from '../domain/effectStack'
import { effectAppendBudgetError } from '../domain/effectBounds'
import { useDocumentStore } from '../state/documentStore'
import { useTransportStore } from '../state/transportStore'
import { usePreviewStatusStore } from '../state/previewStatusStore'
import { copyClipAttributes, copyClipEffectStack } from '../app/clipAttributeController'

const PENDING_PREVIEW_EFFECT_DETAIL =
  'Preview renderer status has not been projected yet; the effect is preserved and bypassed.'

interface NumericFieldProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  disabled: boolean
  testId: string
  scale?: number
  onCommit: (value: number) => void
}

export function NumericField({
  label,
  value,
  min,
  max,
  step,
  disabled,
  testId,
  scale = 1,
  onCommit,
}: NumericFieldProps) {
  const displayed = value * scale
  const [draft, setDraft] = useState(String(displayed))
  useEffect(() => setDraft(String(displayed)), [displayed])
  const commit = (): void => {
    const parsed = Number(draft)
    if (!Number.isFinite(parsed) || parsed < min * scale || parsed > max * scale) {
      setDraft(String(displayed))
      return
    }
    onCommit(parsed / scale)
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      commit()
      event.currentTarget.blur()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setDraft(String(displayed))
      event.currentTarget.blur()
    }
  }
  return (
    <label className="inspector-field">
      <span className="inspector-field-label">{label}</span>
      <input
        type="number"
        value={draft}
        min={min * scale}
        max={max * scale}
        step={step * scale}
        disabled={disabled}
        data-testid={testId}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={keyDown}
      />
    </label>
  )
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
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  )
}

function updateAtFrame(
  clip: Clip,
  effect: EffectDescriptor,
  playheadFrame: number,
  patch: Readonly<Record<string, EffectParamValue>>,
): void {
  useDocumentStore.getState().updateEffectParamsAtFrame(
    clip.id,
    effect.id,
    playheadFrame,
    patch,
  )
}

function EffectParameterAnimation({ clip, effect, parameter, spec }: {
  clip: Clip; effect: EffectDescriptor; parameter: string; spec: EffectAnimationParameterSpec
}) {
  const track = effectAnimationTrack(clip.animation ?? { tracks: [] }, effect.id, parameter)
  return <div className="inspector-effect-animation" aria-label={`${spec.label} animation`}>
    <AnimationEntry lane={{ owner: { kind: 'clip', id: clip.id }, kind: 'effect', effectId: effect.id, parameter }} label={`Open ${spec.label} animation`} />
    {track && <span className="inspector-note">{track.keyframes.length} keys · Edit timing, values and easing in Animation.</span>}
  </div>
}

function BezierPathField({
  clip,
  effect,
  playheadFrame,
  locked,
}: {
  clip: Clip
  effect: EffectDescriptor
  playheadFrame: number
  locked: boolean
}) {
  const value = String(effect.params.path)
  const project = useDocumentStore((state) => state.project)
  const editing = useRef<{ project: typeof project; generation: number; frame: number } | null>(null)
  const [draft, setDraft] = useState(value)
  useEffect(() => { editing.current = null; setDraft(value) }, [value, project, playheadFrame])
  const [error, setError] = useState('')
  const commit = (): void => {
    const started = editing.current; editing.current = null
    if (!started || draft === value) return
    const current = useDocumentStore.getState()
    if (current.project !== started.project || current.projectGeneration !== started.generation || useTransportStore.getState().playheadFrame !== started.frame) {
      setDraft(value); return
    }
    const failure = commitMaskParams({ sequenceId: useDocumentStore.getState().activeSequenceId, clipId: clip.id, effectId: effect.id }, { path: draft })
    setError(failure ?? '')
    if (failure) setDraft(value)
  }
  return (
    <label className="inspector-field inspector-field-wide">
      <span className="inspector-field-label">Bezier path (normalized M/C/Z)</span>
      <textarea
        value={draft}
        disabled={locked}
        rows={4}
        data-testid={`inspector-effect-mask-path-${effect.id}`}
        onChange={(event) => {
          const state = useDocumentStore.getState()
          editing.current ??= { project: state.project, generation: state.projectGeneration, frame: playheadFrame }
          setDraft(event.target.value)
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            editing.current = null
            setDraft(value)
            event.currentTarget.blur()
          }
        }}
      />
      {error && <span role="alert">{error}</span>}
    </label>
  )
}

function MaskFields({
  clip,
  effect,
  playheadFrame,
  locked,
}: {
  clip: Clip
  effect: EffectDescriptor
  playheadFrame: number
  locked: boolean
}) {
  const parameters = ['x', 'y', 'width', 'height', 'feather'] as const
  return (
    <div className="inspector-effect-params">
      <MaskEditorToggle clipId={clip.id} effectId={effect.id} />
      <label className="inspector-field">
        <span className="inspector-field-label">Mask shape</span>
        <select
          value={String(effect.params.shape)}
          disabled={locked}
          data-testid={`inspector-effect-mask-shape-${effect.id}`}
          onChange={(event) => updateAtFrame(
            clip,
            effect,
            playheadFrame,
            { shape: event.target.value as MaskShape },
          )}
        >
          <option value="rectangle">Rectangle</option>
          <option value="ellipse">Ellipse</option>
          <option value="bezier">Bezier</option>
        </select>
      </label>
      {parameters.map((parameter) => {
        const spec = effectAnimationParameterSpec(effect, parameter) ?? MASK_LIMITS[parameter]
        const numericValue = Number(effect.params[parameter])
        return (
          <div key={parameter} className="inspector-effect-parameter">
            <NumericField
              label={spec.label}
              value={Number.isFinite(numericValue) ? numericValue : 0}
              min={spec.min}
              max={spec.max}
              step={spec.step}
              scale={100}
              disabled={locked || !Number.isFinite(numericValue)}
              testId={`inspector-effect-mask-${parameter}-${effect.id}`}
              onCommit={(value) => updateAtFrame(
                clip,
                effect,
                playheadFrame,
                { [parameter]: value },
              )}
            />
            {Number.isFinite(numericValue) && clip.text === undefined && (
              <EffectParameterAnimation
                clip={clip}
                effect={effect}
                parameter={parameter}
                spec={spec}
              />
            )}
          </div>
        )
      })}
      {toggle(
        'Invert mask',
        effect.params.invert === true,
        locked,
        `inspector-effect-mask-invert-${effect.id}`,
        (invert) => updateAtFrame(clip, effect, playheadFrame, { invert }),
      )}
      {clip.text !== undefined && (
        <span className="inspector-note">
          Mask keyframes are available on visual media clips; text effect parameters stay static.
        </span>
      )}
      {effect.params.shape === 'bezier' && (
        <BezierPathField
          clip={clip}
          effect={effect}
          playheadFrame={playheadFrame}
          locked={locked}
        />
      )}
      <MaskPathAnimation clip={clip} effect={effect} playheadFrame={playheadFrame} locked={locked} />
    </div>
  )
}

function ChromaKeyFields({
  clip,
  effect,
  playheadFrame,
  locked,
}: {
  clip: Clip
  effect: EffectDescriptor
  playheadFrame: number
  locked: boolean
}) {
  return (
    <div className="inspector-effect-params">
      <label className="inspector-field">
        <span className="inspector-field-label">Key color</span>
        <input
          type="color"
          value={String(effect.params.color)}
          disabled={locked}
          data-testid={`inspector-effect-key-color-${effect.id}`}
          onChange={(event) => updateAtFrame(
            clip,
            effect,
            playheadFrame,
            { color: event.target.value },
          )}
        />
      </label>
      {(['tolerance', 'softness', 'spill'] as const).map((parameter) => {
        const spec = CHROMA_KEY_LIMITS[parameter]
        return (
          <NumericField
            key={parameter}
            label={spec.label}
            value={Number(effect.params[parameter])}
            min={spec.min}
            max={spec.max}
            step={spec.step}
            scale={100}
            disabled={locked}
            testId={`inspector-effect-key-${parameter}-${effect.id}`}
            onCommit={(value) => updateAtFrame(
              clip,
              effect,
              playheadFrame,
              { [parameter]: value },
            )}
          />
        )
      })}
    </div>
  )
}

function ColorFields({
  clip,
  effect,
  playheadFrame,
  locked,
}: {
  clip: Clip
  effect: EffectDescriptor
  playheadFrame: number
  locked: boolean
}) {
  const entries = [
    ['exposure', 'Exposure (stops)', 1],
    ['contrast', 'Contrast (%)', 100],
    ['saturation', 'Saturation (%)', 100],
    ['temperature', 'Temperature (%)', 100],
    ['tint', 'Tint (%)', 100],
  ] as const
  return (
    <div className="inspector-effect-params">
      {entries.map(([parameter, label, scale]) => {
        const limit = COLOR_ADJUST_LIMITS[parameter]
        return (
          <NumericField
            key={parameter}
            label={label}
            value={Number(effect.params[parameter] ?? 0)}
            min={limit.min}
            max={limit.max}
            step={limit.step}
            scale={scale}
            disabled={locked}
            testId={`inspector-effect-${parameter}-${effect.id}`}
            onCommit={(value) => updateAtFrame(
              clip,
              effect,
              playheadFrame,
              { [parameter]: value },
            )}
          />
        )
      })}
    </div>
  )
}


function SpatialFields({ clip, effect, playheadFrame, locked }: { clip: Clip; effect: EffectDescriptor; playheadFrame: number; locked: boolean }) {
  const kind = spatialEffectKind(effect.type)
  if (!kind || effect.version !== 1) return null
  const params = spatialEffectParams(kind, effect.params)
  return <div className="inspector-effect-params">
    {Object.entries(SPATIAL_EFFECT_PARAMETERS[kind]).map(([parameter, spec]) => <div key={parameter} className="inspector-effect-parameter">
      <NumericField label={spec.label} value={Number(params[parameter])} min={spec.min} max={spec.max} step={spec.step}
        disabled={locked} testId={`inspector-effect-${kind}-${parameter}-${effect.id}`}
        onCommit={(value) => updateAtFrame(clip, effect, playheadFrame, { [parameter]: value })} />
      {clip.text === undefined && <EffectParameterAnimation clip={clip} effect={effect} parameter={parameter} spec={spec} />}
    </div>)}
    {(kind === 'drop-shadow' || kind === 'outline') && <label className="inspector-field"><span className="inspector-field-label">Effect color</span>
      <input type="color" value={String(params.color)} disabled={locked} onChange={(event) => updateAtFrame(clip, effect, playheadFrame, { color: event.target.value })} />
    </label>}
  </div>
}

export default function EffectStackInspector({
  doc,
  clip,
  locked,
  playheadFrame,
}: {
  doc: TimelineDoc
  clip: Clip
  locked: boolean
  playheadFrame: number
}) {
  const effectStatuses = usePreviewStatusStore((state) => state.effectStatuses)
  const [effectSelection, setEffectSelection] = useState<{ clipId: string; ids: string[] }>({ clipId: clip.id, ids: [] })
  const selectedIds = effectSelection.clipId === clip.id
    ? effectSelection.ids.filter((id) => clip.effects.some((effect) => effect.id === id))
    : []
  // Each probe walks every effect in the document. `clip` is a fresh
  // playhead-resolved copy on every render, but the resolver keeps its effects
  // array unless an animated effect value changes, so key on that array.
  const effects = clip.effects
  const limits = useMemo(() => ({
    color: effectAppendBudgetError(doc, { effects }, createColorAdjustEffect('__effect-budget-color__')),
    chroma: effectAppendBudgetError(doc, { effects }, createChromaKeyEffect('__effect-budget-chroma__')),
    mask: effectAppendBudgetError(doc, { effects }, createMaskEffect('__effect-budget-mask__', 'rectangle')),
  }), [doc, effects])
  const addBudgetReasonBaseId = useId()
  const addBudgetReasons = [...new Set(
    [limits.color, limits.chroma, limits.mask]
      .filter((reason): reason is string => reason !== null),
  )]
  const addBudgetReasonId = (reason: string | null): string | undefined => {
    if (reason === null) return undefined
    const index = addBudgetReasons.indexOf(reason)
    return index < 0 ? undefined : `${addBudgetReasonBaseId}-${index}`
  }
  const store = useDocumentStore.getState
  const add = (effect: EffectDescriptor): void => store().addEffect(clip.id, effect)
  const newId = (): string => `fx_${crypto.randomUUID()}`

  return (
    <section className="inspector-section inspector-effects" aria-labelledby="inspector-effects-heading">
      <div className="inspector-section-bar">
        <h3 id="inspector-effects-heading">Effect stack</h3>
        <div className="inspector-effect-actions">
          <EffectBrowser clipId={clip.id} hasEffects={clip.effects.length > 0} />
          <button type="button" disabled={!clip.effects.length} onClick={() => copyClipEffectStack(clip.id)}>Copy stack</button>
          <button type="button" disabled={!selectedIds.length} onClick={() => copyClipAttributes(clip.id, selectedIds)}>Copy selected effects</button>
        </div>
        <div className="inspector-effect-actions" aria-label="Add effect">
          <button type="button" className="inspector-effect-add" disabled={locked || limits.color !== null} aria-describedby={addBudgetReasonId(limits.color)} onClick={() => add(createColorAdjustEffect(newId()))}>Add color</button>
          <button type="button" className="inspector-effect-add" disabled={locked || limits.chroma !== null} aria-describedby={addBudgetReasonId(limits.chroma)} onClick={() => add(createChromaKeyEffect(newId()))}>Add chroma key</button>
          <button type="button" className="inspector-effect-add" disabled={locked || limits.mask !== null} aria-describedby={addBudgetReasonId(limits.mask)} onClick={() => add(createMaskEffect(newId(), 'rectangle'))}>Add rectangle mask</button>
          <button type="button" className="inspector-effect-add" disabled={locked || limits.mask !== null} aria-describedby={addBudgetReasonId(limits.mask)} onClick={() => add(createMaskEffect(newId(), 'ellipse'))}>Add ellipse mask</button>
          <button type="button" className="inspector-effect-add" disabled={locked || limits.mask !== null} aria-describedby={addBudgetReasonId(limits.mask)} onClick={() => add(createMaskEffect(newId(), 'bezier'))}>Add Bezier mask</button>
        </div>
      </div>
      <ColorGradingAdd target={{ kind: 'clip', sequenceId: doc.id, clipId: clip.id }} disabled={locked} />
      <span className="inspector-note">
        Effects run from top to bottom in project space after transform and crop, then before opacity and compositing.
      </span>
      <span className="inspector-note">
        Mask positions and sizes are normalized to the project canvas; off-canvas geometry is clipped. Feather is a fraction of the shorter project edge.
      </span>
      <span className="inspector-note">
        Status describes Program Monitor preview. Export probes its own render context separately.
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
      {clip.effects.length === 0
        ? <span className="inspector-effect-empty">No effects on this clip.</span>
        : (
            <ol className="inspector-effect-list" aria-label="Ordered clip effects">
              {clip.effects.map((effect, index) => {
                const resolution = effectStatuses.get(effect.id) ?? {
                  label: effectRegistration(effect.type)?.label ?? effect.type,
                  status: 'unsupported' as const,
                  detail: PENDING_PREVIEW_EFFECT_DETAIL,
                }
                const editableColor = effect.type === COLOR_ADJUST_EFFECT_TYPE
                  && effect.version === COLOR_ADJUST_EFFECT_VERSION
                const editableMask = effect.type === MASK_EFFECT_TYPE
                  && effect.version === MASK_EFFECT_VERSION
                const editableChroma = effect.type === CHROMA_KEY_EFFECT_TYPE
                  && effect.version === CHROMA_KEY_EFFECT_VERSION
                const resettable = effectRegistration(effect.type)?.version === effect.version
                return (
                  <li className="inspector-effect-card" key={effect.id}>
                    <label className="attribute-option"><input type="checkbox"
                      aria-label={`Select effect ${index + 1}: ${resolution.label}`}
                      checked={selectedIds.includes(effect.id)}
                      onChange={(event) => setEffectSelection({ clipId: clip.id,
                        ids: event.target.checked ? [...selectedIds, effect.id] : selectedIds.filter((id) => id !== effect.id),
                      })} /> Select for copy</label>
                    <div className="inspector-effect-card-heading">
                      <span><strong>{resolution.label}</strong><small>{index + 1} of {clip.effects.length}</small></span>
                      <span className={`inspector-effect-status is-${resolution.status}`} aria-label={`Effect status: ${resolution.status}`}>{resolution.status}</span>
                    </div>
                    {toggle(
                      effect.enabled ? 'Enabled' : 'Bypassed',
                      effect.enabled,
                      locked,
                      `inspector-effect-enabled-${effect.id}`,
                      (enabled) => store().setEffectEnabled(clip.id, effect.id, enabled),
                    )}
                    <ColorGradingFields
                      target={{ kind: 'clip', sequenceId: doc.id, clipId: clip.id }}
                      effect={effect}
                      disabled={locked}
                      animation={clip.text === undefined ? (parameter) => (
                        <ColorGradingAnimation
                          target={{ kind: 'clip', sequenceId: doc.id, clipId: clip.id }}
                          effect={effect}
                          parameter={parameter}
                        />
                      ) : undefined}
                    />
                    <SpatialFields clip={clip} effect={effect} playheadFrame={playheadFrame} locked={locked} />
                    {editableColor && <ColorFields clip={clip} effect={effect} playheadFrame={playheadFrame} locked={locked} />}
                    {editableMask && <MaskFields clip={clip} effect={effect} playheadFrame={playheadFrame} locked={locked} />}
                    {editableChroma && <ChromaKeyFields clip={clip} effect={effect} playheadFrame={playheadFrame} locked={locked} />}
                    <span className="inspector-note">{resolution.detail}</span>
                    <div className="inspector-effect-actions" aria-label={`${resolution.label} actions`}>
                      <button type="button" disabled={locked || index === 0} aria-label={`Move ${resolution.label} up`} onClick={() => store().reorderEffect(clip.id, effect.id, index - 1)}>Move up</button>
                      <button type="button" disabled={locked || index === clip.effects.length - 1} aria-label={`Move ${resolution.label} down`} onClick={() => store().reorderEffect(clip.id, effect.id, index + 1)}>Move down</button>
                      <button type="button" disabled={locked || !resettable} aria-label={`Reset ${resolution.label}`} onClick={() => store().resetEffect(clip.id, effect.id)}>Reset</button>
                      <button type="button" disabled={locked} aria-label={`Remove ${resolution.label}`} onClick={() => store().removeEffect(clip.id, effect.id)}>Remove</button>
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
    </section>
  )
}
