// The ledger's records are immutable where the design says so (design/design.md: an append-only
// ledger; a reviewed route, a signed attempt's bytes, a session's credential, a credential's key
// never change), on real PostgreSQL, over the ledger a simulated service run leaves behind: a
// corporate seed, a deposit minted and finalized, a transfer, a redemption burned and paid, a
// wallet's passkey and sessions, the operator's session.
//
// The guards are read from the database itself: every trigger that runs reject_change(), with
// the table, the columns of an UPDATE OF and whether it guards DELETE. Properties:
//   - the guarded set covers every record the domain tests named immutable (`required`), and
//     none of the columns the service itself advances (`advancing`);
//   - for any guarded record of the ledger, any change to a guarded column (to another row's
//     value, or a value of its type that differs) and any guarded DELETE is refused with
//     'immutable ledger record', and nothing changes (each case in a transaction rolled back);
//   - a wallet session cannot bind a credential that does not exist, and a payout cannot be
//     booked for a redemption with no burn evidence (foreign keys of the ledger's rules).
// A dropped guard fails both: the floor at once, the generated changes on the first case that
// reaches it (the MUTANT test below drops each required trigger in turn).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { runs } from '../../budget.ts'
import { runService } from '../../service.ts'
import { Cluster } from '../../storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster
let database: string
let client: pg.Client

/** Records the domain tests showed immutable: [table, column or DELETE]. */
const required: readonly (readonly [string, string])[] = [
  ['credentials', 'id'],
  ['credentials', 'public_key'],
  ['credentials', 'wallet'],
  ['credentials', 'rp_id'],
  ['wallet_sessions', 'credential_id'],
  ['wallet_sessions', 'expires_at'],
  ['operations', 'reviewed_route'],
  ['operations', 'DELETE'],
  ['operations', 'owner'],
  ['operations', 'units'],
  ['operations', 'recipient'],
  ['operations', 'reference'],
  ['operations', 'intent'],
  ['bank_movements', 'cents'],
  ['bank_movements', 'DELETE'],
  ['cash_movements', 'delta_cents'],
  ['cash_movements', 'DELETE'],
  ['signed_attempts', 'nonce'],
  ['signed_attempts', 'signed_bytes'],
  ['signed_attempts', 'network_hash'],
  ['finalized_events', 'fields'],
  ['finalized_events', 'DELETE'],
  ['finalized_deliveries', 'DELETE'],
  ['finalized_deliveries', 'units'],
  ['issuance_attempts', 'DELETE'],
]
/** Columns the service advances in place: they must stay unguarded. */
const advancing: readonly (readonly [string, string])[] = [
  ['credentials', 'counter'],
  ['operations', 'state'],
  ['signed_attempts', 'closed_at'],
  ['signed_attempts', 'state'],
]

interface Guard {
  table: string
  /** Guarded columns; every column for an UPDATE trigger without a column list. */
  columns: string[]
  delete: boolean
  trigger: string
}

/** Every reject_change() trigger, as guards per table. */
async function guards(c: pg.Client): Promise<Guard[]> {
  const { rows } = await c.query<{
    table: string
    trigger: string
    updates: boolean
    deletes: boolean
    columns: string[] | null
    all: string[]
  }>(`SELECT c.relname AS table, t.tgname AS trigger,
      (t.tgtype & 16) <> 0 AS updates, (t.tgtype & 8) <> 0 AS deletes,
      (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid=t.tgrelid AND a.attnum = ANY(t.tgattr)) AS columns,
      (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid=t.tgrelid AND a.attnum>0 AND NOT a.attisdropped) AS all
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE p.proname='reject_change' AND NOT t.tgisinternal ORDER BY 1,2`)
  return rows.map((r) => ({
    table: r.table,
    trigger: r.trigger,
    columns: r.updates ? (r.columns?.length ? r.columns : r.all) : [],
    delete: r.deletes,
  }))
}

const guarded = (gs: Guard[], table: string, what: string) =>
  gs.some((g) => g.table === table && (what === 'DELETE' ? g.delete : g.columns.includes(what)))

/** An expression for a value of the column's type that differs from `col` (null if none). */
function changed(type: string, col: string): string | null {
  const text = `coalesce(${col}::text,'')`

  if (type === 'wallet_address') return `('0x'||rpad(md5(${text}),40,'0'))::wallet_address`

  if (type === 'bytes32') return `('0x'||md5(${text})||md5(${text}||'1'))::bytes32`

  if (type === 'uint256') return `(coalesce(${col},0)+1)::uint256`

  if (/^(integer|bigint|smallint|numeric)/.test(type)) return `coalesce(${col},0)+1`

  if (type === 'uuid') return `md5(${text}||'x')::uuid`

  if (type === 'text' || type.startsWith('character')) return `${text}||'x'`

  if (type === 'bytea') return `coalesce(${col},'\\x'::bytea)||'\\x00'::bytea`

  if (type === 'jsonb') return `jsonb_build_object('changed',${col})`

  if (type.startsWith('timestamp')) return `coalesce(${col},'epoch')+interval '1 second'`

  if (type === 'boolean') return `NOT coalesce(${col},false)`

  return null
}

const refused = /immutable ledger record|can only be updated to DEFAULT/

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
  database = await cluster.create()
  // The standard journey (sim/service.ts): its ledger is the one the properties change.
  const run = await runService(cluster, 0x1e0n, { database })
  assert.deepEqual([run.trips, run.errors], [[], []])
  client = new pg.Client({ connectionString: cluster.connectionString(database) })
  await client.connect()
})

after(async () => {
  await client?.end()
  await cluster?.drop(database)
  await cluster?.close()
})

test('the guards cover every record the domain named immutable, and nothing it advances', async () => {
  const gs = await guards(client)

  for (const [table, what] of required)
    assert.ok(guarded(gs, table, what), `${table}.${what} is not guarded`)

  for (const [table, column] of advancing)
    assert.ok(!guarded(gs, table, column), `${table}.${column} is guarded, but the service advances it`)
})

interface Pick {
  guard: number
  row: number
  column: number
  donor: number
  del: boolean
}

/** Guards whose table has rows in this ledger, with their row counts. */
async function populated(gs: Guard[]) {
  const out: (Guard & { n: number })[] = []

  for (const g of gs) {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${g.table}`)

    if (rows[0]!.n > 0) out.push({ ...g, n: rows[0]!.n as number })
  }

  return out
}

/**
 * One generated change, inside the caller's transaction and undone by a savepoint: a guard, a row
 * of its table, a column (to another row's value, else one of its type that differs) or DELETE.
 */
async function attempt(candidates: (Guard & { n: number })[], pick: Pick) {
  const g = candidates[pick.guard % candidates.length]!
  const target = `(SELECT ctid FROM ${g.table} ORDER BY ctid OFFSET ${pick.row % g.n} LIMIT 1)`
  const read = `SELECT to_jsonb(t) AS r FROM ${g.table} t WHERE ctid=${target}`
  const before = JSON.stringify((await client.query(read)).rows)
  let statement: string

  if (g.delete && (pick.del || !g.columns.length))
    statement = `DELETE FROM ${g.table} WHERE ctid=${target}`
  else {
    const column = g.columns[pick.column % g.columns.length]!
    const { rows: types } = await client.query<{ type: string }>(
      `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
      WHERE attrelid=$1::regclass AND attname=$2`,
      [g.table, column],
    )
    const type = types[0]!.type
    const { rows: donors } = await client.query<{ v: string }>(
      `SELECT DISTINCT ${column}::text AS v FROM ${g.table}
      WHERE ${column} IS DISTINCT FROM (SELECT ${column} FROM ${g.table} WHERE ctid=${target})
        AND ${column} IS NOT NULL ORDER BY 1 LIMIT 8`,
    )
    const value = donors.length
      ? `${client.escapeLiteral(donors[pick.donor % donors.length]!.v)}::${type}`
      : changed(type, column)

    if (value === null) return { statement: 'none', skipped: true }

    statement = `UPDATE ${g.table} SET ${column}=${value} WHERE ctid=${target}`
  }

  await client.query('SAVEPOINT attempt')
  let error: unknown

  try {
    await client.query(statement)
  } catch (e) {
    error = e
  }

  await client.query('ROLLBACK TO SAVEPOINT attempt')
  const same = JSON.stringify((await client.query(read)).rows) === before
  return { statement, error, same, skipped: false }
}

const choice = fc.record({
  guard: fc.nat(),
  row: fc.nat(),
  column: fc.nat(),
  donor: fc.nat(),
  del: fc.boolean(),
})

/** The property over `candidates`, each case in a transaction rolled back. */
const immutable = (candidates: (Guard & { n: number })[]) =>
  fc.asyncProperty(choice, async (pick) => {
    await client.query('BEGIN')

    try {
      const a = await attempt(candidates, pick)

      if (a.skipped) return

      assert.ok(
        a.error && refused.test(String((a.error as Error).message)),
        `${a.statement}: ${String(a.error)}`,
      )
      assert.ok(a.same, `${a.statement} changed the record`)
    } finally {
      await client.query('ROLLBACK')
    }
  })

test('any change to an immutable ledger record is refused and changes nothing', async () => {
  await fc.assert(immutable(await populated(await guards(client))), {
    seed: 0x1e01,
    numRuns: runs(60, 2_000),
  })
})

test('a session needs its credential and a payout needs its burn', async () => {
  await fc.assert(
    fc.asyncProperty(fc.uint8Array({ minLength: 8, maxLength: 24 }), fc.nat(), async (bytes, pick) => {
      const ghost = Buffer.from(bytes).toString('base64url')
      const { rows: redemptions } = await client.query(
        `SELECT o.id,o.cents,o.alias FROM operations o WHERE o.kind='redemption' ORDER BY o.id`,
      )
      const statements: [string, unknown[]][] = [
        [
          `INSERT INTO wallet_sessions(digest,credential_id,expires_at) VALUES ($1,$2,now())`,
          [Buffer.from(bytes).toString('hex'), `ghost-${ghost}`],
        ],
      ]

      // A redemption with no payable: booking its payout would pay a burn nobody proved.
      const unburned = redemptions.length
        ? redemptions[pick % redemptions.length]
        : undefined

      if (unburned)
        statements.push([
          `INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
          SELECT md5($1)::uuid,o.id,'redemption',o.cents,o.alias FROM operations o
          WHERE o.id=$2 AND NOT EXISTS (SELECT FROM burn_payables p WHERE p.operation_id=o.id)`,
          [ghost, unburned.id],
        ])

      for (const [text, args] of statements) {
        await client.query('BEGIN')

        try {
          const result = await client.query(text, args)
          // The payout's SELECT may match nothing (its burn exists): nothing was booked then.
          assert.equal(result.rowCount, 0, `${text.split('(')[0]} accepted a dangling record`)
        } catch (error) {
          assert.match(String((error as Error).message), /foreign key|violates/)
        } finally {
          await client.query('ROLLBACK')
        }
      }
    }),
    { seed: 0x1e02, numRuns: runs(20, 300) },
  )
})

// MUTANT: each required guard dropped in turn, inside a transaction rolled back. The floor
// notices every one; where the ledger holds rows of its table, the generated changes do too.
test('dropping any required guard is caught', async () => {
  const gs = await guards(client)
  const dropped = new Map<string, Guard>()

  for (const [table, what] of required) {
    const g = gs.find(
      (x) => x.table === table && (what === 'DELETE' ? x.delete : x.columns.includes(what)),
    )!
    dropped.set(g.trigger, g)
  }

  for (const g of dropped.values()) {
    await client.query('BEGIN')

    try {
      await client.query(`DROP TRIGGER ${g.trigger} ON ${g.table}`)
      const weaker = await guards(client)
      assert.ok(
        required.some(([table, what]) => !guarded(weaker, table, what)),
        `dropping ${g.trigger} left the floor intact`,
      )
      const rows = await populated([g])
      await client.query('SAVEPOINT mutant')

      if (rows.length) {
        // The property, run against the weakened table inside this transaction.
        const property = fc.asyncProperty(choice, async (pick) => {
          const a = await attempt(rows, pick)
          assert.ok(a.skipped || (a.error && refused.test(String((a.error as Error).message))))
        })
        const found = await fc.check(property, { seed: 0x1e03, numRuns: 30 })
        assert.ok(found.failed, `the generated changes missed the dropped ${g.trigger}`)
      }
    } finally {
      await client.query('ROLLBACK')
    }
  }
})
