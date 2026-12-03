// Emit a deterministic MintRedemptionAccounting NDJSON trace from a real seeded DST run.
//
// Usage:
//   DATABASE_URL=postgres://... node --import tsx sim/trace/emit.ts \
//     --seed 1 [--crashes] [--db-faults] [--actors 3] [--operations 5] --out /tmp/trace.ndjson
//
// PostgreSQL comes from SIM_DATABASE_URL (or DATABASE_URL); each run creates and drops its own
// isolated database. Exits 0 only when the DST run passes all checkers and emits a verified trace.
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { requireThat } from '../../chain/deploy/network.ts'
import { parseSeed } from '../random.ts'
import { Cluster } from '../storage.ts'
import { passed, runWorkload } from '../workload/world.ts'
import { AccountingTracer } from './accounting.ts'

function parseCli() {
  const { values } = parseArgs({
    options: {
      seed: { type: 'string', default: '1' },
      out: { type: 'string' },
      crashes: { type: 'boolean', default: false },
      'db-faults': { type: 'boolean', default: false },
      calm: { type: 'boolean', default: false },
      actors: { type: 'string' },
      operations: { type: 'string' },
      concurrency: { type: 'string' },
    },
    strict: true,
  })
  const seed = parseSeed(values.seed ?? '1')
  const num = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined

    const parsed = Number(v)
    requireThat(Number.isInteger(parsed) && parsed > 0, `${name} must be a positive integer`)
    return parsed
  }
  return {
    seed,
    out: values.out,
    crashes: Boolean(values.crashes),
    dbFaults: Boolean(values['db-faults']),
    calm: Boolean(values.calm),
    actors: num(values.actors, 'actors'),
    operations: num(values.operations, 'operations'),
    concurrency: num(values.concurrency, 'concurrency'),
  }
}

async function main() {
  const args = parseCli()
  const url = process.env.SIM_DATABASE_URL || process.env.DATABASE_URL
  requireThat(Boolean(url), 'SIM_DATABASE_URL or DATABASE_URL is required')
  const cluster = await Cluster.open(url!)

  try {
    const tracer = new AccountingTracer()
    const run = await runWorkload(cluster, args.seed, {
      knobs: {
        adversity: !args.calm,
        crashes: args.crashes,
        databaseFaults: args.dbFaults,
        ...(args.actors !== undefined && { actors: args.actors }),
        ...(args.operations !== undefined && { operations: args.operations }),
        ...(args.concurrency !== undefined && { concurrency: args.concurrency }),
      },
      observer: tracer,
    })

    if (!passed(run)) {
      const detail = JSON.stringify({
        violations: run.violations,
        trips: run.trips,
        errors: run.errors,
      })
      throw new Error(`DST workload failed for seed ${args.seed}: ${detail}`)
    }

    const ndjson = tracer.toNdjson({
      seed: args.seed,
      crashes: args.crashes,
      dbFaults: args.dbFaults,
    })

    if (args.out) writeFileSync(args.out, ndjson, 'utf8')
    else process.stdout.write(ndjson)

    const summary = {
      seed: String(args.seed),
      hash: run.hash,
      historyDigest: run.historyDigest,
      crashes: run.crashes,
      dbFaultsFired: run.dbFaultsFired,
      steps: ndjson.trim().split('\n').length - 1,
    }
    process.stderr.write(`${JSON.stringify(summary)}\n`)
  } finally {
    await cluster.close()
  }
}

await main()
