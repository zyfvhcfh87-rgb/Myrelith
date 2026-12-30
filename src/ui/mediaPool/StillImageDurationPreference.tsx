import { useEffect, useState } from 'react'
import {
  isValidStillImageDurationMicroseconds,
  STILL_IMAGE_DURATION_PREFERENCE_LIMITS,
} from '../../domain/staticImage'
import { usePreferencesStore } from '../../state/preferencesStore'

function formatPreferenceSeconds(durationMicroseconds: number): string {
  return String(durationMicroseconds / 1_000_000)
}

export function StillImageDurationPreference() {
  const durationMicroseconds = usePreferencesStore(
    (state) => state.defaultStillImageDurationMicroseconds,
  )
  const setDurationMicroseconds = usePreferencesStore(
    (state) => state.setDefaultStillImageDurationMicroseconds,
  )
  const [draft, setDraft] = useState(
    () => formatPreferenceSeconds(durationMicroseconds),
  )

  useEffect(() => {
    setDraft(formatPreferenceSeconds(durationMicroseconds))
  }, [durationMicroseconds])

  const restore = (): void => {
    setDraft(formatPreferenceSeconds(durationMicroseconds))
  }
  const commit = (): void => {
    const seconds = Number(draft)
    const nextMicroseconds = Math.round(seconds * 1_000_000)
    if (!isValidStillImageDurationMicroseconds(nextMicroseconds)) {
      restore()
      return
    }
    setDurationMicroseconds(nextMicroseconds)
    setDraft(formatPreferenceSeconds(nextMicroseconds))
  }

  return (
    <label
      className="media-still-duration"
      title="Default still-image duration. Future imports only."
    >
      <span className="media-still-duration-label">Stills</span>
      <span className="media-still-duration-input">
        <input
          aria-label="Default still-image duration"
          aria-describedby="media-still-duration-help"
          type="number"
          min={STILL_IMAGE_DURATION_PREFERENCE_LIMITS.minMicroseconds / 1_000_000}
          max={STILL_IMAGE_DURATION_PREFERENCE_LIMITS.maxMicroseconds / 1_000_000}
          step="0.1"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
              event.currentTarget.blur()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              restore()
            }
          }}
        />
        <span aria-hidden="true">s</span>
      </span>
      <span id="media-still-duration-help" className="media-pool-sr-only">
        Future imports only
      </span>
    </label>
  )
}
