import type { PendingCeremony } from '../recovery-credential/index.ts'
import type { Policy } from '../relay/prepare.ts'
import type { KeyObject } from 'node:crypto'
import type { Address, Hex } from 'viem'
import type { Signature } from 'ox'
import type { ClientFactory } from '../recovery-promotion/journal.ts'
import type { PromotionIdentity } from '../recovery-promotion/identity.ts'
import type { FeeTerms } from '../../chain/recovery/plan.ts'
import type { RecoveryKey } from '../../shared/protocol/recovery-credential.ts'
import type { RecoveryReview, RecoveryPhase } from '../../shared/protocol/recovery-service.ts'
import type { RecoveryAuthority, RecoveryIamConnection } from '../recovery-store/index.ts'
import type { OutflowPorts } from './outflow.ts'

export type Settings = (
  | { connectionString: string; database?: never }
  | { database: RecoveryIamConnection; connectionString?: never }
) & {
  generation: bigint
  origin: string
  token: Address
  cosigner: Address
  sponsor: Address
  vetoSeconds?: number
  capUnits: bigint
  recoveryPeriodSeconds?: number
  sessionPublicKey: KeyObject
}

export interface ReviewPolicy {
  policy: Policy
  policyVersion: string
}

export type SavedReview = RecoveryReview
export type Operation = {
  id: string
  source: string | null
  wallet: Address
  inbox: string
  epoch: number
  generation: string
  config: Hex
  phase: RecoveryPhase | 'opening' | 'notice' | 'sign-upgrade' | 'sealed' | 'activate' | 'used'
  keys: { A: RecoveryKey; H: RecoveryKey | null; B: RecoveryKey | null }
  inbox_verified: boolean
  expires_ms: string
  review: SavedReview | null
  possession: {
    pending: PendingCeremony
    previousCounter: number
    verifiedAtMs: number
    proofJSON: string
  } | null
  approval: Hex | null
  final_bytes: Hex | null
  tx_hash: Hex | null
}

// Both private signers must independently load the signing claim, verify current purpose,
// generation, packet and policy. No capability to sign caller-supplied hashes or calldata.
export interface PromotionClaim {
  id: string
  source: string
  claimId: string
  generation: bigint
}

export interface PromotionPorts {
  connect: ClientFactory
  activate: PromotionIdentity

  // Recover the pinned C from the DER result before passing the native H+C envelope to relay.
  cosign(ref: PromotionClaim, signal: AbortSignal): Promise<Uint8Array>

  // Relay independently reconstructs this exact promotion nonce lane and reserves its budget.
  // Return the fee signature only; never submit. The sealed journal owns every broadcast.
  sponsor(ref: PromotionClaim, sender: Hex, signal: AbortSignal): Promise<Signature.Signature>
}

// Private, pinned deployment ports. All I/O honors AbortSignal. No request chooses the target,
// fee payer, owner, origin, generation or digest.
export interface Ports extends Pick<
  RecoveryAuthority,
  | 'currentGeneration'
  | 'verifyEnrollment'
  | 'currentConfig'
  | 'broadcast'
  | 'receipt'
  | 'finalizedHeight'
  | 'blockHash'
  | 'lapse'
> {
  promotion?: PromotionPorts

  // C's own chain access for the outflow lane (outflow.ts). C pays its own fees, so these never
  // pass through the sponsored packet ledger.
  outflow?: OutflowPorts

  // No policy binding means no review can be issued. Never invent quote defaults.
  reviewPolicy?(wallet: Address, signal: AbortSignal): Promise<ReviewPolicy>
  fees(wallet: Address, signal: AbortSignal): Promise<FeeTerms>

  // Check finalized config/root, known A key, native token, decimals, nonce and fees.
  preflight(review: SavedReview, phase: 'prepare' | 'release', signal: AbortSignal): Promise<void>

  // Check canonical successful receipt for original hash, sender, fees, window, all owner weights,
  // primitive retirement, canonical receipt inclusion and unchanged current authority. For
  // replacement also verify B signature type, expiry, sole transfer permission and cumulative cap.
  verifyFinal(review: SavedReview, hash: Hex, blockHash: Hex, signal: AbortSignal): Promise<bigint>
  signClaim(
    input: {
      id: string
      claimId: string
      generation: bigint
      review: SavedReview
      holderSignature: Hex
    },
    signal: AbortSignal,
  ): Promise<Uint8Array>
  sponsorPacket(
    input: {
      id: string
      claimId: string | null
      generation: bigint
      review: SavedReview
      senderSignature: Hex
      feePayload: Hex
    },
    signal: AbortSignal,
  ): Promise<Signature.Signature>

  // Never creates a wallet. Idempotent by original finalized hash; atomically replace only the
  // credential for this existing wallet after independently checking finalized limited authority.
  activateLimited(
    input: {
      wallet: Address
      credential: RecoveryKey
      transactionHash: Hex
      blockHash: Hex
      blockNumber: bigint
      expiresMs: number
      generation: bigint
    },
    signal: AbortSignal,
  ): Promise<void>

  // The recovery notice carries one veto capability and nothing to confirm or answer.
  mail(
    input: { id: string; inbox: string } & (
      | { purpose: 'verify-inbox'; token: string }
      | { purpose: 'notice'; vetoToken: Hex; review: RecoveryReview }
    ),
    signal: AbortSignal,
  ): Promise<void>

  // Authenticated provider delivery evidence for the notice of operation `id` to exactly `inbox`,
  // or null while none exists. Never sends; send acceptance and recipient replies do not count.
  delivered(
    notice: { id: string; inbox: string },
    signal: AbortSignal,
  ): Promise<{ deliveryId: string } | null>

  // Optional secret-free background tick failure observer (classification tag + failure count).
  onWorkerError?(info: { classification: string; failures: number }): void
}
