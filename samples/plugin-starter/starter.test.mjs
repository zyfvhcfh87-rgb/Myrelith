import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { buildModule } from './source/module.mjs'

test('posterizes two rows in place and leaves invalid calls, alpha and surrounding bytes alone', async () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', import.meta.url)))
  const pages = manifest.runtime.memoryMaximumPages
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages })
  const { instance } = await WebAssembly.instantiate(buildModule(), { myrelith: { memory } })
  const render = instance.exports[manifest.contributions[0].entrypoint]
  const bytes = new Uint8Array(memory.buffer)
  const params = 0x0100_0000, pixels = 0x0101_0000
  const input = [255, 31, 128, 0, 63, 64, 15, 127, 17, 1, 209, 99, 0, 127, 129, 255]

  function check(json, status, expected = input) {
    const record = Buffer.from(json)
    bytes.fill(0, params, pixels)
    bytes.set(record, params)
    bytes.set([0xa5, ...input, 0x5a], pixels - 1)
    const page = bytes.slice(params, pixels)
    assert.equal(render(pixels, 2, 2, 8, 0, 0, 30, 1, params, record.length), status, json)
    assert.deepEqual(bytes.slice(params, pixels), page)
    assert.deepEqual([...bytes.slice(pixels - 1, pixels + input.length + 1)], [0xa5, ...expected, 0x5a])
  }

  check('{"strength":"soft"}', 0, [240, 16, 128, 0, 48, 64, 0, 127, 16, 0, 208, 99, 0, 112, 128, 255])
  check('{"strength":"off"}', 1)
  check('{"strength":"bold"}', 0, [192, 0, 128, 0, 0, 64, 0, 127, 0, 0, 192, 99, 0, 64, 128, 255])
  for (const invalid of ['{}', '{"strength":"nope"}', '{"strength":"soft"', '{"strength":"off"}\0']) {
    check(invalid, 2)
  }
})
