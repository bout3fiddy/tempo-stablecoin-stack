// What the first run refuses, and how it fails (S8), under the simulator on
// the world of world.ts. One seed works on three fresh init.sql ledgers:
//   - damaged: a seeded damage before the first run (a table, type or function in the service
//     schemas, a standalone migration, a foreign schema, an extension, or the ledger schema given
//     to another owner); a clean prepare must refuse it;
//   - wired: one invocation of the entry with seeded faults in its inputs and ports (arguments,
//     process identity, readable credentials, site, handoff, chain, checkpoint, deployment, issuer
//     key, database, a deployment that already minted), in a seeded mode;
//   - claimed: a prepare whose process dies at a seeded statement after its claim is written, a
//     rerun whose commit acknowledgement is lost, and a rerun that resumes; then tampering with
//     the first-run record as each login, and the entry under a different claim (relying party,
//     checkpoint nonce or handoff evidence) in prepare and issue; the release gate and a
//     completion meet the claimed ledger before it ever issued.
//
// Properties (`violations`):
//   - unchanged: every refusal leaves its ledger exactly as it was (catalog, privileges, rows);
//     a damaged ledger is refused as used, ambiguous or owned by another login;
//   - wiring: the entry refuses with exit 1 and exactly the first failing check, in the
//     documented order, printing only its constant name;
//   - atomic: after a death in prepare the ledger is exactly as init.sql left it; after a lost
//     acknowledgement it is completely claimed (claim, every migration, the runtime grants); the
//     next prepare says initialized or resumed accordingly, once each;
//   - immutable: the first-run claim is append-only for its owner and read-only for the service;
//   - claim: a different relying party, checkpoint or handoff is refused as a different claim,
//     in prepare and in issue;
//   - unsettled: a claimed ledger that never issued is refused by the release gate (startup stays
//     fenced) and by completion.
//
// Mutants (`mutants`, SQL rewrites at the simulated storage), each caught on every seed:
//   - blind-classify: a database is fresh whatever it holds (unchanged);
//   - split-prepare: the claim commits before the migrations (atomic);
//   - mutable-claim: the claim schema has no append-only triggers (immutable);
//   - claim-unread: the claim check reads no claim (claim, atomic);
//   - blind-settlement: the release gate needs no completion record (unsettled).
import { createHash } from 'node:crypto'
import { extensionReceipts } from '../../deploy/runtime/ledger.ts'
import { runFirstRun, type FirstRunPorts } from '../../deploy/runtime/first-run-lane.ts'
import type { Database } from '../../db/index.ts'
import { readHandoff, settledFirstRun } from '../../server/main/first-run.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { system } from '../../shared/runtime/index.ts'
import { keys } from '../chain/workload.ts'
import { EventLog } from '../log.ts'
import { defaultEpoch } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import type { StorageFaults } from '../storage.ts'
import {
  handoffFiles,
  ledgerDigest,
  p,
  preSeedReasons,
  seedUnits,
  site,
  World,
  type Ledgers,
  type Process,
} from './world.ts'

// ------------------------------------------------------------ damage

export const damages = {
  table: { sql: 'CREATE TABLE ledger.x(n int)', role: 'migrator', refusal: 'used database' },
  type: { sql: 'CREATE TYPE ledger.t AS (n int)', role: 'migrator', refusal: 'used database' },
  function: {
    sql: 'CREATE FUNCTION public.f() RETURNS int LANGUAGE sql RETURN 1',
    role: null,
    refusal: 'used database',
  },
  migrated: { sql: null, role: 'migrator', refusal: 'used database' },
  schema: { sql: 'CREATE SCHEMA report_x', role: 'migrator', refusal: 'ambiguous database' },
  extension: { sql: 'CREATE EXTENSION pgcrypto', role: null, refusal: 'ambiguous database' },
  owner: { sql: 'ALTER SCHEMA ledger OWNER TO service', role: null, refusal: 'ledger owner' },
} as const
export type Damage = keyof typeof damages

/** Applies a damage outside the simulated run, as the login that could have done it. */
async function damage(ledgers: Ledgers, database: string, kind: Damage) {
  const { sql, role } = damages[kind]
  await ledgers.read(database, async (pg) => {
    const as = role ? `SET LOCAL ROLE ${role};` : ''
    const db: Database = {
      async transaction(work) {
        await pg.query(`BEGIN; ${as} SET LOCAL search_path TO ledger, information_schema,
          pg_catalog; SET LOCAL sim.now='${defaultEpoch}'; SET LOCAL sim.clock='${defaultEpoch}'`)

        try {
          const value = await work({
            query: (text, args) => pg.query(text, args),
            exec: async (text) => {
              await pg.query(text)
            },
          })
          await pg.query('COMMIT')
          return value
        } catch (error) {
          await pg.query('ROLLBACK')
          throw error
        }
      },
    }

    if (sql) await db.transaction((tx) => tx.exec(sql))
    else await migrateService(db, system.files)
  })
}

// ------------------------------------------------------------ entry faults, in check order

/** Each fault of the entry's inputs or ports, and the line it alone produces. */
export const wiring = [
  'arguments',
  'uid',
  'readable',
  'unreadable',
  'site',
  'handoff',
  'chain',
  'checkpoint',
  'deployment',
  'issuer',
  'database',
  'minted',
] as const
export type Wiring = (typeof wiring)[number]
type Mode = 'prepare' | 'issue' | 'complete'

/** The modes a fault applies in (each mode checks only its own). */
const applies: Record<Wiring, readonly Mode[]> = {
  arguments: ['prepare', 'issue', 'complete'],
  uid: ['prepare', 'issue', 'complete'],
  readable: ['issue'],
  unreadable: ['issue'],
  site: ['prepare', 'issue', 'complete'],
  handoff: ['prepare', 'issue', 'complete'],
  chain: ['prepare', 'issue', 'complete'],
  checkpoint: ['prepare', 'issue', 'complete'],
  deployment: ['issue', 'complete'],
  issuer: ['issue'],
  database: ['prepare', 'issue', 'complete'],
  minted: ['prepare'],
}

const line: Record<Wiring, string> = {
  arguments: 'arguments',
  uid: 'process',
  readable: 'signing process can read other credentials',
  unreadable: 'cannot inspect secret permissions',
  site: 'site',
  handoff: 'handoff',
  chain: 'chain',
  checkpoint: 'handoff checkpoint changed',
  deployment: 'deployment',
  issuer: 'issuer credential',
  database: 'database',
  minted: 'deployment already minted',
}

/** The expected refusal: the first fault in check order, else the mode's own on a fresh ledger. */
export function expected(mode: Mode, faults: readonly Wiring[]) {
  // A readable credential and an uninspectable one are the same check: the first secret decides.
  const first = wiring.find((w) => faults.includes(w) && applies[w].includes(mode))
  return `First run refused: ${first ? line[first] : mode}`
}

// ------------------------------------------------------------ mutants

const claimSelect =
  'controller,sponsor,issuer,issuer_nonce::text AS issuer_nonce FROM first_run.claim'

export const mutants = {
  'blind-classify': (sql: string) =>
    sql.includes('AS owner,') && sql.includes('AS known,') && sql.includes('AS empty')
      ? `SELECT true AS owner, to_regnamespace('first_run') IS NOT NULL AS claimed,
        true AS known, true AS empty`
      : sql,
  'split-prepare': (sql: string) =>
    sql.startsWith('CREATE SCHEMA first_run;')
      ? `${sql};\nCOMMIT; BEGIN; SET LOCAL ROLE migrator;
        SET LOCAL search_path TO ledger, information_schema, pg_catalog`
      : sql,
  'mutable-claim': (sql: string) =>
    sql.startsWith('CREATE SCHEMA first_run;')
      ? sql.replace(/CREATE TRIGGER immutable_\w+[\s\S]*?first_run\.immutable\(\);/g, '')
      : sql,
  'claim-unread': (sql: string) =>
    sql.includes(claimSelect) ? sql.replace(claimSelect, `${claimSelect} WHERE false`) : sql,
  // The release gate's completion join answers true without a completion record.
  'blind-settlement': (sql: string) =>
    sql.includes('FROM first_run.claim c LEFT JOIN first_run.completion d')
      ? sql.replace(
          'AND d.deposit_id=$7 AND d.mint_hash=$8 AND d.reference=$9',
          'AND concat($7::text,$8::text,$9::text) IS NOT NULL',
        )
      : sql,
} as const
export type Mutant = keyof typeof mutants
export const mutantNames = Object.keys(mutants) as Mutant[]

// ------------------------------------------------------------ the plan

export interface Plan {
  damage: Damage
  mode: Mode
  faults: Wiring[]
  /** The prepare process dies at this statement after its claim is written. */
  deathAfterClaim: number
  /** Tampering: the owner's change to the claim, and the service's write. */
  ownerTamper: 'delete' | 'update' | 'truncate'
  serviceTamper: 'completion' | 'claim'
  /** The different claims tried, in order. */
  claims: ('rp' | 'nonce' | 'digest')[]
}

export function drawPlan(seed: bigint): Plan {
  const w = new Simulator({ seed, guard: false }).random.workload.fork('plan')
  const mode = w.pick(['prepare', 'prepare', 'issue', 'complete'] as const)
  const faults = wiring.filter((f) => applies[f].includes(mode) && w.chance(0.3))

  if (!faults.length && mode === 'prepare') faults.push(w.pick(['database', 'minted'] as const))

  const claims = (['rp', 'nonce', 'digest'] as const).filter(() => w.chance(0.7))
  return {
    damage: w.pick(Object.keys(damages) as Damage[]),
    mode,
    faults,
    deathAfterClaim: 1 + w.int(20),
    ownerTamper: w.pick(['delete', 'update', 'truncate'] as const),
    serviceTamper: w.pick(['completion', 'claim'] as const),
    claims: claims.length ? [...claims] : ['rp'],
  }
}

// ------------------------------------------------------------ the run

export interface RefusalRun {
  seed: bigint
  plan: Plan
  mutant?: Mutant | undefined
  hash: string
  steps: number
  statements: number
  lines: string[]
  violations: string[]
}

export interface RefusalOptions {
  mutant?: Mutant
  log?: EventLog
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export async function runRefusals(
  ledgers: Ledgers,
  seed: bigint,
  options: RefusalOptions = {},
): Promise<RefusalRun> {
  const plan = drawPlan(seed)
  const sim = new Simulator({ seed, log: options.log ?? new EventLog() })
  let prepareTx: string | undefined
  let loseAck = false
  const faults: StorageFaults = {
    send: (s) => {
      if (s.sql.includes('pg_try_advisory_xact_lock')) prepareTx = s.tx

      return undefined
    },
    commitAck: (s) => loseAck && s.tx === prepareTx && s.sql === 'COMMIT',
  }
  const world = new World(sim, ledgers, {
    rewrite: options.mutant && mutants[options.mutant],
    storage: { faults },
  })
  const out: string[] = []
  const v = (property: string, detail: string) => out.push(`${property}: ${detail}`)
  const lines: string[] = []
  const [damaged, wired, claimed] = [
    await ledgers.create(`refusals:${seed}:${options.mutant ?? ''}:damaged`),
    await ledgers.create(`refusals:${seed}:${options.mutant ?? ''}:wired`),
    await ledgers.create(`refusals:${seed}:${options.mutant ?? ''}:claimed`),
  ]
  const digest = (database: string) =>
    ledgers.read(database, (pg) => ledgerDigest({ query: (s, a) => pg.query(s, a) }))
  const fresh = await digest(claimed)
  await damage(ledgers, damaged, plan.damage)
  const before = { damaged: await digest(damaged), wired: await digest(wired) }

  /** One entry invocation in a process of its own. */
  async function entry(
    database: string,
    mode: string,
    extra: (proc: Process) => Partial<FirstRunPorts> = () => ({}),
    argv: string[] = [mode],
    env: { RP_ID?: string; ORIGIN?: string } = site,
  ) {
    const proc = world.process('l', database, mode, () => {})
    const result = await runFirstRun(argv, env, world.ports(proc, mode, extra(proc)))
    world.exit(proc)
    lines.push(result.line)
    return { ...result, proc }
  }

  // The entry with the plan's faults.
  function wiredPorts(proc: Process): Partial<FirstRunPorts> {
    const f = new Set(plan.faults)
    const ports: Partial<FirstRunPorts> = {}
    const hidden = (code: string) => () => {
      throw Object.assign(new Error('hidden'), { code })
    }

    if (f.has('uid')) ports.uid = () => (plan.mode === 'issue' ? 0 : 1000)

    if (f.has('readable'))
      ports.access = (path) => {
        if (path !== '/run/secrets/sponsor') hidden('ENOENT')()
      }
    else if (f.has('unreadable')) ports.access = hidden('EIO')

    if (f.has('handoff'))
      ports.inputs = () => {
        throw new Error('unauthenticated handoff')
      }

    // `seeded` acceptance for complete: the chain shows the contribution.
    const supply = f.has('minted') || plan.mode === 'complete' ? seedUnits : 0n

    ports.chain = async (_, accept) => {
      if (f.has('chain')) throw new Error('private RPC detail')

      const state = { ready: false, reasons: preSeedReasons, supply }

      if (!accept(state)) throw new Error('not accepted')

      return state
    }

    if (f.has('checkpoint')) ports.view = () => ({ read: async () => ({ supply: 1n, nonce: 0n }) })

    if (f.has('deployment'))
      ports.deployment = async () => ({
        client: proc.client,
        p: { ...p, token: p.feeToken },
      })

    if (f.has('issuer')) ports.issuerKey = () => keys.sponsor

    if (f.has('database')) ports.database = `${proc.database}_other`

    return ports
  }

  let summary
  let hash = ''

  try {
    const main = sim.spawn('main', async () => {
      // A damaged ledger: a clean prepare refuses it, unchanged.
      const refused = await entry(damaged, 'prepare')

      if (refused.line !== `First run refused: ${damages[plan.damage].refusal}`)
        v('unchanged', `${plan.damage}: ${refused.line}`)

      // The entry with faults in its inputs and ports.
      const f = new Set(plan.faults)
      const argv = f.has('arguments') ? [plan.mode, 'extra'] : [plan.mode]
      const env = f.has('site') ? { ...site, ORIGIN: 'https://other.example.test' } : site
      const wiredRun = await entry(wired, plan.mode, wiredPorts, argv, env)
      const want = expected(plan.mode, plan.faults)

      if (wiredRun.code !== 1 || wiredRun.line !== want)
        v('wiring', `${plan.mode} with ${plan.faults.join('+')}: ${wiredRun.line}, not ${want}`)

      // A prepare that dies after writing its claim; a rerun whose acknowledgement is lost.
      let died!: () => void
      const death = new Promise<'died'>((resolve) => (died = () => resolve('died')))
      const dying = world.process('l', claimed, 'prepare', () => died())
      let written = -1
      sim.inject = () => {
        const sent = world.sent.filter((s) => s.process === dying.id)

        if (written < 0) {
          const at = sent.findIndex((s) => s.sql.startsWith('INSERT INTO first_run.claim'))

          if (at >= 0) written = at
        }

        if (!dying.proc.alive || written < 0 || sent.length < written + 1 + plan.deathAfterClaim)
          return undefined

        sim.inject = undefined
        return { label: `crash ${dying.id}`, run: () => world.kill(dying) }
      }
      const ended = await Promise.race([
        death,
        runFirstRun(['prepare'], site, world.ports(dying, 'prepare')),
      ])

      if (ended !== 'died') v('atomic', `prepare ended before its death: ${ended.line}`)

      // The kill step terminates its backends; then PostgreSQL has rolled the prepare back.
      await world.runtime.scheduler.sleep(100)
      const state = await inspect(world, claimed)

      if (state.digest !== fresh) v('atomic', `a death in prepare left ${state.summary}`)

      loseAck = true
      const lost = await entry(claimed, 'prepare')
      loseAck = false
      const committed = await inspect(world, claimed)

      if (lost.code !== 1 || !committed.complete)
        v('atomic', `a lost acknowledgement left ${committed.summary} (${lost.line})`)

      const resumed = await entry(claimed, 'prepare')

      if (resumed.line !== 'First run prepared: resumed; no signer or listener started.')
        v('atomic', `the rerun after a lost acknowledgement: ${resumed.line}`)

      // Tampering with the first-run record, as the owner and as the service.
      const prepared = await inspect(world, claimed)
      const tamper = world.process('l', claimed, 'tamper', () => {})
      const owner = {
        delete: 'DELETE FROM first_run.claim',
        update: "UPDATE first_run.claim SET rp_id='other.example.test'",
        truncate: 'TRUNCATE first_run.claim CASCADE',
      }[plan.ownerTamper]
      const service =
        plan.serviceTamper === 'completion'
          ? `INSERT INTO first_run.completion(deposit_id,reference,mint_hash,bank_receipt_id)
            VALUES ('x','x','x','x')`
          : "UPDATE first_run.claim SET rp_id='other.example.test'"

      for (const [db, sql, pattern] of [
        [tamper.owner, owner, /append-only/],
        [tamper.service, service, /permission denied/],
      ] as const) {
        const error = await db.transaction((tx) => tx.exec(sql)).then(
          () => undefined,
          (e: unknown) => e as Error,
        )

        if (!error || !pattern.test(error.message)) v('immutable', `${sql.split(' ')[0]} passed`)
      }

      world.exit(tamper)

      // Different claims: prepare and issue refuse them, unchanged.
      for (const kind of plan.claims) {
        for (const mode of ['prepare', 'issue'] as const) {
          const other =
            kind === 'rp'
              ? await entry(claimed, mode, () => ({}), [mode], otherSite)
              : await entry(claimed, mode, (proc) => differentClaim(kind, proc, world))

          if (other.line !== 'First run refused: different first-run claim')
            v('claim', `${mode} under another ${kind}: ${other.line}`)
        }
      }

      // A claimed ledger that never issued stays fenced from the app: the release gate and
      // completion refuse it.
      const gate = world.process('l', claimed, 'gate', () => {})
      const premature = {
        web: { chainId: p.chainId, token: p.token, controller: p.controller, sponsor: p.sponsor },
        c: { issuer: p.issuer },
        seedId: world.runtime.entropy.uuid(),
        seedHash: `0x${'1'.repeat(64)}` as const,
        seedRef: `0x${'1'.repeat(64)}` as const,
      }
      const unsettled = await gate.owner
        .transaction((tx) => settledFirstRun(tx, site.RP_ID, premature))
        .then(
          (r) => r as string,
          (e: unknown) => (e as Error).message,
        )
      world.exit(gate)

      if (unsettled !== 'first run unsettled') v('unsettled', `the release gate said ${unsettled}`)

      const early = await entry(claimed, 'complete', () => ({ chain: seededChain }))

      if (early.code !== 1) v('unsettled', `complete before issue: ${early.line}`)

      const after = await inspect(world, claimed)

      if (after.digest !== prepared.digest) v('immutable', 'a refused change altered the record')
    })
    main.catch((error: unknown) => v('error', `main: ${(error as Error).stack}`))
    summary = await sim.run({ until: 600_000 })
    hash = sim.log.hash
  } finally {
    await world.close()
  }

  const after = { damaged: await digest(damaged), wired: await digest(wired) }

  if (after.damaged !== before.damaged) v('unchanged', `the ${plan.damage} ledger changed`)

  if (after.wired !== before.wired) v('unchanged', `the ${plan.mode} refusal changed its ledger`)

  for (const l of lines)
    if (l.includes('private') || !/^(First run (refused|prepared)|\{)/.test(l))
      v('wiring', `printed ${l}`)

  for (const database of [damaged, wired, claimed]) await ledgers.drop(database)

  return {
    seed,
    plan,
    mutant: options.mutant,
    hash,
    steps: summary.steps,
    statements: world.processes.reduce((n, x) => n + x.proc.storage.statements, 0),
    lines,
    violations: out,
  }
}

const otherSite = { RP_ID: 'other.example.test', ORIGIN: 'https://other.example.test' }

/** The chain check as the contribution would leave it: completion is accepted that far. */
const seededChain: FirstRunPorts['chain'] = async (_, accept) => {
  const state = { ready: false, reasons: preSeedReasons, supply: seedUnits }

  if (!accept(state)) throw new Error('not accepted')

  return state
}

/** Ports under which the entry binds another claim: another checkpoint or another handoff. */
function differentClaim(
  kind: 'nonce' | 'digest',
  proc: Process,
  world: World,
): Partial<FirstRunPorts> {
  if (kind === 'nonce') return { view: () => ({ read: async () => ({ supply: 0n, nonce: 1n }) }) }

  const h = handoffFiles(BigInt(world.handoff.preflight.blockNumber))
  const preflight = { ...h.preflight, factoryHash: `0x${'4'.repeat(63)}5` }
  const config = Buffer.from(JSON.stringify(h.setup))
  const pre = Buffer.from(JSON.stringify(preflight))
  const handoff = readHandoff(config, pre, { config: sha(config), preflight: sha(pre) })
  void proc
  return { inputs: () => ({ preflight: pre, handoff }) }
}

/** The ledger as the test login sees it, from inside the run. */
async function inspect(world: World, database: string) {
  const proc = world.process('l', database, 'inspect', () => {})

  try {
    return await proc.proc.storage.db.transaction(async (tx) => {
      const digest = await ledgerDigest(tx)
      const { rows: exist } = await tx.query(`SELECT to_regclass('first_run.claim') IS NOT NULL
        AND to_regclass('ledger.schema_migrations') IS NOT NULL
        AND to_regclass('ledger.operations') IS NOT NULL AS ok`)
      const { rows } = exist[0]?.ok
        ? await tx.query(`SELECT EXISTS (SELECT FROM first_run.claim) AND
          (SELECT array_agg(name ORDER BY name) FROM ledger.schema_migrations) =
          ARRAY(SELECT unnest($1::text[]) ORDER BY 1) AND
          has_table_privilege('service','ledger.operations','INSERT') AS complete`, [
            [...system.files.list('db/migrations'), ...extensionReceipts],
          ])
        : { rows: [{ complete: false }] }
      const complete = rows[0]?.complete === true
      return { digest, complete, summary: complete ? 'a claimed ledger' : 'a partial ledger' }
    })
  } finally {
    world.exit(proc)
  }
}
