import type { AssetId } from '../../domain/schema'
import {
  staticImageDecodedByteLength,
  STATIC_IMAGE_RESIDENT_BUDGET_BYTES,
  StaticImageDecodeError,
  type DecodedStaticImage,
  type StaticImageDecodedByteReservation,
  type StaticImageDecodedByteReserver,
  type StaticImageRenderSource,
} from '../../pipeline/static-image'
import type { ToRenderWorker } from '../render-protocol'
import type { RenderWorkerEnv } from './contracts'
import {
  StaticImageResidentBudgetError,
  type PendingStaticImageOpen,
  type StaticImageAssetState,
  type StaticImageLoan,
} from './state'
import { describeError, type RuntimeTelemetry } from './telemetry'

export function staticImageFailure(error: unknown): {
  trackKind: null
  reason: 'resource-limit' | 'decode-failed'
} {
  return {
    trackKind: null,
    reason:
      error instanceof StaticImageResidentBudgetError
      || (
        error instanceof StaticImageDecodeError
        && error.reason === 'resource-limit'
      )
        ? 'resource-limit'
        : 'decode-failed',
  }
}

interface ImageRevisionHost {
  currentLifecycle(): number
  assetRevisionIsCurrent(assetId: AssetId, revision: number, lifecycle: number): boolean
  retireAssetSources(assetId: AssetId, revision: number, lifecycle: number): Promise<boolean>
  withAssetRevision(
    assetId: AssetId,
    run: (revision: number, lifecycle: number) => Promise<void>,
  ): Promise<void>
}

/** Owns pending decodes, resident byte reservations and borrowed stills through retirement. */
export function createStaticImages(
  env: RenderWorkerEnv,
  telemetry: RuntimeTelemetry,
  { currentLifecycle, assetRevisionIsCurrent, retireAssetSources, withAssetRevision }: ImageRevisionHost,
) {
  /** Blob-backed static image states (one retained frame per asset). */
  const staticImageAssets = new Map<AssetId, StaticImageAssetState>()
  /** Includes active and retired-but-borrowed stills until their actual close. */
  let residentStaticImageBytes = 0
  /** Abortable opens let replacement/release/close retire late decodes. */
  const pendingStaticImageOpens = new Map<AssetId, PendingStaticImageOpen>()
  /** The newest removed generation each asset must finish retiring behind. */
  const staticImageRetirementByAsset = new Map<AssetId, Promise<void>>()
  /** Every removed generation still owed an exact close before worker ACK. */
  const outstandingStaticImageRetirements = new Set<Promise<void>>()

  function closeStaticImageSource(source: StaticImageRenderSource): void {
    source.close()
    telemetry.countStaticImageSourceClose()
  }

  function createStaticImageAssetState(
    source: StaticImageRenderSource,
    decodedBytes: number,
    reservation: StaticImageDecodedByteReservation,
  ): StaticImageAssetState {
    let resolveClosed: () => void = () => undefined
    let rejectClosed: (error: unknown) => void = () => undefined
    const closePromise = new Promise<void>((resolve, reject) => {
      resolveClosed = resolve
      rejectClosed = reject
    })
    return {
      source,
      decodedBytes,
      reservation,
      loans: 0,
      retired: false,
      closed: false,
      closePromise,
      resolveClosed,
      rejectClosed,
    }
  }

  function reserveStaticImageBytes(
    inspectedDecodedBytes: number,
  ): StaticImageDecodedByteReservation {
    if (
      !Number.isSafeInteger(inspectedDecodedBytes)
      || inspectedDecodedBytes <= 0
    ) {
      throw new StaticImageResidentBudgetError(
        'Inspected still-image allocation could not be accounted.',
      )
    }
    if (
      inspectedDecodedBytes > STATIC_IMAGE_RESIDENT_BUDGET_BYTES
      || inspectedDecodedBytes
        > STATIC_IMAGE_RESIDENT_BUDGET_BYTES - residentStaticImageBytes
    ) {
      throw new StaticImageResidentBudgetError(
        'Resident still-image budget exceeded before decode: '
        + `${residentStaticImageBytes} + ${inspectedDecodedBytes} > `
        + `${STATIC_IMAGE_RESIDENT_BUDGET_BYTES} bytes.`,
      )
    }

    residentStaticImageBytes += inspectedDecodedBytes
    let bytes = inspectedDecodedBytes
    let released = false
    return {
      reconcile: (decodedBytes) => {
        if (
          released
          || !Number.isSafeInteger(decodedBytes)
          || decodedBytes <= 0
        ) return false
        const otherResidentBytes = residentStaticImageBytes - bytes
        if (
          otherResidentBytes < 0
          || decodedBytes
            > STATIC_IMAGE_RESIDENT_BUDGET_BYTES - otherResidentBytes
        ) return false
        residentStaticImageBytes = otherResidentBytes + decodedBytes
        bytes = decodedBytes
        return true
      },
      release: () => {
        if (released) return
        released = true
        residentStaticImageBytes -= bytes
        bytes = 0
        if (residentStaticImageBytes < 0) {
          residentStaticImageBytes = 0
          throw new Error('Resident still-image byte ledger underflow')
        }
      },
    }
  }

  function rejectUninstalledStaticImage(
    decoded: DecodedStaticImage,
    reservations: readonly (
      StaticImageDecodedByteReservation | null | undefined
    )[],
    message: string,
    cause?: unknown,
  ): never {
    let cleanupError: unknown
    try {
      closeStaticImageSource(decoded.source)
    } catch (error) {
      cleanupError = error
    }
    const uniqueReservations = new Set(
      reservations.filter(
        (reservation): reservation is StaticImageDecodedByteReservation =>
          reservation !== null && reservation !== undefined,
      ),
    )
    for (const reservation of uniqueReservations) {
      try {
        reservation.release()
      } catch (error) {
        cleanupError = cleanupError === undefined
          ? error
          : new AggregateError(
              [cleanupError, error],
              'Still-image source and reservation cleanup failed',
            )
      }
    }
    const combinedCause = cause === undefined
      ? cleanupError
      : cleanupError === undefined
        ? cause
        : new AggregateError(
            [cause, cleanupError],
            'Still-image budget rejection cleanup failed',
          )
    throw new StaticImageResidentBudgetError(message, combinedCause)
  }

  function installStaticImage(
    decoded: DecodedStaticImage,
    expectedReservation: StaticImageDecodedByteReservation | null,
  ): StaticImageAssetState {
    const reservation = decoded.decodedByteReservation ?? null
    if (reservation !== expectedReservation) {
      return rejectUninstalledStaticImage(
        decoded,
        [expectedReservation, reservation],
        'Still-image decoder returned a different resident-byte reservation.',
      )
    }
    let decodedBytes: number
    try {
      decodedBytes = staticImageDecodedByteLength(decoded)
    } catch (error) {
      return rejectUninstalledStaticImage(
        decoded,
        [reservation],
        'Decoded still-image allocation could not be accounted.',
        error,
      )
    }
    if (reservation === null) {
      return rejectUninstalledStaticImage(
        decoded,
        [],
        'Still-image decoder bypassed the required resident-byte reservation.',
      )
    }
    if (!reservation.reconcile(decodedBytes)) {
      return rejectUninstalledStaticImage(
        decoded,
        [reservation],
        'Resident still-image budget exceeded while reconciling the exact '
        + `${decodedBytes}-byte allocation.`,
      )
    }
    return createStaticImageAssetState(
      decoded.source,
      decodedBytes,
      reservation,
    )
  }

  /** Close only after every composite that borrowed this source has settled. */
  function maybeCloseStaticImage(state: StaticImageAssetState): void {
    if (!state.retired || state.loans !== 0 || state.closed) return
    state.closed = true
    let closeError: unknown
    try {
      closeStaticImageSource(state.source)
    } catch (error) {
      closeError = error
    }
    try {
      state.reservation.release()
    } catch (error) {
      closeError = closeError === undefined
        ? error
        : new AggregateError(
            [closeError, error],
            'Still-image source and reservation close failed',
          )
    }
    if (closeError === undefined) state.resolveClosed()
    else state.rejectClosed(closeError)
  }

  function retireStaticImage(state: StaticImageAssetState): Promise<void> {
    state.retired = true
    maybeCloseStaticImage(state)
    return state.closePromise
  }

  function trackStaticImageRetirement(
    assetId: AssetId,
    state: StaticImageAssetState,
  ): Promise<void> {
    const retirement = retireStaticImage(state)
    staticImageRetirementByAsset.set(assetId, retirement)
    outstandingStaticImageRetirements.add(retirement)
    const finished = () => {
      if (staticImageRetirementByAsset.get(assetId) === retirement) {
        staticImageRetirementByAsset.delete(assetId)
      }
      outstandingStaticImageRetirements.delete(retirement)
    }
    void retirement.then(finished, finished)
    return retirement
  }

  async function removeStaticImageAsset(assetId: AssetId): Promise<void> {
    const previousRetirement = staticImageRetirementByAsset.get(assetId)
    if (previousRetirement) {
      // The operation that began this retirement owns its diagnostic. A newer
      // generation only needs the exact-close barrier before it may decode.
      await previousRetirement.catch(() => undefined)
    }
    const state = staticImageAssets.get(assetId)
    if (!state) return
    staticImageAssets.delete(assetId)
    await trackStaticImageRetirement(assetId, state)
  }

  function borrowStaticImage(
    assetId: AssetId,
    state: StaticImageAssetState,
  ): StaticImageLoan | null {
    if (
      state.retired
      || state.closed
      || staticImageAssets.get(assetId) !== state
    ) return null
    state.loans++
    let settled = false
    return {
      source: state.source,
      settle: () => {
        if (settled) return
        settled = true
        state.loans--
        maybeCloseStaticImage(state)
      },
    }
  }

  function abortPendingStaticImageOpen(assetId: AssetId): void {
    pendingStaticImageOpens.get(assetId)?.controller.abort()
  }

  async function closeStaleStaticImageSource(
    assetId: AssetId,
    source: StaticImageRenderSource,
    lifecycle: number,
  ): Promise<void> {
    try {
      source.close()
    } catch (error) {
      if (currentLifecycle() === lifecycle) {
        env.post({
          type: 'error',
          message: `stale image cleanup failed for asset ${assetId}: ${describeError(error)}`,
        })
      }
    }
  }

  async function openImageAtRevision(
    msg: Extract<ToRenderWorker, { type: 'openImage' }>,
    revision: number,
    lifecycle: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (!await retireAssetSources(msg.assetId, revision, lifecycle)) return

    let decoded: DecodedStaticImage
    let reservationRequested = false
    const reservationCapture: {
      current: StaticImageDecodedByteReservation | null
    } = { current: null }
    const reserveDecodedBytes: StaticImageDecodedByteReserver = (
      inspectedDecodedBytes,
    ) => {
      if (reservationRequested) {
        throw new StaticImageResidentBudgetError(
          'Still-image decoder requested more than one byte reservation.',
        )
      }
      reservationRequested = true
      reservationCapture.current = reserveStaticImageBytes(
        inspectedDecodedBytes,
      )
      return reservationCapture.current
    }
    try {
      decoded = await env.decodeImage(
        msg.blob,
        signal,
        reserveDecodedBytes,
      )
    } catch (error) {
      // The production decoder releases failed/cancelled leases itself. The
      // worker repeats the idempotent release so a faulty injected decoder
      // cannot strand realm budget after requesting a lease and rejecting.
      reservationCapture.current?.release()
      if (
        signal.aborted
        || !assetRevisionIsCurrent(msg.assetId, revision, lifecycle)
      ) return
      env.invalidateDecoderSource(msg.assetId)
      throw error
    }

    const reservedBytes = reservationCapture.current
    const returnedReservation = decoded.decodedByteReservation ?? null
    if (returnedReservation !== reservedBytes) {
      try {
        rejectUninstalledStaticImage(
          decoded,
          [reservedBytes, returnedReservation],
          'Still-image decoder returned a different resident-byte reservation.',
        )
      } catch (error) {
        if (!assetRevisionIsCurrent(msg.assetId, revision, lifecycle)) return
        throw error
      }
    }

    if (!assetRevisionIsCurrent(msg.assetId, revision, lifecycle)) {
      await closeStaleStaticImageSource(
        msg.assetId,
        decoded.source,
        lifecycle,
      )
      reservedBytes?.release()
      return
    }

    staticImageAssets.set(
      msg.assetId,
      installStaticImage(decoded, reservedBytes),
    )
    env.post({
      type: 'assetConfigured',
      assetId: msg.assetId,
      setupId: msg.setupId,
    })
  }

  function handleOpenImage(
    msg: Extract<ToRenderWorker, { type: 'openImage' }>,
  ): Promise<void> {
    return withAssetRevision(msg.assetId, async (revision, lifecycle) => {
      // withAssetRevision already aborted this previous open; the new one
      // still waits for it to settle before decoding.
      const previousOpen = pendingStaticImageOpens.get(msg.assetId)
      const controller = new AbortController()
      const operation: PendingStaticImageOpen = {
        revision,
        controller,
        done: Promise.resolve(),
      }
      pendingStaticImageOpens.set(msg.assetId, operation)
      operation.done = (async () => {
        if (previousOpen) await previousOpen.done.catch(() => undefined)
        if (!assetRevisionIsCurrent(msg.assetId, revision, lifecycle)) return
        await openImageAtRevision(
          msg,
          revision,
          lifecycle,
          controller.signal,
        )
      })()
      try {
        await operation.done
      } finally {
        if (pendingStaticImageOpens.get(msg.assetId) === operation) {
          pendingStaticImageOpens.delete(msg.assetId)
        }
      }
    })
  }

  function abortAll() {
    const pendingImageOpens = [...pendingStaticImageOpens.values()]
    for (const pending of pendingImageOpens) pending.controller.abort()
    return pendingImageOpens
  }

  function retireAll() {
    const staticImages = [...staticImageAssets.entries()]
    staticImageAssets.clear()
    for (const [assetId, state] of staticImages) {
      trackStaticImageRetirement(assetId, state)
    }
    return [...outstandingStaticImageRetirements]
  }

  return {
    handleOpenImage,
    abortPendingStaticImageOpen,
    get: (assetId: AssetId) => staticImageAssets.get(assetId),
    borrowStaticImage,
    removeStaticImageAsset,
    abortAll,
    retireAll,
    stats: () => ({
      pendingStaticImageOpens: pendingStaticImageOpens.size,
      retainedStaticImages: staticImageAssets.size,
      retainedStaticImageBytes: residentStaticImageBytes,
    }),
  }
}
