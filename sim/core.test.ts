// Properties of the simulator core that need no database: seeded streams and virtual timers.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import fc from 'fast-check'
import { GuardTrip, real, trips } from './guard.ts'
import { EventLog } from './log.ts'
import { Random, stream, streamNames, streams } from './random.ts'
import { virtualFiles, virtualRuntime } from './runtime.ts'
import { Simulator, type TimerHandle } from './scheduler.ts'

const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
const settings = { seed: 0x5eed, numRuns: 200 }

function draw(random: Random, n: number) {
  return Array.from({ length: n }, () => random.next())
}

test('PRNG streams replay exactly from the seed', () => {
  fc.assert(
    fc.property(
      seedArb,
      fc.constantFrom(...streamNames),
      fc.integer({ min: 1, max: 64 }),
      (seed, name, n) => {
        const a = streams(seed)[name]
        const b = stream(seed, name)
        assert.deepEqual(draw(a, n), draw(b, n))
        const x = new Random(a.key).fork('actor')
        const y = new Random(b.key).fork('actor')
        assert.deepEqual(draw(x, n), draw(y, n))
        assert.deepEqual(stream(seed, name).bytes(n), stream(seed, name).bytes(n))
      },
    ),
    settings,
  )
})

test('PRNG streams are independent: draws from one never shift another', () => {
  fc.assert(
    fc.property(
      seedArb,
      fc.array(fc.constantFrom(...streamNames), { maxLength: 200 }),
      (seed, schedule) => {
        // Each stream alone, then all four interleaved by an arbitrary schedule.
        const alone = Object.fromEntries(
          streamNames.map((name) => [
            name,
            draw(stream(seed, name), schedule.filter((s) => s === name).length),
          ]),
        )
        const mixed = streams(seed)
        const seen: Record<string, number[]> = Object.fromEntries(streamNames.map((n) => [n, []]))

        for (const name of schedule) seen[name]!.push(mixed[name].next())

        assert.deepEqual(seen, alone)

        // Distinct names (and forks) start from distinct states.
        const heads = [
          ...streamNames.map((name) => draw(stream(seed, name), 4).join()),
          draw(mixed.workload.fork('w1'), 4).join(),
          draw(mixed.workload.fork('w2'), 4).join(),
        ]
        assert.equal(new Set(heads).size, heads.length)
      },
    ),
    settings,
  )
})

test('bounded draws stay in range', () => {
  fc.assert(
    fc.property(seedArb, fc.integer({ min: 1, max: 2 ** 32 }), (seed, bound) => {
      const random = stream(seed, 'scheduling')

      for (let i = 0; i < 16; i++) {
        const x = random.int(bound)
        assert.ok(Number.isInteger(x) && x >= 0 && x < bound)
        const f = random.float()
        assert.ok(f >= 0 && f < 1)
      }
    }),
    settings,
  )
})

// An actor script: sleep on a timer, register a timer without waiting for it, or wait on a ready
// completion (a stand-in for a statement or RPC that the scheduler resolves at some step).
type Op = { kind: 'sleep' | 'after'; ms: number } | { kind: 'work' }
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('sleep' as const), ms: fc.integer({ min: 0, max: 50 }) }),
  fc.record({ kind: fc.constant('after' as const), ms: fc.integer({ min: 0, max: 50 }) }),
  fc.record({ kind: fc.constant('work' as const) }),
)
const scripts = fc.array(fc.array(op, { maxLength: 12 }), { minLength: 1, maxLength: 5 })

async function simulate(seed: bigint, actors: Op[][], timerRace: number) {
  const sim = new Simulator({ seed, timerRace, log: new EventLog({ keep: true }) })
  const fired: Array<{ due: number; seq: number; at: number }> = []
  const handles: TimerHandle[] = []
  const timer = (ms: number, done?: () => void) => {
    const handle: TimerHandle = sim.timer(ms, 'probe', () => {
      fired.push({ due: handle.due, seq: handle.seq, at: sim.now })
      done?.()
    })
    handles.push(handle)
  }

  for (const [i, script] of actors.entries()) {
    void sim.spawn(`a${i}`, async () => {
      for (const step of script) {
        if (step.kind === 'sleep') await new Promise<void>((resolve) => timer(step.ms, resolve))
        else if (step.kind === 'after') timer(step.ms)
        else await new Promise<void>((resolve) => sim.ready({ label: `work a${i}`, run: resolve }))
      }
    })
  }

  const summary = await sim.run()
  return { sim, fired, handles, summary }
}

test('virtual timers fire in (time, sequence) order whatever the scheduling choices', async () => {
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      scripts,
      fc.constantFrom(0, 0.25, 1),
      async (seed, actors, timerRace) => {
        const { fired, handles, summary } = await simulate(seed, actors, timerRace)
        assert.equal(summary.stopped, 'idle')
        // Every timer fired once, at its due time, in (due, seq) order.
        assert.equal(fired.length, handles.length)

        for (const [i, f] of fired.entries()) {
          assert.equal(f.at, f.due)
          const prev = fired[i - 1]

          if (prev) assert.ok(prev.due < f.due || (prev.due === f.due && prev.seq < f.seq))
        }
      },
    ),
    { seed: 0x71e5, numRuns: 300 },
  )
})

test('the same seed gives the same log hash; the scheduling stream chooses the order', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, scripts, async (seed, actors) => {
      const a = await simulate(seed, actors, 0.25)
      const b = await simulate(seed, actors, 0.25)
      assert.equal(a.sim.log.hash, b.sim.log.hash)
      assert.deepEqual(a.sim.log.events, b.sim.log.events)

      // One completion per step: each step resolves exactly one choice.
      const steps = a.sim.log.events.filter((e) => e.kind === 'pick' || e.kind === 'timer')
      assert.deepEqual(
        steps.map((e) => e.step),
        steps.map((_, i) => i + 1),
      )
    }),
    { seed: 0x4a54, numRuns: 150 },
  )
})

test('runtime sleeps, aborts, timeout signals and intervals run in virtual time', async () => {
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.integer({ min: 1, max: 10_000 }),
      fc.integer({ min: 1, max: 10_000 }),
      async (seed, sleep, limit) => {
        const sim = new Simulator({ seed })
        const runtime = virtualRuntime(sim)
        const ticks: number[] = []
        let outcome = ''
        let at = -1

        void sim.spawn('a', async () => {
          const start = runtime.clock.now()
          const signal = runtime.scheduler.timeout(limit)

          try {
            await runtime.scheduler.sleep(sleep, signal)
            outcome = 'slept'
          } catch (error) {
            outcome = (error as DOMException).name
          }

          at = runtime.clock.now() - start
          const interval = runtime.scheduler.every(1_000, () => {
            ticks.push(runtime.clock.monotonic())

            if (ticks.length === 3) interval.cancel()
          })
        })
        await sim.run()

        // A timer registered first wins a tie.
        assert.equal(outcome, limit <= sleep ? 'TimeoutError' : 'slept')
        assert.equal(at, Math.min(sleep, limit))
        assert.deepEqual(ticks, [1, 2, 3].map((k) => at + k * 1_000))
      },
    ),
    settings,
  )
})

test('virtual files: list gives the sorted names directly under a directory', () => {
  const segment = fc.constantFrom('db', 'migrations', 'a.sql', 'b.sql', '001.sql', 'Z', 'x')
  const pathArb = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => `/${s.join('/')}`)

  fc.assert(
    fc.property(fc.uniqueArray(pathArb, { maxLength: 12 }), pathArb, (paths, probe) => {
      // A path cannot be both a file and a directory.
      const kept = paths.filter((p) => !paths.some((q) => q.startsWith(`${p}/`)))
      const files = virtualFiles(Object.fromEntries(kept.map((p) => [p, `body of ${p}`])))
      const under = kept.filter((p) => p.startsWith(`${probe}/`))
      const expected = [...new Set(under.map((p) => p.slice(probe.length + 1).split('/')[0]!))]

      for (const p of kept) assert.equal(files.read(p, 1_000).toString(), `body of ${p}`)

      if (kept.includes(probe)) assert.throws(() => files.list(probe), { code: 'ENOTDIR' })
      else if (!expected.length) assert.throws(() => files.list(`${probe}/`), { code: 'ENOENT' })
      else {
        assert.deepEqual(files.list(probe), expected.sort())
        assert.deepEqual(files.list(`${probe}/`), files.list(probe))
      }
    }),
    settings,
  )
})

// scheduler.external: real asynchronous work (WebCrypto here) settles whenever the thread pool
// finishes it; the run must not show it. Two runs of one seed, with the real completion order
// shuffled by extra real event-loop turns, give the same log and the same delivery order.
test('external work resumes at a step the seed chooses, not when it really settles', async () => {
  const run = async (seed: bigint, sizes: number[], turns: number[]) => {
    const sim = new Simulator({ seed, log: new EventLog({ keep: true }) })
    const runtime = virtualRuntime(sim)
    const order: number[] = []

    void sim.spawn('caller', async () => {
      await runtime.scheduler.sleep(1)
      await Promise.all(
        sizes.map(async (size, i) => {
          const digest = await runtime.scheduler.external(`digest${i}`, async () => {
            for (let k = 0; k < turns[i]!; k++) await new Promise((r) => real.setImmediate(r))

            return crypto.subtle.digest('SHA-256', new Uint8Array(size))
          })
          order.push(i)
          sim.record('digest', { i, bytes: new Uint8Array(digest)[0]! })
        }),
      )
    })
    await sim.run()
    return { hash: sim.log.hash, order }
  }

  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.array(fc.integer({ min: 0, max: 1 << 16 }), { minLength: 1, maxLength: 6 }),
      fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 6, maxLength: 6 }),
      async (seed, sizes, turns) => {
        const a = await run(seed, sizes, sizes.map(() => 0))
        const b = await run(seed, sizes, turns)
        assert.equal(a.hash, b.hash)
        assert.deepEqual(a.order, b.order)
        assert.equal(a.order.length, sizes.length)
      },
    ),
    { seed: 0xe7, numRuns: 60 },
  )
})

// C2: a run that uses only the virtual runtime never trips the guard; any real clock, timer or
// listener used inside a run trips it, is recorded and throws; outside a run nothing is guarded.
const leaks = {
  'Date.now': () => Date.now(),
  'performance.now': () => performance.now(),
  'Math.random': () => Math.random(),
  'process.hrtime.bigint': () => process.hrtime.bigint(),
  'node:crypto randomBytes': () => crypto.randomBytes(8),
  'node:crypto randomUUID': () => crypto.randomUUID(),
  'crypto.getRandomValues': () => globalThis.crypto.getRandomValues(new Uint8Array(8)),
  'crypto.randomUUID': () => globalThis.crypto.randomUUID(),
  'global setTimeout': () => setTimeout(() => {}, 1),
  'global setInterval': () => setInterval(() => {}, 1),
  'global setImmediate': () => setImmediate(() => {}),
  'AbortSignal.timeout': () => AbortSignal.timeout(1),
} as const

test('virtual programs never trip the C2 guard; real clocks and timers always do', async () => {
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      scripts,
      fc.option(fc.constantFrom(...(Object.keys(leaks) as (keyof typeof leaks)[])), {
        nil: undefined,
      }),
      async (seed, actors, leak) => {
        const before = trips().length
        let thrown: unknown

        if (leak) {
          const sim = new Simulator({ seed })
          void sim.spawn('leaky', async () => {
            await virtualRuntime(sim).scheduler.sleep(1)

            try {
              leaks[leak]()
            } catch (error) {
              thrown = error
            }
          })
          await sim.run()
        } else await simulate(seed, actors, 0.25)

        const tripped = trips().slice(before)

        if (leak) {
          assert.ok(thrown instanceof GuardTrip)
          assert.deepEqual(
            tripped.map((t) => t.what),
            [leak],
          )
        } else assert.deepEqual(tripped, [])

        // Disarmed after the run: the real primitives are back.
        assert.equal(typeof Date.now(), 'number')
        clearTimeout(setTimeout(() => {}, 1))
      },
    ),
    { seed: 0xc2, numRuns: 100 },
  )
})
