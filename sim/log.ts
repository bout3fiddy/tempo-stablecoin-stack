// Event log of one simulated run. Every scheduler choice, timer firing, statement (SQL text and
// parameter digests), result digest and fault is a line stamped with the step number and virtual
// milliseconds. A running SHA-256 chain over the lines makes two runs comparable by one hash: the
// same seed must give the same hash in a fresh process (C3).
import { createHash } from 'node:crypto'

export type Field = string | number | boolean | null
export interface Event {
  step: number
  t: number
  kind: string
  data: Readonly<Record<string, Field>>
}

/** Stable JSON-like text for digests: Dates, bigints and bytes have one spelling. */
export function canonical(value: unknown): string {
  if (value === undefined) return 'u'

  if (value === null || typeof value === 'boolean' || typeof value === 'number')
    return JSON.stringify(value)

  if (typeof value === 'string') return JSON.stringify(value)

  if (typeof value === 'bigint') return `${value}n`

  if (value instanceof Date) return `D${Number.isNaN(+value) ? 'invalid' : value.toISOString()}`

  if (value instanceof Uint8Array) return `B${Buffer.from(value).toString('hex')}`

  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }

  return `?${typeof value}`
}

/** Short digest of any value, for log lines. */
export function digest(value: unknown): string {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : canonical(value))
    .digest('hex')
    .slice(0, 16)
}

function format(event: Event) {
  let line = `${event.step} ${event.t} ${event.kind}`

  for (const [key, value] of Object.entries(event.data)) line += ` ${key}=${value}`

  return line
}

export interface LogOptions {
  /** Keep structured events in memory, for checkers. */
  keep?: boolean | undefined
  /** Receives each formatted line (e.g. to write a log file). */
  sink?: ((line: string) => void) | undefined
}

export class EventLog {
  readonly events: Event[] = []
  #chain: Buffer = Buffer.alloc(32)
  #count = 0
  readonly #keep: boolean
  readonly #sink: ((line: string) => void) | undefined

  constructor(options: LogOptions = {}) {
    this.#keep = options.keep ?? false
    this.#sink = options.sink
  }

  record(step: number, t: number, kind: string, data: Record<string, Field> = {}) {
    const event = { step, t, kind, data }
    const line = format(event)
    this.#chain = createHash('sha256').update(this.#chain).update(line).digest()
    this.#count++

    if (this.#keep) this.events.push(event)

    this.#sink?.(line)
  }

  /** Running hash after the latest event. */
  get hash(): string {
    return this.#chain.toString('hex')
  }

  get count(): number {
    return this.#count
  }
}
