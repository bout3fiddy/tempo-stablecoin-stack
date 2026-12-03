// Recorded Moderato transactions replay identically through the simulated chain
// (S4 "done when"): whatever else shares the block and however the
// submission is timed, the receipt and transaction answers equal the recorded ones except for
// block position. Recorded error and code answers are checked on the same chain.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { Transaction, TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData, keccak256, type Address, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { RpcFailure, simulatedChain } from './chain.ts'
import { advance, manualClock, seeded } from './harness.ts'
import { recorded, type Recorded } from './recorded.ts'
import {
  demousd,
  accounts,
  alloc,
  genesis,
  keys,
  network,
  pathUsd,
  pools,
  sign,
  userLane,
} from './workload.ts'

const owner = '0xa53a0e5e8483f6d87c0850fa401d50e5ef7eec64' as Address
const issuer = '0xd8216c8d03b6b119680a4ea68389dc0f4bd3da47' as Address
const sponsor = '0x2b50f5acbc958dc8d4637ff57cbb15e000125d97' as Address

// State just before each recorded block, as far as the transaction can observe it.
const before = {
  mint: { lane: { account: issuer, nonceKey: 2n, nonce: 5n } },
  transfer: { lane: { account: owner, nonceKey: 1n, nonce: 0n } },
  redemption: { lane: { account: owner, nonceKey: 1n, nonce: 3n } },
}

function raw(r: Recorded): Hex {
  const tx = Transaction.fromRpc(r.transaction as never) as unknown as object
  return TxEnvelopeTempo.serialize(TxEnvelopeTempo.from({ ...tx, type: 'tempo' } as never))
}

const positional = new Set([
  'blockHash',
  'blockNumber',
  'transactionIndex',
  'blockTimestamp',
  'cumulativeGasUsed',
])
const strip = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !positional.has(k)))
const logs = (receipt: Record<string, unknown>) => {
  const all = receipt.logs as Record<string, unknown>[]
  const base = Number(all[0]?.logIndex ?? 0)
  return all.map((l) => ({ ...strip(l), logIndex: Number(l.logIndex) - base }))
}

const arrangement = fc.record({
  kind: fc.constantFrom('mint' as const, 'transfer' as const, 'redemption' as const),
  seed: fc.integer(),
  lead: fc.integer({ min: 0, max: 8_000 }),
  delay: fc.integer({ min: 0, max: 3_000 }),
  sync: fc.boolean(),
  inclusionDelayMs: fc.integer({ min: 0, max: 1_500 }),
  others: fc.array(
    fc.record({
      from: fc.integer({ min: 0, max: 2 }),
      to: fc.integer({ min: 0, max: 2 }),
      units: fc.integer({ min: 1, max: 1_000_000 }),
      at: fc.integer({ min: 0, max: 3_000 }),
    }),
    { maxLength: 4 },
  ),
})

test('recorded Moderato receipts replay identically wherever they land', async () => {
  await fc.assert(
    fc.asyncProperty(arrangement, async (a) => {
      const r = recorded[a.kind]
      const bytes = raw(r)
      const hash = keccak256(bytes)
      assert.equal(hash, r.transaction.hash, 'the recorded envelope re-serializes exactly')

      const clock = manualClock(Number(r.block.timestampMillis) - a.lead)
      const chain = simulatedChain({
        network: { ...network, controller: { ...network.controller, issuer } },
        clock,
        random: seeded(a.seed),
        genesis,
        alloc: [
          ...alloc,
          { token: demousd, owner, units: 10_000_000n },
          { token: demousd, owner: sponsor, units: 1_000_000n },
          { token: pathUsd, owner: issuer, units: 1_000_000n },
        ],
        pools,
        nonces: [before[a.kind].lane],
        timing: {
          baseFeePerGas: BigInt(r.block.baseFeePerGas),
          inclusionDelayMs: a.inclusionDelayMs,
        },
      })
      const send = (bytes: Hex, sync = false) =>
        chain.provider
          .request({
            method: sync ? 'eth_sendRawTransactionSync' : 'eth_sendRawTransaction',
            params: sync ? [bytes, 2_000] : [bytes],
          })
          .catch(() => null)
      const answers: Promise<unknown>[] = []
      const validBefore = Math.floor(clock.now() / 1000) + 60
      const lanes = new Map<number, bigint>()
      const events = [
        ...a.others.map((o) => ({ at: o.at, other: o })),
        { at: a.delay, other: undefined },
      ].sort((x, y) => x.at - y.at)
      let elapsed = 0

      for (const { at, other } of events) {
        await advance(chain, clock, at - elapsed)
        elapsed = at

        if (!other) {
          answers.push(send(bytes, a.sync))
          continue
        }

        const nonce = lanes.get(other.from) ?? 0n
        lanes.set(other.from, nonce + 1n)
        const data = encodeFunctionData({
          abi: Abis.tip20,
          functionName: 'transfer',
          args: [accounts.holders[other.to]!, BigInt(other.units)],
        })
        const lane = { nonceKey: userLane, nonce }
        const key = keys.holders[other.from]!
        const tx = sign(key, [{ to: demousd, data }], lane, demousd, validBefore, keys.sponsor)
        answers.push(send(tx))
      }

      await advance(chain, clock, 6_000)
      await Promise.all(answers)

      const receipt = chain.answer('eth_getTransactionReceipt', [hash]) as Record<string, unknown>
      const tx = chain.answer('eth_getTransactionByHash', [hash]) as Record<string, unknown>
      assert.ok(receipt, 'the recorded transaction was included')
      assert.deepEqual(strip({ ...receipt, logs: [] }), strip({ ...r.receipt, logs: [] }))
      assert.deepEqual(logs(receipt), logs(r.receipt))
      assert.deepEqual(strip(tx), strip(r.transaction))

      // Recorded answers to the other probes a client makes.
      assert.equal(chain.answer('eth_getCode', [demousd, 'latest']), '0xef')
      assert.equal(chain.answer('eth_getTransactionCount', [issuer, 'latest']), '0x0')
      const unknown = `0x${'11'.repeat(32)}`
      assert.equal(chain.answer('eth_getTransactionReceipt', [unknown]), null)
      assert.equal(chain.answer('eth_getTransactionByHash', [unknown]), null)
      assert.equal(chain.answer('eth_getBlockTransactionCountByHash', [unknown]), null)
      assert.equal(chain.answer('eth_getBlockByNumber', ['0x7fffffff', false]), null)
      assert.throws(
        () => chain.answer('eth_call', [{ to: demousd, data: '0xffffffff' }, 'latest']),
        (e: RpcFailure) =>
          e.code === 3 &&
          e.message === 'execution reverted' &&
          e.data === '0xaa4bc69affffffff00000000000000000000000000000000000000000000000000000000',
      )
      assert.throws(
        () => chain.answer('eth_sendRawTransaction', ['0x7601']),
        (e: RpcFailure) => e.code === -32602 && e.message === 'failed to decode signed transaction',
      )
      assert.throws(
        () => chain.answer('eth_getLogs', [{ fromBlock: '0x0', toBlock: 'latest' }]),
        (e: RpcFailure) =>
          e.code === -32602 && e.message === 'query exceeds max block range 100000',
      )
      assert.throws(
        () => chain.answer('eth_getLogs', [{ fromBlock: 'latest', toBlock: '0xffffffff' }]),
        (e: RpcFailure) =>
          e.code === -32602 &&
          e.message.startsWith('block range extends beyond current head block: requested'),
      )
    }),
    { seed: 0x5e4, numRuns: 60 },
  )
})
