// Properties of the worker supervisor on the simulator (sim/supervisor.ts; S8):
// the real service() of server/main/lifecycle.ts under every sink behaviour, checked against a
// model of its contract on every seed, each runtime mutant caught on every seed, and the stage
// check over random stage lists. Replaces the example tests of server/main/lifecycle.test.ts
// (since deleted) and covers the readiness and drain behaviour of the in-process service
// that integration/protected.test.ts asserts over a socket.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { service } from '../server/main/lifecycle.ts'
import { Diagnostics, workerStages, type WorkerStage } from '../server/observability/diagnostics.ts'
import { runs } from './budget.ts'
import { virtualRuntime } from './runtime.ts'
import { Simulator } from './scheduler.ts'
import {
  featureNames,
  features,
  isolation,
  mutantNames,
  refusedBind,
  replay,
  runSupervisor,
  runVariants,
  sinkKinds,
  targets,
  violations,
  visible,
  type Violation,
} from './supervisor.ts'

const seedArb = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
const show = (found: Violation[]) =>
  found
    .slice(0, 8)
    .map((v) => `  ${v.property}: ${v.detail}`)
    .join('\n')

test('every sink: the supervisor keeps its contract, and diagnostics never decide', async () => {
  const exercised = new Set<string>()

  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const [base, ...rest] = await runVariants(seed)

      for (const run of [base!, ...rest]) {
        const found = violations(run)
        assert.deepEqual(found, [], `${replay(seed, run.sink)}\n${show(found)}`)
      }

      for (const run of rest) {
        const found = isolation(base!, run)
        assert.deepEqual(found, [], `${replay(seed, run.sink)}\n${show(found)}`)
      }

      for (const feature of features(rest[0]!)) exercised.add(feature)
    }),
    { seed: 0x5afe, numRuns: runs(2, 40) },
  )

  // Nothing above held vacuously: the seeds exercised every behaviour the properties judge.
  assert.deepEqual(
    featureNames.filter((name) => !exercised.has(name)),
    [],
  )
})

test('the same seed replays the same run', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, fc.constantFrom(...sinkKinds), async (seed, sink) => {
      const a = await runSupervisor(seed, { sink })
      const b = await runSupervisor(seed, { sink })
      assert.equal(a.hash, b.hash)
      assert.deepEqual(visible(a), visible(b))
      assert.deepEqual(a.stats, b.stats)
    }),
    { seed: 0x5eed, numRuns: runs(1, 10) },
  )
})

// Each runtime mutant breaks its property on every seed (with the sink and knobs that show it).
for (const mutant of mutantNames) {
  const { property, sink, knobs } = targets[mutant]

  test(`mutant: ${mutant} breaks "${property}"`, async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const found = violations(await runSupervisor(seed, { sink, mutant, knobs }))
        assert.ok(
          found.some((v) => v.property === property),
          `${replay(seed, sink, mutant)} survived; it broke ${show(found) || 'nothing'}`,
        )
      }),
      { seed: 0xbad5, numRuns: runs(1, 20) },
    )
  })
}

test('a refused bind reports listen failed, no drain, and keeps its error', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const found = await refusedBind(seed)
      assert.deepEqual(found, [], `refusedBind(${seed}n)\n${show(found)}`)
    }),
    { seed: 0xb1d, numRuns: runs(3, 30) },
  )
})

test('mismatched worker stages are refused', () => {
  const runtime = virtualRuntime(new Simulator({ seed: 0n }))
  const signal = new AbortController().signal
  const stage = fc.constantFrom<string>(...workerStages, 'worker', 'ready', 'worker_issue ', '')
  const lists = fc.oneof(fc.shuffledSubarray([...workerStages]), fc.array(stage, { maxLength: 8 }))
  let accepted = 0

  fc.assert(
    fc.property(lists, fc.boolean(), fc.nat({ max: 7 }), (stages, same, other) => {
      const count = same ? stages.length : other
      const named = stages as WorkerStage[]
      const valid =
        stages.length === count &&
        new Set(stages).size === stages.length &&
        named.every((s) => workerStages.includes(s)) &&
        count > 0
      const supervise = (diagnostics?: Diagnostics) => () =>
        service(
          () => new Response('app'),
          Array.from({ length: count }, () => async () => {}),
          async () => {},
          signal,
          { runtime, ...(diagnostics && { diagnostics }), stages: named },
        )

      // Stages name the workers for diagnostics only; without diagnostics they are not read.
      assert.doesNotThrow(supervise())

      if (valid) assert.doesNotThrow(supervise(new Diagnostics(() => {}, runtime)))
      else assert.throws(supervise(new Diagnostics(() => {}, runtime)))

      accepted += valid ? 1 : 0
    }),
    { seed: 0x57a9e, numRuns: runs(300, 3000) },
  )

  // Both sides of the check were exercised.
  assert.ok(accepted > 0 && accepted < runs(300, 3000), `${accepted} valid stage lists`)
})
