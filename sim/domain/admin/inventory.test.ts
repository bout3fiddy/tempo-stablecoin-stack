// The operator's pinned chain reads (server/admin/chain.ts `chainInventory`) against the simulated
// Tempo chain (sim/chain/chain.ts): at a checkpoint on the finalized chain they return the chain's
// own supply and balances at that block, and at any other checkpoint they refuse with a checkpoint
// mismatch, never a figure: a hash the chain does not have at that height (behind or at the
// finalized head), a height past the finalized head, another chain. A transport failure is never
// called a mismatch. The report maps the two to 'checkpoint mismatch' and 'chain unavailable';
// the operator scenario (operator.ts) shows both through HTTP on the whole service. Generated
// chains (seeds, transfers between holders across blocks) and checkpoints.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { encodeFunctionData, type Address, type Hex } from 'viem'
import { Abis } from 'viem/tempo'
import { CheckpointMismatch, chainInventory } from '../../../server/admin/chain.ts'
import type { Deployment } from '../../../server/admin/snapshot.ts'
import { simulatedChain } from '../../chain/chain.ts'
import { advance, manualClock, seeded, settle } from '../../chain/harness.ts'
import {
  accounts,
  demousd,
  alloc,
  controller,
  genesis,
  keys,
  network,
  pathUsd,
  pools,
  sign,
  start,
  userLane,
} from '../../chain/workload.ts'
import { runs } from '../../budget.ts'

const kinds = ['finalized', 'hash', 'fork', 'height', 'chain', 'offline'] as const
const d: Deployment = {
  chainId: network.chainId,
  token: demousd,
  controller,
  treasury: accounts.admin,
  sponsor: accounts.sponsor,
  validatorToken: pathUsd,
  explorerBase: 'https://explore.testnet.tempo.xyz',
}
const holders = [accounts.sponsor, ...accounts.holders, accounts.admin] as Address[]

test('a pinned read is the chain at its checkpoint; any other checkpoint is a mismatch', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        seed: fc.nat(),
        moves: fc.array(
          fc.record({
            from: fc.nat(2),
            to: fc.nat(3),
            units: fc.integer({ min: 1, max: 9_999 }),
            wait: fc.integer({ min: 0, max: 3_000 }),
          }),
          { maxLength: 6 },
        ),
        kind: fc.constantFrom(...kinds),
        back: fc.nat(),
        accounts: fc.subarray(holders),
        bogus: fc.stringMatching(/^[0-9a-f]{64}$/),
      }),
      async (c) => {
        const clock = manualClock(start)
        const chain = simulatedChain({
          network,
          clock,
          random: seeded(c.seed),
          genesis,
          alloc,
          pools,
        })
        const nonces = [0n, 0n, 0n]

        // Holders move demoUSD between blocks, so balances differ from block to block.
        for (const m of c.moves) {
          const raw = sign(
            keys.holders[m.from]!,
            [
              {
                to: demousd,
                data: encodeFunctionData({
                  abi: Abis.tip20,
                  functionName: 'transfer',
                  args: [holders[m.to]!, BigInt(m.units)],
                }),
              },
            ],
            { nonceKey: userLane, nonce: nonces[m.from]!++ },
            demousd,
            Math.floor(clock.now() / 1000) + 60,
          )
          await settle(
            chain,
            clock,
            chain.provider.request({ method: 'eth_sendRawTransaction', params: [raw] }),
          )
          await advance(chain, clock, m.wait + 600)
        }

        await advance(chain, clock, 1_200)
        const finalized = chain.inspect.finalized()
        const n =
          c.kind === 'height'
            ? finalized + 1n + BigInt(c.back % 50)
            : finalized - (BigInt(c.back) % (finalized - genesis + 1n))
        const real = chain.inspect.block(n)?.hash
        const hash = (['hash', 'fork', 'height'].includes(c.kind) ? `0x${c.bogus}` : real) as Hex
        const pin = { number: String(c.kind === 'fork' ? finalized : n), hash }

        if (c.kind === 'offline') chain.harm({ rpcError: 1 })

        const read = chainInventory(chain.client() as never, clock)(
          c.kind === 'chain' ? { ...d, chainId: d.chainId + 1 } : d,
          pin,
          c.accounts,
        )
        const outcome = await settle(chain, clock, read).then(
          (inventory) => ({ inventory }),
          (error: unknown) => ({ error }),
        )

        if (
          c.kind === 'finalized' ||
          (hash === real && c.kind !== 'chain' && c.kind !== 'offline')
        ) {
          assert.ok(
            'inventory' in outcome,
            `${c.kind}: ${String((outcome as { error?: unknown }).error)}`,
          )
          const at = chain.inspect.world(BigInt(pin.number))
          assert.equal(outcome.inventory.blockHash, pin.hash)
          assert.ok(outcome.inventory.head >= BigInt(pin.number))
          assert.equal(outcome.inventory.supply, at.totalSupply(demousd))

          for (const a of c.accounts)
            assert.equal(outcome.inventory.balances.get(a), at.balance(demousd, a))

          return
        }

        assert.ok('error' in outcome, `${c.kind} at ${pin.number}: read a figure`)

        if (c.kind === 'offline')
          assert.ok(
            !(outcome.error instanceof CheckpointMismatch),
            'a transport failure is a mismatch',
          )
        else
          assert.ok(
            outcome.error instanceof CheckpointMismatch,
            `${c.kind}: ${String(outcome.error)}`,
          )
      },
    ),
    { seed: 0xad30, numRuns: runs(40, 400) },
  )
})
