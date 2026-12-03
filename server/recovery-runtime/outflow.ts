import { Signature } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { TransactionReceiptNotFoundError, type Address, type Hex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis } from 'viem/tempo'
import {
  outflowFeeUnits,
  outflowGone,
  outflowTerms,
  outflowTransaction,
  outflowView,
  outflowWindowSeconds,
  signedOutflow,
} from '../../chain/recovery/outflow.ts'
import { requireRecovery as check } from '../../chain/recovery/plan.ts'
import type { OutflowPorts } from '../recovery-service/outflow.ts'
import type { PrivateTransport } from './transport.ts'
import { chainSnapshot } from '../../chain/deploy/network.ts'
import { moderato } from './tempo.ts'

type Pins = Readonly<{ token: Address; cosigner: Address; feeToken: Address; generation: bigint }>

// C signs only a blocklist change it derives itself: the target from this generation's journal,
// the policy, nonce and signing window from the finalized chain, and the fee from the finalized
// base fee. A caller names only the wallet. C pays its own fee in the validator token, from a
// float the deployment keeps funded, so nothing here touches the sponsor or ledger.
export function outflowPorts(
  io: PrivateTransport,
  pins: Pins,
  sign: (digest: Hex, signal: AbortSignal) => Promise<Hex>,
  desired: (wallet: Address, signal: AbortSignal) => Promise<boolean>,
  fence: (signal: AbortSignal) => Promise<bigint>,
): OutflowPorts {
  check(pins.generation > 0n, 'Invalid outflow generation')
  check(new Set([pins.token, pins.cosigner, pins.feeToken]).size === 3, 'Outflow pins overlap')
  const chainPins = { token: pins.token, cosigner: pins.cosigner }

  async function feeState(
    client: ReturnType<typeof moderato>,
    view: { number: bigint; baseFee: bigint },
  ) {
    check(view.baseFee > 0n, 'Missing base fee')
    const [priority, balance] = await Promise.all([
      client.request({ method: 'eth_maxPriorityFeePerGas' }),
      client.readContract({
        address: pins.feeToken,
        abi: Abis.tip20,
        functionName: 'balanceOf',
        args: [pins.cosigner],
        blockNumber: view.number,
      }),
    ])
    const maxPriorityFeePerGas = BigInt(priority)
    const maxFeePerGas = 2n * view.baseFee + maxPriorityFeePerGas
    const unitCost = outflowFeeUnits(maxFeePerGas)
    return { balance, unitCost, maxFeePerGas, maxPriorityFeePerGas }
  }

  async function fee(
    client: ReturnType<typeof moderato>,
    view: { number: bigint; baseFee: bigint },
    target: boolean,
  ) {
    const state = await feeState(client, view)

    // Blocking a wallet requires >= 2x fee headroom (block + eventual unblock) so C never freezes
    // a wallet it cannot later release. Unblocking works down to 1x so recovery always releases.
    if (target) {
      check(state.balance >= 2n * state.unitCost, 'Outflow fee float below 2x headroom')
    } else {
      check(state.balance >= state.unitCost, 'Outflow fee float exhausted')
    }

    return {
      feeToken: pins.feeToken,
      maxFeePerGas: state.maxFeePerGas,
      maxPriorityFeePerGas: state.maxPriorityFeePerGas,
    }
  }

  async function headroom(signal: AbortSignal) {
    const client = moderato(io, signal)
    const head = await chainSnapshot(client, io.clock)
    check(head.baseFeePerGas !== null, 'Missing base fee')
    check(head.baseFeePerGas > 0n, 'Missing base fee')
    const state = await feeState(client, { number: head.number, baseFee: head.baseFeePerGas })
    return state.balance >= 2n * state.unitCost
  }

  async function signLane(wallet: Address, signal: AbortSignal) {
    const client = moderato(io, signal)
    const view = await outflowView(client, io.clock, chainPins, wallet)
    const target = await desired(wallet, signal)

    if (target === view.blocked) return null

    check(view.baseFeePerGas !== null, 'Missing base fee')
    check(view.baseFeePerGas > 0n, 'Missing base fee')
    const headSec = Number(view.timestamp)
    check(Number.isSafeInteger(headSec), 'Outflow timestamp out of range')
    check(headSec > 0, 'Outflow timestamp invalid')

    // Anchor validBefore strictly to finalized chain time so host clock skew across generations
    // cannot desynchronize restore trust delays.
    const validBefore = headSec + outflowWindowSeconds
    check(BigInt(validBefore) > view.timestamp, 'Outflow window already closed')
    const transaction = outflowTransaction({
      token: pins.token,
      wallet,
      blocklist: view.policy.blocklist,
      target,
      nonce: view.nonce,
      validBefore,
      fee: await fee(client, { number: view.number, baseFee: view.baseFeePerGas }, target),
    })
    check((await fence(signal)) === pins.generation, 'Stale outflow signer')
    signal.throwIfAborted()
    const payload = TxEnvelopeTempo.getSignPayload(transaction)
    const signature = Signature.fromHex(await sign(payload, signal))
    const bytes = signedOutflow(transaction, signature, pins.cosigner)
    const terms = outflowTerms(bytes, chainPins)
    check(terms.target === target, 'Outflow terms changed')
    check(terms.nonce === view.nonce, 'Outflow terms changed')
    check(terms.blocklist === view.policy.blocklist, 'Outflow blocklist changed')
    return bytes
  }

  return {
    async view(wallet, signal) {
      const view = await outflowView(moderato(io, signal), io.clock, chainPins, wallet)
      return { blocked: view.blocked, timestamp: view.timestamp }
    },
    headroom,
    sign: signLane,
    async broadcast(bytes, signal) {
      outflowTerms(bytes, chainPins)
      const client = moderato(io, signal)
      check((await client.getChainId()) === tempoModerato.id, 'Unexpected chain')
      return client.sendRawTransaction({ serializedTransaction: bytes as `0x76${string}` })
    },
    // Final only when the receipt's block is canonical at or below the finalized head.
    async receipt(hash, signal) {
      const client = moderato(io, signal)
      const r = await client.getTransactionReceipt({ hash }).catch((error: unknown) => {
        if (error instanceof TransactionReceiptNotFoundError) return null

        throw error
      })

      if (!r || (r.status !== 'success' && r.status !== 'reverted')) return null

      check(r.transactionHash === hash, 'Unexpected outflow receipt')
      const head = await chainSnapshot(client, io.clock)

      if (r.blockNumber > head.number) return { status: r.status, final: false }

      const block = await client.getBlock({ blockNumber: r.blockNumber })
      check(block.hash === r.blockHash, 'Outflow receipt is not canonical')
      return { status: r.status, final: true }
    },
    gone: (terms, signal) => outflowGone(moderato(io, signal), io.clock, pins.cosigner, terms),
  }
}
