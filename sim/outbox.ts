// Outbox leases under racing broadcasters (S8: the coverage of the old
// server/submission/outbox.test.ts: a lost commit acknowledgement, a stale lease
// and the same bytes on every retry). A targeted scenario on the simulator, as sim/demo.ts is for
// the issuer claim: the real issuer (server/workers/issuance.ts, with the real mint pricing and
// signer of server/chain/live.ts) binds funded deposits one at a time on its nonce lane, and two
// or three broadcasters, each with its own outbox ports (server/storage/outbox.ts) over the same
// ledger and the production transport (server/submission/broadcast.ts rawNetwork), race to submit
// and settle each attempt on the simulated Tempo chain. Nothing here is a model: the lease, the
// send check and the settlement are the production SQL on real PostgreSQL, one statement at a time.
//
// A poller settles stalled attempts the chain finalized, as the service's poll_stalled task does.
// The seed draws the deposits, the chain's finality lag and ambiguous Sync timeouts, which
// broadcaster stalls (a stopped process: a pause between its lookup and its send check, or between
// deciding an outcome and finishing with it), and which commits lose their acknowledgement (the
// transaction commits, then the connection dies before the reply, StorageFaults.commitAck).
// Production never runs two broadcasters at once (the lifetime fence), so this is the outbox's own
// defence in depth: a worker that stops for longer than its 90 s lease and wakes up must do no
// harm.
//
// Properties, each a list of violations:
//   - exclusive: a claim never succeeds while another worker's lease on the attempt is still live
//     and that worker has not begun to finish it;
//   - lease: a worker sends only after the outbox confirmed, within its own lease, that it may;
//     a send check after the lease lapsed (by the claim's own clock bound) is a violation;
//   - bytes: every broadcast carries exactly the signed bytes the ledger bound for the attempt,
//     and a deposit is only ever broadcast under one hash (a retry resends, it never re-signs);
//   - resend: a worker that takes over never broadcasts a transaction the chain already
//     included: while finality lags, the lookup by the original hash must stop it;
//   - closed: an attempt the ledger closed never reopens (an auditor reads every attempt state);
//   - once: each deposit has exactly one finalized mint event, its obligation is linked to it,
//     and the chain's supply is the sum of the deposits, after every lost acknowledgement;
//   - liveness: before the horizon every deposit is finalized, unless an attempt or mint job
//     stalled (expired or at its failure cap), which keeps the issuer lane closed for the
//     reconciliation this scenario leaves to the whole service.
// Mutants (`outboxMutants`; all but one are SQL rewrites through the simulated storage):
//   - stale-may-send: the send check forgets the lease (its owner and its expiry);
//   - claim-ignores-lease: the claim forgets that another worker holds a live lease;
//   - stale-finish: finishing forgets the lease and the closed attempt;
//   - issuer-rebind: the issuer forgets its existing binding and signs the deposit again: every
//     guard of the binding is off at once (the job's state, the binding lookup, the lane and nonce
//     checks, the ledger's one-open-attempt and one-attempt-per-nonce indexes and its retry
//     trigger);
//   - blind-lookup (a port mutant): the transport's lookup by hash always answers 'absent'.
import { Client as Pg } from 'pg'
import { createPublicClient, custom, keccak256, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import type { Client } from '../chain/deploy/network.ts'
import { liveSource, mintPricing } from '../server/chain/live.ts'
import { postCredit } from '../server/payments/bank.ts'
import { outbox } from '../server/storage/outbox.ts'
import {
  broadcastDue,
  rawNetwork,
  type Lease,
  type Network,
  type Outcome,
} from '../server/submission/broadcast.ts'
import { issuance } from '../server/workers/issuance.ts'
import { operationRef } from '../shared/protocol/reference.ts'
import { simulatedChain } from './chain/chain.ts'
import { demousd, alloc, genesis, keys, pathUsd, pools } from './chain/workload.ts'
import { trips, type Trip } from './guard.ts'
import { digest, EventLog } from './log.ts'
import { virtualRuntime } from './runtime.ts'
import { Simulator } from './scheduler.ts'
import { driveChain, p, servedNetwork, unitsPerCent } from './service.ts'
import { SimulatedStorage, type Cluster } from './storage.ts'

const lease = 'AND a.lease_owner=$3 AND a.lease_until>clock_timestamp() AND a.expires_at'
const due =
  /AND \(a\.lease_until IS NULL OR a\.lease_until<=clock_timestamp\(\)\s+OR a\.lease_until>clock_timestamp\(\)\+interval '90 seconds'\)/
const finish = 'AND a.lease_owner=$6 AND a.lease_until>clock_timestamp() AND a.closed_at IS NULL'
const openJobs = "WHERE j.state='ready' AND f.minted_event_id IS NULL AND o.state='funded'"
const prior = "NOT (a.state='reverted' AND a.closed_at IS NOT NULL) ORDER BY a.id LIMIT 1"
const laneBusy = 'AND nonce_key=$3 AND closed_at IS NULL LIMIT 1'
const nonceUsed = 'x.finalized_nonce=$4) LIMIT 1'

/** One-line edits of production SQL, applied as the simulated storage sends each statement. */
export const outboxMutants = {
  // Parameters stay referenced, so PostgreSQL can still type them.
  'stale-may-send': (sql: string) =>
    sql.replace(lease, 'AND $3::text IS NOT NULL AND a.expires_at'),
  'claim-ignores-lease': (sql: string) => sql.replace(due, ''),
  'stale-finish': (sql: string) => sql.replace(finish, 'AND $6::text IS NOT NULL'),
  'issuer-rebind': (sql: string) =>
    sql
      .replace(
        openJobs,
        "WHERE j.state IN ('ready','bound') AND f.minted_event_id IS NULL AND o.state<>'finalized'",
      )
      .replace(prior, prior.replace(') ORDER BY', ') AND false ORDER BY'))
      .replace(laneBusy, 'AND nonce_key=$3 AND closed_at IS NULL AND false LIMIT 1')
      .replace(nonceUsed, 'x.finalized_nonce=$4) AND false LIMIT 1'),
  // A port mutant: the transport's lookup forgets every hash (rawNetwork lookup answers 'absent').
  'blind-lookup': (sql: string) => sql,
} as const
export type OutboxMutant = keyof typeof outboxMutants

/** What a mutant changes in the seed's database before the run (as sim/workload/mutants.ts). */
const mutantSetup: Partial<Record<OutboxMutant, string>> = {
  // The ledger's own backstops: one open attempt per operation, one per lane nonce, and a retry
  // only after the earlier attempt's absence proof (the issuer_retry trigger).
  'issuer-rebind':
    'DROP INDEX live_operation; DROP INDEX live_nonce; ' +
    'DROP TRIGGER issuer_retry ON issuance_attempts',
  // Without its own backstops (014-lifecycle-guards: a closed attempt and a terminal operation
  // never change), so the run shows the outbox properties catch the late finish by themselves.
  'stale-finish':
    'DROP TRIGGER attempt_closed ON signed_attempts; ' +
    'ALTER TABLE signed_attempts DROP CONSTRAINT attempt_state; ' +
    'DROP TRIGGER operation_terminal ON operations',
}
export const outboxMutantNames = Object.keys(outboxMutants) as OutboxMutant[]

/** The property each mutant breaks. */
export const outboxCaughtBy: Record<OutboxMutant, string> = {
  'stale-may-send': 'lease',
  'claim-ignores-lease': 'exclusive',
  'stale-finish': 'closed',
  'issuer-rebind': 'bytes',
  'blind-lookup': 'resend',
}

export const outboxProperties = [
  'exclusive',
  'lease',
  'bytes',
  'resend',
  'closed',
  'once',
  'liveness',
]
const leaseMs = 90_000
const stalled = `(EXISTS(SELECT FROM signed_attempts WHERE state='stalled')
  OR EXISTS(SELECT FROM mint_jobs WHERE state='stalled'))`

export interface OutboxOptions {
  mutant?: OutboxMutant
  log?: EventLog
  database?: string
  /** Virtual milliseconds the workers run for. */
  horizonMs?: number
  /** Churn the heap outside the simulator throughout the run (storage.ts `Cluster.churn`). */
  vacuum?: boolean
}

export interface OutboxViolation {
  property: string
  detail: string
}

export interface OutboxRun {
  seed: bigint
  hash: string
  steps: number
  events: number
  statements: number
  virtualMs: number
  deposits: number
  /** Deposits finalized; the rest stalled for reconciliation. */
  finalized: number
  workers: number
  finalityLag: number
  /** Broadcasts, claims and send checks over every worker. */
  sends: number
  claims: number
  /** Claims of an attempt another worker claimed before, stalls, lost acknowledgements. */
  takeovers: number
  stalls: number
  lostAcks: number
  violations: OutboxViolation[]
  trips: Trip[]
}

interface Grant {
  worker: string
  hash: string
  token: string
  /** Virtual time the claim was asked for and the lease came back. */
  asked: number
  got: number
  /** When the worker began to finish under this lease. */
  finishing?: number
}

export async function runOutbox(
  cluster: Cluster,
  seed: bigint,
  options: OutboxOptions = {},
): Promise<OutboxRun> {
  const horizon = options.horizonMs ?? 600_000
  const database = options.database ?? (await cluster.create())
  const setup = options.mutant && mutantSetup[options.mutant]

  if (setup) {
    const admin = new Pg({ connectionString: cluster.connectionString(database) })
    await admin.connect()
    await admin.query(setup).finally(() => admin.end())
  }

  const vacuum = options.vacuum ? await cluster.churn(database) : undefined
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  const runtime = virtualRuntime(sim)
  const tripsBefore = trips().length
  const shape = sim.random.workload.fork('shape')
  const faults = sim.random.faults.fork('outbox')
  const deposits = 1 + shape.int(3)
  const workers = 2 + shape.int(2)
  // Blocks between latest and finalized: up to 30 (16.5 s), so retries meet included, unfinal work.
  const finalityLag = shape.pick([0, 1, 3, 10, 30])
  let lostAcks = 0
  const storage = new SimulatedStorage(sim, cluster, database, {
    rewrite: options.mutant && outboxMutants[options.mutant],
    faults: {
      // Only workers' commits lose their acknowledgement; the setup and the auditor read cleanly.
      commitAck: (s) => {
        const lose = /^w\d/.test(s.actor) && faults.chance(0.03)

        if (lose) lostAcks++

        return lose
      },
    },
  })
  const { db } = storage
  const chainRandom = sim.random.faults.fork('chain')
  const chain = simulatedChain({
    network: servedNetwork,
    clock: runtime.clock,
    random: () => chainRandom.next(),
    genesis,
    alloc: alloc.filter((a) => a.token === pathUsd),
    pools,
    timing: { finalityLag },
    faults: { ambiguousSync: faults.pick([0, 0.3]) },
  })
  const driver = driveChain(sim, chain, () => runtime.clock.now())
  const provider = {
    async request(args: { method: string; params?: unknown }) {
      sim.record('rpc', { method: args.method, params: digest(args.params ?? []) })
      const answer = chain.provider.request(args)
      driver.arm()
      return answer
    },
  }
  const client = createPublicClient({
    chain: tempoModerato,
    transport: custom(provider, { retryCount: 0 }),
    cacheTime: 0,
  }) as unknown as Client
  const id = () => runtime.entropy.uuid()
  const violations: OutboxViolation[] = []
  const violate = (property: string, detail: string) => {
    violations.push({ property, detail })
    sim.record('violation', { property, detail: digest(detail) })
  }
  const grants: Grant[] = []
  /** Each worker's leases in hand this pass, by `worker:hash`. */
  const held = new Map<string, Grant>()
  /** The latest grant of each attempt, by hash. */
  const latest = new Map<string, Grant>()
  const sent: { worker: string; hash: string; bytes: Hex; at: number }[] = []
  const closedAs = new Map<string, string>()
  let claims = 0
  let finalized = 0
  let takeovers = 0
  let stalls = 0
  let done = false

  // Funded deposits, as the payments service leaves them (sim/demo.ts does the same).
  const owners: Address[] = []

  async function fund() {
    const operation = id()
    const key = `0x${Buffer.from(shape.bytes(32)).toString('hex')}` as const
    const owner = privateKeyToAddress(key).toLowerCase() as Address
    const cents = 100 + shape.int(9_901)
    owners.push(owner)
    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO operations(id,owner,kind,request_key,reference,units,cents,alias,recipient,
        state,created_at,chain_id,controller,token,reviewed_route)
        VALUES ($1,$2,'deposit',$3,$4,$5,$6,'fake:checking',$2,'funded',now(),$7,$8,$9,$10)`,
        [
          operation,
          owner,
          `sim-${operation}`,
          operationRef(p.chainId, p.controller, 'deposit', operation),
          String(BigInt(cents) * unitsPerCent),
          cents,
          p.chainId,
          p.controller.toLowerCase(),
          p.token.toLowerCase(),
          JSON.stringify({
            requestedAddress: owner,
            resolvedReceiver: owner,
            blockHash: `0x${'11'.repeat(32)}`,
            expectedDisposition: 'delivered',
          }),
        ],
      )
      const credit = id()
      await postCredit(
        tx,
        { id: credit, operationId: operation, cents: String(cents), alias: 'fake:checking' },
        'deposit',
      )
      await tx.query('INSERT INTO funded_obligations(operation_id,credit_id) VALUES ($1,$2)', [
        operation,
        credit,
      ])
      await tx.query('INSERT INTO mint_jobs(operation_id,next_run_at) VALUES ($1,now())', [
        operation,
      ])
    })
    return cents
  }

  // Done once every deposit is finalized, or once nothing but stalled attempts and jobs is open
  // and no stalled attempt is on the chain (the poller settles those). An attempt that expired
  // unincluded keeps the issuer lane closed for the retirement this scenario does not run (the
  // whole service's does: sim/issuance.ts), so later deposits stay funded.
  async function settled() {
    const { rows } = await db.transaction((tx) =>
      tx.query(`SELECT network_hash,state FROM signed_attempts WHERE closed_at IS NULL
        ORDER BY network_hash`),
    )
    const all = await db.transaction((tx) =>
      tx.query(`SELECT NOT EXISTS(SELECT FROM operations WHERE state<>'finalized') AS done,
        ${stalled} AS stalled`),
    )
    const { done: finished, stalled: stuck } = all.rows[0]!

    return (
      finished === true ||
      (stuck === true &&
        rows.every((a) => a.state === 'stalled' && !chain.inspect.included(a.network_hash)))
    )
  }

  // Settles stalled attempts the chain finalized (a late settlement after the outbox gave up).
  async function poller() {
    const writer = outbox(db, p, liveSource(client, p), {}, id)

    while (!done) {
      await writer
        .pollStalled()
        .catch((error: unknown) => sim.record('poll-failed', { e: digest(error) }))
      await runtime.scheduler.sleep(5_000)
    }
  }

  async function issuer() {
    const now = () => Math.floor(runtime.clock.now() / 1000)
    const issue = issuance(db, p, mintPricing(client, p, keys.issuer, runtime.clock), now, {}, id)

    while (!done) {
      await issue().catch((error: unknown) => sim.record('issue-failed', { e: digest(error) }))
      await runtime.scheduler.sleep(1_000)
    }
  }

  // A broadcaster with its own ports. The first worker is a sleeper: it may stop for longer than
  // its lease between its lookup and its send check (the check must then refuse), or between
  // deciding an outcome and finishing with it (the finish must then do nothing).
  async function broadcaster(name: string, sleeper: boolean) {
    const rng = sim.random.workload.fork(name)
    const writer = outbox(db, p, liveSource(client, p), {}, id)
    const real = rawNetwork(client, p.chainId)
    const pause = async (where: string) => {
      if (!sleeper || !rng.chance(0.6)) return

      stalls++
      const ms = 60_000 + rng.int(140_000)
      sim.record('stall', { actor: name, where, ms })
      await runtime.scheduler.sleep(ms)
    }
    const mine = new Set<string>()
    const network: Network = {
      chainId: real.chainId,
      async lookup(hash) {
        const answer = options.mutant === 'blind-lookup' ? 'absent' : await real.lookup(hash)
        await pause('lookup')
        return answer
      },
      async send(bytes, mayFallback) {
        const hash = keccak256(bytes)
        const grant = held.get(`${name}:${hash}`)

        if (!grant) violate('lease', `${name} sent ${hash} holding no lease on it`)
        else if (latest.get(hash) !== grant)
          violate('lease', `${name} sent ${hash} after ${latest.get(hash)!.worker} claimed it`)

        if (chain.inspect.included(hash))
          violate('resend', `${name} sent ${hash}, already included on the chain`)

        sent.push({ worker: name, hash, bytes, at: sim.now })
        sim.record('broadcast', { actor: name, hash })
        return real.send(bytes, mayFallback)
      },
    }
    const store = {
      ...writer.store,
      async claim(attempt: string, max: number) {
        const asked = sim.now
        const got = await writer.store.claim(attempt, max)

        if (!got) return got

        claims++
        sim.record('lease', { actor: name, hash: got.attempt.hash, failures: got.failures })
        const grant: Grant = {
          worker: name,
          hash: got.attempt.hash,
          token: got.token,
          asked,
          got: sim.now,
        }

        for (const other of grants)
          if (other.hash === grant.hash && other.worker !== name) {
            const live = other.asked + leaseMs > grant.got
            const finishing = other.finishing !== undefined && other.finishing <= grant.got

            if (other.got <= grant.got && live && !finishing)
              violate(
                'exclusive',
                `${name} claimed ${grant.hash} at ${grant.got} while ${other.worker}'s lease ` +
                  `from ${other.asked} was live`,
              )
            else if (other.got <= grant.got) takeovers++
          }

        grants.push(grant)
        held.set(`${name}:${grant.hash}`, grant)
        latest.set(grant.hash, grant)
        mine.add(grant.hash)
        return got
      },
      async maySend(l: Lease) {
        const ok = await writer.store.maySend(l)
        const grant = held.get(`${name}:${l.attempt.hash}`)

        if (ok && grant && sim.now >= grant.got + leaseMs)
          violate('lease', `${name} may send ${grant.hash} at ${sim.now}, lease from ${grant.got}`)

        return ok
      },
      async finish(l: Lease, result: Outcome) {
        const grant = held.get(`${name}:${l.attempt.hash}`)

        await pause('finish')
        sim.record('finish', { actor: name, hash: l.attempt.hash, state: result.state })

        if (grant) grant.finishing ??= sim.now

        return writer.store.finish(l, result)
      },
    }

    while (!done) {
      try {
        await broadcastDue({ store, finalized: writer.finalized, network })
      } catch (error) {
        sim.record('broadcast-failed', { actor: name, e: digest(error) })
      }

      for (const hash of mine) held.delete(`${name}:${hash}`)

      mine.clear()
      // The sleeper polls most often, so it usually holds the first lease of an attempt.
      await runtime.scheduler.sleep(sleeper ? 250 : 1_000 + rng.int(2_000))
    }
  }

  // Reads every attempt's state about once a second: a closed attempt must stay closed.
  async function auditor() {
    while (!done) {
      const { rows } = await db.transaction((tx) =>
        tx.query(`SELECT network_hash,state,closed_at IS NOT NULL AS closed FROM signed_attempts
          ORDER BY network_hash`),
      )

      for (const row of rows) {
        const hash = String(row.network_hash)
        const was = closedAs.get(hash)

        if (was !== undefined && (!row.closed || row.state !== was))
          violate('closed', `${hash} closed as ${was} is now ${row.state}`)
        else if (row.closed && was === undefined) closedAs.set(hash, String(row.state))
      }

      await runtime.scheduler.sleep(1_000)
    }
  }

  let summary
  let hash = ''
  let events = 0
  const cents: number[] = []

  try {
    const main = sim.spawn('main', async () => {
      for (let i = 0; i < deposits; i++) cents.push(await fund())

      const names = Array.from({ length: workers }, (_, i) => `w${i + 1}`)
      const running = [
        sim.spawn('issuer', issuer),
        sim.spawn('auditor', auditor),
        sim.spawn('poller', poller),
        ...names.map((name, i) => sim.spawn(name, () => broadcaster(name, i === 0))),
      ]

      while (runtime.clock.monotonic() < horizon && !(await settled()))
        await runtime.scheduler.sleep(2_000)

      done = true
      await Promise.allSettled(running)
      driver.stop()
    })
    main.catch((error: unknown) => violate('liveness', `main: ${(error as Error).message}`))
    summary = await sim.run()
    hash = sim.log.hash
    events = sim.log.count
  } finally {
    await vacuum?.()
    await storage.close()
  }

  // ------------------------------------------------------------ the ledger and the chain
  const ledger = new Pg({ connectionString: cluster.connectionString(database) })
  await ledger.connect()
  const rows = async (sql: string) => (await ledger.query(sql)).rows

  try {
    const attempts = await rows(
      `SELECT a.operation_id::text AS op,a.network_hash AS hash,
      '0x'||encode(a.signed_bytes,'hex') AS bytes,a.state,a.closed_at IS NOT NULL AS closed
      FROM signed_attempts a`,
    )
    const byHash = new Map(attempts.map((a) => [String(a.hash), a]))
    const hashesOf = new Map<string, Set<string>>()

    // A worker still stopped when the auditor ended finishes after it: read the end state too.
    for (const a of attempts) {
      const was = closedAs.get(String(a.hash))

      if (was !== undefined && (!a.closed || a.state !== was))
        violate('closed', `${a.hash} closed as ${was} ended as ${a.state}`)
    }

    for (const s of sent) {
      const bound = byHash.get(s.hash)

      if (!bound || String(bound.bytes) !== s.bytes.toLowerCase())
        violate('bytes', `${s.worker} broadcast ${s.hash}, not the bytes the ledger bound`)
      else hashesOf.set(String(bound.op), (hashesOf.get(String(bound.op)) ?? new Set()).add(s.hash))
    }

    for (const [op, hashes] of hashesOf)
      if (hashes.size > 1) violate('bytes', `deposit ${op} broadcast under ${hashes.size} hashes`)

    const mints = await rows(
      `SELECT o.id::text AS op,o.state,f.minted_event_id IS NOT NULL AS linked,
      ${stalled} AS stalled,
      (SELECT count(*)::int FROM finalized_events e WHERE e.operation_id=o.id
        AND e.event_type='mint') AS events FROM operations o
      JOIN funded_obligations f ON f.operation_id=o.id`,
    )

    for (const m of mints) {
      if (m.events > 1 || (m.state === 'finalized' && (m.events !== 1 || !m.linked)))
        violate('once', `deposit ${m.op}: ${m.events} mint events, linked ${m.linked}`)

      if (m.state === 'finalized') finalized++
      else if (!m.stalled) violate('liveness', `deposit ${m.op} is ${m.state}; nothing stalled`)
    }

    const supply = chain.inspect.world().totalSupply(demousd)
    const funded = BigInt(cents.reduce((n, c) => n + c, 0)) * unitsPerCent

    if (supply > funded) violate('once', `supply ${supply} exceeds the deposits ${funded}`)
  } finally {
    await ledger.end()

    if (!options.database) await cluster.drop(database)
  }

  const tripped = trips().slice(tripsBefore)

  if (tripped.length) violate('guard', tripped.map((t) => t.what).join(','))

  return {
    seed,
    hash,
    steps: summary?.steps ?? 0,
    events,
    statements: storage.statements,
    virtualMs: summary?.now ?? 0,
    deposits,
    finalized,
    workers,
    finalityLag,
    sends: sent.length,
    claims,
    takeovers,
    stalls,
    lostAcks,
    violations,
    trips: tripped,
  }
}

/** The properties a run broke, in a fixed order. */
export const broken = (run: OutboxRun) =>
  outboxProperties.filter((p) => run.violations.some((v) => v.property === p))

export const outboxHolds = (run: OutboxRun) => !run.violations.length
