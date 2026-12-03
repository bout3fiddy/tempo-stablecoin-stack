// The workload generator (S6): what each client actor will do, drawn from the
// seed's workload stream before the run starts, and the adversity profile, drawn from the faults
// stream. The plan names intents only (a deposit of so many cents, a send of a fraction of the
// balance to another actor or an external address, a redemption, an unsigned transfer left to
// expire, a review withdrawn before or while it is signed); amounts that depend on the live
// balance are resolved by the client when it acts.
import type { Address } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import type { Faults, Timing } from '../chain/chain.ts'
import type { Random } from '../random.ts'

export interface WorkloadKnobs {
  /** Client browsers, each with its own passkey wallet. */
  actors: number
  /** Scripted steps per actor (after registration). */
  operations: number
  /** Steps one actor runs at once: concurrent operations on one wallet. */
  concurrency: number
  /** Chain faults and lost responses until every script has run (then they heal). */
  adversity: boolean
  /**
   * Also S5's database fault class (sim/faults.ts): connection loss, statement and lock timeouts
   * and lost commit acknowledgements, every point on, healing with the rest. Off by default.
   */
  databaseFaults: boolean
  /**
   * Also S5's crash class (sim/faults.ts): the serving process dies at any step, after a deposit's
   * credit, after a mint is bound, inside settlement, after a payout commits and on a broadcast's
   * reply, then restarts on the same database and chain (sim/process.ts), until the heal. The
   * exactly-once checkers then judge a history with deaths in it. Off by default.
   */
  crashes: boolean
  /** Probability that a create is sent again with the same Idempotency-Key (double submit). */
  retry: number
  /** Probability that, after a lost create response, the client re-sends under a new key. */
  rekey: number
  /** Probability that a payment API response is lost on the way back (adversity only). */
  lose: number
  /** Probability that an actor's last step is a transfer it never signs (unsigned expiry). */
  abandon: number
  /** Probability that a transfer or redemption is withdrawn: unsigned, or racing its signature. */
  withdraw: number
  /** Virtual milliseconds between the operator's backing-report reads. */
  reportMs: number
  /** Liveness bound: virtual milliseconds after healing by which every operation is terminal. */
  boundMs: number
  /** Virtual milliseconds the scripts may take before adversity heals without them. */
  scriptLimitMs: number
}

export const defaultKnobs: WorkloadKnobs = {
  actors: 3,
  operations: 5,
  concurrency: 2,
  adversity: true,
  databaseFaults: false,
  crashes: false,
  retry: 0.3,
  rekey: 0.3,
  lose: 0.08,
  abandon: 0.2,
  withdraw: 0.3,
  reportMs: 5_000,
  boundMs: 240_000,
  scriptLimitMs: 900_000,
}

export type Target = { actor: string } | { external: Address }

/**
 * An amount at an edge the service or the controller treats specially, in place of the drawn
 * fraction: the smallest amount (one token unit for a send, one cent for a redemption), the $100
 * per-operation cap, one cent past it (which the service must refuse, leaving no operation) and
 * the whole finalized balance.
 */
export type Edge = 'smallest' | 'cap' | 'over-cap' | 'whole-balance'

export type Intent =
  | { kind: 'deposit'; cents: number; alias: 'fake:checking' | 'fake:savings' }
  /** Sends `perMille`/1000 of the finalized balance, or the `edge` amount. */
  | { kind: 'transfer'; perMille: number; to: Target; edge?: Edge }
  | {
      kind: 'redemption'
      perMille: number
      alias: 'fake:checking' | 'fake:savings'
      edge?: Edge
    }
  /** A transfer prepared and never signed: its quote expires and the lane is released. */
  | { kind: 'abandon'; perMille: number; to: Target }

export interface Step {
  intent: Intent
  /** Think time before the step starts. */
  delayMs: number
  /** Send the create again with the same key once it is acknowledged. */
  retry: boolean
  /** On a lost create response, re-send under a new key (the duplicate-credit hazard). */
  rekey: boolean
  /** Post the same signed bytes twice. */
  resign: boolean
  /**
   * Withdraw the review (POST /api/operations/:id/cancel): `unsigned` instead of signing it,
   * `race` while its signature is on the way, after `delayMs` of its own on one side.
   */
  withdraw?: { when: 'unsigned' | 'race'; delayMs: number; late: boolean }
}

export interface ActorPlan {
  name: string
  steps: Step[]
}

export interface Adversity {
  faults: Partial<Faults>
  timing: Partial<Timing>
  lose: number
}

export interface Plan {
  knobs: WorkloadKnobs
  actors: ActorPlan[]
  externals: Address[]
  adversity: Adversity
}

const aliases = ['fake:checking', 'fake:savings'] as const

/** How often a step's amount is an edge amount instead of the drawn one. */
const edgeChance = 0.25

/** Deposit edges in cents: one cent, either side of the $100 cap, and one cent past it. */
const depositEdges = [1, 9_999, 10_000, 10_001]
const sendEdges: Edge[] = ['smallest', 'whole-balance']
const redemptionEdges: Edge[] = ['smallest', 'cap', 'over-cap', 'whole-balance']

export const actorName = (i: number) => `client${i}`

function external(random: Random): Address {
  return privateKeyToAddress(`0x${Buffer.from(random.bytes(32)).toString('hex')}`)
}

/** The plan of one seed: `workload` and `faults` are that seed's streams. */
export function plan(knobs: WorkloadKnobs, workload: Random, faults: Random): Plan {
  const names = Array.from({ length: knobs.actors }, (_, i) => actorName(i))
  const externals = [external(workload.fork('external0')), external(workload.fork('external1'))]
  const actors = names.map((name) => {
    const r = workload.fork(name)
    // Withdrawals and edge amounts draw from their own streams, so the rest of the plan is the
    // same without them.
    const w = workload.fork(`${name}/withdraw`)
    const e = workload.fork(`${name}/edges`)
    const edge = <T>(edges: readonly T[]) => (e.chance(edgeChance) ? e.pick(edges) : undefined)
    const others = names.filter((n) => n !== name)
    const target = (): Target =>
      others.length && r.chance(0.6) ? { actor: r.pick(others) } : { external: r.pick(externals) }
    const steps: Step[] = []

    for (let i = 0; i < knobs.operations; i++) {
      // Funds first: every actor opens with a deposit.
      const roll = i === 0 ? 0 : r.int(100)
      const drawn: Intent =
        roll < 40
          ? { kind: 'deposit', cents: 100 + r.int(4_901), alias: r.pick(aliases) }
          : roll < 75
            ? { kind: 'transfer', perMille: 50 + r.int(301), to: target() }
            : { kind: 'redemption', perMille: 50 + r.int(301), alias: r.pick(aliases) }
      const intent = edged(drawn, edge)
      steps.push({
        intent,
        delayMs: r.int(3_000),
        retry: r.chance(knobs.retry),
        rekey: r.chance(knobs.rekey),
        resign: r.chance(knobs.retry),
        ...(intent.kind !== 'deposit' &&
          w.chance(knobs.withdraw) && {
            withdraw: {
              when: w.pick(['unsigned', 'race'] as const),
              delayMs: w.pick([0, 0, 5, 50, 500, 2_000]),
              late: w.chance(0.5),
            },
          }),
      })
    }

    if (r.chance(knobs.abandon))
      steps.push({
        intent: { kind: 'abandon', perMille: 10 + r.int(41), to: target() },
        delayMs: r.int(3_000),
        retry: r.chance(knobs.retry),
        rekey: false,
        resign: false,
      })

    return { name, steps }
  })

  return { knobs, actors, externals, adversity: adversity(knobs, faults.fork('profile')) }
}

/** `intent` with an edge amount in place of its drawn one, when the edge stream picks one. */
function edged(intent: Intent, edge: <T>(edges: readonly T[]) => T | undefined): Intent {
  if (intent.kind === 'deposit') {
    const cents = edge(depositEdges)
    return cents === undefined ? intent : { ...intent, cents }
  }

  if (intent.kind === 'abandon') return intent

  const picked = edge(intent.kind === 'transfer' ? sendEdges : redemptionEdges)
  return picked === undefined ? intent : { ...intent, edge: picked }
}

/** S4's chain fault knobs, at rates the service is designed to ride out. */
function adversity(knobs: WorkloadKnobs, r: Random): Adversity {
  if (!knobs.adversity) return { faults: {}, timing: {}, lose: 0 }

  return {
    faults: {
      rpcError: r.pick([0, 0.02, 0.05]),
      slow: r.pick([0, 0.05, 0.1]),
      slowMs: r.int(3_001),
      drop: r.pick([0, 0.02, 0.05]),
      duplicate: r.pick([0, 0.05]),
      reorder: r.pick([0, 0.2]),
      ambiguousSync: r.pick([0, 0.05, 0.1]),
      redeliver: r.pick([0, 0.1]),
      finalityStall: r.pick([0, 0.1]),
      syncUnsupported: r.chance(0.1),
    },
    timing: {
      finalityLag: r.int(3),
      inclusionDelayMs: r.int(1_001),
      blockJitterMs: r.int(201),
      latencyMs: [0, r.int(201)],
    },
    lose: knobs.lose,
  }
}
