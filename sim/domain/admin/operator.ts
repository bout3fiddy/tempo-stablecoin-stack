// The operator's view under the simulator (S8a-2): the whole service runs as in
// S2 (sim/service.ts), a wallet acts through the real wallet code, and an operator signs in and
// reads the backing report, its HTML, the bank source pages, the holder directory and holder
// drilldowns over HTTP. Every figure the operator is shown is judged against an independent
// computation: the client's own schedule of commands with the blocks the simulated chain put them
// in, the chain's state at the report's pin, and the raw ledger rows read through the statement
// scheduler. Three phases, each its own run of a seed:
//
//   schedule  A generated schedule of deposits, transfers (to an external wallet or the treasury),
//             redemptions whose payout an operator holds, and releases of those holds. After every
//             step the report must equal the model at the report's own pin: cash, supply, funded,
//             unpaid, post-pin debits, fees, external liability, each holder, a zero difference.
//   sources   Long bank history (balanced clones of the wallet's own deposit legs, settled and
//             open; redemptions that expired with no legs; sponsor fee observations) beyond the
//             report's 512 sources and 128 observations, plus an older redemption whose payout is
//             held. The report lists exactly the first 512 sources in its documented order, with
//             exact totals over all of them; pages after the cut reach the oldest, each source
//             once, and stay fixed when newer sources arrive; the HTML says what was cut short.
//   holders   One external wallet pays hundreds of holders on the chain, a few twice and a few at
//             virtual addresses; idle credentials and some registered holders are added. The
//             report lists required accounts, then registered holders, then the rest, at most
//             512, and never an idle credential; the directory lists every holder once, in
//             address order, with the chain's balance at the pin, one bounded read per page at the
//             pin's hash, and pinned pages stay fixed after later blocks; drilldowns page both
//             lists with totals over all history; a failed chain read, a holder's own failed read
//             and concurrent reads beyond the limit are explicit, with no invented figure.
//
// Every phase also checks the operator realm: no admin path answers without the operator's own
// session, and malformed or extra cursors are refused, never reinterpreted.
//
// Two harness controls, neither in the service: an operator hold on a payout (`hold`), a trigger
// that marks a held redemption's payout stalled the moment its burn settles, as the payout worker
// itself marks a payout it must not retry (payout_retries); and SQL clones of the run's own rows,
// as the example tests these properties replace cloned rows to reach the list limits.
import { developmentReact } from './renderer.ts'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo, VirtualAddress } from 'ox/tempo'
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../../chain/protocol.ts'
import { roleName } from '../../../web/admin/Backing.tsx'
import { decimal, percent } from '../../../web/admin/format.ts'
import { deployment as webDeployment } from '../../../web/deployment.ts'
import { request } from '../../../web/http.ts'
import { payments as walletApi, type Operation } from '../../../web/payments/api.ts'
import { review, signReviewed } from '../../../web/payments/review.ts'
import type { Terms } from '../../../web/payments/terms.ts'
import { openWallet } from '../../../web/wallet/session.ts'
import { RpcFailure, type SimulatedChain } from '../../chain/chain.ts'
import { gasModel } from '../../chain/model.ts'
import { accounts, demousd, network } from '../../chain/workload.ts'
import { EventLog } from '../../log.ts'
import type { Random } from '../../random.ts'
import { defaultEpoch } from '../../runtime.ts'
import {
  credential,
  dollars,
  origin,
  p,
  runService,
  sponsorFloat,
  treasury,
  unitsPerCent,
  type JourneyWorld,
} from '../../service.ts'
import type { Cluster } from '../../storage.ts'
import { tokenUnits } from '../../../shared/units.ts'

export const phases = ['schedule', 'sources', 'holders'] as const
export type Phase = (typeof phases)[number]

/** The report's bounded lists and page sizes (server/admin/snapshot.ts, ledger.ts). */
export const limits = { sources: 512, observations: 128, holders: 512, sourcePage: 100 }
export const directoryPage = 100
export const drilldownPage = 50
const maxHolderReads = 2

const sponsor = p.sponsor.toLowerCase() as Address
const guard = Addresses.receivePolicyGuard.toLowerCase() as Address
const feeManager = Addresses.feeManager.toLowerCase() as Address
const zero = '0x0000000000000000000000000000000000000000'
const required = [treasury, sponsor, guard, feeManager] as Address[]
const lower = (a: string) => a.toLowerCase() as Address
const execute = promisify(execFile)
const big = (v: string | number | bigint | null | undefined) => BigInt(v ?? 0)

// ------------------------------------------------------------------------------ mutants

// MUTANTS of the operator report, for showing that the properties fail. Nothing here reaches the
// app: each rewrites the service's own SQL as the simulated storage sends it, as
// sim/workload/mutants.ts does, so the service code runs unmodified.
const cashTotal = 'coalesce(sum(c.delta_cents),0)::text AS cash'
const sourceOrder = 'ORDER BY s."orderFlag",s."orderRank",s."orderMicros" DESC,s.id'
const sourceKeyset = '>($2::int,$3::int,-$4::bigint,$5::uuid)'
const holderOrder = 'ORDER BY (h.wallet=ANY($4)) DESC,registered DESC,h.wallet'
const eventKeyset = 'AND (e.block_number,e.log_index)<($5::bigint,$6::int)'

export const adminMutants = {
  /** The cash total counts only credits: payouts never reduce posted cash. */
  'cash-credits-only': (sql: string) =>
    sql.replace(
      cashTotal,
      'coalesce(sum(c.delta_cents) FILTER (WHERE c.delta_cents>0),0)::text AS cash',
    ),
  /** Sources list newest first: an open or unpaid source loses its place ahead of settled ones. */
  'source-newest-first': (sql: string) =>
    sql.replaceAll(sourceOrder, 'ORDER BY s."orderMicros" DESC,s.id'),
  /** Each source page starts at the cursor's own row: the last source of a page shows again. */
  'source-page-repeat': (sql: string) => sql.replace(sourceKeyset, sourceKeyset.replace('>', '>=')),
  /** The report's holder list ignores registration: active wallets can fall past the cut. */
  'holders-unregistered-order': (sql: string) =>
    sql.replace(holderOrder, 'ORDER BY (h.wallet=ANY($4)) DESC,h.wallet'),
  /** Directory pages read holders past their pin: a pinned page shifts when later blocks land. */
  'directory-unpinned': (sql: string) =>
    sql.includes('listed AS') ? sql.replace('block_number<=$2', 'block_number<=$2+1000000') : sql,
  /** A drilldown's older page resumes after the cursor's block: same-block movements vanish. */
  'drilldown-skips-block': (sql: string) =>
    sql.replace(
      eventKeyset,
      'AND e.block_number<=$5::bigint AND ($6::int=2147483647 OR e.block_number<$5::bigint)',
    ),
} as const
export type AdminMutant = keyof typeof adminMutants
export const adminMutantNames = Object.keys(adminMutants) as AdminMutant[]

/** The phase each mutant breaks. */
export const mutantPhase: Record<AdminMutant, Phase> = {
  'cash-credits-only': 'schedule',
  'source-newest-first': 'sources',
  'source-page-repeat': 'sources',
  'holders-unregistered-order': 'holders',
  'directory-unpinned': 'holders',
  'drilldown-skips-block': 'holders',
}

// ------------------------------------------------------------------------------ run

export interface OperatorOptions {
  log?: EventLog
  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string
  mutant?: AdminMutant
  /** End the journey at the first violation: enough for a mutant's witness, and cheaper. */
  first?: boolean
}

export interface OperatorRun {
  seed: bigint
  phase: Phase
  hash: string
  statements: number
  rpcs: number
  virtualMs: number
  /** What the seed's plan was and which hazards it reached. */
  plan: Record<string, unknown>
  exercise: Record<string, number | boolean>
  violations: string[]
}

/** Operator holds (harness control): a held redemption's payout is stalled when its burn settles. */
const holdTrigger = `CREATE TABLE sim_held_payouts (operation_id uuid PRIMARY KEY);
CREATE FUNCTION sim_hold_payout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM sim_held_payouts WHERE operation_id=NEW.operation_id) THEN
    INSERT INTO payout_retries(operation_id,failures,due,stalled)
    VALUES (NEW.operation_id,10,now(),true);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sim_hold_payout AFTER INSERT ON burn_payables
  FOR EACH ROW EXECUTE FUNCTION sim_hold_payout();`

async function alter(cluster: Cluster, database: string, ddl: string) {
  const client = new pg.Client({ connectionString: cluster.connectionString(database) })
  await client.connect()

  try {
    await client.query(ddl)
  } finally {
    await client.end()
  }
}

/** The exact command that replays one run. */
export const replayCommand = (phase: Phase, seed: bigint | string, mutant?: AdminMutant) =>
  `node --import tsx sim/domain/admin/replay.ts --phase ${phase} --seed ${seed}` +
  (mutant ? ` --mutant ${mutant}` : '')

/**
 * One run of `seed` in a child process that loads the production renderer (production.ts), for
 * a caller whose process already loaded React's development build. Runs are deterministic, so the
 * child's run is this process's run; it uses its own template and database on the same server.
 */
async function inChild(cluster: Cluster, phase: Phase, seed: bigint, options: OperatorOptions) {
  const args = ['--import', 'tsx', fileURLToPath(new URL('./replay.ts', import.meta.url))]
  args.push('--phase', phase, '--seed', String(seed), '--json')
  args.push(
    ...(options.mutant ? ['--mutant', options.mutant] : []),
    ...(options.first ? ['--first'] : []),
    ...(cluster.vacuum ? ['--vacuum'] : []),
  )
  const { stdout } = await execute(process.execPath, args, {
    env: { ...process.env, NODE_ENV: 'production', SIM_DATABASE_URL: cluster.url },
    maxBuffer: 1 << 24,
  }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }))
  const line = stdout.split('\n').find((l) => l.startsWith('{'))

  if (!line) throw new Error(`the production child run of ${phase} seed ${seed} printed nothing`)

  const parsed = JSON.parse(line) as Omit<OperatorRun, 'seed'> & { seed: string }
  return { ...parsed, seed: BigInt(parsed.seed) }
}

export async function runOperator(
  cluster: Cluster,
  phase: Phase,
  seed: bigint,
  options: OperatorOptions = {},
): Promise<OperatorRun> {
  if (developmentReact()) return inChild(cluster, phase, seed, options)

  const database = options.database ?? (await cluster.create())
  const rewrite = options.mutant && adminMutants[options.mutant]
  const out: string[] = []
  const plan: Record<string, unknown> = {}
  const exercise: Record<string, number | boolean> = {}

  try {
    await alter(cluster, database, holdTrigger)
    const run = await runService(cluster, seed, {
      log: options.log ?? new EventLog(),
      database,
      limitMs: 3_000_000,
      ...(rewrite && { rewrite }),
      journey: async (world) => {
        const ctx = await open(world, out, options.first ?? false)

        if (phase === 'schedule') await schedule(ctx, plan, exercise)
        else if (phase === 'sources') await sources(ctx, plan, exercise)
        else await holders(ctx, plan, exercise)
      },
    })
    return {
      seed,
      phase,
      hash: run.hash,
      statements: run.statements,
      rpcs: run.rpcs,
      virtualMs: run.virtualMs,
      plan,
      exercise,
      violations: [
        ...run.trips.map((t) => `the C2 guard tripped: ${t.what}`),
        ...run.errors,
        ...out,
      ],
    }
  } finally {
    if (!options.database) await cluster.drop(database)
  }
}

/** Whether every property held. */
export const holds = (run: OperatorRun) => !run.violations.length

// ------------------------------------------------------------------------------ the operator

interface Context {
  world: JourneyWorld
  chain: SimulatedChain
  random: Random
  owner: Address
  api: ReturnType<typeof walletApi>
  manifest: ReturnType<typeof webDeployment>
  wallet: Awaited<ReturnType<typeof openWallet>>
  /** The operator's session cookie. */
  admin: string
  fail(property: string, detail: string): void
  get(path: string, cookie?: string): Promise<{ status: number; text: string }>
  report(): Promise<Report>
  sql<T = Record<string, unknown>>(text: string, args?: unknown[]): Promise<T[]>
  /** Waits until the settlement checkpoint reaches `block`. */
  indexed(block: bigint): Promise<void>
  /** The settlement checkpoint: the pin a report reads now. */
  checkpoint(): Promise<{ number: string; hash: Hex }>
}

type Report = Record<string, unknown> & {
  state: string
  pin: { number: string; hash: Hex } | null
}

async function open(world: JourneyWorld, out: string[], first: boolean): Promise<Context> {
  const { sim, chain } = world
  await world.until('readiness', async () =>
    (await fetch('/health/ready')).status === 204 ? true : undefined,
  )
  const wallet = await openWallet('register')
  const owner = lower(wallet.address)
  const manifest = webDeployment(await request('/api/deployment'))
  const api = walletApi({ owner: wallet.address, deployment: manifest })
  const fail = (property: string, detail: string) => {
    if (out.length < 40) out.push(`${property}: ${detail}`)

    if (first) throw new Error('stopped at the first violation')
  }
  const get = async (path: string, cookie?: string) => {
    const res = await world.send(
      new Request(new URL(path, origin), { headers: cookie ? { cookie } : {} }),
    )
    return { status: res.status, text: await res.text() }
  }
  const sql = async <T>(text: string, args: unknown[] = []) =>
    (await world.db.transaction((tx) => tx.query(text, args))).rows as T[]

  // The operator signs in with the credential, on the operator's own browser: no wallet cookie.
  const login = await world.send(
    new Request(new URL('/api/operator/session', origin), {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ credential }),
    }),
  )
  const admin = login.headers.get('set-cookie')?.split(';')[0] ?? ''

  if (login.status !== 204 || !admin.startsWith('__Host-demousd-admin='))
    fail('operator signs in', `status ${login.status}`)

  const ctx: Context = {
    world,
    chain,
    random: sim.random.workload.fork('admin'),
    owner,
    api,
    manifest,
    wallet,
    admin,
    fail,
    get,
    sql,
    async report() {
      const r = await get('/api/admin/backing', admin)

      if (r.status !== 200) fail('report answers', `GET /api/admin/backing ${r.status}`)

      return JSON.parse(r.text) as Report
    },
    async checkpoint() {
      const [row] = await sql<{ number: string; hash: Hex }>(
        `SELECT block_number::text AS number,block_hash AS hash FROM scan_cursors
        WHERE stream='settlement'`,
      )
      return row!
    },
    async indexed(block) {
      for (let i = 0; i < 600; i++) {
        const [row] = await sql<{ n: string }>(
          `SELECT block_number::text AS n FROM scan_cursors WHERE stream='settlement'`,
        )

        if (row && BigInt(row.n) >= block) return

        await world.sleep(500)
      }

      throw new Error(`the settlement checkpoint never reached block ${block}`)
    },
  }
  await realm(ctx)
  return ctx
}

/** Operator views and APIs require an operator session when demo is off. */
async function realm(ctx: Context) {
  const { random, owner } = ctx
  const forged = `__Host-demousd-admin=${Buffer.from(random.bytes(32)).toString('base64url')}`
  const paths = [
    ['/admin', 401],
    ['/admin/report', 401],
    [`/admin/holders/${owner}`, 401],
    ['/api/admin/backing', 401],
    [`/api/admin/holders/${owner}`, 401],
  ] as const

  for (const [path, expected] of paths) {
    for (const [who, status] of [
      ['no session', (await ctx.get(path)).status],
      ['a forged session', (await ctx.get(path, forged)).status],
      ['the wallet session', (await fetch(path)).status],
    ] as const)
      if (status !== expected) ctx.fail('operator realm', `${path} with ${who}: ${status}`)
  }
}

// ------------------------------------------------------------------------------ chain facts

const tokenEvents = (logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[]) =>
  logs.flatMap((l) => {
    if (lower(l.address) !== demousd) return []

    try {
      const e = decodeEventLog({ abi: Abis.tip20, topics: l.topics as never, data: l.data })
      return [e]
    } catch {
      return []
    }
  })

/** The block of the issuer's successful mint for `ref`. */
function mintBlock(chain: SimulatedChain, ref: Hex) {
  for (const b of chain.inspect.blocks())
    for (const t of b.txs) {
      if (lower(t.env.from) !== accounts.issuer || t.status !== 'success') continue

      const { args } = decodeFunctionData({ abi: controllerAbi, data: t.env.calls[0]!.data! })

      if ((args![0] as Hex).toLowerCase() === ref.toLowerCase()) return b.number
    }

  return undefined
}

/** The wallet's included transactions, oldest first, with each one's sponsor fee. */
function walletTxs(chain: SimulatedChain, owner: Address) {
  return chain.inspect
    .blocks()
    .flatMap((b) => b.txs)
    .filter((t) => lower(t.env.from) === owner)
    .map((t) => {
      let fee = 0n

      for (const e of tokenEvents(t.logs))
        if (
          e.eventName === 'Transfer' &&
          lower(e.args.from as string) === sponsor &&
          lower(e.args.to as string) === feeManager
        )
          fee += e.args.amount as bigint

      return { block: t.block.number, status: t.status, fee, hash: t.env.hash }
    })
}

// ------------------------------------------------------------------------------ wallet steps

async function signed(ctx: Context, terms: Terms) {
  const { api, wallet, manifest } = ctx
  const op = await api.create(terms, ctx.world.key())
  const instruction = { id: op.id, owner: wallet.address, terms }
  await signReviewed(
    review(op.quote, instruction, manifest).key,
    async () => (await api.get(op.id)).quote,
    instruction,
    manifest,
    wallet,
    (raw, quoteId) => api.signature(op.id, raw, quoteId),
  )
  return op
}

async function until<T>(ctx: Context, what: string, attempt: () => Promise<T | undefined>) {
  return ctx.world.until(what, attempt)
}

async function deposit(ctx: Context, cents: number, early?: () => Promise<void>) {
  const op = await ctx.api.create(
    { kind: 'deposit', amount: dollars(cents), alias: 'fake:checking' },
    ctx.world.key(),
  )
  await early?.()
  await until(ctx, 'deposit finality', async () =>
    (await ctx.api.get(op.id)).receipt ? true : undefined,
  )
  const block = mintBlock(ctx.chain, await reference(ctx, op))

  if (block === undefined) throw new Error(`deposit ${op.id} has no mint on the chain`)

  return { op, block }
}

/** The operation's reference, from the ledger (the wallet's view does not carry it). */
async function reference(ctx: Context, op: Operation): Promise<Hex> {
  const [row] = await ctx.sql<{ reference: Hex }>('SELECT reference FROM operations WHERE id=$1', [
    op.id,
  ])
  return row!.reference
}

async function transfer(ctx: Context, units: bigint, to: Address, early?: () => Promise<void>) {
  const before = walletTxs(ctx.chain, ctx.owner).length
  const op = await signed(ctx, {
    kind: 'transfer',
    amount: formatUnits6(units),
    recipient: getAddress(to),
  })
  await early?.()
  await until(ctx, 'transfer finality', async () =>
    (await ctx.api.get(op.id)).receipt ? true : undefined,
  )
  const tx = walletTxs(ctx.chain, ctx.owner)[before]!
  return { op, block: tx.block, fee: tx.fee }
}

/** A redemption whose payout the operator holds until `release`. */
async function heldRedemption(ctx: Context, cents: number, early?: () => Promise<void>) {
  const before = walletTxs(ctx.chain, ctx.owner).length
  const terms = {
    kind: 'redemption',
    amount: dollars(cents),
    alias: 'fake:savings',
  } as const
  const { api, wallet, manifest } = ctx
  const op = await api.create(terms, ctx.world.key())
  await ctx.sql('INSERT INTO sim_held_payouts VALUES ($1)', [op.id])
  const instruction = { id: op.id, owner: wallet.address, terms }
  await signReviewed(
    review(op.quote, instruction, manifest).key,
    async () => (await api.get(op.id)).quote,
    instruction,
    manifest,
    wallet,
    (raw, quoteId) => api.signature(op.id, raw, quoteId),
  )
  await early?.()
  await until(ctx, 'burn', async () => {
    const state = (await api.get(op.id)).state
    return state === 'burned' || state === 'finalized' ? true : undefined
  })
  const tx = walletTxs(ctx.chain, ctx.owner)[before]!
  return { op, block: tx.block, fee: tx.fee }
}

async function release(ctx: Context, id: string) {
  await ctx.sql('DELETE FROM sim_held_payouts WHERE operation_id=$1', [id])
  await ctx.sql('DELETE FROM payout_retries WHERE operation_id=$1', [id])
  await until(ctx, 'payout', async () => {
    const paid = (await request(`/api/redemptions/${id}`, { wallet: ctx.wallet.address })) as {
      payout?: string
    }
    return paid.payout === 'paid' ? true : undefined
  })
}

const formatUnits6 = (units: bigint) => {
  const whole = units / 1_000_000n
  const fraction = (units % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : `${whole}`
}

// ------------------------------------------------------------------------------ schedule

interface Effect {
  block: bigint
}

/**
 * The model of the old generated-ledger-schedule property, now over the whole service: each
 * command's intended effect, placed at the block the chain included it in.
 */
async function schedule(
  ctx: Context,
  plan: Record<string, unknown>,
  exercise: Record<string, number | boolean>,
) {
  const { random, chain, owner } = ctx
  const external = lower(`0x${Buffer.from(random.bytes(20)).toString('hex')}`)
  const seedCents = BigInt(Number(sponsorFloat) * 100)
  const seedBlock = chain.inspect
    .blocks()
    .find((b) =>
      b.txs.some((t) => lower(t.env.from) === accounts.issuer && t.status === 'success'),
    )!.number
  const mints: (Effect & { cents: bigint; who: 'owner' | 'sponsor' })[] = [
    { block: seedBlock, cents: seedCents, who: 'sponsor' },
  ]
  const deposits: (Effect & { cents: bigint })[] = []
  const sends: (Effect & { units: bigint; to: 'external' | 'treasury'; fee: bigint })[] = []
  const burns: (Effect & { id: string; cents: bigint; fee: bigint; paid: boolean })[] = []
  const commands: string[] = []
  const steps = 4 + random.int(4)
  let last = seedBlock

  // The wallet's spendable units at the latest block (all earlier effects are final).
  const spendable = () =>
    mints.filter((m) => m.who === 'owner').reduce((n, m) => n + m.cents * unitsPerCent, 0n) -
    sends.reduce((n, s) => n + s.units, 0n) -
    burns.reduce((n, b) => n + b.cents * unitsPerCent, 0n)

  /** Judges one report against the model at the report's own pin, once every block is known. */
  function judge(r: Report, where: string) {
    if (r.state !== 'available') return ctx.fail('report after every step', `${where}: ${r.state}`)

    const pin = BigInt(r.pin!.number)
    where = `${where} at block ${pin}`
    const at = (e: Effect) => e.block <= pin
    const units = (xs: { cents: bigint }[]) => xs.reduce((n, x) => n + x.cents * unitsPerCent, 0n)
    const sum = (xs: { units: bigint }[]) => xs.reduce((n, s) => n + s.units, 0n)
    const supply = units(mints.filter(at)) - units(burns.filter(at))
    const fees = [...sends, ...burns].filter(at).reduce((n, s) => n + s.fee, 0n)
    const expected: Record<string, bigint> = {
      cashCents:
        seedCents +
        deposits.reduce((n, d) => n + d.cents, 0n) -
        burns.filter((b) => b.paid).reduce((n, b) => n + b.cents, 0n),
      supplyUnits: supply,
      fundedCents: deposits.filter((d) => !at(d)).reduce((n, d) => n + d.cents, 0n),
      unpaidCents: burns.filter((b) => at(b) && !b.paid).reduce((n, b) => n + b.cents, 0n),
      postPinDebitCents: burns.filter((b) => !at(b) && b.paid).reduce((n, b) => n + b.cents, 0n),
      feeUnits: fees,
      differenceUnits: 0n,
      unattributedUnits: 0n,
    }
    const holding: Record<string, bigint> = {
      [owner]:
        units(mints.filter((m) => at(m) && m.who === 'owner')) -
        sum(sends.filter(at)) -
        units(burns.filter(at)),
      [external]: sum(sends.filter((s) => at(s) && s.to === 'external')),
      [treasury]: sum(sends.filter((s) => at(s) && s.to === 'treasury')),
      [sponsor]: seedCents * unitsPerCent - fees,
      [feeManager]: fees,
    }
    expected.externalLiabilityUnits = supply - holding[sponsor]! - holding[treasury]!
    const lp = r.lp as { shares: string; totalShares: string }
    const pool = chain.inspect.world(pin).pool(demousd, p.feeToken.toLowerCase() as Address)

    // The simulated fee manager models no treasury liquidity: shares are zero, the pool's supply.
    if (lp.shares !== '0' || big(lp.totalShares) !== (pool?.lpSupply ?? 0n))
      ctx.fail('report equals the model', `${where}: lp ${JSON.stringify(lp)}`)

    for (const [field, value] of Object.entries(expected))
      if (big(r[field] as string) !== value)
        ctx.fail('report equals the model', `${where}: ${field} ${r[field]}, model ${value}`)

    const listed = new Map(
      (r.holdings as { wallet: string; units: string }[]).map((h) => [
        lower(h.wallet),
        BigInt(h.units),
      ]),
    )

    for (const [w, n] of Object.entries(holding)) {
      if (n === 0n && !listed.has(w as Address)) continue

      if (listed.get(w as Address) !== n)
        ctx.fail(
          'report equals the model',
          `${where}: ${w} holds ${listed.get(w as Address)}, model ${n}`,
        )
    }

    for (const [w, n] of listed)
      if (!(w in holding) && n !== 0n)
        ctx.fail('report equals the model', `${where}: unexpected holder ${w} with ${n}`)

    // The model is the harness's own: the chain at the pin must agree with it, or the harness is
    // wrong, not the service.
    const world = chain.inspect.world(pin)

    if (world.totalSupply(demousd) !== supply)
      ctx.fail(
        'harness model',
        `${where}: chain supply ${world.totalSupply(demousd)}, model ${supply}`,
      )

    for (const [w, n] of Object.entries(holding))
      if (world.balance(demousd, w as Address) !== n)
        ctx.fail(
          'harness model',
          `${where}: chain has ${w} at ${world.balance(demousd, w as Address)}`,
        )
  }

  let funds = 0

  for (let i = 0; i < steps; i++) {
    const balance = spendable()
    const held = burns.filter((b) => !b.paid)
    // At most four deposits: the wallet may open five a minute.
    const available = funds < 4 ? ['fund'] : []

    if (balance >= unitsPerCent) available.push('send', 'burn')

    if (held.length) available.push('pay')

    if (!available.length) break

    const command = i === 0 ? 'fund' : random.pick(available)
    commands.push(command)
    // Some reads are taken as soon as the wallet's request is acknowledged, before its effect is
    // final: the model then places the effect at or after the report's pin, as the chain did.
    const reads: [Report, string][] = []
    const early = random.chance(0.5)
      ? async () => {
          reads.push([await ctx.report(), `step ${i} (${command}, early)`])
        }
      : undefined
    const most = (n: bigint) => 1n + BigInt(random.int(Math.min(10_000, Number(n / 2n) || 1)))

    if (command === 'fund') {
      funds++
      const cents = BigInt(100 + random.int(4_901))
      // The credit posts with the create, before its mint lands.
      const credit = { block: 1n << 62n, cents }
      const minted = { block: 1n << 62n, cents, who: 'owner' as const }
      deposits.push(credit)
      mints.push(minted)
      const { block } = await deposit(ctx, Number(cents), early)
      credit.block = minted.block = block
      last = block
    } else if (command === 'send') {
      const cents = most(balance / unitsPerCent)
      const amount = cents * unitsPerCent - BigInt(random.int(10_000))
      const to = random.chance(0.5) ? 'external' : 'treasury'
      const { block, fee } = await transfer(
        ctx,
        amount,
        to === 'external' ? external : treasury,
        early,
      )
      sends.push({ block, units: amount, to, fee })
      last = block
    } else if (command === 'burn') {
      const cents = most(balance / unitsPerCent)
      const { op, block, fee } = await heldRedemption(ctx, Number(cents), early)
      burns.push({ block, id: op.id, cents, fee, paid: false })
      last = block
    } else {
      const b = random.pick(held)
      await release(ctx, b.id)
      b.paid = true
    }

    await ctx.indexed(last)
    reads.push([await ctx.report(), `step ${i} (${command})`])

    for (const [r, where] of reads) judge(r, where)

    exercise.earlyReads = Number(exercise.earlyReads ?? 0) + reads.length - 1
  }

  plan.commands = commands
  exercise.steps = commands.length
  exercise.pays = commands.filter((c) => c === 'pay').length
  exercise.burns = commands.filter((c) => c === 'burn').length
  exercise.sends = commands.filter((c) => c === 'send').length
}

// ------------------------------------------------------------------------------ sources

interface SourceRow {
  id: string
  kind: string
  owner: string
  cents: string
  micros: string
  bank: string | null
  delta: string | null
  funded: boolean
  mintBlock: string | null
  burnBlock: string | null
  acknowledged: boolean
  payable: boolean
}

/** Every bank source of the ledger in the report's documented order at `pin`, independently. */
async function sourceOracle(ctx: Context, pin: bigint) {
  const rows = await ctx.sql<SourceRow>(
    `SELECT o.id::text,o.kind,o.owner,o.cents::text,
      (extract(epoch FROM o.created_at)*1000000)::bigint::text AS micros,
      b.id::text AS bank,c.delta_cents::text AS delta,f.operation_id IS NOT NULL AS funded,
      (SELECT block_number::text FROM finalized_events WHERE id=f.minted_event_id) AS "mintBlock",
      (SELECT block_number::text FROM finalized_events WHERE id=p.burn_event_id) AS "burnBlock",
      p.receipt_id IS NOT NULL AS acknowledged,p.operation_id IS NOT NULL AS payable
    FROM operations o LEFT JOIN funded_obligations f ON f.operation_id=o.id
    LEFT JOIN burn_payables p ON p.operation_id=o.id
    LEFT JOIN bank_movements b ON b.operation_id=o.id AND b.kind=o.kind
    LEFT JOIN cash_movements c ON c.bank_id=b.id ORDER BY o.id`,
  )
  const sources = rows
    .filter((s) => (s.kind === 'redemption' ? s.payable || s.bank !== null : s.kind !== 'transfer'))
    .map((s) => {
      const cents = big(s.cents)
      const discrepancy =
        s.kind === 'redemption'
          ? s.bank !== null && (s.burnBlock === null || big(s.delta) !== -cents)
          : !s.funded || s.bank === null || big(s.delta) !== cents
      const fundedPending = s.funded && (s.mintBlock === null || big(s.mintBlock) > pin)
      const burned = s.burnBlock !== null && big(s.burnBlock) <= pin
      const unpaid = burned && s.bank === null
      const pendingAck = burned && s.bank !== null && !s.acknowledged
      return {
        ...s,
        discrepancy,
        fundedPending,
        unpaid,
        pendingAck,
        open: fundedPending || unpaid || pendingAck,
        flag: discrepancy ? 0 : 1,
        rank: unpaid ? 0 : pendingAck ? 1 : fundedPending ? 2 : 3,
      }
    })
  sources.sort(
    (a, b) =>
      a.flag - b.flag ||
      a.rank - b.rank ||
      (big(b.micros) > big(a.micros) ? 1 : big(b.micros) < big(a.micros) ? -1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
  const totals = {
    cash: sources.reduce((n, s) => n + big(s.delta), 0n),
    laterDebits: -sources
      .filter((s) => s.burnBlock !== null && big(s.burnBlock) > pin)
      .reduce((n, s) => n + big(s.delta), 0n),
    funded: sources.filter((s) => s.fundedPending).reduce((n, s) => n + big(s.cents), 0n),
    unpaid: sources.filter((s) => s.unpaid).reduce((n, s) => n + big(s.cents), 0n),
    total: sources.length,
    open: sources.filter((s) => s.open).length,
    discrepancies: sources.filter((s) => s.discrepancy).length,
  }
  return { sources, totals }
}

/** Sponsor fee observations and the other observation classes, independently. */
async function observationOracle(ctx: Context, pin: bigint) {
  const rows = await ctx.sql<{
    id: string
    emitter: string
    type: string
    from: string | null
    to: string | null
    amount: string | null
    operation: string | null
    payableBurn: boolean
    payableRedeem: boolean
    fundedMint: boolean
  }>(
    `SELECT e.id::text,e.emitter,e.event_type AS type,e.fields->>'from' AS "from",
      e.fields->>'to' AS "to",e.fields->>'amount' AS amount,e.operation_id::text AS operation,
      EXISTS (SELECT FROM burn_payables p WHERE p.burn_event_id=e.id) AS "payableBurn",
      EXISTS (SELECT FROM burn_payables p WHERE p.redeem_event_id=e.id) AS "payableRedeem",
      EXISTS (SELECT FROM funded_obligations f WHERE f.minted_event_id=e.id) AS "fundedMint"
    FROM finalized_events e WHERE e.chain_id=$1 AND e.block_number<=$2 ORDER BY e.id`,
    [p.chainId, String(pin)],
  )
  const token = demousd
  const control = lower(p.controller)
  const observed = rows.filter(
    (e) =>
      (e.emitter === token && e.type === 'fee' && e.from === sponsor && e.to === feeManager) ||
      (e.emitter === guard && e.type === 'TransferBlocked') ||
      (e.emitter === token && e.type === 'burn' && !e.payableBurn) ||
      (e.emitter === control && e.type === 'redeem' && !e.payableRedeem) ||
      (e.emitter === token && e.type === 'mint' && !e.fundedMint) ||
      (e.emitter === control && e.type === 'Minted' && e.operation === null),
  )
  const fees = observed
    .filter((e) => e.type === 'fee' && /^[1-9][0-9]{0,77}$/.test(e.amount ?? ''))
    .reduce((n, e) => n + big(e.amount), 0n)
  // Non-fee observations first, then newest (highest ID) first.
  observed.sort(
    (a, b) =>
      Number(a.type === 'fee') - Number(b.type === 'fee') ||
      (big(b.id) > big(a.id) ? 1 : big(b.id) < big(a.id) ? -1 : 0),
  )
  return { observed: observed.map((e) => e.id), fees }
}

const sectionIds = (html: string) =>
  [...html.matchAll(/<section id="op-([\da-f-]{36})"/g)].map((m) => m[1]!)
const sourceNext = (html: string) =>
  /href="\/admin\/sources\?after=([^"]+)" data-source-page=""/.exec(html)?.[1] ?? null

async function sources(
  ctx: Context,
  plan: Record<string, unknown>,
  exercise: Record<string, number | boolean>,
) {
  const { random, owner } = ctx

  // The wallet's real activity: a deposit, then a redemption whose payout the operator holds,
  // created before every clone below (an old unpaid burn).
  const { op: base, block } = await deposit(ctx, 2_000 + random.int(3_000))
  const held = await heldRedemption(ctx, 1 + random.int(500))
  await ctx.indexed(held.block)
  const [pinRow] = await ctx.sql<{ n: string; h: Hex }>(
    `SELECT block_number::text AS n,block_hash AS h FROM scan_cursors WHERE stream='settlement'`,
  )
  const at = { number: pinRow!.n, hash: pinRow!.h }

  // Long history: newer settled deposits (each with its bank credit, cash leg, obligation and a
  // mint event at the deposit's block), older open ones, expired redemptions with no legs, and
  // sponsor fee observations, around every list limit.
  const settled = 380 + random.int(400)
  const openCount = random.int(40)
  const expired = random.int(30)
  const fees = 60 + random.int(140)
  const other = lower(`0x${Buffer.from(random.bytes(20)).toString('hex')}`)
  plan.settled = settled
  plan.open = openCount
  plan.expired = expired
  plan.fees = fees
  await clone(ctx, base.id, 'settled', 1, settled, owner, block)
  await clone(ctx, base.id, 'open', 1, openCount, other, block)
  await ctx.sql(
    `INSERT INTO operations (id,owner,kind,request_key,chain_id,controller,token,
    reference,units,cents,alias,recipient,state,intent,expires_at,created_at,reviewed_route)
    SELECT md5('expired'||i)::uuid,owner,kind,'expired-'||i,chain_id,controller,token,
    '0x'||lpad(md5('expired'||i),64,'0'),units,cents,alias,recipient,'expired',
    intent || jsonb_build_object('operationId',md5('expired'||i)::uuid,
      'reference','0x'||lpad(md5('expired'||i),64,'0')),
    expires_at,created_at+make_interval(secs=>i),reviewed_route
    FROM operations,generate_series(1,$2::int) i WHERE id=$1`,
    [held.op.id, expired],
  )
  await ctx.sql(
    `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,block_hash,
    event_type,fields) SELECT $1,$2,'0x'||lpad(to_hex(i+990000),64,'0'),0,$3,$4,'fee',
    jsonb_build_object('from',$5::text,'to',$6::text,'amount',(1+i%7)::text)
    FROM generate_series(1,$7::int) i`,
    [p.chainId, demousd, at.number, at.hash, sponsor, feeManager, fees],
  )

  // The report: totals over every source, the first 512 in order, observations and notices.
  const r = await ctx.report()

  if (r.state !== 'available') return ctx.fail('report available', r.state)

  const pin = BigInt(r.pin!.number)
  const { sources: all, totals } = await sourceOracle(ctx, pin)
  const listed = (r.sources as { id: string }[]).map((s) => s.id)
  const counts = r.sourceCounts as Record<string, string | number>
  const truncated = r.truncated as Record<string, boolean>
  const want = all.slice(0, limits.sources).map((s) => s.id)
  exercise.sources = all.length
  exercise.truncated = all.length > limits.sources

  for (const [field, value] of [
    ['cashCents', totals.cash],
    ['postPinDebitCents', totals.laterDebits],
    ['fundedCents', totals.funded],
    ['unpaidCents', totals.unpaid],
  ] as const)
    if (big(r[field] as string) !== value)
      ctx.fail('exact totals over all sources', `${field} ${r[field]}, ledger ${value}`)

  if (
    big(counts.total) !== BigInt(totals.total) ||
    big(counts.open) !== BigInt(totals.open) ||
    big(counts.discrepancies) !== BigInt(totals.discrepancies) ||
    Number(counts.openListed) !== all.slice(0, limits.sources).filter((s) => s.open).length
  )
    ctx.fail(
      'exact source counts',
      `${JSON.stringify(counts)}, ledger ${JSON.stringify(totals, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v))}`,
    )

  if (JSON.stringify(listed) !== JSON.stringify(want))
    ctx.fail(
      'the first 512 sources in order',
      `listed ${listed.length}, first difference at ${listed.findIndex((id, i) => id !== want[i])}`,
    )

  if (listed.some((id) => all.find((s) => s.id === id)?.kind === 'transfer'))
    ctx.fail('sources are bank sources', 'a transfer is listed')

  if (
    truncated.sources !== all.length > limits.sources ||
    (r.sourcesNext !== null) !== truncated.sources
  )
    ctx.fail('truncation is stated', `sources ${truncated.sources}, next ${r.sourcesNext}`)

  if (listed[0] !== held.op.id)
    ctx.fail('an unpaid burn leads', `first source ${listed[0]}, held redemption ${held.op.id}`)

  const obs = await observationOracle(ctx, pin)
  const shown = (r.observations as { id: string }[]).map((o) => o.id)

  if (
    big(r.feeUnits as string) !== obs.fees ||
    truncated.observations !== obs.observed.length > limits.observations ||
    JSON.stringify(shown) !== JSON.stringify(obs.observed.slice(0, limits.observations))
  )
    ctx.fail(
      'observations bounded and exact',
      `fees ${r.feeUnits} (ledger ${obs.fees}), shown ${shown.length} of ${obs.observed.length}`,
    )

  exercise.observationsTruncated = obs.observed.length > limits.observations
  const supply = ctx.chain.inspect.world(pin).totalSupply(demousd)
  const liabilities = (totals.funded + totals.unpaid) * unitsPerCent + supply

  if (
    big(r.supplyUnits as string) !== supply ||
    big(r.liabilityUnits as string) !== liabilities ||
    big(r.differenceUnits as string) !==
      (totals.cash + totals.laterDebits) * unitsPerCent - liabilities
  )
    ctx.fail('exact totals over all sources', `supply ${r.supplyUnits}, chain ${supply}`)

  // The page tells the operator every list cut short, and opens the held burn's drilldown.
  const page = await ctx.get('/admin', ctx.admin)

  for (const [flag, notice] of [
    [truncated.sources, 'Source details truncated'],
    [truncated.observations, 'Event details truncated'],
    [truncated.holdings, 'Holder list truncated'],
  ] as const)
    if (page.text.includes(notice) !== flag)
      ctx.fail('the page states every cut', `${notice}: shown ${!flag}, truncated ${flag}`)

  if (
    !page.text.includes(`href="#op-${held.op.id}"`) ||
    !page.text.includes(`id="op-${held.op.id}"`)
  )
    ctx.fail('an unpaid burn keeps its drilldown', `no anchor for ${held.op.id}`)

  // Pages after the cut: every remaining source once, in order; each full but the last.
  const walked: string[] = []
  const pages: string[] = []
  let next = r.sourcesNext as string | null

  for (let n = 0; next && n < 50; n++) {
    const res = await ctx.get(`/admin/sources?after=${next}`, ctx.admin)

    if (res.status !== 200) {
      ctx.fail('source pages answer', `page ${n}: ${res.status}`)
      break
    }

    const ids = sectionIds(res.text)
    const following = sourceNext(res.text)

    if (ids.length > limits.sourcePage || (following && ids.length !== limits.sourcePage))
      ctx.fail('source pages are bounded', `page ${n} lists ${ids.length}`)

    pages.push(next)
    walked.push(...ids)
    next = following
  }

  const rest = all.slice(limits.sources).map((s) => s.id)

  if (JSON.stringify(walked) !== JSON.stringify(rest))
    ctx.fail(
      'pages reach the oldest source, each once',
      `walked ${walked.length} (${new Set(walked).size} distinct), ledger ${rest.length}`,
    )

  exercise.sourcePages = pages.length

  // Newer sources never shift a page already issued; the newest list moves on.
  if (pages.length) {
    const before = await ctx.get(`/admin/sources?after=${pages[0]}`, ctx.admin)
    await clone(ctx, base.id, 'settled', settled + 1, settled + 20, owner, block)
    const after = await ctx.get(`/admin/sources?after=${pages[0]}`, ctx.admin)

    if (before.text !== after.text) ctx.fail('issued pages stay fixed', `page ${pages[0]} changed`)

    const moved = await ctx.report()

    if (moved.state === 'available' && moved.sourcesNext === r.sourcesNext)
      ctx.fail('the newest list moves on', 'sourcesNext unchanged after 20 newer sources')
  }

  // Malformed, repeated or extra cursors are refused.
  const valid = (r.sourcesNext as string | null) ?? `${pin}.1.3.1.${base.id}`
  for (const bad of malformedSourceCursors(valid, random)) {
    const res = await ctx.get(`/admin/sources?${bad}`, ctx.admin)

    if (res.status !== 400) ctx.fail('bad cursors are refused', `?${bad}: ${res.status}`)
  }

  await checkpoint(ctx, exercise)
}

/**
 * The indexer's checkpoint leaves the finalized chain (both scan cursors name a block hash the
 * chain does not have at that height, or a height past its finalized head, as after a provider
 * switch or a reorg past finality): the report says checkpoint mismatch at that pin, as JSON and
 * HTML, with no figures, and a pinned holder page is refused as a conflict. Then the cursors are
 * put back, the scanner resumes, and the report is available again.
 */
async function checkpoint(ctx: Context, exercise: Record<string, number | boolean>) {
  const { random, chain } = ctx
  const saved = await ctx.sql<{ stream: string; n: string; h: Hex }>(
    `SELECT stream,block_number::text AS n,block_hash AS h FROM scan_cursors
    WHERE stream IN ('activity','settlement') ORDER BY stream`,
  )
  // A hash the chain does not have at a height behind its finalized head or at it, or a height
  // past the head.
  const modes = ['behind', 'head', 'ahead'] as const
  const mode = random.pick(modes)
  const bogus = `0x${Buffer.from(random.bytes(32)).toString('hex')}` as Hex
  const head = chain.inspect.finalized()
  const height = String(
    mode === 'behind' ? head - 1n - BigInt(random.int(3)) : mode === 'head' ? head : head + 1000n,
  )
  exercise.checkpoint = 1 + modes.indexOf(mode)
  await ctx.sql(
    `UPDATE scan_cursors SET block_number=$1,block_hash=$2 WHERE stream IN ('activity','settlement')`,
    [height, bogus],
  )
  const r = await ctx.report()
  const pin = { number: height, hash: bogus }

  if (
    r.state !== 'checkpoint mismatch' ||
    JSON.stringify(r.pin) !== JSON.stringify(pin) ||
    Object.keys(r).length !== 2
  )
    ctx.fail(
      'a checkpoint off the chain is a mismatch',
      `${mode}: ${JSON.stringify(r).slice(0, 160)}`,
    )

  const page = await ctx.get('/admin', ctx.admin)

  if (
    !page.text.includes('checkpoint mismatch') ||
    !page.text.includes(bogus) ||
    page.text.includes('Posted bank cash')
  )
    ctx.fail('a checkpoint off the chain is a mismatch', `${mode}: page`)

  const dir = await ctx.get(directoryPath(pin, null), ctx.admin)

  if (dir.status !== 409 || !dir.text.includes('this block is no longer the finalized checkpoint'))
    ctx.fail('a checkpoint off the chain is a mismatch', `${mode}: directory ${dir.status}`)

  for (const c of saved)
    await ctx.sql('UPDATE scan_cursors SET block_number=$2,block_hash=$3 WHERE stream=$1', [
      c.stream,
      c.n,
      c.h,
    ])

  for (let i = 0; ; i++) {
    if ((await ctx.report()).state === 'available') break

    if (i >= 120) return ctx.fail('the report recovers', 'still unavailable 120 s after restore')

    await ctx.world.sleep(1000)
  }
}

/** Query strings no report issued: malformed cursors, a repeated or an extra parameter. */
export function malformedSourceCursors(valid: string, random: Random) {
  const [block, flag, rank, micros, id] = valid.split('.')
  const pick = <T>(xs: T[]) => xs[random.int(xs.length)]!
  const field = pick([
    ['0' + block, flag, rank, micros, id],
    [block, '2', rank, micros, id],
    [block, flag, '4', micros, id],
    [block, flag, rank, '-' + micros, id],
    [block, flag, rank, micros, id!.toUpperCase()],
    [block, flag, rank, micros, id!.slice(1)],
    ['9223372036854775808', flag, rank, micros, id],
  ])
  return [
    `after=${encodeURIComponent(field.join('.'))}`,
    `after=${encodeURIComponent(`${valid}.${random.int(9)}`)}`,
    `after=${encodeURIComponent(valid.slice(0, -1 - random.int(8)))}`,
    `after=${valid}&after=${valid}`,
    `after=${valid}&limit=${1 + random.int(1000)}`,
    '',
    'after=',
  ]
}

/** Clones of the deposit `base`: settled (with a mint event at `block`) or open, numbered from..to. */
async function clone(
  ctx: Context,
  base: string,
  kind: 'settled' | 'open',
  from: number,
  to: number,
  owner: Address,
  block: bigint,
) {
  if (to < from) return

  const tag = `${kind}-`
  const [b] = await ctx.sql<{ hash: Hex }>(
    `SELECT block_hash AS hash FROM finalized_events WHERE block_number=$1 LIMIT 1`,
    [String(block)],
  )
  const hash = b?.hash ?? `0x${'0'.repeat(64)}`
  // Settled clones are newer than the base, open ones older.
  const offset = kind === 'settled' ? '61' : '-1'
  await ctx.sql(
    `INSERT INTO operations (id,owner,kind,request_key,chain_id,controller,token,reference,units,
    cents,alias,recipient,state,intent,expires_at,created_at,reviewed_route)
    SELECT md5($2||i)::uuid,$5::text,kind,$2||i,chain_id,controller,token,'0x'||lpad(md5($2||i),64,'0'),
    10000,1,alias,$5::text,$6,intent,expires_at,created_at+i*make_interval(secs=>$7::int),
    reviewed_route||jsonb_build_object('requestedAddress',$5::text,'resolvedReceiver',$5::text)
    FROM operations,generate_series($3::int,$4::int) i WHERE id=$1`,
    [base, tag, from, to, owner, kind === 'settled' ? 'finalized' : 'funded', offset],
  )
  await ctx.sql(
    `INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
    SELECT md5('credit-'||$1||i)::uuid,md5($1||i)::uuid,'deposit',1,alias FROM operations,
    generate_series($2::int,$3::int) i WHERE id=$4`,
    [tag, from, to, base],
  )

  if (kind === 'open') {
    await ctx.sql(
      `INSERT INTO funded_obligations(operation_id,credit_id)
      SELECT md5($1||i)::uuid,md5('credit-'||$1||i)::uuid FROM generate_series($2::int,$3::int) i`,
      [tag, from, to],
    )
    return
  }

  await ctx.sql(
    `WITH minted AS (INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,
    block_hash,event_type,fields,operation_id) SELECT $1,$2,'0x'||lpad(md5('mint-'||$3||i),64,'0'),
    0,$4,$5,'mint',jsonb_build_object('to',$6::text,'amount','10000'),md5($3||i)::uuid
    FROM generate_series($7::int,$8::int) i RETURNING id,operation_id)
    INSERT INTO funded_obligations(operation_id,credit_id,minted_event_id)
    SELECT m.operation_id,md5('credit-'||$3||substr(o.request_key,length($3)+1))::uuid,m.id
    FROM minted m JOIN operations o ON o.id=m.operation_id`,
    [p.chainId, demousd, tag, String(block), hash, owner, from, to],
  )
}

// ------------------------------------------------------------------------------ holders

const virtualMagic = 'fd'.repeat(10)

async function holders(
  ctx: Context,
  plan: Record<string, unknown>,
  exercise: Record<string, number | boolean>,
) {
  const { random, owner, chain } = ctx

  // A deposit, then $1 to an external wallet that pays hundreds of holders on the chain.
  await deposit(ctx, 500 + random.int(500))
  const key = `0x${Buffer.from(random.bytes(32)).toString('hex')}` as Hex
  const spreader = lower(privateKeyToAddress(key))
  await transfer(ctx, 1_000_000n, spreader)
  const count = 440 + random.int(130)
  const recipients = Array.from({ length: count }, () =>
    lower(`0x${Buffer.from(random.bytes(20)).toString('hex')}`),
  )
  const twice = Array.from({ length: 3 }, () => random.pick(recipients))
  const virtuals = Array.from({ length: random.int(3) }, () =>
    lower(
      `0x${Buffer.from(random.bytes(4)).toString('hex')}${virtualMagic}${Buffer.from(random.bytes(6)).toString('hex')}`,
    ),
  )
  const legs = [...recipients, ...twice, ...virtuals].map((to) => ({
    to,
    units: 1n + BigInt(random.int(3)),
  }))
  plan.recipients = count
  plan.virtual = virtuals.length
  const spread = await spend(ctx, key, legs, 0n)
  await ctx.indexed(spread)

  // Idle credentials (registered, never held), and some holders registered as users.
  const idle = random.int(700)
  const registered = Array.from({ length: random.int(8) }, () => random.pick(recipients))
  plan.idle = idle
  await ctx.sql(
    `INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
    SELECT 'idle-'||i,'0x'||repeat('1',128),'localhost','0x'||lpad(md5('idle'||i),40,'0'),0
    FROM generate_series(1,$1::int) i`,
    [idle],
  )
  await ctx.sql(
    `INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
    SELECT 'holder-'||w,'0x'||repeat('b',128),'localhost',w,0 FROM unnest($1::text[]) w
    ON CONFLICT DO NOTHING`,
    [[...new Set(registered)]],
  )

  const r = await ctx.report()

  if (r.state !== 'available') return ctx.fail('report available', r.state)

  const pin = { number: r.pin!.number, hash: r.pin!.hash }
  const at = BigInt(pin.number)
  const candidates = await holderOracle(ctx, at)
  const world0 = chain.inspect.world(at)
  const supply = world0.totalSupply(demousd)
  const holdings = r.holdings as { wallet: string; role: string; units: string }[]
  const prefix = candidates.ordered
    .slice(0, limits.holders)
    .filter((w) => !VirtualAddress.isVirtual(w))
  exercise.holders = candidates.ordered.length
  exercise.holdersTruncated = candidates.ordered.length > limits.holders

  if (JSON.stringify(holdings.map((h) => lower(h.wallet))) !== JSON.stringify(prefix))
    ctx.fail(
      'required, then registered, then the rest, at most 512',
      `listed ${holdings.length}, expected ${prefix.length}; owner listed ` +
        `${holdings.some((h) => lower(h.wallet) === owner)}`,
    )

  if (
    (r.truncated as Record<string, boolean>).holdings !==
    candidates.ordered.length > limits.holders
  )
    ctx.fail('truncation is stated', `holders ${candidates.ordered.length}`)

  for (const h of holdings) {
    const w = lower(h.wallet)

    if (big(h.units) !== world0.balance(demousd, w))
      ctx.fail('holdings are the chain at the pin', `${w}: ${h.units}`)

    if (candidates.idle.has(w)) ctx.fail('idle credentials never crowd the list', w)

    const role = roleOf(w, candidates.registered.has(w))

    if (h.role !== role) ctx.fail('holder roles', `${w}: ${h.role}, expected ${role}`)
  }

  const sum = holdings.reduce((n, h) => n + big(h.units), 0n)

  if (
    big(r.supplyUnits as string) !== supply ||
    big(r.unattributedUnits as string) !== supply - sum
  )
    ctx.fail('unattributed units', `supply ${r.supplyUnits}, unattributed ${r.unattributedUnits}`)

  if (
    big(r.externalLiabilityUnits as string) !==
    supply - world0.balance(demousd, treasury) - world0.balance(demousd, sponsor)
  )
    ctx.fail('external liability', String(r.externalLiabilityUnits))

  const html = await ctx.get('/admin', ctx.admin)

  if (html.text.includes('Holder list truncated') !== candidates.ordered.length > limits.holders)
    ctx.fail('the page states every cut', 'holder notice')

  if (
    !html.text.includes(
      `href="/admin/holders?at=${pin.number}.${pin.hash}" data-holder-directory-page=""`,
    )
  )
    ctx.fail('the report links its pinned directory', 'no directory link')

  // The directory: every non-virtual holder once, by address, at the pin, one bounded read each.
  const reads = observeReads(chain)
  const listed = candidates.ordered.filter(
    (w) => w !== zero && !w.slice(10).startsWith(virtualMagic),
  )
  const byAddress = [...listed].sort()
  const pages = await walkDirectory(ctx, pin, reads)
  const walked = pages.flatMap((pg) => pg.wallets)

  if (JSON.stringify(walked.map((h) => h.wallet)) !== JSON.stringify(byAddress))
    ctx.fail(
      'every holder once, by address',
      `walked ${walked.length} (${new Set(walked.map((h) => h.wallet)).size} distinct), ` +
        `ledger ${byAddress.length}`,
    )

  let offset = 0

  for (const [i, pg] of pages.entries()) {
    if (
      pg.wallets.length > directoryPage ||
      (i < pages.length - 1 && pg.wallets.length !== directoryPage)
    )
      ctx.fail('directory pages are bounded', `page ${i}: ${pg.wallets.length}`)

    if (
      pg.wallets.length &&
      !pg.text.includes(
        `Holders ${offset + 1}–${offset + pg.wallets.length} of ${byAddress.length}, by address.`,
      )
    )
      ctx.fail('directory pages count from their offset', `page ${i}`)

    offset += pg.wallets.length

    if (pg.balanceReads !== pg.wallets.length || pg.otherBlock)
      ctx.fail(
        'one bounded read per page at the pin',
        `page ${i}: ${pg.balanceReads} balance reads for ${pg.wallets.length}, off-pin ${pg.otherBlock}`,
      )
  }

  if (!pages.at(-1)?.text.includes('End of holders.')) ctx.fail('the last page ends explicitly', '')

  if (pages.slice(1).some((pg) => !pg.text.includes('>First holders<')))
    ctx.fail('later directory pages link to the first', '')

  const last = pages.at(-1)?.wallets.at(-1)?.wallet

  if (last) {
    const end = await ctx.get(directoryPath(pin, last), ctx.admin)

    if (
      end.status !== 200 ||
      !end.text.includes(`No holders after this address; ${byAddress.length} in all.`) ||
      !end.text.includes('End of holders.')
    )
      ctx.fail('the last page ends explicitly', `after ${last}: ${end.status}`)
  }

  // Paging never changes the report: the same figures (at whatever block it pins now).
  const unmoved = (x: Report) => JSON.stringify({ ...x, pin: null, head: null, lag: null })
  const after = await ctx.report()

  if (unmoved(after) !== unmoved(r)) ctx.fail('paging never changes the report', '')

  let directed = 0n

  for (const h of walked) {
    const units = world0.balance(demousd, h.wallet)
    directed += units

    if (!h.text.includes(`${decimal(tokenUnits(units))} <small>demoUSD</small>`))
      ctx.fail('directory balances are the chain at the pin', `${h.wallet} (${units})`)

    if (h.role !== roleOf(h.wallet, candidates.registered.has(h.wallet)))
      ctx.fail('holder roles', `${h.wallet}: ${h.role}`)
  }

  const forwarded = virtuals.reduce((n, v) => n + world0.balance(demousd, v), 0n)

  if (directed + forwarded !== supply)
    ctx.fail(
      'the directory adds up to the supply',
      `${directed} + virtual ${forwarded} of ${supply}`,
    )

  exercise.directoryPages = pages.length

  // Malformed, repeated, extra or never-issued pages are refused, never reinterpreted.
  const atText = `${pin.number}.${pin.hash}`
  for (const bad of [
    '/admin/holders',
    `/admin/holders?at=${pin.number}`,
    `/admin/holders?at=${pin.number}.${pin.hash.toUpperCase()}`,
    `/admin/holders?at=0${atText}`,
    `/admin/holders?at=${atText}&after=nope`,
    `/admin/holders?at=${atText}&after=0x${'A'.repeat(40)}`,
    `/admin/holders?at=${atText}&at=${atText}`,
    `/admin/holders?at=${atText}&limit=${1 + random.int(1000)}`,
    `/admin/holders?at=${at + 1000n}.${pin.hash}`,
  ]) {
    const res = await ctx.get(bad, ctx.admin)

    if (res.status !== 400) ctx.fail('bad directory pages are refused', `${bad}: ${res.status}`)
  }

  // Drilldowns page both lists, each on its own cursor, with totals over all history.
  await drilldown(ctx, spreader, at, 'events')
  await drilldown(ctx, owner, at, 'operations', 60 + random.int(40))

  for (const bad of [
    '?events=1',
    '?events=1.2.3',
    '?operations=5.not-a-uuid',
    '?events=x&events=x',
    '?limit=500',
  ]) {
    const res = await ctx.get(`/api/admin/holders/${spreader}${bad}`, ctx.admin)

    if (res.status !== 400) ctx.fail('bad drilldown cursors are refused', `${bad}: ${res.status}`)

    const view = await ctx.get(`/admin/holders/${spreader}${bad}`, ctx.admin)

    if (view.status !== 400)
      ctx.fail('bad drilldown cursors are refused', `view ${bad}: ${view.status}`)
  }

  // A holder outside the 512: balance, role and share at the pin.
  const outside = listed.filter((w) => !holdings.some((h) => lower(h.wallet) === w)).at(-1)

  if (outside) {
    const now = await ctx.checkpoint()
    const view = await ctx.get(`/admin/holders/${outside}`, ctx.admin)
    const units = chain.inspect.world(BigInt(now.number)).balance(demousd, outside)
    const share = percent(units, chain.inspect.world(BigInt(now.number)).totalSupply(demousd))

    if (
      !view.text.includes(`Balance at block ${now.number}`) ||
      !view.text.includes(`<dd>${decimal(tokenUnits(units))} <small>demoUSD</small></dd>`) ||
      !view.text.includes(`>${roleName(roleOf(outside, candidates.registered.has(outside)))}<`) ||
      !view.text.includes(`<dd>${share}</dd>`) ||
      view.text.includes('Balance unavailable')
    )
      ctx.fail('an unlisted holder is read at the pin', outside)
  }

  // Later blocks: a pinned page is unchanged but says the report moved; the new pin lists more.
  const fresh = lower(`0x${Buffer.from(random.bytes(20)).toString('hex')}`)
  const freshUnits = 1n + BigInt(random.int(9))
  const later = await spend(ctx, key, [{ to: fresh, units: freshUnits }], 1n)
  await ctx.indexed(later)
  // The one page whose address range takes the later holder is the page that would move: read
  // it again at the old pin (unchanged, saying the report moved), and from the same address at the
  // new pin (now listing the later holder, out of one more in all).
  let index = 0

  for (const [i, pg] of pages.entries()) if (pg.after === null || pg.after < fresh) index = i

  const page = pages[index]!
  const again = await ctx.get(directoryPath(pin, page.after), ctx.admin)
  const wallets = parseDirectory(again.text).map((h) => h.wallet)

  if (JSON.stringify(wallets) !== JSON.stringify(page.wallets.map((h) => h.wallet)))
    ctx.fail(
      'pinned pages stay fixed',
      `a later holder at block ${later} moved the page after ${page.after} at ${pin.number}`,
    )

  if (!again.text.includes('The report has moved to block'))
    ctx.fail('pinned pages say the report moved', '')

  // The checkpoint a report now pins (the settlement cursor), read without a whole report.
  const newPin = await ctx.checkpoint()
  const newer = await ctx.get(directoryPath(newPin, page.after), ctx.admin)
  const found = parseDirectory(newer.text).find((h) => h.wallet === fresh)

  if (
    !newer.text.includes(` of ${byAddress.length + 1}, by address.`) ||
    !found?.text.includes(`${decimal(tokenUnits(freshUnits))} <small>demoUSD</small>`)
  )
    ctx.fail('a directory at the new pin lists the later holder', `after ${page.after}`)

  if (walked.some((h) => h.wallet === fresh)) ctx.fail('pinned pages stay fixed', 'later holder')

  await failures(ctx, pin, outside, reads)
  reads.stop()
}

/** Every candidate holder at `pin` in the report's priority order, independently. */
async function holderOracle(ctx: Context, pin: bigint) {
  const rows = await ctx.sql<{ from: string | null; to: string | null }>(
    `SELECT fields->>'from' AS "from",fields->>'to' AS "to" FROM finalized_events
    WHERE chain_id=$1 AND block_number<=$2 AND emitter=$3
    AND event_type IN ('transfer','burn','mint','fee') ORDER BY id`,
    [p.chainId, String(pin), demousd],
  )
  const creds = await ctx.sql<{ wallet: string; id: string }>('SELECT wallet,id FROM credentials ORDER BY id')
  const registeredAll = new Set(creds.map((c) => lower(c.wallet)))
  const set = new Set<Address>(required)

  for (const r of rows) for (const w of [r.from, r.to]) if (w) set.add(lower(w))

  set.delete(zero)
  const registered = new Set([...set].filter((w) => registeredAll.has(w)))
  const idle = new Set([...registeredAll].filter((w) => !set.has(w)))
  const ordered = [...set].sort(
    (a, b) =>
      Number(required.includes(b)) - Number(required.includes(a)) ||
      Number(registered.has(b)) - Number(registered.has(a)) ||
      (a < b ? -1 : a > b ? 1 : 0),
  )
  return { ordered, registered, idle }
}

function roleOf(wallet: Address, registered: boolean) {
  return wallet === sponsor
    ? 'sponsor'
    : wallet === treasury
      ? 'treasury'
      : wallet === guard
        ? 'guard'
        : wallet === feeManager
          ? 'fee pool'
          : registered
            ? 'user'
            : 'external'
}

/** Balance reads the service sends the chain while `paging` is set: count and block hashes. */
function observeReads(chain: SimulatedChain) {
  const original = chain.provider.request
  const state = {
    paging: false,
    balances: 0,
    hashes: new Set<string>(),
    /** A holder whose own balance read fails at the chain port; every other read is answered. */
    failFor: null as Address | null,
    failed: 0,
  }
  const balanceOf = '0x70a08231'
  chain.provider.request = (args) => {
    if (args.method === 'eth_call') {
      const [call, at] = (args.params ?? []) as [{ to?: string; data?: Hex; input?: Hex }, unknown]
      const data = call?.data ?? call?.input
      const own = state.failFor && data?.toLowerCase().endsWith(state.failFor.slice(2))

      if (call?.to?.toLowerCase() === demousd && data?.startsWith(balanceOf) && own) {
        state.failed++
        return Promise.reject(new RpcFailure(-32603, 'internal error'))
      }

      if (state.paging && call?.to?.toLowerCase() === demousd && data?.startsWith(balanceOf)) {
        state.balances++
        state.hashes.add(
          typeof at === 'object' && at && 'blockHash' in at
            ? `${(at as { blockHash: string }).blockHash}:${(at as { requireCanonical?: boolean }).requireCanonical}`
            : String(at),
        )
      }
    }

    return original(args)
  }
  return {
    state,
    stop: () => {
      chain.provider.request = original
    },
  }
}

const directoryPath = (pin: { number: string; hash: Hex }, after: string | null) =>
  `/admin/holders?at=${pin.number}.${pin.hash}${after ? `&after=${after}` : ''}`

function parseDirectory(html: string) {
  return [
    ...html.matchAll(
      /<li data-directory-wallet="(0x[\da-f]{40})" data-role="([^"]+)">(.*?)<\/li>/g,
    ),
  ].map((m) => ({ wallet: m[1] as Address, role: m[2]!, text: m[3]! }))
}

async function walkDirectory(
  ctx: Context,
  pin: { number: string; hash: Hex },
  reads: ReturnType<typeof observeReads>,
) {
  const pages: {
    after: string | null
    wallets: ReturnType<typeof parseDirectory>
    text: string
    balanceReads: number
    otherBlock: boolean
  }[] = []
  let after: string | null = null

  for (let n = 0; n < 50; n++) {
    reads.state.balances = 0
    reads.state.hashes.clear()
    reads.state.paging = true
    const res = await ctx.get(directoryPath(pin, after), ctx.admin)
    reads.state.paging = false

    if (res.status !== 200) {
      ctx.fail('directory pages answer', `after ${after}: ${res.status}`)
      break
    }

    const wallets = parseDirectory(res.text)
    pages.push({
      after,
      wallets,
      text: res.text,
      balanceReads: reads.state.balances,
      otherBlock: [...reads.state.hashes].some((h) => h !== `${pin.hash}:true`),
    })
    const next =
      /href="[^"]*&amp;after=(0x[\da-f]{40})" data-holder-directory-page="">Next holders/.exec(
        res.text,
      )

    if (!next) break

    after = next[1]!
  }

  return pages
}

/** One holder's list walked to its end through the JSON API, the other list held still. */
async function drilldown(
  ctx: Context,
  wallet: Address,
  pin: bigint,
  list: 'events' | 'operations',
  extra = 0,
) {
  if (list === 'operations' && extra) {
    // A long bank history for this wallet: open deposits beside its real operations.
    const [base] = await ctx.sql<{ id: string }>(
      `SELECT id::text FROM operations WHERE owner=$1 AND kind='deposit' ORDER BY id LIMIT 1`,
      [wallet],
    )
    const [block] = await ctx.sql<{ n: string }>(
      `SELECT block_number::text AS n FROM scan_cursors WHERE stream='settlement'`,
    )
    await clone(ctx, base!.id, 'open', 1, extra, wallet, BigInt(block!.n))
  }

  const events = await ctx.sql<{ id: string; to: string | null; amount: string | null }>(
    `SELECT id::text,lower(fields->>'to') AS "to",fields->>'amount' AS amount FROM finalized_events
    WHERE chain_id=$1 AND emitter=$2 AND block_number<=$3
    AND event_type IN ('transfer','mint','burn','fee')
    AND (lower(fields->>'from')=$4 OR lower(fields->>'to')=$4)
    ORDER BY block_number DESC,log_index DESC`,
    [p.chainId, demousd, String(pin), wallet],
  )
  const operations = await ctx.sql<{ id: string }>(
    `SELECT id::text FROM operations WHERE owner=$1
    AND kind IN ('deposit','corporate_deposit','redemption') ORDER BY created_at DESC,id`,
    [wallet],
  )
  const valid = events.filter((e) => /^(0|[1-9][0-9]{0,77})$/.test(e.amount ?? ''))
  const received = valid.filter((e) => e.to === wallet).reduce((n, e) => n + big(e.amount), 0n)
  const sent = valid.filter((e) => e.to !== wallet).reduce((n, e) => n + big(e.amount), 0n)
  const ids: string[] = []
  let page = { events: null as string | null, operations: null as string | null }
  let first: Record<string, unknown> | undefined

  for (let n = 0; n < 100; n++) {
    const query = new URLSearchParams()

    if (page.events) query.set('events', page.events)

    if (page.operations) query.set('operations', page.operations)

    const res = await ctx.get(`/api/admin/holders/${wallet}?${query}`, ctx.admin)

    if (res.status !== 200) {
      ctx.fail('drilldown pages answer', `${wallet} ${list}: ${res.status}`)
      return
    }

    const h = JSON.parse(res.text) as {
      events: { id: string }[]
      operations: { id: string }[]
      next: Record<string, string | null>
      page: Record<string, string | null>
      totals: Record<string, string>
    }
    first ??= h

    if (h.page[list] !== page[list]) ctx.fail('drilldown pages keep their cursor', list)

    const other = list === 'events' ? 'operations' : 'events'

    if (n && JSON.stringify(h[other]) !== JSON.stringify((first[other] as unknown[]) ?? []))
      ctx.fail('each list pages on its own', `${other} moved while paging ${list}`)

    if (
      h.totals.events !== String(valid.length) ||
      h.totals.operations !== String(operations.length) ||
      h.totals.received !== String(received) ||
      h.totals.sent !== String(sent)
    )
      ctx.fail('drilldown totals cover all history', `${wallet}: ${JSON.stringify(h.totals)}`)

    if (h[list].length > drilldownPage) ctx.fail('drilldown pages are bounded', `${h[list].length}`)

    ids.push(...h[list].map((x) => x.id))
    const next = h.next[list]

    if (!next) break

    page = { ...page, [list]: next }
  }

  const want = (list === 'events' ? events : operations).map((x) => x.id)
  const view = await ctx.get(`/admin/holders/${wallet}`, ctx.admin)
  const shown = (n: number) => Math.min(drilldownPage, n)
  const end = (n: number) => (n > drilldownPage ? '' : ', end of history')

  for (const [noun, n] of [
    ['movements', events.length],
    ['operations', operations.length],
  ] as const)
    if (n && !view.text.includes(`Newest ${shown(n)} of ${n} ${noun}${end(n)}.`))
      ctx.fail('drilldown views state each list', `${wallet}: ${noun}`)

  if (JSON.stringify(ids) !== JSON.stringify(want))
    ctx.fail(
      'drilldowns list every record once, newest first',
      `${wallet} ${list}: walked ${ids.length} (${new Set(ids).size} distinct), ledger ${want.length}`,
    )
}

/**
 * A failed chain read shows why, with no figures: the report, the page, the directory and an
 * unlisted holder's drilldown; a holder's own failed read keeps the report's role; reads beyond
 * the limit are refused as busy, not queued.
 */
async function failures(
  ctx: Context,
  pin: { number: string; hash: Hex },
  outside: Address | undefined,
  reads: ReturnType<typeof observeReads>,
) {
  const { chain } = ctx
  chain.harm({ rpcError: 1 })
  const r = await ctx.report()

  if (
    JSON.stringify(Object.keys(r).sort()) !== '["pin","state"]' ||
    r.state !== 'chain unavailable'
  )
    ctx.fail(
      'a failed read states why, with no figures',
      `report ${JSON.stringify(r).slice(0, 120)}`,
    )

  const page = await ctx.get('/admin', ctx.admin)

  if (!page.text.includes('chain unavailable') || page.text.includes('Posted bank cash'))
    ctx.fail('a failed read states why, with no figures', 'page')

  const dir = await ctx.get(directoryPath(pin, null), ctx.admin)

  if (
    dir.status !== 503 ||
    !dir.text.includes('Holder balances unavailable: the chain could not be read') ||
    dir.text.includes('data-directory-wallet')
  )
    ctx.fail('a failed read states why, with no figures', `directory ${dir.status}`)

  const dark = await ctx.get(`/admin/holders/${outside ?? ctx.owner}`, ctx.admin)

  if (
    !dark.text.includes('Balance unavailable: the chain could not be read at this block.') ||
    !dark.text.includes('>Unknown<') ||
    !dark.text.includes('— <small>demoUSD</small>')
  )
    ctx.fail('a failed read states why, with no figures', 'drilldown')

  chain.heal()

  // The report reads; only an unlisted holder's own pinned read fails at the chain port.
  if (outside) await ownReadFails(ctx, outside, reads)

  // More concurrent pinned reads than the limit: the extra one is refused as busy, not queued.
  chain.harm({ slow: 1, slowMs: 600 })
  const answers = await Promise.all(
    Array.from({ length: maxHolderReads + 1 }, () => ctx.get(directoryPath(pin, null), ctx.admin)),
  )
  chain.heal()
  const busy = answers.filter(
    (a) => a.status === 503 && a.text.includes('other holder reads are running'),
  )
  const served = answers.filter((a) => a.status === 200)

  if (served.length !== maxHolderReads || busy.length !== 1)
    ctx.fail('reads beyond the limit are busy', answers.map((a) => a.status).join(','))
}

async function ownReadFails(
  ctx: Context,
  outside: Address,
  reads: ReturnType<typeof observeReads>,
) {
  const current = { pin: await ctx.checkpoint() }
  reads.state.failFor = outside
  reads.state.failed = 0
  const own = await ctx.get(`/admin/holders/${outside}`, ctx.admin)
  reads.state.failFor = null

  if (
    !reads.state.failed ||
    !own.text.includes(`Balance at block ${current.pin?.number}`) ||
    !own.text.includes('Balance unavailable: the chain could not be read at this block.') ||
    !own.text.includes('>External<') ||
    !own.text.includes('— <small>demoUSD</small>')
  )
    ctx.fail(
      "a holder's own failed read keeps the role, with no figure",
      `${reads.state.failed} failed reads`,
    )
}

// ------------------------------------------------------------------------------ chain writes

/**
 * One transaction from the external wallet `key` paying every leg, fees in demoUSD from its own
 * balance. Returns the block it was included in.
 */
async function spend(
  ctx: Context,
  key: Hex,
  legs: { to: Address; units: bigint }[],
  nonce: bigint,
) {
  const { chain, world } = ctx
  const calls = legs.map((l) => ({
    to: demousd,
    data: encodeFunctionData({ abi: Abis.tip20, functionName: 'transfer', args: [l.to, l.units] }),
  }))
  const gas =
    gasModel.intrinsic +
    BigInt(calls.length) * (gasModel.call.transfer! + gasModel.newSlot) +
    2n * gasModel.newSlot
  const now = Math.floor((defaultEpoch + world.sim.now) / 1000)
  const env = TxEnvelopeTempo.from({
    chainId: network.chainId,
    calls,
    nonceKey: 1n,
    nonce,
    gas,
    maxFeePerGas: 1_200_000_001n,
    maxPriorityFeePerGas: 1n,
    feeToken: demousd,
    validBefore: now + 120,
  })
  const signature = SignatureEnvelope.from(
    Secp256k1.sign({ privateKey: key, payload: TxEnvelopeTempo.getSignPayload(env) }),
  )
  const raw = TxEnvelopeTempo.serialize(env, { signature })
  const hash = (await chain.provider.request({
    method: 'eth_sendRawTransaction',
    params: [raw],
  })) as Hex

  for (let i = 0; i < 600; i++) {
    const included = chain.inspect.included(hash)

    if (included && chain.inspect.finalized() >= included.block.number) {
      if (included.status !== 'success') throw new Error(`spend ${hash} reverted`)

      return included.block.number
    }

    await world.sleep(500)
  }

  throw new Error(`spend ${hash} was never final`)
}
