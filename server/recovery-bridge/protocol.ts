import { createHash } from 'node:crypto'
import { isAddress, zeroAddress, type Address, type Hex } from 'viem'
import { recoveryKey } from '../recovery-credential/operation.ts'
import type { Operation } from '../recovery-service/model.ts'
import type { ReviewPolicy } from './policy.ts'
import type { EnrollmentOrigin } from '../recovery-runtime/enrollment.ts'

export const site = 'https://demousd.example'
export const rpId = 'demousd.example'
export const bridgeHost = 'ledger-recovery.internal'
export const bridgePort = 9443
export const maxBytes = 98304
export const prefix = '/private/recovery/v1/'
export const actions = [
  'stage-inbox',
  'enrollment',
  'sponsor',
  'promotion-sponsor',
  'promotion-sealed',
  'owner-prepare',
  'owner-commit',
  'activate',
  'deliver',
  'sealed',
  'deployment',
  'policy',
] as const
export type Action = (typeof actions)[number]

export function requireBridge(value: unknown): asserts value {
  if (!value) throw new Error('Private recovery bridge unavailable')
}

export function fields(value: unknown, names: readonly string[], optional: readonly string[] = []) {
  requireBridge(value)
  requireBridge(typeof value === 'object')
  requireBridge(!Array.isArray(value))
  requireBridge(Object.keys(value).every((n) => names.includes(n) || optional.includes(n)))
  requireBridge(names.every((n) => Object.hasOwn(value, n)))
  return value as Record<string, unknown>
}

export function account(value: unknown): Address {
  requireBridge(typeof value === 'string')
  requireBridge(isAddress(value))
  requireBridge(value !== zeroAddress)
  return value.toLowerCase() as Address
}

export function data(value: unknown, min: number, max = min): Hex {
  requireBridge(typeof value === 'string')
  requireBridge(value.length >= 2 + 2 * min)
  requireBridge(value.length <= 2 + 2 * max)
  requireBridge(/^0x(?:[a-f0-9]{2})+$/i.test(value))
  return value.toLowerCase() as Hex
}

export function height(value: unknown) {
  requireBridge(typeof value === 'string')
  requireBridge(/^(0|[1-9]\d{0,18})$/.test(value))
  const n = BigInt(value)
  requireBridge(n <= 9223372036854775807n)
  return n
}

export function operation(value: unknown) {
  requireBridge(typeof value === 'string')
  requireBridge(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value))
  return value
}

export function key(value: unknown) {
  const k = fields(value, ['id', 'publicKey', 'counter', 'address', 'rpId'])
  requireBridge(typeof k.id === 'string')
  requireBridge(typeof k.counter === 'number')
  requireBridge(k.rpId === rpId)
  const result = recoveryKey(k.id, data(k.publicKey, 64), rpId, k.counter)
  requireBridge(result.address === k.address)
  return result
}

// Requests contain only lookup coordinates or owner approvals. No action accepts a fee digest,
// delivered flag, installation height, replacement credential or purported verification result.
export interface NoticeCommitment {
  id: string
  bridgeId: string
  wallet: Address
  inbox: string
  digest: string
}

export function inboxDigest(id: string, generation: string, token: string) {
  const scope = ['demoUSD/inbox-witness/v1', generation, operation(id), data(token, 32)]
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex')
}

export type PurposeEvidence = Pick<Operation, 'keys'> & {
  review: NonNullable<Operation['review']>
  possession: NonNullable<Operation['possession']>
}

export interface LedgerBridge {
  stageInbox(notice: NoticeCommitment, signal: AbortSignal): Promise<void>
  reviewPolicy(wallet: Address, signal: AbortSignal): Promise<ReviewPolicy>
  deployment(signal: AbortSignal): Promise<PublicPins>
  enrollment: EnrollmentOrigin
  sponsor(
    id: string,
    claimId: string | null,
    approval: Hex,
    evidence: unknown,
    signal: AbortSignal,
  ): Promise<Hex>
  promotionSponsor(
    id: string,
    claim: string,
    sender: Hex,
    evidence: unknown,
    signal: AbortSignal,
  ): Promise<Hex>
  promotionSealed(id: string, claim: string, digest: Hex, signal: AbortSignal): Promise<Hex | null>
  prepareOwner(hash: Hex, block: Hex, signal: AbortSignal): Promise<void>
  commitOwner(hash: Hex, block: Hex, signal: AbortSignal): Promise<Hex>
  sealed(id: string, claim: string | null, intent: Hex, signal: AbortSignal): Promise<Hex | null>
  deliver(hash: Hex, signal: AbortSignal): Promise<Hex | null>
  activate(hash: Hex, signal: AbortSignal): Promise<void>
}

export interface PublicPins {
  generation: string
  sponsor: Address
  token: Address
  cosigner: Address
  capUnits: string
  sessionSpki: string
}
