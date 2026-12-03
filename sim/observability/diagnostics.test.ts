// Properties of the diagnostics emitter (server/observability/diagnostics.ts) and of support
// references (attempts.ts), against the independent model in model.ts; no database. A Runtime
// whose monotonic clock and deferred steps the property drives replaces real time: the emitter
// reads the clock for its admission window and durations, and its drain starts only when the
// property runs the deferred step. Random sequences of valid, invalid and noisy signals (private
// fields, toJSON, throwing getters, non-finite durations), sink behaviours (accept, throw,
// reject, stall), clock steps, drains, stalled writes settling and observed work:
//   - each signal is rebuilt from primitives at runtime or dropped, never serialized: every line
//     handed to the sink is the model's record, ends with one newline, passes the collector's
//     schema unchanged and contains no private value;
//   - emit's answer is admission only; every refusal is counted, suppression (a duplicate in the
//     window, or 128 distinct records in one monotonic second) apart from drops (invalid, a full
//     queue of 64, a failed write); one drain, one write in flight, nothing retried;
//   - observe returns the work's own result or error, whatever the sink does meanwhile;
//   - a lookup key is never a printable reference, a reference expires 180 s after minting
//     without sliding refresh, and at most 1024 keys are kept, the oldest evicted first.
// Every line also feeds the collector's own schema (deploy/observability/collector/schema.mjs).
import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as macrotask } from 'node:timers/promises'
import fc from 'fast-check'
import { Attempts, referenceText, type SupportRef } from '../../server/observability/attempts.ts'
import {
  Diagnostics,
  identityStages,
  observe,
  progressValues,
  serverCauses,
  serviceStages,
  type Signal,
} from '../../server/observability/diagnostics.ts'
import {
  browserCauses,
  browserStages,
  capabilities,
  printable,
} from '../../server/observability/schema.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { runs } from '../budget.ts'
import { Random } from '../random.ts'
import {
  AttemptsModel,
  EmitterModel,
  collectorAcceptsRef,
  expected,
  rejectLine,
  type Write,
} from './model.ts'

const sentinel = 'private-sentinel-never-exported'
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })

// Every promise continuation has run: no I/O or timer is in play, so one macrotask boundary is
// quiescence, whatever the real time.
const settle = () => macrotask()

const unused = () => {
  throw new Error('not used by the emitter')
}

// ------------------------------------------------------------------ signals

type RefToken = 'none' | 'forged' | 'text' | number
const fields = ['event', 'stage', 'outcome', 'cause', 'capability', 'progress'] as const
const junk = fc.oneof(
  fc.constant(sentinel),
  fc.constant(null),
  fc.integer(),
  fc.string({ maxLength: 6 }),
  fc.constant({ toString: () => sentinel }),
)
const maybe = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: undefined, freq: 2 })
/** `arb` once in `odds` draws, otherwise undefined. */
const rarely = <T>(arb: fc.Arbitrary<T>, odds: number) =>
  fc.oneof(
    { weight: odds - 1, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: arb },
  )
const refArb: fc.Arbitrary<RefToken> = fc.oneof(
  { weight: 3, arbitrary: fc.constant('none' as const) },
  { weight: 1, arbitrary: fc.constantFrom('forged' as const, 'text' as const) },
  { weight: 3, arbitrary: fc.nat({ max: 3 }) },
)

const specArb = fc.record({
  shape: fc.oneof(
    { weight: 30, arbitrary: fc.constant('object' as const) },
    { weight: 1, arbitrary: fc.constantFrom('null' as const, 'number' as const) },
  ),
  kind: fc.constantFrom('http', 'identity', 'service', 'browser'),
  identityStage: fc.constantFrom(...identityStages),
  serviceStage: fc.constantFrom(...serviceStages),
  browserStage: fc.constantFrom(...browserStages),
  outcome: fc.constantFrom('ok', 'failed'),
  serverCause: maybe(fc.constantFrom(...serverCauses)),
  browserCause: fc.constantFrom(...browserCauses),
  capability: fc.constantFrom(...capabilities),
  progress: rarely(fc.constantFrom(...progressValues), 4),
  status: maybe(
    fc.oneof(fc.integer({ min: 100, max: 599 }), fc.integer(), fc.double(), junk),
  ),
  durationMs: maybe(
    fc.oneof(fc.nat({ max: 2_000_000 }), fc.double(), fc.constant(1e20), junk),
  ),
  ref: refArb,
  corrupt: rarely(fc.record({ key: fc.constantFrom(...fields), value: junk }), 5),
  noise: fc.boolean(),
  getter: rarely(fc.constantFrom(...fields, 'ref', 'status', 'durationMs', 'url'), 10),
})
type Spec = typeof specArb extends fc.Arbitrary<infer T> ? T : never

/** References a property can attach: minted ones, a forged object and a printable string. */
function references(random: Random) {
  const attempts = new Attempts({
    clock: { now: () => 0, monotonic: () => 0 },
    entropy: { bytes: (n) => random.bytes(n), uuid: unused },
  })
  const pool = Array.from({ length: 4 }, () => attempts.get(undefined, 0)!)
  const texts = new Map<unknown, string>(pool.map((ref) => [ref, referenceText(ref)!]))
  return {
    pick(token: RefToken): unknown {
      if (token === 'none') return undefined

      if (token === 'forged') return { kind: 'attempt' }

      return token === 'text' ? 'S-0123456789abcdef' : pool[token]
    },
    /** The model's own record of minted texts: forged objects and strings have none. */
    text: (ref: unknown) => texts.get(ref),
  }
}

function build(s: Spec, pick: (token: RefToken) => unknown): unknown {
  if (s.shape !== 'object') return s.shape === 'null' ? null : 42

  const signal: Record<string, unknown> =
    s.kind === 'browser'
      ? {
          event: 'browser_failure_untrusted',
          stage: s.browserStage,
          outcome: 'failed',
          cause: s.browserCause,
          capability: s.capability,
        }
      : {
          event: s.kind,
          stage: { http: 'request', identity: s.identityStage, service: s.serviceStage }[s.kind],
          outcome: s.outcome,
          cause: s.serverCause,
          progress: s.progress,
          capability: s.capability,
        }
  Object.assign(signal, { status: s.status, durationMs: s.durationMs, ref: pick(s.ref) })

  if (s.corrupt) signal[s.corrupt.key] = s.corrupt.value

  if (s.noise)
    Object.assign(signal, {
      url: sentinel,
      headers: { cookie: sentinel },
      signedBytes: sentinel,
      exception: new Error(sentinel),
      toJSON: () => sentinel,
    })

  if (s.getter)
    Object.defineProperty(signal, s.getter, {
      enumerable: true,
      get() {
        throw new Error(sentinel)
      },
    })

  return signal
}

// ------------------------------------------------------------------ the emitter and its model

const writeArb: fc.Arbitrary<Write> = fc.oneof(
  { weight: 6, arbitrary: fc.constant('ok' as const) },
  { weight: 1, arbitrary: fc.constantFrom('throw' as const, 'reject' as const, 'stall' as const) },
)

type Command =
  | { kind: 'emit'; spec: Spec }
  | { kind: 'burst'; count: number; from: number; failed: boolean }
  | { kind: 'flood' }
  | { kind: 'drain' }
  | { kind: 'release'; ok: boolean }
  | { kind: 'advance'; ms: number }
  | {
      kind: 'observe'
      event: 'service' | 'identity'
      stage: string
      ok: boolean
      ms: number
      drainInside: boolean
      ref: RefToken
    }

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 30, arbitrary: specArb.map((spec) => ({ kind: 'emit' as const, spec })) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('burst' as const),
      count: fc.integer({ min: 1, max: 140 }),
      from: fc.nat({ max: 499 }),
      failed: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'flood' as const }) },
  { weight: 15, arbitrary: fc.constant({ kind: 'drain' as const }) },
  {
    weight: 5,
    arbitrary: fc.boolean().map((ok) => ({ kind: 'release' as const, ok })),
  },
  {
    weight: 10,
    arbitrary: fc
      .oneof(fc.nat({ max: 50 }), fc.integer({ min: 990, max: 1010 }), fc.nat({ max: 3000 }))
      .map((ms) => ({ kind: 'advance' as const, ms })),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('observe' as const),
      event: fc.constantFrom('service' as const, 'identity' as const),
      stage: fc.oneof(
        fc.constantFrom(...serviceStages, ...identityStages),
        fc.constant(sentinel),
      ),
      ok: fc.boolean(),
      ms: fc.oneof(fc.nat({ max: 5000 }), fc.nat({ max: 2_000_000 })),
      drainInside: fc.boolean(),
      ref: refArb,
    }),
  },
)

/** Coverage over a whole property: each refusal kind and edge the model saw. */
const coverage = () => ({
  invalid: 0,
  duplicate: 0,
  window: 0,
  full: 0,
  failedWrite: 0,
  stalledWithQueue: 0,
  clamped: 0,
  observedFailure: 0,
})

async function play(
  seed: bigint,
  writes: Write[],
  commands: Command[],
  seen: ReturnType<typeof coverage>,
) {
  let time = 0
  const deferred: (() => void)[] = []
  const lines: string[] = []
  const delivered: string[] = []
  let pending: { line: string; resolve(): void; reject(error: unknown): void } | undefined
  const behaviour = (n: number) => writes[n % writes.length]!
  const runtime: Pick<Runtime, 'clock' | 'scheduler'> = {
    clock: { now: () => 1_767_225_600_000 + time, monotonic: () => time },
    scheduler: {
      defer: (run) => void deferred.push(run),
      sleep: unused,
      after: unused,
      every: unused,
      timeout: unused,
      external: unused,
    },
  }
  const diagnostics = new Diagnostics((line) => {
    const write = behaviour(lines.length)
    lines.push(line)

    if (write === 'ok') delivered.push(line)
    else if (write === 'throw') throw new Error(sentinel)
    else if (write === 'reject') return Promise.reject(new Error(sentinel))
    else return new Promise<void>((resolve, reject) => (pending = { line, resolve, reject }))

    return undefined
  }, runtime)
  const model = new EmitterModel(behaviour)
  const { pick, text } = references(new Random(seed))
  const emit = (signal: unknown) =>
    assert.equal(
      diagnostics.emit(signal as Signal),
      model.emit(expected(signal, text), time),
      'emit answers admission',
    )
  const drain = async () => {
    for (const run of deferred.splice(0)) run()

    model.start()
    await settle()
  }
  const burst = (count: number, from: number, failed: boolean) => {
    for (let i = 0; i < count; i++)
      emit({
        event: 'http',
        stage: 'request',
        outcome: failed ? 'failed' : 'ok',
        status: 100 + ((from + i) % 500),
      })
  }

  for (const [i, c] of commands.entries()) {
    const at = `command ${i} (${c.kind})`

    if (c.kind === 'emit') emit(build(c.spec, pick))
    else if (c.kind === 'burst') burst(c.count, c.from, c.failed)
    else if (c.kind === 'flood') {
      for (let k = 0; k < 3; k++) {
        burst(64, 64 * k, false)
        await drain()
      }
    } else if (c.kind === 'drain') await drain()
    else if (c.kind === 'release') {
      const held = pending
      pending = undefined

      if (held && c.ok) {
        delivered.push(held.line)
        held.resolve()
      } else held?.reject(new Error(sentinel))

      model.release(c.ok)
      await settle()
    } else if (c.kind === 'advance') time += c.ms
    else {
      const result = { privateResult: sentinel }
      const error = new Error(sentinel)
      const ref = pick(c.ref)
      const observed = observe(
        diagnostics,
        c.event,
        c.stage as never,
        async () => {
          time += c.ms

          if (c.drainInside) await drain()

          if (c.ok) return result

          throw error
        },
        ref as SupportRef,
      )
      const outcome = await observed.then(
        (value) => ({ value }),
        (thrown: unknown) => ({ thrown }),
      )
      // The very value or error the work produced, whatever the sink did meanwhile.
      if (c.ok) assert.ok('value' in outcome && outcome.value === result, `${at}: result`)
      else assert.ok('thrown' in outcome && outcome.thrown === error, `${at}: error`)

      seen.observedFailure += c.ok ? 0 : 1
      model.emit(
        expected(
          {
            event: c.event,
            stage: c.stage,
            ref,
            outcome: c.ok ? 'ok' : 'failed',
            durationMs: c.ms,
          },
          text,
        ),
        time,
      )
    }

    // The whole observable state agrees with the model after every command.
    assert.deepEqual(diagnostics.stats(), model.stats(), `${at}: counters`)
    assert.equal(lines.length, model.writes, `${at}: sink writes`)
    assert.equal(pending !== undefined, model.stalled !== undefined, `${at}: write in flight`)
    assert.equal(deferred.length, model.scheduled ? 1 : 0, `${at}: deferred drains`)
    assert.deepEqual(
      delivered.map((line) => JSON.parse(line) as unknown),
      model.delivered,
      `${at}: delivered lines`,
    )

    if (model.stalled && model.queue.length) seen.stalledWithQueue++
  }

  for (const line of lines) assert.equal(rejectLine(line, [sentinel]), undefined, line)

  for (const [k, v] of Object.entries(model.refusals)) seen[k as keyof typeof seen] += v

  seen.failedWrite += model.writes - model.delivered.length - (model.stalled ? 1 : 0)
  seen.clamped += model.delivered.filter((line) => line.durationMs === 600_000).length
}

test('each signal is rebuilt at runtime or dropped; every line passes the collector', async () => {
  const seen = coverage()
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.array(specArb, { minLength: 1, maxLength: 40, size: 'max' }),
      (seed, specs) =>
        play(
          seed,
          ['ok'],
          specs.flatMap((spec) => [
            { kind: 'emit' as const, spec },
            { kind: 'drain' as const },
            { kind: 'advance' as const, ms: 1000 },
          ]),
          seen,
        ),
    ),
    { seed: 0x0b5e, numRuns: runs(60, 600) },
  )
  assert.ok(seen.invalid > 0 && seen.clamped > 0, JSON.stringify(seen))
})

test('emit, queue and drain agree with the model under any sink, clock step, drain', async () => {
  const seen = coverage()
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.array(writeArb, { minLength: 1, maxLength: 12 }),
      fc.array(commandArb, { minLength: 1, maxLength: 80, size: 'max' }),
      (seed, writes, commands) => play(seed, writes, commands, seen),
    ),
    { seed: 0x0b5f, numRuns: runs(80, 1000) },
  )

  // Every refusal kind, failed and stalled writes, clamped durations and failed work occurred.
  for (const [k, v] of Object.entries(seen)) assert.ok(v > 0, `never saw ${k}`)
})

// ------------------------------------------------------------------ support references

/** A client's key: one of five, none, a fresh one, the last printable reference, a key with a
 * newline or in capitals, or any string. */
type NonceToken =
  | { kind: 'key' | 'newline' | 'upper'; index: number }
  | { kind: 'none' | 'fresh' | 'text' }
  | { kind: 'junk'; value: string }

type RefCommand =
  | { kind: 'get'; nonce: NonceToken; dt: number }
  | { kind: 'fill'; count: number }
  | { kind: 'fail' }

const nonceArb: fc.Arbitrary<NonceToken> = fc.oneof(
  {
    weight: 12,
    arbitrary: fc.nat({ max: 4 }).map((index) => ({ kind: 'key' as const, index })),
  },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom('none' as const, 'fresh' as const, 'text' as const)
      .map((kind) => ({ kind })),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constantFrom('newline' as const, 'upper' as const),
      index: fc.nat({ max: 4 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.string({ maxLength: 40 }).map((value) => ({ kind: 'junk' as const, value })),
  },
)
const refCommandArb: fc.Arbitrary<RefCommand> = fc.oneof(
  {
    weight: 20,
    arbitrary: fc.record({
      kind: fc.constant('get' as const),
      nonce: nonceArb,
      dt: fc.oneof(
        fc.constant(0),
        fc.nat({ max: 1000 }),
        fc.constantFrom(60_000, 119_999, 179_999, 180_000, 180_001),
        fc.nat({ max: 400_000 }),
        fc.integer({ min: -1000, max: 0 }),
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc
      .oneof(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1000, max: 1100 }))
      .map((count) => ({ kind: 'fill' as const, count })),
  },
  { weight: 2, arbitrary: fc.constant({ kind: 'fail' as const }) },
)

function uuid(random: Random) {
  const b = random.bytes(16)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  const hex = Buffer.from(b).toString('hex')
  return [0, 8, 12, 16, 20].map((at, i, cuts) => hex.slice(at, cuts[i + 1])).join('-')
}

/**
 * Whether a reference's digits share a run of twelve with the key's: minted from it, not fresh.
 * Twelve (48 bits): a sweep mints about 1.6 million references, and runs of eight (32 bits) met
 * by chance in one of them.
 */
const derived = (text: string, nonce: string | undefined) => {
  const digits = nonce?.replaceAll('-', '').toLowerCase() ?? ''
  return Array.from({ length: 5 }, (_, i) => text.slice(2 + i, 14 + i)).some((run) =>
    digits.includes(run),
  )
}

test('a key is never a printable reference; a reference expires without sliding refresh', () => {
  const seen = { evicted: 0, expiredAfterUse: 0, hits: 0, refused: 0, entropyFailed: 0 }
  fc.assert(
    fc.property(
      seedArb,
      fc.array(refCommandArb, { minLength: 1, maxLength: 60, size: 'max' }),
      (seed, commands) => {
        const random = new Random(seed)
        const pool = random.fork('keys')
        const keys = Array.from({ length: 5 }, () => uuid(pool))
        const fresh = random.fork('fresh')
        let now = 0
        let failing = false
        const attempts = new Attempts({
          clock: { now: () => now, monotonic: () => now },
          entropy: {
            bytes(n) {
              if (!failing) return random.bytes(n)

              failing = false
              throw new Error(sentinel)
            },
            uuid: unused,
          },
        })
        const model = new AttemptsModel()
        const refs = new Set<object>()
        const texts = new Set<string>()
        const used = new Map<string, number>()
        let last: string | undefined
        const nonceOf = (n: NonceToken): string | undefined => {
          switch (n.kind) {
            case 'key':
              return keys[n.index]!
            case 'newline':
              return keys[n.index]! + '\n'
            case 'upper':
              return keys[n.index]!.toUpperCase()
            case 'none':
              return undefined
            case 'fresh':
              return uuid(fresh)
            case 'text':
              return last ?? 'S-0123456789abcdef'
            case 'junk':
              return n.value
          }
        }

        const get = (nonce: string | undefined) => {
          const want = model.expect(nonce, now)
          const willFail = want.fresh && failing
          const got = attempts.get(nonce, now)
          const at = `get(${JSON.stringify(nonce)}) at ${now}`

          if (!want.fresh && !want.ref) {
            assert.equal(got, undefined, `${at}: an invalid key has no reference`)
            seen.refused++
            return
          }

          if (want.ref) {
            assert.equal(got, want.ref, `${at}: a live key keeps its reference`)
            seen.hits++
            used.set(nonce!, now)
            return
          }

          if (willFail) {
            assert.equal(got, undefined, `${at}: entropy failed`)
            seen.entropyFailed++
            return
          }

          assert.ok(got && !refs.has(got), `${at}: a fresh reference`)
          const text = referenceText(got)
          assert.ok(printable(text) && collectorAcceptsRef(text), `${at}: printable ${text}`)
          assert.ok(!texts.has(text) && !derived(text, nonce), `${at}: a new text, not the key`)
          assert.ok(!printable(text + '\n') && !collectorAcceptsRef(text + '\n'))

          if (nonce !== undefined && used.has(nonce)) seen.expiredAfterUse++

          used.delete(nonce!)
          refs.add(got)
          texts.add(text)
          last = text
          model.minted(nonce, now, got)
        }

        for (const c of commands) {
          if (c.kind === 'fail') failing = true
          else if (c.kind === 'fill') {
            for (let i = 0; i < c.count; i++) get(uuid(fresh))

            // The key evicted last has lost its reference, however recent it was.
            if (model.lastEvicted) get(model.lastEvicted)
          } else {
            now += c.dt
            get(nonceOf(c.nonce))
          }
        }

        seen.evicted += model.evicted
      },
    ),
    { seed: 0x5e4f, numRuns: runs(60, 600) },
  )

  for (const [k, v] of Object.entries(seen)) assert.ok(v > 0, `never saw ${k}`)
})
