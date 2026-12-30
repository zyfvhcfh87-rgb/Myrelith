// A tiny Wasm emitter. Only this build script runs in Node. The package contains
// one Wasm function, no JS, dependencies, start section or data segments.
const pages = 1025
const entrypoint = 'myrelith_effect_posterize'

// Canonical unsigned LEB128 for lengths and indices.
function u32(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) throw new RangeError('Expected u32')
  return n < 128 ? [n] : [(n & 127) | 128, ...u32(n >>> 7)]
}

// i32.const uses signed LEB128. Our constants are all nonnegative.
function constant(n) {
  const bytes = u32(n)
  if (bytes.at(-1) & 0x40) {
    bytes[bytes.length - 1] |= 0x80
    bytes.push(0)
  }
  return [0x41, ...bytes]
}

const sized = bytes => [...u32(bytes.length), ...bytes]
const name = text => sized(Buffer.from(text))
const section = (id, bytes) => [id, ...sized(bytes)]
const get = index => [0x20, index]
const set = index => [0x21, index]
const loadByte = offset => [0x2d, 0, ...u32(offset)]
const storeByte = offset => [0x3a, 0, ...u32(offset)]
const returnCode = code => [...constant(code), 0x0f]
const IF = [0x04, 0x40], END = 0x0b, EQ = 0x46, AND = 0x71, ADD = 0x6a

// ABI arguments 0–9, followed by two private i32 locals.
const pixels = 0, height = 2, stride = 3, params = 8, length = 9
const mask = 10, limit = 11

// Match only complete canonical records. Check the length BEFORE reading bytes.
// An enum allows exact matching without a general JSON parser or allocator.
function strength(value, action) {
  const bytes = Buffer.from(JSON.stringify({ strength: value }))
  const match = []
  bytes.forEach((byte, i) => {
    match.push(...get(params), ...loadByte(i), ...constant(byte), EQ)
    if (i > 0) match.push(AND)
  })
  return [
    ...get(length), ...constant(bytes.length), EQ, ...IF,
      ...match, ...IF, ...action, END,
    END,
  ]
}

// The effect: round each RGB code down to a multiple of 16 or 64.
// Alpha at offset 3 is never written.
function posterize(offset) {
  return [
    ...get(pixels),
    ...get(pixels), ...loadByte(offset), ...get(mask), AND,
    ...storeByte(offset),
  ]
}

export function buildModule() {
  const body = [
    1, 2, 0x7f, // one group of two zero-initialized i32 locals
    ...strength('off', returnCode(1)),
    ...strength('soft', [...constant(0xf0), ...set(mask)]),
    ...strength('bold', [...constant(0xc0), ...set(mask)]),
    ...get(mask), 0x45, ...IF, ...returnCode(2), END, // unknown record

    // The host guarantees tightly packed rows and checks capacity.
    ...get(pixels), ...get(height), ...get(stride), 0x6c, ADD, ...set(limit),
    0x02, 0x40, // block
      0x03, 0x40, // loop
        ...get(pixels), ...get(limit), 0x4f, 0x0d, 1, // break if pixels >= limit
        ...posterize(0), ...posterize(1), ...posterize(2),
        ...get(pixels), ...constant(4), ADD, ...set(pixels),
        0x0c, 0, // continue
      END,
    END,
    ...constant(0), END,
  ]
  return Buffer.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 10, ...Array(10).fill(0x7f), 1, 0x7f]), // (10 × i32) → i32
    ...section(2, [1, ...name('myrelith'), ...name('memory'), 2, 1, ...u32(pages), ...u32(pages)]),
    ...section(3, [1, 0]), // one function using type 0
    ...section(7, [1, ...name(entrypoint), 0, 0]), // export function 0
    ...section(10, [1, ...sized(body)]),
  ])
}
