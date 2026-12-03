// An independent QR Code Model 2 reader for the payment-link journey. It shares no code or tables
// with the encoder (web/ui/qr.ts): from the rendered SVG it rebuilds the module grid, reads and
// BCH-checks both format copies, removes the mask, walks the data modules, checks every
// Reed-Solomon block's syndromes and parses the byte-mode segment (ISO/IEC 18004, level M,
// versions 1 to 10). A damaged, mis-masked or mis-interleaved symbol is refused, never guessed.
import assert from 'node:assert/strict'

export type QrModules = { size: number; dark: Uint8Array }

/** Quiet zone the QrCode component draws on every side, in modules. */
const quietModules = 4

/** Level M block structure: error-correction codewords per block, then [blocks, data] groups. */
const levelM: Record<number, { ecc: number; groups: [number, number][] }> = {
  1: { ecc: 10, groups: [[1, 16]] },
  2: { ecc: 16, groups: [[1, 28]] },
  3: { ecc: 26, groups: [[1, 44]] },
  4: { ecc: 18, groups: [[2, 32]] },
  5: { ecc: 24, groups: [[2, 43]] },
  6: { ecc: 16, groups: [[4, 27]] },
  7: { ecc: 18, groups: [[4, 31]] },
  8: {
    ecc: 22,
    groups: [
      [2, 38],
      [2, 39],
    ],
  },
  9: {
    ecc: 22,
    groups: [
      [3, 36],
      [2, 37],
    ],
  },
  10: {
    ecc: 26,
    groups: [
      [4, 43],
      [1, 44],
    ],
  },
}

/** Alignment pattern centre coordinates per version (ISO/IEC 18004 Annex E). */
const alignmentCentres: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
}

/** The module grid of a QrCode SVG: one `M{x} {y}h1v1h-1z` square per dark module. */
export function modulesOfSvg(markup: string): QrModules {
  const box = /viewBox="0 0 (\d+) (\d+)"/.exec(markup)
  assert.ok(box && box[1] === box[2], 'Expected a square QR viewBox')
  const size = Number(box[1]) - 2 * quietModules
  assert.ok(size >= 21 && size <= 57 && (size - 17) % 4 === 0, 'Unexpected QR symbol size')
  const path = /<path d="([^"]*)"/.exec(markup)
  assert.ok(path, 'Expected one QR module path')
  const square = /M(\d+) (\d+)h1v1h-1z/g
  assert.equal(path[1]!.replace(square, ''), '', 'The path holds only unit squares')
  const dark = new Uint8Array(size * size)

  for (const [, xText, yText] of path[1]!.matchAll(square)) {
    const x = Number(xText) - quietModules,
      y = Number(yText) - quietModules
    assert.ok(x >= 0 && x < size && y >= 0 && y < size, 'Dark module inside the quiet zone')
    assert.equal(dark[y * size + x], 0, 'A module is drawn once')
    dark[y * size + x] = 1
  }

  return { size, dark }
}

/** The same symbol with one module inverted: a damaged print or a mis-encoded module. */
export function flipped(symbol: QrModules, x: number, y: number): QrModules {
  assert.ok(x >= 0 && x < symbol.size && y >= 0 && y < symbol.size)
  const dark = symbol.dark.slice()
  dark[y * symbol.size + x]! ^= 1
  return { size: symbol.size, dark }
}

// GF(256) over x^8 + x^4 + x^3 + x^2 + 1, the field of QR Reed-Solomon codes.
const exp = new Uint8Array(512)
const log = new Uint8Array(256)

for (let i = 0, v = 1; i < 255; i++) {
  exp[i] = v
  log[v] = i
  v <<= 1

  if (v & 0x100) v ^= 0x11d
}

for (let i = 255; i < 512; i++) exp[i] = exp[i - 255]!

const times = (a: number, b: number) => (a === 0 || b === 0 ? 0 : exp[log[a]! + log[b]!]!)

/** Polynomial division by the format generator x^10 + x^8 + x^5 + x^4 + x^2 + x + 1. */
function formatCodeword(data: number) {
  let remainder = data << 10

  for (let bit = 14; bit >= 10; bit--)
    if ((remainder >> bit) & 1) remainder ^= 0b10100110111 << (bit - 10)

  return ((data << 10) | remainder) ^ 0b101010000010010
}

function readFormat({ size, dark }: QrModules) {
  const at = (x: number, y: number) => dark[y * size + x]!

  // Bit i (0 = least significant) of the two copies, as [x, y] module coordinates.
  const first: [number, number][] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ]
  const second: [number, number][] = Array.from({ length: 15 }, (_, i) =>
    i < 8 ? [size - 1 - i, 8] : [8, size - 15 + i],
  )
  const value = (cells: [number, number][]) =>
    cells.reduce((v, [x, y], i) => v | (at(x, y) << i), 0)
  const read = value(first)
  assert.equal(value(second), read, 'Both format copies agree')
  assert.equal(at(8, size - 8), 1, 'The dark module is set')
  const data = Array.from({ length: 32 }, (_, d) => d).filter((d) => formatCodeword(d) === read)
  assert.equal(data.length, 1, 'The format information is a valid BCH codeword')
  const level = data[0]! >> 3
  assert.equal(level, 0b00, 'Error-correction level M')
  return data[0]! & 0b111
}

function functionModules(version: number, size: number) {
  const reserved = new Uint8Array(size * size)
  const mark = (left: number, top: number, width: number, height: number) => {
    for (let y = top; y < top + height; y++)
      for (let x = left; x < left + width; x++) reserved[y * size + x] = 1
  }

  // Finders with separators and format areas, the timing lines and the version blocks.
  mark(0, 0, 9, 9)
  mark(size - 8, 0, 8, 9)
  mark(0, size - 8, 9, 8)
  mark(6, 0, 1, size)
  mark(0, 6, size, 1)
  const centres = alignmentCentres[version]!
  const last = centres.length - 1

  centres.forEach((cx, i) =>
    centres.forEach((cy, j) => {
      const finder = (i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)

      if (!finder) mark(cx - 2, cy - 2, 5, 5)
    }),
  )

  if (version >= 7) {
    mark(size - 11, 0, 3, 6)
    mark(0, size - 11, 6, 3)
  }

  return reserved
}

// Data mask conditions with i the row and j the column: a module is inverted where true.
const masks: ((i: number, j: number) => boolean)[] = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (_, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
]

/** Codewords in placement order: two-column strips from the right, alternating direction. */
function placedCodewords(symbol: QrModules, version: number, mask: number) {
  const { size, dark } = symbol
  const reserved = functionModules(version, size)
  const inverted = masks[mask]!
  const codewords: number[] = []
  let byte = 0,
    count = 0,
    strip = 0

  for (let right = size - 1; right > 0; right -= 2, strip++) {
    if (right === 6) right = 5

    for (let step = 0; step < size; step++) {
      const row = strip % 2 === 0 ? size - 1 - step : step

      for (const column of [right, right - 1]) {
        if (reserved[row * size + column]) continue

        byte = (byte << 1) | (dark[row * size + column]! ^ (inverted(row, column) ? 1 : 0))

        if (++count % 8 === 0) {
          codewords.push(byte)
          byte = 0
        }
      }
    }
  }

  return codewords
}

/** Data codewords after de-interleaving, once every block's Reed-Solomon syndromes are zero. */
function checkedData(codewords: number[], version: number) {
  const { ecc, groups } = levelM[version]!
  const lengths = groups.flatMap(([blocks, data]) => Array.from({ length: blocks }, () => data))
  const total = lengths.reduce((sum, n) => sum + n + ecc, 0)
  assert.equal(codewords.length, total, 'Codeword count matches the version')
  const blocks = lengths.map(() => [] as number[])
  let next = 0

  for (let i = 0; i < Math.max(...lengths); i++)
    lengths.forEach((length, b) => {
      if (i < length) blocks[b]!.push(codewords[next++]!)
    })

  for (let i = 0; i < ecc; i++) blocks.forEach((block) => block.push(codewords[next++]!))

  assert.equal(next, total)

  for (const block of blocks)
    for (let root = 0; root < ecc; root++) {
      const syndrome = block.reduce((s, c) => times(s, exp[root]!) ^ c, 0)
      assert.equal(syndrome, 0, 'Reed-Solomon syndrome of a block is zero')
    }

  return blocks.flatMap((block, b) => block.slice(0, lengths[b]))
}

/** The text of a byte-mode symbol: mode, count, bytes and a zero terminator. */
function byteSegment(data: number[], version: number) {
  const capacity = data.length * 8
  let position = 0
  const read = (bits: number) => {
    assert.ok(position + bits <= capacity, 'Segment within the data capacity')
    let value = 0

    for (let k = 0; k < bits; k++, position++)
      value = (value << 1) | ((data[position >> 3]! >> (7 - (position & 7))) & 1)

    return value
  }
  assert.equal(read(4), 0b0100, 'Byte mode')
  const length = read(version < 10 ? 8 : 16)
  const bytes = Uint8Array.from({ length }, () => read(8))

  if (capacity - position >= 4) assert.equal(read(4), 0, 'Terminator after the only segment')

  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

/** Read a rendered level-M QR symbol back to its text, refusing any inconsistency. */
export function readQr(symbol: QrModules) {
  const version = (symbol.size - 17) / 4
  assert.ok(Number.isInteger(version) && levelM[version], 'Supported QR version')
  const mask = readFormat(symbol)
  const data = checkedData(placedCodewords(symbol, version, mask), version)
  return { version, mask, text: byteSegment(data, version) }
}
