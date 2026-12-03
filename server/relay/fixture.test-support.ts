import { Address, P256, WebAuthnP256 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { generatePrivateKey } from 'viem/accounts'
import { concat, sha256, stringToHex, type Address as Wallet, type Hex } from 'viem'
import { intentFormatVersion } from '../../shared/protocol/intent.ts'
import type { AttemptKey, Decision, ReconciliationStore } from '../submission/reconcile.ts'
import type { Attempt, Bound } from '../submission/outbox.ts'
import { relayHandlers, type Prepared, type RelayStore } from './sponsor.ts'
import type { Operation, Policy, Review } from './prepare.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

export const policy: Policy = {
  chainId: 42431,
  token: '0x20c0000000000000000000000000000000000001',
  controller: '0x0000000000000000000000000000000000000123',
  nonceKey: 1n,
  minSigningSeconds: 10,
  quoteSeconds: 60,
  gasLimit: 100_000n,
  feePerGasLimit: 20_000_001n,
  priorityLimit: 100n,
  perOperation: feeUnits(3n),
  perWalletDay: feeUnits(3n),
  rpId: 'example.test',
  origin: 'https://example.test',
}
export const recipient = '0x0000000000000000000000000000000000000456'
export const redemptionId = 'fedcba98-7654-4321-8123-abcdef012345'
export const ref: Hex = '0xa97f9bcb8c7f28d2b7a5fa0600fe9fa73b2cff8c3ee60658b1c2a24d41e31318'
const userKey = P256.randomPrivateKey()
const publicKey = P256.getPublicKey({ privateKey: userKey })
export const owner = Address.fromPublicKey(publicKey)
export const sponsorKey = generatePrivateKey()

export function unsigned(r: Review): TxEnvelopeTempo.TxEnvelopeTempo {
  return {
    ...r.transaction,
    nonce: BigInt(r.transaction.nonce),
    feePayerSignature: null,
    feeToken: undefined,
  }
}

export function assertion(
  tx: TxEnvelopeTempo.TxEnvelopeTempo,
  opts: {
    key?: Hex
    rpId?: string
    origin?: string
    flag?: number
    padding?: Hex
    clientDataJSON?: string
  } = {},
) {
  const privateKey = opts.key ?? userKey
  const { metadata } = WebAuthnP256.getSignPayload({
    challenge: TxEnvelopeTempo.getSignPayload(tx),
    rpId: opts.rpId ?? policy.rpId,
    origin: opts.origin ?? policy.origin,
    flag: opts.flag ?? 5,
  })
  metadata.authenticatorData = concat([metadata.authenticatorData, opts.padding ?? '0x'])
  metadata.clientDataJSON = opts.clientDataJSON ?? metadata.clientDataJSON
  const payload = concat([metadata.authenticatorData, sha256(stringToHex(metadata.clientDataJSON))])
  return {
    type: 'webAuthn' as const,
    publicKey: P256.getPublicKey({ privateKey }),
    metadata,
    signature: P256.sign({ privateKey, payload, hash: true }),
  }
}

export function handoff(tx: TxEnvelopeTempo.TxEnvelopeTempo, sig = assertion(tx)) {
  return TxEnvelopeTempo.serialize(tx, { format: 'feePayer', sender: owner, signature: sig })
}

/** Test transaction boundary: serialize builders; publish writes only after build and commit. */
class TestStore implements RelayStore, ReconciliationStore {
  history = new Map<string, Attempt>()
  receipts = new Map<string, Extract<Decision, { state: 'terminal' }>>()
  async readAttempt(key: AttemptKey) {
    const a = this.history.get(key.hash.toLowerCase())

    if (!a || a.generation !== key.generation || a.operationId !== key.operationId) {
      throw new Error('Unknown attempt')
    }

    return a
  }
  async resolve(key: AttemptKey, decision: Decision) {
    const a = await this.readAttempt(key)

    if (this.attempts.get(a.operationId) !== a) return

    const previous = this.receipts.get(a.hash)

    if (decision.state === 'terminal') {
      if (previous) return

      if (a.kind !== 'mint') this.walletUsed -= decision.releaseUnits

      this.receipts.set(a.hash, decision)
      this.intents.delete(a.operationId)
      return
    }

    if (
      decision.state === 'retry-reverted'
        ? previous?.evidence.result !== 'reverted' ||
          previous.evidence.blockNumber > decision.proof.blockNumber
        : previous !== undefined
    ) {
      throw new Error('Incompatible retirement')
    }

    if (a.kind !== 'mint') this.walletUsed -= decision.releaseUnits

    this.attempts.delete(a.operationId)
    this.intents.delete(a.operationId)
    this.generations.set(a.operationId, decision.nextGeneration)
  }
  clock = { time: 1_800_000_000 }
  generations = new Map<string, number>()
  intents = new Map<string, Prepared>()
  attempts = new Map<string, Attempt>()
  walletUsed = 0n
  builds = 0
  rollback = false
  loseAck = false
  lock: Promise<void> = Promise.resolve()
  async load(_owner: Wallet, id: string) {
    const action =
      id === redemptionId
        ? ({ kind: 'redemption', ref } as const)
        : ({ kind: 'transfer', recipient } as const)
    const generation = this.generations.get(id) ?? 1
    const op: Operation = { id, generation, owner, units: tokenUnits(1_000_000n), ...action }
    const attempt = this.attempts.get(id)
    const prepared = this.intents.get(id)
    return {
      operation: op,
      ...(prepared && { prepared }),
      ...(attempt && {
        bound: {
          operationId: attempt.operationId,
          generation: attempt.generation,
          hash: attempt.hash,
          status: 'queued' as const,
        },
      }),
    }
  }
  expireUnsigned(limit: 20) {
    return this.locked(() => {
      let count = 0

      for (const [id, prep] of this.intents) {
        if (count === limit) break

        if (prep.formatVersion !== intentFormatVersion) continue

        if (this.attempts.has(id) || this.clock.time < prep.validBefore) continue

        this.intents.delete(id)
        this.generations.set(id, prep.generation + 1)
        count++
      }

      return count
    })
  }
  prepare(op: Operation, prep: Prepared) {
    return this.locked(() => {
      if ((this.generations.get(op.id) ?? 1) !== prep.generation)
        throw new Error('Stale generation')

      const first = this.intents.get(op.id)

      if (first) return first

      if ([...this.intents.values()].some((i) => i.nonceKey === prep.nonceKey)) {
        throw new Error('Signing lane occupied')
      }

      const sealed = structuredClone(prep)
      this.intents.set(op.id, sealed)
      return sealed
    })
  }
  bind(...[op, prep, day, build]: Parameters<RelayStore['bind']>): Promise<Bound> {
    return this.locked(async () => {
      const previous = (await this.load(owner, op.id)).bound

      if (op.generation !== (this.generations.get(op.id) ?? 1)) throw new Error('Stale generation')

      if (previous) return previous

      if (this.intents.get(op.id)?.digest !== prep.digest) throw new Error('Review changed')

      const a = await build({
        day,
        walletUsed: feeUnits(this.walletUsed),
        sponsorReserved: feeUnits(this.walletUsed),
        settledThrough: 1n,
      })
      this.builds++

      if (this.rollback || this.clock.time >= prep.validBefore) throw new Error('Rolled back')

      if (
        [...this.attempts.values()].some((x) => x.nonceKey === a.nonceKey && x.nonce === a.nonce)
      ) {
        throw new Error('Nonce conflict')
      }

      this.walletUsed += a.ceiling
      this.attempts.set(op.id, a)
      this.history.set(a.hash, a)

      if (this.loseAck) throw new Error('Lost commit acknowledgement')

      return {
        operationId: op.id,
        generation: a.generation,
        hash: a.hash,
        status: 'queued' as const,
      }
    })
  }
  private locked<T>(write: () => Promise<T> | T) {
    const commit = this.lock.then(write)
    this.lock = commit.then(
      () => {},
      () => {},
    )
    return commit
  }
}

export function fixture(p: Policy = policy, store = new TestStore()) {
  const clock = store.clock
  const q = {
    observedAt: clock.time,
    nonce: 4,
    gas: 100_000n,
    maxFeePerGas: 20_000_001n,
    maxPriorityFeePerGas: 100n,
  }
  const capacity = {
    blockNumber: 5n,
    blockHash: ref,
    observedAt: clock.time,
    simulationPassed: true,
    issuerGasReady: true,
    sponsorUnits: feeUnits(100n),
    routeCapacityUnits: feeUnits(100n),
  }
  const handlers = relayHandlers(p, sponsorKey, {
    sessionOwner: async (session: Wallet) => session,
    store,
    now: () => clock.time,
    quote: async (op) => ({
      ...q,
      routing: {
        receiver: op.kind === 'transfer' ? op.recipient : p.controller,
        blockNumber: capacity.blockNumber,
        blockHash: ref,
        authorized: true,
        blockedReason: 0,
      },
    }),
    preflight: async (_r, _payer, pinned) =>
      pinned ? { ...capacity, observedAt: q.observedAt } : capacity,
  })
  const signature = (ctx: Wallet, id: string, bytes: Hex, generation = 1) =>
    handlers.signature(ctx, id, generation, bytes)
  const prepare = (ctx: Wallet, id: string, generation = 1) => handlers.prepare(ctx, id, generation)
  return { prepare, signature, q, capacity, clock, store }
}
