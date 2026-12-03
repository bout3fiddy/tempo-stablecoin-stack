import assert from 'node:assert/strict'
import { test } from 'node:test'
import fc from 'fast-check'
import { P256, PublicKey } from 'ox'
import { AccountConfig } from 'ox/tempo'
import { toFunctionSelector, toHex, type Address } from 'viem'
import { enrollment } from '../../chain/recovery/plan.ts'
import { recoveryKey } from '../../server/recovery-credential/operation.ts'
import { enrollmentVerifier } from '../../server/recovery-runtime/enrollment.ts'
import type { PrivateTransport } from '../../server/recovery-runtime/transport.ts'

test('finalized owners do not replace independent generation-bound inbox proof', async () => {
  const key = (n: number) => {
    const bytes = PublicKey.toHex(P256.getPublicKey({ privateKey: toHex(n, { size: 32 }) }))
    return recoveryKey(
      Buffer.from([n]).toString('base64url'),
      `0x${bytes.slice(4)}`,
      'demousd.example',
      1,
    )
  }
  const daily = key(7)
  const holder = key(8)
  const wallet = daily.address as Address
  const cosigner = toHex(10, { size: 20 })
  const { config } = enrollment({ a: wallet, h: holder.address as Address, c: cosigner })
  const commitment = AccountConfig.getCommitment(config)
  let fault = ''
  let calls = 0
  const io: PrivateTransport = {
    clock: { now: () => 1800000000000, monotonic: () => 0 },
    scheduler: { timeout: () => new AbortController().signal },
    async fetch(_url, init) {
      calls++
      const { method, params, id } = JSON.parse(String(init.body))
      const reply = (result: unknown) => Response.json({ result, id, jsonrpc: '2.0' })

      if (method === 'eth_chainId') return reply(toHex(42431))

      if (method === 'eth_getBlockByNumber') {
        assert.ok(['finalized', '0x8'].includes(params[0]))
        return reply({
          number: '0x8',
          hash: toHex(8, { size: 32 }),
          timestamp: toHex(1800000000),
          transactions: [],
        })
      }

      assert.equal(method, 'eth_call')
      assert.equal(params[1], '0x8')
      const selector = params[0].data.slice(0, 10)

      if (selector === toFunctionSelector('getConfigCommitment(address)')) return reply(commitment)

      assert.equal(selector, toFunctionSelector('isAdminKey(address,address)'))
      return reply(toHex(fault === 'primitive' ? 1 : 0, { size: 32 }))
    },
  }
  const inbox = 'person@example.org'
  let originGeneration = 2n
  const verify = enrollmentVerifier(
    io,
    cosigner,
    async (requested, generation) => {
      assert.equal(requested, wallet)
      assert.equal(generation, 2n)

      if (fault === 'missing') return null

      return {
        wallet,
        daily,
        holder,
        cosigner,
        inbox,
        generation: originGeneration,
      }
    },
  )
  const read = () => verify(wallet, 2n, new AbortController().signal)

  await fc.assert(
    fc.asyncProperty(
      fc.bigInt({ min: 1n, max: 9223372036854775807n }).filter((value) => value !== 2n),
      async (mismatchedGeneration) => {
        originGeneration = mismatchedGeneration
        await assert.rejects(read())
        assert.equal(calls, 0)
      },
    ),
    { examples: [[1n], [3n]], seed: Number(process.env.REPLAY_SEED ?? 713), numRuns: 12 },
  )
  originGeneration = 2n

  for (const failure of ['missing', 'primitive']) {
    fault = failure
    await assert.rejects(read())

    if (failure !== 'primitive') assert.equal(calls, 0)
  }

  fault = ''
  assert.deepEqual(await read(), {
    wallet,
    holder: holder.address,
    cosigner,
    inbox,
    config: commitment,
  })
})
