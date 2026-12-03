import assert from 'node:assert/strict'
import { Abis, Addresses, ReceivePolicyReceipt } from 'viem/tempo'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type Log,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { controllerAbi } from '../chain/protocol.ts'
import type { Client } from '../chain/deploy/network.ts'
import type { Deployment, Receipt } from '../server/main/ports.ts'
import type { LogSource } from '../server/workers/reconcile.ts'
import type { Network } from '../server/submission/broadcast.ts'
import type { RelayPorts } from '../server/relay/sponsor.ts'
import { feeUnits } from '../shared/units.ts'

export type FeeSamples = Record<
  'redemption' | 'transfer',
  {
    gas: bigint
    maxFeePerGas: bigint
    maxPriorityFeePerGas: bigint
    debit: bigint
  }
>

export function paymentChain(p: Deployment, samples?: FeeSamples) {
  let height = p.startBlock
  const balances = new Map<string, bigint>(),
    nonces = new Map<string, number>()
  const history: Receipt[] = []

  // Block timestamps in Unix seconds, recorded when a block is mined. `skewSeconds` moves the
  // timestamps of blocks mined from then on (a late inclusion), never the wall clock of others.
  const times = new Map<bigint, number>()
  const control = {
    outcome: 'direct' as 'direct' | 'held' | 'reverted',
    capacity: true,
    broadcasts: 0,
    skewSeconds: 0,
    advance(blocks: bigint) {
      assert.ok(blocks > 0n)
      height += blocks
    },
  }
  const blockHash = (n: bigint) => toHex(n, { size: 32 })
  const balance = (a: Address) => balances.get(a.toLowerCase()) ?? 0n
  const nonce = (a: Address) => nonces.get(a.toLowerCase()) ?? 0
  const sec = () => Math.floor(Date.now() / 1000)
  const checks: Pick<RelayPorts<unknown>, 'quote' | 'preflight'> = {
    async quote(op) {
      return {
        gas: samples?.[op.kind].gas ?? 100000n,
        maxFeePerGas: samples?.[op.kind].maxFeePerGas ?? 50000000n,
        maxPriorityFeePerGas: samples?.[op.kind].maxPriorityFeePerGas ?? 1n,
        observedAt: sec(),
        nonce: nonce(op.owner),
        routing: {
          receiver: op.kind === 'transfer' ? op.recipient : p.controller,
          blockHash: blockHash(height),
          blockNumber: height,
          authorized: true,
          blockedReason: 0,
        },
      }
    },
    async preflight(review, payer, pin) {
      return {
        blockNumber: height,
        blockHash: blockHash(height),
        observedAt: pin ? review.transaction.validAfter : sec(),
        issuerGasReady: true,
        simulationPassed:
          control.capacity && nonce(review.transaction.from) === review.transaction.nonce,
        routeCapacityUnits: feeUnits(100000n),
        sponsorUnits: feeUnits(balance(payer)),
      }
    },
  }
  const client = createPublicClient({
    chain: tempoModerato,
    cacheTime: 0,
    transport: custom({
      async request({ method, params = [] }) {
        if (method === 'eth_chainId') return toHex(p.chainId)

        if (method === 'eth_getBlockByNumber') {

          // A numbered read returns that block; a tag ('latest', 'finalized') the current head.
          const tag = params[0]
          const n = typeof tag === 'string' && tag.startsWith('0x') ? BigInt(tag) : height
          assert.ok(n <= height, 'Block beyond the fixture head')
          return {
            number: toHex(n),
            hash: blockHash(n),
            timestamp: toHex(times.get(n) ?? sec()),
            baseFeePerGas: '0xa',
            transactions: [],
          }
        }

        if (method === 'eth_maxPriorityFeePerGas') return '0x1'

        if (method === 'eth_estimateGas') return '0x20000'

        assert.equal(method, 'eth_call')
        const call = params[0].calls?.[0] ?? params[0]

        if (call.to.toLowerCase() === Addresses.nonceManager.toLowerCase())
          return toHex(nonce(p.issuer), { size: 32 })

        if (call.to.toLowerCase() === p.feeToken.toLowerCase()) return toHex(1000000, { size: 32 })

        assert.equal(call.to.toLowerCase(), p.controller.toLowerCase())
        return '0x'
      },
    }),
  }) as unknown as Client

  const word = (v: bigint) => encodeAbiParameters([{ type: 'uint256' }], [v])

  // One transaction in a new block: its log writer and token movements in log order.
  function block(seed: Hex) {
    const included = ++height
    const hash = keccak256(seed)
    const logs: Log[] = []
    times.set(included, sec() + control.skewSeconds)
    const log = (address: Address, topics: unknown, data: Hex) =>
      logs.push({
        address,
        topics: topics as Log['topics'],
        data,
        transactionHash: hash,
        blockNumber: included,
        blockHash: blockHash(included),
        transactionIndex: 0,
        logIndex: logs.length,
        removed: false,
      })

    function transfer(from: Address, to: Address, amount: bigint, asset = p.token) {
      log(
        asset,
        encodeEventTopics({ abi: Abis.tip20, eventName: 'Transfer', args: { from, to } }),
        word(amount),
      )

      if (asset.toLowerCase() !== p.token.toLowerCase()) return

      if (from !== zeroAddress) {
        assert.ok(balance(from) >= amount)
        balances.set(from.toLowerCase(), balance(from) - amount)
      }

      balances.set(to.toLowerCase(), balance(to) + amount)
    }

    return { included, hash, logs, log, transfer }
  }

  // A compatible external sender's own transaction (not through Demo Issuer's relay): each leg is a
  // TIP-20 transfer, optionally with a memo, of demoUSD or another asset. The sender pays its
  // own fee in demoUSD. A reverted receipt keeps only that fee debit.
  function external(
    sender: Address,
    legs: {
      to: Address
      amount: bigint
      memo?: Hex
      asset?: Address
      held?: boolean

      /** A memo log with no TIP-20 Transfer before it (an unpaired memo). */
      bare?: boolean
    }[],
    status: 'success' | 'reverted' = 'success',
  ) {
    const seed = keccak256(toHex(`external:${sender}:${history.length}:${height}`))
    const { included, hash, logs, log, transfer } = block(seed)

    for (const leg of status === 'success' ? legs : []) {
      const asset = leg.asset ?? p.token

      if (!leg.bare)
        transfer(sender, leg.held ? Addresses.receivePolicyGuard : leg.to, leg.amount, asset)

      if (leg.memo)
        log(
          asset,
          encodeEventTopics({
            abi: Abis.tip20,
            eventName: 'TransferWithMemo',
            args: { from: sender, to: leg.to, memo: leg.memo },
          }),
          word(leg.amount),
        )
    }

    transfer(sender, Addresses.feeManager, 1n)
    history.push({
      transactionHash: hash,
      blockNumber: included,
      blockHash: blockHash(included),
      transactionIndex: 0,
      status,
      from: sender,
      feeToken: p.token,
      feePayer: sender,
      logs,
    } as Receipt)
    return history.at(-1)!
  }

  // A sponsored wallet transaction, a wallet-paid one (the passkey sender pays its own demoUSD
  // fee, no fee payer signature) or the issuer's own transaction in the gas token.
  function mine(raw: Hex) {
    const tx = TxEnvelopeTempo.deserialize(raw as `0x76${string}`)
    const sponsored = !!tx.feePayerSignature
    const walletPaid = !sponsored && tx.feeToken?.toLowerCase() === p.token.toLowerCase()
    const sender = sponsored || walletPaid ? tx.from! : p.issuer
    const payer = sponsored ? p.sponsor : sender
    const token = sponsored || walletPaid ? p.token : p.feeToken
    assert.ok(sender, 'Recovered transaction sender')
    assert.equal(tx.feeToken?.toLowerCase(), token.toLowerCase())
    assert.equal(Number(tx.nonce), nonce(sender))
    const outcome = control.outcome
    const { included, hash, logs, log, transfer } = block(raw)

    if (outcome !== 'reverted') {
      const last = tx.calls.at(-1)!

      if (last.to?.toLowerCase() === p.controller.toLowerCase()) {
        const call = decodeFunctionData({ abi: controllerAbi, data: last.data! })

        if (call.functionName === 'mint') {
          const [ref, to, amount] = call.args
          transfer(zeroAddress, to, amount)
          log(
            p.token,
            encodeEventTopics({ abi: Abis.tip20, eventName: 'Mint', args: { to } }),
            word(amount),
          )
          log(
            p.token,
            encodeEventTopics({
              abi: Abis.tip20,
              eventName: 'TransferWithMemo',
              args: { from: zeroAddress, to, memo: ref },
            }),
            word(amount),
          )
          log(
            p.controller,
            encodeEventTopics({
              abi: controllerAbi,
              eventName: 'Minted',
              args: { ref, account: to },
            }),
            word(amount),
          )
        } else {
          assert.equal(call.functionName, 'redeem')
          const [ref, amount] = call.args
          transfer(sender, p.controller, amount)
          balances.set(p.controller.toLowerCase(), balance(p.controller) - amount)
          log(
            p.token,
            encodeEventTopics({ abi: Abis.tip20, eventName: 'Burn', args: { from: p.controller } }),
            word(amount),
          )
          log(
            p.controller,
            encodeEventTopics({
              abi: controllerAbi,
              eventName: 'Redeemed',
              args: { ref, account: sender },
            }),
            word(amount),
          )
        }
      } else {
        const call = decodeFunctionData({ abi: Abis.tip20, data: last.data! })
        assert.ok(call.functionName === 'transfer' || call.functionName === 'transferWithMemo')
        const [recipient, amount] = call.args
        transfer(sender, outcome === 'held' ? Addresses.receivePolicyGuard : recipient, amount)

        if (outcome === 'held') {
          const receipt = ReceivePolicyReceipt.encode({
            version: 1,
            token: p.token,
            recipient,
            originator: sender,
            recoveryAuthority: zeroAddress,
            blockedReason: 'receivePolicy',
            kind: 'transfer',
            memo: call.functionName === 'transferWithMemo' ? call.args[2] : zeroHash,
            blockedAt: BigInt(sec()),
            blockedNonce: 1n,
          })
          log(
            Addresses.receivePolicyGuard,
            encodeEventTopics({
              abi: Abis.receivePolicyGuard,
              eventName: 'TransferBlocked',
              args: { token: p.token, receiver: recipient, blockedNonce: 1n },
            }),
            encodeAbiParameters(
              [{ type: 'uint256' }, { type: 'uint8' }, { type: 'bytes' }],
              [amount, 1, receipt],
            ),
          )
        }

        // Recorded Moderato order: the Transfer (and any hold), then TransferWithMemo.
        if (call.functionName === 'transferWithMemo')
          log(
            p.token,
            encodeEventTopics({
              abi: Abis.tip20,
              eventName: 'TransferWithMemo',
              args: { from: sender, to: recipient, memo: call.args[2] },
            }),
            word(amount),
          )
      }
    }

    const debit = sponsored
      ? samples?.[tx.calls.length === 2 ? 'redemption' : 'transfer'].debit
      : 1n
    transfer(payer, Addresses.feeManager, debit ?? 1n, token)
    nonces.set(sender.toLowerCase(), nonce(sender) + 1)
    history.push({
      transactionHash: hash,
      blockNumber: included,
      blockHash: blockHash(included),
      transactionIndex: 0,
      status: outcome === 'reverted' ? 'reverted' : 'success',
      from: sender,
      feeToken: token,
      feePayer: payer,
      logs,
    } as Receipt)
    return history.at(-1)!
  }

  const source: LogSource = {
    chainId: async () => p.chainId,
    head: async () => height,
    blockHash: async (n) => blockHash(n),
    receipt: async (hash) => history.find((r) => r.transactionHash === hash) ?? null,
    logs: async (first, last) =>
      history
        .filter((r) => r.blockNumber >= first && r.blockNumber <= last)
        .flatMap((r) =>
          r.logs.filter(
            (l) => l.address.toLowerCase() === p.token.toLowerCase() || l.address === p.controller,
          ),
        ),
    count: async () => 1,
    transaction: async (hash) => history.find((r) => r.blockHash === hash)!.transactionHash,
  }
  const network: Network = {
    chainId: p.chainId,
    lookup: async (hash) => ((await source.receipt(hash)) ? 'known' : 'absent'),
    async send(raw) {
      control.broadcasts++
      return mine(raw)
    },
  }
  return {
    client,
    source,
    network,
    checks,
    balance,
    history,
    control,
    external,

    /** Genesis allocation: a balance with no receipt (the scanner never sees it). */
    fund(a: Address, units: bigint) {
      assert.ok(units > 0n)
      balances.set(a.toLowerCase(), balance(a) + units)
    },
    supply: () => [...balances.values()].reduce((sum, n) => sum + n, 0n),
  }
}
