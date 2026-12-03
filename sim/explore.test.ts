// Properties of the S7 exploration machinery that need no database: exhaustive enumeration is
// complete (it counts what a brute-force walk of the choice tree counts), partial-order reduction
// keeps exactly one interleaving per equivalence class and loses no final state, and schedules
// replay runs exactly.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { exhaustive, type Footprint, type Scenario, type StepInfo } from './exhaustive.ts'
import { EventLog } from './log.ts'
import { Follow } from './schedule.ts'
import { Simulator, type Choice, type Chooser } from './scheduler.ts'

// An actor script. `work` waits for one scheduler step; `sleep` for a virtual timer; `read` and
// `write` wait for a step and then touch a shared register, recording what they touched.
type Op =
  | { kind: 'work' }
  | { kind: 'sleep'; ms: number }
  | { kind: 'read' | 'write'; reg: number }

const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })

/** Runs the scripts once; resolves with the final registers and every value each read saw. */
async function play(
  actors: Op[][],
  log: EventLog,
  choose?: (sim: Simulator) => Chooser,
  seed = 1n,
): Promise<string> {
  let chooser: Chooser | undefined
  const sim = new Simulator({
    seed,
    log,
    ...(choose && { choose: (c: Choice) => chooser!(c) }),
  })
  chooser = choose?.(sim)
  const registers = [0, 0]
  const seen: string[] = []

  for (const [i, script] of actors.entries()) {
    void sim.spawn(`a${i}`, async () => {
      for (const [k, op] of script.entries()) {
        await new Promise<void>((resolve) =>
          op.kind === 'sleep'
            ? sim.timer(op.ms, 'sleep', resolve)
            : sim.ready({ label: `a${i}#${k}`, run: resolve }),
        )

        if (op.kind === 'read') {
          seen.push(`a${i}#${k}=${registers[op.reg]}`)
          sim.record('touch', { read: op.reg })
        } else if (op.kind === 'write') {
          registers[op.reg] = 10 * (i + 1) + k
          sim.record('touch', { write: op.reg })
        }
      }
    })
  }

  await sim.run()
  return `${registers.join(',')} ${seen.sort().join(' ')}`
}

/** A scenario whose single "failure" names the final state, so every run reports its outcome. */
const scenario = (actors: Op[][]): Scenario => ({
  run: async ({ choose, log }) => [await play(actors, log, choose)],
})

/** Register footprints from the touch events: reads commute, a write conflicts with any access. */
function touches(step: StepInfo): Footprint {
  const fp: Footprint = { global: false, reads: [], locks: [], publishes: [], effects: [] }

  for (const e of step.events) {
    if (e.kind !== 'touch') continue

    if (e.data.read !== undefined) fp.reads.push(`r${e.data.read}`)
    else {
      fp.locks.push(`r${e.data.write}`)
      fp.publishes.push(`r${e.data.write}`)
    }
  }

  return fp
}

/**
 * The reference: walk the tree of choice prefixes. Each prefix is run from scratch; the run stops
 * at the first branching step past the prefix and its candidates become the children. Runs that
 * finish inside their prefix are the leaves: the interleavings.
 */
async function bruteForce(actors: Op[][]): Promise<number> {
  class Stop extends Error {}
  const frontier: number[][] = [[]]
  let leaves = 0

  while (frontier.length) {
    const prefix = frontier.pop()!
    let branches = 0

    try {
      await play(actors, new EventLog(), () => {
        let at = 0
        return ({ labels }) => {
          if (labels.length === 1) return 0

          if (at < prefix.length) return prefix[at++]!

          branches = labels.length
          throw new Stop()
        }
      })
      leaves++
    } catch (error) {
      if (!(error instanceof Stop)) throw error

      for (let c = 0; c < branches; c++) frontier.push([...prefix, c])
    }
  }

  return leaves
}

const scriptsOf = (op: fc.Arbitrary<Op>, maxOps: number) =>
  fc
    .array(fc.array(op, { maxLength: 3 }), { minLength: 1, maxLength: 3 })
    .filter((actors) => actors.flat().length <= maxOps)

const timed: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.constant({ kind: 'work' as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('sleep' as const),
      ms: fc.integer({ min: 0, max: 3 }),
    }),
  },
)

test('exhaustive mode counts exactly the interleavings a brute-force walk finds', async () => {
  await fc.assert(
    fc.asyncProperty(scriptsOf(timed, 7), async (actors) => {
      const result = await exhaustive(scenario(actors), { por: false })
      assert.ok(result.complete)
      assert.equal(result.abandoned, 0)
      assert.equal(result.interleavings, result.runs)
      assert.equal(result.interleavings, await bruteForce(actors))
      // Every complete run is a distinct sequence of choices.
      const seen = new Set<string>()
      const onRun = (r: { labels: string[] }) => void seen.add(r.labels.join())
      await exhaustive(scenario(actors), { por: false, onRun })
      assert.equal(seen.size, result.interleavings)
    }),
    { seed: 0xe7a1, numRuns: 60 },
  )
})

test('with only steps to interleave, the count is the multinomial coefficient', async () => {
  const factorial = (n: number): number => (n <= 1 ? 1 : n * factorial(n - 1))

  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 3 }),
      async (lengths) => {
        const actors = lengths.map((n) =>
          Array.from({ length: n }, () => ({ kind: 'work' as const })),
        )
        const result = await exhaustive(scenario(actors), { por: false })
        const total = lengths.reduce((a, b) => a + b, 0)
        const expected = lengths.reduce((q, n) => q / factorial(n), factorial(total))
        assert.equal(result.interleavings, expected)
      },
    ),
    { seed: 0x3017, numRuns: 40 },
  )
})

const touching: fc.Arbitrary<Op> = fc.oneof(
  fc.constant({ kind: 'work' as const }),
  fc.record({
    kind: fc.constantFrom('read' as const, 'write' as const),
    reg: fc.integer({ min: 0, max: 1 }),
  }),
)

/** Mazurkiewicz class of a run: the order of every pair of dependent operations. */
function trace(labels: readonly string[], actors: Op[][]): string {
  const ops = labels.map((label) => {
    const [, i, k] = /^a(\d+)#(\d+)$/.exec(label)!.map(Number) as [number, number, number]
    return { label, actor: i, op: actors[i]![k]! }
  })
  const dependent = (x: (typeof ops)[number], y: (typeof ops)[number]) =>
    x.actor === y.actor ||
    (x.op.kind !== 'work' &&
      y.op.kind !== 'work' &&
      x.op.kind !== 'sleep' &&
      y.op.kind !== 'sleep' &&
      x.op.reg === y.op.reg &&
      (x.op.kind === 'write' || y.op.kind === 'write'))
  const pairs: string[] = []

  for (let a = 0; a < ops.length; a++)
    for (let b = a + 1; b < ops.length; b++)
      if (dependent(ops[a]!, ops[b]!)) pairs.push(`${ops[a]!.label}<${ops[b]!.label}`)

  return pairs.sort().join(' ')
}

test('reduction keeps one interleaving per equivalence class and every final state', async () => {
  let reduced = 0
  let full = 0

  await fc.assert(
    fc.asyncProperty(scriptsOf(touching, 7), async (actors) => {
      const all = { traces: new Set<string>(), states: new Set<string>() }
      const por = { traces: [] as string[], states: new Set<string>() }
      const a = await exhaustive(scenario(actors), {
        por: false,
        onRun: (r) => {
          all.traces.add(trace(r.labels, actors))
          all.states.add(r.failures[0]!)
        },
      })
      const b = await exhaustive(scenario(actors), {
        por: true,
        footprint: touches,
        onRun: (r) => {
          por.traces.push(trace(r.labels, actors))
          por.states.add(r.failures[0]!)
        },
      })
      assert.ok(b.complete)
      assert.deepEqual(por.states, all.states)
      assert.equal(new Set(por.traces).size, por.traces.length, 'two runs of one class')
      assert.deepEqual(new Set(por.traces), all.traces)
      full += a.interleavings
      reduced += b.interleavings
    }),
    { seed: 0x9047, numRuns: 80 },
  )

  // The reduction is not vacuous over the sample.
  assert.ok(reduced * 2 < full, `${reduced} of ${full}`)
})

test('a schedule replays its run exactly; an empty one is the seed itself', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, scriptsOf(timed, 9), async (seed, actors) => {
      const own = new EventLog({ keep: true })
      await play(actors, own, undefined, seed)
      const follow = new Follow({ prefix: [] }, seed)
      const same = new EventLog({ keep: true })
      await play(actors, same, (sim) => follow.chooser(() => sim.step), seed)
      assert.equal(same.hash, own.hash)

      // Replaying the recorded choices with an unrelated stream after them changes nothing.
      const again = new EventLog({ keep: true })
      const replay = new Follow({ prefix: follow.choices, key: seed ^ 0x5a5an }, seed)
      await play(actors, again, (sim) => replay.chooser(() => sim.step), seed)
      assert.equal(again.hash, own.hash)
      assert.equal(replay.diverged, -1)
    }),
    { seed: 0x5c4e, numRuns: 150 },
  )
})
