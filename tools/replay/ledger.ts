import assert from 'node:assert/strict'
import type { Database } from '../../db/index.ts'
import { uuid } from '../../web/values.ts'
import { alias, type Config, type Kind, type Original } from './evidence.ts'

// No attempt payload, signature, or credential projection. A second attempt or bank leg produces
// an extra row (and fails), rather than being hidden by LIMIT 1 or a net balance.
export async function ledger(
  db: Database,
  config: Pick<Config, 'owner' | 'recipient'>,
  kind: Kind,
  original: Original,
  phase: 'cut' | 'done',
  effect: string | null,
) {
  const { rows } = await db.transaction((tx) =>
    tx.query(
      `SELECT o.id,o.owner,o.kind,o.request_key,
    o.reference,o.units::text,o.alias,o.recipient,a.network_hash AS hash,b.id AS bank,b.cents,
    c.delta_cents,j.state AS job,f.credit_id,f.minted_event_id AS minted,p.receipt_id AS ack,
    principal.tx_hash AS linked_hash,
    (SELECT count(*)::int FROM finalized_events WHERE operation_id=o.id AND event_type=$2) AS events
    FROM operations o JOIN signed_attempts a ON a.operation_id=o.id
    LEFT JOIN bank_movements b ON b.operation_id=o.id LEFT JOIN cash_movements c ON c.bank_id=b.id
    LEFT JOIN mint_jobs j ON j.operation_id=o.id
    LEFT JOIN funded_obligations f ON f.operation_id=o.id
    LEFT JOIN burn_payables p ON p.operation_id=o.id LEFT JOIN finalized_events principal
      ON principal.id=coalesce(f.minted_event_id,p.burn_event_id) WHERE o.id=$1`,
      [original.id, { deposit: 'mint', redemption: 'burn', transfer: 'transfer' }[kind]],
    ),
  )
  assert.equal(rows.length, 1)
  const row = rows[0]!
  assert.equal(row.owner, config.owner)
  assert.equal(row.kind, kind)
  assert.equal(row.request_key, original.key)
  assert.equal(row.reference, original.ref)
  assert.equal(row.hash, original.hash)
  assert.equal(row.units, kind === 'deposit' ? '2000000' : '1000000')
  assert.equal(row.alias, kind === 'transfer' ? null : alias)
  assert.equal(row.recipient, kind === 'transfer' ? config.recipient : config.owner)
  assert.equal(row.events, phase === 'cut' && kind === 'deposit' ? 0 : 1)

  if (kind === 'deposit') {
    assert.equal(row.cents, 200)
    assert.equal(row.delta_cents, 200)
    assert.equal(uuid(row.bank), original.credit)
    assert.equal(row.credit_id, row.bank)
    assert.equal(row.linked_hash, phase === 'cut' ? null : original.hash)
    assert.equal(row.job, phase === 'cut' ? 'bound' : 'settled')
    assert.equal(row.minted !== null, phase === 'done')
    assert.equal(effect, original.hash)
  } else if (kind === 'redemption') {
    assert.equal(row.linked_hash, original.hash)
    assert.equal(row.cents, 100)
    assert.equal(row.delta_cents, -100)
    assert.equal(uuid(row.bank), effect)
    assert.equal(row.ack, phase === 'done' ? effect : null)
  } else {
    assert.equal(row.bank, null)
    assert.equal(row.delta_cents, null)
  }

  return row
}
