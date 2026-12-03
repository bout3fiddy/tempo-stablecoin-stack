// Witnesses of the scanner suite (sim/scanner/settle.database.test.ts): for each existential
// mutant of a settlement race, a seed on which it breaks a property of that race while the real
// code passes the same seed. `unlocked-reconcile` (the scanner reads the attempt without its row
// lock) double-settles only when its read falls inside another posting's open transaction: about
// three seeds in five of the scanner-and-finish race, most seeds of the recovery's
// rediscovery race.
import type { ScannerMutantName } from '../scanner/mutants.ts'
import { scannerReplay, scannerScenarios, type ScannerScenario } from '../scanner/scenarios.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export const scannerWitnesses = {
  'race-unlocked-reconcile': { scenario: 'race', mutant: 'unlocked-reconcile' },
  'recovery-unlocked-reconcile': { scenario: 'recovery', mutant: 'unlocked-reconcile' },
} as const satisfies Record<string, { scenario: ScannerScenario; mutant: ScannerMutantName }>

export type ScannerWitness = keyof typeof scannerWitnesses

export interface SeedWitness {
  seed: string
}

/** Seeds a search tries before it gives up. */
export const scannerSearch = 20

/**
 * Why `seed` does not witness `key`, or undefined when it does. The real code must pass the seed:
 * a real failure throws with its replay command (a failure to fix, never to refresh).
 */
export async function scannerMiss(cluster: Cluster, key: ScannerWitness, seed: bigint) {
  const { scenario, mutant } = scannerWitnesses[key]
  const run = scannerScenarios[scenario]
  const broken = (await run(cluster, seed, { mutant })).broken

  if (!broken.length)
    return (
      `${mutant} breaks no property of the ${scenario} on seed ${seed}; ` +
      `replay: ${scannerReplay(scenario, seed, mutant)}`
    )

  const real = await run(cluster, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the ${scenario} on seed ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${scannerReplay(scenario, seed)}`,
    )

  return undefined
}

export function scannerWitness(key: ScannerWitness): Witness<SeedWitness> {
  const { scenario, mutant } = scannerWitnesses[key]
  return {
    id: `scanner/${key}`,
    claim: `a seed on which ${mutant} breaks a property of the ${scenario}`,
    async confirm(cluster, { seed }) {
      const why = await scannerMiss(cluster, key, BigInt(seed))
      return why ? [why] : []
    },
    async search(cluster, from) {
      for (let seed = from; seed < from + BigInt(scannerSearch); seed++)
        if (!(await scannerMiss(cluster, key, seed))) return { seed: String(seed) }

      return undefined
    },
  }
}
