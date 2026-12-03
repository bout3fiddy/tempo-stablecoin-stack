import { createHash } from 'node:crypto'
import type { Address, Hex } from 'viem'
import type { LapseProof, LapseTerms } from '../../chain/recovery/lapse.ts'
import { requireRecovery, type RecoveryIamConnection } from './database.ts'

export type Enrollment = {
  wallet: Address
  holder: Hex
  cosigner: Hex
  config: Hex
  inbox: string
}

export type IntentScope = { wallet: Address; epoch: number; id: string; digest: Hex }
export type IntentTerms = IntentScope & {
  replacement: Hex
  earliestMs: number
  expiresMs: number
  material: Hex
}
export type VerifiedTerms = Omit<IntentTerms, 'material' | 'id' | 'epoch'> & {
  chainId: number
  config: Hex
}

// All ports are private service capabilities, never request fields. Network adapters must honor
// signal deadlines. Verification adapters decode and authenticate the actual bytes (including
// signatures, chain, authorized action and on-chain expiry); the store does not implement KMS.
export interface RecoveryAuthority {

  // Read from an independent deployment fence, not this journal. Rotate before serving a restore
  // and revoke the old generation at the signer. Throw when the generation source is unavailable.
  currentGeneration(signal: AbortSignal): bigint | Promise<bigint>
  verifyEnrollment(wallet: Address, generation: bigint, signal: AbortSignal): Promise<Enrollment>
  currentConfig(wallet: Address, signal: AbortSignal): Promise<Hex>
  verifyMaterial(material: Hex): VerifiedTerms
  verifyEnvelope(bytes: Hex): VerifiedTerms

  // Submit the one veto-only notice. Called at most once per intent: a throw, timeout or lost
  // reply is never retried, because the message may already have been delivered.
  deliver(
    notice: IntentScope & { inbox: string; vetoToken: Hex; replacement: Hex; expiresMs: number },
    signal: AbortSignal,
  ): Promise<void>

  // Read authenticated delivery evidence for this intent's notice to this exact inbox. Provider
  // acceptance is not delivery. Null means no evidence yet; it never sends or resends anything.
  delivered(
    notice: IntentScope & { inbox: string },
    signal: AbortSignal,
  ): Promise<{
    intentId: string
    deliveryId: string
  } | null>
  broadcast(bytes: Hex, signal: AbortSignal): Promise<Hex>

  // Read the receipt by original hash; read canonical block and installed replacement at the
  // receipt height, NOT at latest. A missing receipt is pending, not evidence of absence.
  receipt(
    hash: Hex,
    signal: AbortSignal,
  ): Promise<{
    transactionHash: Hex
    number: bigint
    blockHash: Hex
    status: 'success' | 'reverted'
  } | null>
  finalizedHeight(signal: AbortSignal): Promise<{ chainId: number; number: bigint }>
  blockHash(height: bigint, signal: AbortSignal): Promise<Hex>

  // The finalized block proving these terms can never be included (chain/recovery/lapse.ts), or
  // null while the window is open, the read is not final or the nonce was consumed.
  lapse(terms: LapseTerms, signal: AbortSignal): Promise<LapseProof | null>
  installedKey(
    wallet: Address,
    replacement: Hex,
    blockHash: Hex,
    signal: AbortSignal,
  ): Promise<{
    wallet: Address
    replacement: Hex
  } | null>
}

type DatabaseSettings =
  | { connectionString: string; database?: never }
  | { database: RecoveryIamConnection; connectionString?: never }

export type RecoverySettings = DatabaseSettings & {
  generation: bigint
  chainId: number
  waitMs: number
}

export function walletId(wallet: Address): Address {
  requireRecovery(typeof wallet === 'string')
  requireRecovery(/^0x[\da-fA-F]{40}$/.test(wallet))
  return wallet.toLowerCase() as Address
}

export function digest(value: string): Hex {
  requireRecovery(typeof value === 'string')
  requireRecovery(/^0x[\da-f]{64}$/.test(value))
  return value as Hex
}

export function keyId(value: string): Hex {
  requireRecovery(typeof value === 'string')
  requireRecovery(/^0x(?:[\da-f]{2}){1,128}$/.test(value))
  return value as Hex
}

export function material(value: string): Hex {
  requireRecovery(typeof value === 'string')
  requireRecovery(value.length >= 4)
  requireRecovery(value.length <= 131074)
  requireRecovery(value.length % 2 === 0)
  requireRecovery(/^0x[\da-f]+$/.test(value))
  return value as Hex
}

export function timestamp(value: number): number {
  requireRecovery(Number.isSafeInteger(value))
  requireRecovery(value >= 0)
  return value
}

export function validateScope(scope: IntentScope) {
  walletId(scope.wallet)
  requireRecovery(Number.isSafeInteger(scope.epoch))
  requireRecovery(scope.epoch > 0)
  requireRecovery(typeof scope.id === 'string')
  requireRecovery(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(scope.id))
  digest(scope.digest)
}

export function commitment(value: string): Hex {
  return `0x${createHash('sha256').update(value).digest('hex')}`
}

export function vetoHash(scope: IntentScope, generation: bigint, token: Hex) {
  validateScope(scope)
  return commitment(
    [
      'recovery-veto-v1',
      generation,
      walletId(scope.wallet),
      scope.epoch,
      scope.id,
      scope.digest,
      digest(token),
    ].join(':'),
  )
}
