import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react'
import {
  DEFAULT_EXPORT_PROFILE,
  EXPORT_PRESETS,
  updateExportProfile,
  type ExportDestination,
  type ExportProfile,
  type ExportSelectionId,
} from '../../domain/exportProfile'
import {
  DEFAULT_ALPHA_VIDEO_PROFILE,
  exportSettingsIncludesAudio,
  exportSettingsIncludesVisual,
  isDeliveryProfile,
  type AlphaVideoCodec,
  type AudioOnlyContainer,
  type ChapterMode,
  type ExportSettingsUnion,
} from '../../domain/deliveryProduct'
import { getExportFilePickerAvailability } from '../../app/exportFilePicker'
import { getExportDirectoryPickerAvailability } from '../../app/exportDirectoryPicker'
import type { TimelineDoc } from '../../domain/schema'
import {
  docDurationFrames,
  projectHasOutputPluginEffects,
  projectOutputMediaAssetIds,
} from '../../domain/selectors'
import { useDocumentStore } from '../../state/documentStore'
import { useMediaStore } from '../../state/mediaStore'
import { usePreferencesStore } from '../../state/preferencesStore'
import type { ExportPresetAvailability } from '../ExportProfilePicker'
import type { DeliveryKindUi } from '../ExportDialogSections'
import {
  estimateExportBytes,
  formatEstimatedFileSize,
  profileForSelectionFallback,
  type ExportUiSelectionId,
} from '../exportProfileUi'
import {
  type ExportCapabilitySnapshot,
  type ExportCapabilityResult,
  loadExportCapabilities,
} from './exportModules'
import { deliverySettings } from './deliverySettings'
import { errorMessage } from './exportMessages'

type PresetCapabilityState =
  | {
      readonly status: 'loading'
      readonly doc: TimelineDoc
    }
  | {
      readonly status: 'ready'
      readonly doc: TimelineDoc
      readonly snapshot: Readonly<ExportCapabilitySnapshot>
    }
  | {
      readonly status: 'error'
      readonly doc: TimelineDoc
      readonly error: string
    }

type CustomCapabilityState =
  | {
      readonly status: 'loading'
      readonly doc: TimelineDoc
      readonly profile: Readonly<ExportProfile>
    }
  | {
      readonly status: 'ready'
      readonly doc: TimelineDoc
      readonly profile: Readonly<ExportProfile>
      readonly result: Readonly<ExportCapabilityResult>
    }

export function useExportInputs() {
  const doc = useDocumentStore((state) => state.doc)
  const activeSequenceId = useDocumentStore((state) => state.activeSequenceId)
  const rootSequenceId = useDocumentStore((state) => state.project.rootSequenceId)
  const project = useDocumentStore((state) => state.project)
  const hasContent = docDurationFrames(doc) > 0
  const mediaAssets = useMediaStore((state) => state.assets)
  const mediaDescriptors = useMediaStore((state) => state.descriptors)
  const setExportSelectionPreference = usePreferencesStore(
    (state) => state.setExportSelection,
  )
  const [initialPreference] = useState(
    () => usePreferencesStore.getState().exportSelection,
  )
  const [filePickerAvailability] = useState(
    getExportFilePickerAvailability,
  )

  return {
    doc, activeSequenceId, rootSequenceId, project, hasContent, mediaAssets,
    mediaDescriptors, setExportSelectionPreference, initialPreference,
    filePickerAvailability,
  }
}

interface ConfigurationSession {
  mountedRef: RefObject<boolean>
  capabilityTokenRef: RefObject<number>
  customCapabilityTokenRef: RefObject<number>
  preparingPluginExport: boolean
  invalidatePluginPreparation(reason: string): void
  setError(message: string | null): void
  setPluginBlock(value: null): void
  setFilePickerMessage(message: string | null): void
}

export function useExportConfiguration(
  inputs: ReturnType<typeof useExportInputs>,
  session: ConfigurationSession,
) {
  const {
    doc, activeSequenceId, project, hasContent, mediaAssets, mediaDescriptors,
    setExportSelectionPreference, initialPreference, filePickerAvailability,
  } = inputs
  const {
    mountedRef, capabilityTokenRef, customCapabilityTokenRef, setError, setPluginBlock,
    preparingPluginExport, setFilePickerMessage, invalidatePluginPreparation,
  } = session
  const [selectionId, setSelectionId] = useState<ExportUiSelectionId>(
    initialPreference.selectionId,
  )
  const [customProfile, setCustomProfile] = useState<Readonly<ExportProfile>>(
    initialPreference.profile ?? DEFAULT_EXPORT_PROFILE,
  )
  const [presetCapabilityState, setPresetCapabilityState] =
    useState<Readonly<PresetCapabilityState>>(() => ({
      status: 'loading',
      doc,
    }))
  const [customCapabilityState, setCustomCapabilityState] =
    useState<Readonly<CustomCapabilityState> | null>(null)
  const [advancedDraftsValid, setAdvancedDraftsValid] = useState(true)
  const [deliveryKind, setProduct] = useState<DeliveryKindUi>('video')
  const [deliveryDestination, setDeliveryDestination] = useState<ExportDestination | null>(null)
  const [chapterMode, setChapterMode] = useState<ChapterMode>('off')
  const [pngPrefix, setPngPrefix] = useState('frame')
  const [pngOverwrite, setPngOverwrite] = useState(false)
  const [pngDestination, setPngDestination] = useState<'download' | 'directory'>('download')
  const [audioContainer, setAudioContainer] = useState<AudioOnlyContainer>('wav')
  const [alphaCodec, setAlphaCodec] = useState<AlphaVideoCodec>('vp9')
  const [alphaVp9Supported, setAlphaVp9Supported] = useState<boolean | null>(null)
  const [alphaAv1Supported, setAlphaAv1Supported] = useState<boolean | null>(null)
  const [alphaReason, setAlphaReason] = useState<string | null>(null)
  const [deliveryCapability, setDeliveryCapability] = useState<{
    readonly supported: boolean | null
    readonly reason: string | null
  }>({ supported: null, reason: null })
  const [directoryPickerAvailability] = useState(
    () => getExportDirectoryPickerAvailability(),
  )

  const refreshCapabilities = useCallback((requestDoc: TimelineDoc): void => {
    const token = ++capabilityTokenRef.current
    setPresetCapabilityState({ status: 'loading', doc: requestDoc })
    void loadExportCapabilities()
      .then(async (controller) => {
        const snapshot = await controller.getExportPresetCapabilities()
        if (!mountedRef.current || token !== capabilityTokenRef.current) return
        setPresetCapabilityState({
          status: 'ready',
          doc: requestDoc,
          snapshot,
        })
        try {
          const [vp9, av1] = await Promise.all([
            controller.checkCurrentExportSettings({
              ...DEFAULT_ALPHA_VIDEO_PROFILE,
              videoCodec: 'vp9',
              chapters: { mode: 'off' },
            }),
            controller.checkCurrentExportSettings({
              ...DEFAULT_ALPHA_VIDEO_PROFILE,
              videoCodec: 'av1',
              chapters: { mode: 'off' },
            }),
          ])
          if (!mountedRef.current || token !== capabilityTokenRef.current) return
          setAlphaVp9Supported(vp9.supported)
          setAlphaAv1Supported(av1.supported)
          setAlphaReason(
            vp9.supported || av1.supported
              ? null
              : vp9.reason ?? av1.reason,
          )
          if (vp9.supported) setAlphaCodec('vp9')
          else if (av1.supported) setAlphaCodec('av1')
        } catch {
          if (!mountedRef.current || token !== capabilityTokenRef.current) return
          setAlphaVp9Supported(false)
          setAlphaAv1Supported(false)
          setAlphaReason(
            'Alpha video is offered only after a local encode/decode proof.',
          )
        }
      })
      .catch((cause) => {
        if (!mountedRef.current || token !== capabilityTokenRef.current) return
        setPresetCapabilityState({
          status: 'error',
          doc: requestDoc,
          error: errorMessage(cause),
        })
      })
  }, [capabilityTokenRef, mountedRef])

  const selectRecommendedProfile = useCallback((
    nextSelectionId: ExportSelectionId,
  ): void => {
    invalidatePluginPreparation('plugin-export-profile-changed')
    setPluginBlock(null)
    setDeliveryDestination(null)
    setSelectionId(nextSelectionId)
    setAdvancedDraftsValid(true)
    setError(null)
    setFilePickerMessage(null)
  }, [invalidatePluginPreparation, setError, setFilePickerMessage, setPluginBlock])

  const selectCustomProfile = useCallback((
    profile: Readonly<ExportProfile>,
  ): void => {
    invalidatePluginPreparation('plugin-export-profile-changed')
    setPluginBlock(null)
    setCustomCapabilityState(null)
    setCustomProfile(profile)
    setSelectionId('custom')
    setDeliveryDestination(null)
    setProduct('video')
    setError(null)
    setFilePickerMessage(null)
  }, [invalidatePluginPreparation, setError, setFilePickerMessage, setPluginBlock])

  const applyExportSettings = useCallback((
    profile: Readonly<ExportSettingsUnion>,
  ): void => {
    if (isDeliveryProfile(profile)) {
      invalidatePluginPreparation('plugin-export-profile-changed')
      setPluginBlock(null)
      setProduct(profile.kind)
      setChapterMode(profile.chapters.mode)
      if (profile.kind === 'image-sequence') {
        setPngPrefix(profile.fileNamePrefix)
        setPngOverwrite(profile.overwriteExisting)
        setPngDestination(profile.destination)
      } else {
        setDeliveryDestination(profile.destination)
        if (profile.kind === 'audio-only') setAudioContainer(profile.container)
        else setAlphaCodec(profile.videoCodec)
      }
      setError(null)
      setFilePickerMessage(null)
      return
    }
    selectCustomProfile(profile)
  }, [
    invalidatePluginPreparation,
    selectCustomProfile,
    setError,
    setFilePickerMessage,
    setPluginBlock,
  ])

  const currentPresetCapability = presetCapabilityState.doc === doc
    ? presetCapabilityState
    : null
  const capabilitySnapshot = currentPresetCapability?.status === 'ready'
    ? currentPresetCapability.snapshot
    : null
  const capabilityError = currentPresetCapability?.status === 'error'
    ? currentPresetCapability.error
    : null
  const capabilityLoading = currentPresetCapability === null
    || currentPresetCapability.status === 'loading'
  const customCapability = customCapabilityState?.status === 'ready'
    && customCapabilityState.doc === doc
    && customCapabilityState.profile === customProfile
    ? customCapabilityState.result
    : null

  let displayProfile = profileForSelectionFallback(selectionId, customProfile)
  let activeProfile: Readonly<ExportProfile> | null = null
  let selectedSupported: boolean | null = capabilityLoading ? null : false
  let selectedReason: string | null = capabilityError

  if (selectionId === 'custom') {
    displayProfile = customProfile
    if (customCapability) {
      selectedSupported = customCapability.supported
      selectedReason = customCapability.reason
      activeProfile = customCapability.supported ? customCapability.profile : null
    } else {
      selectedSupported = null
      selectedReason = null
    }
  } else if (capabilitySnapshot) {
    const presetId = selectionId === 'auto'
      ? capabilitySnapshot.autoPresetId
      : selectionId
    if (presetId === null) {
      selectedSupported = false
      selectedReason = 'No export profile supports this project in this browser.'
    } else {
      const result = capabilitySnapshot.presets.find(
        (candidate) => candidate.presetId === presetId,
      )
      if (!result) {
        selectedSupported = false
        selectedReason = `Capability results are missing ${presetId}.`
      } else {
        displayProfile = result.profile
        selectedSupported = result.supported
        selectedReason = result.reason
        activeProfile = result.supported ? result.profile : null
      }
    }
  }

  if (
    displayProfile.destination === 'file'
    && !filePickerAvailability.available
  ) {
    selectedSupported = false
    selectedReason = filePickerAvailability.reason
    activeProfile = null
  }

  // The destination editor lives under video. When returning there, show
  // the preset's actual destination so an explicit change can replace it.
  function setDeliveryKind(kind: DeliveryKindUi): void {
    if (kind === 'video' && deliveryDestination && deliveryDestination !== displayProfile.destination) {
      selectCustomProfile(updateExportProfile(displayProfile, { destination: deliveryDestination }))
    } else {
      setProduct(kind)
    }
  }

  // Progress re-renders this dialog every animation frame while exporting.
  // The derivations below depend only on settings/project snapshots (and
  // displayProfile is always a stable preset, snapshot, or state reference),
  // so memoize them instead of re-validating and re-walking the project.
  const builtDelivery = useMemo(() => deliverySettings(deliveryKind, {
    pngPrefix,
    pngOverwrite,
    pngDestination,
    audioContainer,
    alphaCodec,
    chapterMode,
    videoAudio: deliveryDestination && deliveryKind !== 'video'
      ? updateExportProfile(displayProfile, { destination: deliveryDestination })
      : displayProfile,
  }), [
    alphaCodec,
    audioContainer,
    chapterMode,
    deliveryKind,
    deliveryDestination,
    displayProfile,
    pngDestination,
    pngOverwrite,
    pngPrefix,
  ])
  const exportSettings: Readonly<ExportSettingsUnion> | null = deliveryKind === 'video'
    ? activeProfile
    : builtDelivery

  const destinationReason = builtDelivery.destination === 'directory'
    ? directoryPickerAvailability.reason
    : builtDelivery.destination === 'file' ? filePickerAvailability.reason : null

  if (deliveryKind !== 'video') {
    if (destinationReason) {
      selectedSupported = false
      selectedReason = builtDelivery.destination === 'file'
        ? `${destinationReason} Select MP4 / WebM video and choose Browser download in Advanced settings.`
        : `${destinationReason} Choose Browser download ZIP instead.`
    } else if (deliveryKind === 'alpha-video' && alphaVp9Supported !== true && alphaAv1Supported !== true) {
      selectedSupported = false
      selectedReason = alphaReason ?? 'Alpha video is unavailable on this browser.'
    } else {
      selectedSupported = deliveryCapability.supported
      selectedReason = deliveryCapability.reason
    }
  }

  const presetAvailability = useMemo((): readonly Readonly<ExportPresetAvailability>[] => [
    {
      selectionId: 'auto',
      supported: capabilitySnapshot
        ? capabilitySnapshot.autoPresetId !== null
        : capabilityError ? false : null,
      reason: capabilitySnapshot?.autoPresetId === null
        ? 'No documented profile is supported on this browser.'
        : capabilityError,
      autoPresetId: capabilitySnapshot?.autoPresetId,
    },
    ...EXPORT_PRESETS.map((preset) => {
      const result = capabilitySnapshot?.presets.find(
        (candidate) => candidate.presetId === preset.id,
      )
      return {
        selectionId: preset.id,
        supported: result?.supported ?? (capabilityError ? false : null),
        reason: result?.reason ?? capabilityError,
      }
    }),
  ], [capabilityError, capabilitySnapshot])

  const outputIncludesAudio = exportSettings
    ? exportSettingsIncludesAudio(doc, exportSettings)
    : displayProfile.audioChannelLayout !== 'off'
  const outputIncludesVisual = exportSettings
    ? exportSettingsIncludesVisual(exportSettings)
    : true
  const offlineExportMessage = useMemo(() => {
    const offline = [...projectOutputMediaAssetIds(
      project,
      activeSequenceId,
      outputIncludesAudio,
      outputIncludesVisual,
    )].filter((assetId) => !mediaAssets.has(assetId))
    return offline.length === 0
      ? null
      : `Reconnect ${offline.length} offline source${
          offline.length === 1 ? '' : 's'
        } before exporting: ${offline.map(
          (assetId) => mediaDescriptors.get(assetId)?.fileName ?? assetId,
        ).join(', ')}.`
  }, [
    activeSequenceId,
    mediaAssets,
    mediaDescriptors,
    outputIncludesAudio,
    outputIncludesVisual,
    project,
  ])

  const canStart = !preparingPluginExport
    && hasContent
    && offlineExportMessage === null
    && selectedSupported === true
    && exportSettings !== null
    && (deliveryKind !== 'video' || advancedDraftsValid)
  const hasOutputPluginEffects = useMemo(
    () => projectHasOutputPluginEffects(project, activeSequenceId),
    [activeSequenceId, project],
  )
  const requiresPreparedExport = deliveryKind !== 'audio-only' && hasOutputPluginEffects
  const estimatedSize = useMemo(
    () => formatEstimatedFileSize(estimateExportBytes(doc, displayProfile)),
    [displayProfile, doc],
  )

  useEffect(() => {
    refreshCapabilities(doc)
  }, [doc, refreshCapabilities])

  useEffect(() => {
    if (deliveryKind === 'video') {
      setDeliveryCapability({ supported: true, reason: null })
      return
    }
    let cancelled = false
    void loadExportCapabilities()
      .then((controller) => controller.checkCurrentExportSettings(builtDelivery))
      .then((result) => {
        if (!cancelled) {
          setDeliveryCapability({
            supported: result.supported,
            reason: result.reason,
          })
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setDeliveryCapability({
            supported: false,
            reason: errorMessage(cause),
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [deliveryKind, builtDelivery])

  useEffect(() => {
    if (selectionId !== 'custom') {
      customCapabilityTokenRef.current++
      setCustomCapabilityState(null)
      return
    }
    const token = ++customCapabilityTokenRef.current
    const requestDoc = doc
    const requestProfile = customProfile
    setCustomCapabilityState({
      status: 'loading',
      doc: requestDoc,
      profile: requestProfile,
    })
    void loadExportCapabilities()
      .then(async (controller) => {
        return controller.checkCurrentExportProfile(requestProfile)
      })
      .then((result) => {
        if (
          !mountedRef.current
          || token !== customCapabilityTokenRef.current
        ) return
        setCustomCapabilityState({
          status: 'ready',
          doc: requestDoc,
          profile: requestProfile,
          result,
        })
      })
      .catch((cause) => {
        if (
          !mountedRef.current
          || token !== customCapabilityTokenRef.current
        ) return
        setCustomCapabilityState({
          status: 'ready',
          doc: requestDoc,
          profile: requestProfile,
          result: {
            profile: requestProfile,
            supported: false,
            reason: errorMessage(cause),
          },
        })
      })
  }, [customCapabilityTokenRef, customProfile, doc, mountedRef, selectionId])

  useEffect(() => {
    if (selectedSupported !== true || activeProfile === null) return
    setExportSelectionPreference({
      selectionId,
      profile: selectionId === 'custom' ? activeProfile : null,
    })
  }, [
    activeProfile,
    selectedSupported,
    selectionId,
    setExportSelectionPreference,
  ])

  return {
    selectionId, advancedDraftsValid, setAdvancedDraftsValid, deliveryKind, setDeliveryKind,
    chapterMode, setChapterMode, pngPrefix, setPngPrefix, pngOverwrite, setPngOverwrite,
    pngDestination, setPngDestination, audioContainer, setAudioContainer, alphaCodec,
    setAlphaCodec, alphaVp9Supported, alphaAv1Supported, alphaReason, setDeliveryCapability,
    directoryPickerAvailability, refreshCapabilities, selectRecommendedProfile,
    selectCustomProfile, applyExportSettings, capabilitySnapshot, capabilityError,
    capabilityLoading, displayProfile, selectedSupported, selectedReason, exportSettings,
    destinationReason, presetAvailability, offlineExportMessage, canStart,
    requiresPreparedExport, estimatedSize,
  }
}
