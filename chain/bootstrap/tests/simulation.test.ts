import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { createPublicClient, custom, toHex, type Address } from 'viem'
import { tempoModerato } from 'viem/chains'
import { runs } from '../../../sim/budget.ts'
import type { Client } from '../../deploy/network.ts'
import { issuerRole, rolesPlan } from '../../deploy/plans.ts'
import { feeCeiling } from '../../../server/submission/fees.ts'
import { prepare } from '../execute.ts'
import type { Journal } from '../journal.ts'
import { rebuild } from '../policy.ts'
import { lpPlannerId } from '../../deploy/liquidity.ts'
import { cfg, controller, head, lpCapability, lpOutput, network, prior, token } from './fixture.ts'

type Stage = 'roles' | 'liquidity'
type Request = { method: string; params: [Record<string, unknown>, string] }

// Planner output that is not exactly the reviewed batch at its own finalized block.
const patches = {
  plannerMissing: { lpPlannerId: undefined },
  plannerOther: { lpPlannerId: 'v0' },
  capabilityMissing: { lpCapability: undefined },
  capabilityUnapproved: { lpCapability: { ...lpCapability, implicitlyApproved: false } },
  capabilityPool: { lpCapability: { ...lpCapability, poolId: head.hash } },
  sharesZero: { simulatedShares: '0' },
  anchorHash: { blockHash: toHex(0, { size: 32 }) },
  doubled: 'doubled',
} as const
// Chain reads the batch depends on, drifted from what the planner saw.
const drifts = {
  allowance: [1n, /existing AMM allowance/],
  isImplicitlyApproved: [false, /discovery failed/],
  supplyCap: [1n, /Role or cap readback/],
} as const
type Tamper = { patch: keyof typeof patches } | { drift: keyof typeof drifts }
const applies = (s: Stage, t: Tamper) =>
  s === 'liquidity' || ('patch' in t && (t.patch === 'doubled' || t.patch === 'anchorHash'))
const tamper: fc.Arbitrary<Tamper> = fc.oneof(
  fc.constantFrom(...Object.keys(patches)).map((p) => ({ patch: p as keyof typeof patches })),
  fc.constantFrom(...Object.keys(drifts)).map((d) => ({ drift: d as keyof typeof drifts })),
)
const every: Tamper[] = [
  ...Object.keys(patches).map((p) => ({ patch: p as keyof typeof patches })),
  ...Object.keys(drifts).map((d) => ({ drift: d as keyof typeof drifts })),
]
const price = fc.record({
  estimate: fc.bigInt({ min: 1n, max: 3_000_000n }),
  baseFee: fc.oneof(fc.bigInt({ min: 1n, max: 5000n }), fc.bigInt({ min: 1n, max: 10n ** 11n })),
  tip: fc.bigInt({ min: 0n, max: 50n }),
})

test('a stage is reserved only after the node simulates exactly its reviewed batch', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<Stage>('roles', 'liquidity'),
      price,
      fc.array(tamper, { maxLength: 4 }),
      async (s, { estimate, baseFee, tip }, tampers) => {
        const roles = s === 'roles'
        const plan = roles
          ? rolesPlan(prior.policy, token, controller, [cfg.deployer])
          : rebuild('liquidity', prior.policy, { token, controller, lpPlannerId, lpCapability })
        const finalized = { ...head, baseFeePerGas: baseFee }
        const requests: Request[] = []
        let reserved = 0
        let refusal = true
        const db = {
          ...prior,
          lock: (work: () => Promise<unknown>) => work(),
          review: () => undefined,
          expiryAnchor: () => undefined,
          confirm: () => {},
          reserve() {
            reserved++
          },
        } as unknown as Journal
        const sdk = createPublicClient({
          chain: tempoModerato,
          transport: custom(
            {
              async request(r: Request) {
                requests.push(r)

                if (r.method === 'eth_estimateGas') return toHex(estimate)

                if (refusal) throw Error('simulation refused')

                return '0x'
              },
            },
            { retryCount: 0 },
          ),
        })
        const fixture = network()
        const live = {
          ...fixture,
          getBlock: async () => finalized,
          request: async ({ method }: { method: string }) =>
            method === 'eth_maxPriorityFeePerGas' ? toHex(tip) : fixture.request({ method }),
          estimateGas: sdk.estimateGas,
          call: sdk.call,
          async readContract(q: Parameters<typeof fixture.readContract>[0]) {
            if (roles && q.functionName === 'hasRole' && q.args[1] === issuerRole) {
              return (q.args[0] as Address) === cfg.deployer
            }

            if (
              !roles &&
              (q.functionName === 'totalSupply' || q.functionName === 'liquidityBalances')
            )
              return 0n

            if (!roles && q.functionName === 'getPool')
              return { reserveUserToken: 0n, reserveValidatorToken: 0n }

            if (q.functionName === 'isTIP20') return true

            return fixture.readContract(q)
          },
        }
        const client = live as unknown as Client
        const output = roles
          ? { plan, blockHash: head.hash, blockNumber: String(head.number) }
          : await lpOutput(client)

        // Any tampered planner output or drifted chain read is refused before any simulation.
        for (const t of tampers.filter((t) => applies(s, t))) {
          if ('patch' in t) {
            const patch = patches[t.patch]
            const input =
              patch === 'doubled'
                ? { ...output, plan: { ...plan, calls: [...plan.calls, ...plan.calls] } }
                : { ...output, ...patch }
            await assert.rejects(prepare(client, db, s, input))
          } else {
            const [value, reason] = drifts[t.drift]
            const changed = {
              ...live,
              readContract(q: Parameters<typeof fixture.readContract>[0]) {
                return q.functionName === t.drift ? value : live.readContract(q)
              },
            } as unknown as Client
            await assert.rejects(prepare(changed, db, s, output), reason)
          }

          assert.equal(requests.length, 0)
        }

        const maxFeePerGas = baseFee * 2n + tip
        const gas = (estimate * 12n) / 10n + 5000n

        // Over the operator's fee ceiling: refused after the estimate, never simulated.
        if (feeCeiling(gas, maxFeePerGas) > prior.policy.maxFeeUnits) {
          await assert.rejects(prepare(client, db, s, output), /exceeds operator ceiling/)
          assert.deepEqual(
            requests.map((r) => r.method),
            ['eth_estimateGas'],
          )
          assert.equal(reserved, 0)
          return
        }

        await assert.rejects(prepare(client, db, s, output), /simulation refused/)
        assert.equal(reserved, 0)
        refusal = false
        const r = await prepare(client, db, s, output)
        assert.deepEqual(r.plan, plan)
        assert.equal(reserved, 1)
        assert.deepEqual(
          requests.map((r) => r.method),
          ['eth_estimateGas', 'eth_call', 'eth_estimateGas', 'eth_call'],
        )

        for (const { method, params } of requests) {
          const [tx, block] = params
          assert.equal(block, toHex(head.number))
          assert.equal(tx.type, '0x76')
          assert.equal(tx.from, plan.sender)
          assert.equal(tx.feeToken, cfg.validatorToken)
          assert.equal(tx.chainId, toHex(cfg.chainId))
          assert.equal(tx.nonceKey, '0x0')
          assert.equal(tx.nonce, '0x0')
          assert.equal(tx.validBefore, toHex(head.timestamp + 300n))
          assert.deepEqual(
            tx.calls,
            plan.calls.map((c) => ({ ...c, value: '0x' })),
          )

          if (method === 'eth_call') {
            assert.equal(tx.gas, toHex(gas))
            assert.equal(tx.maxFeePerGas, toHex(maxFeePerGas))
            assert.equal(tx.maxPriorityFeePerGas, toHex(tip))
          }
        }
      },
    ),
    {
      seed: 0x51a7,
      numRuns: runs(8, 120),
      examples: [
        ['roles', { estimate: 100_000n, baseFee: 1000n, tip: 1n }, every],
        ['liquidity', { estimate: 100_000n, baseFee: 1000n, tip: 1n }, every],
      ],
    },
  )
})
