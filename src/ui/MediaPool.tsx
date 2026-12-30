/**
 * Durable media catalog plus connected/offline source controls.
 *
 * Rows come from portable descriptors so a missing local file remains visible
 * and actionable. Files, handles, and analysis work stay behind app-layer
 * controller facades; the component reads serializable store projections only.
 */

import type { CSSProperties } from 'react'
import { UploadSimple } from '@phosphor-icons/react'
import {
  acceptPartialMediaImport,
  chooseMediaForImport,
  importMediaFiles,
} from '../app/mediaImportController'
import { MEDIA_FILE_INPUT_ACCEPT } from '../app/localMediaHandles'
import { chooseActiveMediaFolder, connectActiveMediaFolderFiles } from '../app/projectController'
import type { MediaPoolKindFilter, MediaPoolStatusFilter } from './mediaPoolModel'
import MediaImportDialog from './MediaImportDialog'
import MediaCollectionsPanel from './MediaCollectionsPanel'
import MediaRelinkDialog from './MediaRelinkDialog'
import { ProxyStorageSummary } from './ProxyControls'
import { localAccessChoiceDescription, localAccessChoiceLabel } from './localAccessCopy'
import { openSourceAsset } from '../app/sourceMonitorController'
import { StillImageDurationPreference } from './mediaPool/StillImageDurationPreference'
import { PartialTrackImportDialog } from './mediaPool/PartialTrackImportDialog'
import { MediaRelinkStatus } from './mediaPool/MediaRelinkStatus'
import { MediaPoolViewToolbar } from './mediaPool/MediaPoolViewToolbar'
import { MediaPoolItemCard } from './mediaPool/MediaPoolItemCard'
import { useMediaPoolState } from './mediaPool/useMediaPoolState'

export default function MediaPool() {
  const {
    documentFrameRate, busy, handlePickerAvailable, folderPickerAvailable, searchQuery,
    setSearchQuery, kindFilter, setKindFilter, statusFilter, setStatusFilter,
    selectedCollectionId, setSelectedCollectionId, setSelectedAssetId, dropReady,
    expandedItemId, mediaPoolView, setMediaPoolView, itemModels, selectedCollection,
    collectionItemCount, filteredItems, sortedItems, showThumbnails, virtualizer,
    filteredIndexById, rowKeyByItemId, effectiveSelectedAssetId, activeRowId, offlineCount,
    filtersActive, filterPending, validPartialReview, selectItem, toggleItemDetails,
    openPartialReview, closePartialReview, handleListKeyDown, handleCollectionHistoryKeyDown,
    handleFileDragOver, handleFileDragLeave, handleFileDrop,
  } = useMediaPoolState()

  return (
    <div
      className={`media-pool${dropReady ? ' drop-target' : ''}`}
      data-drop-target={dropReady ? 'true' : undefined}
      onKeyDown={handleCollectionHistoryKeyDown}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
      onDrop={handleFileDrop}
    >
      <div className="media-pool-header">
        <div className="media-pool-header-main">
          <h2 className="media-pool-title">Media</h2>
          <div className="media-pool-actions">
            {folderPickerAvailable && offlineCount > 0 ? (
              <button
                className="media-folder-relink"
                type="button"
                disabled={busy}
                onClick={() => void chooseActiveMediaFolder()}
              >
                {localAccessChoiceLabel('Relink folder', 'remember')}
              </button>
            ) : null}
            {offlineCount > 0 ? (
              <label
                className={folderPickerAvailable
                  ? 'media-folder-relink media-folder-relink-once'
                  : 'media-folder-relink'}
                title={folderPickerAvailable
                  ? localAccessChoiceDescription('once')
                  : undefined}
              >
                {folderPickerAvailable
                  ? localAccessChoiceLabel('Relink folder', 'once')
                  : 'Relink folder'}
                <input
                  className="media-import-input"
                  aria-label={folderPickerAvailable
                    ? 'Relink a media folder once'
                    : 'Relink a media folder'}
                  type="file"
                  accept={MEDIA_FILE_INPUT_ACCEPT}
                  multiple
                  disabled={busy}
                  ref={(input) => input?.setAttribute('webkitdirectory', '')}
                  onChange={(event) => {
                    const files = [...(event.target.files ?? [])]
                    event.target.value = ''
                    if (files.length > 0) void connectActiveMediaFolderFiles(files)
                  }}
                />
              </label>
            ) : null}
            {handlePickerAvailable ? (
              <button
                className="media-import"
                type="button"
                aria-describedby="media-access-explanation"
                title="Choose media and keep access for later sessions"
                disabled={busy}
                onClick={() => void chooseMediaForImport()}
              >
                <UploadSimple aria-hidden="true" size={14} weight="bold" />
                <span>Import</span>
              </button>
            ) : (
              <label className="media-import">
                <UploadSimple aria-hidden="true" size={14} weight="bold" />
                <span>Import</span>
                <input
                  className="media-import-input"
                  aria-label="Import media"
                  type="file"
                  accept={MEDIA_FILE_INPUT_ACCEPT}
                  multiple
                  disabled={busy}
                  onChange={(event) => {
                    const files = [...(event.target.files ?? [])]
                    event.target.value = ''
                    if (files.length > 0) void importMediaFiles(files)
                  }}
                />
              </label>
            )}
          </div>
        </div>
        {handlePickerAvailable ? (
          <p id="media-access-explanation" className="media-pool-sr-only">
            Import stores a browser-only file permission and its label.
            Myrelith never copies or uploads the file.
          </p>
        ) : null}
        <div className="media-pool-filters" role="search" aria-label="Filter media">
          <label className="media-pool-search">
            <span className="media-pool-sr-only">Search</span>
            <input
              type="search"
              value={searchQuery}
              placeholder="Search"
              aria-controls="media-pool-list"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </label>
          <label className="media-pool-filter">
            <span className="media-pool-sr-only">Type</span>
            <select
              value={kindFilter}
              aria-controls="media-pool-list"
              onChange={(event) => setKindFilter(
                event.target.value as MediaPoolKindFilter,
              )}
            >
              <option value="all">All types</option>
              <option value="video">Video</option>
              <option value="audio">Audio</option>
              <option value="image">Still images</option>
            </select>
          </label>
          <label className="media-pool-filter">
            <span className="media-pool-sr-only">Status</span>
            <select
              value={statusFilter}
              aria-controls="media-pool-list"
              onChange={(event) => setStatusFilter(
                event.target.value as MediaPoolStatusFilter,
              )}
            >
              <option value="all">All statuses</option>
              <option value="ready">Ready media</option>
              <option value="offline">Offline media</option>
              <option value="checking">Checking media</option>
              <option value="limited">Limited media</option>
              <option value="unsupported">Unsupported media</option>
              <option value="error">Media errors</option>
            </select>
          </label>
          {filtersActive ? (
            <button
              className="media-pool-clear-filters"
              type="button"
              onClick={() => {
                setSearchQuery('')
                setKindFilter('all')
                setStatusFilter('all')
              }}
            >
              Clear
            </button>
          ) : null}
          <span
            className="media-pool-filter-status"
            aria-live="polite"
          >
            {filterPending
              ? 'Filtering…'
              : `${filteredItems.length} of ${collectionItemCount}`}
          </span>
        </div>
        <div className="media-pool-header-tools">
          <MediaPoolViewToolbar
            preference={mediaPoolView}
            onChange={setMediaPoolView}
          />
        </div>
        <div className="media-pool-header-meta">
          <ProxyStorageSummary />
          <StillImageDurationPreference />
        </div>
      </div>

      <MediaCollectionsPanel
        selectedCollectionId={selectedCollectionId}
        onSelectCollection={setSelectedCollectionId}
      />

      <MediaRelinkStatus />

      <ul
        ref={virtualizer.listRef}
        id="media-pool-list"
        className="media-list"
        role="grid"
        aria-label="Media assets"
        aria-busy={filterPending}
        aria-activedescendant={activeRowId}
        aria-describedby="media-pool-keyboard-help"
        data-view={mediaPoolView.viewMode}
        data-size={mediaPoolView.thumbnailSize}
        tabIndex={0}
        style={{
          '--media-pool-columns': virtualizer.columnCount,
        } as CSSProperties}
        onFocus={() => {
          if (!effectiveSelectedAssetId) return
          const rowIndex = virtualizer.rowIndexByItemId.get(
            effectiveSelectedAssetId,
          )
          if (rowIndex !== undefined) virtualizer.ensureRowVisible(rowIndex)
        }}
        onKeyDown={handleListKeyDown}
      >
        {virtualizer.virtualWindow.topSpacerHeight > 0 ? (
          <li
            className="media-list-spacer"
            aria-hidden="true"
            style={{ height: virtualizer.virtualWindow.topSpacerHeight }}
          />
        ) : null}
        {virtualizer.renderedItemIds.map((id) => {
          const position = filteredIndexById.get(id)
          const rowKey = rowKeyByItemId.get(id)
          const item = position === undefined ? undefined : sortedItems[position]
          if (position === undefined || !rowKey || !item) return null
          return (
            <MediaPoolItemCard
              key={id}
              id={id}
              kind={item.kind}
              rowId={`media-pool-row-${position}`}
              rowKey={rowKey}
              position={position + 1}
              itemCount={sortedItems.length}
              selected={effectiveSelectedAssetId === id}
              projectRate={documentFrameRate}
              busy={busy}
              handlePickerAvailable={handlePickerAvailable}
              showThumbnail={showThumbnails}
              attention={item.expanded}
              detailsOpen={expandedItemId === id}
              onSelect={selectItem}
              onOpen={openSourceAsset}
              onContextSelect={setSelectedAssetId}
              onToggleDetails={toggleItemDetails}
              onReviewPartial={openPartialReview}
            />
          )
        })}
        {virtualizer.virtualWindow.bottomSpacerHeight > 0 ? (
          <li
            className="media-list-spacer"
            aria-hidden="true"
            style={{ height: virtualizer.virtualWindow.bottomSpacerHeight }}
          />
        ) : null}
      </ul>
      {itemModels.length === 0 ? (
        <p className="media-empty">
          no media yet — import video, audio, or a still image
        </p>
      ) : selectedCollection && collectionItemCount === 0 ? (
        <p className="media-empty" role="status">
          This collection is empty. Drag media to its tab or use Organize.
        </p>
      ) : filteredItems.length === 0 && !filterPending ? (
        <div className="media-empty" role="status">
          <p>No media matches these filters.</p>
          <button
            type="button"
            className="media-pool-clear-empty"
            onClick={() => {
              setSearchQuery('')
              setKindFilter('all')
              setStatusFilter('all')
            }}
          >
            Clear filters
          </button>
        </div>
      ) : null}
      <span id="media-pool-keyboard-help" className="media-pool-sr-only">
        Use arrow keys, Home, End, Page Up, and Page Down to move the Media Pool selection. Tab moves into that row's relink, collection, proxy, and remove actions.
      </span>
      <span className="media-pool-sr-only" aria-live="polite">
        {effectiveSelectedAssetId
          ? `Selected ${sortedItems[filteredIndexById.get(effectiveSelectedAssetId) ?? -1]?.fileName ?? 'media'}`
          : 'No media selected'}
      </span>
      {itemModels.length > 0 && (
        <div className="media-count">
          {selectedCollection ? `${selectedCollection.name}: ` : ''}
          {filteredItems.length === collectionItemCount
            ? `${collectionItemCount} ${collectionItemCount === 1 ? 'item' : 'items'}`
            : `${filteredItems.length} of ${collectionItemCount} items`}
        </div>
      )}
      <MediaImportDialog />
      <MediaRelinkDialog />
      {validPartialReview ? (
        <PartialTrackImportDialog
          item={validPartialReview.item}
          selection={validPartialReview.review.selection}
          busy={busy}
          onCancel={() => closePartialReview(true)}
          onConfirm={() => {
            const { itemId, selection } = validPartialReview.review
            closePartialReview(false)
            void acceptPartialMediaImport(itemId, selection)
          }}
        />
      ) : null}
    </div>
  )
}
