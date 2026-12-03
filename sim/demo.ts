// Demonstration workload for S3: issuer workers race to claim funded mint jobs with the real
// claim in server/workers/issuance.ts (FOR UPDATE OF j SKIP LOCKED), on real PostgreSQL. Pricing
// always fails after a virtual delay, so every claim takes the real release path under the cash
// advisory lock, and the job comes due again 2^failures virtual seconds later through the SQL
// now(). Releases at the same virtual instant contend for that lock: the lock waits the
// scheduler must detect and order.
import { postCredit } from '../server/payments/bank.ts'
import type { Deployment } from '../server/main/ports.ts'
import { issuance, type MintPricing } from '../server/workers/issuance.ts'
import { operationRef } from '../shared/protocol/reference.ts'
import { digest, EventLog } from './log.ts'
import type { Random } from './random.ts'
import { virtualRuntime } from './runtime.ts'
import { Simulator, type Choice, type Chooser } from './scheduler.ts'
import { SimulatedStorage, type Cluster, type LockWait, type Ran } from './storage.ts'
import { feeUnits } from '../shared/units.ts'

/**
 * SQL mutants of the claim, applied as the statement is sent. `short-lease` (S7) is the rare one:
 * a 75 ms lease is shorter than the slow pricing path (100 ms), so a job can be claimed again
 * while its holder still works on it. That needs another worker to poll exactly as the lease
 * lapses and then win about five scheduling races in a row against the holder's wake-up: about
 * 1 seed in 280 catches it.
 */
export const mutants = {
  'drop-skip-locked': (sql: string) =>
    sql.replace('FOR UPDATE OF j SKIP LOCKED', 'FOR UPDATE OF j'),
  'drop-for-update': (sql: string) => sql.replace(' FOR UPDATE OF j SKIP LOCKED', ''),
  'short-lease': (sql: string) =>
    sql.replace("lease_until=now()+interval '60 seconds'", "lease_until=now()+interval '75 ms'"),
} as const
export type Mutant = keyof typeof mutants

/** The claim statement of issuance.ts, with or without a mutant applied. */
export const isClaim = (sql: string) => sql.includes('ORDER BY j.next_run_at,o.id LIMIT 1')

const deployment: Deployment = {
  chainId: 31337,
  issuer: '0x1000000000000000000000000000000000000001',
  controller: '0x2000000000000000000000000000000000000002',
  token: '0x3000000000000000000000000000000000000003',
  feeToken: '0x4000000000000000000000000000000000000004',
  sponsor: '0x5000000000000000000000000000000000000005',
  nonceKey: 0n,
  maxFeeUnits: feeUnits(1_000_000n),
  startBlock: 0n,
  feeSymbol: 'USD',
}

export interface ClaimOptions {
  workers?: number
  jobs?: number
  /** Workers stop polling once virtual time passes this. */
  horizonMs?: number
  mutant?: Mutant | undefined
  log?: EventLog
  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string | undefined
  /** Picks each step in place of the seed's scheduling stream (S7 exploration and replay). */
  choose?: ((sim: Simulator) => Chooser) | undefined
  /** Sees every statement that ran, with its locks (S7 partial-order reduction). */
  observe?: ((ran: Ran) => void) | undefined
}

export interface Claim {
  worker: string
  job: string
  t: number
}

export interface ClaimRun {
  seed: bigint
  hash: string
  steps: number
  events: number
  statements: number
  virtualMs: number
  waits: LockWait[]
  claims: Claim[]
  /** "Each job is claimed once": a second live claim of a held job. */
  overlaps: string[]
  /** Lock waits of the claim statement itself, which SKIP LOCKED rules out. */
  claimWaits: number
  /** Claims observed per job equal mint_jobs.failures (each claim adds exactly one). */
  audited: boolean
  /** Digest of the order in which actors' statements were sent. */
  interleaving: string
  /** Steps where one release let two or more blocked statements run at once. */
  multiWakes: number
  errors: string[]
}

export async function runClaim(
  cluster: Cluster,
  seed: bigint,
  options: ClaimOptions = {},
): Promise<ClaimRun> {
  const workers = options.workers ?? 3
  const jobCount = options.jobs ?? 3
  const horizon = options.horizonMs ?? 3_000
  const database = options.database ?? (await cluster.create())
  // The chooser needs the simulator it chooses for (its clock and counters).
  let chooser: Chooser | undefined
  const sim = new Simulator({
    seed,
    log: options.log ?? new EventLog(),
    ...(options.choose && { choose: (choice: Choice) => chooser!(choice) }),
  })
  chooser = options.choose?.(sim)
  const runtime = virtualRuntime(sim)
  const mutant = options.mutant && mutants[options.mutant]
  const storage = new SimulatedStorage(sim, cluster, database, {
    ...(mutant && { rewrite: mutant }),
    ...(options.observe && { observe: options.observe }),
  })
  const { db } = storage
  const claims: Claim[] = []
  const overlaps: string[] = []
  const errors: string[] = []
  const holders = new Map<string, string>()
  const failures = new Map<string, number>()
  /** Operation id by reference. */
  const jobs = new Map<string, string>()

  // Pricing sees the claimed job's terms; its reference names the operation.
  const price =
    (worker: string, rng: Random): MintPricing =>
    async (terms) => {
      const job = jobs.get(terms.ref) ?? `unknown ${terms.ref}`
      const holder = holders.get(job)

      if (holder) overlaps.push(`job ${job} claimed by ${worker} while ${holder} holds it`)

      holders.set(job, worker)
      claims.push({ worker, job, t: sim.now })
      sim.record('claim', { actor: worker, job: digest(job) })

      try {
        await runtime.scheduler.sleep(rng.pick([50, 100]))
      } finally {
        if (holders.get(job) === worker) holders.delete(job)
      }

      throw new Error('pricing unavailable')
    }

  async function fund(rng: Random) {
    const id = runtime.entropy.uuid()
    const credit = runtime.entropy.uuid()
    const owner = `0x${Buffer.from(runtime.entropy.bytes(20)).toString('hex')}`
    const cents = 1 + rng.int(10_000)
    const reference = operationRef(deployment.chainId, deployment.controller, 'deposit', id)
    jobs.set(reference, id)
    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO operations(id,owner,kind,request_key,reference,units,cents,alias,recipient,
        state,created_at,chain_id,controller,token,reviewed_route)
        VALUES ($1,$2,'deposit',$3,$4,$5,$6,'fake:checking',$2,'funded',now(),$7,$8,$9,$10)`,
        [
          id,
          owner,
          `sim-${id}`,
          reference,
          String(BigInt(cents) * 10_000n),
          cents,
          deployment.chainId,
          deployment.controller.toLowerCase(),
          deployment.token.toLowerCase(),
          JSON.stringify({
            requestedAddress: owner,
            resolvedReceiver: owner,
            blockHash: `0x${'11'.repeat(32)}`,
            expectedDisposition: 'delivered',
          }),
        ],
      )
      await postCredit(
        tx,
        { id: credit, operationId: id, cents: String(cents), alias: 'fake:checking' },
        'deposit',
      )
      await tx.query('INSERT INTO funded_obligations(operation_id,credit_id) VALUES ($1,$2)', [
        id,
        credit,
      ])
      await tx.query('INSERT INTO mint_jobs(operation_id,next_run_at) VALUES ($1,now())', [id])
    })
  }

  async function worker(name: string) {
    const rng = sim.random.workload.fork(name)
    const issue = issuance(
      db,
      deployment,
      price(name, rng),
      () => runtime.clock.now(),
      {},
      () => runtime.entropy.uuid(),
    )

    while (runtime.clock.monotonic() < horizon) {
      try {
        await issue()
      } catch (error) {
        errors.push(`${name}: ${(error as Error).message}`)
      }

      await runtime.scheduler.sleep(rng.pick([250, 500]))
    }
  }

  let summary
  let hash = ''
  let events = 0

  try {
    const main = sim.spawn('main', async () => {
      const rng = sim.random.workload.fork('setup')

      for (let i = 0; i < jobCount; i++) await fund(rng)

      const names = Array.from({ length: workers }, (_, i) => `w${i + 1}`)
      await Promise.all(names.map((name) => sim.spawn(name, () => worker(name))))
      const { rows } = await db.transaction((tx) =>
        tx.query('SELECT operation_id::text AS id,failures FROM mint_jobs ORDER BY operation_id'),
      )

      for (const row of rows) failures.set(row.id, row.failures)
    })
    main.catch((error: unknown) => errors.push(`main: ${(error as Error).message}`))
    summary = await sim.run()
    hash = sim.log.hash
    events = sim.log.count
  } finally {
    await storage.close()

    if (!options.database) await cluster.drop(database)
  }

  const counts = new Map<string, number>()

  for (const c of claims) counts.set(c.job, (counts.get(c.job) ?? 0) + 1)

  return {
    seed,
    hash,
    steps: summary.steps,
    events,
    statements: storage.statements,
    virtualMs: summary.now,
    waits: storage.waits,
    claims,
    overlaps,
    claimWaits: storage.waits.filter((w) => isClaim(w.sql)).length,
    audited:
      failures.size === jobCount && [...failures].every(([job, n]) => (counts.get(job) ?? 0) === n),
    interleaving: digest(storage.order.join(',')),
    multiWakes: storage.multiWakes,
    errors,
  }
}

/** The demonstration's properties, named; a run that breaks none of them passes. */
export const properties = {
  'each job claimed once': (run: ClaimRun) => run.overlaps.length === 0,
  'a claim never waits': (run: ClaimRun) => run.claimWaits === 0,
  'claims match mint_jobs.failures': (run: ClaimRun) => run.audited,
  'no worker error': (run: ClaimRun) => run.errors.length === 0,
} as const

/** Names of the properties `run` breaks, in a fixed order. */
export function violations(run: ClaimRun): string[] {
  return Object.entries(properties)
    .filter(([, holds]) => !holds(run))
    .map(([name]) => name)
}
