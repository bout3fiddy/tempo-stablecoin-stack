// Seeded randomness for the simulator (S3). One 64-bit
// seed derives independent named streams through splitmix64; each stream is a xoshiro128**
// generator. A stream never shares state with another, so drawing more from one (say, extra
// scheduling choices) cannot shift the values another (say, the workload) produces.

const MASK = (1n << 64n) - 1n

export const streamNames = ['scheduling', 'faults', 'workload', 'entropy'] as const
export type StreamName = (typeof streamNames)[number]
export type Streams = Record<StreamName, Random>

function splitmix(state: bigint) {
  let z = (state + 0x9e3779b97f4a7c15n) & MASK
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK
  return z ^ (z >> 31n)
}

/** FNV-1a over UTF-16 code units: a stable 64-bit key for a stream label. */
function label64(label: string) {
  let h = 0xcbf29ce484222325n

  for (let i = 0; i < label.length; i++) {
    h ^= BigInt(label.charCodeAt(i))
    h = (h * 0x100000001b3n) & MASK
  }

  return h
}

/** Key of the child stream `label` under `parent`. */
function derive(parent: bigint, label: string) {
  return splitmix(splitmix(parent ^ label64(label)) ^ 0x5851f42d4c957f2dn)
}

const rotl = (x: number, k: number) => (x << k) | (x >>> (32 - k))

export class Random {
  readonly key: bigint
  /** Values drawn so far: a step that changes it consumed this stream. */
  draws = 0
  #a: number
  #b: number
  #c: number
  #d: number

  constructor(key: bigint) {
    this.key = key & MASK
    const hi = splitmix(this.key)
    const lo = splitmix(hi)
    this.#a = Number(hi >> 32n) | 0
    this.#b = Number(hi & 0xffffffffn) | 0
    this.#c = Number(lo >> 32n) | 0
    this.#d = Number(lo & 0xffffffffn) | 0

    // xoshiro must not start from the all-zero state.
    if (!(this.#a | this.#b | this.#c | this.#d)) this.#d = 1
  }

  /** Uniform unsigned 32-bit integer. */
  next(): number {
    this.draws++
    const result = Math.imul(rotl(Math.imul(this.#b, 5), 7), 9) >>> 0
    const t = this.#b << 9
    this.#c ^= this.#a
    this.#d ^= this.#b
    this.#b ^= this.#c
    this.#a ^= this.#d
    this.#c ^= t
    this.#d = rotl(this.#d, 11)
    return result
  }

  /** Uniform integer in [0, bound), without modulo bias. */
  int(bound: number): number {
    if (!Number.isInteger(bound) || bound < 1 || bound > 2 ** 32)
      throw new RangeError(`invalid bound ${bound}`)

    const limit = 2 ** 32 - (2 ** 32 % bound)

    for (;;) {
      const x = this.next()

      if (x < limit) return x % bound
    }
  }

  /** Uniform float in [0, 1) with 53 random bits. */
  float(): number {
    return ((this.next() >>> 5) * 2 ** 26 + (this.next() >>> 6)) / 2 ** 53
  }

  chance(p: number): boolean {
    return p > 0 && (p >= 1 || this.float() < p)
  }

  pick<T>(items: readonly T[]): T {
    if (!items.length) throw new RangeError('pick from an empty list')

    return items[this.int(items.length)]!
  }

  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length)

    for (let i = 0; i < length; i += 4) {
      const x = this.next()

      for (let j = 0; j < 4 && i + j < length; j++) out[i + j] = (x >>> (8 * j)) & 0xff
    }

    return out
  }

  /** An independent child stream, e.g. one workload stream per simulated actor. */
  fork(label: string): Random {
    return new Random(derive(this.key, label))
  }
}

export function stream(seed: bigint, name: string): Random {
  return new Random(derive(seed & MASK, name))
}

export function streams(seed: bigint): Streams {
  return {
    scheduling: stream(seed, 'scheduling'),
    faults: stream(seed, 'faults'),
    workload: stream(seed, 'workload'),
    entropy: stream(seed, 'entropy'),
  }
}

/** Decimal or 0x-prefixed hexadecimal, 0 <= seed < 2^64. */
export function parseSeed(text: string): bigint {
  if (!/^(?:0x[\da-f]{1,16}|\d{1,20})$/i.test(text)) throw new Error(`invalid seed ${text}`)

  const seed = BigInt(text)

  if (seed > MASK) throw new Error(`seed ${text} exceeds 64 bits`)

  return seed
}
