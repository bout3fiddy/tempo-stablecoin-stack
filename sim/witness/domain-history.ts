// Witnesses of the wallet history suite (sim/domain/history/pages.database.test.ts): for each
// history mutant (sim/domain/history/mutants.ts), a generated ledger case on which the mutant
// breaks a history property while the real code holds it. The order-fingerprint mutant is pinned
// twice, once per hazard the fingerprint exists to prevent (the negative control of the walk
// property): an entry shown twice, and an entry that existed before a status change and is never
// shown. Most mutants break most cases; a shared or ambiguous leg, a page that ends on a request,
// or an entry that crosses a cursor occurs only in some.
import pg from 'pg'
import { changeCase, walkCase, type CaseResult } from '../domain/history/cases.ts'
import { historyMutantNames, type HistoryMutant } from '../domain/history/mutants.ts'
import { historyRunReplay, runHistory, type HistoryRun } from '../domain/history/scenario.ts'
import type { Cluster } from '../storage.ts'
import type { Witness } from '../witnesses.ts'

export interface CaseWitness {
  seed: string
}

/** The pinned keys: every mutant but the fingerprint, then the fingerprint once per hazard. */
export const historyWitnessKeys = [
  ...historyMutantNames.filter((m) => m !== 'no-fingerprint'),
  'no-fingerprint-repeat',
  'no-fingerprint-skip',
] as const
export type HistoryWitnessKey = (typeof historyWitnessKeys)[number]

/** Cases a search tries before it gives up (a crossing that skips occurs in about 1 in 100). */
export const historySearch = 600

/** The exact command that replays case `seed` of the history properties (real code). */
export const historyReplay = (seed: bigint | string) =>
  `HISTORY_CASES=${seed} node --import tsx --test sim/domain/history/pages.database.test.ts`

/** A connection to a fresh database cloned from the cluster template. */
export async function caseClient(cluster: Cluster) {
  const database = await cluster.create()
  const client = new pg.Client({
    connectionString: cluster.connectionString(database),
    options: '-c search_path=public,pg_catalog -c TimeZone=UTC',
  })
  await client.connect()
  return {
    client,
    async close() {
      await client.end()
      await cluster.drop(database)
    },
  }
}

type Connect = (cluster: Cluster) => Promise<{ client: pg.Client; close(): Promise<void> }>

const mutantOf = (key: HistoryWitnessKey): HistoryMutant =>
  key.startsWith('no-fingerprint') ? 'no-fingerprint' : (key as HistoryMutant)

/** Both properties of case `seed`, under `mutant` or the real code. */
async function both(client: pg.Client, seed: bigint, mutant?: HistoryMutant): Promise<CaseResult> {
  const walk = await walkCase(client, seed, mutant)
  const change = await changeCase(client, seed, mutant)
  return {
    violations: [...walk.violations, ...change.violations],
    applied: walk.applied + change.applied,
    hazards: change.hazards,
  }
}

/** The real code's results per connection and case: cases are deterministic. */
const reals = new WeakMap<pg.Client, Map<bigint, Promise<CaseResult>>>()

function realCase(client: pg.Client, seed: bigint) {
  const memo = reals.get(client) ?? new Map<bigint, Promise<CaseResult>>()
  reals.set(client, memo)
  let result = memo.get(seed)

  if (!result) {
    result = both(client, seed)
    memo.set(seed, result)
  }

  return result
}

/** Why `seed` does not witness `key`, or undefined when it does; a real failure throws. */
async function miss(client: pg.Client, key: HistoryWitnessKey, seed: bigint) {
  const mutant = mutantOf(key)
  const run = await both(client, seed, mutant)
  const hazard =
    key === 'no-fingerprint-repeat' ? 'repeat' : key === 'no-fingerprint-skip' ? 'skip' : undefined
  const caught = hazard ? run.hazards.includes(hazard) : run.violations.length > 0

  if (!run.applied) return `${mutant} is not exercised on case ${seed}`

  if (!caught)
    return hazard
      ? `${mutant} shows no ${hazard} on case ${seed}`
      : `${mutant} breaks no history property on case ${seed}`

  const real = await realCase(client, seed)

  if (real.violations.length)
    throw new Error(
      `the real code breaks the history properties on case ${seed}: ` +
        `${real.violations.slice(0, 3).join('; ')}; replay: ${historyReplay(seed)}`,
    )

  return undefined
}

export function historyWitness(
  key: HistoryWitnessKey,
  connect: Connect = caseClient,
): Witness<CaseWitness> {
  const claim =
    key === 'no-fingerprint-repeat'
      ? 'a case where a walk without the order fingerprint shows an entry twice'
      : key === 'no-fingerprint-skip'
        ? 'a case where a walk without the order fingerprint never shows an entry'
        : `a case on which ${key} breaks a history property`
  return {
    id: `domain-history/${key}`,
    claim,
    async confirm(cluster, { seed }) {
      const { client, close } = await connect(cluster)

      try {
        const why = await miss(client, key, BigInt(seed))
        return why ? [why] : []
      } finally {
        await close()
      }
    },
    async search(cluster, from) {
      const { client, close } = await connect(cluster)

      try {
        for (let seed = from; seed < from + BigInt(historySearch); seed++)
          if (!(await miss(client, key, seed))) return { seed: String(seed) }

        return undefined
      } finally {
        await close()
      }
    },
  }
}

// Witnesses of the history scenario (sim/domain/history/scenario.database.test.ts): a seed of the
// whole service on which the mutant breaks a scenario property over HTTP while the real code
// holds every one. Without the order fingerprint an issued cursor is served after a status
// change; without the owner filter Bob reads Alice's requests.
export const scenarioWitnessKeys = ['scenario-no-fingerprint', 'scenario-owner-blind'] as const
export type ScenarioWitnessKey = (typeof scenarioWitnessKeys)[number]

/** Seeds a scenario search tries (each mutant breaks every seed tried so far). */
export const scenarioSearch = 8

type Runner = (cluster: Cluster, seed: bigint, mutant?: HistoryMutant) => Promise<HistoryRun>

export function scenarioWitness(
  key: ScenarioWitnessKey,
  run: Runner = (cluster, seed, mutant) =>
    runHistory(cluster, seed, mutant ? { mutant, failFast: true } : {}),
): Witness<CaseWitness> {
  const mutant = key.replace(/^scenario-/, '') as HistoryMutant
  const miss = async (cluster: Cluster, seed: bigint) => {
    const broken = await run(cluster, seed, mutant)

    if (!broken.applied) return `${mutant} is not exercised on seed ${seed}`

    if (!broken.violations.length)
      return `${mutant} breaks no scenario property on seed ${seed}; replay: ${historyRunReplay(seed, mutant)}`

    const real = await run(cluster, seed)

    if (real.violations.length)
      throw new Error(
        `the real code breaks the history scenario on seed ${seed}: ` +
          `${real.violations.slice(0, 3).join('; ')}; replay: ${historyRunReplay(seed)}`,
      )

    return undefined
  }
  return {
    id: `domain-history/${key}`,
    claim: `a seed of the history scenario on which ${mutant} breaks a property over HTTP`,
    async confirm(cluster, { seed }) {
      const why = await miss(cluster, BigInt(seed))
      return why ? [why] : []
    },
    async search(cluster, from) {
      for (let seed = from; seed < from + BigInt(scenarioSearch); seed++)
        if (!(await miss(cluster, seed))) return { seed: String(seed) }

      return undefined
    },
  }
}
