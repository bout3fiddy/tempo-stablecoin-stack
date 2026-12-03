import { pinnedSigner } from '../recovery-bridge/cosigner.ts'
import { Signature, WebAuthnP256 } from 'ox'
import { AccountConfig, SignatureEnvelope } from 'ox/tempo'
import { isAddressEqual, recoverPublicKey, type Address, type Hex } from 'viem'
import { recoveryApproval } from '../../chain/recovery/approvals.ts'
import { Abis, Addresses } from 'viem/tempo'
import { prepareReplacement, requireRecovery, type FeeTerms } from '../../chain/recovery/plan.ts'
import { verifyConfig, verifyRetiredKey } from '../../chain/recovery/state.ts'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import { createRecoveryKmsSigner } from '../recovery-kms/index.ts'
import type { CredentialSource } from '../pool-funding/aws.ts'
import { boundedText, type PrivateTransport } from './transport.ts'
import { moderato, type Installation } from './tempo.ts'

const site = { rpId: 'demousd.example', origin: 'https://demousd.example' }
const signerQueueMax = 16

type Waiter = {
  wake: () => void
  onAbort: () => void
  signal: AbortSignal
}

// Bounded FIFO async mutex honoring each caller's AbortSignal. Concurrent signing callers
// (HTTP promotion-approve, background replacement, outflow lane) serialize instead of aborting
// committed one-shot signing claims.
function createAbortableMutex(limit: number) {
  requireRecovery(Number.isSafeInteger(limit), 'Invalid mutex limit')
  requireRecovery(limit > 0, 'Invalid mutex limit')
  let active = false
  const waiters: Waiter[] = []

  function release() {
    requireRecovery(active, 'Recovery signer mutex underflow')
    const next = waiters.shift()

    if (next) {
      next.signal.removeEventListener('abort', next.onAbort)
      next.wake()
    } else {
      active = false
    }
  }

  async function acquire(signal: AbortSignal) {
    signal.throwIfAborted()

    if (!active) {
      active = true
      return
    }

    requireRecovery(waiters.length < limit, 'Recovery signer busy')
    await new Promise<void>((resolve, reject) => {
      const entry: Waiter = {
        signal,
        wake: () => resolve(),
        onAbort() {
          const index = waiters.indexOf(entry)

          if (index >= 0) waiters.splice(index, 1)

          reject(signal.reason ?? new Error('Aborted'))
        },
      }
      waiters.push(entry)
      signal.addEventListener('abort', entry.onAbort, { once: true })
    })

    if (signal.aborted) {
      release()
      signal.throwIfAborted()
    }
  }

  return { acquire, release }
}

// Only a committed, live signing claim (post notice + delay + no veto) may supply these fields.
// claimId is a private journal handle, not an alternative digest-signing endpoint.
export type SigningClaim = Omit<Installation, 'hash'> & {
  fee: FeeTerms
  digest: Hex
  h: Hex
  generation: bigint
}

function verifyHolder(h: Hex, holder: Address, digest: Hex) {
  requireRecovery(h.length <= 2 + 2 * AccountConfig.maxOwnerSignatureBytes, 'Oversized H proof')
  const proof = SignatureEnvelope.from(h)
  requireRecovery(proof.type === 'webAuthn', 'Expected WebAuthn holder')
  const auth = Buffer.from(proof.metadata.authenticatorData.slice(2), 'hex')
  requireRecovery(auth.length >= 37, 'Malformed H assertion')
  requireRecovery(SignatureEnvelope.serialize(proof) === h, 'Malformed H assertion')
  const client = JSON.parse(proof.metadata.clientDataJSON)
  requireRecovery(
    client.crossOrigin === undefined || client.crossOrigin === false,
    'Cross-origin H proof',
  )
  requireRecovery(client.topOrigin === undefined, 'Cross-origin H proof')
  const recovered = SignatureEnvelope.extractAddress({ signature: proof, payload: digest })
  requireRecovery(isAddressEqual(recovered, holder), 'Invalid H assertion')
  const verified = WebAuthnP256.verify({
    challenge: digest,
    publicKey: proof.publicKey,
    signature: proof.signature,
    metadata: { ...proof.metadata, userVerificationRequired: true },
    ...site,
  })
  requireRecovery(verified, 'Invalid H assertion')
}

async function releasePlan(
  client: Client,
  clock: PrivateTransport['clock'],
  claim: SigningClaim,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const { owners, grant, window, fee } = claim
  const head = await chainSnapshot(client, clock)
  requireRecovery(Number.isSafeInteger(window.validAfter), 'Unapproved recovery terms')
  requireRecovery(Number.isSafeInteger(window.validBefore), 'Unapproved recovery terms')
  requireRecovery(window.validBefore - window.validAfter <= 120, 'Unapproved recovery terms')
  requireRecovery(head.timestamp >= BigInt(window.validAfter), 'Unapproved recovery terms')
  requireRecovery(head.timestamp < BigInt(window.validBefore), 'Unapproved recovery terms')
  requireRecovery(isAddressEqual(fee.feeToken, grant.token), 'Unapproved recovery terms')
  requireRecovery(grant.capUnits <= 100_000_000n, 'Unapproved recovery terms')
  const plan = prepareReplacement(owners, grant, window, fee)
  const blockNumber = head.number
  const token = { abi: Abis.tip20, address: grant.token, blockNumber } as const
  const [native, decimals, currency, paused, nonce] = await Promise.all([
    client.readContract({
      abi: Abis.tip20Factory,
      address: Addresses.tip20Factory,
      functionName: 'isTIP20',
      args: [grant.token],
      blockNumber,
    }),
    client.readContract({ ...token, functionName: 'decimals' }),
    client.readContract({ ...token, functionName: 'currency' }),
    client.readContract({ ...token, functionName: 'paused' }),
    client.getTransactionCount({ address: owners.a, blockNumber }),
    verifyConfig(client, owners.a, blockNumber, plan.currentConfig),
    verifyRetiredKey(client, owners.a, head.number),
  ])
  requireRecovery(native, 'Unexpected recovery asset or nonce')
  requireRecovery(decimals === 6, 'Unexpected recovery asset or nonce')
  requireRecovery(currency === 'USD', 'Unexpected recovery asset or nonce')
  requireRecovery(!paused, 'Unexpected recovery asset or nonce')
  requireRecovery(BigInt(nonce) === fee.nonce, 'Unexpected recovery asset or nonce')
  const canonical = await client.getBlock({ blockNumber })
  requireRecovery(canonical.hash === head.hash, 'Recovery review anchor changed')
  return plan
}

export { pinnedSigner }

export async function pinnedKms(
  io: PrivateTransport,
  credentials: CredentialSource,
  pins: { keyArn: string; sec1: string },
) {
  const sec1 = pins.sec1.toLowerCase()
  const spki = Buffer.from('3056301006072a8648ce3d020106052b8104000a034200' + sec1.slice(2), 'hex')
  let current: AbortSignal | undefined
  const signer = await createRecoveryKmsSigner(
    { region: 'eu-north-1', keyArn: pins.keyArn, expectedSigner: pinnedSigner(sec1) },
    {
      ...io,
      credentials,
      async fetch(url, init) {
        const signal =
          current && init.signal
            ? AbortSignal.any([current, init.signal])
            : (current ?? init.signal)
        signal?.throwIfAborted()
        const reply = await io.fetch(url, { ...init, ...(signal && { signal }) })

        if (current || reply.status !== 200) return reply

        const body = await boundedText(reply, 4096)
        requireRecovery(
          JSON.parse(body).PublicKey === spki.toString('base64'),
          'Unexpected SEC1 key',
        )
        return new Response(body, { status: 200 })
      },
    },
  )
  const mutex = createAbortableMutex(signerQueueMax)

  // Process-local only. All recovery signing lanes share this bounded FIFO mutex.
  return async (digest: Hex, deadline: AbortSignal) => {
    await mutex.acquire(deadline)
    current = deadline

    try {
      const c = await signer.signDigest(digest)
      const recovered = await recoverPublicKey({ hash: digest, signature: c })
      requireRecovery(recovered.toLowerCase() === sec1, 'Recovery public key mismatch')
      deadline.throwIfAborted()
      return c
    } finally {
      current = undefined
      mutex.release()
    }
  }
}

export async function replacementSigner(
  io: PrivateTransport,
  credentials: CredentialSource,
  pins: { keyArn: string; sec1: string },
  fence: (signal: AbortSignal) => Promise<bigint>,
  load: (id: string, claimId: string, signal: AbortSignal) => Promise<SigningClaim>,
  shared?: Awaited<ReturnType<typeof pinnedKms>>,
) {
  const expectedSigner = pinnedSigner(pins.sec1)
  const sign = shared ?? (await pinnedKms(io, credentials, pins))
  const mutex = createAbortableMutex(signerQueueMax)
  return async function signClaim(
    input: {
      id: string
      claimId: string
      generation: bigint
      holderSignature: Hex
      review: { digest: Hex }
    },
    signal: AbortSignal,
  ) {
    await mutex.acquire(signal)

    try {
      const claim = await load(input.id, input.claimId, signal)
      const { generation, owners, window, digest, h } = claim
      requireRecovery(input.generation === generation, 'Recovery claim scope mismatch')
      requireRecovery(input.review.digest === digest, 'Recovery claim scope mismatch')
      requireRecovery(input.holderSignature === h, 'Recovery claim scope mismatch')
      requireRecovery(isAddressEqual(owners.c, expectedSigner), 'Unpinned C')
      const client = moderato(io, signal)
      const plan = await releasePlan(client, io.clock, claim, signal)
      requireRecovery(plan.digest === digest, 'Recovery claim digest mismatch')
      verifyHolder(h, owners.h, plan.digest)
      requireRecovery((await fence(signal)) === generation, 'Stale recovery claim')
      signal.throwIfAborted()
      const c = await sign(plan.digest, signal)
      const signature = recoveryApproval(owners, plan.currentConfig, plan.payload, { h, c }, site)
      const head = await chainSnapshot(client, io.clock)
      requireRecovery(
        head.timestamp >= BigInt(window.validAfter),
        'Native recovery verification refused',
      )
      requireRecovery(
        head.timestamp < BigInt(window.validBefore),
        'Native recovery verification refused',
      )
      const verified = await verifyOwners(client, owners.a, plan.payload, signature, head.number)
      requireRecovery(verified, 'Native recovery verification refused')
      requireRecovery((await fence(signal)) === generation, 'Stale recovery signature')
      signal.throwIfAborted()

      // j12 consumes DER, not a signed transaction or an unverified response from KMS.
      return Signature.toDerBytes(Signature.fromHex(c))
    } catch {
      throw new Error('Unable to authorize recovery claim')
    } finally {
      mutex.release()
    }
  }
}
