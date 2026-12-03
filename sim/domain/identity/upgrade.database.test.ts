// Upgrading a ledger whose wallet sessions predate credential binding (db/migrations 003), on real
// PostgreSQL. This is outside the simulation's boundary: a simulated run always starts from a
// migrated template, so the upgrade itself is checked here, by the real migration code (`migrate`,
// then `migrateService` as the service runs it) over generated legacy ledgers.
//
// For any legacy ledger (migrations 001 and 002 applied; credentials with counters; wallet sessions
// that record a wallet, live or expired; operator sessions), the upgrade:
//   - ends every legacy wallet session: none survives, and its cookie no longer authenticates
//     (the service's own identity route answers 401);
//   - keeps every credential, its key and its counter, and every operator session, unchanged;
//   - records exactly the reviewed base migrations with their digests.
// Each case runs in a private schema inside one transaction that is rolled back. MUTANT: the same
// upgrade with its migration text changed at the files port (`mutants`) must fail the property.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { baseMigrations, migrate, type Database, type Sql } from '../../../db/index.ts'
import { extensionReceipts } from '../../../deploy/runtime/ledger.ts'
import { digest } from '../../../server/identity/http.ts'
import { createIdentity } from '../../../server/identity/index.ts'
import { migrateService } from '../../../server/storage/migration.ts'
import { system, type Files } from '../../../shared/runtime/index.ts'
import { runs } from '../../budget.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let client: pg.Client
const rpId = 'wallet.example.org'
const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../db/migrations/${name}`, import.meta.url)), 'utf8')
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** The database port on this client, inside the case's transaction: savepoints, not BEGIN. */
function database(c: pg.Client): Database {
  const sql: Sql = {
    query: (text: string, args?: unknown[]) => c.query(text, args) as never,
    exec: async (text: string) => {
      await c.query(text)
    },
  } as Sql
  let depth = 0
  return {
    async transaction(work) {
      const name = `s${++depth}`
      await c.query(`SAVEPOINT ${name}`)

      try {
        const result = await work(sql)
        await c.query(`RELEASE SAVEPOINT ${name}`)
        return result
      } catch (error) {
        await c.query(`ROLLBACK TO SAVEPOINT ${name}`)
        throw error
      } finally {
        depth--
      }
    },
  }
}

/** MUTANTS of the upgrade: its 003 text changed as the files port reads it. */
const mutants = {

  /** The upgrade also ends operator sessions. */
  'ends-operator-sessions': (text: string) => `DELETE FROM admin_sessions;\n${text}`,

  /** The upgrade keeps legacy wallet sessions, with no credential bound. */
  'keeps-legacy-sessions': (text: string) =>
    text
      .replace('DELETE FROM wallet_sessions;', '')
      .replace('ADD COLUMN credential_id text NOT NULL', 'ADD COLUMN credential_id text'),

  /** The upgrade resets every credential's counter. */
  'resets-counters': (text: string) => `${text}\nUPDATE credentials SET counter=0;`,
} as const

function files(mutant?: keyof typeof mutants): Pick<Files, 'read'> {
  return {
    read(path, limit) {
      const text = system.files.read(path, limit)

      if (!mutant || !path.endsWith('003-session-credential.sql')) return text

      return Buffer.from(mutants[mutant](text.toString('utf8')))
    },
  }
}

const bytes = (n: number) =>
  fc.uint8Array({ minLength: n, maxLength: n }).map((b) => Buffer.from(b))
const hex = (n: number) => bytes(n).map((b) => b.toString('hex'))

/** A session cookie value as the service issues them: 32 bytes of base64url. */
const token = bytes(32).map((b) => b.toString('base64url'))
const legacy = fc.record({
  credentials: fc.uniqueArray(
    fc.record({
      id: fc.stringMatching(/^[A-Za-z0-9_-]{8,24}$/),
      key: hex(64),
      wallet: hex(20),
      counter: fc.nat({ max: 1_000_000 }),
    }),
    { maxLength: 4, selector: (c) => c.id },
  ),
  sessions: fc.uniqueArray(
    fc.record({ token, owner: fc.nat(), hours: fc.integer({ min: -48, max: 48 }) }),
    { maxLength: 5, selector: (s) => s.token },
  ),
  operators: fc.uniqueArray(fc.record({ token, minutes: fc.integer({ min: -60, max: 60 }) }), {
    maxLength: 3,
    selector: (o) => o.token,
  }),
})
type Legacy = typeof legacy extends fc.Arbitrary<infer T> ? T : never

/** Builds the legacy ledger, upgrades it and checks the properties; throws on a violation. */
async function upgrade(state: Legacy, mutant?: keyof typeof mutants) {
  const schema = `upgrade_${process.pid}`
  await client.query('BEGIN')

  try {
    await client.query(`CREATE SCHEMA ${schema}`)
    await client.query(`SET LOCAL search_path TO ${schema}, public`)
    await client.query(`CREATE TABLE schema_migrations (name text PRIMARY KEY,
      sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)

    for (const name of baseMigrations.slice(0, 2)) {
      const text = read(name)
      await client.query(text)
      await client.query('INSERT INTO schema_migrations(name,sha256) VALUES ($1,$2)', [
        name,
        sha(text),
      ])
    }

    // Wallets are unique per credential, so each legacy credential names its own wallet; a
    // legacy session names the wallet of one of them.
    const wallets = state.credentials.map(
      (c, i) => `0x${c.wallet.slice(0, 38)}${i.toString(16).padStart(2, '0')}`,
    )

    for (const [i, c] of state.credentials.entries())
      await client.query(
        `INSERT INTO credentials(id,public_key,rp_id,wallet,counter) VALUES ($1,$2,$3,$4,$5)`,
        [c.id, `0x${c.key}`, rpId, wallets[i], c.counter],
      )

    for (const s of wallets.length ? state.sessions : [])
      await client.query(
        `INSERT INTO wallet_sessions(digest,wallet,expires_at)
        VALUES ($1,$2,now()+make_interval(hours=>$3))`,
        [digest(s.token), wallets[s.owner % wallets.length], s.hours],
      )

    for (const o of state.operators)
      await client.query(
        `INSERT INTO admin_sessions(digest,expires_at) VALUES ($1,now()+make_interval(mins=>$2))`,
        [digest(o.token), o.minutes],
      )

    const snapshot = async () =>
      (
        await client.query(`SELECT
          (SELECT coalesce(json_agg(json_build_object('id',id,'key',public_key,'rp',rp_id,
            'wallet',wallet,'counter',counter::text) ORDER BY id),'[]') FROM credentials) AS c,
          (SELECT coalesce(json_agg(json_build_object('digest',digest,'expires',expires_at)
            ORDER BY digest),'[]') FROM admin_sessions) AS o`)
      ).rows[0]
    const before = await snapshot()
    const db = database(client)
    await migrate(db, files(mutant))
    await migrateService(db, files(mutant))
    const afterwards = await snapshot()
    const { rows } = await client.query(`SELECT
      (SELECT count(*)::int FROM wallet_sessions) AS sessions,
      (SELECT json_agg(json_build_object('name',name,'sha',sha256) ORDER BY name)
        FROM schema_migrations WHERE name LIKE '00_-%.sql') AS migrations`)
    assert.equal(rows[0].sessions, 0, 'a legacy wallet session survived the upgrade')
    assert.deepEqual(afterwards, before, 'the upgrade changed a credential or an operator session')
    assert.deepEqual(
      rows[0].migrations,
      baseMigrations.map((name) => ({ name, sha: sha(read(name)) })),
    )

    // A legacy cookie no longer authenticates through the service's identity route.
    const identity = createIdentity({ runtime: system, db, origin: `https://${rpId}`, rpId })

    for (const s of state.sessions) {
      const response = await identity.routes.request('/api/identity/session', {
        headers: { Cookie: `__Host-demousd-wallet=${s.token}` },
      })
      assert.equal(response.status, 401, 'a legacy session still authenticates')
    }
  } finally {
    await client.query('ROLLBACK')
  }
}

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  client = new pg.Client({ connectionString: url, options: '-c TimeZone=UTC' })
  await client.connect()
})

after(() => client?.end())

test('the upgrade ends every legacy wallet session and keeps everything else', async () => {
  await fc.assert(
    fc.asyncProperty(legacy, (state) => upgrade(state)),
    { seed: 0x9a01, numRuns: runs(6, 200) },
  )
})

// Capture both the session-to-credential and historic owner-to-wallet references. A dropped
// constraint can leave every old row intact while admitting a dangling reference tomorrow.
async function historicBindings() {
  return (
    await client.query(`SELECT
    (SELECT jsonb_build_array(id,wallet,public_key,rp_id,counter)
       FROM credentials WHERE id='fixture') AS credential,
    (SELECT jsonb_build_array(digest,credential_id,expires_at)
       FROM wallet_sessions WHERE digest='bound') AS session,
    (SELECT to_jsonb(h) FROM handoff_limit h) AS handoff,
    (SELECT to_jsonb(l) FROM payment_links l) AS link,
    (SELECT to_jsonb(o) FROM operations o) AS operation,
    (SELECT to_jsonb(b) FROM bank_movements b) AS bank,
    (SELECT cents FROM cash_position WHERE singleton) AS cash,
    (SELECT array_agg(pg_get_constraintdef(oid) ORDER BY conrelid::regclass::text, conname)
     FROM pg_constraint WHERE contype='f' AND confrelid='credentials'::regclass AND conrelid IN
       ('wallet_sessions'::regclass,'handoff_limit'::regclass,'payment_links'::regclass)) AS fks`)
  ).rows[0]
}

test('004 preserves a populated 003 ledger including bound sessions and payments', async () => {
  const fixture = new URL('../../../ops/s3-recovery/', import.meta.url)
  const history = execFileSync(
    'python3',
    ['-B', fileURLToPath(new URL('upgrade_fixture.py', fixture))],
    { encoding: 'utf8', timeout: 10_000, maxBuffer: 524288 },
  )
  const schema = `recovery_upgrade_${process.pid}`
  await client.query('BEGIN')

  try {
    await client.query(`CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}`)
    await client.query(history)
    await client.query(readFileSync(new URL('fixture.sql', fixture), 'utf8'))
    await client.query(`INSERT INTO wallet_sessions(digest,credential_id,expires_at)
        VALUES ('bound','fixture',now()+interval '1 hour');
        INSERT INTO handoff_limit SELECT wallet,now(),2 FROM credentials;
        INSERT INTO payment_links(id,owner,request_key,chain_id,token,recipient,units,memo,
          created_at,expires_at) SELECT repeat('L',22),owner,'link',chain_id,token,owner,units,
          reference,now(),now()+interval '1 hour' FROM operations;`)
    const before = await historicBindings()
    assert.equal(before.fks.length, 3)
    assert.equal(before.cash, 37)
    const db = database(client)
    await migrateService(db, system.files)
    assert.deepEqual(await historicBindings(), before)
    const migration = '004-wallet-recovery.sql'
    const receipt = await client.query('SELECT sha256 FROM schema_migrations WHERE name=$1', [
      migration,
    ])
    assert.deepEqual(receipt.rows, [{ sha256: sha(read(migration)) }])
    await migrateService(db, system.files)
    assert.deepEqual(await historicBindings(), before)
  } finally {
    await client.query('ROLLBACK')
  }
})

test('005 preserves populated 004 receipts without promoting B', async () => {
  const fixture = new URL('../../../ops/s3-recovery/', import.meta.url)
  const history = execFileSync(
    'python3',
    ['-B', fileURLToPath(new URL('upgrade_fixture.py', fixture)), '--through-004'],
    { encoding: 'utf8', timeout: 10_000, maxBuffer: 524288 },
  )
  const schema = `promotion_upgrade_${process.pid}`
  const name = '005-recovery-promotions.sql'
  const prior = () =>
    client.query('SELECT * FROM schema_migrations WHERE name<>$1 ORDER BY name', [name])
  const bindings = () =>
    client.query(`SELECT to_jsonb(a) AS activation,to_jsonb(s) AS submission,
    to_jsonb(b) AS replacement,to_jsonb(k) AS login,to_jsonb(w) AS session,to_jsonb(o) AS payment
    FROM recovery_activations a JOIN recovery_signers b USING(id) JOIN wallet_login_keys k USING(id)
    JOIN recovery_submissions s ON s.operation_id=a.operation_id
    JOIN wallet_sessions w ON w.recovered_id=a.id JOIN operations o ON o.owner=b.wallet`)
  await client.query('BEGIN')

  try {
    await client.query(`CREATE SCHEMA ${schema}; SET LOCAL search_path TO ${schema}`)
    await client.query(history)
    await client.query(readFileSync(new URL('fixture.sql', fixture), 'utf8'))
    await client.query(readFileSync(new URL('recovery-fixture.sql', fixture), 'utf8'))
    const before = await bindings()
    assert.equal(before.rowCount, 1)
    assert.equal(before.rows[0].login.authority, 'limited')
    const old = await prior()
    assert.equal(old.rowCount, 14)
    const db = database(client)
    await migrateService(db, system.files)
    await migrateService(db, system.files)

    // Released receipts are untouched; the only additions are this release's later extensions.
    const upgraded = (await prior()).rows
    const released = new Set(old.rows.map((r) => r.name))
    assert.deepEqual(
      upgraded.filter((r) => released.has(r.name)),
      old.rows,
    )
    assert.deepEqual(
      upgraded.filter((r) => !released.has(r.name)).map((r) => r.name),
      extensionReceipts.filter((n) => !released.has(n)),
    )
    assert.deepEqual((await bindings()).rows, before.rows)
    assert.deepEqual((await client.query('SELECT id FROM recovery_promotions')).rows, [])
    const receipt = await client.query('SELECT sha256 FROM schema_migrations WHERE name=$1', [name])
    assert.deepEqual(receipt.rows, [{ sha256: sha(read(name)) }])
  } finally {
    await client.query('ROLLBACK')
  }
})

test('each mutant of the upgrade fails the property', async () => {

  // A ledger with a credential, a legacy wallet session and an operator session, so every
  // mutant has something to break.
  const witnessed = fc.record({
    credentials: legacy.map((l) => l.credentials).filter((c) => c.some((x) => x.counter > 0)),
    sessions: legacy.map((l) => l.sessions).filter((s) => s.length > 0),
    operators: legacy.map((l) => l.operators).filter((o) => o.length > 0),
  })

  for (const mutant of Object.keys(mutants) as (keyof typeof mutants)[]) {
    const found = await fc.check(
      fc.asyncProperty(witnessed, (state) => upgrade(state, mutant)),
      { seed: 0x9a02, numRuns: 3, endOnFailure: true },
    )
    assert.ok(found.failed, `${mutant} passed the upgrade property`)
  }
})
