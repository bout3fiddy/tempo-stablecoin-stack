// A QR Code Model 2 encoder for short same-origin URLs: byte mode, error correction level M,
// versions 1 to 10 (up to 213 bytes), mask chosen by the standard penalty rules (ISO/IEC 18004).
// The structure follows Project Nayuki's reference generator (MIT). It encodes locally: the URL
// never leaves the page. Every allocation is bounded by the largest supported symbol (57 x 57).
import { requireThat } from '../values'

export type QrMatrix = { size: number; dark: Uint8Array }

const maxVersion = 10

// Level M: error-correction codewords per block and block count, indexed by version.
const eccPerBlock = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]
const blockCount = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5]

/** Format information error-correction level bits for M. */
const levelBits = 0

function rawModules(version: number) {
  let result = (16 * version + 128) * version + 64

  if (version >= 2) {
    const align = Math.floor(version / 7) + 2
    result -= (25 * align - 10) * align - 55

    if (version >= 7) result -= 36
  }

  return result
}

function dataCodewords(version: number) {
  return Math.floor(rawModules(version) / 8) - eccPerBlock[version]! * blockCount[version]!
}

function multiply(x: number, y: number) {
  let z = 0

  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }

  return z
}

function divisor(degree: number) {
  const result = Array.from({ length: degree }, () => 0)
  result[degree - 1] = 1
  let root = 1

  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j]!, root)

      if (j + 1 < degree) result[j]! ^= result[j + 1]!
    }

    root = multiply(root, 0x02)
  }

  return result
}

function remainder(data: readonly number[], by: readonly number[]) {
  const result = by.map(() => 0)

  for (const b of data) {
    const factor = b ^ result.shift()!
    result.push(0)
    by.forEach((coefficient, i) => (result[i]! ^= multiply(coefficient, factor)))
  }

  return result
}

/** Byte-mode segment, terminator and pad codewords for the smallest version that fits. */
function encodeData(bytes: Uint8Array) {
  let version = 1

  for (; version <= maxVersion; version++) {
    const countBits = version < 10 ? 8 : 16

    if (4 + countBits + bytes.length * 8 <= dataCodewords(version) * 8) break
  }

  requireThat(version <= maxVersion, 'Text is too long for a payment link QR code.')
  const capacity = dataCodewords(version) * 8
  const bits: number[] = []
  const append = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  append(0b0100, 4)
  append(bytes.length, version < 10 ? 8 : 16)
  bytes.forEach((b) => append(b, 8))
  append(0, Math.min(4, capacity - bits.length))
  append(0, (8 - (bits.length % 8)) % 8)

  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) append(pad, 8)

  const codewords: number[] = []

  for (let i = 0; i < bits.length; i += 8)
    codewords.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0))

  requireThat(codewords.length === dataCodewords(version), 'QR data length mismatch.')
  return { version, codewords }
}

function interleave(version: number, data: readonly number[]) {
  const blocks = blockCount[version]!
  const ecc = eccPerBlock[version]!
  const raw = Math.floor(rawModules(version) / 8)
  const short = blocks - (raw % blocks)
  const shortLength = Math.floor(raw / blocks)
  const by = divisor(ecc)
  const all: number[][] = []

  for (let i = 0, k = 0; i < blocks; i++) {
    const block = data.slice(k, k + shortLength - ecc + (i < short ? 0 : 1))
    k += block.length
    const check = remainder(block, by)

    if (i < short) block.push(0)

    all.push([...block, ...check])
  }

  const result: number[] = []

  for (let i = 0; i < all[0]!.length; i++)
    all.forEach((block, j) => {
      if (i !== shortLength - ecc || j >= short) result.push(block[i]!)
    })

  requireThat(result.length === raw, 'QR codeword count mismatch.')
  return result
}

function alignmentPositions(version: number, size: number) {
  if (version === 1) return []

  const count = Math.floor(version / 7) + 2
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2
  const result = [6]

  for (let position = size - 7; result.length < count; position -= step)
    result.splice(1, 0, position)

  return result
}

class QrSymbol {
  readonly size: number
  readonly dark: Uint8Array
  readonly reserved: Uint8Array

  constructor(readonly version: number) {
    this.size = version * 4 + 17
    this.dark = new Uint8Array(this.size * this.size)
    this.reserved = new Uint8Array(this.size * this.size)
  }

  set(x: number, y: number, dark: boolean) {
    this.dark[y * this.size + x] = dark ? 1 : 0
    this.reserved[y * this.size + x] = 1
  }

  functionPatterns() {
    const { size } = this

    for (let i = 0; i < size; i++) {
      this.set(6, i, i % 2 === 0)
      this.set(i, 6, i % 2 === 0)
    }

    for (const [cx, cy] of [
      [3, 3],
      [size - 4, 3],
      [3, size - 4],
    ] as const) {
      for (let dy = -4; dy <= 4; dy++)
        for (let dx = -4; dx <= 4; dx++) {
          const distance = Math.max(Math.abs(dx), Math.abs(dy))
          const x = cx + dx,
            y = cy + dy

          if (x >= 0 && x < size && y >= 0 && y < size)
            this.set(x, y, distance !== 2 && distance !== 4)
        }
    }

    const positions = alignmentPositions(this.version, size)
    const last = positions.length - 1

    positions.forEach((cx, i) =>
      positions.forEach((cy, j) => {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return

        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++)
            this.set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }),
    )

    this.format(0)
    this.versionBits()
  }

  format(mask: number) {
    const { size } = this
    const data = (levelBits << 3) | mask
    let rem = data

    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)

    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (i: number) => ((bits >>> i) & 1) !== 0

    for (let i = 0; i <= 5; i++) this.set(8, i, bit(i))

    this.set(8, 7, bit(6))
    this.set(8, 8, bit(7))
    this.set(7, 8, bit(8))

    for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(i))

    for (let i = 0; i < 8; i++) this.set(size - 1 - i, 8, bit(i))

    for (let i = 8; i < 15; i++) this.set(8, size - 15 + i, bit(i))

    this.set(8, size - 8, true)
  }

  versionBits() {
    if (this.version < 7) return

    let rem = this.version

    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)

    const bits = (this.version << 12) | rem

    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0
      const a = this.size - 11 + (i % 3),
        b = Math.floor(i / 3)
      this.set(a, b, dark)
      this.set(b, a, dark)
    }
  }

  codewords(data: readonly number[]) {
    const { size } = this
    let i = 0

    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5

      for (let vertical = 0; vertical < size; vertical++)
        for (let j = 0; j < 2; j++) {
          const x = right - j
          const upward = ((right + 1) & 2) === 0
          const y = upward ? size - 1 - vertical : vertical

          if (!this.reserved[y * size + x] && i < data.length * 8) {
            this.dark[y * size + x] = (data[i >>> 3]! >>> (7 - (i & 7))) & 1
            i++
          }
        }
    }

    requireThat(i === data.length * 8, 'QR modules exhausted.')
  }

  mask(mask: number) {
    const { size } = this

    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const flip = [
          (x + y) % 2,
          y % 2,
          x % 3,
          (x + y) % 3,
          (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
          ((x * y) % 2) + ((x * y) % 3),
          (((x * y) % 2) + ((x * y) % 3)) % 2,
          (((x + y) % 2) + ((x * y) % 3)) % 2,
        ][mask]

        if (!this.reserved[y * size + x] && flip === 0) this.dark[y * size + x]! ^= 1
      }
  }

  penalty() {
    const { size, dark } = this
    const at = (x: number, y: number) => dark[y * size + x]!
    let result = 0

    for (let pass = 0; pass < 2; pass++)
      for (let a = 0; a < size; a++) {
        const history = [0, 0, 0, 0, 0, 0, 0]
        let color = 0,
          run = 0

        for (let b = 0; b < size; b++) {
          const module = pass === 0 ? at(b, a) : at(a, b)

          if (module === color) {
            run++

            if (run === 5) result += 3
            else if (run > 5) result++
          } else {
            this.record(run, history)

            if (!color) result += this.finders(history) * 40

            color = module
            run = 1
          }
        }

        if (color) {
          this.record(run, history)
          run = 0
        }

        this.record(run + size, history)
        result += this.finders(history) * 40
      }

    for (let y = 0; y < size - 1; y++)
      for (let x = 0; x < size - 1; x++) {
        const c = at(x, y)

        if (c === at(x + 1, y) && c === at(x, y + 1) && c === at(x + 1, y + 1)) result += 3
      }

    const total = size * size
    const darkCount = dark.reduce((sum, module) => sum + module, 0)
    result += (Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1) * 10
    return result
  }

  private record(run: number, history: number[]) {
    history.pop()
    history.unshift(history[0] === 0 ? run + this.size : run)
  }

  private finders(history: readonly number[]) {
    const [h0, n, h2, h3, h4, h5, h6] = history as [number, ...number[]]
    const core = n! > 0 && h2 === n && h3 === n! * 3 && h4 === n && h5 === n
    return (core && h0 >= n! * 4 && h6! >= n! ? 1 : 0) + (core && h6! >= n! * 4 && h0 >= n! ? 1 : 0)
  }
}

/** Encode `text` (UTF-8) as a QR symbol. Throws when it exceeds version 10 at level M. */
export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  requireThat(bytes.length > 0, 'Nothing to encode.')
  const { version, codewords } = encodeData(bytes)
  const symbol = new QrSymbol(version)
  symbol.functionPatterns()
  symbol.codewords(interleave(version, codewords))
  let best = 0,
    lowest = Infinity

  for (let mask = 0; mask < 8; mask++) {
    symbol.mask(mask)
    symbol.format(mask)
    const score = symbol.penalty()

    if (score < lowest) {
      best = mask
      lowest = score
    }

    symbol.mask(mask)
  }

  symbol.mask(best)
  symbol.format(best)
  requireThat(symbol.dark.length === symbol.size * symbol.size, 'QR matrix size mismatch.')
  return { size: symbol.size, dark: symbol.dark }
}
