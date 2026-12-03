// Replays one run of the operator scenario (operator.ts) from its seed, as a failing property or a
// witness prints it:
//
//   node --import tsx sim/domain/admin/replay.ts --phase schedule|sources|holders --seed S
//     [--seeds N] [--mutant M] [--first] [--vacuum] [--log FILE] [--json]
//
// Prints each run's seed, event-log hash, size, plan, exercise and violations (--json: the whole
// run, one line each, as runOperator's production child reads it); exits 1 when any run breaks a
// property. SIM_DATABASE_URL (or DATABASE_URL) must reach PostgreSQL 18. The service runs with
// NODE_ENV=production, as deployed (production.ts).
import './production.ts'
import { createWriteStream } from 'node:fs'
import { parseArgs } from 'node:util'
import { EventLog } from '../../log.ts'
import { Cluster } from '../../storage.ts'
import { adminMutantNames, phases, runOperator, type AdminMutant, type Phase } from './operator.ts'

const { values } = parseArgs({
  options: {
    phase: { type: 'string' },
    seed: { type: 'string' },
    seeds: { type: 'string', default: '1' },
    mutant: { type: 'string' },
    log: { type: 'string' },
    json: { type: 'boolean', default: false },
    first: { type: 'boolean', default: false },
    vacuum: { type: 'boolean', default: false },
  },
})
const phase = values.phase as Phase
const mutant = values.mutant as AdminMutant | undefined

if (!phases.includes(phase)) throw new Error(`--phase ${phases.join('|')}`)

if (mutant && !adminMutantNames.includes(mutant))
  throw new Error(`--mutant ${adminMutantNames.join('|')}`)

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL

if (!url) throw new Error('set SIM_DATABASE_URL to a PostgreSQL 18 server')

const cluster = await Cluster.open(url)
// --vacuum: churn every seed database (Cluster.churn), as a determinism replay's second run does.
cluster.vacuum = values.vacuum
let failed = 0

try {
  for (let i = 0n; i < BigInt(values.seeds); i++) {
    const seed = BigInt(values.seed ?? '1') + i
    const file = values.log ? createWriteStream(values.log) : undefined
    const log = new EventLog({ sink: file && ((line: string) => void file.write(line + '\n')) })
    const started = performance.now()
    const run = await runOperator(cluster, phase, seed, {
      log,
      first: values.first,
      ...(mutant && { mutant }),
    })
    file?.end()
    failed += run.violations.length ? 1 : 0

    if (values.json) {
      console.log(JSON.stringify({ ...run, seed: String(run.seed) }))
      continue
    }

    console.log(
      JSON.stringify({
        seed: String(seed),
        phase,
        mutant: mutant ?? 'none',
        hash: run.hash,
        statements: run.statements,
        rpcs: run.rpcs,
        virtualMs: run.virtualMs,
        seconds: ((performance.now() - started) / 1000).toFixed(1),
        plan: run.plan,
        exercise: run.exercise,
      }),
    )

    for (const v of run.violations) console.log(`  VIOLATION ${v}`)
  }
} finally {
  await cluster.close()
}

process.exitCode = failed ? 1 : 0
