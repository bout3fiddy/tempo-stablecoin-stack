import assert from 'node:assert/strict'
import type { Database, Sql } from '../../db/index.ts'
import { recoveryOutbox, type RecoveryRows } from '../../server/submission/recovery-journal.ts'
import type { LockedUpdate, RecoveryUpdate } from '../../server/relay/recovery-update.ts'
import type { Address, Hex } from 'viem'

// Test-only journal schema behind the production transaction adapter. Crash/restart constructs
// a fresh outbox; only SQL, never an in-memory signed transaction or counter, survives.
export async function journalStore(db: Database) {
  await db.transaction((tx) =>
    tx.exec(`CREATE TABLE updates(id text PRIMARY KEY, account text NOT NULL,
    nonce numeric NOT NULL, work text NOT NULL, bytes bytea, hash text UNIQUE, sends int DEFAULT 0,
    resolved boolean DEFAULT false, reserved boolean DEFAULT false, fee numeric DEFAULT 0);
    CREATE UNIQUE INDEX once_per_nonce ON updates(account,nonce) WHERE hash IS NOT NULL;`),
  )
  const encode = (data: unknown) =>
    JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? { decimal: String(v) } : v))
  const decode = (text: string): LockedUpdate =>
    JSON.parse(text, (_, v) =>
      v && typeof v === 'object' && 'decimal' in v ? BigInt(v.decimal) : v,
    )

  async function record(tx: Sql, id: string) {
    const {
      rows: [r],
    } = await tx.query(
      `SELECT account,work,hash,encode(bytes,'hex') AS bytes,sends,
      resolved,reserved,fee FROM updates WHERE id=$1`,
      [id],
    )
    assert.ok(r)
    return r
  }

  const rows: RecoveryRows = {
    wallet: async (tx, id) => (await record(tx, id)).account as Address,
    async pending(tx, id) {
      const r = await record(tx, id)
      return r.reserved || r.resolved ? null : decode(r.work)
    },
    async boundNonce(tx, account, nonce) {
      return !!(
        await tx.query(
          'SELECT FROM updates WHERE account=$1 AND nonce=$2 AND hash IS NOT NULL LIMIT 1',
          [account, String(nonce)],
        )
      ).rows.length
    },
    async insert(tx, saved) {
      const { rows } = await tx.query(
        `UPDATE updates SET bytes=decode($2,'hex'),hash=$3 WHERE id=$1
        AND hash IS NULL AND reserved RETURNING id`,
        [saved.update.id, saved.bytes.slice(2), saved.hash],
      )
      assert.equal(rows.length, 1)
    },
    async consume(tx, work) {
      return !!(
        await tx.query(
          `UPDATE updates SET reserved=true WHERE id=$1 AND NOT reserved
        AND work=$2 RETURNING id`,
          [work.update.id, encode(work)],
        )
      ).rows.length
    },
    async attempt(tx, id) {
      const r = await record(tx, id)

      if (!r.hash) return null

      const { update, reviewed } = decode(r.work)
      return {
        saved: { update, reviewed, hash: r.hash as Hex, bytes: `0x${r.bytes}` },
        sends: r.sends,
        resolved: r.resolved,
      }
    },
    async spendSend(tx, id, hash, previous) {
      return !!(
        await tx.query(
          `UPDATE updates SET sends=sends+1 WHERE id=$1 AND hash=$2
        AND sends=$3 AND reserved AND NOT resolved RETURNING id`,
          [id, hash, previous],
        )
      ).rows.length
    },
    async settle(tx, id, hash, e) {
      const result = await tx.query(
        `UPDATE updates SET resolved=true,reserved=false,fee=$3
        WHERE id=$1 AND hash=$2 AND NOT resolved AND reserved RETURNING id`,
        [id, hash, String(e.debitUnits)],
      )
      assert.equal(result.rows.length, 1)
    },
  }
  return {
    async write(work: LockedUpdate) {
      const u: RecoveryUpdate = work.update
      await db.transaction((tx) =>
        tx.query(
          `INSERT INTO updates(id,account,nonce,work) VALUES($1,$2,$3,$4)
        ON CONFLICT(id) DO UPDATE SET work=excluded.work WHERE updates.hash IS NULL`,
          [u.id, u.wallet.owners.a.toLowerCase(), String(u.fee.nonce), encode(work)],
        ),
      )
    },
    restart: () => recoveryOutbox(db, rows),
    state: (id: string) => db.transaction((tx) => record(tx, id)),
  }
}
