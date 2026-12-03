import { Address, Base64, WebAuthnP256 } from 'ox'
import { SignatureEnvelope } from 'ox/tempo'
import type { Address as Wallet, Hex } from 'viem'
import { requirePolicy, type Policy } from './prepare.ts'

function checkClientData(json: string, challenge: Hex) {

  // Round-tripping rejects duplicate keys. Tempo compares borrowed strings literally.
  requirePolicy(json.startsWith('{') && !json.includes('\\'), 'Invalid client data encoding')
  const data = JSON.parse(json)
  requirePolicy(JSON.stringify(data) === json, 'Noncanonical client data')
  const expected = Base64.fromHex(challenge, { url: true, pad: false })
  requirePolicy(data.type === 'webauthn.get' && data.challenge === expected, 'Invalid assertion')
  requirePolicy(!data.crossOrigin, 'Cross-origin assertion')
}

export function checkPasskey(
  assertion: SignatureEnvelope.SignatureEnvelope | undefined,
  owner: Wallet,
  challenge: Hex,
  p: Pick<Policy, 'rpId' | 'origin'>,
) {
  requirePolicy(assertion?.type === 'webAuthn', 'Missing assertion')
  const assertionBytes = SignatureEnvelope.serialize(assertion)
  requirePolicy(assertionBytes.length <= 2 + 1400 * 2, 'Assertion exceeds gas estimate')
  requirePolicy(
    Address.isEqual(Address.fromPublicKey(assertion.publicKey), owner),
    'Credential owner mismatch',
  )
  const { authenticatorData, clientDataJSON } = assertion.metadata
  const flags = Number.parseInt(authenticatorData.slice(66, 68), 16)
  requirePolicy(
    /^0x[\da-f]{74}$/i.test(authenticatorData) && (flags & 0xc0) === 0,
    'Unsupported authenticator data',
  )
  checkClientData(clientDataJSON, challenge)
  requirePolicy(
    WebAuthnP256.verify({
      challenge,
      origin: p.origin,
      rpId: p.rpId,
      metadata: { ...assertion.metadata, userVerificationRequired: true },
      signature: assertion.signature,
      publicKey: assertion.publicKey,
    }),
    'Invalid assertion',
  )
}
