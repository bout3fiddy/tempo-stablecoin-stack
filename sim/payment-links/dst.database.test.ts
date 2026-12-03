// Seeded deterministic simulation of payment links (DST-03) and cross-boundary held-link
// checkout (F1 + DST-01): runs createLinks, linkMatcher, and the full runService stack
// (outbox, scanner, sponsored-receipt.ts, sim/chain/model.ts) over real PostgreSQL 18.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import { Secp256k1 } from 'ox'
import { ReceivePolicyReceipt, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  getAddress,
  parseEventLogs,
  zeroHash,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { Abis } from 'viem/tempo'
import { linkMatcher } from '../../server/links/match.ts'
import { createLinks } from '../../server/links/store.ts'
import { deployment as webDeployment } from '../../web/deployment.ts'
import { request } from '../../web/http.ts'
import { payments as walletApi } from '../../web/payments/api.ts'
import { review, signReviewed } from '../../web/payments/review.ts'
import type { Terms } from '../../web/payments/terms.ts'
import { openWallet } from '../../web/wallet/session.ts'
import { runs } from '../budget.ts'
import { simulatedChain, type SimulatedChain } from '../chain/chain.ts'
import type { Network } from '../chain/model.ts'
import { authenticator, origin } from '../domain/authenticator.ts'
import { defaultEpoch, virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'
import { runService, type JourneyWorld } from '../service.ts'
import { Cluster, SimulatedStorage } from '../storage.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
const seedArb = fc.bigInt({ min: 0n, max: (1n << 48n) - 1n })
const chainId = 42431
const demousd = '0x20c0000000000000000000000000000000000001' as Address
const feeToken = '0x20c0000000000000000000000000000000000002' as Address
const controller = '0x00000000000000000000000000000000000000c0' as Address
const validator = '0x00000000000000000000000000000000000000a1' as Address
const payerKey = `0x${'11'.repeat(32)}` as Hex
const payeeKey = `0x${'22'.repeat(32)}` as Hex
const adminKey = `0x${'33'.repeat(32)}` as Hex
const payer = privateKeyToAddress(payerKey)
const payee = privateKeyToAddress(payeeKey)
const admin = privateKeyToAddress(adminKey)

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

function signMemoTransfer(to: Address, units: bigint, memo: Hex, nonce: bigint): Hex {
  const data = encodeFunctionData({
    abi: Abis.tip20,
    functionName: 'transferWithMemo',
    args: [to, units, memo],
  })
  const envelope = TxEnvelopeTempo.from({
    chainId,
    nonceKey: 1n,
    nonce,
    gas: 1_000_000n,
    maxFeePerGas: 1_200_000_000n,
    maxPriorityFeePerGas: 1n,
    feeToken,
    calls: [{ to: demousd, data }],
  })
  const signature = Secp256k1.sign({
    payload: TxEnvelopeTempo.getSignPayload(envelope),
    privateKey: payerKey,
  })
  return TxEnvelopeTempo.serialize(envelope, {
    signature: { type: 'secp256k1', signature },
  }) as Hex
}

function toReceipt(chain: SimulatedChain, hash: Hex): TransactionReceipt {
  const inc = chain.inspect.included(hash)!
  return {
    transactionHash: inc.env.hash,
    transactionIndex: inc.index,
    blockNumber: inc.block.number,
    blockHash: inc.block.hash,
    from: inc.env.from,
    to: inc.env.calls[0]?.to ?? null,
    contractAddress: null,
    cumulativeGasUsed: inc.gasUsed,
    effectiveGasPrice: inc.effectiveGasPrice,
    gasUsed: inc.gasUsed,
    logsBloom: `0x${'00'.repeat(256)}` as Hex,
    status: inc.status,
    type: 'legacy',
    logs: inc.logs.map((l) => ({
      address: l.address,
      topics: l.topics as [Hex, ...Hex[]],
      data: l.data,
      logIndex: l.logIndex,
      blockHash: inc.block.hash,
      blockNumber: inc.block.number,
      transactionHash: inc.env.hash,
      transactionIndex: inc.index,
      removed: false,
    })),
  }
}

async function runLinkScenario(seed: bigint, held: boolean) {
  const database = await cluster.create()
  const sim = new Simulator({ seed })
  const runtime = virtualRuntime(sim)
  const storage = new SimulatedStorage(sim, cluster, database, { epoch: defaultEpoch })
  const chainRng = sim.random.faults.fork('links')
  const chain = simulatedChain({
    network: network(),
    clock: runtime.clock,
    random: () => chainRng.next(),
    genesis: 10n,
    timing: { blockMs: 500, finalityLag: 0 },
    alloc: [
      { token: demousd, owner: payer, units: 10_000_000n },
      { token: feeToken, owner: payer, units: 10_000_000n },
    ],
  })
  const links = createLinks({ db: storage.db, chainId, token: demousd, runtime })
  const match = linkMatcher({ chainId, token: demousd }, async (n) => {
    const b = chain.inspect.block(n)!
    return new Date(b.timestampMs)
  })
  const driver = runtime.scheduler.every(250, () => chain.tick())
  let statusAfter = ''
  let actorError: unknown

  try {
    void sim.spawn('checkout', async () => {
      try {
        await storage.db.transaction((tx) =>
          tx.query(
            `INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
            VALUES ($1,$2,'localhost',$3,0)`,
            ['payee-cred', `0x${'ab'.repeat(64)}`, payee.toLowerCase()],
          ),
        )
        const created = await links.create(payee, 'dst-link-key-1', {
          amount: '1.25',
          expiresIn: '1h',
        })
        assert.notEqual(created.memo, zeroHash)
        sim.record('link.created', { held })

        if (held) {
          chain.hold(payee, true)
          await runtime.scheduler.sleep(600)
        }

        const raw = signMemoTransfer(payee, BigInt(created.units), created.memo, 0n)
        const hash = (await chain.provider.request({
          method: 'eth_sendRawTransaction',
          params: [raw],
        })) as Hex
        await runtime.scheduler.sleep(1_000)

        const receipt = toReceipt(chain, hash)

        if (held) {
          const blocked = parseEventLogs({
            abi: Abis.receivePolicyGuard,
            eventName: 'TransferBlocked',
            logs: receipt.logs as never,
          })
          assert.equal(blocked.length, 1)
          const witness = ReceivePolicyReceipt.decode(blocked[0]!.args.receipt)
          assert.equal(witness.memo.toLowerCase(), created.memo.toLowerCase())
        }

        await storage.db.transaction((tx) => match(tx, receipt))
        const listed = await links.list(payee, null)
        statusAfter = listed.items[0]!.status
        sim.record('link.matched', { status: statusAfter })
      } catch (error) {
        actorError = error
      } finally {
        driver.cancel()
      }
    })
    await sim.run()
  } finally {
    driver.cancel()
    await storage.close()
    await cluster.drop(database)
  }

  if (actorError) throw actorError

  assert.equal(statusAfter, held ? 'review' : 'filled')
  return { hash: sim.log.hash, chain: chain.digest() }
}

async function registerPayee(world: JourneyWorld) {
  const auth = authenticator(world.sim.random.workload.fork('held-link-payee'))
  const chRes = await world.send(
    new Request(new URL('/api/identity/challenge', origin), {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}',
    }),
  )
  assert.equal(chRes.status, 200)
  const { challenge } = (await chRes.json()) as { challenge: string }
  const login = await world.send(
    new Request(new URL('/api/identity/session', origin), {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge,
        assertion: auth.assert(challenge),
        publicKey: auth.publicKey,
      }),
    }),
  )
  assert.equal(login.status, 200)
  const cookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? ''
  assert.ok(cookie.length > 0)
  return { address: getAddress(auth.wallet), cookie }
}

async function createPayeeLink(world: JourneyWorld, payee: { address: Address; cookie: string }) {
  const res = await world.send(
    new Request(new URL('/api/links', origin), {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: payee.cookie,
        'X-Expected-Wallet': payee.address,
        'Content-Type': 'application/json',
        'Idempotency-Key': world.key(),
      },
      body: JSON.stringify({ amount: '1.25', expiresIn: '1h' }),
    }),
  )
  assert.equal(res.status, 200)
  const created = (await res.json()) as { id: string; memo: Hex }
  assert.notEqual(created.memo, zeroHash)
  return created
}

async function runHeldCheckoutService(seed: bigint) {
  const run = await runService(cluster, seed, {
    limitMs: 300_000,
    async journey(world) {
      await world.until('readiness', async () =>
        (await fetch('/health/ready')).status === 204 ? true : undefined,
      )
      const alice = await openWallet('register')
      const manifest = webDeployment(await request('/api/deployment'))
      const api = walletApi({ owner: alice.address, deployment: manifest })
      const payee = await registerPayee(world)
      const funding = await api.create(
        { kind: 'deposit', amount: '5.00', alias: 'fake:checking' },
        world.key(),
      )
      await world.until('funding minted', async () =>
        (await api.get(funding.id)).receipt ? true : undefined,
      )
      const link = await createPayeeLink(world, payee)
      const terms: Terms = {
        kind: 'transfer',
        amount: '1.25',
        recipient: payee.address,
        link: link.id,
        memo: link.memo,
      }
      const prepared = await api.create(terms, world.key())
      assert.ok(prepared.quote)
      const instruction = { id: prepared.id, owner: alice.address, terms }
      const reviewed = review(prepared.quote, instruction, manifest)
      await signReviewed(
        reviewed.key,
        async () => prepared.quote,
        instruction,
        manifest,
        alice,
        async (signed, quoteId) => {
          // Flip payee receive policy to hold after signing, before chain execution (F1).
          world.chain.hold(payee.address, true)
          await api.signature(prepared.id, signed, quoteId)
        },
      )
      const settled = await world.until('held checkout finalized', async () => {
        const op = await api.get(prepared.id, terms)
        return op.state === 'finalized' ? op : undefined
      })
      assert.equal(settled.receipt?.delivery?.outcome, 'held')

      const ready = await world.send(new Request(new URL('/health/ready', origin)))
      assert.equal(ready.status, 204)
      const view = await world.send(new Request(new URL(`/api/links/${link.id}`, origin)))
      assert.equal(view.status, 200)
      assert.equal(((await view.json()) as { status: string }).status, 'review')

      const followUp = await api.create(
        { kind: 'deposit', amount: '1.00', alias: 'fake:savings' },
        world.key(),
      )
      await world.until('settlement continues after held link', async () =>
        (await api.get(followUp.id)).receipt ? true : undefined,
      )
    },
  })
  assert.deepEqual(run.trips, [])
  assert.deepEqual(run.errors, [])
}

test('payment links fill or hold with non-zero memo and replay deterministically', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, fc.boolean(), async (seed, held) => {
      const first = await runLinkScenario(seed, held)
      const second = await runLinkScenario(seed, held)
      assert.equal(second.hash, first.hash)
      assert.equal(second.chain, first.chain)
    }),
    { seed: 0x114c, numRuns: runs(4, 16) },
  )
})

test('sponsored held payment-link checkout reconciles end-to-end without halting scanner', async () => {
  await fc.assert(
    fc.asyncProperty(seedArb, async (seed) => {
      await runHeldCheckoutService(seed)
    }),
    { seed: 0x114d, numRuns: runs(1, 4) },
  )
})
