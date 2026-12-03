import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import fc from 'fast-check'
import { Pool } from 'pg'
import { toHex } from 'viem'
import { createOperations } from '../server/payments/operations.ts'
import { migrateService } from '../server/storage/migration.ts'
import { checkedUpgrade, upgradeStatus } from './prepare-upgrade.ts'
import { checkAdmission } from './runtime/startup.ts'
import { extensionReceipts, inspectServiceRole, pendingMigrations } from './runtime/ledger.ts'
import { baseMigrations, migrate, postgres, type Database, type Sql } from '../db/index.ts'
import { reportDatabase } from '../server/storage/report-database.ts'
import { system } from '../shared/runtime/index.ts'

// End-to-end ACL check on a real PostgreSQL engine: migrations, the atomic upgrade, grants.sql,
// the projected reader, and what the service role may do. PostgreSQL's privilege system is the
// component under test, so it runs outside the simulation (which connects as one owner): on PGlite
// in the push check, and on postgres:18.7 inside the packaged image (deploy/test-schema,
// DEMOUSD_DISPOSABLE_PG=1). The example lists are properties over the live catalog.

// sim/budget.ts's push and sweep counts. The packaged image has no sim/ directory, so the rule is
// restated here: SIM_SWEEP=1 runs the sweep count.
const runs = (push: number, sweep: number) => (process.env.SIM_SWEEP === '1' ? sweep : push)
const sql = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')

// Roll back whatever a probe did: thrown through the transaction after the probe ran.
class Rollback extends Error {}
const rolledBack = async (db: Database, work: (tx: Sql) => Promise<void>) =>
  assert.rejects(
    db.transaction(async (tx) => {
      await work(tx)
      throw new Rollback()
    }),
    Rollback,
  )

// ---------------------------------------------------------------- recorded history

// Receipts in application order (deploy/runtime/ledger.ts): the base files, then the extensions.
// The base files pendingMigrations requires, then its extension receipts: one source of truth, so a
// new migration changes what "newest" means here exactly as it does in production.
const receipts = [...baseMigrations, ...extensionReceipts]

type Damage =
  | { kind: 'drop'; names: string[] }
  | { kind: 'digest' | 'rename'; name: string; value: string }
  | { kind: 'extra'; value: string }

const damage: fc.Arbitrary<Damage> = fc.oneof(
  fc.subarray(receipts, { minLength: 1 }).map((names) => ({ kind: 'drop' as const, names })),
  fc
    .tuple(
      fc.constantFrom('digest' as const, 'rename' as const),
      fc.constantFrom(...receipts),
      fc.stringMatching(/^[0-9a-f]{64}$/),
    )
    .map(([kind, name, value]) => ({
      kind,
      name,
      value: kind === 'rename' ? 'x-' + value : value,
    })),
  fc
    .stringMatching(/^[0-9a-f]{8}$/)
    .map((value) => ({ kind: 'extra' as const, value: 'x-' + value })),
)

// Only a prefix from this release or the pre-recovery release is an upgrade.
function verdict(d: Damage): 'pending' | 'migration mismatch' | 'unsupported history' {
  if (d.kind === 'extra') return 'unsupported history'

  if (d.kind !== 'drop') return 'migration mismatch'

  if (d.names.length === receipts.length) return 'unsupported history'

  const kept = receipts.filter((name) => !d.names.includes(name))
  const legacy = [...baseMigrations.slice(0, 3), ...extensionReceipts.slice(0, 10)]
  const limited = [...baseMigrations.slice(0, 4), ...extensionReceipts.slice(0, 10)]
  return [receipts, limited, legacy].some((order) => kept.every((name, i) => name === order[i]))
    ? 'pending'
    : 'migration mismatch'
}

async function historyProperty(db: Database) {
  await fc.assert(
    fc.asyncProperty(damage, async (d) => {
      const expected = verdict(d)
      const pending = () =>
        db.transaction(async (tx) => {
          if (d.kind === 'drop')
            await tx.query('DELETE FROM schema_migrations WHERE name = ANY($1)', [d.names])
          else if (d.kind === 'digest')
            await tx.query('UPDATE schema_migrations SET sha256=$2 WHERE name=$1', [
              d.name,
              d.value,
            ])
          else if (d.kind === 'rename')
            await tx.query('UPDATE schema_migrations SET name=$2 WHERE name=$1', [d.name, d.value])
          else
            await tx.query('INSERT INTO schema_migrations(name,sha256) VALUES ($1,$1)', [d.value])

          const result = await pendingMigrations(tx, system.files)
          throw Object.assign(new Rollback(), { result })
        })

      if (expected === 'pending')
        await assert.rejects(pending(), (e) => (e as { result?: unknown }).result === true)
      else await assert.rejects(pending(), { message: expected })

      assert.equal(await db.transaction((tx) => pendingMigrations(tx, system.files)), false)
    }),
    {
      seed: 0x5e11,
      numRuns: runs(12, 120),
      examples: [
        [{ kind: 'drop', names: ['005-recovery-promotions.sql'] }],
        [{ kind: 'drop', names: ['004-wallet-recovery.sql', '005-recovery-promotions.sql'] }],
        [{ kind: 'drop', names: ['005-recovery'] }],
        [{ kind: 'drop', names: ['004-wallet-recovery.sql'] }],
        [{ kind: 'drop', names: ['004-wallet-recovery.sql', '005-recovery'] }],
        [{ kind: 'digest', name: '007-verified-replay', value: 'wrong' }],
        [{ kind: 'rename', name: '008-recovery-fences', value: 'future' }],
        [{ kind: 'drop', names: ['008-recovery-fences'] }],
      ],
    },
  )
}

// ---------------------------------------------------------------- service authority

// inspectServiceRole's contract: any authority beyond the reviewed service role (a write on the
// migration history or cash accounts, CREATE on the database or schema, migrator membership or
// a role attribute) is refused before the service starts.
const protectedTables = ['schema_migrations', 'cash_position', 'cash_movements']

async function authorityProperty(admin: Database, columns: Map<string, string[]>) {
  const write = fc.oneof(
    fc
      .tuple(fc.constantFrom(...protectedTables), fc.constantFrom('INSERT', 'DELETE', 'TRUNCATE'))
      .map(([t, p]) => `GRANT ${p} ON ledger.${t} TO service`),
    fc
      .constantFrom(...protectedTables)
      .chain((t) =>
        fc
          .constantFrom(...columns.get(t)!)
          .chain((c) =>
            fc.constantFrom(
              `GRANT UPDATE(${c}) ON ledger.${t} TO service`,
              `GRANT INSERT(${c}) ON ledger.${t} TO service`,
            ),
          ),
      ),
    fc.constantFrom(
      'GRANT CREATE ON SCHEMA ledger TO service',
      `DO $$ BEGIN
        EXECUTE format('GRANT CREATE ON DATABASE %I TO service',current_database()); END $$`,
      'GRANT migrator TO service',
      'ALTER ROLE service CREATEDB',
      'ALTER ROLE service CREATEROLE',
    ),
  )
  await fc.assert(
    fc.asyncProperty(fc.option(write, { nil: undefined }), async (grant) => {
      const inspect = admin.transaction(async (tx) => {
        if (grant) await tx.exec(grant)

        await tx.exec('SET LOCAL ROLE service; SET LOCAL search_path TO ledger')
        await inspectServiceRole(tx)
        throw new Rollback()
      })

      if (grant) await assert.rejects(inspect, { message: 'wrong service authority' })
      else await assert.rejects(inspect, Rollback)
    }),
    {
      seed: 0x5e12,
      numRuns: runs(10, 100),
      examples: [
        ['GRANT UPDATE(cents) ON ledger.cash_position TO service'],
        ['GRANT INSERT(cutover_order) ON ledger.recovery_promotions TO service'],
        ['GRANT UPDATE(block_number) ON ledger.recovery_promotions TO service'],
        ['GRANT TRUNCATE ON ledger.recovery_promotions TO service'],
        [undefined],
      ],
    },
  )
}

// The reviewed grants (runtime/grants.sql) as data: object -> privileges, where a privilege is
// `SELECT`, `INSERT` or `UPDATE` for the whole table, or `UPDATE(column)`.
function reviewedGrants() {
  const text = sql('./runtime/grants.sql').replace(/--.*$/gm, '').split('DO $$')[0]!
  const grants = new Map<string, Set<string>>()

  for (const [, privileges, objects] of text.matchAll(
    /GRANT\s+([\s\S]+?)\s+ON\s+([\s\S]+?)\s+TO\s+service\s*;/g,
  )) {
    for (const object of objects!.replace(/^(?:SEQUENCE|FUNCTION)\s+/, '').split(',')) {
      const set = grants.get(object.trim()) ?? new Set()
      grants.set(object.trim(), set)

      for (const [, name, list] of privileges!.matchAll(/(\w+)(?:\(([^)]*)\))?/g)) {
        if (list === undefined) set.add(name!)
        else for (const column of list.split(',')) set.add(`${name}(${column.trim()})`)
      }
    }
  }

  return grants
}

interface Column {
  table: string
  column: string
}
type TableOp = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE'
type Probe =
  | { on: 'table'; op: TableOp; table: string; column: string }
  | { on: 'sequence'; op: 'nextval' | 'setval'; table: string }
  | { on: 'schema'; op: 'CREATE'; table: string }

// Privileges are checked before a statement runs, so a refusal is always "permission denied"
// for the probed object; any other outcome (success, a constraint or trigger error) means the
// privilege check passed. Every probe is rolled back.
function statement(p: Probe) {
  if (p.on === 'schema') return `CREATE TABLE ${p.table}(n int)`

  if (p.on === 'sequence')
    return p.op === 'nextval' ? `SELECT nextval('${p.table}')` : `SELECT setval('${p.table}',1)`

  const { table: t, column: c } = p
  return {
    SELECT: `SELECT "${c}" FROM "${t}" WHERE false`,
    INSERT: `INSERT INTO "${t}" ("${c}") VALUES (DEFAULT)`,
    UPDATE: `UPDATE "${t}" SET "${c}"=DEFAULT WHERE false`,
    DELETE: `DELETE FROM "${t}" WHERE false`,
    TRUNCATE: `TRUNCATE "${t}"`,
  }[p.op]
}

function reviewed(grants: Map<string, Set<string>>, p: Probe) {
  const set = grants.get(p.table) ?? new Set()

  if (p.on === 'schema') return false

  if (p.on === 'sequence') return set.has('UPDATE') || (p.op === 'nextval' && set.has('USAGE'))

  if (p.op === 'SELECT' || p.op === 'INSERT' || p.op === 'UPDATE')
    return set.has(p.op) || set.has(`${p.op}(${p.column})`)

  return set.has(p.op)
}

// Refused whatever grants.sql says: the migration history and cash accounts are written only by
// the migrator and the bank trigger; recorded evidence is immutable to the service.
function mustRefuse(p: Probe) {
  if (p.on !== 'table') return p.on === 'schema' || p.op === 'setval'

  if (p.op === 'SELECT') return false

  if (protectedTables.includes(p.table)) return true

  return (
    p.op === 'TRUNCATE' ||
    (p.table === 'recovery_promotions' &&
      (p.op === 'UPDATE' ||
        p.op === 'DELETE' ||
        (p.op === 'INSERT' && p.column === 'cutover_order'))) ||
    (p.table === 'signed_attempts' &&
      (p.op === 'DELETE' || (p.op === 'UPDATE' && p.column === 'signed_bytes'))) ||
    (p.table === 'mint_jobs' && p.op === 'UPDATE' && p.column === 'operation_id') ||
    (p.table === 'retirement_conflicts' && p.op === 'DELETE') ||
    (p.table === 'verified_legacy_events' && p.op === 'UPDATE')
  )
}

// What PostgreSQL enforces for the service role equals the reviewed grants, for every table,
// column and privilege in the ledger, and never admits a protected write.
async function aclProperty(service: Database, catalog: Column[]) {
  const grants = reviewedGrants()
  const ops: TableOp[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']
  const probe: fc.Arbitrary<Probe> = fc.oneof(
    {
      weight: 12,
      arbitrary: fc
        .tuple(fc.constantFrom(...catalog), fc.constantFrom(...ops))
        .map(([c, op]): Probe => ({ on: 'table', op, ...c })),
    },
    {
      weight: 1,
      arbitrary: fc
        .constantFrom('nextval' as const, 'setval' as const)
        .map((op): Probe => ({ on: 'sequence', op, table: 'review_revision' })),
    },
    {
      weight: 1,
      arbitrary: fc.constant<Probe>({ on: 'schema', op: 'CREATE', table: 'unauthorized' }),
    },
  )
  const at = (table: string, op: TableOp, column?: string): [Probe] => {
    const c = catalog.find((r) => r.table === table && (column ?? r.column) === r.column)!
    return [{ on: 'table', op, ...c }]
  }

  await fc.assert(
    fc.asyncProperty(probe, async (p) => {
      const object = p.on === 'schema' ? 'schema ledger' : `${p.on} ${p.table}`
      let refused = false
      await rolledBack(service, async (tx) => {
        try {
          await tx.exec(statement(p))
        } catch (error) {
          refused = (error as Error).message === `permission denied for ${object}`
        }
      })

      const expected = !reviewed(grants, p)
      assert.equal(refused, expected, `${statement(p)}: refused ${refused}, reviewed ${!expected}`)

      if (mustRefuse(p)) assert.equal(refused, true, `${statement(p)} is a protected write`)
    }),
    {
      seed: 0x5e13,
      numRuns: runs(80, 800),
      examples: [

        // Refused: direct cash, history and evidence edits, sequence resets and DDL.
        at('cash_position', 'UPDATE', 'cents'),
        at('signed_attempts', 'TRUNCATE'),
        at('signed_attempts', 'DELETE'),
        at('mint_jobs', 'UPDATE', 'operation_id'),
        at('schema_migrations', 'DELETE'),
        at('recovery_promotions', 'INSERT', 'cutover_order'),
        at('recovery_promotions', 'UPDATE', 'block_hash'),
        at('recovery_promotions', 'DELETE'),
        at('recovery_promotions', 'INSERT', 'operation_id'),
        at('signed_attempts', 'UPDATE', 'signed_bytes'),
        at('retirement_conflicts', 'DELETE'),
        at('verified_legacy_events', 'UPDATE', 'fields'),
        [{ on: 'sequence', op: 'setval', table: 'review_revision' }],
        [{ on: 'schema', op: 'CREATE', table: 'unauthorized' }],

        // Admitted: the worker writes the runtime performs.
        at('token_activity', 'UPDATE', 'native_transfer'),
        at('payout_retries', 'UPDATE', 'stalled'),
        at('retirement_effects', 'UPDATE', 'event_id'),
        at('wallet_budget', 'UPDATE', 'spent'),
        at('sponsor_budget', 'UPDATE', 'settled_block'),
        at('absent_attempts', 'INSERT'),
        at('retirement_pages', 'DELETE'),
        at('burn_payables', 'UPDATE', 'operation_id'),
        [{ on: 'sequence', op: 'nextval', table: 'review_revision' }],
      ],
    },
  )
}

// ---------------------------------------------------------------- the scripted upgrade

async function exercise(admin: Database) {
  await admin.transaction((tx) =>
    tx.exec(`CREATE ROLE service; CREATE ROLE migrator;
    DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO migrator',current_database());
    END $$;
    CREATE SCHEMA ledger AUTHORIZATION migrator; GRANT USAGE ON SCHEMA ledger TO service;`),
  )
  const role = (name: 'migrator' | 'service'): Database => ({
    transaction: (f) =>
      admin.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${name}; SET LOCAL search_path TO ledger`)
        return f(tx)
      }),
  })
  const db = role('migrator')
  const service = role('service')
  await assert.rejects(
    db.transaction((tx) => pendingMigrations(tx, system.files)),
    /does not exist/,
  )
  await migrate(db, system.files)
  assert.equal(await db.transaction((tx) => pendingMigrations(tx, system.files)), true)

  // Exercise 007's conditional namespace creation and a failure AFTER the last migration.
  await db.transaction((tx) =>
    tx.exec(`INSERT INTO finalized_events
    (chain_id,emitter,tx_hash,log_index,block_number,block_hash,event_type,fields)
    VALUES(42431,'0x'||repeat('1',40),'0x'||repeat('2',64),0,1,'0x'||repeat('3',64),
      'unmatchedMint','{}')`),
  )

  // No live release or chain in the disposable cluster. Exercise the command's real fence,
  // migration lock, checksum, DDL and grants under the same PostgreSQL transaction.
  const accepted = () => {}
  const releaseChecks = { ledger: accepted, policy: accepted, secrets: accepted, chain: accepted }
  const upgrade = (tx: Sql) => checkedUpgrade(tx, releaseChecks)
  await assert.rejects(
    db.transaction(async (tx) => {
      await upgrade(tx)
      await tx.exec('GRANT SELECT ON missing_probe TO service')
    }),
    /missing_probe/,
  )
  assert.equal(await db.transaction((tx) => pendingMigrations(tx, system.files)), true)

  // Interrupt the real service migrator at its first 009 statement: 008 commits, but no 009
  // receipt or DDL does. Probe that prefix through the same restricted login as deployment.
  await db.transaction((tx) => tx.exec('CREATE TABLE issuer_absences (id integer)'))
  await assert.rejects(migrateService(db, system.files), /issuer_absences.*already exists/)
  await db.transaction((tx) =>
    tx.exec('DROP TABLE issuer_absences; GRANT SELECT ON schema_migrations TO service'),
  )
  assert.equal(await service.transaction(upgradeStatus), 'pending')

  // The deploy probe must distinguish an impostor receipt from a supported but pending ledger.
  await db.transaction((tx) =>
    tx.exec("UPDATE schema_migrations SET name='unknown' WHERE name='008-recovery-fences'"),
  )
  await assert.rejects(service.transaction(upgradeStatus), /migration mismatch/)
  await db.transaction((tx) =>
    tx.exec("UPDATE schema_migrations SET name='008-recovery-fences' WHERE name='unknown'"),
  )

  await assert.rejects(
    db.transaction((tx) =>
      checkedUpgrade(tx, {
        ...releaseChecks,
        chain: () => {
          throw new Error('refused fixture')
        },
      }),
    ),
    /chain/,
  )
  assert.equal(await service.transaction(upgradeStatus), 'pending')
  let sawCommittedUpgrade = false
  await checkAdmission(
    'start',
    (name, work) => work(role(name)),
    upgrade,
    (reader) =>
      reader.transaction(async (tx) => {
        await inspectServiceRole(tx)
        sawCommittedUpgrade = !(await pendingMigrations(tx, system.files))
      }),
  )
  assert.equal(sawCommittedUpgrade, true)
  assert.equal(await service.transaction(upgradeStatus), 'current')

  // Stray writer grants are reset by the next upgrade's grants.sql (aclProperty checks).
  await db.transaction((tx) =>
    tx.exec(`GRANT DELETE ON signed_attempts TO service;
      GRANT UPDATE ON mint_jobs TO service;
      GRANT UPDATE(signed_bytes) ON signed_attempts TO service;
      GRANT UPDATE ON SEQUENCE review_revision TO service;`),
  )
  await db.transaction(upgrade)
  await service.transaction(inspectServiceRole)
  const { rows } = await admin.transaction((tx) =>
    tx.query(`SELECT c.relname AS table, a.attname AS column
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid
      WHERE n.nspname='ledger' AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped
      ORDER BY 1, 2`),
  )
  const catalog = rows as Column[]
  const columns = new Map<string, string[]>()

  for (const { table, column } of catalog)
    columns.set(table, [...(columns.get(table) ?? []), column])

  await authorityProperty(admin, columns)
  await historyProperty(db)

  // Commit verified evidence through the restricted writer. The operator sees the projected
  // row; the ordinary worker must still see the immutable legacy event on its next transaction.
  await service.transaction((tx) =>
    tx.exec(`INSERT INTO verified_legacy_events
    SELECT id,'mint','{"amount":"1"}',NULL FROM finalized_events`),
  )
  const events = (tx: Sql) => tx.query('SELECT event_type FROM finalized_events')
  assert.equal((await service.transaction(events)).rows[0]?.event_type, 'unmatchedMint')
  const report = await reportDatabase(service)
  assert.equal((await report.transaction(events)).rows[0]?.event_type, 'mint')
  await report.transaction((tx) => tx.query('SELECT * FROM funded_obligations LIMIT 1'))
  await service.transaction(async (tx) => {
    assert.equal(
      (
        await tx.query(sql('./proof.sql').replace(":'operation_id'", '$1'), [
          '00000000-0000-0000-0000-000000000000',
        ])
      ).rows.length,
      0,
    )
    assert.equal((await tx.query(sql('./movements.sql'))).rows.length, 0)

    // Exercise the identity consumer's exact INSERT and SELECT column privileges. A missing
    // grant must fail even if reviewedGrants and the catalog agree on its absence.
    const result = await tx.query(`INSERT INTO recovery_promotions(id,operation_id,transaction_hash,
      block_hash,block_number,config_commitment,replacement_valid_before)
      SELECT id,operation_id,transaction_hash,block_hash,block_number,config_commitment,
        replacement_valid_before FROM recovery_promotions WHERE false RETURNING cutover_order`)
    assert.deepEqual(result.rows, [])
  })

  // Actual funding admission, service-role post_cash trigger and idempotent replay. Only the
  // public route observation is a fixture. No signer, worker, listener or transport is installed.
  const ops = createOperations({
    runtime: system,
    db: service,
    chainId: 42431,
    token: toHex(1, { size: 20 }),
    controller: toHex(2, { size: 20 }),
    sponsorWallet: toHex(3, { size: 20 }),
    reviewRoute: async ({ requestedAddress }) => ({
      requestedAddress,
      resolvedReceiver: requestedAddress,
      blockHash: toHex(1, { size: 32 }),
      expectedDisposition: 'delivered',
    }),
    relay: {
      prepare: async () => {
        throw new Error('unexpected signing')
      },
    },
  })
  const funded = await ops.corporateDeposit('acl-fixture', '1')
  assert.equal((await ops.corporateDeposit('acl-fixture', '1')).id, funded.id)
  assert.equal(
    (await service.transaction((tx) => tx.query('SELECT cents FROM cash_position'))).rows[0]?.cents,
    100,
  )

  await guardProperty(service, funded.id)
  await aclProperty(service, catalog)
}

// 014-lifecycle-guards: the service keeps its UPDATE grants, but the database refuses every move
// a writer must never make, in any order: a terminal operation or settled mint job moving on, a
// closed attempt reopening, a set-once link changing, a passkey counter going back, a confirmed
// top-up returning to proposed, an unknown state. The legal forward moves still pass.
async function guardProperty(service: Database, operation: string) {
  const attempt = '00000000-0000-4000-8000-0000000000a1'
  const insertAttempt = `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,
    nonce,signed_bytes,network_hash,expires_at) SELECT '${attempt}',id,chain_id,controller,0,1,
    decode('00','hex'),'0x'||repeat('a',64),now()+interval '1 minute' FROM operations
    WHERE id=$1`
  const linkEvent = `UPDATE finalized_events SET operation_id=$1 WHERE id=(SELECT min(id)
    FROM finalized_events)`
  const topUp = `INSERT INTO demo_top_ups(id,target,recipient,confirmation,state,proposed_at,
    confirmed_at) VALUES ('00000000-0000-4000-8000-0000000000b1','sponsor',
    '0x'||repeat('1',40),repeat('c',64),'confirmed',now(),now())`
  const cases: { name: string; setup: string[]; refused: string; code: string }[] = [
    {
      name: 'finalized operation reopens',
      setup: ["UPDATE operations SET state='finalized' WHERE id=$1"],
      refused: "UPDATE operations SET state='funded' WHERE id=$1",
      code: 'P0001',
    },
    {
      name: 'expired operation resumes',
      setup: ["UPDATE operations SET state='expired' WHERE id=$1"],
      refused: "UPDATE operations SET state='unknown' WHERE id=$1",
      code: 'P0001',
    },
    {
      name: 'operation state outside the machine',
      setup: [],
      refused: "UPDATE operations SET state='done' WHERE id=$1",
      code: '23514',
    },
    {
      name: 'settled mint job rebinds',
      setup: ["UPDATE mint_jobs SET state='settled' WHERE operation_id=$1"],
      refused: "UPDATE mint_jobs SET state='ready' WHERE operation_id=$1",
      code: 'P0001',
    },
    {
      name: 'closed attempt reopens',
      setup: [
        insertAttempt,
        `UPDATE signed_attempts SET state='expired',closed_at=now() WHERE id='${attempt}'`,
      ],
      refused: `UPDATE signed_attempts SET state='stalled',closed_at=NULL WHERE id='${attempt}'`,
      code: 'P0001',
    },
    {
      name: 'open attempt claims a closed state',
      setup: [insertAttempt],
      refused: `UPDATE signed_attempts SET state='finalized' WHERE id='${attempt}'`,
      code: '23514',
    },
    {
      name: 'linked event moves to nothing',
      setup: [linkEvent],
      refused: 'UPDATE finalized_events SET operation_id=NULL WHERE operation_id=$1',
      code: 'P0001',
    },
    {
      name: 'passkey counter goes back',
      setup: [
        `INSERT INTO credentials VALUES ('guard-key','0x'||repeat('8',128),'localhost',
          '0x'||repeat('9',40),7)`,
      ],
      refused: "UPDATE credentials SET counter=6 WHERE id='guard-key'",
      code: 'P0001',
    },
    {
      name: 'confirmed top-up returns to proposed',
      setup: [topUp],
      refused: `UPDATE demo_top_ups SET state='proposed',confirmed_at=NULL
        WHERE id='00000000-0000-4000-8000-0000000000b1'`,
      code: 'P0001',
    },
  ]
  const run = (statements: string[]) =>
    service.transaction(async (tx) => {
      for (const statement of statements)
        await tx.query(statement, statement.includes('$1') ? [operation] : [])

      throw new Rollback()
    })

  // Positive control: every legal forward move the cases rely on is admitted.
  await assert.rejects(
    run([
      "UPDATE operations SET state='queued' WHERE id=$1",
      "UPDATE operations SET state='unknown' WHERE id=$1",
      "UPDATE operations SET state='finalized' WHERE id=$1",
      "UPDATE operations SET state='finalized' WHERE id=$1",
      "UPDATE mint_jobs SET state='bound' WHERE operation_id=$1",
      "UPDATE mint_jobs SET state='settled' WHERE operation_id=$1",
      insertAttempt,
      `UPDATE signed_attempts SET state='stalled' WHERE id='${attempt}'`,
      `UPDATE signed_attempts SET state='finalized',closed_at=now() WHERE id='${attempt}'`,
      linkEvent,
      `INSERT INTO credentials VALUES ('guard-key','0x'||repeat('8',128),'localhost',
        '0x'||repeat('9',40),7)`,
      "UPDATE credentials SET counter=7 WHERE id='guard-key'",
      "UPDATE credentials SET counter=8 WHERE id='guard-key'",
    ]),
    Rollback,
  )
  await fc.assert(
    fc.asyncProperty(fc.shuffledSubarray(cases, { minLength: 1 }), async (chosen) => {
      for (const c of chosen)
        await assert.rejects(run([...c.setup, c.refused]), { code: c.code }, c.name)
    }),
    { seed: 0x1014, numRuns: runs(4, 40) },
  )
}

test('protected receipts, atomic upgrade, projected reader and runtime ACLs', async () => {
  if (process.env.DEMOUSD_DISPOSABLE_PG === '1') {

    // Only the empty, isolated cluster in deploy/test-schema. Never consume DATABASE_URL.
    const pool = new Pool({ host: 'db', database: 'packaging_test', user: 'postgres', max: 1 })

    try {
      await exercise(postgres(pool))
    } finally {
      await pool.end()
    }
  } else {
    const pg = new PGlite()

    try {
      await exercise({
        transaction: (work) =>
          pg.transaction((tx) =>
            work({
              query: (text, args) => tx.query(text, args),
              exec: async (text) => {
                await tx.exec(text)
              },
            }),
          ),
      })
    } finally {
      await pg.close()
    }
  }
})
