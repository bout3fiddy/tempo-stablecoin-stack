// Every pinned witness, and the `npm run sim -- --witnesses` mode of sim/cli.ts that confirms
// them and, with --refresh, searches afresh for those that drifted and pins what it finds
// (sim/witnesses.ts).
import type { Cluster } from '../storage.ts'
import { Drift, loadPins, pin, splitId, witnessFile, type Witness } from '../witnesses.ts'
import { claimMutants, claimWitness, type ClaimMutant } from './claim.ts'
import {
  historyWitness,
  historyWitnessKeys,
  scenarioWitness,
  scenarioWitnessKeys,
} from './domain-history.ts'
import { domainRelayWitnesses } from './domain-relay.ts'
import { ClassRuns, faultWitness, witnessClasses } from './faults.ts'
import { issuanceMutantNames } from '../issuance.ts'
import { issuanceWitness } from './issuance.ts'
import { ledgerWitness } from './ledger.ts'
import { outboxMutantNames } from '../outbox.ts'
import { outboxWitness } from './outbox.ts'
import { scannerWitness, scannerWitnesses, type ScannerWitness } from './scanner.ts'
import { workloadWitness } from './workload.ts'
import { startupWitness } from './startup.ts'
import { identityMutantNames } from '../domain/identity/scenario.ts'
import { identityWitness } from './domain-identity.ts'
import { adminMutantNames } from '../domain/admin/operator.ts'
import { adminWitness } from './domain-admin.ts'
import { paymentsMutantNames } from '../domain/payments/scenario.ts'
import { paymentsWitness } from './domain-payments.ts'
import { raceMutantNames } from '../domain/redemption/races.ts'
import { raceWitness } from './domain-redemption.ts'

/** Every witness, in a fixed order. The fault witnesses share their runs. */
export function witnesses(cluster: Cluster): Witness[] {
  const runs = new ClassRuns(cluster.url)
  return [
    ...(Object.keys(claimMutants) as ClaimMutant[]).map((m) => claimWitness(m)),
    ...witnessClasses.map((kind) => faultWitness(kind, runs)),
    workloadWitness(),
    ...issuanceMutantNames.map((m) => issuanceWitness(m)),
    ...outboxMutantNames.map((m) => outboxWitness(m)),
    ...(Object.keys(scannerWitnesses) as ScannerWitness[]).map((k) => scannerWitness(k)),
    startupWitness(),
    ledgerWitness(),
    ...identityMutantNames.map((m) => identityWitness(m)),
    ...historyWitnessKeys.map((k) => historyWitness(k)),
    ...scenarioWitnessKeys.map((k) => scenarioWitness(k)),
    ...domainRelayWitnesses(),
    ...adminMutantNames.map((m) => adminWitness(m)),
    ...paymentsMutantNames.map((m) => paymentsWitness(m)),
    ...raceMutantNames.map((m) => raceWitness(m)),
  ]
}

/** The witnesses `spec` names: `all`, suites, or `suite/key` ids, separated by commas. */
export function select(all: readonly Witness[], spec: string): Witness[] {
  const names = spec.split(',').filter(Boolean)
  const chosen = all.filter(
    (w) => spec === 'all' || names.includes(w.id) || names.includes(splitId(w.id)[0]),
  )

  for (const name of names)
    if (name !== 'all' && !all.some((w) => w.id === name || w.id.startsWith(`${name}/`)))
      throw new Error(`no witness ${name}; known: ${all.map((w) => w.id).join(', ')}`)

  return chosen
}

export interface CheckOptions {
  /** Search afresh for every drifted or missing witness and pin what the search finds. */
  refresh?: boolean
  /** Where a refresh starts searching. */
  from?: bigint | undefined
  file?: string
  log?: (line: string) => void
}

/**
 * Confirms each witness. Exit status 0 when every one witnesses (after a refresh, if asked); 1
 * when one drifted and was not refreshed, a search found nothing, or the real code failed.
 */
export async function checkWitnesses(
  cluster: Cluster,
  list: readonly Witness[],
  options: CheckOptions = {},
): Promise<number> {
  const file = options.file ?? witnessFile
  const log = options.log ?? console.log
  const from = options.from ?? 1n
  let status = 0

  for (const witness of list) {
    const [suite, key] = splitId(witness.id)
    const value = loadPins(file)[suite]?.[key]
    let problems: string[]

    try {
      problems = value === undefined ? ['nothing is pinned'] : await witness.confirm(cluster, value)
    } catch (error) {
      // The real code broke a property on a witness seed: a failure to fix, not to refresh.
      log(`FAIL ${witness.id}: ${(error as Error).message}`)
      status = 1
      continue
    }

    if (!problems.length) {
      log(`ok    ${witness.id} ${JSON.stringify(value)}`)
      continue
    }

    if (!options.refresh) {
      log(`DRIFT ${new Drift(witness.id, problems.join('; '), file).message}`)
      status = 1
      continue
    }

    log(`drift ${witness.id}: ${problems.join('; ')}; searching from seed ${from}`)
    const found = await witness.search(cluster, from)

    if (found === undefined) {
      log(
        `FAIL ${witness.id}: no seed the search tried is ${witness.claim}; the property may ` +
          'have lost its witness altogether, which is a loss of strength to investigate',
      )
      status = 1
      continue
    }

    pin(witness.id, found, file)
    log(`pinned ${witness.id} ${JSON.stringify(found)}`)
  }

  return status
}
