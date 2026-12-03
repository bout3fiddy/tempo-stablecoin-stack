import { recoveryTimeoutMs } from '../../shared/protocol/recovery-credential.ts'
import { boundChallenge } from '../recovery-credential/index.ts'
import { operationBinding, type RecoveryOperation } from '../recovery-credential/operation.ts'
import { verifyCredential } from '../recovery-credential/proof.ts'
import type { LockedUpdate } from '../relay/recovery-update.ts'
import { requireRecovery as check } from '../recovery-store/database.ts'
import type { Operation, Settings } from './model.ts'
import { reviewed } from './review.ts'

export function possessionOperation(op: Operation, settings: Settings, previousCounter?: number) {
  reviewed(op, settings)
  const role = op.source ? 'B' : 'H'
  const key = op.keys[role]
  check(key)
  check(op.review)
  return {
    operationId: op.id,
    replayContext: `${op.generation}:${op.epoch}:possess-${role}`,
    wallet: op.wallet,
    configCommitment: op.config,
    intent: op.review.intent,
    role,
    kind: 'possess',
    keys: { ...op.keys, [role]: { ...key, counter: previousCounter ?? key.counter } },
  } as const satisfies RecoveryOperation
}

// Private consumers load the committed row under their own journal lock. The transport conveys a
// handle, not authority. Reverify the actual assertion against the original counter and challenge.
export async function verifiedUpdate(
  op: Operation,
  settings: Settings,
): Promise<LockedUpdate & { ceremony: RecoveryOperation }> {
  const { update } = reviewed(op, settings)
  const evidence = op.possession
  check(evidence)
  check(op.review)
  const ceremony = possessionOperation(op, settings, evidence.previousCounter)
  const { keys, ...context } = ceremony
  const { pending, verifiedAtMs } = evidence
  const site = new URL(settings.origin)
  const binding = operationBinding(ceremony, site.origin, site.hostname)
  check(pending.binding === binding)
  check(pending.challenge === boundChallenge(binding, pending))
  check(pending.operationId === op.id)
  check(pending.replayContext === ceremony.replayContext)
  check(Number.isSafeInteger(verifiedAtMs))
  check(pending.issuedAtMs <= verifiedAtMs)
  check(verifiedAtMs < pending.expiresAtMs)
  check(verifiedAtMs < op.review.validBefore * 1000)
  check(pending.expiresAtMs - pending.issuedAtMs === recoveryTimeoutMs)
  const credential = await verifyCredential(
    evidence.proofJSON,
    {
      expectedChallenge: pending.challenge,
      expectedOrigin: site.origin,
      expectedRPID: site.hostname,
    },
    { ...context, keys },
  )
  check(credential.counter === op.keys[ceremony.role]?.counter)
  return {
    ceremony,
    update,
    reviewed: ceremony.intent,
    replayContext: ceremony.replayContext,
    possession: { ...context, kind: 'possession-verified', credential },
  }
}
