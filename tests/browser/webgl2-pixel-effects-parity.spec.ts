import { expect, test } from '@playwright/test'
type CanvasPixelEffect = { kind: string; params: Record<string, string | number> }

test('WebGL2 matches the CPU pixel oracle and retries lost contexts on the CPU', async ({ page }) => {
  const problems: string[] = []
  page.on('console', (message) => {
    if (['warning', 'error'].includes(message.type())) problems.push(message.text())
  })
  page.on('pageerror', (error) => problems.push(error.message))
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const gpuModule = '/src/pipeline/pixelEffectsWebgl.ts', runtimeModule = '/src/pipeline/colorGradingRuntime.ts'
    const lutModule = '/src/domain/colorLut.ts', curvesModule = '/src/domain/colorCurves.ts', wheelsModule = '/src/domain/colorWheels.ts'
    const renderModule = '/src/pipeline/render.ts', fixtureModule = '/src/test/clipAttributeFixtures.ts'
    const settingsModule = '/src/domain/projectSettings.ts', plannerModule = '/src/domain/videoCompositionPlan.ts'
    const { WebGl2PixelEffectsBackend } = await import(gpuModule)
    const { ColorGradingRuntime } = await import(runtimeModule)
    const { parseCube, portableColorLut } = await import(lutModule)
    const { DEFAULT_COLOR_CURVES } = await import(curvesModule)
    const { DEFAULT_COLOR_WHEELS } = await import(wheelsModule)
    const presentationModule = '/src/domain/presentationProfile.ts'
    const { fullResolutionPresentationProfile } = await import(presentationModule)
    const { compositeFrame } = await import(renderModule)
    const { attributeClip } = await import(fixtureModule)
    const { createTimelineDoc, DEFAULT_PROJECT_SETTINGS } = await import(settingsModule)
    const { videoCompositionPlanAtFrame } = await import(plannerModule)

    const width = 256, height = 37
    const canvases: OffscreenCanvas[] = []
    const surface = () => {
      const canvas = new OffscreenCanvas(width, height)
      canvases.push(canvas)
      return { canvas, ctx: canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' })! }
    }
    const input = surface(), reference = surface(), actual = surface()
    const canvas = new OffscreenCanvas(1, 1)
    const gpu = new WebGl2PixelEffectsBackend({ createCanvas: () => canvas })
    const runtime = new ColorGradingRuntime()
    let bitmap: ImageBitmap | null = null
    const deltas: Record<string, { rgb: number; alpha: number }> = {}
    function compare(name: string, a: Uint8ClampedArray, b: Uint8ClampedArray) {
      let rgb = 0, alpha = 0
      for (let i = 0; i < a.length; i++) {
        const d = Math.abs(a[i] - b[i])
        if (i % 4 === 3) alpha = Math.max(alpha, d)
        else rgb = Math.max(rgb, d)
      }
      deltas[name] = { rgb, alpha }
    }
    const read = ({ ctx }: ReturnType<typeof surface>) => ctx.getImageData(0, 0, width, height)
    const pattern = (partial: boolean) => {
      const frame = input.ctx.createImageData(width, height)
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4
        frame.data[i] = (x + 23 * y) % 256
        frame.data[i + 1] = y === 0 ? x : (255 - x + 17 * y) % 256
        frame.data[i + 2] = y === 0 ? x : (137 * x + 43 * y) % 256
        frame.data[i + 3] = partial ? (x + y * 13) % 256 : 255
      }
      input.ctx.putImageData(frame, 0, 0)
    }
    try {
      const edge = 33
      const rows = ['LUT_3D_SIZE ' + edge, 'DOMAIN_MIN -0.07 0.1 0', 'DOMAIN_MAX 0.82 1 1.1']
      for (let b = 0; b < edge; b++) for (let g = 0; g < edge; g++) for (let r = 0; r < edge; r++) {
        const x = r / (edge - 1), y = g / (edge - 1), z = b / (edge - 1)
        rows.push([x * (0.25 + 0.8 * z), y * y - 0.1 * x, z * 0.7 + x * y * 0.45].join(' '))
      }
      const narrow = ['LUT_1D_SIZE 4096', 'DOMAIN_MIN 0.50196 0 0', 'DOMAIN_MAX 0.501962 1 1']
      for (let i = 0; i < 4096; i++) narrow.push([i % 2, i / 4095, 1 - i / 4095].join(' '))
      runtime.setCatalog([
        portableColorLut('half', 'Half threshold', parseCube('LUT_3D_SIZE 2\n' + '0.49999999 0.49999999 0.49999999\n'.repeat(8))),
        portableColorLut('step', 'Step', parseCube('LUT_1D_SIZE 2\nDOMAIN_MIN 0.499 0.499 0.499\nDOMAIN_MAX 0.501 0.501 0.501\n0 0 0\n1 1 1')),
        portableColorLut('narrow', 'Narrow domain', parseCube(narrow.join('\n'))),
        portableColorLut('linear', 'Linear', parseCube('LUT_1D_SIZE 4\nDOMAIN_MIN 0.1 -0.12 0\nDOMAIN_MAX 0.9 1 1\n-0.1 0.1 0.2\n0.35 0.31 0.55\n0.55 0.83 0.61\n1.2 0.95 0.91')),
        portableColorLut('tetra', 'Tetrahedral', parseCube(rows.join('\n'))),
        portableColorLut('corners', 'Corners', parseCube('LUT_3D_SIZE 2\n0 0 0\n1 0.1 0\n0.1 1 0.1\n0.8 0.2 0\n0 0 1\n1 0 0.1\n0 1 1\n1 0.9 1')),
      ])
      const correct: CanvasPixelEffect = { kind: 'color-adjust', params: { exposure: 0.28, contrast: 0.19, saturation: -0.31, temperature: 0.42, tint: -0.32 } }
      const curves: CanvasPixelEffect = { kind: 'rgb-curves', params: { ...DEFAULT_COLOR_CURVES, master: '[[0,0.12],[0.46,0.61],[1,1]]', blue: '[[0,0],[1,0.78]]', strength: 0.83 } }
      const wheels: CanvasPixelEffect = { kind: 'lift-gamma-gain', params: { ...DEFAULT_COLOR_WHEELS, liftR: -0.11, gammaG: 1.26, gainB: 0.82, strength: 0.91 } }
      const lut = (lutId: string): CanvasPixelEffect => ({ kind: 'cube-lut', params: { lutId, strength: 0.87 } })
      const blur = (radius: number): CanvasPixelEffect => ({ kind: 'box-blur', params: { radius } })
      const sharpen: CanvasPixelEffect = { kind: 'sharpen', params: { amount: 1.13 } }
      const vignette: CanvasPixelEffect = { kind: 'vignette', params: { strength: 0.64, radius: 0.24, softness: 0.63 } }
      const cases: Record<string, CanvasPixelEffect[]> = {
        correct: [correct], curves: [curves], wheels: [wheels], channels: [curves, wheels],
        linear: [lut('linear')], narrow: [lut('narrow')], tetrahedral: [lut('tetra')], ties: [lut('corners')],
        blur: [blur(3)], blurMax: [blur(32)], sharpen: [sharpen], vignette: [vignette],
        chain: [correct, curves, wheels, lut('linear'), blur(3), sharpen, vignette, lut('tetra')],
      }
      for (const partial of [false, true]) {
        pattern(partial)
        for (const [name, effects] of Object.entries(cases)) {
          const geometry = { surfaceWidth: width, surfaceHeight: height, projectWidth: width * (partial ? 2 : 1), projectHeight: height * (partial ? 2 : 1) }
          // Compare identical Canvas2D boundaries, including premultiplication.
          const cpu = read(input)
          await runtime.apply(cpu.data, effects, geometry)
          reference.ctx.putImageData(cpu, 0, 0)
          const rendered = gpu.render(input.canvas, effects, geometry, runtime)
          if (rendered !== canvas) throw new Error('GPU declined ' + name)
          actual.ctx.globalCompositeOperation = 'copy'
          actual.ctx.drawImage(rendered, 0, 0)
          compare((partial ? 'half-' : '') + name, read(actual).data, read(reference).data)
        }
      }

      // Exercise clip, track, adjustment and master through the shared compositor.
      pattern(false)
      bitmap = await createImageBitmap(input.canvas)
      const doc = structuredClone(createTimelineDoc('GPU test', DEFAULT_PROJECT_SETTINGS, 'root'))
      doc.width = width
      doc.height = height
      const descriptor = (id: string, effect: CanvasPixelEffect) => ({ id, version: 1, enabled: true, type: 'builtin.' + effect.kind, params: effect.params })
      doc.tracks[0].clips = [{ ...attributeClip('picture'), effects: [descriptor('a', correct), descriptor('b', curves)] }]
      doc.tracks[0].videoEffects = [descriptor('c', wheels)]
      doc.tracks[1].adjustments = [{ id: 'adjustment', kind: 'adjustment', enabled: true, name: 'Grade', opacity: 0.73,
        timelineRange: { startFrame: 0, durationFrames: 60 }, animation: { tracks: [], effectTracks: [] }, effects: [descriptor('d', lut('tetra'))] }]
      doc.masterVideoEffects = [descriptor('e', vignette)]
      const grading = { runtime, context: runtime.context, check: () => {} }
      const composite = async (accelerated: boolean, frameDoc = doc, exporting = false) => {
        const framePlan = videoCompositionPlanAtFrame(frameDoc, 0, new Map())
        const leg = surface(), group = surface(), output = surface()
        let reads = 0, writes = 0
        for (const { ctx } of [leg, group]) {
          const get = ctx.getImageData.bind(ctx), put = ctx.putImageData.bind(ctx)
          ctx.getImageData = (...args) => { reads++; return get(...args) }
          ctx.putImageData = (image, dx, dy) => { writes++; put(image, dx, dy) }
        }
        const report = await compositeFrame(frameDoc, framePlan, output.ctx, { getFrame: async () => bitmap },
          { get: () => ({ leg, group }), pixelEffectsGpu: accelerated ? gpu : undefined },
          exporting ? fullResolutionPresentationProfile(frameDoc, 'export') : undefined,
          null, null, { ...grading, policy: exporting ? 'fail' : 'bypass' })
        if (report.missing.length || !report.drawn.includes('picture')) throw new Error('Missing fixture')
        return { reads, writes, data: read(output).data }
      }
      // Binary64 rounds 0.49999999 to byte 127. Float32 rounds it to 128,
      // which the second LUT turns into white instead of black.
      const threshold = ['half', 'step'].map((lutId) => ({ kind: 'cube-lut', params: { lutId, strength: 1 } }))
      const thresholdDoc = structuredClone(doc)
      thresholdDoc.tracks[0].clips[0].effects = threshold.map((effect, i) => descriptor('threshold-' + i, effect))
      thresholdDoc.tracks[0].videoEffects = []
      thresholdDoc.tracks[1].adjustments = []
      thresholdDoc.masterVideoEffects = []
      const oracle = await composite(false, thresholdDoc)
      if (!oracle.data.every((byte, i) => byte === (i % 4 === 3 ? 255 : 0))) throw new Error('Expected black CPU oracle')
      for (const exporting of [false, true]) {
        const rendered = await composite(true, thresholdDoc, exporting)
        if (rendered.reads !== 1 || rendered.writes !== 1) throw new Error('Expected one CPU fallback')
        compare(exporting ? 'threshold-export' : 'threshold-preview', rendered.data, oracle.data)
      }
      // The same lookup chain can also cross the clip/track surface boundary.
      thresholdDoc.tracks[0].videoEffects = [thresholdDoc.tracks[0].clips[0].effects.pop()]
      const busOracle = await composite(false, thresholdDoc)
      for (const exporting of [false, true]) {
        const rendered = await composite(true, thresholdDoc, exporting)
        compare(exporting ? 'threshold-track-export' : 'threshold-track-preview', rendered.data, busOracle.data)
      }
      // A clip 3D LUT feeding a steep downstream track RGB curve must also stay exact.
      const curveThresholdDoc = structuredClone(thresholdDoc)
      curveThresholdDoc.tracks[0].videoEffects = [descriptor('curve-step', {
        kind: 'rgb-curves',
        params: { ...DEFAULT_COLOR_CURVES, master: '[[0,0],[0.499,0],[0.501,1],[1,1]]' },
      })]
      const curveOracle = await composite(false, curveThresholdDoc)
      if (!curveOracle.data.every((byte, i) => byte === (i % 4 === 3 ? 255 : 0))) {
        throw new Error('Expected black CPU oracle for clip 3D LUT -> track curve')
      }
      for (const exporting of [false, true]) {
        const rendered = await composite(true, curveThresholdDoc, exporting)
        compare(exporting ? 'threshold-curve-export' : 'threshold-curve-preview', rendered.data, curveOracle.data)
      }
      // Preserve coverage of the original mixed chain, including the spatial
      // stages after tetrahedral interpolation that now require CPU rounding.
      const mixed = [correct, curves, wheels, lut('linear'), lut('tetra'), blur(3), sharpen, vignette]
      const mixedDoc = structuredClone(thresholdDoc)
      mixedDoc.tracks[0].videoEffects = []
      mixedDoc.tracks[0].clips[0].effects = mixed.map((effect, i) => descriptor('mixed-' + i, effect))
      const mixedCpu = await composite(false, mixedDoc)
      const mixedFallback = await composite(true, mixedDoc)
      compare('mixed-fallback', mixedFallback.data, mixedCpu.data)
      const cpu = await composite(false), fast = await composite(true)
      compare('composite', fast.data, cpu.data)
      const gl = canvas.getContext('webgl2')!
      const lost = new Promise<void>((resolve) => canvas.addEventListener('webglcontextlost', () => resolve(), { once: true }))
      gl.getExtension('WEBGL_lose_context')!.loseContext()
      await lost
      const retry = await composite(true)
      compare('fallback', retry.data, cpu.data)
      return { deltas, io: [cpu, fast, retry].map(({ reads, writes }) => [reads, writes]), ledger: gpu.ledger() }
    } finally {
      gpu.dispose()
      runtime.dispose()
      bitmap?.close()
      for (const owned of canvases) owned.width = owned.height = 1
    }
  })
  console.log('WebGL2 pixel effects', JSON.stringify(result))
  expect(problems).toEqual([])
  expect(result.io).toEqual([[4, 4], [0, 0], [4, 4]])
  expect(result.ledger).toEqual({ disposed: true, surfaceBytes: 0, lookupBytes: 0, entries: 0 })
  for (const [name, delta] of Object.entries(result.deltas)) {
    const exact = /curves|wheels|channels|fallback|threshold/.test(name)
    expect(delta.alpha, name).toBe(0)
    expect(delta.rgb, name).toBeLessThanOrEqual(exact ? 0 : /blur|chain/.test(name) ? 2 : 1)
  }
})
