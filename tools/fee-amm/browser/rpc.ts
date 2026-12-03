import assert from 'node:assert/strict'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  createPublicClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { p } from '../../../chain/fee-amm/fixture.test-support.ts'
import { planner } from '../../../server/admin/amm-chain.ts'
import { finality } from '../../../server/admin/amm-finality.ts'
import { feeOperations } from '../../../server/admin/amm-service.ts'
import type { Journal } from '../../../server/admin/amm-journal.ts'
import { rawNetwork } from '../../../server/submission/broadcast.ts'
import { system } from '../../../shared/runtime/index.ts'

export const pin = { ...p, codeHash: keccak256('0x00') }
const manager = getAddress(Addresses.feeManager)
const registry = parseAbi(['function isImplicitlyApproved(address) view returns (bool)'])
const managerAbi = [...Abis.feeAmm, ...Abis.feeManager]
const initial = {
  user: 20_000n,
  validator: 5_000_000n,
  shares: 9_000n,
  supply: 10_000n,
  treasuryUser: 0n,
  treasuryValidator: 1_000_000n,
  nonce: 1,
}
type Ledger = typeof initial
const start = pin.anchor + 1n
const blockHash = (height: bigint) => toHex(height, { size: 32 })
const word = (value: bigint) => toHex(value, { size: 32 })

function trade(data: Hex) {
  const { functionName, args } = decodeFunctionData({ abi: Abis.feeAmm, data })
  assert.ok(functionName === 'mint' || functionName === 'rebalanceSwap')
  assert.deepEqual(args, [pin.token, pin.validatorToken, 10_000n, pin.treasury])
  const mint = functionName === 'mint'
  return {
    mint,
    spend: mint ? 10_000n : 9_990n,
    shares: mint ? 5_000n : 0n,
    out: mint ? 0n : 10_000n,
  }
}

function receipt(hash: Hex, height: bigint, t: ReturnType<typeof trade>) {
  const base = {
    blockNumber: toHex(height),
    blockHash: blockHash(height),
    transactionIndex: '0x0',
    transactionHash: hash,
  }
  const logs: object[] = []

  function log(address: Address, topics: readonly unknown[], data: Hex) {
    logs.push({ ...base, address, topics, data, removed: false, logIndex: toHex(logs.length) })
  }

  function transfer(token: Address, from: Address, to: Address, units: bigint) {
    log(
      token,
      encodeEventTopics({ abi: Abis.tip20, eventName: 'Transfer', args: { from, to } }),
      word(units),
    )
  }

  transfer(pin.validatorToken, pin.treasury, manager, t.spend)
  transfer(pin.validatorToken, pin.treasury, manager, 1n)
  const pair = { userToken: pin.token, validatorToken: pin.validatorToken }

  if (t.mint) {
    log(
      manager,
      encodeEventTopics({
        abi: Abis.feeAmm,
        eventName: 'Mint',
        args: { ...pair, to: pin.treasury },
      }),
      encodeAbiParameters(parseAbiParameters('address,uint256,uint256'), [
        pin.treasury,
        t.spend,
        t.shares,
      ]),
    )
  } else {
    transfer(pin.token, manager, pin.treasury, t.out)
    log(
      manager,
      encodeEventTopics({
        abi: Abis.feeAmm,
        eventName: 'RebalanceSwap',
        args: { ...pair, swapper: pin.treasury },
      }),
      encodeAbiParameters(parseAbiParameters('uint256,uint256'), [t.spend, t.out]),
    )
  }

  return { ...base, from: pin.treasury, feeToken: pin.validatorToken, status: '0x1', logs }
}

function contract(to: Address, data: Hex, at: Ledger, wrongRoute: boolean) {
  const abi: Abi =
    to === manager
      ? managerAbi
      : to === getAddress(Addresses.addressRegistry)
        ? registry
        : to === getAddress(Addresses.tip403Registry)
          ? Abis.tip403Registry
          : Abis.tip20
  const { functionName, args } = decodeFunctionData({ abi, data })
  const result = () => {
    switch (functionName) {
      case 'getPoolId':
      case 'getPool':
        assert.deepEqual(args, [pin.token, pin.validatorToken])
        return functionName === 'getPoolId'
          ? pin.poolId
          : { reserveUserToken: at.user, reserveValidatorToken: at.validator }
      case 'liquidityBalances':
        assert.deepEqual(args, [pin.poolId, pin.treasury])
        return at.shares
      case 'totalSupply':
        assert.deepEqual(args, [pin.poolId])
        return at.supply
      case 'balanceOf':
        assert.deepEqual(args, [pin.treasury])
        assert.ok(to === pin.token || to === pin.validatorToken)
        return to === pin.token ? at.treasuryUser : at.treasuryValidator
      case 'validatorTokens':
        return wrongRoute ? pin.token : pin.validatorToken
      case 'quoteToken':
        return pin.validatorToken
      case 'isImplicitlyApproved':
        return args?.[0] === manager
      case 'validateReceivePolicy':
        return [true, 0]
      case 'allowance':
        return 0n
      case 'paused':
        return false
      case 'M':
        return 997n
      case 'N':
        return 998n
      case 'SCALE':
        return 1000n
      default:
        throw Error('Unexpected fixture contract read')
    }
  }
  return encodeFunctionResult({ abi, functionName, result: result() })
}

/** No socket or fallback provider. Decode the bytes at the actual send RPC, not at preview. */
export function syntheticRpc() {
  const history = [{ ...initial }]
  const receipts = new Map<Hex, ReturnType<typeof receipt>>()
  const epoch = Math.floor(Date.now() / 1000)
  let finalized = start,
    sends = 0
  const faults = { wrongRoute: false, stale: false }
  const ledger = (height: bigint) => {
    const at = history[Number(height - start)]
    assert.ok(at, 'Unknown fixture height')
    return at
  }

  function send(bytes: `0x76${string}`) {
    sends++
    const tx = TxEnvelopeTempo.deserialize(bytes)
    const at = ledger(finalized),
      hash = keccak256(bytes)
    assert.ok(sends <= 2 && !receipts.has(hash) && history.length === sends)
    assert.equal(tx.nonce ?? 0n, BigInt(at.nonce))
    assert.equal(tx.calls.length, 1)
    const call = tx.calls[0]!
    assert.equal(getAddress(call.to!), manager)
    const t = trade(call.data!)
    history.push({
      user: at.user - t.out,
      validator: at.validator + t.spend,
      shares: at.shares + t.shares,
      supply: at.supply + t.shares,
      treasuryUser: at.treasuryUser + t.out,
      treasuryValidator: at.treasuryValidator - t.spend - 1n,
      nonce: at.nonce + 1,
    })
    const included = receipt(hash, finalized + 1n, t)
    receipts.set(hash, included)
    return included
  }

  function request(method: string, [a, b]: unknown[]) {
    switch (method) {
      case 'eth_chainId':
        return toHex(pin.chainId)
      case 'eth_getBlockByNumber': {
        const height = a === 'finalized' ? finalized : BigInt(String(a))

        if (height === pin.anchor) return { number: a, hash: pin.anchorHash }

        ledger(height)
        return {
          number: toHex(height),
          hash: blockHash(height),
          miner: pin.token,
          timestamp: toHex(epoch + Number(height - start) - (faults.stale ? 300 : 0)),
          baseFeePerGas: toHex(1_000_000),
          transactions: [...receipts.values()]
            .filter((r) => BigInt(r.blockNumber) === height)
            .map((r) => r.transactionHash),
        }
      }
      case 'eth_getCode':
        assert.equal(getAddress(String(a)), manager)
        return '0x00'
      case 'eth_getTransactionCount':
        assert.equal(getAddress(String(a)), pin.treasury)
        return toHex(b === 'pending' ? history.at(-1)!.nonce : ledger(BigInt(String(b))).nonce)
      case 'eth_maxPriorityFeePerGas':
        return '0x1'
      case 'eth_estimateGas':
      case 'eth_call': {
        const at = ledger(BigInt(String(b)))
        const tx = a as { to: Address; data: Hex; calls?: { to: Address; data: Hex }[] }

        if (tx.calls) {
          assert.equal(tx.calls.length, 1)
          const call = tx.calls[0]!
          assert.equal(getAddress(call.to), manager)
          const t = trade(call.data)
          return method === 'eth_estimateGas' ? toHex(300_000) : word(t.mint ? t.shares : t.spend)
        }

        assert.equal(method, 'eth_call')
        return contract(getAddress(tx.to), tx.data, at, faults.wrongRoute)
      }
      case 'eth_getTransactionReceipt':
        return receipts.get(a as Hex) ?? null
      case 'eth_getTransactionByHash':
        return receipts.has(a as Hex) ? { hash: a } : null
      case 'eth_sendRawTransactionSync':
        return send(a as `0x76${string}`)
      default:
        throw Error('Unexpected RPC method')
    }
  }

  const client = createPublicClient({
    chain: tempoModerato,
    cacheTime: 0,
    transport: http('http://127.0.0.1:1', {
      retryCount: 0,
      fetchFn: async (_url, init) => {
        const { id, method, params } = JSON.parse(String(init?.body))
        return Response.json({ jsonrpc: '2.0', id, result: request(method, params ?? []) })
      },
    }),
  })
  const network = rawNetwork(client, pin.chainId)
  return {
    faults,
    observed: () => ({ ...history.at(-1)!, sends }),
    finalize() {
      assert.equal(start + BigInt(receipts.size), finalized + 1n)
      finalized++
      return finalized
    },
    operations: (journal: Journal | null) =>
      feeOperations(
        pin,
        journal,
        {
          ...planner(client, pin, system.clock),
          network,
          final: (terms, hash) =>
            finality(client, pin, terms, hash, network.lookup, system.clock),
        },
        () => system.clock.now() / 1000,
      ),
  }
}
