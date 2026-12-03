import assert from 'node:assert/strict'
import { AccountConfig, SignatureEnvelope, Transaction, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  decodeFunctionData,
  isAddressEqual,
  keccak256,
  toHex,
  zeroHash,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Addresses, Selectors } from 'viem/tempo'
import { weekSeconds } from '../../chain/recovery/plan.ts'
import { system } from '../../shared/runtime/index.ts'
import type { PromotionReview } from '../../shared/protocol/recovery-service.ts'
import type { MatureSource } from './image-history.ts'
import { finalBlock } from './image-receipt.ts'

export function promotionChain(
  genesis: Hex,
  source: MatureSource,
  token: Address,
  sponsor: Address,
) {
  const { op, review } = source
  const wallet = op.wallet
  const b = op.keys.B!.address as Address
  const expiry = BigInt(review.validAfter + weekSeconds)
  const keyEvent = (eventName: 'KeyAuthorized' | 'KeyRevoked') => ({
    address: Addresses.accountKeychain as Address,
    topics: encodeEventTopics({
      abi: Abis.accountKeychain,
      eventName,
      args: { account: wallet, publicKey: b },
    }),
    data:
      eventName === 'KeyRevoked'
        ? ('0x' as Hex)
        : encodeAbiParameters([{ type: 'uint8' }, { type: 'uint64' }], [2, expiry]),
  })
  const original = finalBlock(
    source.bytes,
    genesis,
    wallet,
    token,
    sponsor,
    1n,
    keyEvent('KeyAuthorized'),
    source.finalizedAt,
  )
  const now = Math.floor(system.clock.now() / 1000)
  const empty = (n: number, hash: Hex, parent: Hex, time: number) => ({
    number: toHex(n),
    hash,
    parentHash: parent,
    timestamp: toHex(time),
    baseFeePerGas: '0x1',
    logsBloom: '0x' + '00'.repeat(256),
    transactions: [],
  })
  const start = empty(0, genesis, zeroHash, source.finalizedAt - 1)
  const head = empty(2, keccak256(original.block.hash), original.block.hash, now)
  const state = {
    review: null as PromotionReview | null,
    final: null as typeof original | null,
    sends: [] as Hex[],
    wrongDebit: false,
  }
  const word = (n: bigint) => toHex(n, { size: 32 })

  function read(call: { to: Address; data: Hex }, block: Hex) {
    const promoted = !!state.final && block === '0x3'

    if (isAddressEqual(call.to, token)) {
      const { functionName } = decodeFunctionData({ abi: Abis.tip20, data: call.data })

      if (functionName === 'balanceOf') return word(100000n)

      if (functionName === 'decimals') return word(6n)

      if (functionName === 'paused') return zeroHash

      assert.equal(functionName, 'currency')
      return encodeAbiParameters([{ type: 'string' }], ['USD'])
    }

    if (isAddressEqual(call.to, Addresses.tip20Factory)) return word(1n)

    if (isAddressEqual(call.to, Addresses.configurableAccount)) {
      const { args } = decodeFunctionData({ abi: Abis.configurableAccount, data: call.data })
      assert.ok(isAddressEqual(args![0] as Address, wallet))
      return promoted ? state.review!.nextConfig : review.nextConfig
    }

    if (isAddressEqual(call.to, Addresses.nonceManager)) return word(0n)

    if (isAddressEqual(call.to, Addresses.signatureVerifier)) {
      const { args, functionName } = decodeFunctionData({
        abi: Abis.signatureVerifier,
        data: call.data,
      })
      assert.equal(functionName, 'verifyConfigurableAccount')
      const [account, payload, bytes] = args as [Address, Hex, Hex]
      const sig = SignatureEnvelope.from(bytes)
      assert.ok(sig.type === 'configurable' && isAddressEqual(account, wallet) && !promoted)
      const r = state.review!
      assert.equal(AccountConfig.getSignPayload({ account, config: sig.config, payload }), r.digest)
      assert.equal(AccountConfig.getCommitment(sig.config), r.currentConfig)
      assert.equal(sig.signatures.length, 2)

      for (const s of sig.signatures) {
        const owner = s.type === 'webAuthn' ? op.keys.H!.address : review.cosigner
        assert.ok(
          SignatureEnvelope.verify(s, { address: owner as Address, payload: r.digest as Hex }),
        )
      }

      return word(1n)
    }

    assert.ok(isAddressEqual(call.to, Addresses.accountKeychain))
    const abi = Abis.accountKeychain
    const { functionName, args } = decodeFunctionData({ abi, data: call.data })
    assert.ok(isAddressEqual(args![0] as Address, wallet))

    if (functionName === 'isAdminKey') return zeroHash

    if (functionName === 'getKey' && isAddressEqual(args[1], wallet)) {
      return encodeFunctionResult({
        abi,
        functionName,
        result: {
          signatureType: 0,
          keyId: zeroAddress,
          expiry: 0n,
          enforceLimits: false,
          isRevoked: false,
        },
      })
    }

    assert.ok(isAddressEqual(args![1] as Address, b))

    if (functionName === 'getKey')
      return encodeFunctionResult({
        abi,
        functionName,
        result: { signatureType: 2, keyId: b, expiry, enforceLimits: true, isRevoked: promoted },
      })

    if (functionName === 'getAllowedCalls')
      return encodeFunctionResult({
        abi,
        functionName,
        result: [
          true,
          [
            {
              target: token,
              selectorRules: [{ selector: Selectors.tip20.transfer, recipients: [] }],
            },
          ],
        ],
      })

    if (functionName === 'getRemainingLimit') return word(BigInt(review.capUnits))

    assert.equal(functionName, 'getRemainingLimitWithPeriod')
    return encodeFunctionResult({ abi, functionName, result: [BigInt(review.capUnits), 0n] })
  }

  function rpc(method: string, args: unknown[]) {
    switch (method) {
      case 'eth_chainId':
        return '0xa5bf'
      case 'eth_getBlockByNumber': {
        const blocks = [start, original.block, head, ...(state.final ? [state.final.block] : [])]
        return args[0] === 'finalized' ? blocks.at(-1) : blocks[Number(args[0])]
      }
      case 'eth_getBlockTransactionCountByHash':
        return [original.block.hash, state.final?.block.hash].includes(args[0] as Hex)
          ? '0x1'
          : '0x0'
      case 'eth_getTransactionCount':
        return '0x2'
      case 'eth_maxPriorityFeePerGas':
        return '0x1'
      case 'eth_getLogs': {
        const filter = args[0] as { fromBlock: Hex; toBlock: Hex; topics: Hex[] }
        const log = original.receipt.logs[1]!
        return Number(filter.fromBlock) <= 1 &&
          Number(filter.toBlock) >= 1 &&
          filter.topics[0] === log.topics[0]
          ? [log]
          : []
      }
      case 'eth_getTransactionByHash':
        if (args[0] !== source.hash) return null

        return Transaction.toRpc({
          ...TxEnvelopeTempo.deserialize(source.bytes as TxEnvelopeTempo.Serialized),
          type: 'tempo',
          from: wallet,
          hash: source.hash,
          blockHash: original.block.hash,
          blockNumber: 1n,
          transactionIndex: 0,
        } as Transaction.Transaction)
      case 'eth_getTransactionReceipt': {
        if (args[0] === source.hash) return original.receipt

        if (!state.final || args[0] !== state.final.receipt.transactionHash) return null

        return state.wrongDebit
          ? { ...state.final.receipt, logs: state.final.receipt.logs.slice(1) }
          : state.final.receipt
      }
      case 'eth_call':
        return read(args[0] as { to: Address; data: Hex }, args[1] as Hex)
      case 'eth_sendRawTransaction': {
        assert.ok(state.sends.length < 3)
        const bytes = args[0] as Hex
        const tx = TxEnvelopeTempo.deserialize(bytes as TxEnvelopeTempo.Serialized)
        assert.ok(tx.nonceKey && tx.nonce === 0n && tx.calls.length === 2)
        state.sends.push(bytes)

        if (state.sends.length === 1) throw Error('Lost broadcast reply')

        return keccak256(bytes)
      }
      default:
        throw Error('Unexpected promotion RPC')
    }
  }

  return {
    state,
    rpc,
    expectedDigest: () => state.review?.digest as Hex | undefined,
    finalize(bytes: Hex) {
      state.final = finalBlock(bytes, head.hash, wallet, token, sponsor, 3n, keyEvent('KeyRevoked'))
    },
  }
}
