// The domain scenarios of S8a: seeded workloads over the whole simulated
// service that state the properties the example-based domain tests used to show. Each runs one
// seed, may switch on one of its own mutants (SQL rewrites at the simulated storage, never the
// app) and, where it supports them, database faults aimed at its own requests. sim/cli.ts runs
// them as `npm run sim -- --scenario NAME [--mutant M] [--db-faults] --seed S`: identity
// (sim/domain/identity/scenario.ts), history (sim/domain/history/scenario.ts), payments
// (sim/domain/payments/scenario.ts), redemption-race (sim/domain/redemption/races.ts) and
// relay-handoff (sim/domain/relay/handoff.ts).
import type { EventLog } from '../log.ts'
import type { Cluster } from '../storage.ts'
import { historyMutantNames, type HistoryMutant } from './history/mutants.ts'
import { runHistory } from './history/scenario.ts'
import { handoffMutantNames, runHandoff, type HandoffMutant } from './relay/handoff.ts'
import {
  raceMutantNames,
  raceReplay,
  runRace,
  type RaceMutant,
} from './redemption/races.ts'
import {
  paymentsMutantNames,
  paymentsReplay,
  runPayments,
  type PaymentsMutant,
} from './payments/scenario.ts'
import {
  identityMutantNames,
  identityReplay,
  runIdentity,
  type IdentityMutant,
} from './identity/scenario.ts'

export interface DomainOptions {
  log?: EventLog
  database?: string
  mutant?: string
  faults?: boolean
}

/** What every domain scenario reports of a run. */
export interface DomainRun {
  seed: bigint
  hash: string
  events: number
  statements: number
  virtualMs: number
  mutantApplied?: number
  violations: string[]
  /** Scenario-specific counts, for the CLI's report. */
  counts: Record<string, unknown>
}

export interface DomainScenario {
  run(cluster: Cluster, seed: bigint, options: DomainOptions): Promise<DomainRun>
  mutants: readonly string[]
  /** Whether --db-faults applies. */
  faults: boolean
  replay(seed: bigint | string, options?: { mutant?: string; faults?: boolean }): string
}

export const domainScenarios = {
  identity: {
    async run(cluster, seed, options) {
      const run = await runIdentity(cluster, seed, {
        ...options,
        mutant: options.mutant as IdentityMutant | undefined,
      })
      return {
        ...run,
        counts: { attacks: run.attacks, faulted: run.faulted, logins: run.logins },
      }
    },
    mutants: identityMutantNames,
    faults: true,
    replay: identityReplay,
  },
  history: {
    async run(cluster, seed, options) {
      const run = await runHistory(cluster, seed, {
        ...(options.log && { log: options.log }),
        ...(options.database && { database: options.database }),
        ...(options.mutant && { mutant: options.mutant as HistoryMutant }),
      })
      return { ...run, mutantApplied: run.applied }
    },
    mutants: historyMutantNames,
    faults: false,
    replay: (seed, options = {}) =>
      `npm run sim -- --scenario history${options.mutant ? ` --mutant ${options.mutant}` : ''}` +
      ` --seed ${seed}`,
  },
  payments: {
    async run(cluster, seed, options) {
      const run = await runPayments(cluster, seed, {
        ...(options.log && { log: options.log }),
        ...(options.database && { database: options.database }),
        ...(options.mutant && { mutant: options.mutant as PaymentsMutant }),
      })
      return run
    },
    mutants: paymentsMutantNames,
    faults: false,
    replay: paymentsReplay,
  },
  'redemption-race': {
    async run(cluster, seed, options) {
      const run = await runRace(cluster, seed, {
        ...(options.log && { log: options.log }),
        ...(options.database && { database: options.database }),
        ...(options.mutant && { mutant: options.mutant as RaceMutant }),
      })
      return {
        ...run,
        events: 0,
        virtualMs: 0,
        counts: { kind: run.kind, lockWaits: run.lockWaits },
      }
    },
    mutants: raceMutantNames,
    faults: false,
    replay: raceReplay,
  },
  'relay-handoff': {
    async run(cluster, seed, options) {
      const run = await runHandoff(cluster, seed, {
        ...(options.log && { log: options.log }),
        ...(options.database && { database: options.database }),
        ...(options.mutant && { mutant: options.mutant as HandoffMutant }),
      })
      return { ...run, events: 0 }
    },
    mutants: handoffMutantNames,
    faults: false,
    replay: (seed, options = {}) =>
      `npm run sim -- --scenario relay-handoff` +
      `${options.mutant ? ` --mutant ${options.mutant}` : ''} --seed ${seed}`,
  },
} satisfies Record<string, DomainScenario>

export type DomainName = keyof typeof domainScenarios
export const domainNames = Object.keys(domainScenarios) as DomainName[]
export const isDomain = (name: string): name is DomainName => name in domainScenarios
