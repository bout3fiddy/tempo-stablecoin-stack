import {
  BaseError,
  MethodNotFoundRpcError,
  isAddressEqual,
  keccak256,
  type Address,
  type Client,
  type Hex,
} from 'viem'
import { sendRawTransactionSync } from 'viem/actions'
import { Addresses, type Transaction } from 'viem/tempo'
import type { Attempt } from './outbox.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export interface FinalizedEvidence {
  chainId: number
  hash: Hex
  blockNumber: bigint
  blockHash: Hex
  result: 'success' | 'reverted'

  // Decoded payer -> FeeManager TIP-20 Transfer from *this canonical finalized receipt*.
  debit: {
    token: Address
    from: Address
    to: Address
    units: FeeUnits
    logIndex: number
  }
}

export interface Lease {
  token: string
  attempt: Attempt
  failures: number // Provisional consecutive failure, committed by claim before any RPC.
}

export type Outcome =
  | { state: 'submitted' | 'unknown'; retryDelaySeconds: number }
  | { state: 'stalled'; reason: string }
  | { state: 'terminal'; evidence: FinalizedEvidence; releaseUnits: FeeUnits }

export interface WorkerStore {
  due(limit: 20): Promise<readonly string[]>

  // Test the current generation, token, lease expiry and transaction expiry on the DB clock.
  maySend(lease: Lease): Promise<boolean>
  claim(id: string, maxFailures: number): Promise<Lease | null>
  finish(lease: Lease, result: Outcome): Promise<void>
}

export interface Network {
  chainId: number
  lookup(hash: Hex): Promise<'known' | 'absent'>

  // Caller checks the lease before the first send. Check again before any fallback.
  send(
    bytes: Hex,
    mayFallback: () => Promise<boolean>,
  ): Promise<Hex | Transaction.TransactionReceipt | null>
}

/** Use a direct pinned testnet transport, not a signing wallet or fee-payer relay. */
export function rawNetwork(client: Client, chainId: number): Network {
  check(client.chain?.id === chainId, 'Wrong client chain')
  check(client.chain?.testnet, 'Wrong client chain')

  return {
    chainId,
    async lookup(hash) {
      check(/^0x[\da-f]{64}$/i.test(hash), 'Invalid lookup hash')
      const opts = { retryCount: 0 }
      const liveChain = BigInt(await client.request({ method: 'eth_chainId' }, opts))
      check(liveChain === BigInt(chainId), 'RPC chain mismatch')

      const tx = await client.request({ method: 'eth_getTransactionByHash', params: [hash] }, opts)

      if (tx === null) return 'absent'

      check(tx.hash.toLowerCase() === hash.toLowerCase(), 'RPC hash mismatch')
      return 'known'
    },
    async send(bytes, mayFallback) {
      check(bytes.startsWith('0x76'), 'Invalid raw transaction envelope')

      try {
        return await sendRawTransactionSync(client, {
          serializedTransaction: bytes,
          timeout: 2_000,
          throwOnReceiptRevert: false,
        })
      } catch (error) {
        const unsupported =
          error instanceof BaseError &&
          error.walk((cause) => cause instanceof MethodNotFoundRpcError) instanceof
            MethodNotFoundRpcError

        if (!unsupported) throw error
      }

      if (!(await mayFallback())) return null

      return client.request(
        { method: 'eth_sendRawTransaction', params: [bytes] },
        { retryCount: 0 },
      )
    },
  }
}

function validEvidence(attempt: Attempt, evidence: FinalizedEvidence) {
  const debit = evidence.debit

  if (evidence.hash.toLowerCase() !== attempt.hash.toLowerCase()) return false

  if (evidence.chainId !== attempt.chainId) return false

  if (typeof evidence.blockNumber !== 'bigint' || evidence.blockNumber < 0n) return false

  if (!/^0x[0-9a-f]{64}$/i.test(evidence.blockHash)) return false

  if (!Number.isSafeInteger(debit.logIndex) || debit.logIndex < 0) return false

  if (!isAddressEqual(debit.from, attempt.payer)) return false

  if (!isAddressEqual(debit.to, Addresses.feeManager)) return false

  if (!isAddressEqual(debit.token, attempt.feeToken)) return false

  if (typeof debit.units !== 'bigint' || debit.units <= 0n || debit.units > attempt.ceiling) {
    return false
  }

  return evidence.result === 'success' || evidence.result === 'reverted'
}

export function settlement(attempt: Attempt, evidence: FinalizedEvidence): Outcome {
  check(attempt.ceiling > 0n, 'Attempt ceiling must be positive')

  if (!validEvidence(attempt, evidence)) {
    return { state: 'stalled', reason: 'Finalized evidence mismatch' }
  }

  const releaseUnits = feeUnits(attempt.ceiling - evidence.debit.units)
  check(releaseUnits >= 0n, 'Negative release units')
  return { state: 'terminal', evidence, releaseUnits }
}

const maxFailures = 10

// No clock port: expiry is decided on the database clock alone (claim and maySend). A host clock
// ahead of the chain must not stall an attempt the chain can still include.
export interface WorkerPorts {
  store: WorkerStore
  network: Network
  finalized(
    key: Pick<Attempt, 'operationId' | 'generation' | 'chainId' | 'hash'>,
    receiptHint?: Transaction.TransactionReceipt,
  ): Promise<FinalizedEvidence | null>

  /**
   * Optional pre-broadcast TIP-403 `isAuthorizedSender` re-check so paused wallets do not burn
   * sponsor gas on a doomed revert (TLA-4, OutflowPauseRecovery.tla).
   */
  senderAuthorized?(sender: Address): Promise<boolean>
}

function validLease(ports: WorkerPorts, lease: Lease) {
  const a = lease.attempt

  if (a.chainId !== ports.network.chainId) return false

  if (keccak256(a.bytes) !== a.hash.toLowerCase()) return false

  if (!Number.isInteger(lease.failures)) return false

  return lease.failures >= 1 && lease.failures <= maxFailures
}

function needsPauseCheck(a: Attempt, ports: WorkerPorts) {
  return a.kind !== 'mint' && !isAddressEqual(a.payer, a.sender) && !!ports.senderAuthorized
}

async function advance(ports: WorkerPorts, lease: Lease): Promise<Outcome> {
  const { network } = ports
  const a = lease.attempt

  if (!validLease(ports, lease)) return { state: 'stalled', reason: 'Outbox invariant failed' }

  const key = {
    operationId: a.operationId,
    generation: a.generation,
    chainId: a.chainId,
    hash: a.hash,
  }
  const progress = { state: 'submitted', retryDelaySeconds: 2 } as const

  try {
    const evidence = await ports.finalized(key)

    if (evidence !== null) return settlement(a, evidence)

    const known = await network.lookup(a.hash)

    if (known === 'known') return progress

    check(known === 'absent', 'Uncertain history')

    // Past validBefore on the database clock, maySend refuses and the next claim stalls it.
    const maySend = () => ports.store.maySend(lease)

    if (!(await maySend())) return { state: 'unknown', retryDelaySeconds: 1 }

    // Re-check TIP-403 authorization before sending so a paused wallet does not burn sponsor gas.
    if (needsPauseCheck(a, ports) && !(await ports.senderAuthorized!(a.sender))) {
      return { state: 'unknown', retryDelaySeconds: 5 }
    }

    const mayFallback = async () => {
      if (!(await maySend())) return false

      if (needsPauseCheck(a, ports)) return ports.senderAuthorized!(a.sender)

      return true
    }

    const sent = await network.send(a.bytes, mayFallback)

    if (sent === null) return { state: 'unknown', retryDelaySeconds: 1 }

    const hash = typeof sent === 'string' ? sent : sent.transactionHash

    if (hash.toLowerCase() !== a.hash.toLowerCase()) {
      return { state: 'stalled', reason: 'Broadcast hash mismatch' }
    }

    if (typeof sent !== 'string') {
      const confirmed = await ports.finalized(key, sent)

      if (confirmed) return settlement(a, confirmed)
    }

    return progress
  } catch {
    // Includes response loss. Never log RPC errors (they can contain the signed bytes).
    // Leave the reservation and attempt intact. Next lease must query this hash first.
  }

  if (lease.failures === maxFailures) return { state: 'stalled', reason: 'Reconciliation required' }

  return { state: 'unknown', retryDelaySeconds: Math.min(2 ** lease.failures, 60) }
}

/** One pass per signer. The SQL query itself must LIMIT 20; do not fetch an unbounded list. */
export async function broadcastDue(ports: WorkerPorts) {
  const ids = await ports.store.due(20)
  check(ids.length <= 20, 'Oversized outbox batch')

  for (const id of ids) await broadcastOne(ports, id)
}

/** One fenced, bounded unit of work. No signer and no uncommitted bytes are accessible here. */
export async function broadcastOne(ports: WorkerPorts, id: string) {
  check(id.length > 0, 'Missing attempt ID')
  const lease = await ports.store.claim(id, maxFailures)

  if (!lease) return

  const result = await advance(ports, lease)

  // Keep DB errors outside the RPC catch; a lost finish response cannot authorize another send.
  await ports.store.finish(lease, result)
}
