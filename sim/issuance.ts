// Issuance liveness under faults (S5 and S6): the whole service under the
// simulator (service.ts), with a workload of deposits and a seeded fault plan aimed at the issuer
// lane. The first deposit's mint is lost from the mempool; a mode (`modes`) of RPC errors, a
// finality stall or a forward step of the service host's wall clock decides how it meets its
// validity; other fault classes and background noise join at random; then every fault heals.
// Deposits keep arriving during the faults and one more after the heal.
//
// Properties, checked against the chain and the ledger after the run (`violations`):
//   - liveness: every deposit is funded and its mint finalized within `boundMs` of the heal; a
//     deposit refused while the issuer was unhealthy is retried with its idempotency key, as a
//     person would, and must not stay blocked;
//   - exactly once on the chain: each deposit's reference is in exactly one included issuer
//     transaction, which succeeded; no issuer transaction carries any other reference;
//   - exactly once in the ledger: each deposit has one settled attempt, one Minted event and one
//     delivery, from that attempt's transaction; every other attempt is closed and never included;
//   - the issuer lane reopens: no open issuer attempt or unsettled mint job, issuer_health holds;
//   - conservation: supply equals the bank's cash.
import pg from 'pg'
import { decodeFunctionData, type Hex } from 'viem'
import { controllerAbi } from '../chain/protocol.ts'
import { deployment as webDeployment } from '../web/deployment.ts'
import { request } from '../web/http.ts'
import { payments as walletApi } from '../web/payments/api.ts'
import { openWallet } from '../web/wallet/session.ts'
import type { Faults } from './chain/chain.ts'
import { accounts, demousd } from './chain/workload.ts'
import { EventLog } from './log.ts'
import type { Random } from './random.ts'
import { defaultEpoch } from './runtime.ts'
import { runService, type JourneyWorld } from './service.ts'
import type { Cluster } from './storage.ts'

/** Virtual milliseconds after the first deposit starts; `rate` is the fault's probability. */
export interface Window {
  from: number
  to: number
  rate: number
}

/**
 * How the first mint meets its 180 s validity (signed about when the first deposit starts):
 *   - lost: it stays lost from the mempool past its validity;
 *   - backoff: RPC errors push the outbox's backoff past its validity before a resend lands;
 *   - hidden: a resend lands before its validity, but finality stalls past it, so the attempt
 *     expires on the database clock while included: absence must not be assumed;
 *   - jump: the host clock steps ahead of the chain while the mint is still lost.
 */
export const modes = ['lost', 'backoff', 'hidden', 'jump'] as const
export type Mode = (typeof modes)[number]

export interface Plan {
  mode: Mode
  /** Every transaction admitted in this window is lost: it opens with the first deposit. */
  drop: Window
  rpc?: Window | undefined
  finality?: Window | undefined
  /** A forward step of the service host's wall clock (the chain's and SQL's clocks keep time). */
  jump?: { at: number; ms: number } | undefined
  /** Slow answers, shuffled blocks, gossip duplicates and ambiguous Sync timeouts until healed. */
  noise: boolean
  /** Every fault stops here. */
  heal: number
  deposits: { at: number; cents: number }[]
}

/** The liveness bound after the heal, in virtual milliseconds. */
export const boundMs = 300_000

// MUTANTS of the issuer retry, for showing that the properties fail (S5).
// Nothing here reaches the app: each rewrites the service's own SQL as the simulated storage
// sends it, as sim/workload/mutants.ts does, so the service code runs unmodified.
const stall = "UPDATE signed_attempts SET state='stalled' WHERE id=$1"
const unknown = "UPDATE operations SET state='unknown' WHERE id=$1"
const claimColumns = 'SELECT o.id,o.reference,o.recipient,o.units,j.failures'

/**
 * Early retry: the outbox retires an issuer attempt the moment it finds it expired on the
 * database clock, with a made-up proof and no look at the chain, and returns its deposit to
 * funded; issuance then signs again. Where the attempt was in fact included (finality stalled
 * past its validity), the deposit's reference or nonce is already spent.
 */
const earlyStall = `WITH a AS (SELECT s.id,s.operation_id,s.nonce,s.expires_at
  FROM signed_attempts s JOIN issuance_attempts i ON i.attempt_id=s.id
  WHERE s.id=$1 AND s.expires_at<=clock_timestamp()),
p AS (INSERT INTO issuer_absences SELECT id,operation_id,0,'0x'||repeat('0',64),
  ceil(extract(epoch FROM expires_at))::bigint,nonce FROM a RETURNING attempt_id,operation_id),
j AS (UPDATE mint_jobs SET state='ready',failures=0,lease_owner=NULL,lease_until=NULL,
  next_run_at=now() WHERE operation_id IN (SELECT operation_id FROM p) AND state='bound'
  RETURNING operation_id::text AS id),
g AS (SELECT set_config('mutant.retired',coalesce((SELECT id FROM j),''),true) AS v)
UPDATE signed_attempts SET
  state=CASE WHEN id IN (SELECT attempt_id FROM p) THEN 'expired' ELSE 'stalled' END,
  closed_at=CASE WHEN id IN (SELECT attempt_id FROM p) THEN now() ELSE closed_at END
WHERE id=$1 AND (SELECT v FROM g) IS NOT NULL`
const keepFunded = `UPDATE operations SET state=CASE WHEN id::text=current_setting('mutant.retired',
  true) THEN 'funded' ELSE 'unknown' END WHERE id=$1`
/** New reference: a retried deposit's mint loads a reference other than the deposit's own. */
const newReference = `SELECT o.id,CASE WHEN EXISTS (SELECT FROM issuer_absences x
  WHERE x.operation_id=o.id) THEN '0x'||encode(sha256(decode(substr(o.reference,3),'hex')),'hex')
  ELSE o.reference END AS reference,o.recipient,o.units,j.failures`

export const issuanceMutants = {
  'early-retry': (sql: string) =>
    sql.trim() === stall ? earlyStall : sql.trim() === unknown ? keepFunded : sql,
  'new-reference': (sql: string) =>
    sql.includes(claimColumns) ? sql.replace(claimColumns, newReference) : sql,
} as const
export type IssuanceMutant = keyof typeof issuanceMutants
export const issuanceMutantNames = Object.keys(issuanceMutants) as IssuanceMutant[]

const seconds = (r: Random, lo: number, hi: number) => (lo + r.int(hi - lo + 1)) * 1000

/**
 * One seed's plan: a mode, then other fault classes at random. A clock step stays inside the
 * 120 s freshness the pricing path accepts, and no window outlasts a mint job's budget of ten
 * transient failures.
 */
export function drawPlan(faults: Random, workload: Random): Plan {
  const mode = faults.pick(modes)
  const rate = (lo: number, hi: number) => (lo + faults.int(hi - lo + 1)) / 100
  const window = (start: [number, number], end: [number, number], percent: [number, number]) => {
    const from = seconds(faults, ...start)
    return { from, to: Math.max(from + 1000, seconds(faults, ...end)), rate: rate(...percent) }
  }
  const maybe = <T>(p: number, draw: () => T) => (faults.chance(p) ? draw() : undefined)
  const lost = (lo: number, hi: number) => ({ from: 0, to: seconds(faults, lo, hi), rate: 1 })
  let drop: Window, rpc: Window | undefined, finality: Window | undefined
  let jump: Plan['jump']

  if (mode === 'lost') {
    drop = lost(190, 260)
    rpc = maybe(0.5, () => window([0, 120], [60, 260], [50, 100]))
    finality = maybe(0.3, () => window([0, 150], [60, 260], [70, 100]))
    jump = maybe(0.4, () => ({ at: seconds(faults, 0, 150), ms: seconds(faults, 20, 100) }))
  } else if (mode === 'backoff') {
    drop = lost(20, 90)
    rpc = window([0, drop.to / 1000], [200, 260], [85, 100])
    finality = maybe(0.3, () => window([0, 150], [60, 260], [70, 100]))
    jump = maybe(0.3, () => ({ at: seconds(faults, 0, 150), ms: seconds(faults, 20, 100) }))
  } else if (mode === 'hidden') {
    drop = lost(40, 115)
    const stall = drop.to / 1000
    finality = window([Math.max(0, stall - 20), stall], [200, 270], [100, 100])
    rpc = maybe(0.3, () => window([0, 120], [60, 260], [30, 60]))
  } else {
    jump = { at: seconds(faults, 0, 60), ms: seconds(faults, 40, 110) }
    drop = lost(Math.max(100, 195 - jump.ms / 1000), 175)
    rpc = maybe(0.3, () => window([0, 120], [60, 260], [30, 60]))
    finality = maybe(0.3, () => window([0, 150], [60, 260], [70, 100]))
  }

  const noise = faults.chance(0.5)
  const heal =
    Math.max(drop.to, rpc?.to ?? 0, finality?.to ?? 0, jump?.at ?? 0, 200_000) +
    seconds(faults, 0, 30)
  const later = Array.from({ length: 1 + workload.int(3) }, () =>
    seconds(workload, 5, heal / 1000),
  ).sort((a, b) => a - b)
  const deposits = [0, ...later, heal + 10_000].map((at) => ({
    at,
    cents: 100 + workload.int(9_901),
  }))
  return { mode, drop, rpc, finality, jump, noise, heal, deposits }
}

const noise: Partial<Faults> = {
  slow: 0.1,
  slowMs: 3_000,
  reorder: 0.2,
  duplicate: 0.1,
  ambiguousSync: 0.1,
  redeliver: 0.2,
}

/** The chain's fault rates at `t` of the plan. */
function faultsAt(plan: Plan, t: number): Partial<Faults> {
  const on = (w?: Window) => !!w && t >= w.from && t < w.to

  return {
    ...(plan.noise ? noise : {}),
    ...(on(plan.drop) ? { lose: plan.drop.rate } : {}),
    ...(on(plan.rpc) ? { rpcError: plan.rpc!.rate } : {}),
    ...(on(plan.finality) ? { finalityStall: plan.finality!.rate } : {}),
  }
}

export interface Deposit {
  cents: number
  /** Virtual milliseconds of the run. */
  requestedAt?: number
  id?: string
  fundedAt?: number
  finalizedAt?: number
}

export interface IssuerTransaction {
  hash: Hex
  ref: Hex
  status: 'success' | 'reverted'
}

export interface IssuanceRun {
  seed: bigint
  hash: string
  events: number
  statements: number
  rpcs: number
  virtualMs: number
  plan?: Plan | undefined
  /** Virtual milliseconds of the run at the first deposit and at the heal. */
  startedAt?: number | undefined
  healedAt?: number | undefined
  deposits: Deposit[]
  /** Slowest deposit's finality after the heal (virtual ms), when all finalized. */
  recoveryMs?: number | undefined
  /** Issuer attempts retired as proven absent (issuer_absences), then issued again. */
  retired: number
  violations: string[]
}

export interface IssuanceOptions {
  log?: EventLog
  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string
  /** A mutant of the issuer retry (`issuanceMutants`) the properties must catch. */
  mutant?: IssuanceMutant
  /** The liveness bound after the heal (default `boundMs`): a failing run lasts until it. */
  boundMs?: number
}

const dollars = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

export async function runIssuance(
  cluster: Cluster,
  seed: bigint,
  options: IssuanceOptions = {},
): Promise<IssuanceRun> {
  const database = options.database ?? (await cluster.create())
  const bound = options.boundMs ?? boundMs
  const rewrite = options.mutant && issuanceMutants[options.mutant]
  const deposits: Deposit[] = []
  let retired = 0
  let plan: Plan | undefined
  let startedAt: number | undefined
  let healedAt: number | undefined
  let included: IssuerTransaction[] = []
  let supply = 0n

  async function journey(world: JourneyWorld) {
    const { sim, chain } = world
    await world.until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )
    world.mark('ready')
    const wallet = await openWallet('register')
    const manifest = webDeployment(await request('/api/deployment'))
    const api = walletApi({ owner: wallet.address, deployment: manifest })
    plan = drawPlan(sim.random.faults.fork('issuance'), sim.random.workload.fork('issuance'))
    const p = plan
    const t0 = sim.now
    const deadline = t0 + p.heal + bound
    startedAt = t0

    // The fault plan, as its own actor: each window opening or closing, the clock step, the heal.
    const changes = [
      ...new Set([0, p.drop.to, p.rpc?.from, p.rpc?.to, p.finality?.from, p.finality?.to]),
    ]
      .filter((t): t is number => t !== undefined && t < p.heal)
      .map((at) => ({ at, apply: () => chain.harm(faultsAt(p, at)) }))

    if (p.jump) {
      const { ms } = p.jump
      changes.push({ at: p.jump.at, apply: () => world.jump(ms) })
    }

    changes.push({
      at: p.heal,
      apply: () => {
        chain.heal()
        healedAt = sim.now
        world.mark('heal')
      },
    })
    changes.sort((a, b) => a.at - b.at)
    // Open the drop window before the first deposit can be minted.
    changes.shift()!.apply()
    const faults = sim.spawn('faults', async () => {
      for (const change of changes) {
        await world.sleep(Math.max(0, t0 + change.at - sim.now))
        change.apply()
      }
    })

    // A person retries a refused or failed request with the same idempotency key until the
    // deadline: a refusal while the issuer is unhealthy must not become a lost deposit.
    async function persist<T>(attempt: () => Promise<T | undefined>): Promise<T | undefined> {
      while (sim.now < deadline && !world.signal.aborted) {
        try {
          const value = await attempt()

          if (value !== undefined) return value
        } catch {
          // Refused, timed out or failed: try again.
        }

        await world.sleep(1000)
      }

      return undefined
    }

    const keys = p.deposits.map(() => world.key())
    deposits.push(...p.deposits.map(({ cents }) => ({ cents })))
    await Promise.all(
      p.deposits.map(async ({ at, cents }, i) => {
        await world.sleep(Math.max(0, t0 + at - sim.now))
        const record = deposits[i]!
        record.requestedAt = sim.now
        const terms = { kind: 'deposit', amount: dollars(cents), alias: 'fake:checking' } as const
        const op = await persist(() => api.create(terms, keys[i]!))

        if (!op) return

        record.id = op.id
        record.fundedAt = sim.now
        world.mark(`deposit${i}-funded`)

        if (await persist(async () => ((await api.get(op.id)).receipt ? true : undefined))) {
          record.finalizedAt = sim.now
          world.mark(`deposit${i}-finalized`)
        }
      }),
    )
    await faults

    // Every issuer transaction the chain included, with the reference its mint call carries.
    included = chain.inspect
      .blocks()
      .flatMap((b) => b.txs)
      .filter((t) => t.env.from.toLowerCase() === accounts.issuer)
      .map((t) => {
        const { args } = decodeFunctionData({ abi: controllerAbi, data: t.env.calls[0]!.data! })
        return { hash: t.env.hash, ref: args![0] as Hex, status: t.status }
      })
    supply = chain.inspect.world().totalSupply(demousd)
  }

  try {
    const run = await runService(cluster, seed, {
      log: options.log ?? new EventLog(),
      database,
      limitMs: 2_000_000,
      journey,
      ...(rewrite && { rewrite }),
    })
    const violations = [
      ...run.trips.map((t) => `the C2 guard tripped: ${t.what}`),
      ...run.errors,
      ...(plan ? await check(cluster.connectionString(database), run.virtualMs) : ['no plan']),
    ]
    const finals = deposits.map((d) => d.finalizedAt)
    return {
      seed,
      hash: run.hash,
      events: run.events,
      statements: run.statements,
      rpcs: run.rpcs,
      virtualMs: run.virtualMs,
      plan,
      startedAt,
      healedAt,
      deposits,
      recoveryMs:
        healedAt !== undefined && finals.length && finals.every((t) => t !== undefined)
          ? Math.max(0, ...finals.map((t) => t! - healedAt!))
          : undefined,
      retired,
      violations,
    }
  } finally {
    if (!options.database) await cluster.drop(database)
  }

  /** The properties, from the ledger and the chain as the run left them. */
  async function check(url: string, virtualMs: number): Promise<string[]> {
    const out: string[] = []
    const p = plan!
    const heal = startedAt! + p.heal

    for (const [i, d] of deposits.entries()) {
      if (d.requestedAt === undefined) out.push(`deposit ${i} was never requested`)
      else if (!d.id) out.push(`deposit ${i} was never funded`)
      else if (d.finalizedAt === undefined) out.push(`deposit ${i} was never finalized`)
      else if (d.finalizedAt > heal + bound)
        out.push(`deposit ${i} finalized ${d.finalizedAt - heal} ms after the heal`)
    }

    const db = new pg.Client({
      connectionString: url,
      options: '-c search_path=public,pg_catalog -c TimeZone=UTC',
    })
    await db.connect()

    try {
      const at = String(defaultEpoch + virtualMs)
      await db.query(`SET sim.now='${at}'`)
      await db.query(`SET sim.clock='${at}'`)
      const { rows } = await db.query(
        `SELECT o.id::text,o.kind,o.reference::text AS ref,o.state,o.units::text,
        f.minted_event_id IS NOT NULL AS minted,
        (SELECT count(*)::int FROM finalized_events e WHERE e.operation_id=o.id
          AND e.event_type='Minted') AS "mintedEvents",
        (SELECT array_agg(d.tx_hash::text) FROM delivery_receipts d
          WHERE d.operation_id=o.id) AS delivered,
        coalesce((SELECT json_agg(json_build_object('hash',a.network_hash,'state',a.state,
          'closed',a.closed_at IS NOT NULL) ORDER BY a.id) FROM signed_attempts a
          JOIN issuance_attempts i ON i.attempt_id=a.id WHERE a.operation_id=o.id),'[]')
          AS attempts
        FROM operations o LEFT JOIN funded_obligations f ON f.operation_id=o.id
        WHERE o.kind IN ('deposit','corporate_deposit') ORDER BY o.created_at,o.id`,
      )
      const refs = new Set<string>()

      for (const o of rows) {
        refs.add(o.ref)
        const attempts = o.attempts as { hash: Hex; state: string; closed: boolean }[]
        const settled = attempts.filter((a) => a.state === 'finalized')
        const at = `operation ${o.id}`

        if (!o.minted || o.state !== 'finalized')
          out.push(`${at} is ${o.state}, minted=${o.minted}`)

        if (settled.length !== 1) out.push(`${at} has ${settled.length} settled attempts`)

        if (o.mintedEvents !== 1) out.push(`${at} has ${o.mintedEvents} Minted events`)

        if (o.delivered?.length !== 1 || o.delivered[0] !== settled[0]?.hash)
          out.push(`${at} delivered by ${o.delivered}, settled by ${settled[0]?.hash}`)

        for (const a of attempts)
          if (a !== settled[0] && (!a.closed || included.some((t) => t.hash === a.hash)))
            out.push(`${at}: attempt ${a.hash} is ${a.state} (closed=${a.closed})`)

        const mints = included.filter((t) => t.ref === o.ref)

        if (mints.length !== 1 || mints[0]!.status !== 'success')
          out.push(`${at}: its reference is in ${mints.length} issuer transactions`)
      }

      for (const t of included)
        if (!refs.has(t.ref)) out.push(`issuer transaction ${t.hash} mints a foreign reference`)

      const lane = await db.query(
        `SELECT (SELECT healthy FROM issuer_health) AS healthy,
        (SELECT count(*)::int FROM signed_attempts a JOIN issuance_attempts i
          ON i.attempt_id=a.id WHERE a.closed_at IS NULL) AS open,
        (SELECT count(*)::int FROM mint_jobs WHERE state<>'settled') AS unsettled,
        (SELECT cents::text FROM cash_position) AS cash`,
      )
      const l = lane.rows[0]!

      if (!l.healthy || l.open || l.unsettled)
        out.push(`issuer lane: healthy=${l.healthy} open=${l.open} unsettled jobs=${l.unsettled}`)

      if (supply !== BigInt(l.cash) * 10_000n)
        out.push(`supply ${supply} is not the bank's ${l.cash} cents`)

      const proofs = await db.query('SELECT count(*)::int AS n FROM issuer_absences')
      retired = proofs.rows[0]!.n
    } finally {
      await db.end()
    }

    return out
  }
}

/** Whether every property held. */
export const holds = (run: IssuanceRun) => !run.violations.length
