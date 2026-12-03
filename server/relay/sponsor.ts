import type { WalletAuthority } from './recovery-payment.ts'
import { concat, isAddressEqual, keccak256, stringToHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Transaction } from 'viem/tempo'
import { intentFormatVersion } from '../../shared/protocol/intent.ts'
import { signedAttempt, type Attempt, type Bound } from '../submission/outbox.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'
import { verifyHandoff, coSign } from './policy.ts'
import {
  actionCalls,
  checkConfig,
  fresh,
  requirePolicy,
  review,
  type Operation,
  type Policy,
  type Quote,
  type Review,
} from './prepare.ts'

export interface Prepared {
  formatVersion: typeof intentFormatVersion
  generation: number
  quote: Quote
  chainId: number
  nonceKey: bigint
  validBefore: number
  digest: Hex
}

interface Owned {
  operation: Operation
  prepared?: Prepared
  bound?: Bound
}

export interface Capacity {
  blockNumber: bigint
  blockHash: Hex
  observedAt: number
  sponsorUnits: FeeUnits
  routeCapacityUnits: FeeUnits // Conservative demousd input supported by validator-side reserves.
  issuerGasReady: boolean
  simulationPassed: boolean
}

export interface LockedBudget {
  day: number // UTC signing day floor(epoch seconds / 86400).
  walletUsed: FeeUnits // Actual settled + outstanding worst-case on this wallet/day.
  sponsorReserved: FeeUnits // Outstanding across *all* user wallets/days.
  settledThrough: bigint // Highest finalized block whose reservation was already released.
}

export interface RelayStore {

  // DB-clock sweep, lane + operation lock, supported format and unsigned/unbound only.
  expireUnsigned(limit: 20): Promise<number>
  load(owner: Address, id: string): Promise<Owned>
  prepare(op: Operation, proposed: Prepared): Promise<Prepared> // First immutable review wins.
  bind(
    op: Operation,
    prepared: Prepared,
    day: number,
    build: (budget: LockedBudget) => Promise<Attempt>,
  ): Promise<Bound> // Commit operation, attempt and reservation together or throw.
}

export interface RelayPorts<Context> {
  sessionOwner(ctx: Context): Promise<Address>
  store: RelayStore
  now(): number
  quote(
    op: Operation,
    calls: Review['transaction']['calls'],
    payer: Address,
    state?: WalletAuthority,
  ): Promise<Quote>
  preflight(
    r: Review,
    payer: Address,
    pinned?: Quote['routing'],
    state?: WalletAuthority,
  ): Promise<Capacity>
}

async function digest(r: Review, payer: Address) {
  const senderPayload = await Transaction.serialize(r.transaction)
  const binding = keccak256(
    stringToHex(
      JSON.stringify([
        r.id,
        r.generation,
        r.routing.blockHash,
        r.routing.blockNumber.toString(),
        r.receiver,
      ]),
    ),
  )
  return keccak256(
    concat([binding, payer, r.transaction.from, r.transaction.feeToken, senderPayload]),
  )
}

function checkCapacity(c: Capacity, reserve: FeeUnits, p: Policy, now: number) {
  fresh(c.observedAt, now, p.quoteSeconds)
  requirePolicy(c.simulationPassed === true, 'Simulation failed')
  requirePolicy(c.issuerGasReady === true, 'Issuer gas unavailable')
  requirePolicy(c.sponsorUnits >= reserve, 'Sponsor balance unavailable')
  requirePolicy(c.routeCapacityUnits >= reserve, 'Fee liquidity unavailable')
}

export function relayHandlers<Context>(p: Policy, sponsorKey: Hex, ports: RelayPorts<Context>) {
  checkConfig(p)
  const payer = privateKeyToAccount(sponsorKey)
  const { store, now } = ports

  async function owned(ctx: Context, id: string) {
    const owner = await ports.sessionOwner(ctx)
    const row = await store.load(owner, id)
    requirePolicy(
      row.operation.id === id && isAddressEqual(owner, row.operation.owner),
      'Operation not found',
    )
    return row
  }

  async function checked(op: Operation, prep: Prepared) {
    requirePolicy(prep.formatVersion === intentFormatVersion, 'Unsupported preparation format')
    const r = review(p, op, prep.quote, now())
    requirePolicy(
      prep.generation === op.generation &&
        prep.chainId === p.chainId &&
        prep.nonceKey === p.nonceKey &&
        prep.validBefore === r.transaction.validBefore &&
        (await digest(r, payer.address)).toLowerCase() === prep.digest.toLowerCase(),
      'Prepared terms changed',
    )
    return r
  }

  async function prepare(ctx: Context, id: string, generation: number) {
    const { operation: op, prepared, bound } = await owned(ctx, id)
    requirePolicy(generation === op.generation, 'Stale generation')
    requirePolicy(!bound, 'Attempt already bound')

    if (prepared) return checked(op, prepared)

    const quote = await ports.quote(op, actionCalls(p, op), payer.address)
    const r = review(p, op, quote, now())
    const c = await ports.preflight(r, payer.address, quote.routing)
    requirePolicy(
      c.blockNumber === quote.routing.blockNumber &&
        c.blockHash.toLowerCase() === quote.routing.blockHash.toLowerCase() &&
        c.observedAt === quote.observedAt,
      'Quote block changed',
    )
    checkCapacity(c, r.ceiling, p, now())
    return checked(
      op,
      await store.prepare(op, {
        formatVersion: intentFormatVersion,
        generation: op.generation,
        quote,
        digest: await digest(r, payer.address),
        chainId: p.chainId,
        nonceKey: p.nonceKey,
        validBefore: r.transaction.validBefore,
      }),
    )
  }

  async function signature(ctx: Context, id: string, generation: number, raw: Hex): Promise<Bound> {
    const { operation: op, prepared, bound } = await owned(ctx, id)

    requirePolicy(generation === op.generation, 'Stale generation')

    if (bound) {
      requirePolicy(bound.operationId === id && bound.generation === generation, 'Binding mismatch')
      return bound // Historical lookup only; no preparation, verification or new signature.
    }

    requirePolicy(prepared, 'Not prepared')
    const r = await checked(op, prepared)
    const verified = await verifyHandoff(raw, r, p)
    const c = await ports.preflight(r, payer.address)
    const day = Math.floor(now() / 86_400)
    return store.bind(op, prepared, day, async (locked) => {
      const time = now()
      fresh(prepared.quote.observedAt, time, p.quoteSeconds)
      requirePolicy(locked.day === day && Math.floor(time / 86_400) === day, 'Signing day changed')
      requirePolicy(locked.walletUsed >= 0n && locked.sponsorReserved >= 0n, 'Invalid ledger')
      requirePolicy(locked.walletUsed + r.ceiling <= p.perWalletDay, 'Daily budget exceeded')
      requirePolicy(
        locked.settledThrough >= 0n &&
          c.blockNumber >= locked.settledThrough &&
          c.blockNumber >= prepared.quote.routing.blockNumber,
        'Capacity snapshot predates settlement',
      )
      checkCapacity(c, feeUnits(locked.sponsorReserved + r.ceiling), p, time)
      requirePolicy(r.transaction.validBefore - time >= p.minSigningSeconds, 'Signing window short')
      const bytes = await coSign(payer, r, verified, p)
      return signedAttempt({
        kind: op.kind,
        operationId: id,
        generation,
        chainId: p.chainId,
        sender: op.owner,
        nonceKey: p.nonceKey,
        nonce: r.transaction.nonce,
        validBefore: r.transaction.validBefore,
        payer: payer.address,
        feeToken: p.token,
        ceiling: r.ceiling,
        bytes,
      })
    })
  }

  return { prepare, signature }
}
