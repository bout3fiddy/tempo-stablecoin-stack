// Properties of the wallet benchmark's report (report.ts, probe.ts) and its browser-free CLI
// (wallet.ts --compare): nearest-rank statistics, the renderer throttle guard, control margins,
// argument selection, exit codes, and the comparison of reports rebuilt from their observations.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { runs } from '../../sim/budget.ts'
import { expectedChecksum, probeWork, rendererProbe, ThrottleGuardError } from './probe'
import {
  assertControlMargins,
  benchmark,
  budgetExit,
  byInteraction,
  compare,
  conditions,
  deadlineMs,
  interactions,
  keyDelay,
  makeReport,
  parseArgs,
  percentile,
  receiptDelay,
  stats,
  summarize,
  type Condition,
  type Control,
  type Environment,
  type Interaction,
} from './report'

// ---------------------------------------------------------------- generators

const controls = ['none', 'slow-receipt', 'slow-input'] as const
const duration = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 1500 }) },
  fc.double({ min: 0.001, max: deadlineMs, noNaN: true }),
)
const pair = (before: number, after: number) => ({
  before: { elapsedMs: before, checksum: expectedChecksum },
  after: { elapsedMs: after, checksum: expectedChecksum },
})
// Probe pairs whose median ratio clears the condition's guard (single at most 1.6, load at
// least 2): every pair's ratio does.
const clearPair = (condition: Condition) =>
  fc
    .integer({ min: 1, max: 50 })
    .chain((before) =>
      (condition === 'single'
        ? fc.integer({ min: 1, max: Math.floor(1.6 * before) })
        : fc.integer({ min: 2 * before, max: 8 * before })
      ).map((after) => pair(before, after)),
    )
const observed = (condition: Condition) => {
  const { concurrency, rounds, warmups } = conditions[condition]
  const n = concurrency * rounds
  const samples = fc.array(duration, { minLength: n, maxLength: n })
  return fc.record({
    samples: fc.record({ history: samples, receipt: samples, typing: samples }),
    probes: fc.array(clearPair(condition), {
      minLength: n + warmups * concurrency,
      maxLength: n + warmups * concurrency,
    }),
    elapsedMs: fc.integer({ min: 1, max: deadlineMs }),
  })
}
type Observed = { samples: Record<Interaction, number[]>; probes: unknown; elapsedMs: number }
const summary = (condition: Condition, o: Observed) => {
  const { concurrency, rounds, warmups } = conditions[condition]
  return summarize(condition, o.samples, concurrency * (rounds + warmups), o.elapsedMs, o.probes)
}
const label = fc.string({ minLength: 1, maxLength: 12 }).filter((s) => s.trim() !== '')
// Plain objects, as a report file parses to.
const environment: fc.Arbitrary<Environment> = fc.record(
  {
    node: label,
    chromium: label,
    platform: label,
    arch: label,
    parallelism: fc.integer({ min: 1, max: 64 }),
    osRelease: label,
    cpuModel: label,
  },
  { noNullPrototype: true },
)
const build = fc.stringMatching(/^[0-9a-f]{64}$/)
const run = fc.record({ build, single: observed('single'), load: observed('load') })
type Run = { build: string; single: Observed; load: Observed }
const report = (env: Environment, control: Control, r: Run) =>
  makeReport(r.build, env, control, summary('single', r.single), summary('load', r.load))
type Report = ReturnType<typeof report>

/** The nearest-rank percentile: the least sample with at least ceil(f n) samples at or below it. */
function nearestRank(samples: number[], fraction: number) {
  const rank = Math.ceil(fraction * samples.length)
  return Math.min(...samples.filter((v) => samples.filter((s) => s <= v).length >= rank))
}

// ---------------------------------------------------------------- statistics

test('statistics are nearest-rank over unsorted samples, and only the p95 gates', () => {
  const valid = fc.array(duration, { minLength: 1, maxLength: 40 })
  const fraction = fc.oneof(fc.constantFrom(0.5, 0.95, 1), fc.double({ min: 0, max: 1, noNaN: true }).filter((f) => f > 0))

  fc.assert(
    fc.property(valid, fraction, fc.integer({ min: 1, max: 2000 }), (samples, f, budgetMs) => {
      const copy = [...samples]
      assert.equal(percentile(samples, f), nearestRank(samples, f))
      const result = stats(samples, budgetMs)
      const p95Ms = nearestRank(samples, 0.95)
      assert.deepEqual(result, {
        samplesMs: copy,
        p50Ms: nearestRank(samples, 0.5),
        p95Ms,
        maxMs: Math.max(...samples),
        budgetMs,
        status: p95Ms <= budgetMs ? 'pass' : 'fail',
      })

      // The observations are kept as measured, never sorted in place.
      assert.deepEqual(samples, copy)
    }),
    {
      seed: 0x9e5,
      numRuns: runs(120, 5000),
      // The fixtures this replaced: 20..1 under a 19 ms budget (max 20 passes) and 18 (fails),
      // and a single sample.
      examples: [
        [Array.from({ length: 20 }, (_, i) => 20 - i), 0.95, 19],
        [Array.from({ length: 20 }, (_, i) => 20 - i), 0.95, 18],
        [[3], 0.95, 1],
      ],
    },
  )

  // Outside its domain a percentile refuses: no, too many or non-duration samples, or a
  // fraction outside (0, 1].
  const bad = fc.oneof(
    fc.constant([] as number[]),
    fc.array(duration, { minLength: 41, maxLength: 45 }),
    fc
      .tuple(
        fc.array(duration, { maxLength: 39 }),
        fc.constantFrom(NaN, Infinity, -Infinity, 0, -1, deadlineMs + 1),
        fc.nat(),
      )
      .map(([samples, value, at]) => {
        const spoiled = [...samples]
        spoiled.splice(at % (samples.length + 1), 0, value)
        return spoiled
      }),
  )
  const badFraction = fc.oneof(fc.constantFrom(0, -0.5, 1.1, NaN), fc.double().filter((f) => !(f > 0 && f <= 1)))

  fc.assert(
    fc.property(
      fc.oneof(fc.tuple(bad, fraction), fc.tuple(valid, badFraction)),
      ([samples, f]) => {
        assert.throws(() => percentile(samples, f))
      },
    ),
    { seed: 0x9e6, numRuns: runs(80, 4000) },
  )
})

test('the throttle probe checksum covers every warmup pass as well as the measured one', () => {
  // An independent 32-bit model of the probe's loop over all passes.
  const reference = (work: { iterations: number; warmupPasses: number }) => {
    let checksum = 1n

    for (let pass = 0; pass <= work.warmupPasses; pass++) {
      for (let i = 0; i < work.iterations; i++) {
        checksum = BigInt.asUintN(32, (checksum ^ BigInt(i)) * 16777619n)
      }
    }

    return Number(checksum)
  }

  fc.assert(
    fc.property(
      fc.record({ iterations: fc.integer({ min: 0, max: 600 }), warmupPasses: fc.integer({ min: 0, max: 4 }) }),
      (work) => {
        const result = rendererProbe(work as unknown as typeof probeWork)
        const expected = work === (probeWork as unknown) ? expectedChecksum : reference(work)
        assert.equal(result.checksum, expected)
        assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0)
      },
    ),
    // The shipped work, whose pinned checksum the report verifies.
    { seed: 0xc5, numRuns: runs(15, 400), examples: [[probeWork]] },
  )
})

test('the throttle guard judges the median paired ratio over every journey, warmups included', () => {
  const ratioPair = fc.oneof(
    // Exactly on, and just outside, each guard (single 1.6, load 2) from a few baselines.
    {
      weight: 3,
      arbitrary: fc
        .tuple(fc.constantFrom(5, 10, 20), fc.constantFrom(1.6, 1.61, 2, 1.99))
        .map(([before, ratio]) => pair(before, before * ratio)),
    },
    fc
      .tuple(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 1, max: 200 }))
      .map(([before, after]) => pair(before, after)),
  )
  const input = fc.constantFrom<Condition>('single', 'load').chain((condition) => {
    const { concurrency, rounds, warmups } = conditions[condition]
    const total = concurrency * (rounds + warmups)
    return fc.record({
      condition: fc.constant(condition),
      // A share of the pairs (none to all) has one ratio, so the median often lands on a
      // guard's boundary, and otherwise between distinct ratios.
      common: ratioPair,
      probes: fc
        .tuple(
          fc.integer({ min: 0, max: 4 }),
          fc.array(fc.tuple(fc.integer({ min: 0, max: 3 }), ratioPair), {
            minLength: total,
            maxLength: total,
          }),
        )
        .map(([share, draws]) => draws.map(([draw, p]) => (draw < share ? null : p))),
      corrupt: fc.oneof(
        { weight: 6, arbitrary: fc.constant(undefined) },
        fc.constantFrom('checksum', 'zero', 'infinite', 'missing', 'late'),
      ),
      at: fc.nat(),
    })
  })
  const measured = (condition: Condition) =>
    byInteraction(() => Array<number>(conditions[condition].concurrency * conditions[condition].rounds).fill(1))

  fc.assert(
    fc.property(input, (r) => {
      const { concurrency, rounds, warmups } = conditions[r.condition]
      const journeys = concurrency * (rounds + warmups)
      const probes = r.probes.map((p) => structuredClone(p ?? r.common))
      const at = r.at % probes.length
      const target = probes[at]!

      if (r.corrupt === 'checksum') target.after.checksum++
      else if (r.corrupt === 'zero') target.before.elapsedMs = 0
      else if (r.corrupt === 'infinite') target.after.elapsedMs = Infinity
      else if (r.corrupt === 'late') target.before.elapsedMs = deadlineMs + 1
      else if (r.corrupt === 'missing') probes.splice(at, 1)

      const run = () => summarize(r.condition, measured(r.condition), journeys, 100, probes)

      // A malformed observation is refused outright, never judged by the guard.
      if (r.corrupt) {
        assert.throws(run, (error) => error instanceof assert.AssertionError)
        return
      }

      const ratios = probes.map((p) => p.after.elapsedMs / p.before.elapsedMs)
      const sorted = [...ratios].sort((a, b) => a - b)
      const throttle = {
        ...probeWork,
        observations: probes.map((p, i) => ({ ...p, ratio: ratios[i]! })),
        minRatio: sorted[0]!,
        p50Ratio: nearestRank(ratios, 0.5),
        maxRatio: sorted.at(-1)!,
      }
      const outside = r.condition === 'load' ? throttle.p50Ratio < 2 : throttle.p50Ratio > 1.6

      if (outside) {
        assert.throws(run, (error) => {
          assert.ok(error instanceof ThrottleGuardError)
          assert.deepEqual(error.throttle, throttle)
          return true
        })
      } else assert.deepEqual(run().throttle, throttle)
    }),
    { seed: 0x7407, numRuns: runs(60, 3000) },
  )
})

test('control delays clear every budget table with headroom, and only their own control', () => {
  // The budgets, as the reports carry them.
  const tables = (['single', 'load'] as const).map((condition) => {
    const { concurrency, rounds, warmups } = conditions[condition]
    const n = concurrency * rounds
    const total = n + warmups * concurrency
    const ratio = condition === 'single' ? 1 : 2
    return summarize(
      condition,
      byInteraction(() => Array<number>(n).fill(1)),
      total,
      1,
      Array.from({ length: total }, () => pair(10, 10 * ratio)),
    ).metrics
  })
  const receiptCap = Math.max(...tables.map((t) => t.receipt.budgetMs))
  const typingCap = Math.max(...tables.map((t) => t.typing.budgetMs))
  // The first refused and first accepted delay of each kind are edge cases.
  const delay = (threshold: number) =>
    fc.oneof(fc.constantFrom(threshold - 1, threshold), fc.integer({ min: 0, max: 3 * threshold }))

  fc.assert(
    fc.property(
      delay(Math.ceil((120 * receiptCap) / 100)),
      delay(Math.ceil((115 * typingCap) / 200)),
      fc.constantFrom(...controls),
      (receiptMs, perKeyMs, control) => {
        const clears = 100 * receiptMs >= 120 * receiptCap && 200 * perKeyMs >= 115 * typingCap

        if (clears) assertControlMargins(receiptMs, perKeyMs)
        else assert.throws(() => assertControlMargins(receiptMs, perKeyMs))

        assert.equal(receiptDelay(control) > 0, control === 'slow-receipt')
        assert.equal(keyDelay(control) > 0, control === 'slow-input')
      },
    ),
    {
      seed: 0xde1a,
      numRuns: runs(100, 4000),
      // The shipped delays.
      examples: [[receiptDelay('slow-receipt'), keyDelay('slow-input'), 'none']],
    },
  )
})

// ---------------------------------------------------------------- CLI decisions

test('arguments select exactly one supported operation', () => {
  const token = fc.oneof(
    fc.constantFrom('--compare', '--slow-input', '--slow-receipt', '--slow', '-x', '', ' ', 'a', 'b', 'report.json'),
    fc.string({ maxLength: 6 }),
  )

  // Any short argument list, and often the shape of a comparison or a single flag.
  const argv = fc.oneof(
    fc.array(token, { maxLength: 4 }),
    fc.tuple(fc.constant('--compare'), token, token),
    fc.tuple(token),
  )

  fc.assert(
    fc.property(argv, (args) => {
      const path = (s: string | undefined) => !!s?.trim() && !s.startsWith('-')
      const expected =
        args.length === 0
          ? { control: 'none' }
          : args.length === 1 && (args[0] === '--slow-input' || args[0] === '--slow-receipt')
            ? { control: args[0].slice(2) }
            : args.length === 3 && args[0] === '--compare' && path(args[1]) && path(args[2])
              ? { compare: [args[1], args[2]] }
              : undefined

      if (expected) assert.deepEqual(parseArgs(args), expected)
      else assert.throws(() => parseArgs(args), { message: 'Invalid arguments' })
    }),
    {
      seed: 0xa265,
      numRuns: runs(150, 8000),
      examples: [[['--compare', '--slow-input', 'b']], [['--compare', 'a', ' ']], [['--slow-receipt', '--slow-input']]],
    },
  )
})

test('a control run passes only on exactly its intended breach in both conditions', () => {
  const failed = fc.subarray([...interactions])

  fc.assert(
    fc.property(fc.constantFrom(...controls), failed, failed, (control, single, load) => {
      const exit = budgetExit(control, single, load)

      if (control === 'none') assert.equal(exit, single.length || load.length ? 1 : 0)
      else {
        const target: Interaction = control === 'slow-input' ? 'typing' : 'receipt'
        const exact = (list: Interaction[]) => list.length === 1 && list[0] === target
        assert.equal(exit, exact(single) && exact(load) ? 1 : 2)
      }
    }),
    { seed: 0xe417, numRuns: runs(100, 2000) },
  )
})

// ---------------------------------------------------------------- comparison

test('compare reports each p95 change between builds measured alike', () => {
  fc.assert(
    fc.property(environment, fc.constantFrom(...controls), run, run, (env, control, x, y) => {
      const a = report(env, control, x)
      const b = report(env, control, y)
      const p95 = (r: Run, condition: Condition, name: Interaction) =>
        nearestRank(r[condition].samples[name], 0.95)

      // A report survives its own file round trip and compares equal to itself.
      assert.equal(compare(a, JSON.parse(JSON.stringify(a))).sameBuild, true)
      const diff = compare(a, b)
      assert.equal(diff.sameBuild, x.build === y.build)
      assert.equal(diff.control, control)

      for (const condition of ['single', 'load'] as const) {
        for (const name of interactions) {
          const before = p95(x, condition, name)
          const after = p95(y, condition, name)
          assert.deepEqual(diff[condition][name], {
            beforeP95Ms: before,
            afterP95Ms: after,
            deltaMs: after - before,
            ratio: after / before,
          })
        }
      }

      for (const name of interactions) {
        assert.equal(b.loadVsSingleP95[name].ratio, p95(y, 'load', name) / p95(y, 'single', name))
      }
    }),
    { seed: 0xc0e9, numRuns: runs(8, 400) },
  )
})

type Tamper = (r: Report, k: number) => void
/** Edits that leave a report valid on its own but measured unlike its peer. */
const unlike: Tamper[] = [
  (r, k) => void (r.environment.parallelism += 1 + (k % 5)),
  (r) => void (r.environment.chromium += '.1'),
]
/** Edits after which a report no longer matches its own observations. */
const invalidations: Tamper[] = [
  (r, k) => void (r.viewport.width += 1 + (k % 5)),
  (r, k) => Object.assign(cond(r, k), { throttleRate: cond(r, k).throttleRate + 1 }),
  (r, k) => Object.assign(cond(r, k), { concurrency: cond(r, k).concurrency + 1 }),
  (r, k) => void (cond(r, k).correctJourneys -= 1 + (k % 3)),
  (r, k) => void cond(r, k).throttle.observations.splice(k % 22, 1),
  (r, k) => void (cond(r, k).throttle.observations[k % 22]!.after.checksum += 1 + (k % 9)),
  (r, k) => void (cond(r, k).throttle.observations[k % 22]!.before.elapsedMs = [0, -1, deadlineMs + 1][k % 3]!),
  (r, k) => void (cond(r, k).throttle.observations[k % 22]!.after.elapsedMs = Infinity),
  (r, k) => void (cond(r, k).throttle.observations[k % 22]!.ratio += 1 + (k % 3)),
  (r, k) => void (cond(r, k).throttle[(['p50Ratio', 'minRatio', 'maxRatio'] as const)[k % 3]!] += 1),
  (r, k) => void (metric(r, k).budgetMs += 1 + (k % 7)),
  (r) => void (r.benchmark = 'wallet-fixture-v2' as typeof r.benchmark),
  (r, k) => void metric(r, k).samplesMs.pop(),
  (r, k) => void (metric(r, k).samplesMs[k % 20] = [NaN, Infinity, 0, -1, deadlineMs + 1][k % 5]!),
  (r, k) => void (metric(r, k)[(['p95Ms', 'p50Ms', 'maxMs'] as const)[k % 3]!] += 1 + (k % 4)),
  (r, k) => void cond(r, k).failed.push(interactions[k % 3]!),
  (r, k) => void (r.loadVsSingleP95[interactions[k % 3]!].ratio += 1),
  (r) => void (r.workload.redemptions += 1),
  (r, k) => void (r.build = ['bad', r.build.toUpperCase().replace(/^[0-9]*/, 'A'), r.build + '0'][k % 3]!),
  (r) => Object.assign(r, { unexpected: true }),
]
const tampers = [...invalidations, ...unlike]
const cond = (r: Report, k: number) => r.conditions[k % 2 ? 'load' : 'single']
const metric = (r: Report, k: number) => cond(r, k).metrics[interactions[k % 3]!]

test('compare refuses a report that is not rebuilt from its own observations, or measured unlike', () => {
  fc.assert(
    fc.property(
      environment,
      fc.constantFrom(...controls),
      run,
      fc.nat({ max: tampers.length - 1 }),
      fc.nat(),
      (env, control, x, which, k) => {
        const a = report(env, control, x)
        const b = structuredClone(a)
        tampers[which]!(b, k)
        assert.throws(() => compare(a, b))
        assert.throws(() => compare(b, a))

        // A different control is measured unlike, even when both reports are valid.
        const other = controls[(controls.indexOf(control) + 1 + (k % 2)) % 3]!
        assert.throws(() => compare(a, report(env, other, x)))
      },
    ),
    { seed: 0x7a3e, numRuns: runs(20, 1500) },
  )

  fc.assert(
    fc.property(
      fc.oneof(fc.constantFrom(null, {}, [], { benchmark: 'wallet-fixture-v1' }, { benchmark }), fc.jsonValue()),
      (bad) => {
        assert.throws(() => compare(bad, bad))
      },
    ),
    { seed: 0x7a3f, numRuns: runs(30, 1000) },
  )
})

// ---------------------------------------------------------------- CLI

function cli(a: string, b: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/performance/wallet.ts', '--compare', a, b])
    let stdout = '',
      stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

test('the browser-free CLI compares two report files or refuses with a fixed diagnostic', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-compare-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const kinds = ['valid', 'limit', 'oversized', 'not JSON', 'tampered'] as const
  type Kind = (typeof kinds)[number]
  const file = (kind: Kind, r: Report, k: number) => {
    const json = JSON.stringify(r)

    if (kind === 'limit') return json.padEnd(64 * 1024) // exactly the file limit
    if (kind === 'oversized') return json.padEnd(64 * 1024 + 1)
    if (kind === 'not JSON') return 'not JSON'
    if (kind === 'tampered') {
      const b = structuredClone(r)
      invalidations[k % invalidations.length]!(b, k)
      return JSON.stringify(b)
    }

    return json
  }
  let n = 0

  await fc.assert(
    fc.asyncProperty(
      environment,
      fc.constantFrom(...controls),
      run,
      run,
      // Pairs of files, each compared by its own CLI process; the processes run at once.
      fc.array(fc.tuple(fc.constantFrom(...kinds), fc.constantFrom(...kinds), fc.nat()), { minLength: 1, maxLength: 5 }),
      async (env, control, x, y, pairs) => {
        const a = report(env, control, x)
        const b = report(env, control, y)
        await Promise.all(
          pairs.map(async ([first, second, k]) => {
            const paths = [join(dir, `${n++}.json`), join(dir, `${n++}.json`)] as const
            writeFileSync(paths[0], file(first, a, k))
            writeFileSync(paths[1], file(second, b, k))
            const result = await cli(...paths)
            const readable = (kind: Kind) => kind === 'valid' || kind === 'limit'

            if (readable(first) && readable(second)) {
              assert.equal(result.status, 0, result.stdout)
              assert.deepEqual(JSON.parse(result.stdout), compare(a, b))
            } else {
              assert.equal(result.status, 2)
              assert.equal(result.stderr, '')
              assert.deepEqual(JSON.parse(result.stdout), { benchmark, error: 'incomplete', stage: 'compare' })
            }
          }),
        )
      },
    ),
    {
      seed: 0xc11,
      numRuns: runs(1, 12),
      // The push runs this batch only: the fixtures this replaced (a valid file, the same padded
      // one byte past 64 KiB, and text that is not JSON), a file of exactly 64 KiB, which is
      // readable, and a tampered report. The sweep adds random batches.
      examples: [
        [
          { node: 'v24.0', chromium: '1.0', platform: 'test', arch: 'test', parallelism: 4, osRelease: 'test', cpuModel: 'test' },
          'none',
          fixedRun('a'),
          fixedRun('a'),
          [
            ['valid', 'valid', 0],
            ['oversized', 'oversized', 0],
            ['not JSON', 'not JSON', 0],
            ['limit', 'valid', 0],
            ['valid', 'tampered', 0],
          ],
        ],
      ],
    },
  )
})

function fixedRun(digit: string): Run {
  const filled = (condition: Condition) => {
    const { concurrency, rounds, warmups } = conditions[condition]
    const n = concurrency * rounds
    return {
      samples: byInteraction(() => Array<number>(n).fill(100)),
      probes: Array.from({ length: n + warmups * concurrency }, () => pair(10, condition === 'single' ? 10 : 40)),
      elapsedMs: 10_000,
    }
  }
  return { build: digit.repeat(64), single: filled('single'), load: filled('load') }
}
