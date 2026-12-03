// A software WebAuthn authenticator for the simulation's raw clients (sim/domain): the adversaries
// and second wallets a journey drives with world.send rather than the browser's wallet code. Its
// key comes from the seed, and its signatures are RFC 6979 deterministic (ox P256), so a run
// replays byte for byte. Every field the server checks can be chosen per assertion: the
// challenge it signs, the origin and type in clientDataJSON, cross-origin claims, the RP ID hash,
// the flags, the signature counter and the credential ID, so an adversary can forge each one
// while the signature itself stays genuine.
import { createHash } from 'node:crypto'
import { P256, PublicKey } from 'ox'
import { Account } from 'viem/tempo'
import type { Random } from '../random.ts'

export const origin = 'http://localhost'
export const rpId = 'localhost'

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest()
/** P-256 group order: a valid private scalar is in [1, n). */
const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

/** ASN.1 DER ECDSA-Sig-Value, as an authenticator returns it. */
function der(r: bigint, s: bigint) {
  const integer = (n: bigint) => {
    let bytes = Buffer.from(n.toString(16).padStart(64, '0'), 'hex')

    while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) bytes = bytes.subarray(1)

    if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes])

    return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
  }
  const body = Buffer.concat([integer(r), integer(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

/** What an assertion claims, each field forgeable. Defaults are the honest values. */
export interface Claims {
  origin?: string
  rpId?: string
  /** authenticatorData flags: 0x05 is user present and user verified. */
  flags?: number
  counter?: number
  type?: string
  crossOrigin?: boolean
  topOrigin?: string
  /** The credential ID the assertion names (the server keys stored credentials by it). */
  id?: string
}

export interface Authenticator {
  id: string
  /** viem/tempo's X || Y form. */
  publicKey: `0x${string}`
  /** The wallet the server derives from this credential. */
  wallet: string
  /** An assertion over `challenge`, signed by this key, with whatever it claims. */
  assert(challenge: string, claims?: Claims): Record<string, unknown>
}

/** A fresh authenticator with a key and credential ID drawn from `random`. */
export function authenticator(random: Random): Authenticator {
  let scalar: bigint

  do scalar = BigInt(`0x${Buffer.from(random.bytes(32)).toString('hex')}`)
  while (scalar === 0n || scalar >= order)

  const privateKey = `0x${scalar.toString(16).padStart(64, '0')}` as const
  const publicKey = PublicKey.toHex(P256.getPublicKey({ privateKey }), { includePrefix: false })
  const id = Buffer.from(random.bytes(24)).toString('base64url')
  const wallet = Account.fromWebAuthnP256({ id, publicKey }).address.toLowerCase()
  return {
    id,
    publicKey,
    wallet,
    assert(challenge, claims = {}) {
      const client = Buffer.from(
        JSON.stringify({
          type: claims.type ?? 'webauthn.get',
          challenge,
          origin: claims.origin ?? origin,
          crossOrigin: claims.crossOrigin ?? false,
          ...(claims.topOrigin !== undefined && { topOrigin: claims.topOrigin }),
        }),
      )
      const count = Buffer.alloc(4)
      count.writeUInt32BE(claims.counter ?? 0)
      const auth = Buffer.concat([
        sha(claims.rpId ?? rpId),
        Buffer.from([claims.flags ?? 5]),
        count,
      ])
      const { r, s } = P256.sign({
        payload: Buffer.concat([auth, sha(client)]),
        privateKey,
        hash: true,
      })
      const credential = claims.id ?? id
      return {
        id: credential,
        rawId: credential,
        type: 'public-key',
        response: {
          clientDataJSON: client.toString('base64url'),
          authenticatorData: auth.toString('base64url'),
          signature: der(BigInt(r), BigInt(s)).toString('base64url'),
        },
        clientExtensionResults: {},
      }
    },
  }
}
