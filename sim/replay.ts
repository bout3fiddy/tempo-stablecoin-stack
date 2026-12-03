// One whole-service regression replay in a process of its own (sim/regressions.ts runs them in
// parallel): the simulator patches process-wide globals while it runs, so two runs never share a
// process.
//
//   node --import tsx sim/replay.ts '<corpus entry as JSON>'
//
// Opens its own cluster template and database on SIM_DATABASE_URL (or DATABASE_URL) and prints
// one JSON line, { failures, hash, ms }. Exit status 0 whatever the verdict; 2 on misuse.
import { performance } from 'node:perf_hooks'
import { replayService, type Ran, type ServiceRegression } from './regressions.ts'
import { Cluster } from './storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const text = process.argv[2]

if (!url || !text || process.argv.length !== 3) {
  console.error("usage: SIM_DATABASE_URL=... node --import tsx sim/replay.ts '<entry json>'")
  process.exit(2)
}

const entry = JSON.parse(text) as ServiceRegression

if (entry.scenario === ('claim' as string)) {
  console.error('claim trials replay in the lane itself')
  process.exit(2)
}

const started = performance.now()
const cluster = await Cluster.open(url)

try {
  const database = await cluster.create()

  try {
    const { failures, hash } = await replayService(cluster, entry, database)
    const ran: Ran = { failures, hash, ms: Math.round(performance.now() - started) }
    console.log(JSON.stringify(ran))
  } finally {
    await cluster.drop(database)
  }
} finally {
  await cluster.close()
}
