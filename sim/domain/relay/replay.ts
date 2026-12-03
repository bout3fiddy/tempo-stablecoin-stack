// Replays one seed of the relay handoff scenario (handoff.ts), optionally under a storage mutant,
// and prints its verdict and event-log hash. SIM_DATABASE_URL (or DATABASE_URL) must reach
// PostgreSQL 18.
//
//   node --import tsx sim/domain/relay/replay.ts SEED [MUTANT]
import { Cluster } from '../../storage.ts'
import { handoffMutantNames, runHandoff, type HandoffMutant } from './handoff.ts'

const [seed, mutant] = process.argv.slice(2)
const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL

if (!seed || !/^\d+$/.test(seed) || (mutant && !handoffMutantNames.includes(mutant as never)))
  throw new Error(`usage: replay.ts SEED [${handoffMutantNames.join('|')}]`)

if (!url) throw new Error('set SIM_DATABASE_URL to a PostgreSQL 18 server')

const cluster = await Cluster.open(url)

try {
  const run = await runHandoff(cluster, BigInt(seed), {
    ...(mutant && { mutant: mutant as HandoffMutant }),
  })
  console.log(
    JSON.stringify({
      seed,
      mutant: mutant ?? 'none',
      hash: run.hash,
      statements: run.statements,
      counts: run.counts,
    }),
  )

  for (const v of run.violations) console.log(`VIOLATION ${v}`)

  process.exitCode = run.violations.length ? 1 : 0
} finally {
  await cluster.close()
}
