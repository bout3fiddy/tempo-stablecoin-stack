import assert from 'node:assert/strict'

import { probeStats, ThrottleGuardError } from './probe'

export const benchmark = 'wallet-fixture-v3'
export const deadlineMs = 150_000
export const viewport = { width: 1280, height: 900 }
export const interactions = ['history', 'receipt', 'typing'] as const
export type Interaction = (typeof interactions)[number]
export type Values<T> = Record<Interaction, T>
export type Control = 'none' | 'slow-receipt' | 'slow-input'
export const conditions = {
  single: { concurrency: 1, throttleRate: 1, warmups: 2, rounds: 20 },
  load: { concurrency: 4, throttleRate: 4, warmups: 2, rounds: 10 },
} as const
export type Condition = keyof typeof conditions
const budgets = {
  single: { history: 500, receipt: 750, typing: 400 },
  load: { history: 150, receipt: 200, typing: 150 },
}
export const receiptDelay = (control: Control) => (control === 'slow-receipt' ? 1200 : 0)
export const keyDelay = (control: Control) => (control === 'slow-input' ? 350 : 0)

export function assertControlMargins(receiptMs: number, perKeyMs: number) {
  for (const cap of Object.values(budgets)) {
    assert.ok(100 * receiptMs >= 120 * cap.receipt, 'Insufficient slow-receipt margin')
    assert.ok(100 * 2 * perKeyMs >= 115 * cap.typing, 'Insufficient slow-input margin')
  }
}

assertControlMargins(receiptDelay('slow-receipt'), keyDelay('slow-input'))

type Command = { control: Control } | { compare: [string, string] }

export function parseArgs(args: string[]): Command {
  if (!args.length) return { control: 'none' }

  if (args.length === 1 && args[0] === '--slow-receipt') return { control: 'slow-receipt' }

  if (args.length === 1 && args[0] === '--slow-input') return { control: 'slow-input' }

  if (args.length === 3 && args[0] === '--compare') {
    const [, a, b] = args

    if (a?.trim() && b?.trim() && !a.startsWith('-') && !b.startsWith('-')) {
      return { compare: [a, b] }
    }
  }

  throw new Error('Invalid arguments')
}

function duration(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && value <= deadlineMs
}

export function percentile(samples: number[], fraction: number) {
  assert.ok(samples.length > 0 && samples.length <= 40 && samples.every(duration))
  assert.ok(fraction > 0 && fraction <= 1)
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.ceil(fraction * sorted.length) - 1]!
}

export function stats(samplesMs: number[], budgetMs: number) {
  const p95Ms = percentile(samplesMs, 0.95)
  return {
    samplesMs,
    p50Ms: percentile(samplesMs, 0.5),
    p95Ms,
    maxMs: Math.max(...samplesMs),
    budgetMs,
    status: p95Ms <= budgetMs ? 'pass' : 'fail',
  }
}

export function byInteraction<T>(fn: (name: Interaction) => T): Values<T> {
  return { history: fn('history'), receipt: fn('receipt'), typing: fn('typing') }
}

export function summarize(
  condition: Condition,
  samples: Values<number[]>,
  correctJourneys: number,
  elapsedMs: number,
  probes: unknown,
) {
  const spec = conditions[condition]
  const measuredSamples = spec.concurrency * spec.rounds
  assert.equal(correctJourneys, measuredSamples + spec.warmups * spec.concurrency)
  assert.ok(duration(elapsedMs))
  const throttle = probeStats(probes, correctJourneys, deadlineMs)

  if (condition === 'load' ? throttle.p50Ratio < 2 : throttle.p50Ratio > 1.6) {
    throw new ThrottleGuardError(throttle)
  }

  const metrics = byInteraction((name) => {
    assert.equal(samples[name].length, measuredSamples)
    return stats(samples[name], budgets[condition][name])
  })
  return {
    ...spec,
    measuredSamples,
    correctJourneys,
    elapsedMs,
    throttle,
    metrics,
    failed: interactions.filter((name) => metrics[name].status === 'fail'),
  }
}

type Summary = ReturnType<typeof summarize>
export interface Environment {
  node: string
  chromium: string
  platform: string
  arch: string
  parallelism: number
  cpuModel: string
  osRelease: string
}

function differences(before: Summary, after: Summary) {
  return byInteraction((name) => {
    const a = before.metrics[name].p95Ms
    const b = after.metrics[name].p95Ms
    const ratio = b / a
    assert.ok(Number.isFinite(ratio) && ratio > 0)
    return { beforeP95Ms: a, afterP95Ms: b, deltaMs: b - a, ratio }
  })
}

export function makeReport(
  build: string,
  environment: Environment,
  control: Control,
  single: Summary,
  load: Summary,
) {
  return {
    benchmark,
    scope: 'local-fixture-ui',
    mode: 'production',
    build,
    environment,
    viewport,
    control,
    receiptDelayMs: receiptDelay(control),
    keydownDelayMs: keyDelay(control),
    throttleScope: 'page renderer main thread',
    workload: { redemptions: 1, finalizedMovements: 2, typedKeys: '75', heldPoll: true },
    correct: true,
    conditions: { single, load },
    loadVsSingleP95: differences(single, load),
  }
}

export function budgetExit(control: Control, single: Interaction[], load: Interaction[]) {
  if (control === 'none') return single.length || load.length ? 1 : 0

  const expected = control === 'slow-input' ? 'typing' : 'receipt'
  return [single, load].every((failed) => failed.length === 1 && failed[0] === expected) ? 1 : 2
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid record')

  return value as Record<string, unknown>
}

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256) throw new Error('Bad text')

  return value
}

// Rebuild the canonical report from primary observations. This checks derived fields, counts,
// statuses and exact keys rather than trusting a file's p95 or its assertion of correctness.
function validate(raw: unknown) {
  const r = record(raw)
  const build = text(r.build)
  assert.match(build, /^[0-9a-f]{64}$/)
  const control = r.control
  assert.ok(control === 'none' || control === 'slow-input' || control === 'slow-receipt')
  const env = record(r.environment)
  const parallelism = env.parallelism
  assert.ok(typeof parallelism === 'number' && Number.isSafeInteger(parallelism) && parallelism > 0)
  const environment = {
    node: text(env.node),
    chromium: text(env.chromium),
    arch: text(env.arch),
    platform: text(env.platform),
    cpuModel: text(env.cpuModel),
    osRelease: text(env.osRelease),
    parallelism,
  }
  const read = (name: Condition) => {
    const c = record(record(r.conditions)[name])
    const samples = byInteraction((key) => {
      const values = record(record(c.metrics)[key]).samplesMs
      const { concurrency, rounds } = conditions[name]
      assert.ok(Array.isArray(values) && values.length === concurrency * rounds)
      assert.ok(values.every(duration))
      return values as number[]
    })
    assert.ok(typeof c.correctJourneys === 'number' && duration(c.elapsedMs))
    return summarize(name, samples, c.correctJourneys, c.elapsedMs, record(c.throttle).observations)
  }
  const report = makeReport(build, environment, control, read('single'), read('load'))
  assert.deepEqual(r, report)
  return report
}

export function compare(before: unknown, after: unknown) {
  const a = validate(before)
  const b = validate(after)
  assert.deepEqual(a.environment, b.environment)
  assert.equal(a.control, b.control)
  return {
    benchmark,
    scope: a.scope,
    beforeBuild: a.build,
    afterBuild: b.build,
    sameBuild: a.build === b.build,
    control: a.control,
    single: differences(a.conditions.single, b.conditions.single),
    load: differences(a.conditions.load, b.conditions.load),
  }
}
