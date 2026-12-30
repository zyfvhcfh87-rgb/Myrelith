import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { canRememberImportedMedia } from '../../app/mediaImportController'
import { canChooseActiveMediaFolder } from '../../app/projectController'
import { setMediaVisualPoolViewport } from '../../app/mediaVisualsController'
import { partialTrackImportOption } from '../../domain/mediaCompatibility'
import type { PartialTrackImportSelection } from '../../domain/schema'
import { useDocumentStore } from '../../state/documentStore'
import { useMediaImportStore } from '../../state/mediaImportStore'
import { useMediaStore } from '../../state/mediaStore'
import { useProjectSessionStore } from '../../state/projectSessionStore'
import { usePreferencesStore } from '../../state/preferencesStore'
import { importDroppedMediaFiles } from '../../app/mediaPlacementController'
import { extractDroppedFiles, isFileDrag } from '../fileDrag'
import {
  buildMediaPoolItems,
  filterMediaPoolItems,
  mediaPoolShowsThumbnails,
  sortMediaPoolItems,
  type MediaPoolKindFilter,
  type MediaPoolRowLayout,
  type MediaPoolStatusFilter,
} from '../mediaPoolModel'
import { useMediaPoolVirtualizer } from '../useMediaPoolVirtualizer'
import { editorContextMenuIdentity } from '../../app/editorContextMenuCommands'
import { openSourceAsset, setSelectedPoolAssetId } from '../../app/sourceMonitorController'
import { useEditorContextMenu } from '../editorContextMenuController'
import type { PartialTrackImportReview } from './PartialTrackImportDialog'
import { mediaPoolItemContextActions } from './mediaPoolItemContextActions'

export function useMediaPoolState() {
  const contextMenu = useEditorContextMenu()
  const documentFrameRate = useDocumentStore((state) => state.doc.frameRate)
  const descriptors = useMediaStore((state) => state.descriptors)
  const assets = useMediaStore((state) => state.assets)
  const compatibility = useMediaStore((state) => state.compatibility)
  const collections = useMediaStore((state) => state.collections)
  const canUndoCollection = useMediaStore(
    (state) => state.collectionPast.length > 0,
  )
  const canRedoCollection = useMediaStore(
    (state) => state.collectionFuture.length > 0,
  )
  const undoCollectionEdit = useMediaStore(
    (state) => state.undoCollectionEdit,
  )
  const redoCollectionEdit = useMediaStore(
    (state) => state.redoCollectionEdit,
  )
  const importBusy = useMediaImportStore((state) => state.phase !== 'idle')
  const relinkPhase = useProjectSessionStore(
    (state) => state.activeMediaRelink.phase,
  )
  const relinkBusy = relinkPhase === 'scanning'
    || relinkPhase === 'awaiting-choice'
  const busy = importBusy || relinkBusy
  const handlePickerAvailable = canRememberImportedMedia()
  const folderPickerAvailable = canChooseActiveMediaFolder()
  const [searchQuery, setSearchQuery] = useState('')
  const [kindFilter, setKindFilter] = useState<MediaPoolKindFilter>('all')
  const [statusFilter, setStatusFilter] =
    useState<MediaPoolStatusFilter>('all')
  const [selectedCollectionId, setSelectedCollectionId] =
    useState<string | null>(null)
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null)
  const [partialReview, setPartialReview] =
    useState<PartialTrackImportReview | null>(null)
  const [dropReady, setDropReady] = useState(false)
  const partialReviewTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null)
  const mediaPoolView = usePreferencesStore((state) => state.mediaPoolView)
  const setMediaPoolView = usePreferencesStore((state) => state.setMediaPoolView)
  const deferredSearchQuery = useDeferredValue(searchQuery)
  const itemModels = useMemo(
    () => buildMediaPoolItems(descriptors, assets, compatibility),
    [assets, compatibility, descriptors],
  )
  const selectedCollection = useMemo(
    () => collections.find(
      (collection) => collection.id === selectedCollectionId,
    ) ?? null,
    [collections, selectedCollectionId],
  )
  const selectedCollectionMissing = selectedCollectionId !== null
    && selectedCollection === null
  const collectionAssetIds = useMemo(
    () => selectedCollection
      ? new Set(selectedCollection.assetIds)
      : null,
    [selectedCollection],
  )
  const collectionItemCount = useMemo(
    () => collectionAssetIds === null
      ? itemModels.length
      : itemModels.reduce(
          (count, item) => count + Number(collectionAssetIds.has(item.id)),
          0,
        ),
    [collectionAssetIds, itemModels],
  )
  const filteredItems = useMemo(
    () => filterMediaPoolItems(itemModels, {
      query: deferredSearchQuery,
      kind: kindFilter,
      status: statusFilter,
    }, collectionAssetIds),
    [
      collectionAssetIds,
      deferredSearchQuery,
      itemModels,
      kindFilter,
      statusFilter,
    ],
  )
  const sortedItems = useMemo(
    () => sortMediaPoolItems(
      filteredItems,
      mediaPoolView.sortField,
      mediaPoolView.sortDirection,
    ),
    [
      filteredItems,
      mediaPoolView.sortDirection,
      mediaPoolView.sortField,
    ],
  )
  const showThumbnails = mediaPoolShowsThumbnails(mediaPoolView.viewMode)
  const rowLayout = useMemo((): MediaPoolRowLayout => ({
    viewMode: mediaPoolView.viewMode,
    thumbnailSize: mediaPoolView.thumbnailSize,
    expandedItemId,
  }), [
    expandedItemId,
    mediaPoolView.thumbnailSize,
    mediaPoolView.viewMode,
  ])
  const virtualizer = useMediaPoolVirtualizer(sortedItems, rowLayout)
  const {
    ensureRowVisible,
    rowIndexByItemId,
    scrollToStart,
    visibleItemIds,
  } = virtualizer
  const filteredIndexById = useMemo(() => new Map(
    sortedItems.map((item, index) => [item.id, index] as const),
  ), [sortedItems])
  const rowKeyByItemId = useMemo(() => {
    const result = new Map<string, string>()
    for (const row of virtualizer.rows) {
      for (const id of row.itemIds) result.set(id, row.key)
    }
    return result
  }, [virtualizer.rows])
  const renderedItemIds = useMemo(
    () => new Set(virtualizer.renderedItemIds),
    [virtualizer.renderedItemIds],
  )
  const effectiveSelectedAssetId = selectedAssetId
    && filteredIndexById.has(selectedAssetId)
      ? selectedAssetId
      : sortedItems[0]?.id ?? null
  const activeRowId = effectiveSelectedAssetId
    && renderedItemIds.has(effectiveSelectedAssetId)
      ? `media-pool-row-${filteredIndexById.get(effectiveSelectedAssetId)}`
      : undefined

  useEffect(() => {
    setSelectedPoolAssetId(effectiveSelectedAssetId)
  }, [effectiveSelectedAssetId])
  const offlineCount = useMemo(() => {
    let count = 0
    for (const descriptor of descriptors.values()) {
      if (!assets.has(descriptor.id)) count++
    }
    return count
  }, [assets, descriptors])
  const filtersActive = searchQuery.length > 0
    || kindFilter !== 'all'
    || statusFilter !== 'all'
  const filterPending = searchQuery !== deferredSearchQuery
  useEffect(() => {
    setMediaVisualPoolViewport(showThumbnails ? visibleItemIds : [])
  }, [showThumbnails, visibleItemIds])

  useEffect(() => () => setMediaVisualPoolViewport([]), [])

  useEffect(() => {
    scrollToStart()
  }, [
    deferredSearchQuery,
    kindFilter,
    scrollToStart,
    selectedCollectionId,
    statusFilter,
  ])

  useEffect(() => {
    if (selectedCollectionMissing) setSelectedCollectionId(null)
  }, [selectedCollectionMissing])

  useEffect(() => {
    if (expandedItemId && !filteredIndexById.has(expandedItemId)) {
      setExpandedItemId(null)
    }
  }, [expandedItemId, filteredIndexById])

  useEffect(() => {
    if (!effectiveSelectedAssetId) return
    const rowIndex = rowIndexByItemId.get(effectiveSelectedAssetId)
    if (rowIndex !== undefined) ensureRowVisible(rowIndex)
  }, [
    effectiveSelectedAssetId,
    ensureRowVisible,
    mediaPoolView.sortDirection,
    mediaPoolView.sortField,
    mediaPoolView.thumbnailSize,
    mediaPoolView.viewMode,
    rowIndexByItemId,
  ])

  const partialReviewItem = partialReview
    ? compatibility.get(partialReview.itemId)
    : undefined
  const partialReviewIsValid = Boolean(partialReview
    && partialReviewItem?.status === 'limited'
    && partialTrackImportOption(partialReviewItem.report) === partialReview.selection
    && !descriptors.has(partialReview.itemId))
  const validPartialReview = partialReviewIsValid
    && partialReview
    && partialReviewItem
      ? { review: partialReview, item: partialReviewItem }
      : null

  const selectItem = useCallback((id: string): void => {
    setSelectedAssetId(id)
    requestAnimationFrame(() => {
      virtualizer.listRef.current?.focus({ preventScroll: true })
    })
  }, [virtualizer.listRef])

  const toggleItemDetails = useCallback((id: string): void => {
    setExpandedItemId((current) => current === id ? null : id)
    setSelectedAssetId(id)
  }, [])

  const openPartialReview = useCallback((
    id: string,
    selection: PartialTrackImportSelection,
    trigger: HTMLButtonElement,
  ): void => {
    partialReviewTriggerRef.current = trigger
    setPartialReview({ itemId: id, selection })
  }, [])

  const closePartialReview = useCallback((restoreFocus: boolean): void => {
    const trigger = partialReviewTriggerRef.current
    const reviewId = partialReview?.itemId ?? null
    partialReviewTriggerRef.current = null
    setPartialReview(null)
    if (restoreFocus) {
      requestAnimationFrame(() => {
        if (trigger?.isConnected) {
          trigger.focus()
          return
        }
        if (reviewId) {
          const rowIndex = virtualizer.rowIndexByItemId.get(reviewId)
          if (rowIndex !== undefined) virtualizer.ensureRowVisible(rowIndex)
          setSelectedAssetId(reviewId)
        }
        virtualizer.listRef.current?.focus({ preventScroll: true })
      })
    }
  }, [partialReview?.itemId, virtualizer])

  useEffect(() => {
    if (partialReview && !partialReviewIsValid) closePartialReview(true)
  }, [closePartialReview, partialReview, partialReviewIsValid])

  const handleListKeyDown = useCallback((
    event: ReactKeyboardEvent<HTMLUListElement>,
  ): void => {
    if (event.currentTarget !== event.target || sortedItems.length === 0) {
      return
    }
    const currentIndex = effectiveSelectedAssetId
      ? filteredIndexById.get(effectiveSelectedAssetId) ?? 0
      : 0
    if (
      event.key === 'ContextMenu'
      || (event.key === 'F10' && event.shiftKey)
    ) {
      const assetId = sortedItems[currentIndex]?.id
      const row = assetId
        ? [...event.currentTarget.querySelectorAll<HTMLElement>('[data-media-id]')]
          .find((candidate) => candidate.dataset.mediaId === assetId)
        : null
      if (!assetId || !row) return
      const rect = row.getBoundingClientRect()
      const opened = contextMenu.open({
        target: {
          ...editorContextMenuIdentity(),
          kind: 'asset',
          assetId,
        },
        anchor: {
          kind: 'rect',
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
        },
        restoreFocusTo: event.currentTarget,
        uiActions: mediaPoolItemContextActions(row),
      })
      if (!opened) return
      event.preventDefault()
      event.stopPropagation()
      setSelectedAssetId(assetId)
      return
    }
    let nextIndex: number | null = null
    const columnCount = Math.max(1, virtualizer.columnCount)
    if (event.key === 'ArrowRight') {
      nextIndex = currentIndex + 1
    } else if (event.key === 'ArrowLeft') {
      nextIndex = currentIndex - 1
    } else if (event.key === 'ArrowDown') {
      nextIndex = currentIndex + columnCount
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex - columnCount
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = sortedItems.length - 1
    } else if (event.key === 'PageDown') {
      nextIndex = currentIndex + columnCount * 4
    } else if (event.key === 'PageUp') {
      nextIndex = currentIndex - columnCount * 4
    }
    if (nextIndex === null) {
      if (event.key === 'Enter') {
        const assetId = sortedItems[currentIndex]?.id
        if (!assetId) return
        event.preventDefault()
        setSelectedAssetId(assetId)
        openSourceAsset(assetId)
      }
      return
    }
    event.preventDefault()
    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      && (nextIndex < 0 || nextIndex >= sortedItems.length)
    ) {
      return
    }
    const boundedIndex = Math.max(
      0,
      Math.min(sortedItems.length - 1, nextIndex),
    )
    const nextId = sortedItems[boundedIndex]?.id
    if (!nextId) return
    const rowIndex = virtualizer.rowIndexByItemId.get(nextId)
    if (rowIndex !== undefined) virtualizer.ensureRowVisible(rowIndex)
    setSelectedAssetId(nextId)
  }, [
    effectiveSelectedAssetId,
    filteredIndexById,
    sortedItems,
    contextMenu,
    virtualizer,
  ])

  const handleCollectionHistoryKeyDown = useCallback((
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    const target = event.target
    if (
      target instanceof HTMLElement
      && (target.isContentEditable
        || target.closest('input, textarea, select, [contenteditable="true"]'))
    ) return
    const key = event.key.toLowerCase()
    const redoRequested = (key === 'z' && event.shiftKey) || key === 'y'
    const undoRequested = key === 'z' && !event.shiftKey
    if (
      (undoRequested && !canUndoCollection)
      || (redoRequested && !canRedoCollection)
      || (!undoRequested && !redoRequested)
    ) return
    event.preventDefault()
    event.stopPropagation()
    if (redoRequested) redoCollectionEdit()
    else undoCollectionEdit()
  }, [
    canRedoCollection,
    canUndoCollection,
    redoCollectionEdit,
    undoCollectionEdit,
  ])

  const handleFileDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'copy'
    setDropReady(true)
  }

  const handleFileDragLeave = (event: ReactDragEvent<HTMLDivElement>): void => {
    const related = event.relatedTarget
    if (related instanceof Node && event.currentTarget.contains(related)) return
    setDropReady(false)
  }

  const handleFileDrop = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    setDropReady(false)
    const files = extractDroppedFiles(event.dataTransfer)
    if (files.length === 0) return
    void importDroppedMediaFiles(files)
  }

  return {
    documentFrameRate, busy, handlePickerAvailable, folderPickerAvailable, searchQuery,
    setSearchQuery, kindFilter, setKindFilter, statusFilter, setStatusFilter,
    selectedCollectionId, setSelectedCollectionId, setSelectedAssetId, dropReady,
    expandedItemId, mediaPoolView, setMediaPoolView, itemModels, selectedCollection,
    collectionItemCount, filteredItems, sortedItems, showThumbnails, virtualizer,
    filteredIndexById, rowKeyByItemId, effectiveSelectedAssetId, activeRowId, offlineCount,
    filtersActive, filterPending, validPartialReview, selectItem, toggleItemDetails,
    openPartialReview, closePartialReview, handleListKeyDown, handleCollectionHistoryKeyDown,
    handleFileDragOver, handleFileDragLeave, handleFileDrop,
  }
}
