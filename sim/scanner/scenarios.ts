// The scanner scenarios by name (S8a-1), and the command that replays one seed of each
// (replay.ts). Every scenario returns an Outcome (world.ts) whose `violations` name the
// properties it saw broken; the same seed gives the same event-log hash.
import type { Cluster } from '../storage.ts'
import type { ScannerMutantName } from './mutants.ts'
import { runFlood, runGap, runSchedule } from './pages.ts'
import { runRace, runRecovery } from './settle.ts'
import { runUpgrade } from './upgrade.ts'
import type { Outcome, WorldOptions } from './world.ts'

type Run = (cluster: Cluster, seed: bigint, options?: WorldOptions) => Promise<Outcome>

export const scannerScenarios = {
  flood: runFlood,
  gap: runGap,
  schedule: runSchedule,
  race: runRace,
  recovery: runRecovery,
  'upgrade-base-mint': (cluster, seed, options = {}) =>
    runUpgrade(cluster, seed, { ...options, missing: 'base mint' }),
  'upgrade-exceptions': (cluster, seed, options = {}) =>
    runUpgrade(cluster, seed, { ...options, missing: 'exceptions' }),
} satisfies Record<string, Run>

export type ScannerScenario = keyof typeof scannerScenarios

/** The exact command that replays `seed` of `scenario` (SIM_DATABASE_URL or DATABASE_URL). */
export const scannerReplay = (
  scenario: ScannerScenario,
  seed: bigint | string,
  mutant?: ScannerMutantName,
) =>
  `node --import tsx sim/scanner/replay.ts --scenario ${scenario} --seed ${seed}` +
  (mutant ? ` --mutant ${mutant}` : '')
