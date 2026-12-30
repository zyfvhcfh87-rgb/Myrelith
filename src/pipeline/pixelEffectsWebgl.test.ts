import { describe, expect, test, vi } from 'vitest'
import { DEFAULT_COLOR_CURVES, materializeCurveChannels } from '../domain/colorCurves'
import { COLOR_LUT_LIMITS, parseCube, portableColorLut } from '../domain/colorLut'
import { DEFAULT_COLOR_WHEELS } from '../domain/colorWheels'
import { createColorAdjustEffect, type CanvasPixelEffect } from '../domain/effectStack'
import { createPluginVideoEffectContributionSnapshot } from '../domain/pluginVideoEffectStagePlan'
import { createTimelineDoc, DEFAULT_PROJECT_SETTINGS } from '../domain/projectSettings'
import { MAX_RENDER_AGGREGATE_SURFACE_BYTES } from '../domain/renderSurfaceBudget'
import type { EffectDescriptor } from '../domain/schema'
import { videoCompositionPlanAtFrame } from '../domain/videoCompositionPlan'
import { attributeClip } from '../test/clipAttributeFixtures'
import { createRenderWorkerCore } from '../workers/renderWorker/core'
import type { RenderWorkerEnv } from '../workers/renderWorker/contracts'
import { ColorGradingRuntime } from './colorGradingRuntime'
import { createExportRenderSurfaces } from './export-render-surfaces'
import { supportsGpuPixelEffects, WebGl2PixelEffectsBackend } from './pixelEffectsWebgl'
import { compositeFrame, type Composite2D, type PixelEffectsGpuProvider } from './render'

const geometry = { surfaceWidth: 4, surfaceHeight: 2, projectWidth: 8, projectHeight: 4 }
const input = { width: 4, height: 2 } as OffscreenCanvas
const adjust: CanvasPixelEffect = { kind: 'color-adjust', params: { exposure: 1, contrast: 0.1, saturation: -0.5, temperature: 0.5, tint: 0.2 } }
const curves: CanvasPixelEffect = { kind: 'rgb-curves', params: { ...DEFAULT_COLOR_CURVES, red: '[[0,1],[1,0]]' } }
const blur: CanvasPixelEffect = { kind: 'box-blur', params: { radius: 5 } }
const sharpen: CanvasPixelEffect = { kind: 'sharpen', params: { amount: 1.3 } }
const vignette: CanvasPixelEffect = { kind: 'vignette', params: { strength: 0.8, radius: 0.5, softness: 0.2 } }
const lut = (lutId: string): CanvasPixelEffect => ({ kind: 'cube-lut', params: { lutId, strength: 0.75 } })
const wheel = (gainR: number): CanvasPixelEffect => ({ kind: 'lift-gamma-gain', params: { ...DEFAULT_COLOR_WHEELS, gainR } })

/** Track handles by identity. A double delete is just as visible as a leak. */
function webgl() {
  let id = 0, lost = false
  const created: object[] = [], deleted: object[] = []
  const allocate = () => {
    const handle = { id: ++id }
    created.push(handle)
    return handle
  }
  const remove = (value: object) => { deleted.push(value) }
  const canvas = Object.assign(new EventTarget(), { width: 1, height: 1, getContext: vi.fn() })
  const loseContext = vi.fn(() => { lost = true })
  const gl = {
    NO_ERROR: 0, MAX_TEXTURE_SIZE: 1, TEXTURE_2D: 2, FRAMEBUFFER: 3, FRAMEBUFFER_COMPLETE: 4,
    TEXTURE0: 5, TEXTURE1: 6, RGBA8: 7, RGBA32F: 8, FLOAT: 9, RGBA: 10, UNSIGNED_BYTE: 11,
    TEXTURE_MIN_FILTER: 12, TEXTURE_MAG_FILTER: 13, NEAREST: 14, FRAGMENT_SHADER: 15,
    VERTEX_SHADER: 16, UNPACK_FLIP_Y_WEBGL: 17, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 18,
    get drawingBufferWidth() { return canvas.width },
    get drawingBufferHeight() { return canvas.height },
    getParameter: vi.fn((name: number): number => name === 1 ? 8192 : 8),
    getExtension: vi.fn(() => ({ loseContext })), isContextLost: () => lost,
    getError: vi.fn(() => 0), getShaderParameter: vi.fn(() => true), getProgramParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(), getProgramInfoLog: vi.fn(),
    createShader: vi.fn(allocate), deleteShader: vi.fn(remove), shaderSource: vi.fn(), compileShader: vi.fn(),
    createProgram: vi.fn(allocate), deleteProgram: vi.fn(remove), useProgram: vi.fn(),
    attachShader: vi.fn(), linkProgram: vi.fn(), disable: vi.fn(), viewport: vi.fn(),
    createTexture: vi.fn(allocate), deleteTexture: vi.fn(remove), bindTexture: vi.fn(), activeTexture: vi.fn(),
    texImage2D: vi.fn(), texSubImage2D: vi.fn(), texStorage2D: vi.fn(), texParameteri: vi.fn(), pixelStorei: vi.fn(),
    createFramebuffer: vi.fn(allocate), deleteFramebuffer: vi.fn(remove), bindFramebuffer: vi.fn(),
    framebufferTexture2D: vi.fn(), checkFramebufferStatus: vi.fn(() => 4),
    getUniformLocation: vi.fn((_program: object, name: string) => name),
    uniform1i: vi.fn(), uniform2i: vi.fn(), uniform1f: vi.fn(), uniform2f: vi.fn(), uniform3f: vi.fn(),
    drawArrays: vi.fn(), readPixels: vi.fn(),
  }
  canvas.getContext.mockReturnValue(gl)
  const createCanvas = vi.fn(() => canvas as unknown as OffscreenCanvas)
  const gpu = new WebGl2PixelEffectsBackend({ createCanvas })
  const expectReleased = () => {
    expect(deleted).toHaveLength(created.length)
    expect(new Set(deleted)).toEqual(new Set(created))
    expect(canvas).toMatchObject({ width: 1, height: 1 })
    expect(gpu.ledger()).toMatchObject({ surfaceBytes: 0, entries: 0, lookupBytes: 0 })
  }
  return { gpu, gl, canvas, createCanvas, loseContext, expectReleased }
}

describe('WebGL2 pixel effects', () => {
  test('admits only bounded whole stacks and refuses unsafe allocations before creating a context', () => {
    const { gpu, createCanvas } = webgl()
    expect(supportsGpuPixelEffects([adjust, blur, sharpen, vignette, curves, wheel(2), lut('id')], geometry)).toBe(true)
    for (const kind of ['mask', 'chroma-key', 'drop-shadow', 'outline', 'plugin', 'future']) {
      expect(gpu.render(input, [adjust, { kind, params: {} } as CanvasPixelEffect, blur], geometry)).toBeNull()
    }
    expect(gpu.render(input, [], geometry)).toBeNull()
    expect(gpu.render(input, [curves], geometry)).toBeNull()
    expect(gpu.render(input, [adjust], { ...geometry, surfaceWidth: 1.5 })).toBeNull()
    expect(gpu.render(input, [adjust], { ...geometry, projectWidth: 0 })).toBeNull()
    expect(gpu.render(input, [adjust], { ...geometry, surfaceHeight: 1 })).toBeNull()
    expect(gpu.render(input, [adjust], { ...geometry, surfaceWidth: 16385 })).toBeNull()
    expect(gpu.render(input, [{ kind: 'box-blur', params: { radius: 33 } }], geometry)).toBeNull()
    expect(supportsGpuPixelEffects([blur], { ...geometry, surfaceWidth: 256 })).toBe(false)
    expect(supportsGpuPixelEffects(Array(257).fill(adjust), geometry)).toBe(false)
    expect(supportsGpuPixelEffects(Array(17).fill(adjust), { ...geometry, surfaceWidth: 3840, surfaceHeight: 2160 })).toBe(false)
    const full = new WebGl2PixelEffectsBackend({ createCanvas, includeExportReadback: true,
      retainedLensBytes: () => MAX_RENDER_AGGREGATE_SURFACE_BYTES - 8 * 4 * 2 * 4 + 1 })
    expect(full.render(input, [adjust], geometry)).toBeNull()
    expect(createCanvas).not.toHaveBeenCalled()
    full.dispose()
    gpu.dispose()
  })

  test('uploads once, ping-pongs complete RGBA8 stages and publishes only the final pass', () => {
    const { gpu, canvas, gl, loseContext, expectReleased } = webgl()
    const runtime = new ColorGradingRuntime()
    try {
      expect(gpu.render(input, [adjust, curves, blur, sharpen, vignette], geometry, runtime)).toBe(canvas)
      expect(canvas.getContext).toHaveBeenCalledWith('webgl2', expect.objectContaining({
        alpha: true, antialias: false, desynchronized: false, premultipliedAlpha: false, preserveDrawingBuffer: false,
      }))
      const fragment = gl.shaderSource.mock.calls[1][1]
      expect(fragment).toContain('#version 300 es')
      expect(fragment).toContain('texelFetch')
      expect(fragment).toContain('0.2126, 0.7152, 0.0722')
      expect(fragment).toContain('f.r >= f.g')
      expect(gl.uniform3f).toHaveBeenCalledWith('uCorrection', 2, 1.1, 0.5)
      expect(gl.uniform3f).toHaveBeenCalledWith('uBalance', 2 ** 0.25, 2 ** 0.025, 2 ** -0.05)
      expect(gl.uniform2f).toHaveBeenCalledWith('uScale', 0.5, 0.5)
      expect(gl.uniform2i.mock.calls).toEqual([['uAxis', 1, 0], ['uAxis', 0, 1]])
      expect(gl.uniform1i).toHaveBeenCalledWith('uRadius', 3)
      expect(gl.uniform3f).toHaveBeenCalledWith('uVignette', 0.8, 0.5, 0.2)
      expect(gl.texParameteri).toHaveBeenCalledWith(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      expect(gl.texImage2D.mock.calls.filter((args) => args.at(-1) === input)).toHaveLength(1)
      const table = gl.texImage2D.mock.calls.find((args) => args[3] === 256)
      expect(table?.slice(2, 5)).toEqual([gl.RGBA8, 256, 1])
      const expected = materializeCurveChannels(curves.params)
      for (let i = 0; i < 256; i++) expect([...table![8].slice(i * 4, i * 4 + 4)]).toEqual([...expected.map((c) => c[i]), 255])
      const [a, b] = gl.createFramebuffer.mock.results.map((r) => r.value)
      expect(gl.bindFramebuffer.mock.calls.slice(-6).map((args) => args[1])).toEqual([b, a, b, a, b, null])
      expect(gl.drawArrays).toHaveBeenCalledTimes(6)
      expect(gl.readPixels).not.toHaveBeenCalled()
      expect(gpu.render(input, [curves], geometry, runtime)).toBe(canvas)
      expect(gl.createTexture).toHaveBeenCalledTimes(3)
      expect(gpu.ledger()).toMatchObject({ entries: 1, lookupBytes: 1024, surfaceBytes: 96 })
      gpu.releaseStorage()
      expect(gpu.ledger()).toMatchObject({ disposed: false, entries: 0, surfaceBytes: 0 })
      expect(gpu.render(input, [adjust], geometry)).toBe(canvas)
      expect(gl.createProgram).toHaveBeenCalledTimes(1)
    } finally { gpu.dispose(); gpu.dispose(); runtime.dispose() }
    expect(loseContext).toHaveBeenCalledTimes(1)
    expectReleased()
  })

  test('keeps animated tables in access order and evicts before crossing 256 entries', () => {
    const { gpu, gl, canvas, expectReleased } = webgl()
    const runtime = new ColorGradingRuntime()
    try {
      const render = (i: number) => expect(gpu.render(input, [wheel(i / 100)], geometry, runtime)).toBe(canvas)
      for (let i = 0; i < 256; i++) render(i)
      render(0)
      render(256)
      expect(gpu.ledger()).toMatchObject({ entries: 256, lookupBytes: 256 * 1024 })
      expect(gl.deleteTexture).toHaveBeenCalledExactlyOnceWith(gl.createTexture.mock.results[3].value)
      expect(gl.deleteTexture.mock.invocationCallOrder[0]).toBeLessThan(gl.createTexture.mock.invocationCallOrder.at(-1)!)
    } finally { gpu.dispose(); runtime.dispose() }
    expectReleased()
  })

  test('updates only the 1D tie row when strength changes and releases a failed upload', () => {
    const { gpu, gl, canvas, expectReleased } = webgl()
    const runtime = new ColorGradingRuntime()
    try {
      runtime.setCatalog([portableColorLut('linear', 'Linear', parseCube('LUT_1D_SIZE 2\n0 0 0\n0 0 0'))])
      const render = (strength: number) => gpu.render(input, [{ kind: 'cube-lut', params: { lutId: 'linear', strength } }], geometry, runtime)
      expect(render(0.87)).toBe(canvas)
      // Binary64 gives 6.499999999999998 for red code 50. Nearest float
      // arithmetic alone rounds that to 7, amplified at low alpha.
      expect(gl.texSubImage2D.mock.calls.at(-1)![8][50 * 4]).toBe(6)
      const uploads = gl.texSubImage2D.mock.calls.length
      expect(render(0.87)).toBe(canvas)
      expect(gl.texSubImage2D).toHaveBeenCalledTimes(uploads)
      expect(render(0.5)).toBe(canvas)
      expect(gl.texSubImage2D).toHaveBeenCalledTimes(uploads + 1)
      expect(gl.texSubImage2D.mock.calls.at(-1)![8][50 * 4]).toBe(25)
      expect(gl.texStorage2D).toHaveBeenCalledTimes(1)
      gl.texSubImage2D.mockImplementationOnce(() => { throw new Error('injected LUT upload failure') })
      expect(render(0.4)).toBeNull()
      expect(gpu.ledger().disposed).toBe(true)
    } finally { gpu.dispose(); runtime.dispose() }
    expectReleased()
  })

  test('declines non-final 3D lookups before allocation without retiring the GPU', () => {
    const { gpu, canvas, createCanvas } = webgl()
    const runtime = new ColorGradingRuntime()
    try {
      runtime.setCatalog([
        portableColorLut('cube', 'Cube', parseCube('LUT_3D_SIZE 2\n' + '0.49999999 0.49999999 0.49999999\n'.repeat(8))),
        portableColorLut('linear', 'Linear', parseCube('LUT_1D_SIZE 2\n1 1 1\n0 0 0')),
      ])
      for (const next of [lut('linear'), curves, sharpen, blur]) {
        expect(gpu.render(input, [adjust, lut('cube'), next], geometry, runtime)).toBeNull()
      }
      expect(createCanvas).not.toHaveBeenCalled()
      expect(gpu.render(input, [lut('linear'), lut('cube')], geometry, runtime)).toBe(canvas)
    } finally { gpu.dispose(); runtime.dispose() }
  })

  test('bounds float textures including staging, and catalog replacement cannot reuse stale LUTs', () => {
    const { gpu, gl, canvas, expectReleased } = webgl()
    const runtime = new ColorGradingRuntime()
    try {
      const records = Array.from({ length: 4 }, (_, i) => portableColorLut('c' + i, 'Cube', {
        kind: '3d', title: '', size: 33, domainMin: [0, 0, 0], domainMax: [1, 1, 1],
        samples: new Float64Array(33 ** 3 * 3).fill(i / 4),
      }))
      runtime.setCatalog(records)
      for (const { id } of records) expect(gpu.render(input, [lut(id)], geometry, runtime)).toBe(canvas)
      expect(gl.texStorage2D).toHaveBeenCalledWith(gl.TEXTURE_2D, 1, gl.RGBA32F, 256, 143)
      expect(gl.uniform1i).toHaveBeenCalledWith('uEdge', 33)
      expect(gl.uniform1f).toHaveBeenCalledWith('uStrength', 0.75)
      expect(gpu.ledger().entries).toBe(3)
      expect(gpu.ledger().lookupBytes).toBeLessThanOrEqual(COLOR_LUT_LIMITS.runtimeBytes)
      expect(gl.deleteTexture).toHaveBeenCalledExactlyOnceWith(gl.createTexture.mock.results[2].value)
      runtime.setCatalog([portableColorLut('c3', 'Replacement', parseCube('LUT_1D_SIZE 2\n1 1 1\n0 0 0'))])
      expect(gpu.render(input, [lut('c3')], geometry, runtime)).toBe(canvas)
      expect(gl.texStorage2D).toHaveBeenCalledTimes(5)
      expect(gl.uniform1i).toHaveBeenCalledWith('uEdge', 2)
    } finally { gpu.dispose(); runtime.dispose() }
    expectReleased()
  })

  test.each(['unavailable', 'compile', 'link', 'allocation', 'framebuffer', 'upload', 'draw', 'loss-before', 'loss-after', 'loss-event'])(
    'retires the owner on %s and frees even partial allocations', (failure) => {
      const { gpu, gl, canvas, createCanvas, loseContext, expectReleased } = webgl()
      if (failure === 'unavailable') canvas.getContext.mockReturnValueOnce(null)
      if (failure === 'compile') gl.getShaderParameter.mockReturnValueOnce(true).mockReturnValueOnce(false)
      if (failure === 'link') gl.getProgramParameter.mockReturnValue(false)
      if (failure === 'allocation') gl.createFramebuffer.mockImplementationOnce(() => { throw new Error('out of memory') })
      if (failure === 'framebuffer') gl.checkFramebufferStatus.mockReturnValueOnce(4).mockReturnValueOnce(0)
      if (failure === 'upload') gl.texImage2D.mockImplementation(() => { throw new Error('injected upload failure') })
      if (failure === 'draw') gl.drawArrays.mockImplementation(() => gl.getError.mockReturnValue(1285))
      if (failure === 'loss-before') loseContext()
      if (failure === 'loss-after') gl.drawArrays.mockImplementation(() => loseContext())
      if (failure === 'loss-event') {
        expect(gpu.render(input, [adjust], geometry)).toBe(canvas)
        loseContext()
        canvas.dispatchEvent(new Event('webglcontextlost'))
        expect(gpu.ledger().disposed).toBe(true)
      }
      expect(gpu.render(input, [adjust], geometry)).toBeNull()
      expect(gpu.render(input, [adjust], geometry)).toBeNull()
      gpu.dispose()
      expect(gpu.ledger().disposed).toBe(true)
      expect(createCanvas).toHaveBeenCalledTimes(1)
      expectReleased()
    },
  )

  test('checks the actual hardware texture limit before resizing and can serve a smaller request', () => {
    const { gpu, gl, canvas, expectReleased } = webgl()
    gl.getParameter.mockImplementation((p) => p === gl.MAX_TEXTURE_SIZE ? 2048 : 8)
    expect(gpu.render({ ...input, width: 2049 }, [adjust], { ...geometry, surfaceWidth: 2049 })).toBeNull()
    expect(canvas.width).toBe(1)
    expect(gl.createTexture).not.toHaveBeenCalled()
    expect(gpu.render(input, [adjust], geometry)).toBe(canvas)
    gpu.dispose()
    expectReleased()
  })
})

function makeSurface() {
  const canvas = { width: 4, height: 2, getContext: vi.fn() }
  const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(Array(8).fill([10, 20, 30, 255]).flat()) }) as ImageData)
  const putImageData = vi.fn()
  const drawImage = vi.fn()
  const ctx: Composite2D = {
    canvas: canvas as unknown as OffscreenCanvas, getImageData, putImageData, drawImage,
    globalAlpha: 1, globalCompositeOperation: 'source-over', filter: 'none', fillStyle: '',
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(), rotate: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn(),
  }
  canvas.getContext.mockReturnValue(ctx)
  return { canvas: canvas as unknown as OffscreenCanvas, ctx, getImageData, putImageData, drawImage }
}

function documentWithBus() {
  const doc = structuredClone(createTimelineDoc('GPU test', DEFAULT_PROJECT_SETTINGS, 'root'))
  doc.width = 4
  doc.height = 2
  const correction = createColorAdjustEffect('adjust')
  correction.params.exposure = 1
  doc.masterVideoEffects = [correction]
  return doc
}

describe('compositor GPU integration', () => {
  test('batches a complete stack, and a rejected GPU draw retries original pixels once', async () => {
    const doc = documentWithBus()
    doc.masterVideoEffects!.push({ id: 'blur', type: 'builtin.box-blur', version: 1, enabled: true, params: { radius: 2 } })
    const plan = videoCompositionPlanAtFrame(doc, 0, new Map())
    const output = makeSurface(), leg = makeSurface(), group = makeSurface()
    const render = vi.fn<PixelEffectsGpuProvider['render']>(() => input)
    const releaseStorage = vi.fn()
    const run = () => compositeFrame(doc, plan, output.ctx, { getFrame: async () => null },
      { get: () => ({ leg, group }), pixelEffectsGpu: { render, releaseStorage } })
    await run()
    expect(render).toHaveBeenCalledTimes(1)
    expect(render.mock.calls[0][0]).toBe(leg.canvas)
    expect(render.mock.calls[0][1].map((e) => e.kind)).toEqual(['color-adjust', 'box-blur'])
    expect(leg.getImageData).not.toHaveBeenCalled()
    expect(leg.putImageData).not.toHaveBeenCalled()
    expect(leg.drawImage).toHaveBeenCalledWith(input, 0, 0)
    leg.drawImage.mockImplementation((source) => { if (source === input) throw new Error('injected loss') })
    await run()
    expect(leg.getImageData).toHaveBeenCalledTimes(1)
    expect(leg.putImageData).toHaveBeenCalledTimes(1)
    expect(releaseStorage.mock.invocationCallOrder[0]).toBeLessThan(leg.getImageData.mock.invocationCallOrder[0])
    expect([...leg.putImageData.mock.calls[0][0].data.slice(0, 4)]).toEqual([20, 40, 60, 255])
    render.mockImplementationOnce(() => { throw new Error('injected WebGL failure') })
    await run()
    expect(leg.getImageData).toHaveBeenCalledTimes(2)
    expect(leg.putImageData).toHaveBeenCalledTimes(2)
  })

  test('executes a mixed unsupported stack entirely on the CPU', async () => {
    const doc = documentWithBus()
    doc.masterVideoEffects!.push({ id: 'shadow', type: 'builtin.drop-shadow', version: 1, enabled: true, params: { opacity: 0.5 } })
    const output = makeSurface(), leg = makeSurface(), group = makeSurface()
    const { gpu, createCanvas } = webgl()
    try {
      await compositeFrame(doc, videoCompositionPlanAtFrame(doc, 0, new Map()), output.ctx, { getFrame: async () => null },
        { get: () => ({ leg, group }), pixelEffectsGpu: gpu })
      expect(createCanvas).not.toHaveBeenCalled()
      expect(leg.getImageData).toHaveBeenCalledTimes(1)
      expect([...leg.putImageData.mock.calls[0][0].data.slice(0, 4)]).toEqual([20, 40, 60, 255])
    } finally { gpu.dispose() }
  })

  test('leaves built-in / plugin / built-in execution transactional with one CPU readback', async () => {
    const doc = documentWithBus()
    const before = doc.masterVideoEffects![0]
    doc.masterVideoEffects = []
    const plugin: EffectDescriptor = { id: 'p', type: 'plugin:com.example.fixture/fixture', version: 1, enabled: true, params: {} }
    doc.tracks[0].clips = [{ ...attributeClip('picture'), effects: [before, plugin, { ...before, id: 'after' }] }]
    const catalog = createPluginVideoEffectContributionSnapshot(1, [{
      signerFingerprint: `sha256:${'1'.repeat(64)}`, packageDigest: `sha256:${'2'.repeat(64)}`,
      pluginId: 'com.example.fixture', pluginVersion: '1.0.0', kind: 'video-effect', contributionVersion: 1,
      contributionId: 'fixture', contributionName: 'Fixture', descriptorVersion: 1, entrypoint: 'fixture',
      parameters: [], availability: 'ready', detail: 'Ready.',
    }])
    const plan = videoCompositionPlanAtFrame(doc, 0, new Map(), catalog)
    const output = makeSurface(), leg = makeSurface(), group = makeSurface()
    const render = vi.fn(), releaseStorage = vi.fn()
    const result = await compositeFrame(doc, plan, output.ctx, { getFrame: async () => input as unknown as ImageBitmap },
      { get: () => ({ leg, group }), pixelEffectsGpu: { render, releaseStorage } }, undefined, null, {
        bypassPolicy: 'fail',
        applyPluginEffect: async ({ rgba }) => {
          expect([...rgba.slice(0, 4)]).toEqual([20, 40, 60, 255])
          rgba[0] = 3
          return { status: 'applied', rgba: rgba.slice() }
        },
      })
    expect(result.drawn).toEqual(['picture'])
    expect(render).not.toHaveBeenCalled()
    expect(releaseStorage).toHaveBeenCalledTimes(1)
    expect(leg.getImageData).toHaveBeenCalledTimes(1)
    expect(leg.putImageData).toHaveBeenCalledTimes(1)
    expect([...leg.putImageData.mock.calls[0][0].data.slice(0, 4)]).toEqual([6, 80, 120, 255])
  })

  test('routes a clip 3D LUT followed by a downstream track RGB curve through CPU', async () => {
    const doc = documentWithBus()
    doc.masterVideoEffects = []
    const parsed3d = parseCube('LUT_3D_SIZE 2\n' + Array(8).fill('0.49999999 0.49999999 0.49999999').join('\n'))
    const lutRecord = portableColorLut('lut-3d', 'Const 3D', parsed3d)
    const runtime = new ColorGradingRuntime()
    runtime.setCatalog([lutRecord])
    const lutEffect: EffectDescriptor = { id: 'e-lut', type: 'builtin.cube-lut', version: 1, enabled: true, params: { lutId: 'lut-3d', strength: 1 } }
    const curveEffect: EffectDescriptor = { id: 'e-curve', type: 'builtin.rgb-curves', version: 1, enabled: true, params: { ...DEFAULT_COLOR_CURVES, master: '[[0,0],[0.499,0],[0.501,1],[1,1]]' } }
    doc.tracks[0].clips = [{ ...attributeClip('picture'), effects: [lutEffect] }]
    doc.tracks[0].videoEffects = [curveEffect]
    const plan = videoCompositionPlanAtFrame(doc, 0, new Map())
    const output = makeSurface(), leg = makeSurface(), group = makeSurface()
    const render = vi.fn(), releaseStorage = vi.fn()
    try {
      await compositeFrame(
        doc,
        plan,
        output.ctx,
        { getFrame: async () => input as unknown as ImageBitmap },
        { get: () => ({ leg, group }), pixelEffectsGpu: { render, releaseStorage } },
        undefined,
        null,
        null,
        { runtime, context: runtime.context, check: () => {}, policy: 'bypass' },
      )
      expect(render).not.toHaveBeenCalled()
      expect(leg.getImageData).toHaveBeenCalled()
      expect(group.getImageData).toHaveBeenCalled()
    } finally {
      runtime.dispose()
    }
  })

  test('worker closure releases the context before acknowledging close', async () => {
    const { gl, createCanvas, loseContext, expectReleased } = webgl()
    const post = vi.fn()
    const env: RenderWorkerEnv = {
      createCanvas: () => makeSurface().canvas, createPixelEffectsCanvas: createCanvas,
      now: () => 0, post, openVideoSource: vi.fn(), decodeImage: vi.fn(), invalidateDecoderSource: vi.fn(),
      invalidateDecoderRuntime: vi.fn(), createStreamingBitmap: vi.fn(),
    }
    const worker = createRenderWorkerCore(env)
    const doc = documentWithBus()
    await worker.handleMessage({ type: 'init', canvas: makeSurface().canvas })
    await worker.handleMessage({ type: 'setDoc', doc })
    expect(createCanvas).not.toHaveBeenCalled()
    await worker.handleMessage({ type: 'renderFrame', generation: 1, requestId: 1, frame: 0, mode: 'seek', sources: [],
      plan: videoCompositionPlanAtFrame(doc, 0, new Map()) })
    expect(gl.drawArrays).toHaveBeenCalledTimes(1)
    await worker.handleMessage({ type: 'close' })
    expect(post).toHaveBeenLastCalledWith({ type: 'closed' })
    expect(loseContext.mock.invocationCallOrder[0]).toBeLessThan(post.mock.invocationCallOrder.at(-1)!)
    expectReleased()
  })

  test('finite export lazily owns and disposes a separate context exactly once', async () => {
    const { gl, createCanvas, loseContext, expectReleased } = webgl()
    let count = 0
    vi.stubGlobal('OffscreenCanvas', function () { return ++count <= 3 ? makeSurface().canvas : createCanvas() })
    try {
      const doc = documentWithBus()
      const surfaces = createExportRenderSurfaces(doc, { alpha: true, label: 'test' })
      try {
        expect(createCanvas).not.toHaveBeenCalled()
        await compositeFrame(doc, videoCompositionPlanAtFrame(doc, 0, new Map()), surfaces.ctx,
          { getFrame: async () => null }, surfaces.transitionSurfaceProvider)
        expect(gl.drawArrays).toHaveBeenCalledTimes(1)
      } finally { surfaces.release(); surfaces.release() }
      expect(loseContext).toHaveBeenCalledTimes(1)
      expectReleased()
    } finally { vi.unstubAllGlobals() }
  })
})
