import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { AccountConfig } from 'ox/tempo'
import { encodeFunctionResult, toFunctionSelector, toHex, type Address, type Hex } from 'viem'
import { Abis, Selectors } from 'viem/tempo'
import { replacement } from '../../chain/recovery/plan.ts'
import { tempoAuthority } from '../../server/recovery-runtime/tempo.ts'
import type { PrivateTransport } from '../../server/recovery-runtime/transport.ts'

const addr = (n: number) => toHex(n, { size: 20 }) as Address
const hash = (n: number) => toHex(n, { size: 32 })
const owners = { a: addr(1), h: addr(2), c: addr(3) }
const token = '0x20c0000000000000000000000000000000000001'
const grant = { b: addr(4), token: token as Address, capUnits: 123n }
const now = 1_800_000_000
const window = { validAfter: now - 1, validBefore: now + 60 }
const installation = { owners, grant, window, hash: hash(11) }
const plan = replacement(owners, grant, window)

function historicalCall(data: Hex, fault: string) {
  const selector = data.slice(0, 10)
  const abi = Abis.accountKeychain

  if (selector === toFunctionSelector('getConfigCommitment(address)')) {
    return AccountConfig.getCommitment(plan.nextConfig)
  }

  if (selector === toFunctionSelector('getKey(address,address)')) {
    return encodeFunctionResult({
      abi,
      functionName: 'getKey',
      result: {
        signatureType: 2,
        keyId: data.endsWith(owners.a.slice(2))
          ? fault === 'active A'
            ? owners.a
            : addr(0)
          : grant.b,
        isRevoked: false,
        enforceLimits: true,
        expiry: plan.expiry,
      },
    })
  }

  if (selector === toFunctionSelector('isAdminKey(address,address)')) return hash(0)

  if (selector === toFunctionSelector('getAllowedCalls(address,address)')) {
    return encodeFunctionResult({
      abi,
      functionName: 'getAllowedCalls',
      result: [
        fault !== 'unscoped',
        [
          {
            target: grant.token,
            selectorRules: [{ selector: Selectors.tip20.transfer, recipients: [] }],
          },
        ],
      ],
    })
  }

  assert.equal(selector, toFunctionSelector('getRemainingLimitWithPeriod(address,address,address)'))
  return encodeFunctionResult({
    abi,
    functionName: 'getRemainingLimitWithPeriod',
    result: [fault === 'budget' ? grant.capUnits + 1n : grant.capUnits, 0n],
  })
}

test('installation checks the sealed transaction and key at its finalized height', async () => {
  let fault = ''
  const io: PrivateTransport = {
    clock: { now: () => now * 1000, monotonic: () => 0 },
    scheduler: { timeout: () => new AbortController().signal },
    async fetch(_url, init) {
      const { method, params, id } = JSON.parse(String(init.body))
      const reply = (result: unknown) => Response.json({ result, id, jsonrpc: '2.0' })

      if (method === 'eth_chainId') return reply(toHex(42431))

      if (method === 'eth_getBlockByNumber') {
        assert.ok(['finalized', '0x5', '0x9'].includes(params[0]))
        const head = params[0] !== '0x5'
        const reverted = !head && fault === 'fork'
        return reply({
          number: head ? '0x9' : '0x5',
          timestamp: toHex(now),
          transactions: head || fault === 'not included' ? [] : [installation.hash],
          hash: head || reverted ? hash(9) : hash(5),
        })
      }

      if (method === 'eth_getTransactionReceipt') {
        assert.equal(params[0], installation.hash)
        return reply({
          from: owners.a,
          blockNumber: '0x5',
          blockHash: hash(5),
          status: '0x1',
          transactionIndex: '0x0',
          transactionHash: fault === 'hash' ? hash(0) : installation.hash,
          logs: [],
        })
      }

      if (method === 'eth_call') {
        assert.equal(params[1], '0x9', 'old contract state is unavailable')
        const changed = params[1] === '0x9' && fault === 'later-unscoped'
        return reply(historicalCall(params[0].data, changed ? 'unscoped' : fault))
      }

      throw new Error(`Unexpected RPC method: ${method}`)
    },
  }
  const ports = tempoAuthority(io, async () => installation)
  const read = () => ports.installedKey(owners.a, grant.b, hash(5), new AbortController().signal)

  for (const failure of [
    'unscoped',
    'later-unscoped',
    'budget',
    'hash',
    'active A',
    'fork',
    'not included',
  ]) {
    fault = failure
    await assert.rejects(read())
  }

  fault = ''
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 255 }), async (bit) => {
      const otherBlock = toHex(BigInt(hash(5)) ^ (1n << BigInt(bit)), { size: 32 })
      await assert.rejects(
        ports.installedKey(owners.a, grant.b, otherBlock, new AbortController().signal),
        /receipt mismatch/,
      )
    }),
    { seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 8 },
  )
  assert.deepEqual(await read(), { wallet: owners.a, replacement: grant.b })
})
