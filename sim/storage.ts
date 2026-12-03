// Decision 1: real PostgreSQL, scheduled one statement at a time.
//
// - Each transaction holds its own real `pg` client from a simulated pool (production size 8).
// - Every statement is a scheduler completion. When chosen it is sent, and the step waits until it
//   has finished or waits on a lock. Lock waits are read from one consistent pg_locks snapshot on a
//   control connection, never inferred from a real-time timeout. A blocked statement stays blocked;
//   after every step the blocked ones are checked again, so a commit, rollback or cancel that wakes
//   them is seen before the next choice. Woken statements are delivered by later choices.
// - PostgreSQL grants waiters in a shared mode (every waiter on a transaction id) all at once, and
//   they would then race inside the server. While one such wait exists, only the transactions
//   that block it may send, so it never has company.
// - Transactions reproduce db/index.ts: READ COMMITTED, synchronous_commit, the COMMIT check and
//   the 64-transaction admission limit. lock_timeout (5 s), statement_timeout (30 s) and deadlock
//   detection (deadlock_timeout 1 s) are disabled in PostgreSQL and enforced in virtual time with
//   pg_cancel_backend.
// - SQL time is virtual: public.now() and public.clock_timestamp() read settings the simulator
//   writes, and every session puts public before pg_catalog on its search_path. The settings are
//   written with SET LOCAL, which takes no snapshot, so a transaction can still choose its
//   isolation level (SET TRANSACTION) and take its first snapshot where production would.
// - Each seed gets CREATE DATABASE ... TEMPLATE of one database migrated once per process.
// - The service lifetime fence (server/main/fence.ts) is a session advisory lock on a dedicated
//   connection from the same pool, its statements scheduled like any other; losing that
//   connection while the fence is held halts the instance at a scheduler step.
import { randomBytes } from 'node:crypto'
import { Client, Pool, type QueryResult } from 'pg'
import { requireThat } from '../chain/deploy/network.ts'
import { postgres, type Database, type Sql } from '../db/index.ts'
import { fenceKey, type Fence } from '../server/main/fence.ts'
import { migrateService } from '../server/storage/migration.ts'
import { internallyAsync, real } from './guard.ts'
import { digest, type Field } from './log.ts'
import { defaultEpoch, SimulatedHalt } from './runtime.ts'
import type { Simulator, TimerHandle } from './scheduler.ts'
import { system } from '../shared/runtime/index.ts'

/** Session settings for every simulated backend. PostgreSQL's own timers stay off. */
const sessionOptions = [
  'search_path=public,pg_catalog',
  'TimeZone=UTC',
  'lock_timeout=0',
  'statement_timeout=0',
  'idle_in_transaction_session_timeout=0',
  'deadlock_timeout=2147483647',
  'jit=off',
  'application_name=sim',
]
  .map((setting) => `-c ${setting}`)
  .join(' ')

// SQL-standard bodies bind their callees at creation, so they do not depend on search_path.
const clockFunctions = `CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql STABLE
  PARALLEL SAFE RETURN 'epoch'::timestamptz +
  current_setting('sim.now')::bigint * interval '1 millisecond';
CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
  PARALLEL SAFE RETURN 'epoch'::timestamptz +
  current_setting('sim.clock')::bigint * interval '1 millisecond'`

// Autovacuum could take locks or reorder tuples behind the simulator's back.
const noAutovacuum = `DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT c.oid::regclass AS rel FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
  LOOP
    EXECUTE format('ALTER TABLE %s SET (autovacuum_enabled=false,toast.autovacuum_enabled=false)',
      r.rel);
  END LOOP;
END $$`

/** In place of a statement a statement timeout cancels at its start (S5 fault): SQLSTATE 57014. */
const statementTimeout = `DO $$BEGIN RAISE EXCEPTION USING ERRCODE='57014',
  MESSAGE='canceling statement due to statement timeout'; END$$`

/** SET takes no snapshot (unlike SELECT set_config), and the value is an integer. */
const setClock = (ms: number) => `SET LOCAL sim.clock='${Math.trunc(ms)}'`
const setTimes = "SELECT set_config('sim.now',$1,true),set_config('sim.clock',$1,true)"

// One pg_locks read is a consistent snapshot of the whole lock table.
const pollSql = `SELECT l.pid,l.mode,concat_ws('/',l.locktype,l.mode) AS kind,
  concat_ws(':',l.locktype,l.database,l.relation,l.page,l.tuple,l.virtualxid,l.transactionid,
    l.classid,l.objid,l.objsubid,l.mode) AS target,
  pg_blocking_pids(l.pid) AS blockers
  FROM pg_locks l WHERE NOT l.granted AND l.pid=ANY($1::int[])`

// Granted table and advisory locks: what a transaction has read, written or locked so far.
const heldSql = `SELECT l.pid,l.mode,CASE l.locktype
    WHEN 'relation' THEN 'rel:'||l.relation::regclass
    ELSE concat_ws(':','adv',l.classid,l.objid,l.objsubid) END AS resource
  FROM pg_locks l WHERE l.granted AND l.locktype IN ('relation','advisory')
  AND l.pid=ANY($1::int[]) ORDER BY 1,2,3`

interface Wait {
  mode: string
  kind: string
  target: string
  blockers: number[]
}

/**
 * Lock modes that do not conflict with themselves. When the holder releases, PostgreSQL grants
 * every waiter in such a mode at once (all waiters on a transaction id take ShareLock, e.g. two
 * inserts of one unique key), and they then race inside the server, outside the seed's control.
 * Self-conflicting modes (advisory and row locks) are granted one waiter at a time, in queue order.
 */
const shared = new Set(['AccessShareLock', 'RowShareLock', 'RowExclusiveLock', 'ShareLock'])

function databaseUrl(url: string, name: string) {
  const target = new URL(url)
  target.pathname = `/${name}`
  return target.href
}

/**
 * Process-wide access to one PostgreSQL server: an admin connection that creates and drops
 * databases, a control connection that observes lock waits and cancels statements, and the
 * migrated template every seed database is cloned from.
 */
export class Cluster {
  readonly url: string
  readonly template: string
  readonly version: string
  readonly #admin: Client
  readonly #control: Client
  readonly #prefix: string
  #queue: Promise<void> = Promise.resolve()
  #count = 0
  readonly #churning = new Map<string, () => Promise<void>>()
  /** While set, every database this cluster creates is churned (`churn`) until it is dropped. */
  vacuum = false

  private constructor(url: string, admin: Client, control: Client, template: string, v: string) {
    this.url = url
    this.#admin = admin
    this.#control = control
    this.template = template
    this.version = v
    this.#prefix = template.replace(/^sim_t_/, 'sim_s_')
  }

  static async open(url: string, epoch = defaultEpoch): Promise<Cluster> {
    const admin = new Client({ connectionString: url })
    const control = new Client({ connectionString: url, options: '-c jit=off' })
    await admin.connect()

    try {
      await control.connect()
      const { rows } = await admin.query("SELECT current_setting('server_version_num') AS v")
      const version = String(rows[0]?.v)

      if (!/^18\d{4}$/.test(version)) throw new Error(`PostgreSQL 18 required, found ${version}`)

      const template = `sim_t_${process.pid}_${randomBytes(4).toString('hex')}`
      await admin.query(`CREATE DATABASE ${template}`)
      const pool = new Pool({
        connectionString: databaseUrl(url, template),
        max: 1,
        options: sessionOptions,
      })
      let built = false

      try {
        const base = postgres(pool)
        await base.transaction((tx) => tx.exec(clockFunctions))
        const db: Database = {
          transaction: (work) =>
            base.transaction(async (tx) => {
              await tx.query(setTimes, [String(epoch)])
              return work(tx)
            }),
        }
        // Template setup runs outside any simulated run: it reads the real reviewed migrations.
        await migrateService(db, system.files)
        await base.transaction((tx) => tx.exec(noAutovacuum))
        built = true
      } finally {
        await pool.end()

        if (!built) await admin.query(`DROP DATABASE IF EXISTS ${template}`).catch(() => {})
      }

      return new Cluster(url, admin, control, template, version)
    } catch (error) {
      await control.end().catch(() => {})
      await admin.end().catch(() => {})
      throw error
    }
  }

  /** A fresh database cloned from the template. */
  async create(): Promise<string> {
    const name = `${this.#prefix}_${++this.#count}`
    await this.#admin.query(`CREATE DATABASE ${name} TEMPLATE ${this.template} STRATEGY FILE_COPY`)

    if (this.vacuum) await this.churn(name)

    return name
  }

  /**
   * Heap churn outside the simulator: a connection of its own vacuums database `name` in a loop,
   * in real time, until the returned stop runs or the database is dropped. Dead row versions are
   * then reclaimed at moments no seed decides, as opportunistic pruning reclaims them on a loaded
   * machine, so later versions land elsewhere in the heap and an unordered scan returns its rows
   * in another order. A seed's log must not change: the determinism properties replay a seed
   * once plain and once churned, and so does the push lane. SKIP_LOCKED keeps the loop out of
   * every lock queue, so it never holds a simulated statement behind a lock it waits for.
   */
  async churn(name: string): Promise<() => Promise<void>> {
    const running = this.#churning.get(name)

    if (running) return running

    const client = new Client({ connectionString: databaseUrl(this.url, name) })
    await internallyAsync(() => client.connect())
    let stopped = false
    const loop = (async () => {
      while (!stopped) await client.query('VACUUM (SKIP_LOCKED)').catch(() => {})
    })()
    const stop = async () => {
      if (this.#churning.get(name) !== stop) return

      this.#churning.delete(name)
      stopped = true
      await loop
      await client.end().catch(() => {})
    }
    this.#churning.set(name, stop)
    return stop
  }

  /** `work`, with every database this cluster creates meanwhile churned (`churn`). */
  async churned<T>(work: () => Promise<T>): Promise<T> {
    this.vacuum = true

    try {
      return await work()
    } finally {
      this.vacuum = false
    }
  }

  /**
   * A fresh database with no schema, only the virtual clock functions: for a scenario that runs
   * the migrations itself, from a legacy schema (sim/scanner/upgrade.ts). Autovacuum stays on;
   * such a scenario keeps its tables far below the autovacuum thresholds.
   */
  async createEmpty(): Promise<string> {
    const name = `${this.#prefix}_${++this.#count}`
    await this.#admin.query(`CREATE DATABASE ${name} TEMPLATE template0`)
    const client = new Client({ connectionString: databaseUrl(this.url, name) })
    await client.connect()

    try {
      await client.query(clockFunctions)
    } finally {
      await client.end()
    }

    if (this.vacuum) await this.churn(name)

    return name
  }

  async drop(name: string) {
    await this.#churning.get(name)?.()
    await this.#admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  }

  connectionString(name: string) {
    return databaseUrl(this.url, name)
  }

  /** Control queries run one at a time, in the order they were issued. */
  #controlled<T>(query: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(query)
    this.#queue = result.then(
      () => {},
      () => {},
    )
    return result
  }

  /** Lock waits of these backends, from one snapshot of the lock table. */
  async poll(pids: number[]): Promise<Map<number, Wait>> {
    const { rows } = await this.#controlled(() =>
      this.#control.query({ name: 'sim-poll', text: pollSql, values: [pids] }),
    )
    return new Map(
      rows.map((r) => [
        Number(r.pid),
        {
          mode: String(r.mode),
          kind: String(r.kind),
          target: String(r.target),
          blockers: r.blockers.map(Number),
        },
      ]),
    )
  }

  /** Granted table and advisory locks of these backends, as `mode resource`. */
  async held(pids: number[]): Promise<Map<number, string[]>> {
    const { rows } = await this.#controlled(() =>
      this.#control.query({ name: 'sim-held', text: heldSql, values: [pids] }),
    )
    const out = new Map<number, string[]>(pids.map((pid) => [pid, []]))

    for (const r of rows) out.get(Number(r.pid))?.push(`${r.mode} ${r.resource}`)

    return out
  }

  async cancel(pid: number) {
    await this.#controlled(() => this.#control.query('SELECT pg_cancel_backend($1)', [pid]))
  }

  /** Transaction ids (xid, as text) of these backends' open write transactions (S5). */
  async xids(pids: number[]): Promise<Map<number, string>> {
    const { rows } = await this.#controlled(() =>
      this.#control.query(
        `SELECT pid,backend_xid::text AS xid FROM pg_stat_activity
        WHERE pid=ANY($1::int[]) AND backend_xid IS NOT NULL`,
        [pids],
      ),
    )
    return new Map(rows.map((r) => [Number(r.pid), String(r.xid)]))
  }

  /**
   * Terminates these backends as a process death does (S5): pg_terminate_backend, waiting until
   * each has exited, so PostgreSQL has rolled back its open transaction and released its locks.
   */
  async terminate(pids: number[]) {
    if (!pids.length) return

    await this.#controlled(() =>
      this.#control.query(
        'SELECT pid,pg_terminate_backend(pid,30000) FROM unnest($1::int[]) AS pid',
        [pids],
      ),
    )
  }

  /** pg_xact_status of each xid (a fresh cluster: epoch 0, so the xid is its xid8). */
  async xactStatus(xids: string[]): Promise<Map<string, string>> {
    if (!xids.length) return new Map()

    const { rows } = await this.#controlled(() =>
      this.#control.query(
        'SELECT x,pg_xact_status(x::xid8) AS status FROM unnest($1::text[]) AS x',
        [xids],
      ),
    )
    return new Map(rows.map((r) => [String(r.x), String(r.status)]))
  }

  async close() {
    await Promise.all([...this.#churning.values()].map((stop) => stop()))

    try {
      await this.#admin.query(`DROP DATABASE IF EXISTS ${this.template} WITH (FORCE)`)
    } finally {
      await this.#control.end().catch(() => {})
      await this.#admin.end().catch(() => {})
    }
  }
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown }
export type Kind = 'begin' | 'query' | 'exec' | 'end'
type CancelReason = 'lock_timeout' | 'statement_timeout' | 'deadlock'

interface Connection {
  label: string
  client: Client
  pid: number
  /** Virtual time last written to sim.clock in the open transaction. */
  clock: number
  queue: Statement[]
  /** Withdraws the head statement's send from the scheduler, while one is offered. */
  offer?: (() => void) | undefined
  tx: string
  broken: boolean
  /** Set while this connection holds the lifetime fence: its loss halts the instance. */
  lost?: (() => void) | undefined
  /** Locks the open transaction held after its latest observed statement. */
  held: string[]
  /** The driver reported the end of the connection. */
  ended?: boolean
}

interface Statement {
  label: string
  conn: Connection
  text: string | (() => string)
  sql: string
  args: unknown[] | undefined
  kind: Kind
  actor: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  outcome?: Outcome
  settled: Promise<void>
  sent: boolean
  sentAt: number
  blocked: boolean
  wait?: Wait
  target: string
  timers: TimerHandle[]
  cancel?: CancelReason
  /** Virtual time before which slow I/O holds the statement back (S5). */
  readyAt?: number
}

/** A statement as fault hooks see it (S5, sim/faults.ts). */
export interface StatementInfo {
  label: string
  tx: string
  actor: string
  kind: Kind
  /** The statement text before any rewrite; empty for BEGIN. */
  sql: string
  /** Sent on the lifetime fence's dedicated connection. */
  fence: boolean
}

/**
 * Fault points of the statement scheduler (S5). Every injected fault is real to PostgreSQL:
 *   - connection loss terminates the backend before the statement is sent, so its open
 *     transaction rolls back and the client sees the driver's own error;
 *   - a statement timeout runs, in the statement's place, a statement that fails with SQLSTATE
 *     57014 and the message PostgreSQL uses, aborting the transaction as a cancel at its start;
 *   - a lock timeout cancels a lock wait (pg_cancel_backend) sooner than the configured limit;
 *   - a lost commit acknowledgement lets COMMIT succeed, then terminates the backend and gives
 *     the client the error a connection closed before the reply produces;
 *   - latency holds a statement back for virtual milliseconds before it may be sent.
 */
export interface StorageFaults {
  send?(statement: StatementInfo): 'connection-loss' | 'statement-timeout' | undefined
  commitAck?(statement: StatementInfo): boolean
  lockTimeoutMs?(statement: StatementInfo): number | undefined
  latencyMs?(statement: StatementInfo): number
}

/**
 * Durability at a process death (S5): the instance's transactions that were still open, with
 * their PostgreSQL xid (if they wrote) and status after termination, and whether the service had
 * already been told the transaction committed.
 */
export interface Killed {
  open: {
    tx: string
    xid: string | null
    status: string | null
    /** The service was told it committed (only the ack-before-commit mutant does that). */
    acknowledged: boolean
    /** COMMIT reached PostgreSQL (its acknowledgement may still be on the way). */
    commitSent: boolean
  }[]
}

/** Deliberately broken database adapters (S5 mutants). */
export type StorageMutant = 'ack-before-commit'

export interface StorageOptions {
  /** Virtual wall-clock milliseconds at step zero (the runtime's epoch). */
  epoch?: number
  /**
   * Optional host wall-clock offset in milliseconds (e.g. `() => host.offset`). When provided,
   * HostClock NTP jumps propagate into PostgreSQL `SET LOCAL sim.now` and `SET LOCAL sim.clock`,
   * faithfully modelling a co-located app + PostgreSQL host.
   */
  clockOffset?: () => number
  /** Pool size; production uses 8. */
  poolSize?: number
  /** Rewrites each statement before it is sent: the hook for SQL mutants. */
  rewrite?: ((sql: string) => string) | undefined
  lockTimeoutMs?: number
  statementTimeoutMs?: number
  deadlockTimeoutMs?: number
  /** Prefix for transaction and connection labels: one per simulated process (S5). */
  label?: string
  faults?: StorageFaults
  /**
   * `ack-before-commit`: db/index.ts with `await client.query('COMMIT')` turned into a
   * fire-and-forget send. The transaction's value returns before PostgreSQL has committed it.
   */
  mutant?: StorageMutant
  /**
   * Told, at the end of each step, about every statement that ran in it: the one sent, and any a
   * commit or rollback woke. Costs one pg_locks read per step, so only exploration sets it (S7).
   */
  observe?: (ran: Ran) => void
  /**
   * Invoked synchronously inside the scheduler step immediately after a real PostgreSQL COMMIT
   * succeeds (before any commit-ack fault drops the connection). Used by opt-in trace emitters to
   * capture committed state without perturbing the simulation schedule or RNG.
   */
  onCommit?: () => Promise<void>
}

/** A statement that ran in a step, with its transaction's locks: the step's database footprint. */
export interface Ran {
  step: number
  stmt: string
  tx: string
  actor: string
  kind: Kind
  sql: string
  /**
   * Granted locks of the transaction after the statement, as `mode resource` (`rel:table` or
   * `adv:...`). For COMMIT and ROLLBACK, the locks held just before: what it published.
   */
  locks: string[]
  /** It waits on a lock at the end of the step. */
  blocked: boolean
}

export interface LockWait {
  statement: string
  actor: string
  sql: string
  lock: string
  by: string
}

const cancelled: Record<CancelReason, { code: string; message: string }> = {
  lock_timeout: { code: '55P03', message: 'canceling statement due to lock timeout' },
  statement_timeout: { code: '57014', message: 'canceling statement due to statement timeout' },
  deadlock: { code: '40P01', message: 'deadlock detected' },
}

/**
 * A failed statement's promise settles on the ErrorResponse, but PostgreSQL aborts the
 * transaction, releasing its locks and so waking their waiters, only after sending it (before
 * ReadyForQuery). Until then a lock snapshot may or may not show the release, and a waiter could
 * wake behind the scheduler's back. Waits for ReadyForQuery, or for the connection's end.
 */
function aborted(client: Client): Promise<void> {
  const state = client as Client & { readyForQuery?: boolean; _ended?: boolean }

  if (state.readyForQuery || state._ended) return Promise.resolve()

  return new Promise((resolve) => {
    const done = () => {
      client.off('drain', done)
      client.off('end', done)
      client.off('error', done)
      resolve()
    }
    client.on('drain', done)
    client.on('end', done)
    client.on('error', done)
  })
}

function resultDigest(value: unknown) {
  const one = (r: QueryResult) => ({ command: r.command, rowCount: r.rowCount, rows: r.rows })
  return digest(Array.isArray(value) ? value.map(one) : one(value as QueryResult))
}

/** The simulated Database of one seed: one service instance's view of its own database. */
export class SimulatedStorage {
  readonly db: Database
  readonly name: string
  /** Every lock wait, in order, with the waiting statement's SQL (for checkers). */
  readonly waits: LockWait[] = []
  /** The actor of each statement sent, in order: the interleaving the seed produced. */
  readonly order: string[] = []
  statements = 0
  /**
   * Steps in which one release woke two or more statements at once. Those run concurrently inside
   * PostgreSQL until each finishes or waits again, so their relative order is not chosen by the
   * seed; the cross-process hash check is what shows it did not matter.
   */
  multiWakes = 0
  readonly #sim: Simulator
  readonly #cluster: Cluster
  readonly #epoch: number
  readonly #clockOffset: (() => number) | undefined
  readonly #poolSize: number
  readonly #rewrite: ((sql: string) => string) | undefined
  readonly #observe: ((ran: Ran) => void) | undefined
  readonly #onCommit: (() => Promise<void>) | undefined
  /** Statements woken (finished or blocked again) in the current step. */
  #woken: Statement[] = []
  readonly #limits: { lock: number; statement: number; deadlock: number }
  readonly #connections: Connection[] = []
  readonly #pids = new Map<number, Connection>()
  readonly #idle: Connection[] = []
  readonly #waiters: Array<{
    resolve: (conn: Connection) => void
    reject: (error: unknown) => void
  }> = []
  /** Sent statements whose outcome the scheduler has not yet classified, in send order. */
  readonly #inflight = new Set<Statement>()
  /**
   * While a statement waits in a shared lock mode, the backends allowed to send: those that block
   * it, directly or through other waits. Everyone else's next statement is held back, so no second
   * waiter can join that queue and race the first when the lock is released.
   */
  #allowed: Set<number> | undefined
  #opened = 0
  #inFlightTx = 0
  #txSeq = 0
  #closing = false
  readonly #label: string
  readonly #faults: StorageFaults | undefined
  readonly #mutant: StorageMutant | undefined
  /** Killed with its process (S5): nothing is sent or delivered again. */
  #dead = false
  /** Withdraws or cancels each scheduled completion and timer this instance registered. */
  readonly #pending = new Set<() => void>()
  /** Open transactions: whether the service was already told they committed (S5). */
  readonly #openTx = new Map<
    string,
    { conn: Connection; acknowledged: boolean; commitSent: boolean }
  >()
  #fenceConn: Connection | undefined

  constructor(sim: Simulator, cluster: Cluster, name: string, options: StorageOptions = {}) {
    this.#sim = sim
    this.#cluster = cluster
    this.name = name
    this.#epoch = options.epoch ?? defaultEpoch
    this.#clockOffset = options.clockOffset
    this.#poolSize = options.poolSize ?? 8
    this.#rewrite = options.rewrite
    this.#observe = options.observe
    this.#onCommit = options.onCommit
    this.#label = options.label ?? ''
    this.#faults = options.faults
    this.#mutant = options.mutant
    this.#limits = {
      lock: options.lockTimeoutMs ?? 5_000,
      statement: options.statementTimeoutMs ?? 30_000,
      deadlock: options.deadlockTimeoutMs ?? 1_000,
    }
    this.db = { transaction: (work) => this.#transaction(work) }
  }

  get lockWaits(): number {
    return this.waits.length
  }

  /** Ends every backend; an open transaction rolls back and a held fence is released. */
  async close() {
    this.#closing = true
    await Promise.all(this.#connections.map((c) => c.client.end().catch(() => {})))
  }

  get alive(): boolean {
    return !this.#dead
  }

  /**
   * Stops this instance at once, as its process dying does (S5): every statement send, delivery,
   * connect and timer it registered is withdrawn, and it never sends or delivers again. The
   * service code waiting on it stays suspended for ever. Synchronous; `kill` does the I/O.
   */
  freeze() {
    if (this.#dead) return

    this.#dead = true
    this.#closing = true

    for (const withdraw of this.#pending) withdraw()

    this.#pending.clear()

    for (const conn of this.#connections) {
      conn.offer?.()
      conn.offer = undefined
    }
  }

  /**
   * Process death (S5): freezes the instance, reads the xid of every open write transaction,
   * terminates every backend (pg_terminate_backend, waiting for each to exit), so PostgreSQL rolls
   * back exactly the uncommitted transactions and releases their locks and the fence, then reads
   * each xid's status. Runs at one scheduler step.
   */
  async kill(): Promise<Killed> {
    this.freeze()
    const pids = this.#connections.filter((c) => c.pid).map((c) => c.pid)
    const xids = await this.#cluster.xids(pids)
    await this.#cluster.terminate(pids)
    const status = await this.#cluster.xactStatus([...xids.values()])
    const open = [...this.#openTx].map(([tx, { conn, acknowledged, commitSent }]) => {
      const xid = xids.get(conn.pid) ?? null
      return { tx, xid, status: xid && (status.get(xid) ?? null), acknowledged, commitSent }
    })
    this.#openTx.clear()
    await Promise.all(this.#connections.map((c) => c.client.end().catch(() => {})))
    return { open }
  }

  /**
   * Terminates the backend holding the lifetime fence while the instance lives (S5): the session
   * advisory lock is lost, and the fence halts the instance at a later scheduler step, as
   * production's sessionFence does. Waits until the driver has seen the connection end, so the
   * halt is offered deterministically. False when no fence is held.
   */
  async loseFence(): Promise<boolean> {
    const conn = this.#fenceConn

    if (this.#dead || !conn?.lost || !conn.pid) return false

    await this.#drop(conn)
    return true
  }

  /** Terminates one backend and waits for its client to report the end of the connection. */
  async #drop(conn: Connection) {
    const ended = new Promise<void>((resolve) => {
      if (conn.ended) resolve()
      else conn.client.once('end', () => resolve())
    })
    await this.#cluster.terminate([conn.pid])
    let watchdog: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      ended,
      new Promise((_, reject) => {
        watchdog = real.setTimeout(
          () => reject(new Error(`${conn.label}: no end after termination`)),
          30_000,
        )
      }),
    ]).finally(() => real.clearTimeout(watchdog))
    conn.broken = true
  }

  /** A scheduler completion this instance can withdraw when it dies. */
  #ready(label: string, run: () => void | Promise<void>): () => void {
    if (this.#dead) return () => {}

    const withdraw = this.#sim.ready({
      label,
      run: () => {
        this.#pending.delete(cancel)
        return run()
      },
    })
    const cancel = () => {
      this.#pending.delete(cancel)
      withdraw()
    }
    this.#pending.add(cancel)
    return cancel
  }

  /** A virtual timer this instance cancels when it dies. */
  #timer(delay: number, label: string, fire: () => void | Promise<void>): TimerHandle {
    if (this.#dead) return { seq: -1, due: Infinity, cancelled: true, cancel: () => {} }

    const handle = this.#sim.timer(delay, label, () => {
      this.#pending.delete(cancel)
      return fire()
    })
    const cancel = () => {
      this.#pending.delete(cancel)
      handle.cancel()
    }
    this.#pending.add(cancel)
    return {
      seq: handle.seq,
      due: handle.due,
      get cancelled() {
        return handle.cancelled
      },
      cancel,
    }
  }

  // ------------------------------------------------------------------ lifetime fence (fence.ts)

  /**
   * The fence port for one simulated service instance, as production's sessionFence: a
   * dedicated pool connection, pg_try_advisory_lock (busy refuses), the work,
   * pg_advisory_unlock, and the connection discarded. Each statement is scheduled. If the
   * connection fails while the fence is held, `halt` runs at a scheduler step: a simulated halt.
   */
  fence(halt: (code: number, reason: string) => never): Fence {
    return async (work) => {
      const label = `${this.#label}fence${++this.#txSeq}`
      const actor = this.#sim.actor()
      const conn = await this.#acquire(label)
      conn.tx = label
      this.#fenceConn = conn
      this.#sim.record('fence', { conn: conn.label, actor })
      let n = 0
      const run = async (sql: string) => {
        const statement = `${label}#${++n}`
        const result = await this.#submit(conn, statement, actor, sql, [fenceKey], 'query')
        return (result as QueryResult).rows[0]?.ok === true
      }
      let lost = false
      conn.lost = () => {
        if (lost || this.#closing) return

        lost = true
        this.#ready(`fence-lost ${label}`, () => {
          try {
            halt(1, 'Ledger fence lost')
          } catch (error) {
            if (!(error instanceof SimulatedHalt)) throw error
          }
        })
      }

      try {
        requireThat(
          await run('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok'),
          'ledger busy',
        )

        try {
          return await work()
        } finally {
          requireThat(
            await run('SELECT pg_advisory_unlock(hashtextextended($1,0)) AS ok'),
            'ledger fence lost',
          )
        }
      } finally {
        conn.lost = undefined
        conn.tx = ''
        this.#fenceConn = undefined
        this.#release(conn, true)
      }
    }
  }

  // ------------------------------------------------------------------ transactions (db/index.ts)

  async #transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T> {
    if (this.#inFlightTx >= 64) throw new Error('Database admission limit')

    this.#inFlightTx++
    const tx = `${this.#label}tx${++this.#txSeq}`
    const actor = this.#sim.actor()
    let conn: Connection

    try {
      conn = await this.#acquire(tx)
    } catch (error) {
      this.#inFlightTx--
      throw error
    }

    conn.tx = tx
    const open = { conn, acknowledged: false, commitSent: false }
    this.#openTx.set(tx, open)
    this.#sim.record('begin', { tx, actor, conn: conn.label })
    let n = 0
    const run = (text: Statement['text'], args: unknown[] | undefined, kind: Kind) =>
      this.#submit(conn, `${tx}#${++n}`, actor, text, args, kind)
    let discard = false
    let detached = false
    const end = () => {
      this.#openTx.delete(tx)
      this.#inFlightTx--
      conn.tx = ''
      this.#release(conn, discard)
    }
    const rollback = async () => {
      try {
        await run('ROLLBACK', undefined, 'end')
      } catch {
        discard = true
      }
    }

    try {
      await run(() => this.#begin(), undefined, 'begin')
      const value = await work({
        query: (text, args) => run(text, args, 'query') as Promise<{ rows: never[] }>,
        exec: async (text) => {
          await run(text, undefined, 'exec')
        },
      })

      if (this.#mutant === 'ack-before-commit') {
        // S5 mutant: the value returns now; COMMIT is sent later, unobserved.
        detached = true
        open.acknowledged = true
        void (run('COMMIT', undefined, 'end') as Promise<QueryResult>).then(
          (result) => (result.command === 'COMMIT' ? undefined : rollback()),
          rollback,
        ).finally(end)
        return value
      }

      // PostgreSQL answers COMMIT with ROLLBACK if work swallowed a statement failure.
      const result = (await run('COMMIT', undefined, 'end')) as QueryResult

      if (result.command !== 'COMMIT') throw new Error('Transaction did not commit')

      return value
    } catch (error) {
      await rollback()
      throw error
    } finally {
      if (!detached) end()
    }
  }

  #wallNow() {
    return Math.trunc(this.#epoch + this.#sim.now + (this.#clockOffset?.() ?? 0))
  }

  #begin() {
    const ms = String(this.#wallNow())
    return `BEGIN ISOLATION LEVEL READ COMMITTED;
      SET LOCAL synchronous_commit=on;
      SET LOCAL sim.now='${ms}'; SET LOCAL sim.clock='${ms}'`
  }

  // ------------------------------------------------------------------ pool (pg-pool semantics)

  #acquire(tx: string): Promise<Connection> {
    const idle = this.#idle.pop()

    if (idle) return Promise.resolve(idle)

    if (this.#opened < this.#poolSize) {
      this.#opened++
      return new Promise((resolve, reject) => this.#open(tx, resolve, reject))
    }

    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }))
  }

  /** Opening a backend is a scheduled completion; it changes no database state. */
  #open(tx: string, resolve: (conn: Connection) => void, reject: (error: unknown) => void) {
    this.#ready(`connect ${tx}`, async () => {
      const client = new Client({
        connectionString: this.#cluster.connectionString(this.name),
        options: sessionOptions,
      })
      const conn: Connection = {
        label: `${this.#label}c${this.#connections.length + 1}`,
        client,
        pid: 0,
        clock: -1,
        queue: [],
        tx: '',
        broken: false,
        held: [],
      }
      client.on('error', () => {
        conn.broken = true
        conn.lost?.()
      })
      client.on('end', () => {
        conn.ended = true
        conn.lost?.()
      })

      try {
        await internallyAsync(() => client.connect())
      } catch (error) {
        this.#opened--
        this.#sim.record('connect-failed', { conn: conn.label })
        reject(error)
        return
      }

      conn.pid = (client as unknown as { processID: number }).processID
      this.#connections.push(conn)
      this.#pids.set(conn.pid, conn)
      this.#sim.record('connect', { conn: conn.label })
      resolve(conn)
    })
  }

  #release(conn: Connection, discard: boolean) {
    if (discard || conn.broken) {
      this.#opened--
      this.#pids.delete(conn.pid)
      conn.client.end().catch(() => {})
      const waiter = this.#waiters.shift()

      if (waiter) {
        this.#opened++
        this.#open('waiter', waiter.resolve, waiter.reject)
      }

      return
    }

    const waiter = this.#waiters.shift()

    if (waiter) waiter.resolve(conn)
    else this.#idle.push(conn)
  }

  // ------------------------------------------------------------------ statement scheduling

  #submit(
    conn: Connection,
    label: string,
    actor: string,
    text: Statement['text'],
    args: unknown[] | undefined,
    kind: Kind,
  ): Promise<unknown> {
    // A dead instance's code may still issue statements in the step it died: they never run.
    if (this.#dead) return new Promise(() => {})

    return new Promise((resolve, reject) => {
      conn.queue.push({
        label,
        conn,
        text,
        sql: '',
        args,
        kind,
        actor,
        resolve,
        reject,
        settled: Promise.resolve(),
        sent: false,
        sentAt: 0,
        blocked: false,
        target: '',
        timers: [],
      })

      if (conn.queue.length === 1) this.#offer(conn)
    })
  }

  /** BEGIN takes no lock, so it is never held back. */
  #may(conn: Connection, head: Statement) {
    return !this.#allowed || head.kind === 'begin' || this.#allowed.has(conn.pid)
  }

  #info(s: Statement): StatementInfo {
    return {
      label: s.label,
      tx: s.conn.tx,
      actor: s.actor,
      kind: s.kind,
      sql: typeof s.text === 'string' ? s.text : '',
      fence: s.conn === this.#fenceConn,
    }
  }

  /** Only the head of a connection's queue can be sent. */
  #offer(conn: Connection) {
    const head = conn.queue[0]

    if (this.#dead || !head || head.sent || conn.offer || !this.#may(conn, head)) return

    // Slow I/O (S5): the statement may be sent only after its virtual latency.
    head.readyAt ??= this.#sim.now + (this.#faults?.latencyMs?.(this.#info(head)) ?? 0)

    if (head.readyAt > this.#sim.now) {
      const timer = this.#timer(head.readyAt - this.#sim.now, `slow ${head.label}`, () => {
        conn.offer = undefined
        this.#offer(conn)
      })
      conn.offer = () => timer.cancel()
      return
    }

    conn.offer = this.#ready(`send ${head.label}`, () => {
      conn.offer = undefined
      return this.#send(head)
    })
  }

  /** Recomputes the shared-wait hold after each stable point; withdraws or re-offers sends. */
  #hold() {
    const blocked = [...this.#inflight].filter((s) => s.blocked && !s.outcome)
    const byPid = new Map(blocked.map((s) => [s.conn.pid, s]))
    const hazards = blocked.filter((s) => shared.has(s.wait!.mode))
    let allowed: Set<number> | undefined

    if (hazards.length) {
      allowed = new Set()
      const stack = hazards.flatMap((s) => s.wait!.blockers)

      while (stack.length) {
        const pid = stack.pop()!

        if (allowed.has(pid)) continue

        allowed.add(pid)
        stack.push(...(byPid.get(pid)?.wait?.blockers ?? []))
      }
    }

    const was = this.#allowed && [...this.#allowed].map((pid) => this.#pids.get(pid)?.tx).sort()
    const now = allowed && [...allowed].map((pid) => this.#pids.get(pid)?.tx).sort()
    this.#allowed = allowed

    if (String(was) !== String(now))
      this.#sim.record(now ? 'hold' : 'release', now ? { only: now.join(',') } : {})

    for (const conn of this.#connections) {
      const head = conn.queue[0]

      if (conn.offer && head && !this.#may(conn, head)) {
        conn.offer()
        conn.offer = undefined
      } else this.#offer(conn)
    }
  }

  async #send(s: Statement) {
    for (const other of this.#inflight) {
      if (!other.outcome && !other.blocked)
        throw new Error(`Scheduler invariant: ${other.label} still running when ${s.label} sent`)
    }

    if (!this.#may(s.conn, s)) throw new Error(`Scheduler invariant: ${s.label} sent while held`)

    s.sent = true

    const conn = s.conn
    const info = this.#faults && this.#info(s)
    const fault = info && this.#faults!.send?.(info)

    // S5: the backend dies before the statement reaches it; the driver reports the loss.
    if (fault === 'connection-loss') {
      this.#sim.record('fault', { point: 'db.connection-loss', stmt: s.label })
      await this.#drop(conn)
    }

    // clock_timestamp() reads the virtual wall time (including host clock jumps) of this step.
    // In a transaction that already failed the update fails too, changing nothing.
    const wallMs = this.#wallNow()

    if (s.kind === 'begin') conn.clock = wallMs
    else if (conn.clock !== wallMs) {
      conn.clock = wallMs
      await conn.client.query(setClock(wallMs)).catch(() => {})
    }

    const text = typeof s.text === 'function' ? s.text() : s.text
    // S5: a statement timeout cancels the statement at its start, inside PostgreSQL.
    const timedOut = fault === 'statement-timeout' && s.kind !== 'begin' && s.kind !== 'end'
    s.sql = timedOut ? statementTimeout : this.#rewrite ? this.#rewrite(text) : text
    const args = timedOut ? undefined : s.args

    if (timedOut) this.#sim.record('fault', { point: 'db.statement-timeout', stmt: s.label })

    if (s.kind === 'end' && text === 'COMMIT') {
      const open = this.#openTx.get(conn.tx)

      if (open) open.commitSent = true
    }

    s.sentAt = this.#sim.now
    this.statements++
    this.order.push(s.actor)
    this.#sim.record('send', {
      stmt: s.label,
      actor: s.actor,
      kind: s.kind,
      sql: digest(s.sql),
      args: args === undefined ? 'none' : digest(args),
    })
    this.#inflight.add(s)
    this.#woken = []
    const sent = args === undefined ? conn.client.query(s.sql) : conn.client.query(s.sql, args)
    s.settled = sent.then(
      (value) => {
        s.outcome = { ok: true, value }
      },
      async (error: unknown) => {
        await aborted(conn.client)
        s.outcome = { ok: false, error }
      },
    )
    await this.#quiesce()

    if (this.#observe) await this.#footprint([s, ...this.#woken])

    if (this.#onCommit) {
      const committed = [s, ...this.#woken].some(
        (ran) =>
          ran.outcome?.ok &&
          ran.kind === 'end' &&
          ran.sql === 'COMMIT' &&
          (ran.outcome.value as QueryResult).command === 'COMMIT',
      )

      if (committed) await this.#onCommit()
    }

    // S5: COMMIT succeeded in PostgreSQL, then the connection closed before the reply.
    if (
      s.outcome?.ok &&
      s.kind === 'end' &&
      text === 'COMMIT' &&
      (s.outcome.value as QueryResult).command === 'COMMIT' &&
      info &&
      this.#faults!.commitAck?.(info)
    ) {
      this.#sim.record('fault', { point: 'db.commit-ack-lost', stmt: s.label })
      await this.#drop(conn)
      s.outcome = { ok: false, error: new Error('Connection terminated unexpectedly') }
    }

    if (s.outcome) this.#deliver(s)
  }

  /** Reports each statement that ran in this step with its transaction's locks. */
  async #footprint(ran: Statement[]) {
    const live = ran.filter((s) => s.kind !== 'end' && !s.conn.broken)
    const held = live.length ? await this.#cluster.held(live.map((s) => s.conn.pid)) : new Map()

    for (const s of ran) {
      const conn = s.conn

      if (s.kind !== 'end') conn.held = held.get(conn.pid) ?? conn.held

      this.#observe!({
        step: this.#sim.step,
        stmt: s.label,
        tx: s.label.split('#')[0]!,
        actor: s.actor,
        kind: s.kind,
        sql: s.sql,
        locks: conn.held,
        blocked: s.blocked && !s.outcome,
      })

      if (s.kind === 'end') conn.held = []
    }
  }

  /**
   * Waits until every sent statement has finished or waits on a lock held by one of this
   * instance's backends, all observed in one snapshot taken while none of them ran. Nothing can
   * release a lock after that point until the scheduler sends something, so the state is stable.
   */
  async #quiesce() {
    for (;;) {
      const pending = [...this.#inflight].filter((s) => !s.outcome)

      if (!pending.length) break

      const poll = this.#cluster.poll(pending.map((s) => s.conn.pid))
      const first = await Promise.race([
        poll,
        ...pending.map((s) => s.settled.then(() => undefined)),
      ])

      if (!first || pending.some((s) => s.outcome)) continue

      const stable = pending.every((s) => {
        const wait = first.get(s.conn.pid)
        return wait && wait.blockers.length && wait.blockers.every((pid) => this.#pids.has(pid))
      })

      if (stable) {
        this.#classify(first)
        return
      }
    }

    this.#classify(new Map())
  }

  #classify(waits: Map<number, Wait>) {
    // Previously blocked statements that ran in this step: finished, or now wait elsewhere.
    let ran = 0

    // Deleting the visited entry during Set iteration is safe.
    for (const s of this.#inflight) {
      if (s.outcome) {
        this.#inflight.delete(s)

        for (const timer of s.timers) timer.cancel()

        s.timers = []

        if (s.blocked) {
          ran++
          this.#woken.push(s)
          s.blocked = false
          this.#sim.record('wake', { stmt: s.label })
          this.#ready(`deliver ${s.label}`, () => this.#deliver(s))
        }

        continue
      }

      const wait = waits.get(s.conn.pid)!
      s.wait = wait

      if (s.blocked && s.target === wait.target) continue

      // A new lock acquisition attempt: lock_timeout and the deadlock check restart.
      const first = !s.blocked

      if (!first) {
        ran++
        this.#woken.push(s)
      }

      s.blocked = true
      s.target = wait.target

      for (const timer of s.timers) timer.cancel()

      const by = wait.blockers
        .map((pid) => this.#pids.get(pid)?.tx || '?')
        .sort()
        .join(',')
      this.waits.push({ statement: s.label, actor: s.actor, sql: s.sql, lock: wait.kind, by })
      this.#sim.record(first ? 'block' : 'reblock', { stmt: s.label, lock: wait.kind, by })
      s.timers = [
        this.#timer(this.#limits.deadlock, `deadlock-check ${s.label}`, () =>
          this.#checkDeadlock(s),
        ),
        this.#timer(
          this.#faults?.lockTimeoutMs?.(this.#info(s)) ?? this.#limits.lock,
          `lock-timeout ${s.label}`,
          () => this.#cancel(s, 'lock_timeout'),
        ),
        this.#timer(
          Math.max(0, s.sentAt + this.#limits.statement - this.#sim.now),
          `statement-timeout ${s.label}`,
          () => this.#cancel(s, 'statement_timeout'),
        ),
      ]
    }

    if (ran > 1) this.multiWakes++

    this.#hold()
  }

  #deliver(s: Statement) {
    if (this.#dead) return

    const outcome = s.outcome!

    // pg_cancel_backend reports query_canceled; present it as the limit PostgreSQL would enforce.
    if (!outcome.ok && s.cancel && (outcome.error as { code?: string }).code === '57014')
      Object.assign(outcome.error as object, cancelled[s.cancel])

    const data: Record<string, Field> = { stmt: s.label }

    if (outcome.ok) data.rows = resultDigest(outcome.value)
    else {
      const error = outcome.error as { code?: string; message?: string }
      data.code = error.code ?? 'none'
      data.error = digest(String(error.message))
    }

    this.#sim.record(outcome.ok ? 'done' : 'fail', data)
    s.conn.queue.shift()
    this.#offer(s.conn)

    if (outcome.ok) s.resolve(outcome.value)
    else s.reject(outcome.error)
  }

  async #cancel(s: Statement, reason: CancelReason) {
    if (this.#dead || s.outcome || !s.blocked) return

    s.cancel = reason
    this.#sim.record('cancel', { stmt: s.label, reason })
    this.#woken = []
    await this.#cluster.cancel(s.conn.pid)
    await s.settled
    await this.#quiesce()

    if (this.#observe) await this.#footprint(this.#woken)
  }

  /** PostgreSQL checks once, deadlock_timeout after a wait starts, for a cycle through itself. */
  async #checkDeadlock(s: Statement) {
    if (this.#dead || s.outcome || !s.blocked) return

    const blocked = [...this.#inflight].filter((x) => x.blocked && !x.outcome)
    const waits = await this.#cluster.poll(blocked.map((x) => x.conn.pid))
    const seen = new Set<number>()
    const stack = [...(waits.get(s.conn.pid)?.blockers ?? [])]

    while (stack.length) {
      const pid = stack.pop()!

      if (pid === s.conn.pid) {
        await this.#cancel(s, 'deadlock')
        return
      }

      if (seen.has(pid)) continue

      seen.add(pid)
      stack.push(...(waits.get(pid)?.blockers ?? []))
    }
  }
}
