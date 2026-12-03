import { createHash } from 'node:crypto'
import type {
  RecoveryRequest,
  VerifiedRecoveryCredential,
} from '../../shared/protocol/recovery-credential.ts'
import {
  backupHandlePrefix,
  recoveryChallengeDomain,
  recoveryNonceBytes,
  recoveryTimeoutMs,
} from '../../shared/protocol/recovery-credential.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import {
  InvalidRecoveryProof,
  operationBinding,
  requireProof,
  type RecoveryOperation,
} from './operation.ts'
import { verifyCredential } from './proof.ts'

export { InvalidRecoveryProof, recoveryKey, type RecoveryOperation } from './operation.ts'

export interface PendingCeremony {
  operationId: string
  replayContext: string
  binding: string
  challenge: string
  nonce: string
  issuedAtMs: number
  expiresAtMs: number
}

// Implement on the authoritative operation record. A step holds at most one pending challenge:
// issuing replaces the previous one, so a cancelled prompt or a reloaded page can ask again while
// the step is still current. Take atomically before verification, even on failure.
// A cancelled or superseded operation must not yield a pending challenge. No process-local cache.
export interface CeremonyAuthority {
  issue(pending: PendingCeremony): Promise<boolean>
  takeOnce(operationId: string, replayContext: string): Promise<PendingCeremony | null>
}

function requestOptions(
  op: RecoveryOperation,
  site: URL,
  pending: PendingCeremony,
): RecoveryRequest {
  const { challenge } = pending
  const rpId = site.hostname
  const origin = site.origin
  const role = op.role
  const timeout = recoveryTimeoutMs

  if (op.kind === 'possess') {
    const key = op.keys[role]
    requireProof(key)
    return {
      kind: op.kind,
      role,
      origin,
      options: {
        challenge,
        rpId,
        timeout,
        userVerification: 'required',
        allowCredentials: [{ id: key.id, type: 'public-key' }],
      },
    }
  }

  const backup = role === 'H'
  const label = backup
    ? `demoUSD backup key ${op.wallet.slice(0, 6)}…${op.wallet.slice(-4)}`
    : 'demoUSD replacement passkey'
  const handle = backup
    ? Buffer.from(backupHandlePrefix + op.wallet, 'utf8').toString('base64url')
    : challenge
  const excludeCredentials = [op.keys.A, op.keys.H, op.keys.B].flatMap((key) =>
    key ? [{ id: key.id, type: 'public-key' as const }] : [],
  )
  return {
    kind: op.kind,
    role: op.role,
    origin,
    options: {
      challenge,
      timeout,
      excludeCredentials,
      attestation: 'none',
      rp: { id: rpId, name: 'demoUSD' },

      // Neither handle is the daily credential's, so no existing sign-in passkey is overwritten.
      // The replacement gets a fresh opaque one; the backup key's names its wallet.
      user: { id: handle, name: label, displayName: label },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],

      // Any authenticator that does not already hold one of this wallet's keys (excluded above)
      // may hold the backup key: a security key, a phone or another passkey provider.
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    },
  }
}

// The browser signs this fixed-width challenge. A stored assertion cannot be relabeled with
// different terms, even by a consumer that is allowed to supply its own evidence object.
export function boundChallenge(
  binding: string,
  { nonce, issuedAtMs, expiresAtMs }: Pick<PendingCeremony, 'nonce' | 'issuedAtMs' | 'expiresAtMs'>,
) {
  requireProof(/^[0-9a-f]{64}$/.test(binding))
  requireProof(/^[0-9a-f]{64}$/.test(nonce))
  requireProof(Number.isSafeInteger(issuedAtMs))
  requireProof(Number.isSafeInteger(expiresAtMs))
  requireProof(issuedAtMs >= 0)
  requireProof(expiresAtMs - issuedAtMs === recoveryTimeoutMs)
  const hash = createHash('sha256')
    .update(JSON.stringify([binding, nonce, issuedAtMs, expiresAtMs]))
    .digest()
  return Buffer.concat([Buffer.from(recoveryChallengeDomain), hash]).toString('base64url')
}

export function recoveryCeremonies(
  configuredOrigin: string,
  authority: CeremonyAuthority,
  runtime: Pick<Runtime, 'clock' | 'entropy' | 'scheduler'>,
) {
  const site = new URL(configuredOrigin)
  const local = site.hostname === 'localhost' && ['http:', 'https:'].includes(site.protocol)

  if (site.origin !== configuredOrigin || !(local || configuredOrigin === 'https://demousd.example')) {
    throw new Error('Configure an exact recovery origin for demousd.example or localhost')
  }

  function bind(headers: Headers, op: RecoveryOperation) {
    requireProof(headers.get('Host') === site.host)
    requireProof(headers.get('Origin') === site.origin)
    return operationBinding(op, site.origin, site.hostname)
  }

  async function begin(headers: Headers, op: RecoveryOperation): Promise<RecoveryRequest> {
    const binding = bind(headers, op)
    const nonce = runtime.entropy.bytes(recoveryNonceBytes)
    requireProof(nonce.length === recoveryNonceBytes)
    const issuedAtMs = runtime.clock.now()
    const lifetime = {
      nonce: Buffer.from(nonce).toString('hex'),
      issuedAtMs,
      expiresAtMs: issuedAtMs + recoveryTimeoutMs,
    }
    const pending = {
      operationId: op.operationId,
      replayContext: op.replayContext,
      binding,
      ...lifetime,
      challenge: boundChallenge(binding, lifetime),
    }
    const request = requestOptions(op, site, pending)
    requireProof(await authority.issue(pending))
    return request
  }

  // Supply a locked/current operation snapshot. Apply the result and updated counter only if
  // the same authorized step is still current; a verified ceremony is not a chain authorization.
  async function finish(
    headers: Headers,
    op: RecoveryOperation,
    proofJSON: string,
  ): Promise<VerifiedRecoveryCredential & { pending: PendingCeremony }> {
    const binding = bind(headers, op)
    const pending = await authority.takeOnce(op.operationId, op.replayContext)
    requireProof(pending)
    requireProof(pending.binding === binding)
    requireProof(pending.challenge === boundChallenge(binding, pending))
    requireProof(pending.operationId === op.operationId)
    requireProof(pending.replayContext === op.replayContext)

    function live() {
      const now = runtime.clock.now()
      requireProof(pending)
      requireProof(pending.issuedAtMs <= now)
      requireProof(now < pending.expiresAtMs)
      requireProof(pending.expiresAtMs - pending.issuedAtMs === recoveryTimeoutMs)
    }

    live()
    const expected = {
      expectedOrigin: site.origin,
      expectedRPID: site.hostname,
      expectedChallenge: pending.challenge,
    }
    let credential

    try {
      credential = await runtime.scheduler.external('recovery-webauthn-verify', () =>
        verifyCredential(proofJSON, expected, op),
      )
    } catch {

      // Do not reflect untrusted payloads or library diagnostics to the route.
      throw new InvalidRecoveryProof()
    }

    live()
    const { operationId, replayContext, intent, configCommitment, wallet } = op
    const context = {
      operationId,
      replayContext,
      intent,
      configCommitment,
      wallet,
      credential,
      pending,
    }
    return op.kind === 'register'
      ? { ...context, role: op.role, kind: 'registered' }
      : { ...context, role: op.role, kind: 'possession-verified' }
  }

  return { begin, finish }
}
