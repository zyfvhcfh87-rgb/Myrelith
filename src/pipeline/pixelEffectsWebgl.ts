/** Optional, synchronous WebGL2 lane. Only a completed stack leaves this owner. */
import { clampColorUnit } from '../domain/colorChannels'
import { isColorGradingPixel } from '../domain/colorGradingEffects'
import { applyColorLut, COLOR_LUT_LIMITS, type DecodedColorLut } from '../domain/colorLut'
import { EFFECT_STACK_LIMITS } from '../domain/effectBounds'
import type { PixelEffectGeometry } from '../domain/effectPixels'
import type { CanvasPixelEffect } from '../domain/effectStack'
import { gpuPixelStage, pixelEffectsGpuSurfaceBytes, pixelWorkGeometryError } from '../domain/pixelWorkBudget'
import { MAX_RENDER_AGGREGATE_SURFACE_BYTES, renderWorkSurfaceBudget } from '../domain/renderSurfaceBudget'
import { SPATIAL_EFFECT_PARAMETERS } from '../domain/spatialEffectDefinitions'
import { spatialRadius } from '../domain/spatialEffectPixels'
import type { ColorGradingRuntime, ColorLookup } from './colorGradingRuntime'
import type { PixelEffectsGpuProvider } from './render'

const MODE = { correct: 0, channels: 1, linear: 2, tetrahedral: 3, blur: 4, sharpen: 5, vignette: 6 }
const MAX_RADIUS = SPATIAL_EFFECT_PARAMETERS['box-blur'].radius.max
const VERTEX = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSource;
uniform sampler2D uLookup;
uniform int uMode;
uniform vec3 uCorrection;
uniform vec3 uBalance;
uniform int uEdge;
uniform float uStrength;
uniform ivec2 uAxis;
uniform int uRadius;
uniform vec2 uScale;
uniform vec3 uVignette;
out vec4 outputColor;

// Work in byte units. Every descriptor (and each blur axis) rounds once.
vec4 pixel(ivec2 p) {
  p = clamp(p, ivec2(0), textureSize(uSource, 0) - 1);
  return floor(texelFetch(uSource, p, 0) * 255.0 + 0.5);
}
vec4 weighted(ivec2 p) {
  vec4 c = pixel(p);
  return vec4(c.rgb * c.a, c.a);
}
vec3 correct(vec3 rgb) {
  vec3 c = (rgb * uCorrection.x - 0.5) * uCorrection.y + 0.5;
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = y + (c - y) * uCorrection.z;
  c.r *= uBalance.x;
  c.b /= uBalance.x;
  return c * uBalance.yzy;
}
vec3 lookupRow(ivec3 codes, int row) {
  return vec3(texelFetch(uLookup, ivec2(codes.r, row), 0).r,
              texelFetch(uLookup, ivec2(codes.g, row), 0).g,
              texelFetch(uLookup, ivec2(codes.b, row), 0).b);
}
vec3 sampleAt(int index) {
  return texelFetch(uLookup, ivec2(index % 256, 2 + index / 256), 0).rgb;
}
vec3 interpolate(ivec3 codes) {
  ivec3 cell = ivec3(lookupRow(codes, 0));
  vec3 f = lookupRow(codes, 1);
  if (uMode == ${MODE.linear}) {
    vec3 a = vec3(sampleAt(cell.r).r, sampleAt(cell.g).g, sampleAt(cell.b).b);
    vec3 b = vec3(sampleAt(cell.r+1).r, sampleAt(cell.g+1).g, sampleAt(cell.b+1).b);
    return a + f * (b - a);
  }
  // Red runs fastest. Ties are resolved R, G, B as in sampleColorLut.
  int g = uEdge, b = g * g;
  int i = cell.r + cell.g * g + cell.b * b;
  int first, second;
  vec3 w;
  if (f.r >= f.g) {
    if (f.g >= f.b)      { first = 1; second = 1+g; w = f.rgb; }
    else if (f.r >= f.b) { first = 1; second = 1+b; w = f.rbg; }
    else                 { first = b; second = b+1; w = f.brg; }
  } else if (f.r >= f.b) { first = g; second = g+1; w = f.grb; }
    else if (f.g >= f.b) { first = g; second = g+b; w = f.gbr; }
    else                 { first = b; second = b+g; w = f.bgr; }
  return sampleAt(i) * (1.0-w.x) + sampleAt(i+first) * (w.x-w.y)
       + sampleAt(i+second) * (w.y-w.z) + sampleAt(i+1+g+b) * w.z;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 c = pixel(p);
  if (uMode == ${MODE.correct}) {
    c.rgb = 255.0 * correct(c.rgb / 255.0);
  } else if (uMode == ${MODE.channels}) {
    if (c.a > 0.0) c.rgb = 255.0 * lookupRow(ivec3(c.rgb), 0);
  } else if (uMode == ${MODE.linear} || uMode == ${MODE.tetrahedral}) {
    if (c.a > 0.0) {
      vec3 rgb = c.rgb / 255.0;
      ivec3 codes = ivec3(c.rgb);
      c.rgb = 255.0 * (rgb + uStrength * (interpolate(codes) - rgb));
      if (uMode == ${MODE.linear}) {
        // A one-byte disagreement near a half can be magnified by Canvas
        // premultiplication. Resolve ambiguous 1D ties with the oracle row.
        bvec3 nearHalf = lessThan(abs(fract(c.rgb) - 0.5), vec3(0.0078125));
        if (any(nearHalf)) c.rgb = mix(c.rgb, lookupRow(codes, textureSize(uLookup, 0).y - 1), nearHalf);
      }
    }
  } else if (uMode == ${MODE.blur} && uRadius > 0) {
    // The registered kernel is an alpha-weighted box with repeated edge texels.
    vec4 sum = vec4(0.0);
    for (int d = -uRadius; d <= uRadius; ++d) sum += weighted(p + d * uAxis);
    c.rgb = sum.a > 0.0 ? sum.rgb / sum.a : vec3(0.0);
    c.a = sum.a / float(2*uRadius + 1);
  } else if (uMode == ${MODE.sharpen}) {
    vec4 sum = weighted(p) * (5.0 - 2.0*uScale.x - 2.0*uScale.y)
      + uScale.x * (weighted(p-ivec2(1,0)) + weighted(p+ivec2(1,0)))
      + uScale.y * (weighted(p-ivec2(0,1)) + weighted(p+ivec2(0,1)));
    c.rgb = c.a > 0.0 ? c.rgb + uStrength * (c.rgb - sum.rgb / sum.a) : vec3(0.0);
  } else if (uMode == ${MODE.vignette}) {
    vec2 n = gl_FragCoord.xy * 2.0 / vec2(textureSize(uSource, 0)) - 1.0;
    float t = clamp((sqrt(dot(n,n) * 0.5) - uVignette.y) / uVignette.z, 0.0, 1.0);
    c.rgb *= 1.0 - uVignette.x * t * t * (3.0 - 2.0*t);
  }
  outputColor = floor(clamp(c, 0.0, 255.0) + 0.5) / 255.0;
}`

function link(gl: WebGL2RenderingContext): WebGLProgram {
  const program = gl.createProgram()
  if (!program) throw new Error('Cannot create pixel effect program')
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type)
      if (!shader) throw new Error('Cannot create pixel effect shader')
      try {
        gl.shaderSource(shader, source)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'Shader compilation failed')
        gl.attachShader(program, shader)
      } finally { gl.deleteShader(shader) }
    }
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'Program link failed')
    return program
  } catch (error) {
    gl.deleteProgram(program)
    throw error
  }
}

function createTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const texture = gl.createTexture()
  if (!texture) throw new Error('Cannot create pixel effect texture')
  try {
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return texture
  } catch (error) {
    gl.deleteTexture(texture)
    throw error
  }
}

function check(gl: WebGL2RenderingContext): void {
  if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('WebGL2 pixel effects unavailable')
}

// Upload in bounded strips. The first two rows precompute cell and fraction
// separately in float64 for every possible input code, including tiny domains
// and 4096-row shapers. Interpolation itself runs in highp on the GPU.
const STRIP_ROWS = 8
const STRIP_BYTES = STRIP_ROWS * 256 * 4 * Float32Array.BYTES_PER_ELEMENT
function uploadLut(gl: WebGL2RenderingContext, lut: DecodedColorLut, height: number): void {
  const strip = new Float32Array(STRIP_BYTES / 4)
  const last = lut.size - 1
  for (let code = 0; code < 256; code++) {
    for (let channel = 0; channel < 3; channel++) {
      const minimum = lut.domainMin[channel]
      const coordinate = clampColorUnit((code / 255 - minimum) / (lut.domainMax[channel] - minimum)) * last
      const cell = Math.min(last - 1, Math.floor(coordinate))
      strip[code * 4 + channel] = cell
      strip[1024 + code * 4 + channel] = coordinate - cell
    }
  }
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 256, height)
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 2, gl.RGBA, gl.FLOAT, strip)
  const sampleEnd = lut.kind === '1d' ? height - 1 : height
  for (let row = 2; row < sampleEnd; row += STRIP_ROWS) {
    const rows = Math.min(STRIP_ROWS, sampleEnd - row)
    let offset = (row - 2) * 256 * 3
    for (let i = 0; i < rows * 1024 && offset < lut.samples.length; i += 4) {
      strip[i] = lut.samples[offset++]
      strip[i + 1] = lut.samples[offset++]
      strip[i + 2] = lut.samples[offset++]
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, 256, rows, gl.RGBA, gl.FLOAT, strip)
  }
}

// Only 256 input values per channel. Refresh this row when strength changes,
// independent of the immutable samples. Reserve the ramp, float row and the
// CPU oracle's three binary64 mapped channels within the texture budget.
const ROUNDING_BYTES = 256 * 4 * (1 + Float32Array.BYTES_PER_ELEMENT) + 3 * Float64Array.BYTES_PER_ELEMENT
function uploadLinearRounding(gl: WebGL2RenderingContext, lut: DecodedColorLut, strength: number, row: number): void {
  const ramp = new Uint8ClampedArray(256 * 4)
  for (let code = 0; code < 256; code++) {
    ramp.fill(code, 4 * code, 4 * code + 3)
    ramp[4 * code + 3] = 255
  }
  applyColorLut(ramp, lut, strength)
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, 256, 1, gl.RGBA, gl.FLOAT, new Float32Array(ramp))
}

export function supportsGpuPixelEffects(effects: readonly CanvasPixelEffect[], geometry: PixelEffectGeometry): boolean {
  if (!effects.length || effects.length > EFFECT_STACK_LIMITS.maxEffectsPerClip || pixelWorkGeometryError(geometry)) return false
  let passes = 0
  for (const effect of effects) {
    if (!gpuPixelStage(effect)) return false
    if (effect.kind === 'cube-lut' && !(effect.params.strength >= 0 && effect.params.strength <= 1)) return false
    if (effect.kind === 'box-blur') {
      const radius = Number(effect.params.radius)
      if (!(radius >= 0 && radius <= MAX_RADIUS)
        || spatialRadius(radius, geometry.surfaceWidth, geometry.projectWidth) > MAX_RADIUS
        || spatialRadius(radius, geometry.surfaceHeight, geometry.projectHeight) > MAX_RADIUS) return false
      passes += 2
    } else passes++
  }
  return passes * geometry.surfaceWidth * geometry.surfaceHeight <= COLOR_LUT_LIMITS.pixelStageVisits
}

interface Options {
  readonly createCanvas?: () => OffscreenCanvas
  readonly includeExportReadback?: boolean
  readonly retainedLensBytes?: () => number
}

type LookupTexture = { readonly texture: WebGLTexture; readonly bytes: number; strength?: number }
type Target = { readonly texture: WebGLTexture; readonly framebuffer: WebGLFramebuffer }

/** One lazy context for a serial render owner. A lost context is never reused. */
export class WebGl2PixelEffectsBackend implements PixelEffectsGpuProvider {
  private readonly options: Options
  private canvas: OffscreenCanvas | null = null
  private gl: WebGL2RenderingContext | null = null
  private program: WebGLProgram | null = null
  private readonly uniforms = new Map<string, WebGLUniformLocation>()
  private readonly targets: Target[] = []
  private readonly lookups = new Map<object, LookupTexture>()
  private maximumTextureSize = 0
  private lookupBytes = 0
  private disposed = false
  private readonly onLost = () => this.dispose()

  constructor(options: Options = {}) { this.options = options }

  private initialize(): WebGL2RenderingContext {
    if (this.gl) return this.gl
    const canvas = this.canvas = this.options.createCanvas?.() ?? new OffscreenCanvas(1, 1)
    canvas.addEventListener('webglcontextlost', this.onLost)
    const gl = this.gl = canvas.getContext('webgl2', {
      alpha: true, antialias: false, depth: false, stencil: false, desynchronized: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance',
    })
    if (!gl || gl.isContextLost()) throw new Error('WebGL2 unavailable')
    if ([gl.RED_BITS, gl.GREEN_BITS, gl.BLUE_BITS, gl.ALPHA_BITS].some((p) => gl.getParameter(p) !== 8)) {
      throw new Error('WebGL2 pixel effects require RGBA8')
    }
    this.maximumTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE)
    this.program = link(gl)
    gl.useProgram(this.program)
    gl.disable(gl.BLEND)
    gl.disable(gl.DITHER)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0)
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
    gl.uniform1i(this.uniform('uSource'), 0)
    check(gl)
    return gl
  }

  private uniform(name: string): WebGLUniformLocation {
    const known = this.uniforms.get(name)
    if (known) return known
    const location = this.gl!.getUniformLocation(this.program!, name)
    if (location === null) throw new Error(`Missing pixel effect uniform ${name}`)
    this.uniforms.set(name, location)
    return location
  }

  private prepareTargets(gl: WebGL2RenderingContext, w: number, h: number): void {
    const canvas = this.canvas!
    if (this.targets.length && canvas.width === w && canvas.height === h) return
    this.releaseStorage()
    canvas.width = w
    canvas.height = h
    if (gl.drawingBufferWidth !== w || gl.drawingBufferHeight !== h) throw new Error('WebGL2 drawing buffer was limited')
    gl.viewport(0, 0, w, h)
    gl.activeTexture(gl.TEXTURE0)
    for (let i = 0; i < 2; i++) {
      const texture = createTexture(gl)
      let framebuffer: WebGLFramebuffer | null = null
      try {
        framebuffer = gl.createFramebuffer()
        if (!framebuffer) throw new Error('Cannot create pixel effect framebuffer')
      } catch (error) {
        gl.deleteTexture(texture)
        throw error
      }
      this.targets.push({ texture, framebuffer })
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete pixel effect framebuffer')
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    check(gl)
  }

  private bindLookup(gl: WebGL2RenderingContext, lookup: ColorLookup, strength: number, limit: number): boolean {
    const key = lookup.token
    gl.activeTexture(gl.TEXTURE1)
    const linear = lookup.kind === 'lut' && lookup.value.kind === '1d'
    const height = lookup.kind === 'channels' ? 1 : (linear ? 3 : 2) + Math.ceil(lookup.value.samples.length / (3 * 256))
    const existing = this.lookups.get(key)
    if (existing) {
      this.lookups.delete(key)
      this.lookups.set(key, existing)
      gl.bindTexture(gl.TEXTURE_2D, existing.texture)
      if (linear && existing.strength !== strength) {
        uploadLinearRounding(gl, lookup.value, strength, height - 1)
        existing.strength = strength
        check(gl)
      }
      return true
    }
    const bytes = 256 * height * (lookup.kind === 'channels' ? 4 : 16)
    const needed = bytes + (lookup.kind === 'channels' ? bytes : STRIP_BYTES)
    if (needed > limit) return false
    while (this.lookupBytes + needed > limit || this.lookups.size >= COLOR_LUT_LIMITS.runtimeEntries) {
      const [oldest, entry] = this.lookups.entries().next().value!
      gl.deleteTexture(entry.texture)
      this.lookups.delete(oldest)
      this.lookupBytes -= entry.bytes
    }
    const texture = createTexture(gl)
    this.lookups.set(key, { texture, bytes, strength })
    this.lookupBytes += bytes
    if (lookup.kind === 'channels') {
      const rgba = new Uint8Array(256 * 4)
      for (let i = 0; i < 256; i++) {
        for (let channel = 0; channel < 3; channel++) rgba[4 * i + channel] = lookup.value[channel][i]
        rgba[4 * i + 3] = 255
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
    } else {
      uploadLut(gl, lookup.value, height)
      if (linear) uploadLinearRounding(gl, lookup.value, strength, height - 1)
    }
    check(gl)
    return true
  }

  render(
    source: CanvasImageSource,
    effects: readonly CanvasPixelEffect[],
    geometry: PixelEffectGeometry,
    runtime?: ColorGradingRuntime,
  ): OffscreenCanvas | null {
    if (this.disposed || !supportsGpuPixelEffects(effects, geometry)) return null
    const { surfaceWidth: w, surfaceHeight: h } = geometry
    if (!('width' in source) || source.width !== w || source.height !== h) return null
    if (!runtime && effects.some(isColorGradingPixel)) return null
    // A 3D lookup interpolates binary64 samples as float32. Even one
    // rounding step (127 vs 128) can become a full-scale error downstream.
    // Decline the entire stack while the original Canvas pixels are intact.
    for (let i = 0; i < effects.length - 1; i++) {
      const effect = effects[i]
      if (effect.kind !== 'cube-lut') continue
      const lookup = runtime!.borrowLookup(effect)
      if (lookup.kind === 'lut' && lookup.value.kind === '3d') return null
    }
    const budget = renderWorkSurfaceBudget(w, h, {
      additionalOwnedBytes: pixelEffectsGpuSurfaceBytes(geometry) + (runtime ? COLOR_LUT_LIMITS.runtimeBytes : 0),
      includeExportReadback: this.options.includeExportReadback,
      lensReusableBytes: this.options.retainedLensBytes?.(),
    })
    if (!budget.allowed) return null
    const limit = runtime
      ? Math.max(0, Math.min(COLOR_LUT_LIMITS.runtimeBytes, MAX_RENDER_AGGREGATE_SURFACE_BYTES - budget.aggregateBytes) - ROUNDING_BYTES)
      : 0
    try {
      const gl = this.initialize()
      check(gl)
      if (Math.max(256, w, h) > this.maximumTextureSize) return null
      if (this.lookupBytes > limit) this.releaseStorage()
      this.prepareTargets(gl, w, h)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.targets[0].texture)
      // Match WebGL's bottom-left origin once. All subsequent passes use the
      // same integer texel coordinates, including the final canvas draw.
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source as TexImageSource)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0)
      check(gl)
      let input = 0
      for (let i = 0; i < effects.length; i++) {
        const effect = effects[i]
        let mode: number
        if (isColorGradingPixel(effect)) {
          const lookup = runtime!.borrowLookup(effect)
          if (!this.bindLookup(gl, lookup, effect.params.strength, limit)) return null
          gl.uniform1i(this.uniform('uLookup'), 1)
          if (lookup.kind === 'channels') mode = MODE.channels
          else {
            mode = lookup.value.kind === '1d' ? MODE.linear : MODE.tetrahedral
            gl.uniform1i(this.uniform('uEdge'), lookup.value.size)
            gl.uniform1f(this.uniform('uStrength'), effect.params.strength)
          }
        } else {
          gl.uniform1i(this.uniform('uLookup'), 0)
          if (effect.kind === 'color-adjust') {
            const { exposure, contrast, saturation, temperature, tint } = effect.params
            mode = MODE.correct
            gl.uniform3f(this.uniform('uCorrection'), 2 ** exposure, 1 + contrast, 1 + saturation)
            gl.uniform3f(this.uniform('uBalance'), 2 ** (temperature * 0.5), 2 ** (tint * 0.125), 2 ** (-tint * 0.25))
          } else if (effect.kind === 'box-blur') mode = MODE.blur
          else if (effect.kind === 'sharpen') {
            mode = MODE.sharpen
            gl.uniform1f(this.uniform('uStrength'), Number(effect.params.amount))
            gl.uniform2f(this.uniform('uScale'), Math.min(1, w / geometry.projectWidth), Math.min(1, h / geometry.projectHeight))
          } else if (effect.kind === 'vignette') {
            mode = MODE.vignette
            gl.uniform3f(this.uniform('uVignette'), Number(effect.params.strength), Number(effect.params.radius), Number(effect.params.softness))
          } else return null
        }
        gl.uniform1i(this.uniform('uMode'), mode)
        const passes = effect.kind === 'box-blur' ? 2 : 1
        for (let axis = 0; axis < passes; axis++) {
          if (effect.kind === 'box-blur') {
            const radius = Number(effect.params.radius)
            gl.uniform2i(this.uniform('uAxis'), 1 - axis, axis)
            gl.uniform1i(this.uniform('uRadius'), axis === 0
              ? spatialRadius(radius, w, geometry.projectWidth)
              : spatialRadius(radius, h, geometry.projectHeight))
          }
          const last = i === effects.length - 1 && axis === passes - 1
          gl.activeTexture(gl.TEXTURE0)
          gl.bindTexture(gl.TEXTURE_2D, this.targets[input].texture)
          input = 1 - input
          gl.bindFramebuffer(gl.FRAMEBUFFER, last ? null : this.targets[input].framebuffer)
          gl.drawArrays(gl.TRIANGLES, 0, 3)
        }
      }
      check(gl)
      return this.canvas
    } catch {
      // No target pixels have changed. A fresh owner may try again.
      this.dispose()
      return null
    }
  }

  ledger() {
    return { entries: this.lookups.size, lookupBytes: this.lookupBytes, disposed: this.disposed,
      surfaceBytes: this.targets.length && this.canvas ? pixelEffectsGpuSurfaceBytes({
        surfaceWidth: this.canvas.width, surfaceHeight: this.canvas.height,
      }) : 0 }
  }

  /** Drop optional storage before a resize, CPU readback or lens allocation. */
  releaseStorage(): void {
    const gl = this.gl
    if (gl) {
      for (const { texture, framebuffer } of this.targets) {
        gl.deleteFramebuffer(framebuffer)
        gl.deleteTexture(texture)
      }
      for (const { texture } of this.lookups.values()) gl.deleteTexture(texture)
    }
    this.targets.length = 0
    this.lookups.clear()
    this.lookupBytes = 0
    if (this.canvas && (this.canvas.width !== 1 || this.canvas.height !== 1)) {
      this.canvas.width = 1
      this.canvas.height = 1
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.canvas?.removeEventListener?.('webglcontextlost', this.onLost)
    this.releaseStorage()
    const gl = this.gl
    if (gl) {
      gl.useProgram(null)
      if (this.program) gl.deleteProgram(this.program)
      if (!gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
    this.uniforms.clear()
    this.program = null
    this.gl = null
    this.canvas = null
  }
}
