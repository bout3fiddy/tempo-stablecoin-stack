import type { Address, Hex } from 'viem'
import { AccountConfig } from 'ox/tempo'
import { lock, type Database, type Sql } from '../../db/index.ts'
import type { Client } from '../../chain/deploy/network.ts'
import { requireRecovery, replacement } from '../../chain/recovery/plan.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { finalizedReplacement, type ReviewedSubmission } from './finalized.ts'

/** Install at composition, not per request. load locks and returns the authoritative current signed
 * journal entry, or refuses a stale, unauthorized or superseded step. Never use HTTP terms. */
export function recoveryRotation(config: {
  db: Database
  client: Client
  clock: Pick<Clock, 'now'>
  cosigner: Address
  token: Address
  capUnits: bigint
  load: (tx: Sql, operationId: string) => Promise<ReviewedSubmission>
}) {
  async function locked(tx: Sql, operationId: string) {
    requireRecovery(/^[\w:./-]{1,256}$/.test(operationId), 'Invalid operation ID')
    const record = await config.load(tx, operationId)
    requireRecovery(record.operationId === operationId, 'Incorrect recovery journal entry')
    requireRecovery(
      /^0x[0-9a-f]{64}$/.test(record.transactionHash),
      'Incorrect recovery journal entry',
    )
    const {
      rows: [keys],
    } = await tx.query<{
      original: string
      a: Address
      h: Address
      b: Address
      id: string
      commitment: Hex
    }>(
      `SELECT c.id AS original,c.wallet AS a,h.signer AS h,b.signer AS b,b.id,
              b.config_commitment AS commitment
       FROM recovery_signers b JOIN credentials c USING(wallet)
       JOIN recovery_signers h ON h.wallet=c.wallet AND h.role='H'
       WHERE b.role='B' AND b.wallet=$1 AND b.operation_id=$2`,
      [record.wallet.toLowerCase(), operationId],
    )
    requireRecovery(keys, 'Missing pinned recovery signers')
    await lock(tx, `credential:${keys.original}`)
    const owners = { a: keys.a, h: keys.h, c: config.cosigner }
    const grant = { b: keys.b, token: config.token, capUnits: config.capUnits }
    const plan = replacement(owners, grant, record.window)
    requireRecovery(
      AccountConfig.getCommitment(plan.currentConfig) === keys.commitment,
      'Incorrect enrolled configuration',
    )
    return { record, owners, grant, keys }
  }

  /** Commit this before the first possible broadcast. Never unfreeze on a timeout. */
  async function arm(operationId: string) {
    requireRecovery(config.capUnits > 0n, 'Invalid recovery grant cap')
    await config.db.transaction(async (tx) => {
      const { record, keys } = await locked(tx, operationId)
      await tx.query(
        `INSERT INTO recovery_submissions(operation_id,wallet,transaction_hash) VALUES($1,$2,$3)
         ON CONFLICT DO NOTHING`,
        [operationId, keys.a, record.transactionHash],
      )
      await requireSubmission(tx, record)
    })
  }

  /** No cookie or bearer credential is returned. Even after commit B must perform fresh login. */
  async function activate(operationId: string) {
    requireRecovery(config.capUnits > 0n, 'Invalid recovery grant cap')
    const snapshot = await config.db.transaction(async (tx) => {
      const state = await locked(tx, operationId)
      await requireSubmission(tx, state.record)
      const known = await tx.query(
        `SELECT 1 FROM recovery_activations
          WHERE id=$1 AND operation_id=$2 AND transaction_hash=$3`,
        [state.keys.id, operationId, state.record.transactionHash],
      )
      return known.rows.length ? null : state
    })

    // A lost commit acknowledgement is not a request to renew an expired or spent grant.
    if (!snapshot) return 'already-recorded' as const

    // Finalized receipt verification runs outside the database transaction so chain RPC
    // latency never holds database locks or connections.
    const final = await finalizedReplacement(
      config.client,
      config.clock,
      snapshot.record,
      snapshot.owners,
      snapshot.grant,
      snapshot.keys.commitment,
    )
    requireRecovery(final.commitment !== snapshot.keys.commitment, 'Recovery commitment unchanged')

    return config.db.transaction(async (tx) => {
      const { record, grant, keys } = await locked(tx, operationId)
      await requireSubmission(tx, record)
      requireRecovery(keys.id === snapshot.keys.id, 'Recovery key changed')
      requireRecovery(keys.commitment === snapshot.keys.commitment, 'Recovery commitment changed')
      requireRecovery(
        record.transactionHash === snapshot.record.transactionHash,
        'Recovery submission changed',
      )
      const known = await tx.query(
        `SELECT 1 FROM recovery_activations
          WHERE id=$1 AND operation_id=$2 AND transaction_hash=$3`,
        [keys.id, operationId, record.transactionHash],
      )

      if (known.rows.length) return 'already-recorded' as const

      await lock(tx, 'login:challenge-capacity')
      await tx.query(
        `INSERT INTO recovery_activations(id,operation_id,transaction_hash,block_hash,block_number,
           config_commitment,activated_at,expires_at,token,cap_units)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          keys.id,
          operationId,
          record.transactionHash,
          final.hash,
          final.number.toString(),
          final.commitment,
          final.activatedAt,
          final.expiresAt,
          grant.token.toLowerCase(),
          grant.capUnits.toString(),
        ],
      )
      await tx.query('DELETE FROM wallet_sessions WHERE credential_id=$1', [keys.original])
      return 'activated' as const
    })
  }

  return { arm, activate }
}

async function requireSubmission(tx: Sql, record: ReviewedSubmission) {
  const { rows } = await tx.query(
    `SELECT 1 FROM recovery_submissions
     WHERE operation_id=$1 AND wallet=$2 AND transaction_hash=$3`,
    [record.operationId, record.wallet.toLowerCase(), record.transactionHash],
  )
  requireRecovery(rows.length === 1, 'Recovery submission was not armed for this wallet')
}
