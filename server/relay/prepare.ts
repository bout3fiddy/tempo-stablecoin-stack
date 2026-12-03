import {
  encodeFunctionData,
  isAddress,
  isAddressEqual,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { Addresses } from 'viem/tempo'
import type { FeePayment } from '../../shared/protocol/fee-payment.ts'
import { operationRef } from '../../shared/protocol/reference.ts'
import { feeCeiling } from '../submission/fees.ts'
import {
  MAX_BANK_CENTS,
  centsToUnits,
  tokenUnits,
  wholeCents,
  type FeeUnits,
  type TokenUnits,
} from '../../shared/units.ts'

export function requirePolicy(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}

/** A deliberate refusal by the sponsor's own limits. Nothing was signed or reserved. */
export class SponsorRefusal extends Error {}

/** The reviewed receiver is not confirmed to receive directly. No fee payer changes this. */
export class UnsafeRoute extends Error {}

/**
 * demoUSD's transfer policy refuses this wallet as a sender: its recovery request is pending
 * (chain/recovery/outflow.ts). The transfer would revert after the fee was paid; no payer helps.
 */
export class BlockedSender extends Error {}

function refuseSponsor(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new SponsorRefusal(reason)
}

export function requireRoute(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new UnsafeRoute(reason)
}

export type Operation = {
  id: string
  generation: number
  owner: Address
  units: TokenUnits
} & ({ kind: 'transfer'; recipient: Address; memo?: Hex } | { kind: 'redemption'; ref: Hex })

export interface Policy {
  chainId: number
  token: Address
  controller: Address
  nonceKey: bigint
  minSigningSeconds: number
  quoteSeconds: number
  gasLimit: bigint
  feePerGasLimit: bigint
  priorityLimit: bigint
  perOperation: FeeUnits
  perWalletDay: FeeUnits
  rpId: string
  origin: string
}

export interface Routing {
  blockNumber: bigint
  blockHash: Hex
  receiver: Address
  authorized: boolean
  blockedReason: number
}

export interface Quote {
  routing: Routing
  observedAt: number // Unix seconds at the source block, not time of cache read.
  nonce: number
  gas: bigint
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
}

const abi = parseAbi([
  'function transfer(address,uint256) returns (bool)',
  'function transferWithMemo(address,uint256,bytes32)',
  'function approve(address,uint256) returns (bool)',
  'function redeem(bytes32,uint256)',
])

function address(value: Address) {
  return isAddress(value) && value.toLowerCase() !== zeroAddress
}

export function checkConfig(p: Policy) {
  requirePolicy(Number.isSafeInteger(p.chainId), 'Invalid chain')
  requirePolicy(p.chainId > 0, 'Invalid chain')
  requirePolicy(address(p.token), 'Invalid deployment')
  requirePolicy(address(p.controller), 'Invalid deployment')
  requirePolicy(p.nonceKey > 0n, 'Use a sequential lane')
  requirePolicy(p.nonceKey < (1n << 192n) - 1n, 'Use a sequential lane')
  requirePolicy(p.rpId, 'Missing passkey configuration')
  requirePolicy(p.origin, 'Missing passkey configuration')
  requirePolicy(Number.isInteger(p.quoteSeconds), 'Invalid quote lifetime')
  requirePolicy(p.quoteSeconds > 0, 'Invalid quote lifetime')
  requirePolicy(p.quoteSeconds <= 300, 'Invalid quote lifetime')
  requirePolicy(Number.isSafeInteger(p.minSigningSeconds), 'Invalid minimum signing window')
  requirePolicy(p.minSigningSeconds > 0, 'Invalid minimum signing window')
  requirePolicy(p.minSigningSeconds <= p.quoteSeconds, 'Invalid minimum signing window')
  requirePolicy(p.perWalletDay > 0n, 'Invalid budget')
  requirePolicy(p.perOperation > 0n, 'Invalid budget')
}

export function actionCalls(p: Policy, op: Operation) {
  requirePolicy(address(op.owner), 'Invalid operation')
  requirePolicy(op.units > 0n, 'Invalid operation')

  if (op.kind === 'transfer' && op.memo !== undefined) {
    requirePolicy(address(op.recipient), 'Invalid recipient')
    requirePolicy(/^0x[\da-f]{64}$/.test(op.memo), 'Invalid memo')
    const data = encodeFunctionData({
      abi,
      functionName: 'transferWithMemo',
      args: [op.recipient, op.units, op.memo],
    })
    return [{ to: p.token, data, value: 0n }]
  }

  if (op.kind === 'transfer') {
    requirePolicy(address(op.recipient), 'Invalid recipient')
    const data = encodeFunctionData({
      abi,
      functionName: 'transfer',
      args: [op.recipient, op.units],
    })
    return [{ to: p.token, data, value: 0n }]
  }

  requirePolicy(op.kind === 'redemption', 'Invalid reference')
  requirePolicy(
    op.ref === operationRef(p.chainId, p.controller, op.kind, op.id),
    'Invalid reference',
  )
  requirePolicy(wholeCents(tokenUnits(op.units)), 'Redemption must be whole cents up to $100')
  requirePolicy(
    op.units <= centsToUnits(MAX_BANK_CENTS),
    'Redemption must be whole cents up to $100',
  )
  const approval = encodeFunctionData({
    abi,
    functionName: 'approve',
    args: [p.controller, op.units],
  })
  const redeem = encodeFunctionData({ abi, functionName: 'redeem', args: [op.ref, op.units] })
  return [
    { to: p.token, data: approval, value: 0n },
    { to: p.controller, data: redeem, value: 0n },
  ]
}

/**
 * The sponsor's price for a market quote, whose max fee per gas is 2 × base fee + tip. While the
 * quoted block's base fee plus tip fits under the sponsor's per-gas cap, the cap bounds the
 * max fee: the transaction stays includable at this base fee and the sponsor never risks more.
 * Above that the market quote is kept unchanged, and `review` refuses sponsorship. Gas, priority,
 * the absolute demoUSD ceiling and the wallet's day budget stay separate limits.
 */
export function sponsorQuote(p: Policy, q: Quote): Quote {
  requirePolicy(q.maxPriorityFeePerGas >= 0n, 'Invalid fee quote')
  requirePolicy(q.maxFeePerGas >= q.maxPriorityFeePerGas, 'Invalid fee quote')
  const baseFeeAndTip = (q.maxFeePerGas + q.maxPriorityFeePerGas) / 2n

  if (q.maxFeePerGas <= p.feePerGasLimit || baseFeeAndTip > p.feePerGasLimit) return q

  const bounded = { ...q, maxFeePerGas: p.feePerGasLimit }
  requirePolicy(bounded.maxFeePerGas >= baseFeeAndTip, 'Unbounded sponsor price')
  requirePolicy(bounded.maxFeePerGas < q.maxFeePerGas, 'Unbounded sponsor price')
  return bounded
}

export function fresh(at: number, now: number, ttl: number) {
  requirePolicy(Number.isSafeInteger(at), 'Stale observation')
  requirePolicy(at > 0, 'Stale observation')
  requirePolicy(Number.isSafeInteger(now), 'Stale observation')
  requirePolicy(at <= now, 'Stale observation')
  requirePolicy(now - at < ttl, 'Stale observation')
}

function assertRouting(routing: Routing, receiver: Address) {
  requireRoute(routing.authorized === true, 'Unconfirmed delivery route')
  requireRoute(routing.blockedReason === 0, 'Unconfirmed delivery route')
  requireRoute(
    routing.receiver.toLowerCase() === receiver.toLowerCase(),
    'Unconfirmed delivery route',
  )
  requireRoute(routing.blockNumber >= 0n, 'Unconfirmed delivery route')
  requireRoute(/^0x[\da-f]{64}$/i.test(routing.blockHash), 'Unconfirmed delivery route')
}

export function review(
  p: Policy,
  op: Operation,
  q: Quote,
  now: number,
  payment: FeePayment = 'sponsor',
) {
  requirePolicy(Number.isSafeInteger(op.generation), 'Invalid generation')
  requirePolicy(op.generation >= 1, 'Invalid generation')
  requirePolicy(payment === 'sponsor' || payment === 'wallet', 'Invalid fee payment')
  const receiver = op.kind === 'transfer' ? op.recipient : p.controller

  // A wallet-paid fee is the owner's second debit to the fee manager: keep both unique.
  requireRoute(
    payment === 'sponsor' || !isAddressEqual(receiver, Addresses.feeManager),
    'the fee manager is not a payment recipient',
  )
  assertRouting(q.routing, receiver)
  fresh(q.observedAt, now, p.quoteSeconds)
  requirePolicy(Number.isSafeInteger(q.nonce), 'Invalid nonce')
  requirePolicy(q.nonce >= 0, 'Invalid nonce')
  requirePolicy(q.gas > 0n, 'Gas exceeds policy')
  requirePolicy(q.gas <= p.gasLimit, 'Gas exceeds policy')
  requirePolicy(q.maxFeePerGas > 0n, 'Fee exceeds policy')
  refuseSponsor(
    payment === 'wallet' || q.maxFeePerGas <= p.feePerGasLimit,
    'the network fee per gas is above the sponsor cap',
  )
  requirePolicy(q.maxPriorityFeePerGas >= 0n, 'Priority exceeds policy')
  requirePolicy(q.maxPriorityFeePerGas <= p.priorityLimit, 'Priority exceeds policy')
  requirePolicy(q.maxPriorityFeePerGas <= q.maxFeePerGas, 'Priority exceeds policy')

  const ceiling = feeCeiling(q.gas, q.maxFeePerGas)
  requirePolicy(ceiling <= p.perOperation, 'Operation budget exceeded')
  const transaction = {
    type: 'tempo' as const,
    chainId: p.chainId,
    calls: actionCalls(p, op),
    from: op.owner,
    nonce: q.nonce,
    nonceKey: p.nonceKey,
    gas: q.gas,
    maxFeePerGas: q.maxFeePerGas,
    maxPriorityFeePerGas: q.maxPriorityFeePerGas,
    validAfter: q.observedAt,
    validBefore: q.observedAt + p.quoteSeconds,

    // Sponsored: the sender signs a fee-payer placeholder. Wallet-paid: no fee payer at all,
    // and the sender's own signature covers the deployed demoUSD fee token.
    ...(payment === 'sponsor' && { feePayer: true as const }),
    feeToken: p.token,
  }
  return {
    id: op.id,
    generation: op.generation,
    receiver,
    routing: q.routing,
    status: 'prepared' as const,
    payment,
    ceiling,
    transaction,
  }
}

export type Review = ReturnType<typeof review>
