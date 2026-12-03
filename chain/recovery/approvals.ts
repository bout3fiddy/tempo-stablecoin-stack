import { Secp256k1, Signature, WebAuthnP256 } from 'ox'
import { AccountConfig, SignatureEnvelope } from 'ox/tempo'
import { isAddressEqual, toHex, type Address, type Hex } from 'viem'
import { enrollment, requireRecovery, type Owners } from './plan.ts'

const order = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

// KMS Sign: ECC_SECG_P256K1, ECDSA_SHA_256, MessageType=DIGEST. Never hash the digest again.
export function kmsApproval(digest: Hex, cosigner: Address, der: Uint8Array) {
  requireRecovery(/^0x[0-9a-f]{64}$/i.test(digest), 'Invalid KMS digest or DER length')
  requireRecovery(der.length >= 8, 'Invalid KMS digest or DER length')
  requireRecovery(der.length <= 72, 'Invalid KMS digest or DER length')
  const parsed = Signature.fromDerBytes(der)
  const r = BigInt(parsed.r)
  const s = BigInt(parsed.s)
  requireRecovery(r > 0n, 'Invalid KMS scalar')
  requireRecovery(r < order, 'Invalid KMS scalar')
  requireRecovery(s > 0n, 'Invalid KMS scalar')
  requireRecovery(s < order, 'Invalid KMS scalar')

  for (const yParity of [0, 1]) {
    const signature = {
      r: parsed.r,
      s: toHex(s > order / 2n ? order - s : s, { size: 32 }),
      yParity,
    }

    if (isAddressEqual(Secp256k1.recoverAddress({ payload: digest, signature }), cosigner)) {
      return SignatureEnvelope.serialize({ type: 'secp256k1', signature })
    }
  }

  throw new Error('KMS signature does not match enrolled C')
}

export function recoveryApproval(
  owners: Owners,
  config: AccountConfig.Config,
  payload: Hex,
  approvals: { h: Hex; c: Hex },
  relyingParty: { rpId: string; origin: string },
) {
  const initial = enrollment(owners).config
  const expected =
    config.version === initial.version
      ? initial
      : AccountConfig.update(initial, {
          threshold: 2,
          owners: initial.owners.filter(({ weight }) => weight === 1),
        })
  requireRecovery(
    config.owners.length === expected.owners.length,
    'Unexpected configuration for H+C',
  )
  requireRecovery(
    AccountConfig.getCommitment(config) === AccountConfig.getCommitment(expected),
    'Unexpected configuration for H+C',
  )
  const context = { account: owners.a, config, payload }
  const digest = AccountConfig.getSignPayload(context)
  requireRecovery(
    approvals.h.length <= 2 + 2 * AccountConfig.maxOwnerSignatureBytes,
    'Invalid approval length',
  )
  requireRecovery(approvals.c.length === 132, 'Invalid approval length')
  const h = SignatureEnvelope.from(approvals.h)
  const c = SignatureEnvelope.from(approvals.c)
  requireRecovery(h.type === 'webAuthn', 'Unexpected approval type')
  requireRecovery(c.type === 'secp256k1', 'Unexpected approval type')
  const clientData = JSON.parse(h.metadata.clientDataJSON)
  requireRecovery(
    clientData.crossOrigin === undefined || clientData.crossOrigin === false,
    'Cross-origin H assertion not permitted',
  )
  requireRecovery(
    isAddressEqual(SignatureEnvelope.extractAddress({ signature: h, payload: digest }), owners.h),
    'Invalid enrolled H assertion',
  )
  requireRecovery(
    WebAuthnP256.verify({
        challenge: digest,
        publicKey: h.publicKey,
        signature: h.signature,
        metadata: { ...h.metadata, userVerificationRequired: true },
        rpId: relyingParty.rpId,
        origin: relyingParty.origin,
      }),
    'Invalid enrolled H assertion',
  )
  requireRecovery(BigInt(c.signature.s) <= order / 2n, 'Invalid enrolled C approval')
  requireRecovery(
    SignatureEnvelope.verify(c, { address: owners.c, payload: digest }),
    'Invalid enrolled C approval',
  )
  const signatures = SignatureEnvelope.sortApprovals({ ...context, signatures: [h, c] })
  return SignatureEnvelope.from({ type: 'configurable', account: owners.a, config, signatures })
}
