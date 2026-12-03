import {
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { Account } from 'viem/tempo'
import type { Hex } from 'viem'
import { lock, type Sql } from '../../db/index.ts'
import type { Scheduler } from '../../shared/runtime/index.ts'
import { observe, type Diagnostics } from '../observability/diagnostics.ts'
import type { SupportRef } from '../observability/attempts.ts'
import { excludeReservedSigner, InvalidProof, lookupLoginKey } from './login-key.ts'

export { InvalidProof } from './login-key.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

/** viem/tempo uses X || Y. Also accept the same uncompressed SEC1 point (04 || X || Y). */
function coordinates(key: unknown): Hex {
  const point = typeof key === 'string' && /^0x(?:04)?([\da-fA-F]{128})$/.exec(key)

  if (!point) throw new InvalidProof()

  const hex = `0x${point[1]!.toLowerCase()}` as Hex
  check(hex.length === 130, 'Invalid P-256 coordinates length')
  return hex
}

function encodeP256CoseKey(publicKey: Hex) {
  check(publicKey.length === 130, 'Invalid P-256 key length')
  const xy = Buffer.from(publicKey.slice(2), 'hex')
  check(xy.length === 64, 'Invalid P-256 key byte length')
  return isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, xy.subarray(0, 32)],
      [-3, xy.subarray(32)],
    ]),
  )
}

async function verifyWebAuthnAssertion(
  assertion: AuthenticationResponseJSON,
  publicKey: Hex,
  storedCounter: number,
  challenge: string,
  origin: string,
  rpId: string,
  scheduler: Pick<Scheduler, 'external'>,
): Promise<number> {
  check(challenge.length > 0, 'Missing login challenge')
  check(storedCounter >= 0, 'Negative stored WebAuthn counter')

  try {
    // The app does not support cross-origin iframe ceremonies, including on clients
    // that omit topOrigin. This flag is part of the signed clientDataJSON.
    const client = JSON.parse(
      Buffer.from(assertion.response.clientDataJSON, 'base64url').toString('utf8'),
    )

    if (client.crossOrigin || client.topOrigin) throw new InvalidProof()

    const proof = await scheduler.external('webauthn-verify', () =>
      verifyAuthenticationResponse({
        response: assertion,
        expectedOrigin: origin,
        expectedRPID: rpId,
        expectedChallenge: challenge,
        requireUserVerification: true,
        credential: {
          id: assertion.id,
          publicKey: encodeP256CoseKey(publicKey),
          counter: storedCounter,
        },
      }),
    )

    if (!proof.verified || !proof.authenticationInfo.userVerified) throw new InvalidProof()

    return proof.authenticationInfo.newCounter
  } catch {
    throw new InvalidProof()
  }
}

async function persistCredentialProof(
  tx: Sql,
  args: {
    stored: Awaited<ReturnType<typeof lookupLoginKey>>
    credentialId: string
    publicKey: Hex
    rpId: string
    wallet: string
    signer: string
    counter: number
    admitRegistration?: () => void
    diagnostics?: Diagnostics
    ref?: SupportRef
  },
) {
  const { stored, credentialId, publicKey, rpId, wallet, signer, counter, diagnostics, ref } = args
  check(counter >= 0, 'Negative WebAuthn counter')
  check(wallet.length === 42, 'Invalid wallet address')
  const writeStage = stored ? 'counter_update' : 'credential_insert'

  try {
    if (stored?.limited) {
      await tx.query('UPDATE recovery_signers SET counter=$2 WHERE id=$1', [credentialId, counter])
    } else if (stored) {
      await tx.query('UPDATE credentials SET counter=$2 WHERE id=$1', [credentialId, counter])
    } else {
      args.admitRegistration?.()
      await excludeReservedSigner(tx, signer)
      const result = await tx.query(
        `INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
        [credentialId, publicKey, rpId, wallet, counter],
      )

      if (!result.rows.length) throw new InvalidProof()
    }
  } catch (error) {
    diagnostics?.emit({ event: 'identity', stage: writeStage, outcome: 'failed', ref })
    throw error
  }

  return writeStage
}

function parseAssertionId(body: Record<string, unknown>) {
  const assertion = body.assertion as AuthenticationResponseJSON | undefined

  if (
    !assertion ||
    typeof assertion.id !== 'string' ||
    !/^[A-Za-z0-9_-]{1,1366}$/.test(assertion.id)
  ) {
    throw new InvalidProof()
  }

  return assertion
}

/** The first assertion proves possession of the SDK key before it becomes a credential.
 * Subsequent assertions must use the pinned credential; no recovery or replacement here.
 * Signature verification is WebCrypto, real asynchronous work: it runs through
 * `scheduler.external`, so a simulator delivers its outcome at a step it chooses. */
export async function prove(
  tx: Sql,
  body: Record<string, unknown>,
  challenge: string,
  origin: string,
  rpId: string,
  scheduler: Pick<Scheduler, 'external'>,
  issuedOrder: bigint,
  diagnostics?: Diagnostics,
  ref?: SupportRef,
  admitRegistration?: () => void,
) {
  check(issuedOrder >= 0n, 'Invalid challenge issue order')
  const assertion = parseAssertionId(body)
  await lock(tx, `credential:${assertion.id}`)
  const stored = await observe(
    diagnostics,
    'identity',
    'credential_lookup',
    () => lookupLoginKey(tx, assertion.id, issuedOrder),
    ref,
  )
  const publicKey = coordinates(stored?.public_key ?? body.publicKey)
  const wrongKey =
    (stored && stored.rp_id !== rpId) ||
    (stored && body.publicKey !== undefined && coordinates(body.publicKey) !== publicKey)

  if (wrongKey) throw new InvalidProof()

  const counter = await verifyWebAuthnAssertion(
    assertion,
    publicKey,
    Number(stored?.counter ?? 0),
    challenge,
    origin,
    rpId,
    scheduler,
  )
  const signer = Account.fromWebAuthnP256({ id: assertion.id, publicKey }).address.toLowerCase()
  const wallet = stored?.wallet ?? signer
  const wrongWallet =
    (body.address !== undefined &&
      (typeof body.address !== 'string' || body.address.toLowerCase() !== wallet)) ||
    (stored && stored.signer !== signer)

  if (wrongWallet) throw new InvalidProof()

  const writeStage = await persistCredentialProof(tx, {
    stored,
    credentialId: assertion.id,
    publicKey,
    rpId,
    wallet,
    signer,
    counter,
    ...(admitRegistration && { admitRegistration }),
    ...(diagnostics && { diagnostics }),
    ...(ref && { ref }),
  })
  return {
    identity: {
      wallet,
      publicKey,
      credentialId: assertion.id,
      ...(stored?.limited && { authority: 'limited' as const, signer }),
    },
    limited: stored?.limited ?? false,
    expiresAt: stored?.expires_at,
    writeStage,
  } as const
}
