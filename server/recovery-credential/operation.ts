import { createHash, ECDH } from 'node:crypto'
import { Account } from 'viem/tempo'
import type {
  RecoveryContext,
  RecoveryKey,
  RegistrationRole,
  RecoveryRole,
} from '../../shared/protocol/recovery-credential.ts'

// Load this snapshot from authorized service state, never from the request body. A and H must
// already exist before B is born. A server registering H excludes B too if it already exists.
export type RecoveryOperation = RecoveryContext & {
  readonly keys: Readonly<{ A: RecoveryKey; H: RecoveryKey | null; B: RecoveryKey | null }>
} & (
    | { readonly role: RegistrationRole; readonly kind: 'register' }
    | { readonly role: RecoveryRole; readonly kind: 'possess' }
  )

export class InvalidRecoveryProof extends Error {
  constructor() {
    super('Invalid or expired recovery ceremony')
  }
}

export function requireProof(condition: unknown): asserts condition {
  if (!condition) throw new InvalidRecoveryProof()
}

export function validId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[\w-]{1,1366}$/.test(id) &&
    Buffer.from(id, 'base64url').toString('base64url') === id
  )
}

export function recoveryKey(id: string, publicKey: `0x${string}`, rpId: string, counter: number) {
  requireProof(validId(id))
  requireProof(/^0x[\da-f]{128}$/.test(publicKey))
  requireProof(Number.isSafeInteger(counter))
  requireProof(counter >= 0)
  requireProof(counter <= 0xffffffff)

  // OpenSSL rejects coordinates outside the curve. Hashing coordinates alone would not.
  const point = `04${publicKey.slice(2)}`
  requireProof(ECDH.convertKey(point, 'prime256v1', 'hex', 'hex', 'uncompressed') === point)
  const account = Account.fromWebAuthnP256({ id, publicKey }, { rpId })
  return { id, publicKey, rpId, counter, address: account.address.toLowerCase() }
}

export function distinct(left: RecoveryKey, right: RecoveryKey) {
  return (
    left.id !== right.id && left.publicKey !== right.publicKey && left.address !== right.address
  )
}

export function operationBinding(op: RecoveryOperation, origin: string, rpId: string) {
  for (const value of [op.operationId, op.intent, op.replayContext]) {
    requireProof(typeof value === 'string')
    requireProof(/^[\w:./-]{1,256}$/.test(value))
  }

  requireProof(/^0x[\da-f]{64}$/.test(op.configCommitment))
  requireProof(op.keys.A.address === op.wallet)
  requireProof(/^0x[\da-f]{40}$/.test(op.wallet))
  requireProof(op.role === 'A' || op.role === 'H' || op.role === 'B')
  requireProof(op.role !== 'B' || op.keys.H)
  const selected = op.keys[op.role]
  requireProof(op.kind === 'register' ? selected === null : op.kind === 'possess' && selected)
  const roles = ['A', 'H', 'B'] as const
  const keys = roles.map((role) => {
    const key = op.keys[role]

    if (!key) return null

    const canonical = recoveryKey(key.id, key.publicKey, rpId, key.counter)
    requireProof(key.rpId === rpId)
    requireProof(key.address === canonical.address)

    for (const other of roles) {
      if (role !== other && op.keys[other]) requireProof(distinct(key, op.keys[other]))
    }

    return [key.id, key.publicKey, key.counter]
  })

  // A fixed tuple keeps property insertion order out of the commitment.
  const fields = [
    origin,
    rpId,
    op.operationId,
    op.replayContext,
    op.wallet,
    op.intent,
    op.configCommitment,
    op.kind,
    op.role,
    keys,
  ]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}
