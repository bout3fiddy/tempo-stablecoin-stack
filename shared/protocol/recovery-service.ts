import type { RecoveryKey, RecoveryRequest } from './recovery-credential.ts'

export const recoveryPath = '/api/recovery/'

// Veto only: the wait starts when authenticated delivery evidence for the notice is recorded, not
// when SES accepts it and not on any recipient reply. Silence after the full wait makes a request
// eligible for release; it never proves identity and never authorizes anything by itself.
export const defaultVetoSeconds = 86_400
export const vetoDelayMs = defaultVetoSeconds * 1000

// Existing immutable reviews have no duration field. Only absence means the old 24-hour policy.
export function reviewedVetoSeconds(value: unknown): number {
  if (value === undefined) return defaultVetoSeconds

  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 20 ||
    value > defaultVetoSeconds
  ) {
    throw new Error('Invalid recovery veto duration')
  }

  return value
}

export const firstWeekMaxUnits = 100_000_000n // six-decimal demoUSD, cumulative, not per transfer

// Ed25519 signs UTF-8 domain + encoded claims; bridge = base64url(JSON) + '.' + base64url(sig).
// The issuer derives these fields from a live authenticated ORIGINAL-A session, never a request.
export const sessionBridgeDomain = 'demoUSD/original-session/recovery/v1:'
export interface SessionBridgeClaims {
  audience: string // exact configured origin + /api/recovery/enroll
  generation: string
  id: string // unique UUID, consumed once across all service processes
  issuedMs: number
  expiresMs: number // at most 60 seconds after issue
  wallet: string
  credentialId: string
  publicKey: `0x${string}`
  counter: number
}

// POST application/json only. No capability, credential or signed packet in a URL or response log.
// Email links carry only a fragment. The landing page requires a deliberate user POST.
export type RecoveryRouteInputs = {
  enroll: { bridge: string; inbox: string }
  start: { locator: string }
  'promotion-open': { operation: string }
  'promotion-status': { operation: string }
  'promotion-approve': { operation: string; id: string; b: `0x${string}`; h: `0x${string}` }
  status: { operation: string }
  begin: { operation: string }
  finish: { operation: string; proofJSON: string }
  prepare: { operation: string }
  approve: { operation: string; signature: `0x${string}` }
  'verify-inbox': { id: string; token: string }
  veto: { id: string; token: string }
}

export type RecoveryPhase =
  | 'verify-inbox'
  | 'possess-A'
  | 'register-H'
  | 'possess-H'
  | 'register-B'
  | 'possess-B'
  | 'prepare'
  | 'approve'
  | 'pending'
  | 'enrolled'
  | 'awaiting-delivery' // notice sent or sending; no delivery evidence yet, no clock running
  | 'waiting' // delivered; veto open until notBeforeMs, then eligible for release
  | 'limited'
  // After limited access ends, expired means B cannot act. No previous H or C approval is reusable;
  // a distinct reviewed H+C transaction is required for any further authority change.
  | 'expired'
  | 'vetoed'
  | 'refused'
  | 'uncertain'

export interface RecoveryStatus {
  phase: RecoveryPhase
  transactionHash?: `0x${string}` // Original finalized packet, never a signing digest.
  notBeforeMs?: number
  expiresMs?: number
}

export interface RecoveryReview {
  action: 'upgrade' | 'replace'
  wallet: string
  credentialId: string
  publicKey: `0x${string}` // X || Y for the exact signing credential; no local key cache needed
  digest: `0x${string}` // Exact native owner signing payload (A on upgrade, H on replacement).
  intent: `0x${string}` // Distinct sponsor updateIntent, bound by fresh H or B possession.
  operationId: string
  epoch: number
  generation: string
  sponsor: string
  policyVersion: string
  historyFrom?: string // Only present on legacy signed reviews.
  minSigningSeconds: number
  quoteSeconds: number
  vetoSeconds?: number // replacement only; fixed when first reviewed
  currentConfig: `0x${string}`
  nextConfig: `0x${string}`
  unsignedTransaction: `0x${string}`
  recoveryPeriodSeconds?: number // absent in legacy reviews (seven days)
  validAfter: number // inclusive chain seconds
  validBefore: number // exclusive chain seconds
  token: string
  capUnits: string // 0 for upgrade
  fee: { gas: string; nonce: string; maxFeePerGas: string; maxPriorityFeePerGas: string }
  backup: string
  cosigner: string
  replacement: string | null
}

// B signs possession, H signs digest. The replacement operation bearer is still required;
// neither the public attempt id nor a recorded result is a login or a signing capability.
export interface PromotionReview {
  id: string
  wallet: string
  cosigner: string
  sponsor: string
  b: Pick<RecoveryKey, 'id' | 'publicKey' | 'address'>
  h: Pick<RecoveryKey, 'id' | 'publicKey' | 'address'>
  originalTransactionHash: `0x${string}`
  epoch: number
  intentNonce: `0x${string}`
  originalValidAfter: number
  originalFinalizedAt: string // Unix seconds from the finalized inclusion block
  recoveryPeriodSeconds?: number
  limitedExpiry: string // Unix seconds, never a grant of authority
  limitedCapUnits: string
  fee: { gas: string; maxFeePerGas: string; maxPriorityFeePerGas: string }
  token: string
  validAfter: number
  validBefore: number
  unsignedTransaction: `0x${string}`
  currentConfig: `0x${string}`
  nextConfig: `0x${string}`
  digest: `0x${string}`
  possession: `0x${string}`
}

export type PromotionStatus =
  | { phase: 'none' }
  | { phase: 'review'; review: PromotionReview }
  | { phase: 'pending' | 'uncertain' | 'recorded' | 'expired' | 'reverted'; id: string }

export type RecoveryRouteOutputs = {
  'promotion-open': PromotionReview
  'promotion-status': PromotionStatus
  'promotion-approve': { phase: 'pending'; id: string }
  enroll: { operation: string; locator: string }
  start: { operation: string }
  status: RecoveryStatus

  // Only purpose-bound H/B requests repeat the committed same-origin terms. On resumption
  // display these terms (or compare with prepare); never pair a cached review with another step.
  begin: RecoveryRequest & { review?: RecoveryReview }
  finish: RecoveryStatus
  prepare: RecoveryReview
  approve: RecoveryStatus
  'verify-inbox': { received: true }
  veto: { received: true }
}
