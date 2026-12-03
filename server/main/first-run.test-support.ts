import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { Pool, type PoolConfig } from 'pg'
import { keccak256, toHex, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Actions } from 'viem/tempo'
import { requireThat } from '../../chain/deploy/network.ts'
import { address } from '../../chain/protocol.ts'
import { postgres, type Database, type Sql } from '../../db/index.ts'
import { freshPGlite } from '../../db/test-database.ts'
import {
  runFirstRun,
  type FirstRunPorts,
  type Ledger,
} from '../../deploy/runtime/first-run-lane.ts'
import { release, site } from '../../deploy/runtime/config.ts'
import type { SheetChain } from '../../deploy/runtime/sheet.ts'
import { paymentChain } from '../../integration/payment-chain.test-support.ts'
import { Diagnostics } from '../observability/diagnostics.ts'
import { migrateService } from '../storage/migration.ts'
import { publicPin } from './app.ts'
import { payments } from './composition.ts'
import { sponsorPolicy } from './config.ts'
import { withFence } from './fence.ts'
import {
  completeFirstRun,
  issueFirstRun,
  nativeServer,
  prepareFirstRun,
  readHandoff,
  seedLane,
  seedUnits,
  settledFirstRun,
  type Claim,
  type Fence,
  type IssuerView,
  type LanePorts,
} from './first-run.ts'
import { checkServiceLedger, runCheckedService } from './protected.ts'
import type { Deployment } from './ports.ts'
import { system } from '../../shared/runtime/index.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

const files = system.files

// Shared first-run suite. deploy/first-run.test.ts runs it on PGlite (one connection, role
// switching, no version, durability, fence or login evidence). server/main/first-run.database
// .test.ts runs it on a disposable native PostgreSQL 18.7 server with real logins.
export interface Fixture {
  name: string
  native: boolean
  owner: Database
  db: Database
  fence: Fence
  ledger: FirstRunPorts['ledger']
  close(): Promise<void>
}

const roleWrapper = (base: Database, role: 'migrator' | 'service'): Database => ({
  transaction: (work) =>
    base.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE ${role}; SET LOCAL search_path TO ledger`)
      return work(tx)
    }),
})

function ports(owner: Database, db: Database, fence: Fence): FirstRunPorts['ledger'] {
  return (role, work) => work({ db: role === 'migrator' ? owner : db, fence } satisfies Ledger)
}

// init.sql's database-level statements, without its password-file role creation.
function initStatements(database: string) {
  const text = readFileSync('deploy/init.sql', 'utf8')
  const tail = text.slice(text.indexOf('END $$;') + 'END $$;'.length)
  requireThat(tail.includes('CREATE SCHEMA ledger AUTHORIZATION migrator'), 'init.sql shape')
  return tail.replaceAll('demousd', database)
}

export async function pgliteFixture(): Promise<Fixture> {
  const pg = await freshPGlite()
  const name = (await pg.query<{ n: string }>('SELECT current_database() AS n')).rows[0]!.n
  await pg.exec(`CREATE ROLE migrator; CREATE ROLE service; ${initStatements(name)}`)
  const base: Database = {
    transaction: (work) =>
      pg.transaction((tx) =>
        work({
          query: (s, a) => tx.query(s, a),
          exec: async (s) => {
            await tx.exec(s)
          },
        }),
      ),
  }
  const owner = roleWrapper(base, 'migrator'),
    db = roleWrapper(base, 'service')
  const fence: Fence = (work) => work()
  return {
    name,
    native: false,
    owner,
    db,
    fence,
    ledger: ports(owner, db, fence),
    close: () => pg.close(),
  }
}

// Safe native test target. Disposable intent is the existing project contract: a test command
// receives DATABASE_URL only for a dedicated disposable PostgreSQL 18.7 test server, scoped to
// that command (tools/ci/gate.py). Any such
// lane qualifies (the gate's demousd_test, a reproduce.sh-style loopback Docker container or a
// host-provisioned server); no database, login or directory name is required. Before any
// effect the suite checks what it can: a plain postgres URL to a loopback host, without query
// parameters, fragment or PGOPTIONS that could redirect the connection or change the session.
const loopbackHosts = new Map([
  ['127.0.0.1', '127.0.0.1'],
  ['localhost', 'localhost'],
  ['[::1]', '::1'],
])

export function nativeTarget(url: string, options = process.env.PGOPTIONS) {
  const target = new URL(url)
  assert.ok(['postgres:', 'postgresql:'].includes(target.protocol), 'postgres URL required')
  const host = loopbackHosts.get(target.hostname)
  assert.ok(host, 'native first-run suite requires a loopback PostgreSQL server')
  assert.ok(!target.search && !target.hash && !options, 'no URL parameters or PGOPTIONS')
  assert.match(target.pathname, /^\/[A-Za-z0-9_-]+$/, 'one named database required')
  const port = Number(target.port || 5432)
  assert.ok(Number.isSafeInteger(port) && port > 0 && port < 65536, 'invalid port')
  return { href: target.href, host, port }
}

// The connected server must be PostgreSQL 18.7 and the login a superuser: the suite creates
// two cluster-global logins and its own databases. Pre-existing `migrator` or `service` roles
// are refused, never adopted, so a cluster holding a real ledger's roles is untouched.
export function disposableServer(row: Record<string, unknown> | undefined) {
  assert.equal(row?.version, '180007', 'native first-run suite requires PostgreSQL 18.7')
  assert.equal(row.superuser, true, 'native first-run suite requires a superuser test login')
  assert.equal(row.taken, false, 'refusing to adopt existing migrator/service roles')
}

// pg-pool 3.14 resolves `end()` once every client is released and asked to terminate, not once
// its socket has closed: `_remove` calls `client.end()` without awaiting it. Until its backend
// exits it is a user of its database. The former teardown then ran DROP DATABASE WITH (FORCE).
// PostgreSQL stops sending messages once it has read Terminate, so FATAL 57P01 "terminating
// connection due to administrator command" can reach only a client whose backend has not yet
// read Terminate, or an idle client never ended. pg reports that as an idle pool error; without
// a listener it is an uncaught exception charged to whichever test is running. This is the
// likely cause of the CI failures, not one confirmed on a native server.
//
// An owned pool records every pool error. Its `close()` ends the pool and waits for every socket
// it opened to close, both within one deadline: a client never released would otherwise stall
// `end()` forever. Errors are thrown by `close()`, never swallowed.
export function ownedPool(config: PoolConfig, deadlineMs = 10_000) {
  assert.ok(Number.isSafeInteger(deadlineMs) && deadlineMs > 0, 'drain deadline required')
  const pool = new Pool(config)
  const errors: Error[] = []
  const open = new Set<Promise<void>>()
  pool.on('error', (error) => {
    errors.push(error)
  })

  // Bounded by `max` live clients; each entry is forgotten when its socket closes.
  pool.on('connect', (client) => {
    const closed = new Promise<void>((resolve) => client.once('end', () => resolve()))
    open.add(closed)
    void closed.then(() => open.delete(closed))
  })

  let closing: Promise<void> | undefined
  const drain = async () => {

    // The deadline starts before `end()`, which waits for every checked-out client. After
    // `end()` resolves no client can connect, so `open` holds only sockets still closing.
    const deadline = new AbortController()
    const late = sleep(deadlineMs, undefined, { signal: deadline.signal }).then(
      () =>
        `PostgreSQL pool not drained after ${deadlineMs} ms: ${pool.totalCount} clients ` +
        `(${pool.idleCount} idle), ${open.size} connections open`,
    )
    const ended = pool.end().then(() => Promise.all(open).then(() => undefined))
    let timeout: string | undefined

    try {
      timeout = await Promise.race([ended, late])
    } finally {
      deadline.abort()
    }

    // A timeout carries the pool errors recorded so far rather than losing them.
    if (timeout !== undefined) throw new AggregateError(errors, timeout)

    assert.equal(open.size, 0, 'every owned PostgreSQL connection closed')

    if (errors.length > 0) throw new AggregateError(errors, 'unexpected PostgreSQL pool error')
  }

  // Idempotent: a second close observes the first outcome and never ends the pool twice.
  return { pool, errors, close: () => (closing ??= drain()) }
}

type OwnedPool = ReturnType<typeof ownedPool>

// Runs `cleanup` whether or not `work` failed and returns every failure, oldest first, so a
// cleanup failure never replaces the failure that triggered it.
export async function settle(
  work: () => Promise<unknown>,
  cleanup: () => Promise<unknown>,
  failures: unknown[] = [],
) {
  try {
    await work()
  } catch (error) {
    failures.push(error)
  }

  try {
    await cleanup()
  } catch (error) {
    failures.push(error)
  }

  return failures
}

// Drains every pool even when one fails; all failures are reported together.
async function closeAll(pools: OwnedPool[], failures: unknown[] = []) {
  for (const result of await Promise.allSettled(pools.map((p) => p.close()))) {
    if (result.status === 'rejected') failures.push(result.reason)
  }

  return failures
}

function raise(failures: unknown[], message: string) {
  if (failures.length === 1) throw failures[0]

  if (failures.length > 1) throw new AggregateError(failures, message)
}

// At most this many ledgers may be open at once; the suite needs two.
const ledgerLimit = 4

// Creates the cluster-global migrator and service logins and drops only what it created.
export async function nativeCluster(url: string) {
  const location = nativeTarget(url)
  const admin = ownedPool({
    connectionString: location.href,
    max: 1,
    connectionTimeoutMillis: 3000,
  })
  const passwords = {
    migrator: randomBytes(24).toString('hex'),
    service: randomBytes(24).toString('hex'),
  }
  const roles: string[] = []
  const dropRoles = async () => {

    // At most the two roles above, newest first; each is forgotten only after its drop.
    while (roles.length > 0) {
      await admin.pool.query(`DROP ROLE ${roles.at(-1)}`)
      roles.pop()
    }
  }

  try {
    const { rows } = await admin.pool.query(`SELECT
      current_setting('server_version_num') AS version,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
      EXISTS (SELECT FROM pg_roles WHERE rolname IN ('migrator','service')) AS taken`)
    disposableServer(rows[0])

    // A concurrent creator makes CREATE ROLE fail; an existing role is never adopted.
    for (const [role, password] of Object.entries(passwords)) {
      await admin.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)
      roles.push(role)
    }
  } catch (error) {
    const failures = await settle(dropRoles, admin.close, [error])
    throw failures.length === 1
      ? error
      : new AggregateError(failures, 'native first-run cluster setup failed')
  }

  // Each created database with its owned pools. Teardown drains those pools and only then
  // drops the database without FORCE: a connection this suite does not own makes the drop
  // fail visibly instead of being terminated.
  const ledgers = new Map<string, OwnedPool[]>()
  const drop = async (name: string) => {
    const pools = ledgers.get(name)
    assert.ok(pools, 'only a database this cluster created is dropped')
    const failures = await closeAll(pools)

    try {
      await admin.pool.query(`DROP DATABASE ${name}`)
      ledgers.delete(name)
    } catch (error) {
      failures.push(error)
    }

    raise(failures, `teardown of ${name} failed`)
  }

  async function ledger(): Promise<Fixture> {
    assert.ok(ledgers.size < ledgerLimit, 'too many open first-run ledgers')
    const name = 'first_run_' + randomUUID().replaceAll('-', '')
    await admin.pool.query(`CREATE DATABASE ${name}`)
    const pools: OwnedPool[] = []
    ledgers.set(name, pools)
    const target = new URL(location.href)
    target.pathname = '/' + name
    assert.equal(target.search + target.hash, '')
    const setup = ownedPool({ connectionString: target.href, max: 1 })
    pools.push(setup)

    // The database stays registered on failure, so cluster teardown retries its drop.
    const failures = await settle(() => setup.pool.query(initStatements(name)), setup.close)
    raise(failures, `initialization of ${name} failed`)

    const login = (role: 'migrator' | 'service', max: number) => {
      const owned = ownedPool({
        host: location.host,
        port: location.port,
        database: name,
        user: role,
        password: passwords[role],
        max,
        connectionTimeoutMillis: 3000,
        options: '-c search_path=ledger',
      })
      pools.push(owned)
      return owned.pool
    }
    const migrator = login('migrator', 1),
      service = login('service', 8)
    const owner = postgres(migrator),
      db = postgres(service)
    const fence: Fence = (work) => withFence(service, work, system)
    let closing: Promise<void> | undefined
    return {
      name,
      native: true,
      owner,
      db,
      fence,
      ledger: ports(owner, db, fence),
      close: () => (closing ??= drop(name)),
    }
  }

  return {
    ledger,
    async close() {
      const failures: unknown[] = []

      // Databases left by a failed fixture setup or teardown: drain, then retry the drop.
      // Deleting the current key during Map iteration is well defined; at most `ledgerLimit`.
      for (const name of ledgers.keys()) {
        try {
          await drop(name)
        } catch (error) {
          failures.push(error)
        }
      }

      try {
        await dropRoles()
      } catch (error) {
        failures.push(error)
      }

      await closeAll([admin], failures)
      raise(failures, 'native first-run cluster teardown failed')
    },
  }
}

const addr = (n: number) => address(toHex(n, { size: 20 }), 'fixture')
const hash = (n: bigint) => toHex(n, { size: 32 })
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const count = async (db: Database, table: string) =>
  Number((await db.transaction((tx) => tx.query(`SELECT count(*) AS n FROM ${table}`))).rows[0]!.n)
const claimed = async (owner: Database) =>
  (await owner.transaction((tx) => tx.query(`SELECT to_regnamespace('first_run') AS n`))).rows[0]!
    .n !== null
const immediate = { rounds: 30, pause: async () => {} }
const once = { rounds: 1, pause: async () => {} }
const preSeedReasons = ['insufficient demousd sponsor float']

// Synthetic in-memory actors and a fixture chain only. No live key, RPC or transaction.
export function deployment() {
  const issuer = generatePrivateKey(),
    sponsor = generatePrivateKey()
  const p: Deployment = {
    issuer: privateKeyToAccount(issuer).address,
    sponsor: privateKeyToAccount(sponsor).address,
    chainId: 42431,
    controller: addr(10),
    token: addr(11),
    feeToken: addr(12),
    feeSymbol: 'testUSD',
    startBlock: 7n,
    nonceKey: 2n,
    maxFeeUnits: feeUnits(100000n),
  }
  const setup = {
    chainId: 42431,
    issuer: p.issuer,
    sponsor: p.sponsor,
    deployer: addr(1),
    treasury: addr(2),
    admin: addr(3),
    validatorToken: p.feeToken,
    salt: hash(2n),
    minGas: '1',
    minReserve: '1',
    minSponsor: '1',
  }
  const preflight = {
    chainId: 42431,
    ready: false,
    reasons: preSeedReasons,
    lpPlannerId: 'moderato:42431:tip-1035:fee-manager-mint-only:v1',
    state: { supply: '0', issuer: p.issuer, decimals: 6 },
    feeRoute: { validatorToken: p.feeToken, validator: addr(13) },
    token: p.token,
    controller: p.controller,
    blockNumber: '8',
    blockHash: hash(8n),
    startBlock: '7',
    factoryHash: hash(4n),
    controllerHash: hash(3n),
    liquidityHash: hash(5n),
    liquidityAtReceipt: { blockNumber: '7', blockHash: hash(7n) },
  }
  return { issuer, sponsor, p, setup, preflight }
}

export function handoffOf(setup: object, preflight: object) {
  const config = Buffer.from(JSON.stringify(setup))
  const pre = Buffer.from(JSON.stringify(preflight))
  return readHandoff(config, pre, { config: sha(config), preflight: sha(pre) })
}

function sheetChain(rpc: ReturnType<typeof paymentChain>): SheetChain {
  return {
    inventory: async (_, pin, accounts) => ({
      blockHash: pin.hash,
      head: await rpc.source.head(),
      supply: tokenUnits(rpc.supply()),
      balances: new Map(accounts.map((a) => [a, tokenUnits(rpc.balance(a))])),
      lpShares: 0n,
      lpSupply: 0n,
      poolId: hash(9n),
    }),
    head: async () => {
      const number = await rpc.source.head()
      return { number, timestamp: number }
    },
    block: async (number) => ({ number, hash: hash(number), timestamp: number }),
  }
}

// One fixture chain shared by any number of ledgers. The issuer view reads the fixture
// nonce manager through viem; the handoff anchor block is the zero-supply, zero-nonce state.
function world() {
  const { issuer, sponsor, p, setup, preflight } = deployment()
  const handoff = handoffOf(setup, preflight)
  const rpc = paymentChain(p)
  const view: IssuerView = {
    async read(block) {
      if (block !== 'latest') {
        assert.equal(block, handoff.block)
        return { supply: 0n, nonce: 0n }
      }

      const nonce = await Actions.nonce.getNonce(rpc.client, { account: p.issuer, nonceKey: 2n })
      return { supply: rpc.supply(), nonce: BigInt(nonce) }
    },
  }
  const claim: Claim = { rp: 'bank.example.test', handoff, nonce: 0n }
  const lane = (f: Fixture, extra: LanePorts = {}) =>
    seedLane(f.db, claim, p, rpc.client, issuer, system, {
      source: rpc.source,
      network: rpc.network,
      view,
      ...extra,
    })
  return { issuer, sponsor, p, setup, preflight, handoff, rpc, view, claim, lane }
}

type World = ReturnType<typeof world>

function entryPorts(f: Fixture, w: World): FirstRunPorts {
  return {
    runtime: system,
    database: f.name,
    uid: () => 0,
    access: () => {
      throw Object.assign(new Error('fixture hidden'), { code: 'ENOENT' })
    },
    inputs: () => ({ preflight: Buffer.from(JSON.stringify(w.preflight)), handoff: w.handoff }),
    async chain(_, accept) {
      const state = { ready: false, reasons: preSeedReasons, supply: w.rpc.supply() }
      requireThat(accept(state), 'not ready')
      return state
    },
    deployment: async () => ({ client: w.rpc.client, p: w.p }),
    view: () => w.view,
    issuerKey: () => w.issuer,
    ledger: f.ledger,
    sheet: () => sheetChain(w.rpc),
    lane: { source: w.rpc.source, network: w.rpc.network },
    pace: immediate,
  }
}

async function nothingIssued(f: Fixture) {
  for (const table of ['operations', 'bank_movements', 'signed_attempts']) {
    assert.equal(await count(f.db, table), 0, table)
  }
}

export function firstRunSuite(fixture: () => Promise<Fixture>) {
  test('used, migrated or ambiguous databases are refused unchanged', async (t) => {
    const { claim } = world()
    const cases: [string, (f: Fixture) => Promise<unknown>, RegExp][] = [
      [
        'stray ledger table',
        (f) => f.owner.transaction((tx) => tx.exec('CREATE TABLE x(n int)')),
        /used/,
      ],
      ['standalone migration', (f) => migrateService(f.owner, files), /used database/],
      [
        'foreign schema',
        (f) => f.owner.transaction((tx) => tx.exec('CREATE SCHEMA report_x')),
        /ambiguous database/,
      ],
    ]

    for (const [label, damage, refusal] of cases) {
      await t.test(label, async () => {
        const f = await fixture()

        try {
          await damage(f)
          await assert.rejects(prepareFirstRun(f.owner, claim, 0n, files), refusal)
          assert.equal(await claimed(f.owner), false)
        } finally {
          await f.close()
        }
      })
    }
  })

  test('stalled or expired issuer outcomes refuse instead of pending again', async (t) => {
    const f = await fixture()
    t.after(f.close)
    const w = world()
    const quiet = { ...w.lane(f), send: async () => {} }
    assert.equal(await prepareFirstRun(f.owner, w.claim, 0n, files), 'initialized')
    const pending = await issueFirstRun(f.db, w.claim, quiet, f.fence, once, files)
    assert.equal(pending.state, 'pending')

    // The signed attempt expires unmined: refused, never pending again, even when the outbox
    // cannot reach its own expiry check (for example, every receipt lookup fails).
    const clock = () => Math.floor(Date.now() / 1000) + 1000
    const later = { ...w.lane(f, { now: clock }), send: async () => {} }
    await assert.rejects(
      issueFirstRun(f.db, w.claim, later, f.fence, once, files),
      /issuer reconciliation required/,
    )

    // Fault injection through the service's own UPDATE(state) grant on mint_jobs.
    await f.db.transaction((tx) =>
      tx.query(`UPDATE mint_jobs SET state='stalled' WHERE operation_id=$1`, [pending.id]),
    )
    await assert.rejects(
      issueFirstRun(f.db, w.claim, quiet, f.fence, once, files),
      /reconciliation required/,
    )
    assert.equal(w.rpc.control.broadcasts, 0)
    assert.equal(await count(f.db, 'signed_attempts'), 1)
  })

  test('a reverted receipt for the stored attempt is never this ledger mint', async (t) => {
    const f = await fixture()
    t.after(f.close)
    const w = world()
    await prepareFirstRun(f.owner, w.claim, 0n, files)
    const quiet = { ...w.lane(f), send: async () => {} }
    assert.equal((await issueFirstRun(f.db, w.claim, quiet, f.fence, once, files)).state, 'pending')
    const { rows } = await f.db.transaction((tx) =>
      tx.query(`SELECT network_hash::text AS hash FROM signed_attempts`),
    )
    assert.equal(rows.length, 1)
    const stored = rows[0]!.hash as Hex
    type Receipt = Awaited<ReturnType<typeof w.rpc.source.receipt>>
    const receipt = (status: string) => ({
      ...w.rpc.source,
      receipt: async (h: Hex) =>
        (h === stored ? { transactionHash: h, status, logs: [] } : null) as unknown as Receipt,
    })
    assert.equal(await w.lane(f, { source: receipt('success') }).mined(stored), true)
    assert.equal(await w.lane(f, { source: receipt('reverted') }).mined(stored), false)

    // The nonce was consumed and the supply matches, but the stored transaction reverted:
    // some other transaction minted. Refused for reconciliation, never pending or finalized.
    const reverted = {
      ...w.lane(f, { source: receipt('reverted') }),
      send: async () => {},
      observe: async () => ({ supply: seedUnits, nonce: w.claim.nonce + 1n }),
    }
    await assert.rejects(
      issueFirstRun(f.db, w.claim, reverted, f.fence, once, files),
      /issuer reconciliation required/,
    )
    assert.equal(await count(f.db, 'signed_attempts'), 1)
    assert.equal(await count(f.db, 'delivery_receipts'), 0)
    assert.equal(w.rpc.control.broadcasts, 0)
  })

  test('a second ledger from the same handoff cannot mint after the first', async (t) => {
    const a = await fixture()
    t.after(a.close)
    const b = await fixture()
    t.after(b.close)
    const w = world()
    assert.equal(await prepareFirstRun(a.owner, w.claim, 0n, files), 'initialized')
    assert.equal(await prepareFirstRun(b.owner, w.claim, 0n, files), 'initialized')
    assert.equal(
      (await issueFirstRun(a.db, w.claim, w.lane(a), a.fence, immediate, files)).state,
      'finalized',
    )
    assert.equal(w.rpc.supply(), seedUnits)

    // Seeded supply without this ledger's own stored attempt: refused before any write.
    await assert.rejects(
      issueFirstRun(b.db, w.claim, w.lane(b), b.fence, immediate, files),
      /issuer changed since handoff/,
    )
    await nothingIssued(b)
    await assert.rejects(
      completeFirstRun(b.db, b.owner, w.claim, b.fence, sheetChain(w.rpc), files),
    )
    assert.equal(await count(b.owner, 'first_run.completion'), 0)
    assert.equal(w.rpc.supply(), seedUnits)
    assert.equal(w.rpc.history.length, 1)
  })

  test('the issuer guard runs immediately before the first signature', async (t) => {
    const a = await fixture()
    t.after(a.close)
    const b = await fixture()
    t.after(b.close)
    const w = world()
    await prepareFirstRun(a.owner, w.claim, 0n, files)
    await prepareFirstRun(b.owner, w.claim, 0n, files)
    const laneB = w.lane(b)

    // Ledger A mints after B's entry check but before B signs.
    const racing = {
      ...laneB,
      async deposit() {
        const funded = await laneB.deposit()
        await issueFirstRun(a.db, w.claim, w.lane(a), a.fence, immediate, files)
        return funded
      },
    }
    await assert.rejects(
      issueFirstRun(b.db, w.claim, racing, b.fence, immediate, files),
      /issuer changed since handoff/,
    )
    assert.equal(await count(b.db, 'operations'), 1)
    assert.equal(await count(b.db, 'signed_attempts'), 0)
    assert.equal(w.rpc.supply(), seedUnits)
    assert.equal(w.rpc.history.length, 1)
  })

  test('two ledgers signing the same checkpoint nonce mint at most once', async (t) => {
    const a = await fixture()
    t.after(a.close)
    const b = await fixture()
    t.after(b.close)
    const w = world()
    await prepareFirstRun(a.owner, w.claim, 0n, files)
    await prepareFirstRun(b.owner, w.claim, 0n, files)

    // Both sign while the chain is untouched; neither transaction has been broadcast yet.
    for (const f of [a, b]) {
      const quiet = { ...w.lane(f), send: async () => {} }
      assert.equal(
        (await issueFirstRun(f.db, w.claim, quiet, f.fence, once, files)).state,
        'pending',
      )
    }

    assert.equal(
      (await issueFirstRun(a.db, w.claim, w.lane(a), a.fence, immediate, files)).state,
      'finalized',
    )

    // B's stored attempt can never execute: its nonce was consumed by A's transaction.
    await assert.rejects(
      issueFirstRun(b.db, w.claim, w.lane(b), b.fence, immediate, files),
      /issuer reconciliation required/,
    )
    assert.equal(await count(b.db, 'signed_attempts'), 1)
    assert.equal(w.rpc.control.broadcasts, 1)
    assert.equal(w.rpc.supply(), seedUnits)
  })

  test('accepted bytes with a lost acknowledgement are never signed again', async (t) => {
    const f = await fixture()
    t.after(f.close)
    const w = world()
    const sent: Hex[] = []
    await prepareFirstRun(f.owner, w.claim, 0n, files)
    const lossy = {
      ...w.rpc.network,
      async send(raw: Hex, mayFallback: () => Promise<boolean>) {
        sent.push(raw)
        await w.rpc.network.send(raw, mayFallback)
        throw new Error('fixture acknowledgement lost')
      },
    }
    const blind = { ...w.lane(f, { network: lossy }), settle: async () => 'caught-up' as const }
    assert.equal((await issueFirstRun(f.db, w.claim, blind, f.fence, once, files)).state, 'pending')
    assert.equal(w.rpc.supply(), seedUnits)

    // The outbox's next receipt and lookup are lost too, so it resends: only the stored bytes.
    // The rejected duplicate (nonce already used) changes nothing. Due now via the service grant.
    await f.db.transaction((tx) => tx.query(`UPDATE signed_attempts SET next_run_at=now()`))
    let lost = 2
    const lagging = {
      ...w.rpc.network,
      lookup: async (h: Hex) => (lost-- > 0 ? 'absent' : w.rpc.network.lookup(h)),
      async send(raw: Hex, mayFallback: () => Promise<boolean>) {
        sent.push(raw)
        return w.rpc.network.send(raw, mayFallback)
      },
    }
    const amnesiac = {
      ...w.rpc.source,
      receipt: async (h: Hex) => (lost-- > 0 ? null : w.rpc.source.receipt(h)),
    }
    const retried = { ...w.lane(f, { source: amnesiac, network: lagging }), mined: blind.mined }
    const done = await issueFirstRun(f.db, w.claim, retried, f.fence, immediate, files)
    assert.equal(done.state, 'finalized')
    const { rows } = await f.db.transaction((tx) =>
      tx.query(`SELECT encode(signed_bytes,'hex') AS bytes,network_hash::text AS hash
        FROM signed_attempts`),
    )
    assert.equal(rows.length, 1)
    assert.equal(sent.length, 2)

    for (const raw of sent) assert.equal(raw, `0x${rows[0]!.bytes}`)

    assert.equal(keccak256(sent[0]!), rows[0]!.hash)
    assert.equal(w.rpc.history.length, 1)
    assert.equal(w.rpc.supply(), seedUnits)
    assert.equal(await count(f.db, 'delivery_receipts'), 1)
  })

  test('first run reaches protected startup through the ordinary issuance lane', async (t) => {
    const f = await fixture()
    t.after(f.close)
    t.diagnostic(f.native ? `native PostgreSQL 18.7 database ${f.name}` : 'PGlite fixture only')
    const w = world()
    const { claim, p, rpc } = w
    const location = site('bank.example.test', 'https://bank.example.test')
    const chain = sheetChain(rpc)
    const lane = w.lane(f)
    const completions = () =>
      f.owner.transaction((tx) => tx.query('SELECT * FROM first_run.completion'))

    if (f.native) {
      await f.owner.transaction((tx) => nativeServer(tx, f.name))
      await f.db.transaction((tx) => nativeServer(tx, f.name))
    } else {
      await assert.rejects(
        f.owner.transaction((tx) => nativeServer(tx, f.name)),
        /native PostgreSQL 18.7 required/,
      )
    }

    // A deployment that already minted, or a crash before commit, leaves the init.sql state.
    await assert.rejects(prepareFirstRun(f.owner, claim, 1n, files), /deployment already minted/)
    const crashing: Database = {
      transaction: (work) =>
        f.owner.transaction(async (tx) => {
          await work(tx)
          throw new Error('fixture crash before commit')
        }),
    }
    await assert.rejects(prepareFirstRun(crashing, claim, 0n, files), /fixture crash/)
    assert.equal(await claimed(f.owner), false)

    // A committed prepare whose acknowledgement is lost resumes read-only.
    const lostAck: Database = {
      transaction: async (work) => {
        await f.owner.transaction(work)
        throw new Error('fixture acknowledgement lost')
      },
    }
    await assert.rejects(prepareFirstRun(lostAck, claim, 0n, files), /acknowledgement lost/)
    assert.equal(await prepareFirstRun(f.owner, claim, 0n, files), 'resumed')
    assert.equal(await prepareFirstRun(f.owner, claim, 20_000_000n, files), 'resumed')
    assert.equal(await count(f.owner, 'schema_migrations'), 10)

    for (const other of [
      { ...claim, rp: 'other.example.test' },
      { ...claim, nonce: 1n },
      { ...claim, handoff: { ...claim.handoff, digest: sha(Buffer.from('x')) } },
    ]) {
      await assert.rejects(prepareFirstRun(f.owner, other, 0n, files), /different first-run claim/)
      await assert.rejects(
        issueFirstRun(f.db, other, lane, f.fence, immediate, files),
        /different first-run claim/,
      )
    }

    await assert.rejects(
      f.owner.transaction((tx) => tx.exec('DELETE FROM first_run.claim')),
      /append-only/,
    )
    await assert.rejects(
      f.db.transaction((tx) =>
        tx.exec(`INSERT INTO first_run.completion(deposit_id,reference,
        mint_hash,bank_receipt_id) VALUES ('x','x','x','x')`),
      ),
      /permission denied/,
    )

    // The online startup gate keeps a claimed but incomplete ledger fenced.
    const premature = {
      web: { ...p },
      c: { issuer: p.issuer },
      seedId: randomUUID(),
      seedHash: hash(1n),
      seedRef: hash(1n),
    }
    await assert.rejects(
      f.owner.transaction((tx) => settledFirstRun(tx, location.rp, premature)),
      /first run unsettled/,
    )
    await assert.rejects(completeFirstRun(f.db, f.owner, claim, f.fence, chain, files))
    assert.equal((await completions()).rows.length, 0)

    await t.test('interrupted and pending issuance never duplicates effects', async () => {
      const quiet = { ...lane, send: async () => {} }
      const pending = await issueFirstRun(
        f.db,
        claim,
        quiet,
        f.fence,
        { ...once, rounds: 2 },
        files,
      )
      assert.equal(pending.state, 'pending')
      const crash = {
        ...lane,
        send: async () => {
          throw new Error('fixture crash after signing commit')
        },
      }
      await assert.rejects(
        issueFirstRun(f.db, claim, crash, f.fence, immediate, files),
        /fixture crash/,
      )

      for (const table of ['operations', 'bank_movements', 'signed_attempts']) {
        assert.equal(await count(f.db, table), 1, table)
      }

      assert.equal(rpc.control.broadcasts, 0)
      const done = await issueFirstRun(f.db, claim, lane, f.fence, immediate, files)
      assert.deepEqual(done, { state: 'finalized', id: pending.id })
      assert.equal(rpc.control.broadcasts, 1)
      assert.equal(await count(f.db, 'signed_attempts'), 1)
      assert.equal(rpc.supply(), 20_000_000n)
    })

    if (f.native) {
      await t.test('fence excludes concurrent owner and signer phases', async () => {
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        let entered!: () => void
        const inside = new Promise<void>((resolve) => (entered = resolve))
        const blocked = {
          ...lane,
          deposit: async () => {
            entered()
            await held
            return lane.deposit()
          },
        }
        const holder = issueFirstRun(f.db, claim, blocked, f.fence, immediate, files)

        // The guard timer is cancelled once unneeded; left running it kept the process alive.
        const guard = new AbortController()

        try {
          await Promise.race([
            inside,
            sleep(5000, undefined, { signal: guard.signal }).then(() =>
              assert.fail('fence not taken'),
            ),
          ])
          await assert.rejects(prepareFirstRun(f.owner, claim, 0n, files), /ledger busy/)
          await assert.rejects(
            issueFirstRun(f.db, claim, lane, f.fence, immediate, files),
            /ledger busy/,
          )
          await assert.rejects(
            completeFirstRun(f.db, f.owner, claim, f.fence, chain, files),
            /busy/,
          )
        } finally {
          guard.abort()
          release()
        }

        assert.equal((await holder).state, 'finalized')
      })
    }

    // Unbacked inventory (the chain shows no supply) refuses completion without a record.
    const unbacked: SheetChain = {
      ...chain,
      inventory: async (...args) => ({
        ...(await chain.inventory(...args)),
        supply: tokenUnits(0n),
      }),
    }
    await assert.rejects(
      completeFirstRun(f.db, f.owner, claim, f.fence, unbacked, files),
      /backing/,
    )

    // A scanner advance between the fenced report and the owner fence refuses the record.
    const drifting: Database = {
      transaction: async (work) => {
        rpc.control.advance(1n)
        await lane.settle()
        return f.owner.transaction(work)
      },
    }
    await assert.rejects(
      completeFirstRun(f.db, drifting, claim, f.fence, chain, files),
      /ledger changed/,
    )
    assert.equal((await completions()).rows.length, 0)

    // A committed completion whose acknowledgement is lost is found again, never duplicated.
    const lostCompletion: Database = {
      transaction: async (work) => {
        await f.owner.transaction(work)
        throw new Error('fixture acknowledgement lost')
      },
    }
    await assert.rejects(
      completeFirstRun(f.db, lostCompletion, claim, f.fence, chain, files),
      /acknowledgement lost/,
    )
    assert.equal((await completions()).rows.length, 1)
    const proof = await completeFirstRun(f.db, f.owner, claim, f.fence, chain, files)
    assert.deepEqual(Object.keys(proof).sort(), [
      'bankReceiptId',
      'depositId',
      'ref',
      'seedUnits',
      'sponsor',
      'sponsorMintHash',
    ])
    assert.equal(proof.seedUnits, '20000000')
    assert.equal(proof.sponsor, p.sponsor.toLowerCase())
    assert.equal(proof.sponsorMintHash, rpc.history[0]!.transactionHash)

    // Repeating every phase after completion is a no-op with the same evidence.
    assert.equal(await prepareFirstRun(f.owner, claim, 20_000_000n, files), 'resumed')
    assert.equal(
      (await issueFirstRun(f.db, claim, lane, f.fence, immediate, files)).state,
      'finalized',
    )
    assert.deepEqual(await completeFirstRun(f.db, f.owner, claim, f.fence, chain, files), proof)
    assert.equal(rpc.control.broadcasts, 1)
    assert.equal((await completions()).rows.length, 1)
    assert.equal(await count(f.db, 'bank_movements'), 1)

    // Bootstrap publishes the manifest from this proof; startup then uses the actual gates.
    const pin = publicPin(p)
    const manifest = Buffer.from(
      JSON.stringify({
        ...pin,
        pins: { viem: '2.58.0', vyper: '0.4.3' },
        explorerBase: pin.explorer,
        schemaVersion: 1,
        ready: true,
        startBlock: w.preflight.startBlock,
        blockNumber: w.preflight.blockNumber,
        blockHash: w.preflight.blockHash,
        liquidityHash: w.preflight.liquidityHash,
        liquidityAtReceipt: w.preflight.liquidityAtReceipt,
        controllerHash: w.preflight.controllerHash,
        factoryHash: w.preflight.factoryHash,
        deployer: w.setup.deployer,
        treasury: w.setup.treasury,
        state: { issuer: p.issuer, admin: w.setup.admin },
        feeRoute: { validatorToken: p.feeToken },
        sponsorSeed: {
          depositId: proof.depositId,
          ref: proof.ref,
          units: proof.seedUnits,
          mintHash: proof.sponsorMintHash,
        },
      }),
    )
    const r = release(manifest, sha(manifest), pin, w.setup)
    const gate = (rp: string, value = r) =>
      f.owner.transaction((tx: Sql) => settledFirstRun(tx, rp, value))
    assert.equal(await gate(location.rp), 'completed')
    await assert.rejects(gate('wrong.example.test'), /first run unsettled/)
    await assert.rejects(gate(location.rp, { ...r, seedHash: hash(91n) }), /first run unsettled/)
    await assert.rejects(
      gate(location.rp, { ...r, c: { ...r.c, issuer: addr(77) } }),
      /first run unsettled/,
    )
    await checkServiceLedger(f.db, location.rp, r, files)

    await t.test('protected composition serves readiness on the initialized ledger', async (st) => {
      const cwd = process.cwd(),
        dir = await mkdtemp(join(tmpdir(), 'first-run-assets-'))
      const policy = {
        gasLimit: 3000000n,
        feePerGasLimit: 100000000n,
        priorityLimit: 100n,
        perWalletDay: feeUnits(100000n),
        issuerMinimumUnits: feeUnits(1n),
      }
      const c = {
        ...location,
        issuer: w.issuer,
        sponsor: w.sponsor,
        policy,
        admin: 'test-only-operator-credential-of-32-chars',
        release: r,
      }
      const stop = new AbortController()
      const events: { stage: string; outcome: string }[] = []
      const diagnostics = new Diagnostics((line) => {
        events.push(JSON.parse(line))
      }, system)
      let bound!: (port: number) => void
      const listening = new Promise<number>((resolve) => (bound = resolve))
      await mkdir(join(dir, 'web/dist'), { recursive: true })
      await writeFile(join(dir, 'web/dist/index.html'), '<html>fixture asset</html>')
      process.chdir(dir)
      const running = f.fence(() =>
        runCheckedService(
          system,
          f.db,
          c,
          p,
          rpc.client,
          chain,
          async () => rpc.checks,
          stop.signal,
          {
            address: { hostname: '127.0.0.1', port: 0 },
            listening: bound,
            diagnostics,
            fee: () => null,
          },
        ),
      )
      let failure: unknown

      try {
        const port = await Promise.race([listening, running.then(() => assert.fail('not served'))])
        const probe = () =>
          fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(3500) })
        let ready = await probe()

        for (let n = 0; ready.status !== 204 && n < 60; n++) {
          await sleep(50)
          ready = await probe()
        }

        assert.equal(ready.status, 204)
      } catch (error) {
        failure = error
      }

      // Drain the service before restoring the working directory relative paths depend on.
      stop.abort()
      await running.catch((error: unknown) => {
        failure ??= error
      })
      process.chdir(cwd)
      await rm(dir, { recursive: true })

      // Every protected gate passed, in order, before the listener was attempted.
      for (let n = 0; !events.some((e) => e.stage === 'listen') && n < 40; n++) await sleep(25)

      const gates = events.filter((e) => e.stage.startsWith('startup_'))
      assert.deepEqual(
        gates.map((e) => `${e.stage}:${e.outcome}`),
        ['payment_checks', 'sheet', 'quarantine', 'admission', 'signers', 'handlers'].map(
          (stage) => `startup_${stage}:ok`,
        ),
      )

      // tools/ci/gate.py refuses any
      // skipped result, so a socket-less sandbox can never stand in for the readiness proof.
      if ((failure as NodeJS.ErrnoException | undefined)?.code === 'EPERM') {
        assert.ok(events.some((e) => e.stage === 'listen' && e.outcome === 'failed'))
        return st.skip('this environment refuses local TCP binds with EPERM')
      }

      if (failure) throw failure
    })

    // Once anything beyond the contribution exists, the first-run lane refuses without effects.
    const online = payments(
      f.db,
      p,
      rpc.client,
      { issuer: w.issuer, sponsor: w.sponsor },
      sponsorPolicy(p, location.origin, {
        gasLimit: 3000000n,
        feePerGasLimit: 100000000n,
        priorityLimit: 100n,
        perWalletDay: feeUnits(100000n),
      }),
      rpc.checks,
      { runtime: system },
    )
    await online.ops.corporateDeposit('later-operation', '1')
    await assert.rejects(
      issueFirstRun(f.db, claim, lane, f.fence, immediate, files),
      /used database/,
    )
    await assert.rejects(
      completeFirstRun(f.db, f.owner, claim, f.fence, chain, files),
      /used database/,
    )
    assert.equal(await count(f.db, 'signed_attempts'), 1)
    assert.equal(rpc.control.broadcasts, 1)
  })

  test('entry wiring checks process, site, checkpoint, database and identity', async (t) => {
    const a = await fixture()
    t.after(a.close)
    const w = world()
    const env = { RP_ID: 'bank.example.test', ORIGIN: 'https://bank.example.test' }
    const base = entryPorts(a, w)
    const run = (mode: string, extra: Partial<FirstRunPorts> = {}, f = a) =>
      runFirstRun([mode], env, {
        ...entryPorts(f, w),
        uid: () => (mode === 'issue' ? 1000 : 0),
        ...extra,
      })
    const refused = (stage: string) => ({ code: 1, line: `First run refused: ${stage}` })
    const readable = (name: string) => (path: string) => {
      if (path === `/run/secrets/${name}`) return

      throw Object.assign(new Error('fixture hidden'), { code: 'EACCES' })
    }

    assert.deepEqual(await runFirstRun([], env, base), refused('arguments'))
    assert.deepEqual(await runFirstRun(['issue', 'x'], env, base), refused('arguments'))
    assert.deepEqual(await run('prepare', { uid: () => 1000 }), refused('process'))
    assert.deepEqual(await run('issue', { uid: () => 0 }), refused('process'))

    for (const name of ['migrator', 'bootstrap', 'sponsor', 'admin']) {
      assert.deepEqual(
        await run('issue', { access: readable(name) }),
        refused('signing process can read other credentials'),
      )
    }

    const unknown = () => {
      throw Object.assign(new Error('fixture'), { code: 'EIO' })
    }
    assert.deepEqual(
      await run('issue', { access: unknown }),
      refused('cannot inspect secret permissions'),
    )
    assert.deepEqual(
      await runFirstRun(['prepare'], { ...env, ORIGIN: 'https://other.example.test' }, base),
      refused('site'),
    )
    const rpcDetail = async () => {
      throw new Error('private RPC detail')
    }
    assert.deepEqual(await run('prepare', { chain: rpcDetail }), refused('chain'))
    const moved: IssuerView = { read: async () => ({ supply: 1n, nonce: 0n }) }
    assert.deepEqual(
      await run('prepare', { view: () => moved }),
      refused('handoff checkpoint changed'),
    )
    assert.equal(await claimed(a.owner), false)

    // PGlite cannot pass nativeServer: the entry wiring refuses before any database effect.
    if (!a.native) {
      assert.deepEqual(await run('prepare'), refused('database'))
      assert.deepEqual(await run('issue'), refused('database'))
      assert.equal(await claimed(a.owner), false)
      return
    }

    const b = await fixture()
    t.after(b.close)
    const prepared = {
      code: 0,
      line: 'First run prepared: initialized; no signer or listener started.',
    }
    assert.deepEqual(await run('prepare'), prepared)
    assert.deepEqual(await run('prepare', {}, b), prepared)
    const foreign = { ...w.p, token: addr(30) }
    assert.deepEqual(
      await run('issue', { deployment: async () => ({ client: w.rpc.client, p: foreign }) }),
      refused('deployment'),
    )
    assert.deepEqual(
      await run('issue', { issuerKey: () => w.sponsor }),
      refused('issuer credential'),
    )
    await nothingIssued(a)

    // Pending is exit 2 with durable work; the rerun finalizes the same operation.
    const silent = { ...w.rpc.network, send: async () => null }
    const pending = await run('issue', {
      lane: { source: w.rpc.source, network: silent },
      pace: once,
    })
    assert.equal(pending.code, 2)
    assert.match(pending.line, /^First run pending: operation [0-9a-f-]{36}; rerun/)

    // The silent send set a one-second outbox retry; pace the rerun past it.
    const issued = await run('issue', { pace: { rounds: 40, pause: () => sleep(100) } })
    assert.equal(issued.code, 0)
    assert.match(issued.line, /^First run issued: operation [0-9a-f-]{36} finalized\.$/)
    const completed = await run('complete')
    assert.equal(completed.code, 0)
    assert.equal(JSON.parse(completed.line).seedUnits, '20000000')

    // The second prepared ledger is refused at the issuer guard and never signs.
    assert.deepEqual(await run('issue', {}, b), refused('issuer changed since handoff'))
    assert.deepEqual(await run('complete', {}, b), refused('complete'))
    await nothingIssued(b)
    assert.equal(w.rpc.history.length, 1)
    assert.equal(w.rpc.supply(), seedUnits)
  })
}
