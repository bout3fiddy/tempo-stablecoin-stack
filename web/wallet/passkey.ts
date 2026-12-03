import type { PaymentSigning } from '../../shared/protocol/payment-authority'
import * as PublicKey from 'ox/PublicKey'
import { Authentication } from 'ox/webauthn'
import { toHex } from 'viem'
import { Account, WebAuthnP256 } from 'viem/tempo'
import { address, hex, record, requireThat, text } from '../values'
import { browserGet } from './prompt'

export function identity(value: unknown, rpId: string, signing?: PaymentSigning) {
  const c = record(value)
  const id = text(c.id, 1400),
    publicKey = hex(c.publicKey, 64)
  const siteErr = 'Credential or site mismatch.'
  requireThat(/^[A-Za-z0-9_-]+$/.test(id), siteErr)
  requireThat(c.rpId === rpId, siteErr)
  const account = Account.fromWebAuthnP256({ id, publicKey }, { rpId })
  const matchErr = 'Passkey does not match the session wallet.'
  requireThat(address(account.address) === (signing?.signer ?? address(c.address)), matchErr)
  requireThat(!signing || signing.wallet === address(c.address), matchErr)
  return { id, publicKey, rpId, address: address(c.address), ...(signing && { signing }) }
}

export type Identity = ReturnType<typeof identity>

export function supported() {
  return (
    window.isSecureContext &&
    typeof PublicKeyCredential !== 'undefined' &&
    typeof PublicKeyCredential.prototype.toJSON === 'function'
  )
}

export async function createPasskey(rpId: string) {
  const c = await WebAuthnP256.createCredential({
    label: 'demoUSD wallet',
    rpId,
    userId: crypto.getRandomValues(new Uint8Array(32)),
    challenge: crypto.getRandomValues(new Uint8Array(32)),
  })
  const account = Account.fromWebAuthnP256(c, { rpId })
  return identity({ id: c.id, publicKey: c.publicKey, rpId, address: account.address }, rpId)
}

export async function discover(
  options: Record<string, unknown>,
  rpId: string,
  credentialId?: string,
  requesting?: () => void,
) {
  requireThat(options.rpId === rpId, 'Unexpected passkey relying party.')

  if (options.allowCredentials !== undefined) {
    const discoverErr = 'Expected discoverable authentication.'
    requireThat(Array.isArray(options.allowCredentials), discoverErr)
    requireThat(options.allowCredentials.length === 0, discoverErr)
  }

  const challenge = decodeBase64url(text(options.challenge, 1400))

  // A login challenge must never be a 32-byte Tempo transaction digest.
  requireThat(challenge.length === 48, 'Login requires a server challenge of exactly 48 bytes.')
  const challengeHex = toHex(challenge)
  requesting?.()
  const { raw, metadata, signature } = await Authentication.sign({
    rpId,
    challenge: challengeHex,
    credentialId,
    userVerification: 'required',
    timeout: typeof options.timeout === 'number' ? Math.min(options.timeout, 120_000) : 60_000,
    getFn: browserGet() as never,
  })
  const selectErr = 'Unexpected passkey selected.'
  requireThat(typeof (raw as PublicKeyCredential).toJSON === 'function', selectErr)
  requireThat(!credentialId || raw.id === credentialId, selectErr)

  // Not `instanceof`: the credential may come from the fallback frame's own class.
  const assertion = (raw as PublicKeyCredential).toJSON()
  requireThat(assertion.id === raw.id, 'Assertion credential ID mismatch.')

  function verifyKey(publicKey: Identity['publicKey']) {
    requireThat(
      Authentication.verify({
        challenge: challengeHex,
        publicKey: PublicKey.fromHex(publicKey),
        metadata,
        signature,
        origin: location.origin,
        rpId,
      }),
      'The returned public key did not verify the selected assertion.',
    )
  }

  return { assertion, verifyKey }
}

function decodeBase64url(value: string) {
  requireThat(/^[A-Za-z0-9_-]+$/.test(value), 'Expected base64url.')
  const bytes = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(bytes, (ch) => ch.charCodeAt(0))
}

export function cancelled(error: unknown) {
  for (let depth = 0; depth < 6 && error instanceof Error; depth++) {
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') return true

    error = error.cause
  }

  return false
}
