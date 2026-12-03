// Seeded deterministic simulation of recovery TIP-403 outflow pause state transitions (DST-03):
// exercises real outflowTransaction, signedOutflow, outflowTerms, decideClear, and settleSealed
// against simulatedChain's on-chain modifyPolicyBlacklist and SimulatedStorage under chain faults
// (reorgs, baseFee spikes, drops, and RPC errors) with exact deterministic seed replay.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData, type Address, type Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { Abis } from 'viem/tempo'
import {
  outflowNonceKey,
  outflowTerms,
  outflowTransaction,
  outflowWindowSeconds,
  signedOutflow,
} from '../../chain/recovery/outflow.ts'
import { decideClear, settleSealed } from '../../server/recovery-service/outflow.ts'
import { runs } from '../budget.ts'
import { simulatedChain, type SimulatedChain } from '../chain/chain.ts'
import type { Network } from '../chain/model.ts'
import { defaultEpoch, virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import { Cluster, SimulatedStorage } from '../storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 48n) - 1n })
const chainId = 42431
const demousd = '0x20c0000000000000000000000000000000000001' as Address
const feeToken = '0x20c0000000000000000000000000000000000002' as Address
const controller = '0x00000000000000000000000000000000000000c0' as Address
const validator = '0x00000000000000000000000000000000000000a1' as Address
const cosignerKey = `0x${'44'.repeat(32)}` as Hex
const walletKey = `0x${'55'.repeat(32)}` as Hex
const recipientKey = `0x${'66'.repeat(32)}` as Hex
const cosigner = privateKeyToAddress(cosignerKey)
const wallet = privateKeyToAddress(walletKey)
const recipient = privateKeyToAddress(recipientKey)
const blocklist = 2n

let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(async () => {
  await cluster?.close()
})

function network(): Network {
  return {
    chainId,
    policyAdmin: cosigner,
    controller: { address: controller, token: demousd, admin: cosigner, issuer: cosigner },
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
        transferPolicyId: blocklist,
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

function signTransfer(nonce: bigint): Hex {
  const data = encodeFunctionData({
    abi: Abis.tip20,
    functionName: 'transfer',
    args: [recipient, 100_000n],
  })
  const envelope = TxEnvelopeTempo.from({
    chainId,
    nonceKey: 1n,
    nonce,
    gas: 1_000_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1n,
    feeToken,
    calls: [{ to: demousd, data }],
  })
  const signature = Secp256k1.sign({
    payload: TxEnvelopeTempo.getSignPayload(envelope),
    privateKey: walletKey,
  })
  return TxEnvelopeTempo.serialize(envelope, {
    signature: { type: 'secp256k1', signature },
  }) as Hex
}

function signOutflow(chain: SimulatedChain, target: boolean, nowMs: number): Hex {
  const nonceKey = outflowNonceKey(demousd, wallet)
  const nonce = chain.inspect.world(chain.inspect.finalized()).nonce(cosigner, nonceKey)
  const tx = outflowTransaction({
    token: demousd,
    wallet,
    blocklist,
    target,
    nonce,
    validBefore: Math.floor(nowMs / 1000) + outflowWindowSeconds,
    fee: { feeToken, maxFeePerGas: 5_000_000_000n, maxPriorityFeePerGas: 1n },
  })
  const signature = Secp256k1.sign({
    payload: TxEnvelopeTempo.getSignPayload(tx),
    privateKey: cosignerKey,
  })
  return signedOutflow(tx, signature, cosigner)
}

async function driveTransition(
  chain: SimulatedChain,
  sim: Simulator,
  sleep: (ms: number) => Promise<void>,
  desired: boolean,
  startedMs: number,
  nowMs: () => number,
) {
  const fin = chain.inspect.finalized()
  const block = chain.inspect.block(fin)!
  const blocked = block.world.blocked.has(wallet.toLowerCase())
  const clear = decideClear({
    desired,
    chain: { blocked, timestamp: BigInt(Math.floor(block.timestampMs / 1000)) },
    startedMs,
  })
  assert.equal(clear.kind, 'sign')

  const bytes = signOutflow(chain, desired, nowMs())
  const terms = outflowTerms(bytes, { token: demousd, cosigner })
  sim.record('outflow.sealed', { target: desired, nonce: Number(terms.nonce) })

  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await chain.provider.request({ method: 'eth_sendRawTransaction', params: [bytes] })
    } catch {
      // Idempotent rebroadcast under rpcError/drop faults.
    }

    await sleep(600)
    const inc = chain.inspect.included(terms.hash)
    const final = !!inc && inc.block.number <= chain.inspect.finalized()
    const receipt = inc ? { status: inc.status, final } : null
    const step = settleSealed({ terms, receipt, gone: false, nowMs: nowMs() })

    if (step.kind === 'settle') {
      assert.equal(step.blocked, desired)
      sim.record('outflow.settled', { blocked: step.blocked })
      return
    }
  }

  throw new Error(`Outflow transition to ${String(desired)} did not settle`)
}

async function runOutflowScenario(seed: bigint) {
  const database = await cluster.create()
  const sim = new Simulator({ seed })
  const runtime = virtualRuntime(sim)
  const storage = new SimulatedStorage(sim, cluster, database, { epoch: defaultEpoch })
  const chainRng = sim.random.faults.fork('outflow')
  const chain = simulatedChain({
    network: network(),
    clock: runtime.clock,
    random: () => chainRng.next(),
    genesis: 10n,
    timing: { blockMs: 500, finalityLag: 2 },
    faults: { reorg: 0.25, baseFeeSpike: 0.25, drop: 0.2, rpcError: 0.15 },
    alloc: [
      { token: demousd, owner: wallet, units: 5_000_000n },
      { token: feeToken, owner: wallet, units: 5_000_000n },
      { token: feeToken, owner: cosigner, units: 10_000_000n },
    ],
  })
  const driver = runtime.scheduler.every(250, () => chain.tick())
  const startedMs = defaultEpoch

  try {
    void sim.spawn('outflow', async () => {
      await storage.db.transaction((tx) => tx.query('SELECT 1'))
      await runtime.scheduler.sleep(1_000)

      // 1. Recovery opens: pause wallet on TIP-403 under chain faults.
      await driveTransition(chain, sim, (ms) => runtime.scheduler.sleep(ms), true, startedMs, () =>
        runtime.clock.now(),
      )
      chain.heal()

      // 2. While paused on TIP-403, wallet's transfer reverts with PolicyForbids.
      const blockedHash = (await chain.provider.request({
        method: 'eth_sendRawTransaction',
        params: [signTransfer(0n)],
      })) as Hex
      await runtime.scheduler.sleep(1_500)
      assert.equal(chain.inspect.included(blockedHash)?.status, 'reverted')
      assert.equal(chain.inspect.world().balance(demousd, recipient), 0n)

      // 3. Recovery closes (veto/expire/finalize): unblock wallet on TIP-403.
      await driveTransition(
        chain,
        sim,
        (ms) => runtime.scheduler.sleep(ms),
        false,
        startedMs,
        () => runtime.clock.now(),
      )

      // 4. Once unblocked, wallet's transfer succeeds and credits recipient.
      const okHash = (await chain.provider.request({
        method: 'eth_sendRawTransaction',
        params: [signTransfer(1n)],
      })) as Hex
      await runtime.scheduler.sleep(1_500)
      assert.equal(chain.inspect.included(okHash)?.status, 'success')
      assert.equal(chain.inspect.world().balance(demousd, recipient), 100_000n)
      driver.cancel()
    })
    await sim.run()
  } finally {
    driver.cancel()
    await storage.close()
    await cluster.drop(database)
  }

  return { hash: sim.log.hash, chain: chain.digest() }
}

test('recovery TIP-403 outflow pause blocks, unblocks and replays deterministically', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      const first = await runOutflowScenario(seed)
      const second = await runOutflowScenario(seed)
      assert.equal(second.hash, first.hash)
      assert.equal(second.chain, first.chain)
    }),
    { seed: 0x0f10, numRuns: runs(3, 12) },
  )
})
