import type { ColorGradingRuntime } from '../colorGradingRuntime'
import type { AssetId, ClipId } from '../../domain/schema'
import type { CanvasPixelEffect } from '../../domain/effectStack'
import type { PixelEffectGeometry } from '../../domain/effectPixels'

/**
 * A compositor-ready browser image. VideoFrame is retained here because the
 * bounded static-image decoder can transfer frame zero directly when a Blob
 * createImageBitmap path is unavailable; Canvas2D renders both natively.
 */
export type RenderFrameSource = ImageBitmap | VideoFrame

/**
 * Supplies decoded pixels for an asset's source frame; null when the frame
 * is not (yet) available. Cache misses should kick off decoding so a later
 * composite of the same frame succeeds — the CompositeResult tells the
 * caller whether a repaint will be needed.
 */
export interface FrameSource {
  getFrame(
    assetId: AssetId,
    sourceFrame: number,
  ): Promise<RenderFrameSource | null>
}

/**
 * Structural subset of CanvasRenderingContext2D / OffscreenCanvas-
 * RenderingContext2D that compositing needs. Both real context types
 * satisfy this; tests inject a recording fake.
 */
export interface Composite2D {
  /** Present on real Canvas2D contexts; optional only for lightweight test fakes. */
  readonly canvas?: CanvasImageSource
  globalAlpha: number
  globalCompositeOperation: GlobalCompositeOperation
  /** Optional on test fakes; present on modern Canvas2D/OffscreenCanvas contexts. */
  filter?: string
  isContextLost?(): boolean
  getImageData?(sx: number, sy: number, sw: number, sh: number): ImageData
  putImageData?(imageData: ImageData, dx: number, dy: number): void
  fillStyle: string | CanvasGradient | CanvasPattern
  strokeStyle?: string | CanvasGradient | CanvasPattern
  font?: string
  textAlign?: CanvasTextAlign
  textBaseline?: CanvasTextBaseline
  lineWidth?: number
  lineJoin?: CanvasLineJoin
  shadowColor?: string
  shadowBlur?: number
  shadowOffsetX?: number
  shadowOffsetY?: number
  save(): void
  restore(): void
  translate(x: number, y: number): void
  rotate(angleRad: number): void
  scale(x: number, y: number): void
  clearRect(x: number, y: number, w: number, h: number): void
  fillRect(x: number, y: number, w: number, h: number): void
  drawImage(
    image: CanvasImageSource,
    sxOrDx: number,
    syOrDy: number,
    sWidth?: number,
    sHeight?: number,
    dx?: number,
    dy?: number,
    dWidth?: number,
    dHeight?: number,
  ): void
  beginPath?(): void
  ellipse?(x: number, y: number, radiusX: number, radiusY: number, rotation: number, startAngle: number, endAngle: number): void
  fill?(): void
  stroke?(): void
  rect?(x: number, y: number, w: number, h: number): void
  clip?(): void
  measureText?(text: string): Pick<TextMetrics, 'width'>
  fillText?(text: string, x: number, y: number): void
  strokeText?(text: string, x: number, y: number): void
}

/** One transparent, output-sized scratch surface owned by the caller. */
export interface CompositeSurface {
  canvas: CanvasImageSource
  ctx: Composite2D
}

/**
 * Persistent scratch surfaces for isolated layer/transition composition.
 * Preview and export own separate pairs so concurrent owners cannot overwrite
 * one another. A returned pair is borrowed exclusively until compositeFrame's
 * promise settles because ordered plugin execution may await while its pixels
 * remain live. The compositor clears and reuses surfaces on every borrowed path.
 */
export interface TransitionSurfaces {
  /** Renders one complete transformed clip with ordinary source-over rules. */
  leg: CompositeSurface
  /** Adds weighted premultiplied legs before one destination source-over. */
  group: CompositeSurface
}

/**
 * Lazily supplies caller-owned persistent surfaces. The caller must serialize
 * compositeFrame uses that share a provider so each async borrow stays exclusive.
 */
export interface TransitionSurfaceProvider {
  get(): TransitionSurfaces
  readonly pixelEffectsGpu?: PixelEffectsGpuProvider
}

/** Synchronous scratch loan. Null leaves the source untouched for CPU retry. */
export interface PixelEffectsGpuProvider {
  render(source: CanvasImageSource, effects: readonly CanvasPixelEffect[],
    geometry: PixelEffectGeometry, runtime?: ColorGradingRuntime): CanvasImageSource | null
  releaseStorage(): void
}

/** What one composite accomplished, in bottom-to-top track order. */
export interface CompositeResult {
  /** Clips whose pixels were painted this composite. */
  drawn: ClipId[]
  /**
   * Active clips that could NOT be painted (frame not decoded yet, source
   * error, dead bitmap). Non-empty means the caller should re-composite
   * once sources have warmed up.
   */
  missing: ClipId[]
}
