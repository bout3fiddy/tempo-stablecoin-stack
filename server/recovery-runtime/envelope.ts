import { Secp256k1 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { prepareReplacement, requireRecovery } from '../../chain/recovery/plan.ts'
import { recoveryApproval } from '../../chain/recovery/approvals.ts'
import type { VerifiedTerms } from '../recovery-store/contract.ts'
import type { SigningClaim } from './signing.ts'

// Only public sponsor identity crosses into the authority. Rebuild every call, fee and time bound
// from the bound claim. Merely recovering H+C on a caller-supplied digest proves no such policy.
export function verifySponsored(claim: SigningClaim, sponsor: Address, bytes: Hex): VerifiedTerms {
  requireRecovery(bytes.length >= 4, 'Invalid sealed packet')
  requireRecovery(bytes.length <= 131074, 'Invalid sealed packet')
  requireRecovery(/^0x[0-9a-f]+$/.test(bytes), 'Invalid sealed packet')
  const { owners, grant, window, fee } = claim
  const plan = prepareReplacement(owners, grant, window, fee)
  requireRecovery(plan.digest === claim.digest, 'Recovery signing claim changed')
  const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
  const signed = tx.signature
  requireRecovery(
    signed?.type === 'configurable',
    'Recovery envelope missing bound quorum or sponsor',
  )
  requireRecovery(
    signed.signatures.length === 2,
    'Recovery envelope missing bound quorum or sponsor',
  )
  requireRecovery(tx.feePayerSignature, 'Recovery envelope missing bound quorum or sponsor')
  requireRecovery(tx.feeToken, 'Recovery envelope missing bound quorum or sponsor')
  requireRecovery(
    isAddressEqual(tx.feeToken, fee.feeToken),
    'Recovery envelope missing bound quorum or sponsor',
  )
  const c = signed.signatures.find((s) => s.type === 'secp256k1')
  requireRecovery(c, 'Missing recovery cosigner')
  const signature = recoveryApproval(
    owners,
    plan.currentConfig,
    plan.payload,
    { h: claim.h, c: SignatureEnvelope.serialize(c) },
    { origin: 'https://demousd.example', rpId: 'demousd.example' },
  )
  const feePayload = TxEnvelopeTempo.getFeePayerSignPayload(plan.transaction, { sender: owners.a })
  requireRecovery(
    isAddressEqual(
      Secp256k1.recoverAddress({ payload: feePayload, signature: tx.feePayerSignature }),
      sponsor,
    ),
    'Unexpected recovery fee payer',
  )
  const rebuilt = TxEnvelopeTempo.serialize(plan.transaction, {
    signature,
    feePayerSignature: tx.feePayerSignature,
  })
  requireRecovery(
    rebuilt.toLowerCase() === bytes,
    'Recovery envelope differs from authorized bytes',
  )
  return {
    wallet: owners.a,
    replacement: grant.b.toLowerCase() as Address,
    config: AccountConfig.getCommitment(plan.currentConfig),
    chainId: plan.transaction.chainId,
    digest: plan.digest,
    earliestMs: window.validAfter * 1000,
    expiresMs: window.validBefore * 1000,
  }
}
