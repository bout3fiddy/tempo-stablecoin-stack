// Simulated Moderato for the outflow lane: demoUSD bound to COMPOUND(blocklist, 1, 1), the
// blocklist administered by C, C's 2D nonce lanes and blocks mined at the fixture clock. It
// answers exactly the JSON-RPC the production outflow ports send (server/recovery-runtime/
// outflow.ts) through their private fetch transport. Only chain state is scripted.
import assert from 'node:assert/strict'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  concat,
  decodeFunctionData,
  encodeFunctionResult,
  isAddressEqual,
  keccak256,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'

export const outflowPolicy = { transfer: 9n, blocklist: 8n } as const

const maxBlocks = 4096

type State = { members: Set<string>; nonces: Map<string, bigint> }
type Block = { number: number; hash: Hex; timestamp: number; state: State }
type Landed = { hash: Hex; wallet: string; target: boolean; block: number }

export function outflowChain(
  pins: { token: Address; cosigner: Address; feeToken: Address },
  now: () => number,
) {
  const seconds = () => Math.floor(now() / 1000)
  const genesis: Block = {
    number: 0,
    hash: keccak256(toHex('outflow-genesis')),
    timestamp: seconds() - 1,
    state: { members: new Set(), nonces: new Map() },
  }
  const blocks: Block[] = [genesis]
  const pool = new Map<Hex, Hex>()
  const receipts = new Map<Hex, { block: number; status: '0x1' | '0x0' }>()
  const landed: Landed[] = []

  // hold: the mempool includes nothing. dropSends: a send is accepted and never pooled.
  // loseReply: the send pools but its reply is lost. lag: finality trails the tip by blocks.
  // revertNext: next mined tx reverts on-chain (consuming nonce without mutating membership).
  // cosignerBalance: C's validator-token fee float balance.
  const faults = {
    hold: false,
    dropSends: false,
    loseReply: false,
    lag: 0,
    revertNext: false,
    cosignerBalance: 10n ** 12n,
  }

  const tip = () => blocks.at(-1)!

  // Finality trails the tip by `lag` blocks but never moves back.
  let final = 0

  function finalized() {
    final = Math.max(final, blocks.length - 1 - faults.lag)
    return blocks[final]!
  }

  // Blocks at most 30 s apart up to the fixture clock, so a finalized head that trails the tip
  // stays within the services' 120-second freshness bound. A long jump catches up in 8 blocks.
  function mine() {
    const target = seconds()
    let next = Math.max(tip().timestamp + 30, target - 7 * 30)

    while (tip().timestamp < target) {
      mineAt(Math.min(next, target))
      next += 30
    }
  }

  // One block, including pooled lane transactions in nonce order unless held. Expired and
  // superseded transactions leave the pool; nothing else is ever included.
  function mineAt(timestamp: number) {
    assert.ok(blocks.length < maxBlocks, 'simulated outflow block limit')
    const number = blocks.length
    const state = { members: new Set(tip().state.members), nonces: new Map(tip().state.nonces) }

    // Deleting the current entry while iterating a Map is safe.
    for (const [hash, bytes] of pool) {
      if (faults.hold) break

      const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
      const lane = String(tx.nonceKey)
      const current = state.nonces.get(lane) ?? 0n
      const nonce = tx.nonce ?? 0n

      if (timestamp >= tx.validBefore! || nonce < current) {
        pool.delete(hash)
        continue
      }

      if (nonce > current) continue

      const call = decodeFunctionData({ abi: Abis.tip403Registry, data: tx.calls[0]!.data! })
      assert.equal(call.functionName, 'modifyPolicyBlacklist')
      const [policy, account, target] = call.args
      assert.equal(policy, outflowPolicy.blocklist)
      const wallet = account.toLowerCase()

      if (faults.revertNext) {
        faults.revertNext = false
        state.nonces.set(lane, current + 1n)
        receipts.set(hash, { block: number, status: '0x0' })
        pool.delete(hash)
        continue
      }

      if (target) state.members.add(wallet)
      else state.members.delete(wallet)

      state.nonces.set(lane, current + 1n)
      receipts.set(hash, { block: number, status: '0x1' })
      landed.push({ hash, wallet, target, block: number })
      pool.delete(hash)
    }

    const hash = keccak256(concat([genesis.hash, toHex(number, { size: 32 })]))
    blocks.push({ number, hash, timestamp, state })
  }

  function at(tag: unknown) {
    if (tag === 'finalized' || tag === 'safe') return finalized()

    if (tag === undefined || tag === 'latest' || tag === 'pending') return tip()

    const n = Number(tag)
    assert.ok(Number.isSafeInteger(n) && n >= 0 && n < blocks.length, 'unknown block ' + tag)
    return blocks[n]!
  }

  function block(b: Block) {
    return {
      number: toHex(b.number),
      hash: b.hash,
      parentHash: b.number === 0 ? genesis.hash : blocks[b.number - 1]!.hash,
      timestamp: toHex(b.timestamp),
      baseFeePerGas: '0x1',
      logsBloom: toHex(new Uint8Array(256)),
      transactions: [],
    }
  }

  function receipt(hash: Hex) {
    const entry = receipts.get(hash)

    if (entry === undefined) return null

    return {
      transactionHash: hash,
      blockHash: blocks[entry.block]!.hash,
      blockNumber: toHex(entry.block),
      transactionIndex: '0x0',
      status: entry.status,
      type: '0x76',
      from: pins.cosigner,
      to: Addresses.tip403Registry,
      logs: [],
      logsBloom: toHex(new Uint8Array(256)),
      gasUsed: '0x1',
      cumulativeGasUsed: '0x1',
      effectiveGasPrice: '0x1',
      contractAddress: null,
    }
  }

  function read(call: { to: Address; data: Hex }, tag: unknown) {
    const { state } = at(tag)

    if (isAddressEqual(call.to, pins.token)) {
      const { functionName } = decodeFunctionData({ abi: Abis.tip20, data: call.data })
      assert.equal(functionName, 'transferPolicyId')
      return encodeFunctionResult({
        abi: Abis.tip20,
        functionName,
        result: outflowPolicy.transfer,
      })
    }

    if (isAddressEqual(call.to, pins.feeToken)) {
      const { functionName, args } = decodeFunctionData({ abi: Abis.tip20, data: call.data })
      assert.ok(functionName === 'balanceOf' && isAddressEqual(args[0], pins.cosigner))
      return encodeFunctionResult({
        abi: Abis.tip20,
        functionName,
        result: faults.cosignerBalance,
      })
    }

    if (isAddressEqual(call.to, Addresses.nonceManager)) {
      const { functionName, args } = decodeFunctionData({ abi: Abis.nonce, data: call.data })
      assert.ok(functionName === 'getNonce' && isAddressEqual(args[0], pins.cosigner))
      const result = state.nonces.get(String(args[1])) ?? 0n
      return encodeFunctionResult({ abi: Abis.nonce, functionName, result })
    }

    assert.ok(isAddressEqual(call.to, Addresses.tip403Registry), 'unknown contract ' + call.to)
    return registry(call.data, state)
  }

  function registry(data: Hex, state: State) {
    const abi = Abis.tip403Registry
    const call = decodeFunctionData({ abi, data })

    if (call.functionName === 'policyData') {
      const [id] = call.args
      assert.ok(id === outflowPolicy.transfer || id === outflowPolicy.blocklist, 'unknown policy')
      const result =
        id === outflowPolicy.transfer
          ? ([2, zeroAddress] as const)
          : ([1, pins.cosigner] as const)
      return encodeFunctionResult({ abi, functionName: 'policyData', result })
    }

    if (call.functionName === 'compoundPolicyData') {
      assert.equal(call.args[0], outflowPolicy.transfer)
      const result = [outflowPolicy.blocklist, 1n, 1n] as const
      return encodeFunctionResult({ abi, functionName: 'compoundPolicyData', result })
    }

    assert.equal(call.functionName, 'isAuthorized')
    const [id, account] = call.args
    assert.equal(id, outflowPolicy.blocklist)
    const result = !state.members.has(account.toLowerCase())
    return encodeFunctionResult({ abi, functionName: 'isAuthorized', result })
  }

  // Only C's own envelopes: signed by C, self-paid, for this chain.
  function send(bytes: Hex) {
    const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
    assert.equal(tx.chainId, tempoModerato.id)
    assert.ok(tx.signature?.type === 'secp256k1' && !tx.feePayerSignature)
    const signer = Secp256k1.recoverAddress({
      payload: TxEnvelopeTempo.getSignPayload(tx),
      signature: tx.signature.signature,
    })
    assert.ok(isAddressEqual(signer, pins.cosigner), 'only C sends here')
    const hash = keccak256(bytes)

    if (!faults.dropSends) pool.set(hash, bytes)

    if (faults.loseReply) throw new Error('lost send reply')

    return hash
  }

  function rpc(method: string, params: unknown[]) {
    mine()

    switch (method) {
      case 'eth_chainId':
        return toHex(tempoModerato.id)
      case 'eth_getBlockByNumber':
        return block(at(params[0]))
      case 'eth_maxPriorityFeePerGas':
        return '0x1'
      case 'eth_call':
        return read(params[0] as { to: Address; data: Hex }, params[1])
      case 'eth_getTransactionReceipt':
        return receipt(params[0] as Hex)
      case 'eth_sendRawTransaction':
        return send(params[0] as Hex)
      default:
        throw new Error('unknown chain method: ' + method)
    }
  }

  async function fetch(_url: string, init: RequestInit) {
    const request = JSON.parse(String(init.body)) as { id: number; method: string; params: [] }

    try {
      const result = rpc(request.method, request.params)
      return Response.json({ jsonrpc: '2.0', id: request.id, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'error'
      return Response.json({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message } })
    }
  }

  return {
    fetch,
    faults,
    landed,
    pool,

    // The wallet's membership at the finalized head, after mining up to the fixture clock.
    blockedAtFinal(wallet: string) {
      mine()
      return finalized().state.members.has(wallet.toLowerCase())
    },
  }
}

export type OutflowChain = ReturnType<typeof outflowChain>
