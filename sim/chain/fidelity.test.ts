// Deterministic fidelity properties of the simulated Tempo chain (DST-01):
// unfinalized reorgs, dynamic baseFeePerGas spikes, stale secondary RPC reads,
// on-chain TIP-403 modifyPolicyBlacklist enforcement, and non-zero memo encoding in
// ReceivePolicyReceipt for held transferWithMemo calls.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { Secp256k1 } from 'ox'
import { ReceivePolicyReceipt, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  parseEventLogs,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { Abis, Addresses } from 'viem/tempo'
import { runs } from '../budget.ts'
import { simulatedChain, type SimulatedChain } from './chain.ts'
import { advance, manualClock, seeded, settle } from './harness.ts'
import type { Network } from './model.ts'

const startMs = 1_760_000_000_000
const chainId = 42431
const demousd = '0x20c0000000000000000000000000000000000001' as Address
const feeToken = '0x20c0000000000000000000000000000000000002' as Address
const controller = '0x00000000000000000000000000000000000000c0' as Address
const validator = '0x00000000000000000000000000000000000000v1'.replace('v', 'a') as Address

const keyHex = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`
const aliceKey = keyHex(0x11)
const bobKey = keyHex(0x22)
const adminKey = keyHex(0x33)
const alice = privateKeyToAddress(aliceKey)
const bob = privateKeyToAddress(bobKey)
const admin = privateKeyToAddress(adminKey)

function makeNetwork(): Network {
  return {
    chainId,
    policyAdmin: admin,
    controller: { address: controller, token: demousd, admin, issuer: admin },
    validators: [{ address: validator, token: feeToken }],
    tokens: [
      {
        address: demousd,
        name: 'demoUSD',
        symbol: 'demoUSD',
        currency: 'USD',
        decimals: 6,
        quoteToken: feeToken,
        supplyCap: 10_000_000_000n,
        transferPolicyId: 2n,
      },
      {
        address: feeToken,
        name: 'testUSD',
        symbol: 'testUSD',
        currency: 'USD',
        decimals: 6,
        quoteToken: feeToken,
        supplyCap: 10_000_000_000n,
        transferPolicyId: 1n,
      },
    ],
  }
}

function signTx(
  privateKey: Hex,
  fields: {
    to: Address
    data: Hex
    nonce: bigint
    nonceKey?: bigint
    maxFeePerGas?: bigint
    validBefore?: number
  },
): Hex {
  const envelope = TxEnvelopeTempo.from({
    chainId,
    nonceKey: fields.nonceKey ?? 1n,
    nonce: fields.nonce,
    gas: 1_000_000n,
    maxFeePerGas: fields.maxFeePerGas ?? 1_200_000_000n,
    maxPriorityFeePerGas: 1n,
    feeToken,
    validBefore: fields.validBefore,
    calls: [{ to: fields.to, data: fields.data }],
  })
  const signature = Secp256k1.sign({
    payload: TxEnvelopeTempo.getSignPayload(envelope),
    privateKey,
  })
  return TxEnvelopeTempo.serialize(envelope, {
    signature: { type: 'secp256k1', signature },
  }) as Hex
}

function openChain(
  seed: number,
  finalityLag = 3,
): { chain: SimulatedChain; clock: ReturnType<typeof manualClock> } {
  const clock = manualClock(startMs)
  const chain = simulatedChain({
    network: makeNetwork(),
    clock,
    random: seeded(seed),
    genesis: 10n,
    timing: { blockMs: 500, finalityLag },
    alloc: [
      { token: demousd, owner: alice, units: 50_000_000n },
      { token: feeToken, owner: alice, units: 50_000_000n },
      { token: feeToken, owner: admin, units: 50_000_000n },
    ],
  })
  return { chain, clock }
}

test('held transferWithMemo encodes the actual non-zero memo in ReceivePolicyReceipt', async () => {
  const memoArb = fc
    .uint8Array({ minLength: 32, maxLength: 32 })
    .map((b) => `0x${Buffer.from(b).toString('hex')}` as Hex)
    .filter((h) => h !== zeroHash)

  await fc.assert(
    fc.asyncProperty(fc.nat(0xffff), memoArb, async (seed, memo) => {
      const { chain, clock } = openChain(seed, 0)
      chain.hold(bob, true)
      await advance(chain, clock, 500)
      const data = encodeFunctionData({
        abi: Abis.tip20,
        functionName: 'transferWithMemo',
        args: [bob, 100_000n, memo],
      })
      const raw = signTx(aliceKey, { to: demousd, data, nonce: 0n })
      const hash = (await settle(
        chain,
        clock,
        chain.provider.request({ method: 'eth_sendRawTransaction', params: [raw] }) as Promise<Hex>,
      ))
      await advance(chain, clock, 1_000)
      const receipt = (await settle(
        chain,
        clock,
        chain.provider.request({
          method: 'eth_getTransactionReceipt',
          params: [hash],
        }) as Promise<{ status: Hex; logs: readonly unknown[] }>,
      ))
      assert.equal(receipt.status, '0x1')
      const blocked = parseEventLogs({
        abi: Abis.receivePolicyGuard,
        eventName: 'TransferBlocked',
        logs: receipt.logs as never,
      })
      assert.equal(blocked.length, 1)
      const decoded = ReceivePolicyReceipt.decode(blocked[0]!.args.receipt)
      assert.equal(decoded.memo.toLowerCase(), memo.toLowerCase())
      assert.equal(decoded.recipient.toLowerCase(), bob.toLowerCase())
    }),
    { seed: 0xd571, numRuns: runs(10, 40) },
  )
})

test('unfinalized reorg changes block hashes, preserves finality and re-includes txs', async () => {
  await fc.assert(
    fc.asyncProperty(fc.nat(0xffff), fc.integer({ min: 1, max: 3 }), async (seed, depth) => {
      const { chain, clock } = openChain(seed, 3)
      await advance(chain, clock, 2_000)
      const finalizedBefore = chain.inspect.finalized()
      const data = encodeFunctionData({
        abi: Abis.tip20,
        functionName: 'transfer',
        args: [bob, 50_000n],
      })
      const raw = signTx(aliceKey, { to: demousd, data, nonce: 0n })
      const hash = (await settle(
        chain,
        clock,
        chain.provider.request({ method: 'eth_sendRawTransaction', params: [raw] }) as Promise<Hex>,
      ))
      await advance(chain, clock, 500)
      const beforeBlock = chain.inspect.included(hash)!.block
      assert.ok(beforeBlock.number > finalizedBefore)
      const popped = chain.reorg(depth)
      assert.ok(popped >= 1)
      assert.ok(chain.inspect.finalized() >= finalizedBefore)
      await advance(chain, clock, 2_500)
      const afterBlock = chain.inspect.included(hash)!.block
      assert.notEqual(afterBlock.hash, beforeBlock.hash)
      assert.equal(chain.inspect.world().balance(demousd, bob), 50_000n)
    }),
    { seed: 0xd572, numRuns: runs(8, 30) },
  )
})

test('dynamic baseFee spikes defer low-fee txs and stale secondary reads lag safely', async () => {
  await fc.assert(
    fc.asyncProperty(fc.nat(0xffff), async (seed) => {
      const runOnce = async () => {
        const { chain, clock } = openChain(seed, 2)
        await advance(chain, clock, 1_500)
        chain.setBaseFee(2_000_000_000n)
        const data = encodeFunctionData({
          abi: Abis.tip20,
          functionName: 'transfer',
          args: [bob, 10_000n],
        })
        const raw = signTx(aliceKey, {
          to: demousd,
          data,
          nonce: 0n,
          maxFeePerGas: 2_500_000_000n,
        })
        const hash = (await settle(
          chain,
          clock,
          chain.provider.request({
            method: 'eth_sendRawTransaction',
            params: [raw],
          }) as Promise<Hex>,
        ))
        chain.setBaseFee(3_000_000_000n)
        await advance(chain, clock, 1_000)
        assert.equal(chain.inspect.included(hash), undefined)
        chain.setBaseFee(null)
        await advance(chain, clock, 1_000)
        assert.ok(chain.inspect.included(hash) !== undefined)

        // Enable stale secondary RPC reads and verify lag stays bounded within [genesis, latest].
        chain.harm({ staleRead: 1, staleLag: 2 })
        const seenHex = (await settle(
          chain,
          clock,
          chain.provider.request({ method: 'eth_blockNumber' }) as Promise<Hex>,
        ))
        const seen = BigInt(seenHex)
        assert.ok(seen >= chain.inspect.genesis)
        assert.ok(seen < chain.inspect.latest())
        return chain.digest()
      }

      const first = await runOnce()
      const second = await runOnce()
      assert.equal(second, first)
    }),
    { seed: 0xd573, numRuns: runs(6, 20) },
  )
})

test('on-chain TIP-403 modifyPolicyBlacklist blocks and unblocks across adopt', async () => {
  await fc.assert(
    fc.asyncProperty(fc.nat(0xffff), async (seed) => {
      const { chain, clock } = openChain(seed, 0)
      const pause = encodeFunctionData({
        abi: Abis.tip403Registry,
        functionName: 'modifyPolicyBlacklist',
        args: [2n, alice, true],
      })
      const unpause = encodeFunctionData({
        abi: Abis.tip403Registry,
        functionName: 'modifyPolicyBlacklist',
        args: [2n, alice, false],
      })
      const transfer = encodeFunctionData({
        abi: Abis.tip20,
        functionName: 'transfer',
        args: [bob, 20_000n],
      })

      await settle(
        chain,
        clock,
        chain.provider.request({
          method: 'eth_sendRawTransaction',
          params: [signTx(adminKey, { to: Addresses.tip403Registry, data: pause, nonce: 0n })],
        }),
      )
      await advance(chain, clock, 1_000)
      assert.ok(chain.inspect.world().blocked.has(alice.toLowerCase()))

      // While blocked on TIP-403, alice's transfer reverts with PolicyForbids.
      const blockedHash = (await settle(
        chain,
        clock,
        chain.provider.request({
          method: 'eth_sendRawTransaction',
          params: [signTx(aliceKey, { to: demousd, data: transfer, nonce: 0n })],
        }) as Promise<Hex>,
      ))
      await advance(chain, clock, 1_000)
      assert.equal(chain.inspect.included(blockedHash)?.status, 'reverted')
      assert.equal(chain.inspect.world().balance(demousd, bob), 0n)

      // Unblock via on-chain modifyPolicyBlacklist and confirm transfer now succeeds.
      await settle(
        chain,
        clock,
        chain.provider.request({
          method: 'eth_sendRawTransaction',
          params: [signTx(adminKey, { to: Addresses.tip403Registry, data: unpause, nonce: 1n })],
        }),
      )
      await advance(chain, clock, 1_000)
      assert.ok(!chain.inspect.world().blocked.has(alice.toLowerCase()))

      const okHash = (await settle(
        chain,
        clock,
        chain.provider.request({
          method: 'eth_sendRawTransaction',
          params: [signTx(aliceKey, { to: demousd, data: transfer, nonce: 1n })],
        }) as Promise<Hex>,
      ))
      await advance(chain, clock, 1_000)
      assert.equal(chain.inspect.included(okHash)?.status, 'success')
      assert.equal(chain.inspect.world().balance(demousd, bob), 20_000n)
    }),
    { seed: 0xd574, numRuns: runs(6, 20) },
  )
})
