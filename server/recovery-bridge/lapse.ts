import { AccountConfig } from 'ox/tempo'
import { zeroHash, type Hex } from 'viem'
import type { Client } from '../../chain/deploy/network.ts'
import { lapseProof, packetLapseTerms, type LapseProof } from '../../chain/recovery/lapse.ts'
import { enrollment, replacedConfig } from '../../chain/recovery/plan.ts'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import { lockWallet } from '../payments/operations.ts'
import { release } from './fee-budget.ts'
import type { PurposeJournal } from './journal.ts'
import { promotionEvidence } from './promotion-evidence.ts'
import { account, data, requireBridge, type PublicPins } from './protocol.ts'
import { readReview } from './purpose.ts'

type Open = {
  id: string
  wallet: string
  nonce_key: string
  bytes: string
  hash: string
  evidence: unknown
  day: number
}

// Before deleting what an enroll or replace packet reserved, keep the proof and the rows it
// releases. Locks follow reserveRecoverySigner's order under the wallet lock: credential:A, then
// each reserved credential and signer. An activation refuses the delete through its foreign keys;
// a lapsed or reverted packet never took effect, so none can exist. Call under lockWallet.
export async function releaseReservation(
  tx: Sql,
  id: string,
  wallet: string,
  hash: Hex,
  p: LapseProof,
) {
  wallet = account(wallet)
  const owner = await tx.query<{ id: string }>('SELECT id FROM credentials WHERE wallet=$1', [
    wallet,
  ])
  requireBridge(owner.rows.length === 1)
  requireBridge(owner.rows[0])
  await lock(tx, `credential:${owner.rows[0].id}`)
  const signers = await tx.query<{ id: string; role: string; signer: string }>(
    `SELECT id,role,signer FROM recovery_signers WHERE operation_id=$1 AND wallet=$2 ORDER BY role`,
    [id, wallet],
  )

  for (const s of signers.rows) {
    await lock(tx, `credential:${s.id}`)
    await lock(tx, `signer:${s.signer}`)
  }

  const submissions = await tx.query<{ transaction_hash: string }>(
    'SELECT transaction_hash FROM recovery_submissions WHERE operation_id=$1 AND wallet=$2',
    [id, wallet],
  )
  requireBridge(submissions.rows.every((r) => r.transaction_hash === hash))
  await tx.query(
    `INSERT INTO recovery_lapses(operation_id,wallet,transaction_hash,block_hash,block_number,
      released) VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      id,
      wallet,
      hash,
      p.blockHash,
      String(p.blockNumber),
      JSON.stringify({ signers: signers.rows, submission: submissions.rows.length === 1 }),
    ],
  )
  await tx.query('DELETE FROM recovery_submissions WHERE operation_id=$1 AND wallet=$2', [
    id,
    wallet,
  ])
  const removed = await tx.query(
    'DELETE FROM recovery_signers WHERE operation_id=$1 AND wallet=$2 RETURNING id',
    [id, wallet],
  )
  requireBridge(removed.rows.length === signers.rows.length)
}

function expectedConfigFor(row: Open): Hex | undefined {
  if (row.nonce_key !== '0') {
    const { intent } = promotionEvidence(row.evidence)
    return AccountConfig.getCommitment(replacedConfig(intent.owners))
  }

  if (!row.evidence || typeof row.evidence !== 'object' || !('review' in row.evidence)) {
    return undefined
  }

  const review = (row.evidence as { review?: unknown }).review

  if (!review) return undefined

  const { update } = readReview(review)
  return update.purpose.kind === 'enroll'
    ? zeroHash
    : AccountConfig.getCommitment(enrollment(update.wallet.owners).config)
}

// Resolve recovery packets that can never land. Each call examines at most one unresolved packet
// of this generation, in id order, and returns whether it lapsed one. The chain decides; a packet
// still in its window or included stays as it is. External lane-0 nonce consumption lapses once
// finalized account config is proven unchanged.
export function packetLapses(
  db: Database,
  client: Client,
  runtime: Pick<Runtime, 'clock'>,
  pins: PublicPins,
  attempt: PurposeJournal['attempt'],
) {
  let cursor: string | null = null

  return async function lapseNext(signal: AbortSignal) {
    const { rows } = await db.transaction((tx) =>
      tx.query<Open>(
        `SELECT id,wallet,nonce_key,bytes,hash,evidence,day FROM recovery_bridge.packet
        WHERE generation=$1 AND settled IS NULL AND lapsed IS NULL
          AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 1`,
        [pins.generation, cursor],
      ),
    )
    const row = rows[0]
    cursor = row ? String(row.id) : null

    if (!row) return false

    const id = String(row.id)
    const wallet = account(row.wallet)
    const bytes = data(row.bytes, 1, 16384)
    const expectedConfig = expectedConfigFor(row)
    const terms = {
      ...packetLapseTerms(bytes, wallet),
      ...(expectedConfig ? { expectedConfig } : {}),
    }
    requireBridge(terms.hash === data(row.hash, 32))
    requireBridge(String(terms.nonceKey) === row.nonce_key)

    if (runtime.clock.now() < terms.validBefore * 1000) return false

    const proof = await lapseProof(client, runtime.clock, terms)
    signal.throwIfAborted()

    if (!proof) return false

    return db.transaction(async (tx) => {
      await lockWallet(tx, wallet)
      const purpose = row.nonce_key === '0'
      let charge: Parameters<typeof release>[1]

      if (purpose) {
        const a = await attempt(tx, id)
        requireBridge(a)
        requireBridge(a.saved.hash === terms.hash)
        requireBridge(!a.resolved)
        charge = a.saved.update
      } else {
        const { intent } = promotionEvidence(row.evidence)
        requireBridge(intent.owners.a.toLowerCase() === wallet)
        charge = { ...intent, wallet: { owners: intent.owners }, sponsor: pins.sponsor }
      }

      const done = await tx.query(
        `UPDATE recovery_bridge.packet SET lapsed=$2 WHERE id=$1 AND hash=$3 AND generation=$4
        AND settled IS NULL AND lapsed IS NULL RETURNING id`,
        [id, proof.blockHash, terms.hash, pins.generation],
      )

      if (!done.rows.length) return false

      await release(tx, charge, Number(row.day))

      if (purpose && terms.hash) await releaseReservation(tx, id, wallet, terms.hash, proof)

      signal.throwIfAborted()
      return true
    })
  }
}
