import { Secp256k1, type Signature } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { recoveryApproval } from '../../chain/recovery/approvals.ts'
import {
  preparePromotion,
  verifyPromotionPossession,
  type PromotionIntent,
} from '../../chain/recovery/promotion.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import { checkPasskey } from '../relay/passkey.ts'

type BrowserProofs = { b: Hex; h: Hex }

// These checks run before the common signer is given a claim, and again from persisted material
// before sealing or dispatch. Nothing here has a signing key or accepts a transaction from HTTP.
export function approvedPromotion(intent: PromotionIntent, origin: string, proofs: BrowserProofs) {
  const plan = preparePromotion(intent)
  const relyingParty = { origin, rpId: new URL(origin).hostname }
  verifyPromotionPossession(intent.grant.b, plan.digest, proofs.b, relyingParty)
  check(proofs.h.length <= 2 + 2 * AccountConfig.maxOwnerSignatureBytes)
  const h = SignatureEnvelope.from(proofs.h)
  check(h.type === 'webAuthn')
  check(SignatureEnvelope.serialize(h) === proofs.h)
  check(JSON.parse(h.metadata.clientDataJSON).topOrigin === undefined)
  checkPasskey(h, intent.owners.h, plan.digest, relyingParty)
  const feePayload = TxEnvelopeTempo.getFeePayerSignPayload(plan.transaction, {
    sender: intent.owners.a,
  })

  function sender(c: Hex) {
    return recoveryApproval(
      intent.owners,
      plan.currentConfig,
      plan.payload,
      { h: proofs.h, c },
      relyingParty,
    )
  }

  function envelope(c: Hex, fee: Signature.Signature, sponsor: Address) {
    check(
      isAddressEqual(Secp256k1.recoverAddress({ payload: feePayload, signature: fee }), sponsor),
    )
    const bytes = TxEnvelopeTempo.serialize(plan.transaction, {
      signature: sender(c),
      feePayerSignature: fee,
    })
    return bytes.toLowerCase() as Hex
  }

  function verify(bytes: Hex, sponsor: Address) {
    check(bytes.startsWith('0x76'))
    check(bytes.length <= 32770)
    const decoded = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)
    check(decoded.signature?.type === 'configurable')
    check(decoded.feePayerSignature)
    const c = decoded.signature.signatures.find((sig) => sig.type === 'secp256k1')
    check(c)
    check(envelope(SignatureEnvelope.serialize(c), decoded.feePayerSignature, sponsor) === bytes)
  }

  return { sender, feePayload, envelope, verify }
}
