import { Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, keccak256, type Hex } from 'viem'
import { intentFormatVersion } from '../../shared/protocol/intent.ts'
import type { Sql } from '../../db/index.ts'
import type { Intent } from '../payments/prepare.ts'
import type { Attempt, Bound } from './outbox.ts'
import { feeUnits } from '../../shared/units.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function verifyAttemptMatchesIntent(i: Intent, a: Attempt) {
  check(i.formatVersion === intentFormatVersion, 'Intent version mismatch')
  check(a.bytes.startsWith('0x76'), 'Envelope prefix mismatch')
  check(a.bytes.length <= 32_770, 'Oversized attempt envelope')
  check(keccak256(a.bytes) === a.hash, 'Attempt hash mismatch')
  check(a.operationId === i.operationId, 'Operation ID mismatch')
  check(a.generation === i.generation, 'Generation mismatch')
  check(a.kind === i.kind, 'Kind mismatch')
  check(a.chainId === i.chainId, 'Chain ID mismatch')
  check(isAddressEqual(a.sender, i.wallet), 'Sender mismatch')
  check(isAddressEqual(a.payer, i.feePayer), 'Fee payer mismatch')
  check(isAddressEqual(a.feeToken, i.feeToken), 'Fee token mismatch')
  check(a.nonce === Number(i.nonce), 'Nonce mismatch')
  check(a.nonceKey === BigInt(i.nonceKey), 'Nonce key mismatch')
  check(a.ceiling === feeUnits(BigInt(i.maxFeeUnits)), 'Ceiling mismatch')
  check(a.validBefore === i.validBefore, 'validBefore mismatch')
}

function verifySignedEnvelope(i: Intent, a: Attempt, verifiedSignature?: Hex) {
  const final = TxEnvelopeTempo.deserialize(a.bytes as `0x76${string}`)
  const walletPaid = isAddressEqual(i.feePayer, i.wallet)

  check(final.from, 'Missing sender')
  check(isAddressEqual(final.from, i.wallet), 'Envelope sender mismatch')
  check(final.signature, 'Missing sender signature')

  if (verifiedSignature === undefined) {
    check(final.signature.type === 'webAuthn', 'Expected webAuthn signature')
  } else {
    check(
      SignatureEnvelope.serialize(final.signature) === verifiedSignature,
      'Verified signature mismatch',
    )
  }

  if (walletPaid) {
    check(final.feePayerSignature == null, 'Unexpected fee payer signature')
  } else {
    check(final.feePayerSignature, 'Missing fee payer signature')
    const payload = TxEnvelopeTempo.getFeePayerSignPayload(final, { sender: i.wallet })
    check(
      Secp256k1.verify({
        address: i.feePayer,
        payload,
        signature: final.feePayerSignature,
      }),
      'Invalid fee payer signature',
    )
  }

  const expected = TxEnvelopeTempo.serialize({
    chainId: i.chainId,
    nonceKey: BigInt(i.nonceKey),
    nonce: BigInt(i.nonce),
    validAfter: i.validAfter,
    validBefore: i.validBefore,
    gas: BigInt(i.gas),
    maxFeePerGas: BigInt(i.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(i.maxPriorityFeePerGas),
    calls: i.calls.map(({ to, data }) => ({ to, data, value: 0n })),
    feeToken: i.feeToken,
    signature: final.signature,
    ...(!walletPaid && { feePayerSignature: final.feePayerSignature }),
  })
  check(expected === a.bytes, 'Serialized envelope mismatch')
}

/** Private tail of RelayStore.bind, not an independent signature acceptance endpoint.
 * Caller owns the transaction, lockPrepared result, verified relay build and budget reservation.
 * Never call RPC here. On a lost commit acknowledgement look up the binding, do not re-sign. */
export async function persistSponsored(
  tx: Sql,
  i: Intent,
  a: Attempt,
  now: () => Date,
  attemptId: string,
  verifiedSignature?: Hex,
): Promise<Bound> {
  check(attemptId.length > 0, 'Missing attempt ID')

  // Rebuild from the locked SQL intent, including exact call bytes. The only fields we take
  // from the relay's final envelope are the signatures already verified by verifyHandoff/coSign.
  try {
    verifyAttemptMatchesIntent(i, a)
    verifySignedEnvelope(i, a, verifiedSignature)
  } catch {
    throw new Error('Final attempt differs from locked payment')
  }

  const queued = await tx.query(
    `UPDATE operations SET state='signed' WHERE id=$1 AND owner=$2
    AND state='prepared' AND intent=$3::jsonb AND expires_at=$4
    AND $5::timestamptz >= $6 AND $5::timestamptz < expires_at RETURNING id`,
    [
      i.operationId,
      i.wallet,
      JSON.stringify(i),
      new Date(i.validBefore * 1000),
      now(),
      new Date(i.validAfter * 1000),
    ],
  )
  check(queued.rows.length === 1, 'Payment no longer signable')

  await tx.query(
    `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,
    signed_bytes,network_hash,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      attemptId,
      i.operationId,
      i.chainId,
      i.wallet,
      i.nonceKey,
      i.nonce,
      Buffer.from(a.bytes.slice(2), 'hex'),
      a.hash,
      new Date(i.validBefore * 1000),
    ],
  )
  return { status: 'queued', operationId: i.operationId, generation: i.generation, hash: a.hash }
}
