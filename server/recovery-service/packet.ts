import { Secp256k1, type Signature } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, keccak256, type Address, type Hex } from 'viem'
import { recoveryApproval } from '../../chain/recovery/approvals.ts'
import { checkPasskey } from '../relay/passkey.ts'
import { material } from '../recovery-store/contract.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { Operation, Settings } from './model.ts'
import { reviewed } from './review.ts'

export { verifiedUpdate } from './possession.ts'

export function packet(op: Operation, settings: Settings) {
  const { update, payload, plan } = reviewed(op, settings)
  const r = op.review!
  check(op.possession)
  const scope = { wallet: op.wallet, id: op.id, epoch: op.epoch, digest: r.digest }
  const terms = {
    ...scope,
    config: plan.current ? r.currentConfig : r.nextConfig,
    chainId: 42431,
    earliestMs: r.validAfter * 1000,
    expiresMs: r.validBefore * 1000,
    replacement: r.replacement as Address,
  }
  const origin = new URL(settings.origin)
  const relyingParty = { rpId: origin.hostname, origin: origin.origin }

  function holderSignature(bytes: Hex) {
    check(/^0x[0-9a-f]+$/.test(bytes))
    check(bytes.length <= 2 + AccountConfig.maxOwnerSignatureBytes * 2)
    const h = SignatureEnvelope.from(bytes)
    check(h.type === 'webAuthn')
    check(SignatureEnvelope.serialize(h) === bytes)
    const signer = op.source ? op.keys.H : op.keys.A
    check(signer)
    check(
      isAddressEqual(
          SignatureEnvelope.extractAddress({ signature: h, payload: r.digest }),
          signer.address as Address,
        ),
    )
    const data = JSON.parse(h.metadata.clientDataJSON)
    check(data.crossOrigin === undefined || data.crossOrigin === false)
    check(data.topOrigin === undefined)

    // The backup key may be synced: BE and BS are not examined on its assertion.
    checkPasskey(h, signer.address as Address, r.digest, relyingParty)
    return h
  }

  function senderSignature(c?: Hex) {
    check(op.approval)
    const h = holderSignature(op.approval)

    if (!op.source) return h

    check(c)
    check(plan.current)
    return recoveryApproval(
      update.wallet.owners,
      plan.current,
      payload,
      { h: op.approval, c },
      relyingParty,
    )
  }

  const feePayload = TxEnvelopeTempo.getFeePayerSignPayload(plan.transaction, { sender: op.wallet })

  function envelope(signature: ReturnType<typeof senderSignature>, fee: Signature.Signature) {
    check(
      isAddressEqual(
        Secp256k1.recoverAddress({ payload: feePayload, signature: fee }),
        settings.sponsor,
      ),
    )
    const serialized = TxEnvelopeTempo.serialize(plan.transaction, {
      signature,
      feePayerSignature: fee,
    })

    // Ox can preserve address casing in RLP hex. Canonicalize the text, never the bytes.
    const bytes = material(serialized.toLowerCase())
    check(keccak256(bytes) === keccak256(serialized))
    return bytes
  }

  function verifyEnvelope(bytes: Hex) {
    material(bytes)
    check(bytes.startsWith('0x76') || bytes.startsWith('0x78'))
    const parsed = TxEnvelopeTempo.deserialize(bytes as `0x76${string}` | `0x78${string}`)
    check(parsed.feePayerSignature)
    check(parsed.signature)
    const sig = parsed.signature
    const c =
      sig.type === 'configurable' ? sig.signatures.find((s) => s.type === 'secp256k1') : null
    const sender = senderSignature(c ? SignatureEnvelope.serialize(c) : undefined)
    check(envelope(sender, parsed.feePayerSignature) === bytes)
    return terms
  }

  return { scope, terms, holderSignature, senderSignature, feePayload, envelope, verifyEnvelope }
}
