import type { VerifiedRecoveryCredential } from '../../shared/protocol/recovery-credential.ts'
import { lock, type Sql } from '../../db/index.ts'
import { recoveryKey, type RecoveryOperation } from '../recovery-credential/index.ts'
import { operationBinding, requireProof } from '../recovery-credential/operation.ts'

/** Internal journal transaction hook, never deserialize `proof` from an HTTP request. Supply the
 * current locked step and the actual finish() result. The journal advances the step in this same
 * transaction. Attestation alone, assertions from superseded operations and key aliases fail. */
export async function reserveRecoverySigner(
  tx: Sql,
  origin: string,
  current: RecoveryOperation,
  proof: VerifiedRecoveryCredential,
) {
  const rpId = new URL(origin).hostname
  operationBinding(current, origin, rpId)
  requireProof(current.kind === 'possess')
  requireProof(proof.kind === 'possession-verified')
  requireProof(current.role === proof.role)
  requireProof(proof.role === 'H' || proof.role === 'B')
  requireProof(current.operationId === proof.operationId)
  requireProof(current.wallet === proof.wallet)
  requireProof(current.intent === proof.intent)
  requireProof(current.replayContext === proof.replayContext)
  requireProof(current.configCommitment === proof.configCommitment)
  const expected = current.keys[proof.role]
  const key = proof.credential
  requireProof(expected)
  requireProof(expected.id === key.id)
  requireProof(expected.publicKey === key.publicKey)
  requireProof(expected.rpId === key.rpId)
  requireProof(key.rpId === rpId)
  requireProof(expected.address === key.address)
  requireProof(recoveryKey(key.id, key.publicKey, rpId, key.counter).address === key.address)
  const monotonicCounter =
    (expected.counter === 0 && key.counter === 0) || key.counter > expected.counter
  requireProof(monotonicCounter)

  await lock(tx, `credential:${current.keys.A.id}`)
  await lock(tx, `credential:${key.id}`)
  await lock(tx, `signer:${key.address}`)
  const {
    rows: [owner],
  } = await tx.query(
    `SELECT id FROM credentials c WHERE id=$1 AND wallet=$2 AND public_key=$3 AND rp_id=$4
       AND NOT EXISTS (SELECT FROM recovery_submissions r WHERE r.wallet=c.wallet)
       AND NOT EXISTS (SELECT FROM credentials WHERE id=$5 OR wallet=$6)`,
    [current.keys.A.id, current.wallet, current.keys.A.publicKey, rpId, key.id, key.address],
  )
  requireProof(owner)

  if (current.role === 'B') {
    const { rows } = await tx.query(
      `SELECT 1 FROM recovery_signers WHERE wallet=$1 AND role='H' AND id=$2 AND signer=$3`,
      [current.wallet, current.keys.H?.id, current.keys.H?.address],
    )
    requireProof(rows.length === 1)
  }

  await tx.query(
    `INSERT INTO recovery_signers(id,public_key,signer,wallet,role,counter,
       operation_id,config_commitment) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      key.id,
      key.publicKey,
      key.address,
      current.wallet,
      current.role,
      key.counter,
      current.operationId,
      current.configCommitment,
    ],
  )
}
