// Protected startup on a ledger the first run initialized (S8): the gates of
// server/main/protected.ts (checkServiceLedger, checkWorkers, checkedService, runCheckedReplay,
// runProtected) and the release gate of server/main/first-run.ts (settledFirstRun), under the
// simulator on the world of world.ts. One seed is one deployment's life after its handoff:
//   1. the first run, through the entry, prepares and issues one ledger; its completion meets an
//      unbacked inventory, a scanner page between its report and its owner fence, and a lost
//      acknowledgement of the record it committed, then completes;
//   2. the service ledger check, the release gate and the outer process gate meet the right
//      release, a release with one seeded field wrong, the owner login and a refusing process;
//      a service process holds the lifetime fence while another tries both fences, then loses
//      its session with a write still to come;
//   3. a later corporate deposit makes the ledger more than its contribution (the first run then
//      refuses as used), and the composition's scanner runs passes while RPC errors come and go;
//   4. every worker condition of checkWorkers is applied in turn through the service's own grants
//      (in a savepoint, in seeded order and with seeded values) and judged in both modes;
//   5. startup is refused at a seeded gate (a payment-check, database or signer failure), and at
//      admission by a stalled mint;
//   6. the settlement cut goes stale while the chain runs on; startup refuses at the sheet, and
//      the signer-off catch-up pages the cut forward until the sheet verifies (after a seeded bad
//      inventory), then meets a head that runs far ahead;
//   7. volume past the report's lists, all balanced (130 sponsor fee observations, 520 holders
//      holding nothing), then the deposit's mint is left retryable: a claim whose process died,
//      or an unknown broadcast; startup admits it, the service serves, its workers mint, and
//      readiness turns 204.
//
// Properties (`violations`):
//   - evidence: the first run records its completion only from a backed inventory, an unchanged
//     cut and once; a lost acknowledgement is found again; the proof is the chain's seed mint;
//   - authority: the service ledger check accepts only the service login with the published
//     release; the release gate accepts only this RP, release and issuer; a refusing process
//     gate reports only startup_process, before any statement or RPC, with the public refusal;
//   - fence: while one service process holds the lifetime fence, another's lifetime fence and the
//     owner upgrade fence refuse as busy; a lost session halts the holder before its next write;
//   - used: once the ledger holds more than its contribution, issue and complete refuse as used
//     and nothing is signed or broadcast;
//   - scan: during a scan pass the composition reports the last completed pass's outcome;
//   - workers: checkWorkers refuses each unhealthy condition in both modes, a retryable claim and
//     an unknown broadcast in readiness only, and accepts a quarantined failure alone;
//   - gates: startup reports its gates in order, each ok up to the refused one, which reports
//     failed and is the last; the caller receives the gate's own error (the same object); the
//     signer is never constructed while the sheet is stale or a worker unhealthy;
//   - catch-up: each budget-exhausted replay advances the settlement cut by exactly 2048 blocks
//     and reads no inventory; a bad inventory and a running head are refused; it ends verified;
//     nothing is signed or broadcast;
//   - recover: a retryable mint is admitted, served and minted once; readiness turns 204, on a
//     ledger whose observations and holders outnumber the report's bounded lists.
//
// Mutants (`mutants`, SQL rewrites at the simulated storage), each caught on every seed:
//   - blind-cut: the ledger cut is a constant, so a scan between report and record goes unseen
//     (evidence);
//   - blind-authority: the service role check answers ok for any login (authority);
//   - blind-settlement: the release gate answers settled for any release (authority);
//   - blind-session-fence: the lifetime fence takes no lock (fence);
//   - admit-stalled: checkWorkers ignores a stalled mint job (workers, gates);
//   - drop-gap-check: checkWorkers ignores settlement gaps (workers);
//   - strict-admission: admission judges like readiness (workers, recover).
import type { Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { Addresses } from 'viem/tempo'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Database } from '../../db/index.ts'
import { runFirstRun, type FirstRunPorts } from '../../deploy/runtime/first-run-lane.ts'
import { liveSheetChain, type SheetChain } from '../../deploy/runtime/sheet.ts'
import { liveSource, mintPricing } from '../../server/chain/live.ts'
import { liveChecks } from '../../server/chain/sponsorship.ts'
import { payments } from '../../server/main/composition.ts'
import { sponsorPolicy } from '../../server/main/config.ts'
import { fenceUpgrade } from '../../server/main/fence.ts'
import { settledFirstRun, type SeedProof } from '../../server/main/first-run.ts'
import type { Service } from '../../server/main/lifecycle.ts'
import {
  checkedService,
  checkServiceLedger,
  checkWorkers,
  runCheckedReplay,
  runProtected,
} from '../../server/main/protected.ts'
import { Diagnostics, type Signal } from '../../server/observability/diagnostics.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { broadcastOne, rawNetwork } from '../../server/submission/broadcast.ts'
import { issuance } from '../../server/workers/issuance.ts'
import { replayPages } from '../../server/workers/maintenance.ts'
import { keys } from '../chain/workload.ts'
import { EventLog } from '../log.ts'
import type { Random } from '../random.ts'
import { Simulator } from '../scheduler.ts'
import { servedNetwork } from '../service.ts'
import {
  p,
  releaseOf,
  rp,
  site,
  World,
  type Ledgers,
  type Process,
} from './world.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

const origin = site.ORIGIN
const policy = {
  gasLimit: 3_000_000n,
  feePerGasLimit: 2_000_000_000n,
  priorityLimit: 100n,
  perWalletDay: feeUnits(1_000_000n),
  issuerMinimumUnits: feeUnits(1n),
}
const credential = 'simulation-only-operator-credential-0001'
const validator = servedNetwork.validators[0]!.address
export const gates = [
  'startup_payment_checks',
  'startup_sheet',
  'startup_quarantine',
  'startup_admission',
  'startup_signers',
  'startup_handlers',
] as const
type Gate = (typeof gates)[number]

// ------------------------------------------------------------ worker conditions (checkWorkers)

/** Which modes refuse a condition: both, readiness only, or neither. */
type Verdict = 'both' | 'readiness' | 'neither'

interface Values {
  job: string
  chainId: number
  failures: number
  retry: number
  attempt: () => string
}

/** Each condition as the service's own grants can apply it (in a savepoint), and its verdict. */
const conditions: { name: string; verdict: Verdict; sql: (v: Values) => [string, unknown[]][] }[] =
  [
    { name: 'healthy', verdict: 'neither', sql: () => [] },
    { name: 'stalled mint', verdict: 'both', sql: (v) => [job(v.job, 'stalled', 0)] },
    // A mint still retrying after many failures is one waiting customer: startup admits it, and
    // readiness waits on issuer health until it mints.
    {
      name: 'retrying mint',
      verdict: 'readiness',
      sql: (v) => [job(v.job, 'ready', v.failures)],
    },
    {
      name: 'ineligible mint retry',
      verdict: 'both',
      sql: (v) => [
        job(v.job, 'ready', v.retry),
        ["UPDATE operations SET state='unknown' WHERE id=$1", [v.job]],
      ],
    },
    { name: 'retryable claim', verdict: 'readiness', sql: (v) => [job(v.job, 'ready', v.retry)] },
    {
      name: 'missing settlement cut',
      verdict: 'both',
      sql: () => [["DELETE FROM scan_cursors WHERE stream='settlement'", []]],
    },
    {
      name: 'settlement gap',
      verdict: 'both',
      sql: () => [[gap, []]],
    },
    {
      name: 'unverified event',
      verdict: 'both',
      sql: () => [
        [
          `INSERT INTO finalized_events
          (chain_id,emitter,tx_hash,log_index,block_number,block_hash,event_type,fields)
          SELECT chain_id,emitter,block_hash,99,block_number,block_hash,'unmatchedMint','{}'
          FROM scan_cursors WHERE stream='settlement'`,
          [],
        ],
      ],
    },
    { name: 'expired issuer', verdict: 'both', sql: (v) => attempt(v, { expired: true }) },
    {
      name: 'exhausted issuer',
      verdict: 'both',
      sql: (v) => attempt(v, { failures: v.failures }),
    },
    { name: 'stalled issuer', verdict: 'both', sql: (v) => attempt(v, { state: 'stalled' }) },
    {
      name: 'unknown broadcast',
      verdict: 'readiness',
      sql: (v) => attempt(v, { state: 'unknown' }),
    },
    {
      name: 'unbound unknown',
      verdict: 'both',
      sql: (v) => attempt(v, { state: 'unknown', bound: false }),
    },
    {
      name: 'wrong chain unknown',
      verdict: 'both',
      sql: (v) => attempt(v, { state: 'unknown', chainId: v.chainId + 1 }),
    },
    {
      name: 'quarantined failure',
      verdict: 'neither',
      sql: (v) => [job(v.job, 'stalled', v.failures), quarantine(v.job)],
    },
    {
      name: 'quarantined attempt',
      verdict: 'both',
      sql: (v) => [job(v.job, 'stalled', v.failures), quarantine(v.job), ...attempt(v, {})],
    },
  ]

const gap = 'INSERT INTO settlement_gaps SELECT id,7,network_hash FROM signed_attempts'
const job = (id: string, state: string, failures: number): [string, unknown[]] => [
  'UPDATE mint_jobs SET state=$2,failures=$3 WHERE operation_id=$1',
  [id, state, failures],
]
const quarantine = (id: string): [string, unknown[]] => [
  'INSERT INTO incompatible_funding(operation_id) VALUES($1)',
  [id],
]

function attempt(
  v: Values,
  { state = 'queued', failures = 0, expired = false, bound = true, chainId = v.chainId },
): [string, unknown[]][] {
  const id = v.attempt()
  const out: [string, unknown[]][] = [
    [
      `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,signed_bytes,
      network_hash,expires_at,state,failures) VALUES($1,$2,$3,$4,2,1,'a',$5,
      now()+$6::interval,$7,$8)`,
      [
        id,
        v.job,
        chainId,
        p.issuer.toLowerCase(),
        `0x${'7'.repeat(64)}`,
        expired ? '-1 hour' : '1 hour',
        state,
        failures,
      ],
    ],
  ]

  if (bound)
    out.push([
      'INSERT INTO issuance_attempts VALUES($1,$2,$3,$4,1)',
      [id, v.job, p.issuer.toLowerCase(), p.feeToken.toLowerCase()],
    ])

  return out
}

// ------------------------------------------------------------ mutants

const workersSql = 'NOT $4::boolean'
const sessionLock =
  /^SELECT pg_(try_advisory_lock|advisory_unlock)\(hashtextextended\(\$1,0\)\) AS ok$/
/** Every argument of the release gate, still referenced once its comparison is gone. */
const settledArgs = Array.from({ length: 9 }, (_, i) => `$${i + 1}::text`).join(',')

export const mutants = {
  'blind-authority': (sql: string) =>
    sql.replace(
      /SELECT current_user='service'[\s\S]*?AS ok FROM pg_roles/,
      'SELECT true AS ok FROM pg_roles',
    ),
  'blind-settlement': (sql: string) =>
    sql.includes('FROM first_run.claim c LEFT JOIN first_run.completion d')
      ? sql.replace(
          /SELECT c\.rp_id=\$1[\s\S]*?AS ok/,
          `SELECT concat(${settledArgs}) IS NOT NULL AS ok`,
        )
      : sql,
  'blind-cut': (sql: string) =>
    sql.startsWith("SELECT md5(concat_ws('|',") ? "SELECT 'cut' AS cut" : sql,
  'blind-session-fence': (sql: string) =>
    sessionLock.test(sql) ? 'SELECT $1::text IS NOT NULL AS ok' : sql,
  'admit-stalled': (sql: string) =>
    sql.includes(workersSql)
      ? sql.replace("(state='stalled' OR (state='ready'", "(false OR (state='ready'")
      : sql,
  'drop-gap-check': (sql: string) =>
    sql.includes(workersSql)
      ? sql.replace('AND NOT EXISTS (SELECT FROM settlement_gaps)', '')
      : sql,
  'strict-admission': (sql: string) =>
    sql.includes(workersSql)
      ? sql
          .replace('NOT $4::boolean OR', '$4::boolean IS NULL OR')
          .replace("(a.state='unknown' AND ($4 OR", "(a.state='unknown' AND (true OR")
      : sql,
} as const
export type Mutant = keyof typeof mutants
export const mutantNames = Object.keys(mutants) as Mutant[]

// ------------------------------------------------------------ the plan

export interface Plan {
  checkpoint: bigint
  /** The release field the wrong release changes, and the release gate's wrong input. */
  wrongRelease: 'seedHash' | 'seedId' | 'seedRef' | 'token'
  wrongGate: 'rp' | 'seedHash' | 'issuer'
  /** The refusing process's UID: another user's, or root's. Only the service UID may start. */
  uid: 4242 | 0
  /** RPC errors around each of the composition's scan passes. */
  scans: boolean[]
  /** Order of the worker conditions, and the values they use. */
  order: number[]
  failures: number
  retry: number
  /** The gate startup is refused at. */
  refusal: Gate
  /** Virtual ms without a scan, and the catch-up's detours. */
  staleMs: number
  badInventory: boolean
  runningHead: boolean
  /** How the deposit's mint is left retryable. */
  retryable: 'claim' | 'unknown'
}

const span = (r: Random, lo: number, hi: number) => lo + r.int(hi - lo + 1)

export function drawPlan(seed: bigint): Plan {
  const w = new Simulator({ seed, guard: false }).random.workload.fork('plan')
  const order = conditions.map((_, i) => i)

  for (let i = order.length - 1; i > 0; i--) {
    const j = w.int(i + 1)
    ;[order[i], order[j]] = [order[j]!, order[i]!]
  }

  return {
    checkpoint: BigInt(w.int(4)),
    wrongRelease: w.pick(['seedHash', 'seedId', 'seedRef', 'token'] as const),
    wrongGate: w.pick(['rp', 'seedHash', 'issuer'] as const),
    uid: w.pick([4242, 0] as const),
    scans: Array.from({ length: span(w, 3, 6) }, () => w.chance(0.5)),
    order,
    failures: span(w, 10, 20),
    retry: span(w, 1, 9),
    refusal: w.pick(gates),
    staleMs: span(w, 1_200_000, 2_400_000),
    badInventory: w.chance(0.5),
    runningHead: w.chance(0.5),
    retryable: w.pick(['claim', 'unknown'] as const),
  }
}

// ------------------------------------------------------------ the run

export interface ProtectedRun {
  seed: bigint
  plan: Plan
  mutant?: Mutant | undefined
  hash: string
  steps: number
  statements: number
  virtualMs: number
  /** Each startup attempt's gate records and outcome. */
  startups: { label: string; records: string[]; error?: string | undefined }[]
  violations: string[]
  errors: string[]
}

export interface ProtectedOptions {
  mutant?: Mutant
  log?: EventLog
}

/** An injected failure: the caller must receive exactly this object. */
class Injected extends Error {}

export async function runProtectedStartup(
  ledgers: Ledgers,
  seed: bigint,
  options: ProtectedOptions = {},
): Promise<ProtectedRun> {
  const plan = drawPlan(seed)
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  // The owner transaction of a completion (the one taking the upgrade fence) may lose its
  // commit acknowledgement.
  let ownerTx: string | undefined
  let loseOwnerAck = false
  const world = new World(sim, ledgers, {
    checkpoint: plan.checkpoint,
    rewrite: options.mutant && mutants[options.mutant],
    storage: {
      faults: {
        send: (s) => {
          if (s.sql.includes('pg_try_advisory_xact_lock')) ownerTx = s.tx

          return undefined
        },
        commitAck: (s) => loseOwnerAck && s.tx === ownerTx && s.sql === 'COMMIT',
      },
    },
  })
  const { chain, runtime } = world
  const database = await ledgers.create(`protected:${seed}:${options.mutant ?? ''}`)
  const out: string[] = []
  const v = (property: string, detail: string) => out.push(`${property}: ${detail}`)
  const errors: string[] = []
  const startups: ProtectedRun['startups'] = []
  const pause = (ms: number) => runtime.scheduler.sleep(ms)

  /** A process of the deployment; `exit` marks it done. */
  const boot = (name: string) => world.process('l', database, name, () => {})

  /** Service-login work in a short-lived process of its own. */
  async function ops2<T>(work: (service: Database) => Promise<T>) {
    const proc = boot('ops')

    try {
      return await work(proc.service)
    } finally {
      world.exit(proc)
    }
  }

  /** One entry invocation in a process of its own. */
  async function entry(
    mode: 'prepare' | 'issue' | 'complete',
    extra: (proc: Process) => Partial<FirstRunPorts> = () => ({}),
  ) {
    const proc = boot(mode)
    const result = await runFirstRun([mode], site, world.ports(proc, mode, extra(proc)))
    world.exit(proc)
    return result
  }

  /**
   * The first run, rerun as an operator would until it completes. Its completion first meets an
   * unbacked inventory, then a scanner page between its report and its owner fence, then a lost
   * acknowledgement of the record it committed; each is refused, and only the last records.
   */
  async function firstRun(): Promise<SeedProof> {
    for (const mode of ['prepare', 'issue'] as const) {
      for (let n = 0; ; n++) {
        const result = await entry(mode)

        if (result.code === 0) break

        requireThat(n < 20, `first run ${mode}: ${result.line}`)
        await pause(2_000)
      }
    }

    const unbacked = await entry('complete', (proc) => ({
      sheet: () => {
        const sheet = liveSheetChain(proc.client, proc.proc.runtime.clock)
        return {
          ...sheet,
          inventory: async (...args) => ({
            ...(await sheet.inventory(...args)),
            supply: tokenUnits(0n),
          }),
        }
      },
    }))
    const records = [await completed(world, database)]
    const drifting = await entry('complete', (proc) => ({
      ledger: async (role, work) => {
        if (role === 'service') return work({ db: proc.service, fence: proc.fence })

        // Two blocks, and a scanner page that indexes them, before the owner fence: the owner's
        // second transaction (its first checks the server).
        let owned = 0
        const owner: Database = {
          transaction: async (body) => {
            if (++owned === 2) {
              await pause(1_200)
              await replayPages(proc.service, p, liveSource(proc.client, p), runtime.entropy)
            }

            return proc.owner.transaction(body)
          },
        }
        return work({ db: owner, fence: proc.fence })
      },
    }))
    records.push(await completed(world, database))
    loseOwnerAck = true
    const lost = await entry('complete')
    loseOwnerAck = false
    records.push(await completed(world, database))
    const done = await entry('complete')

    if (unbacked.line !== 'First run refused: complete')
      v('evidence', `an unbacked inventory completed: ${unbacked.line}`)

    if (drifting.line !== 'First run refused: ledger changed after report')
      v('evidence', `a scan between report and record completed: ${drifting.line}`)

    if (lost.code !== 1) v('evidence', `a lost acknowledgement completed: ${lost.line}`)

    if (records.join() !== '0,0,1') v('evidence', `completion records ${records.join()}`)

    requireThat(done.code === 0, `first run complete: ${done.line}`)
    const proof = JSON.parse(done.line) as SeedProof
    const mints = world.issuerTransactions().filter((t) => t.status === 'success')

    if (
      proof.seedUnits !== '20000000' ||
      proof.sponsor !== p.sponsor.toLowerCase() ||
      mints.length !== 1 ||
      proof.sponsorMintHash !== mints[0]!.env.hash.toLowerCase()
    )
      v('evidence', `the proof is not the seed mint: ${done.line}`)

    return proof
  }

  const checks = (proc: Process) =>
    liveChecks(
      proc.client,
      p,
      sponsorPolicy(p, origin, policy),
      { validators: [validator], issuerMinimumUnits: policy.issuerMinimumUnits },
      proc.proc.runtime.clock,
    )
  const config = (release: ReturnType<typeof releaseOf>, issuer: Hex = keys.issuer) => ({
    rp,
    origin,
    issuer,
    sponsor: keys.sponsor,
    policy,
    admin: credential,
    release,
  })

  /**
   * One startup attempt under the lifetime fence, as runCheckedService: the gates, then `serve`
   * with the supervised service if it started. Returns the gate records and the outcome.
   */
  async function startup(
    label: string,
    release: ReturnType<typeof releaseOf>,
    inject: Inject = {},
    serve?: (service: Service, stop: AbortController) => Promise<void>,
  ) {
    const proc = boot(`start-${label}`)
    const records: string[] = []
    // A database failure is injected at the first transaction of the refused gate: armed when
    // the gate before it reports ok (sheet: from the start; payment checks have no database).
    let armed = inject.gate === 'startup_sheet'
    const diagnostics = new Watched((line) => {
      const r = JSON.parse(line) as { event: string; stage: string; outcome: string }

      if (r.event === 'service' && r.stage.startsWith('startup_'))
        records.push(`${r.stage}:${r.outcome}`)
    }, proc.proc.runtime)
    diagnostics.watch = (record) => {
      const at = gates.indexOf(record.stage as Gate)

      if (inject.failure && record.outcome === 'ok' && gates[at + 1] === inject.gate) armed = true
    }
    const db: Database = {
      transaction: (work) => {
        if (armed && inject.failure) {
          armed = false
          return Promise.reject(inject.failure)
        }

        return proc.service.transaction(work)
      },
    }
    const stop = new AbortController()
    const entry = { label, records, error: undefined as string | undefined }
    startups.push(entry)
    const sheet = liveSheetChain(proc.client, proc.proc.runtime.clock)
    let thrown: unknown
    let started = false
    await proc
      .fence(async () => {
        const service = await checkedService(
          proc.proc.runtime,
          db,
          config(release, inject.issuer),
          p,
          proc.client,
          sheet,
          () =>
            inject.gate === 'startup_payment_checks' && inject.failure
              ? Promise.reject(inject.failure)
              : checks(proc),
          stop.signal,
          { diagnostics, fee: () => null },
        )
        started = true
        await serve?.(service, stop)
      })
      .catch((error: unknown) => {
        thrown = error
      })
    // Records drain at a later step.
    await pause(10)
    world.exit(proc)
    entry.error = thrown === undefined ? undefined : (thrown as Error).message
    return { started, thrown, records }
  }

  let summary
  let hash = ''

  try {
    const main = sim.spawn('main', async () => {
      // 1. The first run.
      const proof = await firstRun()
      const release = releaseOf(proof, world.handoff)

      // 2. Authority: the service ledger check, the release gate and the process gate.
      const ops = boot('ops')
      await checkServiceLedger(ops.service, rp, release, runtime.files)
      const wrong = { ...release }

      if (plan.wrongRelease === 'token')
        wrong.web = { ...release.web, token: privateKeyToAddress(keys.sponsor) }
      else if (plan.wrongRelease === 'seedId') wrong.seedId = runtime.entropy.uuid()
      else wrong[plan.wrongRelease] = `0x${'9'.repeat(64)}` as Hex

      const refused = async (what: string, work: () => Promise<unknown>, pattern: RegExp) => {
        const error = await work().then(
          () => undefined,
          (e: unknown) => e as Error,
        )

        if (!error || !pattern.test(error.message)) v('authority', `${what} was not refused`)
      }
      await refused(
        `release with a wrong ${plan.wrongRelease}`,
        () => checkServiceLedger(ops.service, rp, wrong, runtime.files),
        /ledger mismatch/,
      )
      await refused(
        'the owner login',
        () => checkServiceLedger(ops.owner, rp, release, runtime.files),
        /authority/,
      )
      const gate = (r: string, value: Parameters<typeof settledFirstRun>[2]) =>
        ops.owner.transaction((tx) => settledFirstRun(tx, r, value))

      if ((await gate(rp, release)) !== 'completed') v('authority', 'the release gate refused')

      const wrongGate =
        plan.wrongGate === 'rp'
          ? gate('other.example.test', release)
          : plan.wrongGate === 'seedHash'
            ? gate(rp, { ...release, seedHash: `0x${'5'.repeat(64)}` })
            : gate(rp, { ...release, c: { ...release.c, issuer: p.sponsor } })
      await refused(`release gate with a wrong ${plan.wrongGate}`, () => wrongGate, /unsettled/)
      await processGate(plan, world, v)
      await fenceLoss(world, database, v)

      // 3. A later operation: the first run refuses as used; scan passes report their outcome.
      const tool = payments(
        ops.service,
        p,
        ops.client,
        { issuer: keys.issuer, sponsor: keys.sponsor },
        sponsorPolicy(p, origin, policy),
        await checks(ops),
        { runtime: ops.proc.runtime },
      )
      const deposit = await tool.ops.corporateDeposit('protected-later', '1')
      const sends = world.broadcasts.length

      for (const mode of ['issue', 'complete'] as const) {
        const result = await entry(mode)

        if (result.line !== 'First run refused: used database')
          v('used', `${mode} after a later operation: ${result.line}`)
      }

      if (world.broadcasts.length !== sends) v('used', 'the refused first run broadcast')

      const scan = tool.workers[3]!
      let last = false

      for (const failing of plan.scans) {
        chain.harm({ rpcError: failing ? 1 : 0 })
        const pass = scan()

        if (tool.progress.scanFailed !== last) v('scan', 'an in-flight pass changed the outcome')

        last = await pass.then(
          () => false,
          () => true,
        )

        if (tool.progress.scanFailed !== last) v('scan', 'a finished pass reported another outcome')
      }

      chain.heal()
      await tool.scanOnce().catch(() => false)

      // 4. Worker conditions, each in a savepoint through the service's grants.
      await ops.service.transaction(async (tx) => {
        const snapshot: Database = { transaction: (work) => work(tx) }
        const sheet = liveSheetChain(ops.client, ops.proc.runtime.clock)
        const values: Values = {
          job: deposit.id,
          chainId: p.chainId,
          failures: plan.failures,
          retry: plan.retry,
          attempt: () => runtime.entropy.uuid(),
        }

        for (const i of plan.order) {
          const c = conditions[i]!
          await tx.query('SAVEPOINT probe')

          for (const [sql, args] of c.sql(values)) await tx.query(sql, args)

          for (const mode of ['admission', 'readiness'] as const) {
            const ok = await checkWorkers(snapshot, p, sheet, mode).then(
              () => true,
              (e: unknown) => {
                if (!/worker unhealthy/.test((e as Error).message)) throw e

                return false
              },
            )
            const refuse =
              c.verdict === 'both' || (c.verdict === 'readiness' && mode === 'readiness')

            if (ok === refuse) v('workers', `${c.name} ${ok ? 'admitted' : 'refused'} in ${mode}`)
          }

          await tx.query('ROLLBACK TO SAVEPOINT probe')
        }
      })
      world.exit(ops)

      // 5. Startup refused at a seeded gate.
      const failure = new Injected('injected gate failure')
      const wrongKey = keys.holders[0]! as Hex
      const refusal = await startup('refused', release, {
        gate: plan.refusal,
        failure: plan.refusal === 'startup_signers' ? undefined : failure,
        issuer: plan.refusal === 'startup_signers' ? wrongKey : undefined,
      })
      const at = gates.indexOf(plan.refusal)
      const expected = [...gates.slice(0, at).map((g) => `${g}:ok`), `${plan.refusal}:failed`]

      if (refusal.records.join() !== expected.join())
        v('gates', `refused at ${plan.refusal}: ${refusal.records.join()}`)

      if (
        plan.refusal === 'startup_signers'
          ? !/Wrong issuer signer/.test((refusal.thrown as Error | undefined)?.message ?? '')
          : refusal.thrown !== failure
      )
        v('gates', `refused at ${plan.refusal}: the caller got another error`)

      // An unhealthy worker refuses at admission, before any signer.
      await ops2(async (svc) =>
        svc.transaction((tx) => tx.query(...job(deposit.id, 'stalled', 0))),
      )
      const unhealthy = await startup('unhealthy', release)
      const admission = [...gates.slice(0, 3).map((g) => `${g}:ok`), 'startup_admission:failed']

      if (unhealthy.records.join() !== admission.join())
        v('gates', `a stalled mint started: ${unhealthy.records.join()}`)

      await ops2(async (svc) => svc.transaction((tx) => tx.query(...job(deposit.id, 'ready', 0))))

      // 6. A stale settlement cut; startup refuses at the sheet; the catch-up pages it forward.
      await pause(plan.staleMs)
      await catchUp(plan, world, database, release, startup, v)

      // 6b. Volume past the report's lists, all balanced: more sponsor fee observations than it
      // lists (a demo's 129th sponsored payment) and more holder addresses than it shows, each
      // holding nothing. The gate decides from whole totals, so step 7 must still start.
      await ops2((svc) =>
        svc.transaction((tx) =>
          tx.query(
            `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,
            block_hash,event_type,fields) SELECT c.chain_id,$1,
            '0x'||lpad(to_hex(i+770000),64,'0'),0,c.block_number,c.block_hash,
            CASE WHEN i<=130 THEN 'fee' ELSE 'transfer' END,jsonb_build_object('from',$2::text,
              'to',CASE WHEN i<=130 THEN $3::text ELSE '0x'||lpad(to_hex(i+880000),40,'0') END,
              'amount','1')
            FROM scan_cursors c,generate_series(1,650) i
            WHERE c.stream='settlement' AND c.emitter=$4`,
            [
              p.token.toLowerCase(),
              p.sponsor.toLowerCase(),
              Addresses.feeManager.toLowerCase(),
              p.controller.toLowerCase(),
            ],
          ),
        ),
      )

      // 7. A retryable mint: admitted, served, minted once.
      await recover(plan, world, database, release, deposit.id, startup, v)
    })
    main.catch((error: unknown) => errors.push(`main: ${(error as Error).stack}`))
    summary = await sim.run({ until: 7_200_000 })
    hash = sim.log.hash
  } finally {
    await world.close()
    await ledgers.drop(database)
  }

  for (const e of errors) v('error', e)

  return {
    seed,
    plan,
    mutant: options.mutant,
    hash,
    steps: summary.steps,
    statements: world.processes.reduce((n, x) => n + x.proc.storage.statements, 0),
    virtualMs: summary.now,
    startups,
    violations: out,
    errors,
  }
}


interface Inject {
  gate?: Gate | undefined
  failure?: Error | undefined
  issuer?: Hex | undefined
}
type Startup = (
  label: string,
  release: ReturnType<typeof releaseOf>,
  inject?: Inject,
  serve?: (service: Service, stop: AbortController) => Promise<void>,
) => Promise<{ started: boolean; thrown: unknown; records: string[] }>
type Report = (property: string, detail: string) => void

/** Diagnostics that also tell the scenario of each record as it is emitted. */
class Watched extends Diagnostics {
  watch: (record: Signal) => void = () => {}

  override emit(record: Signal) {
    const sent = super.emit(record)
    this.watch(record)
    return sent
  }
}

/**
 * The outer process gate (runProtected): a refusing process is refused before any ledger or
 * chain access, reports startup_process failed and nothing else, with the public refusal.
 */
async function processGate(plan: Plan, world: World, v: Report) {
  const records: string[] = []
  const diagnostics = new Diagnostics((line) => {
    const r = JSON.parse(line) as { event: string; stage: string; outcome: string }

    if (r.event === 'service') records.push(`${r.stage}:${r.outcome}`)
  }, world.runtime)
  const getuid = process.getuid
  const before = { sent: world.sent.length, reads: world.reads.length }
  process.getuid = () => plan.uid
  let error: unknown

  try {
    await runProtected(new AbortController().signal, undefined, diagnostics, world.runtime)
  } catch (e) {
    error = e
  } finally {
    if (getuid) process.getuid = getuid
    else delete process.getuid
  }

  await world.runtime.scheduler.sleep(10)
  if (!(error instanceof Error) || !error.message.startsWith('Protected service refused'))
    v('authority', `the process gate gave ${(error as Error | undefined)?.message}`)

  if (records.join() !== 'startup_process:failed')
    v('authority', `the process gate reported ${records.join()}`)

  if (world.sent.length !== before.sent || world.reads.length !== before.reads)
    v('authority', 'the process gate reached the ledger or chain')
}

/**
 * The lifetime fence: while a service process holds it, another's lifetime fence and the owner
 * upgrade fence refuse as busy; when its session is lost the holder halts before its next write,
 * and both fences are free again.
 */
async function fenceLoss(world: World, database: string, v: Report) {
  const pause = (ms: number) => world.runtime.scheduler.sleep(ms)
  let halted = false
  const holder = world.process('l', database, 'holder', () => (halted = true))
  let held!: () => void
  const holding = new Promise<void>((resolve) => (held = resolve))
  void holder.fence(async () => {
    await holder.service.transaction((tx) =>
      tx.query('INSERT INTO admin_login_limit VALUES (true, now(), 1)'),
    )
    held()
    await pause(5_000)
    await holder.service.transaction((tx) =>
      tx.query('UPDATE admin_login_limit SET attempts=2 WHERE singleton'),
    )
  })
  await holding
  const other = world.process('l', database, 'contender', () => {})
  const busy = async (what: string, work: () => Promise<unknown>, free: boolean) => {
    const error = await work().then(
      () => undefined,
      (e: unknown) => e as Error,
    )

    if (free ? error : !error || !/ledger busy/.test(error.message))
      v('fence', `${what} ${free ? `refused: ${error?.message}` : 'passed while held'}`)
  }
  await busy('the lifetime fence', () => other.fence(async () => {}), false)
  await busy('the upgrade fence', () => other.owner.transaction(fenceUpgrade), false)
  // The loss is one scheduler step: its real I/O completes inside it.
  await new Promise<void>((resolve) =>
    world.sim.ready({
      label: `fence-loss ${holder.id}`,
      run: () => holder.proc.storage.loseFence().then(() => resolve()),
    }),
  )
  await pause(6_000)
  const { rows } = await other.service.transaction((tx) =>
    tx.query('SELECT attempts FROM admin_login_limit'),
  )

  if (!halted) v('fence', 'the holder lived on after losing its fence')

  if (rows[0]?.attempts !== 1) v('fence', 'the holder wrote after losing its fence')

  await busy('the lifetime fence after the loss', () => other.fence(async () => {}), true)
  await busy('the upgrade fence after the loss', () => other.owner.transaction(fenceUpgrade), true)
  world.exit(other)
}

/** How many completion records the ledger holds, read in a process of its own. */
async function completed(world: World, database: string) {
  const proc = world.process('l', database, 'records', () => {})

  try {
    const { rows } = await proc.proc.storage.db.transaction((tx) =>
      tx.query('SELECT count(*)::int AS n FROM first_run.completion'),
    )
    return rows[0]!.n as number
  } finally {
    world.exit(proc)
  }
}

/** The ledger's settlement cut (block number). */
async function cut(db: Database) {
  const { rows } = await db.transaction((tx) =>
    tx.query("SELECT block_number::text AS n FROM scan_cursors WHERE stream='settlement'"),
  )
  return BigInt(rows[0]!.n)
}

const signatures = (world: World) =>
  world.sent.filter((s) => s.sql.startsWith('INSERT INTO signed_attempts')).length

/** A stale cut refuses startup at the sheet; the signer-off catch-up pages it forward. */
async function catchUp(
  plan: Plan,
  world: World,
  database: string,
  release: ReturnType<typeof releaseOf>,
  startup: Startup,
  v: Report,
) {
  const ops = world.process('l', database, 'catch-up', () => {})
  const sheet = liveSheetChain(ops.client, ops.proc.runtime.clock)

  for (const mode of ['admission', 'readiness'] as const) {
    const error = await checkWorkers(ops.service, p, sheet, mode).then(
      () => undefined,
      (e: unknown) => e as Error,
    )

    if (!error || !/stale settlement/.test(error.message))
      v('gates', `a stale cut passed ${mode}: ${error?.message}`)
  }

  const stale = await startup('stale', release)
  const expected = ['startup_payment_checks:ok', 'startup_sheet:failed']

  if (stale.records.join() !== expected.join() || !/stale settlement/.test(String(stale.thrown)))
    v('gates', `a stale cut started: ${stale.records.join()}`)

  const signed = signatures(world)
  const sends = world.broadcasts.length
  let reads = 0
  const counted: SheetChain = {
    ...sheet,
    inventory: async (...args) => {
      reads++
      return sheet.inventory(...args)
    },
  }
  const source = liveSource(ops.client, p)
  const entropy = ops.proc.runtime.entropy
  const wrong: SheetChain = {
    ...counted,
    inventory: async (...args) => ({
      ...(await counted.inventory(...args)),
      supply: tokenUnits(0n),
    }),
  }
  // The bad inventory stands until a replay reaches the target and is refused for it.
  let bad = plan.badInventory
  let verified = false

  for (let n = 0; n < 64 && !verified; n++) {
    const from = await cut(ops.service)
    const before = reads
    const useBad = bad
    const result = await runCheckedReplay(
      ops.service,
      p,
      source,
      release,
      useBad ? wrong : counted,
      entropy,
    ).then(
      (r) => r,
      (e: unknown) => e as Error,
    )

    if (result instanceof Error) {
      if (useBad && /unreconciled backing/.test(result.message)) {
        bad = false
        continue
      }

      v('catch-up', `the replay failed: ${result.message}`)
      break
    }

    const to = await cut(ops.service)

    if (result === 'verified') {
      verified = true

      if (useBad) v('catch-up', 'a bad inventory verified')
    } else if (to - from !== 2_048n) v('catch-up', `a page budget advanced ${to - from} blocks`)
    else if (reads !== before) v('catch-up', 'a budget-exhausted replay read the inventory')
  }

  if (!verified) v('catch-up', 'the catch-up never verified')

  // At the target, a head that runs far ahead of anything the chain reaches during the replay:
  // the replay pages to the real head, then finds no progress toward it.
  if (plan.runningHead) {
    let sampled = false
    const ahead = {
      ...source,
      head: async () => {
        const head = await source.head()

        if (sampled) return head

        sampled = true
        return head + 10_000n
      },
    }
    const ran = await runCheckedReplay(ops.service, p, ahead, release, counted, entropy).then(
      (r) => r,
      (e: unknown) => e as Error,
    )

    if (!(ran instanceof Error) || !/no progress/.test(ran.message))
      v('catch-up', `a head running ahead gave ${String(ran)}`)
  }

  if (world.broadcasts.length !== sends || signatures(world) !== signed)
    v('catch-up', 'the catch-up signed or broadcast')

  world.exit(ops)
}

/** A retryable mint is admitted, served and minted once; readiness turns 204. */
async function recover(
  plan: Plan,
  world: World,
  database: string,
  release: ReturnType<typeof releaseOf>,
  depositId: string,
  startup: Startup,
  v: Report,
) {
  const pause = (ms: number) => world.runtime.scheduler.sleep(ms)
  const proc = world.process('l', database, 'worker', () => {})
  const runtime = proc.proc.runtime
  const price =
    plan.retryable === 'claim'
      ? // The claim commits, then the worker's process dies before pricing returns.
        async () => {
          world.kill(proc)
          return new Promise<never>(() => {})
        }
      : mintPricing(proc.client, p, keys.issuer, runtime.clock)
  const issue = issuance(
    proc.service,
    p,
    price,
    () => Math.floor(runtime.clock.now() / 1000),
    {},
    () => runtime.entropy.uuid(),
  )

  if (plan.retryable === 'claim') {
    void issue(depositId)
    await pause(61_000)
  } else {
    // The mint is signed and sent, and the reply is lost: its attempt is unknown.
    await issue(depositId)
    const writer = outbox(proc.service, p, liveSource(proc.client, p), {}, () =>
      runtime.entropy.uuid(),
    )
    const { rows } = await proc.service.transaction((tx) =>
      tx.query('SELECT id FROM signed_attempts WHERE operation_id=$1', [depositId]),
    )
    world.lose = () => true
    await broadcastOne(
      { ...writer, network: rawNetwork(proc.client, p.chainId) },
      rows[0]!.id,
    ).catch(() => {})
    world.lose = undefined
    world.exit(proc)
  }

  const checked = world.process('l', database, 'probe', () => {})
  const sheet = liveSheetChain(checked.client, checked.proc.runtime.clock)
  const modes = await Promise.all(
    (['admission', 'readiness'] as const).map((mode) =>
      checkWorkers(checked.service, p, sheet, mode).then(
        () => true,
        () => false,
      ),
    ),
  )
  world.exit(checked)

  if (modes.join() !== 'true,false')
    v('recover', `a retryable ${plan.retryable} was judged ${modes.join()}`)

  let ready = false
  const started = await startup('recover', release, {}, async (service, stop) => {
    const running = service.run()

    for (let n = 0; n < 180 && !ready; n++) {
      await pause(1_000)
      ready = (await service.fetch(new Request('http://localhost/health/ready'))).status === 204
    }

    stop.abort()
    await running
  })

  if (started.records.join() !== gates.map((g) => `${g}:ok`).join())
    v('recover', `a retryable ${plan.retryable} was not admitted: ${started.records.join()}`)

  if (!ready) v('recover', 'readiness never turned 204')

  const minted = world.issuerTransactions().filter((t) => t.status === 'success')
  const state = await (async () => {
    const check = world.process('l', database, 'check', () => {})
    const { rows } = await check.service.transaction((tx) =>
      tx.query('SELECT state FROM operations WHERE id=$1', [depositId]),
    )
    world.exit(check)
    return rows[0]?.state
  })()

  if (state !== 'finalized') v('recover', `the deposit ended ${state}`)

  if (minted.length !== 2) v('recover', `${minted.length} successful issuer mints`)
}
