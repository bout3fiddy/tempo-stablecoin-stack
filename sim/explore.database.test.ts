// Properties of S7 exploration on real PostgreSQL: exhaustive mode finds the
// FOR UPDATE mutant with certainty and its reduction loses no outcome. The push lane's property
// (it replays recorded failures and prints the commands that reproduce them) is in
// lane.database.test.ts.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { runs, sweeping } from './budget.ts'
import type { Mutant } from './demo.ts'
import { exhaustive } from './exhaustive.ts'
import { Databases, exhaustiveClaim } from './explore.ts'
import type { Chooser, Simulator } from './scheduler.ts'
import { Cluster } from './storage.ts'
import { runTrial, small } from './trial.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

test('exhaustive: the claim always holds; without FOR UPDATE it fails, replayably', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const real = await exhaustiveClaim(cluster, { seed, knobs: small })
      assert.ok(real.complete)
      assert.ok(real.interleavings > 1)
      assert.deepEqual(real.failing, [])

      const mutant: Mutant = 'drop-for-update'
      const bad = await exhaustiveClaim(cluster, { seed, knobs: small, mutant })
      assert.ok(bad.complete)
      assert.ok(bad.failing.length > 0, 'the mutant survived every interleaving')
      assert.ok(bad.failing.every((r) => r.failures.includes('each job claimed once')))

      // The failing interleaving replays from its seed and choices alone.
      const first = bad.failing[0]!
      const again = await runTrial(cluster, {
        seed,
        knobs: small,
        mutant,
        schedule: { prefix: first.choices },
      })
      assert.deepEqual(again.failures, first.failures)
      assert.equal(again.follow!.diverged, -1)
    }),
    { seed: 0x5e7, numRuns: runs(1, 3) },
  )
})

/**
 * `choose` with the first branching choices taken from `prefix`: the search sees those steps as
 * single-candidate ones, so it explores the subtree below them, from the state they reach, with
 * nothing asleep.
 */
const below =
  (prefix: readonly number[], choose: (sim: Simulator) => Chooser) =>
  (sim: Simulator): Chooser => {
    const inner = choose(sim)
    let forced = 0
    return (choice) => {
      if (choice.labels.length < 2 || forced >= prefix.length) return inner(choice)

      const i = prefix[forced++]!
      inner({ ...choice, labels: [choice.labels[i]!], timer: choice.timer === i ? 0 : -1 })
      return i
    }
  }

// Under the FOR UPDATE mutant the outcomes vary most: who claims, who waits, double claims. Full
// enumeration of the whole tree costs about 340 runs, so it runs in the sweep. The push compares
// the two searches from the state the leftmost three branching choices reach: about 50 runs, and
// the same six outcomes. A search from a reachable state with nothing asleep is the same
// algorithm on a smaller tree. The abstract scripts of explore.test.ts cover the rest.
const reduction = sweeping ? { prefix: [], ratio: 5 } : { prefix: [0, 0, 0], ratio: 4 }

test('exhaustive: the reduction reaches every outcome that full enumeration reaches', async () => {
  await fc.assert(
    fc.asyncProperty(
      seedArb,
      fc.constant<Mutant>('drop-for-update'),
      async (seed, mutant) => {
        const outcomes = async (por: boolean) => {
          const seen = new Set<string>()
          const databases = new Databases(cluster)

          try {
            const result = await exhaustive(
              {
                async run({ choose, observe, log }) {
                  const database = await databases.take()

                  try {
                    const { run, failures } = await runTrial(
                      cluster,
                      { seed, knobs: small, mutant },
                      {
                        database,
                        choose: below(reduction.prefix, choose),
                        observe: por ? observe : undefined,
                        log,
                      },
                    )
                    // Who claimed, in order; lock waits; overlaps; broken properties.
                    seen.add(
                      [
                        run.claims.map((c) => c.worker).join('+'),
                        run.waits.map((w) => `${w.actor}:${w.lock}`).join('+'),
                        run.overlaps.length,
                        ...failures,
                      ].join(' '),
                    )
                    return failures
                  } finally {
                    await databases.drop(database)
                  }
                },
              },
              { por },
            )
            return { result, seen }
          } finally {
            await databases.close()
          }
        }
        const full = await outcomes(false)
        const reduced = await outcomes(true)
        assert.ok(full.result.complete && reduced.result.complete)
        assert.deepEqual(reduced.seen, full.seen)
        assert.ok(full.seen.size > 1 && full.result.failing.length > 0, 'a trivial subtree')
        assert.ok(reduced.result.interleavings * reduction.ratio < full.result.interleavings)
      },
    ),
    { seed: 0x9e0, numRuns: 1 },
  )
})

// Coverage-guided versus random search on the rare short-lease mutant is evidence, not an
// invariant, so it is not on the push path; reproduce it with
// npm run sim -- --explore 2000 --mutant short-lease --trials 20 --compare
// (S7).
