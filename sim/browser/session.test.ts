// Seeded deterministic simulation of the browser Journal and PaymentSession state machine
// (DST-03): exercises real web/payments/journal.ts and web/payments/paymentSession.ts under the
// C2 guard, virtual clock/entropy, injected HTTP faults (503, lost replies, 422 sponsor refusal,
// 412 stale quote), and simulated tab reloads across persisted localStorage.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import type { Address, Hex } from 'viem'
import { feeUnits, tokenUnits } from '../../shared/units.ts'
import type { Deployment } from '../../web/deployment.ts'
import { HttpError } from '../../web/http.ts'
import type { Operation, Snapshot } from '../../web/payments/api.ts'
import { Journal, recover } from '../../web/payments/journal.ts'
import { PaymentSession } from '../../web/payments/paymentSession.ts'
import type { Terms } from '../../web/payments/terms.ts'
import type { Identity } from '../../web/wallet/passkey.ts'
import { runs } from '../budget.ts'
import { browser as browserClock, trips } from '../guard.ts'
import { virtualRuntime } from '../runtime.ts'
import { Simulator } from '../scheduler.ts'

const walletAddress = '0x1111111111111111111111111111111111111111' as Address
const recipientAddress = '0x2222222222222222222222222222222222222222' as Address
const deployment: Deployment = {
  chainId: 42431,
  token: '0x20c0000000000000000000000000000000000001',
  controller: '0x00000000000000000000000000000000000000c0',
  sponsor: '0x3333333333333333333333333333333333333333',
  explorer: 'https://explore.testnet.tempo.xyz',
  maxFeeUnits: feeUnits(100_000n),
}
const identity: Identity = {
  id: 'cred-1',
  rpId: 'localhost',
  address: walletAddress,
  publicKey: `0x${'ab'.repeat(64)}` as Hex,
}

function makeUuid(bytes: Uint8Array): `${string}-${string}-${string}-${string}-${string}` {
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    size: () => store.size,
  }
}

function virtualLocks(): LockManager {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    request: (_name: string, cb: () => Promise<unknown>) => {
      const next = tail.then(cb, cb)
      tail = next.catch(() => {})
      return next
    },
    query: async () => ({ held: [], pending: [] }),
  } as unknown as LockManager
}

type FaultKind = 'none' | 'create-503' | 'create-422' | 'create-lost' | 'stale-412'

function buildApi(
  sim: Simulator,
  fault: FaultKind,
  log: (event: string, data?: Record<string, string | number | boolean>) => void,
) {
  const ops = new Map<string, Operation>()
  const byKey = new Map<string, string>()
  const rng = sim.random.entropy.fork('server')
  let faultFired = false

  const makeOp = (id: string, terms: Terms, state: Operation['state']): Operation => ({
    id,
    state,
    terms,
    owner: walletAddress,
    quote: state === 'prepared' ? {} : null,
    receipt: null,
  })

  return {
    ops,
    api: {
      async snapshot(): Promise<Snapshot> {
        return {
          finalized: { block: 10n, units: tokenUnits(5_000_000n) },
          pending: [...ops.values()]
            .filter((o) => !['finalized', 'failed', 'expired'].includes(o.state))
            .map((o) => ({
              id: o.id,
              state: o.state,
              kind: o.terms.kind,
              units: tokenUnits(1_000_000n),
            })),
          pendingMore: false,
          history: null,
        }
      },
      async history() {
        return { items: [], next: null }
      },
      async create(terms: Terms, key: string): Promise<Operation> {
        log('api.create', { fault, fired: faultFired })

        if (!faultFired && fault === 'create-503') {
          faultFired = true
          throw new HttpError(503, 'Temporary service failure')
        }

        if (!faultFired && fault === 'create-422') {
          faultFired = true
          throw new HttpError(422, 'Sponsor declined')
        }

        const existing = byKey.get(key)
        const id = existing ?? makeUuid(rng.bytes(16))

        if (!existing) {
          byKey.set(key, id)
          ops.set(id, makeOp(id, terms, 'prepared'))
        }

        if (!faultFired && fault === 'create-lost') {
          faultFired = true
          throw new Error('network reset')
        }

        return ops.get(id)!
      },
      async get(id: string): Promise<Operation> {
        const op = ops.get(id)
        assert.ok(op, `missing operation ${id}`)
        return op
      },
      async cancel(id: string): Promise<Operation> {
        const op = ops.get(id)!
        const expired = { ...op, state: 'expired' as const }
        ops.set(id, expired)
        log('api.cancel', { id })
        return expired
      },
      async submit(id: string): Promise<Operation> {
        if (!faultFired && fault === 'stale-412') {
          faultFired = true
          throw new HttpError(412, 'Quote expired')
        }

        const op = ops.get(id)!
        const finalized = { ...op, state: 'finalized' as const }
        ops.set(id, finalized)
        log('api.submit', { id })
        return finalized
      },
    },
  }
}

async function runSession(seed: bigint, fault: FaultKind) {
  const sim = new Simulator({ seed })
  const runtime = virtualRuntime(sim)
  const browserRng = sim.random.entropy.fork('browser')
  const storage = memoryStorage()
  const locks = virtualLocks()
  let inBrowser = false
  const release = browserClock({
    inside: () => inBrowser,
    now: () => runtime.clock.now(),
    monotonic: () => runtime.clock.monotonic(),
    timeout: (ms) => runtime.scheduler.timeout(ms),
    randomBytes: (n) => browserRng.bytes(n),
    randomUUID: () => makeUuid(browserRng.bytes(16)),
  })
  const { ops, api } = buildApi(sim, fault, (event, data) => sim.record(event, data))
  const terms: Terms = { kind: 'transfer', amount: '1.00', recipient: recipientAddress }
  let handOffs = 0
  let closed = false

  try {
    void sim.spawn('tab', async () => {
      inBrowser = true
      const journal = new Journal(storage, walletAddress, deployment)
      const session = new PaymentSession(identity, deployment, journal, api as never, () => {}, locks)
      const unmount1 = session.mount()
      const entry = journal.begin(terms)
      sim.record('journal.begin', { hasId: 'id' in entry && Boolean(entry.id) })

      let created: Operation | null = null

      try {
        created = await recover(journal, api as never)
      } catch (error) {
        if (fault === 'create-422') {
          assert.ok(error instanceof HttpError)
          assert.equal(journal.read(), null)
          closed = true
          unmount1()
          inBrowser = false
          return
        }
      }

      // Simulate a tab reload after a lost/503 create or initial prepare.
      unmount1()
      const reloaded = new Journal(storage, walletAddress, deployment)
      const persisted = reloaded.read()
      assert.ok(persisted !== null)
      assert.equal(persisted.key, entry.key)

      const session2 = new PaymentSession(identity, deployment, reloaded, api as never, () => {}, locks)
      const unmount2 = session2.mount()
      const op = created ?? (await recover(reloaded, api as never))
      assert.equal(reloaded.read()?.id, op.id)

      // Hand off signature once; on 412 stale quote, reconcile and retry once cleanly.
      reloaded.handOff(op.id)
      handOffs++

      try {
        await api.submit(op.id)
      } catch (error) {
        assert.ok(error instanceof HttpError)
        assert.equal(error.status, 412)
        reloaded.staleQuoteRejected(op.id)
        reloaded.handOff(op.id)
        handOffs++
        await api.submit(op.id)
      }

      assert.equal((await api.get(op.id)).state, 'finalized')
      reloaded.close(entry.key)
      assert.equal(reloaded.read(), null)
      closed = true
      unmount2()
      inBrowser = false
    })
    await sim.run()
  } finally {
    release()
  }

  assert.equal(closed, true)
  assert.equal(storage.size(), 0)
  assert.equal(ops.size, fault === 'create-422' ? 0 : 1)
  assert.equal(handOffs, fault === 'create-422' ? 0 : fault === 'stale-412' ? 2 : 1)
  return sim.log.hash
}

test('Journal and PaymentSession recover across faults and reloads deterministically', async () => {
  const faults: readonly FaultKind[] = ['none', 'create-503', 'create-422', 'create-lost', 'stale-412']
  const seedArb = fc.bigInt({ min: 0n, max: (1n << 48n) - 1n })

  await fc.assert(
    fc.asyncProperty(seedArb, fc.constantFrom(...faults), async (seed, fault) => {
      const before = trips().length
      const first = await runSession(seed, fault)
      const second = await runSession(seed, fault)
      assert.equal(second, first)
      assert.deepEqual(trips().slice(before).map((t) => t.what), [])
    }),
    { seed: 0xb055, numRuns: runs(15, 60) },
  )
})
