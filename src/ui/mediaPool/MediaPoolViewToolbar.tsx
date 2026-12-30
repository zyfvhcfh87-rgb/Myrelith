import { List, Rows, SortAscending, SortDescending, SquaresFour } from '@phosphor-icons/react'
import type {
  MediaPoolSortField,
  MediaPoolThumbnailSize,
  MediaPoolViewPreference,
} from '../../state/preferencesStore'

const MEDIA_POOL_VIEW_OPTIONS = [
  { viewMode: 'thumbnail', label: 'Thumbnail grid', Icon: SquaresFour },
  { viewMode: 'details', label: 'Details', Icon: Rows },
  { viewMode: 'compact-list', label: 'Compact list', Icon: List },
] as const

const MEDIA_POOL_SIZE_OPTIONS: readonly {
  readonly value: MediaPoolThumbnailSize
  readonly label: string
}[] = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' },
]

const MEDIA_POOL_SORT_OPTIONS: readonly {
  readonly value: MediaPoolSortField
  readonly label: string
}[] = [
  { value: 'project-order', label: 'Project order' },
  { value: 'name', label: 'Name' },
  { value: 'kind', label: 'Kind' },
  { value: 'duration', label: 'Duration' },
  { value: 'last-modified', label: 'Last modified' },
  { value: 'size', label: 'Size' },
]

export function MediaPoolViewToolbar({
  preference,
  onChange,
}: {
  readonly preference: MediaPoolViewPreference
  readonly onChange: (next: MediaPoolViewPreference) => void
}) {
  const compact = preference.viewMode === 'compact-list'
  const ascending = preference.sortDirection === 'ascending'
  return (
    <div className="media-pool-view-toolbar" role="group" aria-label="View and sort">
      <div
        className="media-pool-view-modes"
        role="radiogroup"
        aria-label="Media Pool view"
      >
        {MEDIA_POOL_VIEW_OPTIONS.map(({ viewMode, label, Icon }) => {
          const selected = preference.viewMode === viewMode
          return (
            <button
              key={viewMode}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={label}
              title={label}
              className="media-pool-view-button"
              data-selected={selected ? 'true' : undefined}
              onClick={() => {
                if (!selected) onChange({ ...preference, viewMode })
              }}
            >
              <Icon aria-hidden="true" size={14} weight={selected ? 'bold' : 'regular'} />
            </button>
          )
        })}
      </div>
      <label className="media-pool-view-select">
        <span className="media-pool-sr-only">Thumbnail size</span>
        <select
          value={preference.thumbnailSize}
          disabled={compact}
          aria-disabled={compact}
          aria-label="Thumbnail size"
          onChange={(event) => onChange({
            ...preference,
            thumbnailSize: event.target.value as MediaPoolThumbnailSize,
          })}
        >
          {MEDIA_POOL_SIZE_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <label className="media-pool-view-select">
        <span className="media-pool-sr-only">Sort</span>
        <select
          value={preference.sortField}
          aria-label="Sort media"
          onChange={(event) => onChange({
            ...preference,
            sortField: event.target.value as MediaPoolSortField,
          })}
        >
          {MEDIA_POOL_SORT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="media-pool-view-button"
        aria-label={ascending ? 'Sort ascending' : 'Sort descending'}
        aria-pressed={!ascending}
        title={ascending ? 'Ascending' : 'Descending'}
        onClick={() => onChange({
          ...preference,
          sortDirection: ascending ? 'descending' : 'ascending',
        })}
      >
        {ascending
          ? <SortAscending aria-hidden="true" size={14} weight="bold" />
          : <SortDescending aria-hidden="true" size={14} weight="bold" />}
      </button>
    </div>
  )
}
