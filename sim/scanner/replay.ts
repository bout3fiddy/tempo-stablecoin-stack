// Replays one seed of a scanner scenario (scenarios.ts) and prints what it saw:
//
//   node --import tsx sim/scanner/replay.ts --scenario NAME --seed S [--mutant M] [--log]
//
// The outcome prints as one JSON line; --log first prints the event log, one event a line. Exit
// status: 0 when every property held, 1 when one broke, 2 on misuse. PostgreSQL 18 comes from
// SIM_DATABASE_URL or DATABASE_URL.
import { parseArgs } from 'node:util'
import { EventLog } from '../log.ts'
import { parseSeed } from '../random.ts'
import { Cluster } from '../storage.ts'
import { scannerMutants, type ScannerMutantName } from './mutants.ts'
import { scannerScenarios, type ScannerScenario } from './scenarios.ts'

const { values } = parseArgs({
  options: {
    scenario: { type: 'string' },
    seed: { type: 'string' },
    mutant: { type: 'string' },
    log: { type: 'boolean', default: false },
  },
  strict: true,
})
const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const scenario = values.scenario as ScannerScenario | undefined
const mutant = values.mutant as ScannerMutantName | undefined

if (
  !url ||
  !scenario ||
  !(scenario in scannerScenarios) ||
  !values.seed ||
  (mutant && !(mutant in scannerMutants))
) {
  console.error(
    'usage: node --import tsx sim/scanner/replay.ts --scenario ' +
      `(${Object.keys(scannerScenarios).join('|')}) --seed S ` +
      `[--mutant (${Object.keys(scannerMutants).join('|')})] [--log]; set DATABASE_URL`,
  )
  process.exit(2)
}

const cluster = await Cluster.open(url)
const log = new EventLog({ sink: values.log ? (line) => console.log(line) : undefined })

try {
  const outcome = await scannerScenarios[scenario](cluster, parseSeed(values.seed), {
    mutant,
    log,
  })

  console.log(JSON.stringify({ ...outcome, seed: String(outcome.seed) }))
  process.exitCode = outcome.violations.length ? 1 : 0
} finally {
  await cluster.close()
}
