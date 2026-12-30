import { requestAlert } from '../../app/confirmDialogController'
import { memo } from 'react'
import { FileVideo, ImageSquare, Waveform, X } from '@phosphor-icons/react'
import { removeMediaCompatibility, retryMediaCompatibility } from '../../app/mediaImportController'
import { MEDIA_FILE_INPUT_ACCEPT } from '../../app/localMediaHandles'
import { chooseActiveAssetMedia, connectActiveAssetMedia } from '../../app/projectController'
import { compatibilityAllowsTimelineUse, MEDIA_OFFLINE_STATUS } from '../../domain/mediaCompatibility'
import type { FrameRate, PartialTrackImportSelection } from '../../domain/schema'
import { useDocumentStore } from '../../state/documentStore'
import { useMediaStore } from '../../state/mediaStore'
import { clearMediaPlacementPreview } from '../../app/mediaPlacementController'
import { ASSET_DRAG_TYPE, assetKindDragType, beginAssetDrag, endAssetDrag } from '../dnd'
import type { MediaPoolKind } from '../mediaPoolModel'
import { MediaCollectionMembership } from '../MediaCollectionsPanel'
import { ProxyControls } from '../ProxyControls'
import { localAccessChoiceLabel } from '../localAccessCopy'
import {
  mediaAssetRemovalDisabledReason,
  removeMediaAssetFromProject,
} from '../../app/mediaAssetActions'
import { editorContextMenuIdentity } from '../../app/editorContextMenuCommands'
import { openEditorContextMenuFromEvent, useEditorContextMenu } from '../editorContextMenuController'
import { formatAssetMetadata, formatSelectedFile } from './mediaPoolFormatting'
import { CompatibilityDiagnostics } from './CompatibilityDiagnostics'
import { mediaPoolItemContextActions } from './mediaPoolItemContextActions'

interface MediaPoolItemCardProps {
  readonly id: string
  readonly kind: MediaPoolKind
  readonly rowId: string
  readonly rowKey: string
  readonly position: number
  readonly itemCount: number
  readonly selected: boolean
  readonly projectRate: FrameRate
  readonly busy: boolean
  readonly handlePickerAvailable: boolean
  readonly showThumbnail: boolean
  readonly attention: boolean
  readonly detailsOpen: boolean
  readonly onSelect: (id: string) => void
  readonly onOpen: (id: string) => void
  readonly onContextSelect: (id: string) => void
  readonly onToggleDetails: (id: string) => void
  readonly onReviewPartial: (
    id: string,
    selection: PartialTrackImportSelection,
    trigger: HTMLButtonElement,
  ) => void
}

export const MediaPoolItemCard = memo(function MediaPoolItemCard({
  id,
  kind,
  rowId,
  rowKey,
  position,
  itemCount,
  selected,
  projectRate,
  busy,
  handlePickerAvailable,
  showThumbnail,
  attention,
  detailsOpen,
  onSelect,
  onOpen,
  onContextSelect,
  onToggleDetails,
  onReviewPartial,
}: MediaPoolItemCardProps) {
  const contextMenu = useEditorContextMenu()
  const descriptor = useMediaStore((state) => state.descriptors.get(id))
  const asset = useMediaStore((state) => state.assets.get(id))
  const visual = useMediaStore((state) => state.visuals.get(id))
  const compatibilityItem = useMediaStore(
    (state) => state.compatibility.get(id),
  )
  const fileName = descriptor?.fileName ?? compatibilityItem?.fileName
  if (!fileName) return null

  const connected = asset !== undefined
  const filmstrip = connected ? visual?.filmstrip ?? null : null
  const thumbnailStyle = filmstrip
    ? {
        backgroundImage: `url("${filmstrip.url}")`,
        ...(asset?.kind === 'image'
          ? {
              backgroundSize: 'contain',
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
            }
          : {
              // Scale the strip so its first tile fills the thumbnail.
              backgroundSize: `${filmstrip.tiles * 100}% auto`,
            }),
      }
    : undefined
  const draggable = Boolean(
    asset
    && asset.durationFrames > 0
    && compatibilityAllowsTimelineUse(compatibilityItem),
  )
  const connection = connected
    ? 'online'
    : descriptor ? 'offline' : 'provisional'
  const metadata = descriptor
    ? formatAssetMetadata(descriptor, projectRate, compatibilityItem)
    : compatibilityItem
      ? formatSelectedFile(compatibilityItem)
      : ''

  return (
    <li
      id={rowId}
      role="row"
      aria-selected={selected}
      aria-posinset={position}
      aria-setsize={itemCount}
      aria-label={`${fileName}, ${connection}, ${metadata}`}
      className="media-item"
      data-media-id={id}
      data-kind={kind}
      data-media-virtual-row={rowKey}
      data-connection={connection}
      data-compatibility={compatibilityItem?.status}
      data-expanded={detailsOpen || attention ? 'true' : undefined}
      title={fileName}
      draggable={draggable}
      onClick={(event) => {
        const target = event.target
        if (
          target instanceof Element
          && target.closest('button, input, label, select, textarea, a')
        ) return
        onSelect(id)
      }}
      onDoubleClick={(event) => {
        const target = event.target
        if (
          target instanceof Element
          && target.closest('button, input, label, select, textarea, a')
        ) return
        event.preventDefault()
        onSelect(id)
        onOpen(id)
      }}
      onContextMenu={(event) => {
        const row = event.currentTarget
        if (openEditorContextMenuFromEvent(contextMenu, event, {
          target: {
            ...editorContextMenuIdentity(),
            kind: 'asset',
            assetId: id,
          },
          anchorElement: row,
          restoreFocusTo: row.closest<HTMLElement>('[role="grid"]'),
          uiActions: mediaPoolItemContextActions(row),
        })) onContextSelect(id)
      }}
      onDragStart={(event) => {
        const liveMedia = useMediaStore.getState()
        const liveAsset = liveMedia.assets.get(id)
        if (
          !liveAsset
          || liveAsset.durationFrames <= 0
          || !compatibilityAllowsTimelineUse(
            liveMedia.compatibility.get(id),
          )
        ) {
          event.preventDefault()
          return
        }
        event.dataTransfer.setData(ASSET_DRAG_TYPE, liveAsset.id)
        event.dataTransfer.setData(
          assetKindDragType(liveAsset.kind),
          liveAsset.kind,
        )
        event.dataTransfer.effectAllowed = 'copy'
        beginAssetDrag({
          assetId: liveAsset.id,
          kind: liveAsset.kind,
          durationFrames: liveAsset.durationFrames,
        })
      }}
      onDragEnd={() => {
        endAssetDrag()
        clearMediaPlacementPreview()
      }}
    >
      {showThumbnail ? (
        <div
          role="gridcell"
          className="media-thumbnail"
          data-testid={`media-thumbnail-${id}`}
          data-state={connected
            ? filmstrip ? 'ready' : 'placeholder'
            : descriptor ? 'offline' : compatibilityItem?.status}
          style={thumbnailStyle}
          aria-hidden="true"
        >
          {!filmstrip
            ? descriptor?.kind === 'image'
              ? <ImageSquare className="media-thumbnail-icon" aria-hidden="true" size={28} weight="regular" />
              : descriptor?.kind === 'audio'
                ? <Waveform className="media-thumbnail-icon" aria-hidden="true" size={28} weight="regular" />
                : <FileVideo className="media-thumbnail-icon" aria-hidden="true" size={28} weight="regular" />
            : null}
        </div>
      ) : null}

      <div role="gridcell" className="media-details">
        <span className="media-name">{fileName}</span>
        <span className="media-meta">{metadata}</span>
        {descriptor && connected ? (
          <span className="media-connection-badge" data-status="connected">
            Connected
          </span>
        ) : null}
        {descriptor && !connected ? (
          <div className="media-offline-actions">
            <span className="media-connection-badge" data-status="offline">
              {MEDIA_OFFLINE_STATUS}
            </span>
            {handlePickerAvailable ? (
              <button
                className="media-source-relink"
                type="button"
                aria-label={`Relink & remember ${fileName}`}
                title="Reconnect this source and remember access for future sessions"
                disabled={busy}
                onClick={() => void chooseActiveAssetMedia(id)}
              >
                {localAccessChoiceLabel('Relink', 'remember')}
              </button>
            ) : null}
            <label
              className={handlePickerAvailable
                ? 'media-source-relink media-source-relink-quick'
                : 'media-source-relink'}
              title={handlePickerAvailable
                ? 'Reconnect this source for this session without remembering access'
                : undefined}
            >
              {handlePickerAvailable
                ? localAccessChoiceLabel('Relink', 'once')
                : 'Relink'}
              <input
                className="media-import-input"
                aria-label={handlePickerAvailable
                  ? `Relink ${fileName} once`
                  : `Relink ${fileName}`}
                type="file"
                accept={MEDIA_FILE_INPUT_ACCEPT}
                disabled={busy}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void connectActiveAssetMedia(id, file)
                }}
              />
            </label>
          </div>
        ) : null}
        <button
          type="button"
          className="media-item-details-toggle"
          aria-expanded={detailsOpen}
          aria-controls={`media-pool-item-actions-${id}`}
          aria-label={`Details and actions for ${fileName}`}
          onClick={() => onToggleDetails(id)}
        >
          Details and actions
        </button>
        {detailsOpen ? (
          <div
            id={`media-pool-item-actions-${id}`}
            className="media-item-actions"
          >
            {descriptor ? (
              <MediaCollectionMembership
                assetId={descriptor.id}
                fileName={descriptor.fileName}
              />
            ) : null}
            {descriptor?.kind === 'video' ? (
              <ProxyControls assetId={descriptor.id} fileName={descriptor.fileName} />
            ) : null}
          </div>
        ) : null}
      </div>

      <div role="gridcell" className="media-remove-cell">
        <button
          className="media-remove"
          type="button"
          draggable={false}
          aria-label={`Remove ${fileName}`}
          onDragStart={(event) => event.stopPropagation()}
          onClick={() => {
            if (!descriptor) {
              removeMediaCompatibility(id)
              return
            }
            const project = useDocumentStore.getState().project
            const reason = mediaAssetRemovalDisabledReason(project, id)
            if (reason) {
              void requestAlert({ title: 'Cannot remove media', message: reason })
              return
            }
            removeMediaAssetFromProject(project, id)
          }}
        >
          <X aria-hidden="true" size={14} weight="bold" />
        </button>
      </div>
      {compatibilityItem && (detailsOpen || attention) ? (
        <CompatibilityDiagnostics
          item={compatibilityItem}
          busy={busy}
          onReviewPartial={descriptor
            ? undefined
            : (selection, trigger) => onReviewPartial(
                id,
                selection,
                trigger,
              )}
          onRetry={descriptor
            ? undefined
            : () => void retryMediaCompatibility(id)}
        />
      ) : null}
    </li>
  )
})
