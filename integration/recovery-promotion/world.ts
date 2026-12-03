// Historical RPC fixture. Keep the real HTTP transport, ABI codecs, Tempo formatters, signer and
// verifiers. Substitute only node I/O and time. Record distinct recovery and promotion heights.
import assert from 'node:assert/strict'
import { AccountConfig } from 'ox/tempo'
import {
  createPublicClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  http,
  isAddressEqual,
  toHex,
  zeroHash,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses, Selectors } from 'viem/tempo'
import { replacement, weekSeconds } from '../../chain/recovery/plan.ts'
import { preparePromotion, type PromotionIntent } from '../../chain/recovery/promotion.ts'

export type Fault =
  | 'none'
  | 'grant'
  | 'admin'
  | 'config'
  | 'primitive'
  | 'not revoked'
  | 'orphan'
  | 'reverted'
  | 'pending'
  | 'nonce'
  | 'anchor time'
  | 'missing revoke'

export function chainWorld(intent: PromotionIntent, sponsor: Address) {
  const plan = preparePromotion(intent)
  const account = intent.owners.a
  const key = intent.grant.b
  const recovery = 4n
  const height = recovery + 1_200_098n
  const state = {
    fault: 'none' as Fault,
    time: BigInt(intent.window.validAfter),
    hash: null as Hex | null,
  }
  const clock = { now: () => Number(state.time) * 1000 }
  const word = (n: bigint) => toHex(n, { size: 32 })
  const topic = (eventName: 'KeyAuthorized' | 'AdminKeyAuthorized' | 'KeyRevoked') =>
    encodeEventTopics({ abi: Abis.accountKeychain, eventName, args: { account, publicKey: key } })
  const log = (name: Parameters<typeof topic>[0], block: bigint) => ({
    address: Addresses.accountKeychain,
    topics: topic(name),
    data:
      name === 'KeyAuthorized'
        ? encodeAbiParameters([{ type: 'uint8' }, { type: 'uint64' }], [2, intent.original.expiry])
        : '0x',
    blockNumber: toHex(block),
    blockHash: word(block),
    transactionIndex: '0x0',
    logIndex: '0x0',
    transactionHash: name === 'KeyRevoked' ? state.hash : intent.original.transactionHash,
  })

  function read(call: { to: Address; data: Hex }, block: bigint) {
    assert.ok(block === recovery || block === height)
    const promoted = block === height && state.hash !== null

    if (isAddressEqual(call.to, Addresses.configurableAccount)) {
      const { args } = decodeFunctionData({ abi: Abis.configurableAccount, data: call.data })
      assert.deepEqual(args, [account])
      return block === height && state.fault === 'config'
        ? zeroHash
        : AccountConfig.getCommitment(promoted ? plan.nextConfig : plan.currentConfig)
    }

    if (isAddressEqual(call.to, Addresses.nonceManager)) {
      const { args } = decodeFunctionData({ abi: Abis.nonce, data: call.data })
      assert.deepEqual(args, [account, plan.transaction.nonceKey])
      return word(state.fault === 'nonce' ? 1n : 0n)
    }

    assert.ok(isAddressEqual(call.to, Addresses.accountKeychain))
    const abi = Abis.accountKeychain
    const { functionName, args } = decodeFunctionData({ abi, data: call.data })
    assert.equal(args?.[0], account)

    if (functionName === 'isAdminKey') {
      return word(block === height && args[1] === account && state.fault === 'primitive' ? 1n : 0n)
    }

    if (functionName === 'getKey' && args[1] === account) {
      return encodeFunctionResult({
        abi,
        functionName,
        result: {
          keyId: state.fault === 'grant' ? account : zeroAddress,
          expiry: 0n,
          signatureType: 2,
          isRevoked: false,
          enforceLimits: false,
        },
      })
    }

    assert.equal(args?.[1], key)

    if (functionName === 'getKey')
      return encodeFunctionResult({
        abi,
        functionName,
        result: {
          signatureType: 2,
          keyId: key,
          expiry: intent.original.expiry,
          enforceLimits: true,
          isRevoked: promoted && state.fault !== 'not revoked',
        },
      })

    if (functionName === 'getAllowedCalls')
      return encodeFunctionResult({
        abi,
        functionName,
        result: [
          true,
          [
            {
              target: intent.grant.token,
              selectorRules: [{ selector: Selectors.tip20.transfer, recipients: [] }],
            },
          ],
        ],
      })

    // Seeded fixture includes a completely spent B at the end of its issuance block.
    const remaining = BigInt(intent.currentEpoch) % (intent.grant.capUnits + 1n)

    if (functionName === 'getRemainingLimit') return word(remaining)

    assert.equal(functionName, 'getRemainingLimitWithPeriod')
    assert.equal(args?.[2], intent.grant.token)
    return encodeFunctionResult({ abi, functionName, result: [remaining, 0n] })
  }

  const client = createPublicClient({
    chain: tempoModerato,
    cacheTime: 0,
    transport: http('https://promotion.invalid', {
      retryCount: 0,
      fetchFn: async (_, init) => {
        const { id, method, params } = JSON.parse(String(init?.body))
        let result

        if (method === 'eth_chainId') result = toHex(tempoModerato.id)
        else if (method === 'eth_getBlockByNumber') {
          const n = params[0] === 'finalized' ? height : BigInt(params[0])
          assert.ok(n === height || n === recovery)
          const offset = state.fault === 'anchor time' ? 1n : 0n
          result = {
            number: toHex(n),
            transactions:
              n === recovery ? [intent.original.transactionHash] : state.hash ? [state.hash] : [],
            hash: word(n),
            timestamp: toHex(n === recovery ? intent.original.finalizedAt + offset : state.time),
          }
        } else if (method === 'eth_getTransactionReceipt') {
          const original = params[0] === intent.original.transactionHash
          assert.ok(original || params[0] === state.hash)
          const n = original ? recovery : height
          const wrong = !original && state.fault === 'orphan'
          result = {
            from: account,
            blockNumber: toHex(n),
            blockHash: wrong ? zeroHash : word(n),
            transactionHash: params[0],
            transactionIndex: '0x0',
            feePayer: sponsor,
            feeToken: intent.fee.feeToken,
            status: !original && state.fault === 'reverted' ? '0x0' : '0x1',
            logs: original || state.fault === 'missing revoke' ? [] : [log('KeyRevoked', height)],
          }

          if (!original && state.fault === 'pending') result = null
        } else if (method === 'eth_getTransactionByHash') {
          assert.equal(params[0], intent.original.transactionHash)

          // The signed original window. Without a frozen period it is the legacy week schedule.
          const legacyAfter = Number(intent.original.expiry) - weekSeconds
          const original = intent.replacementWindow ?? {
            validAfter: legacyAfter,
            validBefore: legacyAfter + 300,
          }
          const { validAfter, validBefore } = original
          const { calls } = replacement(intent.owners, intent.grant, original)
          result = {
            type: '0x76',
            from: account,
            hash: params[0],
            blockHash: word(recovery),
            blockNumber: toHex(recovery),
            calls: state.fault === 'admin' ? [calls[0]] : calls,
            validAfter: toHex(validAfter),
            validBefore: toHex(validBefore),
          }
        } else {
          assert.equal(method, 'eth_call')
          result = read(params[0], BigInt(params[1]))
        }

        return Response.json({ id, jsonrpc: '2.0', result })
      },
    }),
  })
  return { state, client, clock, height }
}
