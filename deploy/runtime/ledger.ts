import { createHash } from 'node:crypto'
import { baseMigrations, type Sql } from '../../db/index.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { requireThat } from '../../chain/deploy/network.ts'
import type { Files } from '../../shared/runtime/index.ts'
import type { loadRelease } from './config.ts'

// Receipts from migrateService, in application order (NOT lexical order for 005).
// These SQL strings are private to the service migrator; do not duplicate its DDL here.
const extensions = [
  ['005-issuance', '3d913a4d19e84510d949a29bc992662bdab6eec52766e51a75c01744ee969a4b'],
  ['005-recovery', 'b4df8db6424f3add9e54bbfb469255a3c585b4a7d9ca82fd75417328e5b9d7a4'],
  ['005-receipt-windows', '303d4a73f6a5237005c0515640512fa8ae9f959dc7f670edc4671d8eec711adf'],
  ['006-composition', 'fdd40a00befe400ec9e1099bcfbe74593029e78c76324a130d247287735ffc9a'],
  ['007-verified-replay', '833df6989779b6b8db3cc30ea0c080a39ff8cd5cee2ee860837484bedf31f9c5'],
  ['008-recovery-fences', '2473ecf640ba1a6d7fbb31a189208b8d0170432292b31dd9da41410b8805092b'],
  ['009-issuer-retry', 'ec3d9c8ab03ff42669b480f38bedfb6d17cb2b29b757d7491f759e71822e02de'],
  ['010-payment-links', '8dbcf6adcf1a5f410f13414af59275a87a8028bacd08b5a8af8a6e00c378636a'],
  ['011-demo-top-ups', '52d4b2438092354d7e84b846088f146cb2a4a1616381b39760149b41a219ad1d'],
  ['012-recovery-paths', 'fb4c4bc42c9cb78bf6826cee22f88d494ce47458cf679f17af21f9121ea29748'],
  ['013-recovery-lapse', '3bd42d582ed77fd860296299047ef33020788969a88c51d8ec1c9f7675b3f9e2'],
  ['014-lifecycle-guards', '92fbbb6b7f24507c5162b2e80cf12afaa63f831fa715194fbf9c4bc142ccaa94'],
] as const

/** Receipt names after the base files, in application order. */
export const extensionReceipts: readonly string[] = extensions.map(([name]) => name)

// Only support a known migration prefix. A blank, unrelated or newer DB is not an upgrade.
export async function pendingMigrations(tx: Sql, files: Files) {
  const dir = 'db/migrations'
  const names = files.list(dir).sort()
  requireThat(
    names.length === baseMigrations.length && names.every((n, i) => n === baseMigrations[i]),
    'unexpected base migrations',
  )
  const receipts = [
    ...names.map(
      (name) =>
        [
          name,
          createHash('sha256')
            .update(files.read(`${dir}/${name}`, 524288))
            .digest('hex'),
        ] as const,
    ),
    ...extensions,
  ]

  // One row past the known receipts, so a longer (newer or unrelated) history is always seen.
  const { rows } = await tx.query('SELECT name, sha256 FROM ledger.schema_migrations LIMIT $1', [
    receipts.length + 1,
  ])
  requireThat(rows.length > 0 && rows.length <= receipts.length, 'unsupported history')
  const applied = new Map(rows.map((row) => [row.name, row.sha256]))

  // Historical releases applied these ten extensions after 003, then after 004. Accept only a
  // prefix of the corresponding release, never a hole in the base or extension receipts.
  const baseCount = applied.has('004-wallet-recovery.sql') ? 4 : 3
  const order = applied.has('005-recovery-promotions.sql')
    ? receipts
    : [...receipts.slice(0, baseCount), ...extensions.slice(0, 10)]
  requireThat(rows.length <= order.length, 'migration mismatch')

  for (const [name, digest] of order.slice(0, rows.length)) {
    requireThat(applied.get(name) === digest, 'migration mismatch')
  }

  return rows.length < receipts.length
}

// Check the actual login, not just the pool configuration. On a verified, nonempty ledger
// service may post through the bank trigger, but may not edit cash or its migration history.
export async function inspectServiceRole(tx: Sql) {
  const { rows } = await tx.query(`SELECT current_user='service' AND current_schema='ledger'
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
    AND NOT pg_has_role('service','migrator','MEMBER')
    AND NOT has_database_privilege(current_database(),'CREATE')
    AND NOT has_schema_privilege('ledger','CREATE')
    AND NOT EXISTS (SELECT FROM pg_class p WHERE p.oid=to_regclass('ledger.recovery_promotions')
      AND (has_any_column_privilege(p.oid,'UPDATE') OR has_table_privilege(p.oid,'DELETE,TRUNCATE')
        OR has_column_privilege(p.oid,'cutover_order','INSERT')))
    AND NOT EXISTS (SELECT FROM (VALUES ('ledger.schema_migrations'), ('ledger.cash_position'),
      ('ledger.cash_movements')) protected(name) WHERE
      has_any_column_privilege(name,'INSERT,UPDATE') OR has_table_privilege(name,'DELETE,TRUNCATE'))
    AS ok FROM pg_roles WHERE rolname=current_user`)
  requireThat(rows[0]?.ok === true, 'wrong service authority')
}

// Service migrations normally open several transactions. Bind every callback to the already
// locked owner transaction so a late failure (including grants) rolls back the entire upgrade.
export async function upgradeLedger(tx: Sql, files: Files) {
  await migrateService({ transaction: (work) => work(tx) }, files)
  requireThat(!(await pendingMigrations(tx, files)), 'incomplete migration')
}

export async function inspectLedger(tx: Sql, rp: string, release: ReturnType<typeof loadRelease>) {
  const { rows } = await tx.query(
    `SELECT
      NOT EXISTS (SELECT FROM ledger.credentials WHERE rp_id<>$1) AND
      NOT EXISTS (SELECT FROM ledger.operations WHERE chain_id<>$2 OR token<>$3 OR controller<>$4
        OR (kind='corporate_deposit' AND owner<>$6))
      AND EXISTS (SELECT FROM ledger.operations o
        JOIN ledger.funded_obligations f ON f.operation_id=o.id
        JOIN ledger.bank_movements b ON b.id=f.credit_id AND b.operation_id=o.id
        JOIN ledger.cash_movements c ON c.bank_id=b.id AND c.delta_cents=b.cents
        JOIN ledger.finalized_events e ON e.id=f.minted_event_id AND e.operation_id=o.id
        WHERE o.id=$5 AND o.kind='corporate_deposit' AND o.state='finalized'
          AND o.owner=$6 AND o.recipient=$6 AND o.units=$7
          AND e.tx_hash=$8 AND o.reference=$9) AS ok`,
    [
      rp,
      release.web.chainId,
      release.web.token.toLowerCase(),
      release.web.controller.toLowerCase(),
      release.seedId,
      release.web.sponsor.toLowerCase(),
      String(release.seedUnits),
      release.seedHash,
      release.seedRef,
    ],
  )
  requireThat(rows[0]?.ok === true, 'ledger mismatch')
}
