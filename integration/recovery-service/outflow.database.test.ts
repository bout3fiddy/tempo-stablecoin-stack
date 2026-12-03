// RECOVERY_DATABASE_URL: disposable loopback demousd_recovery, never the application ledger.
// node --import tsx --test integration/recovery-service/outflow.database.test.ts
//
// The outflow lane end to end: the production lane worker, its journal rows, the production
// outflow ports and C's signatures, against a simulated blocklist chain (outflow-chain.ts). A
// replacement intent opened through the real intake must block its wallet at the finalized head,
// and its veto, finalized replacement or a generation restore must release it, under mempool,
// finality and reply faults. Each schedule lands exactly one block and one unblock (the
// OutflowLane.tla BoundedFees and StaysBlocked properties).
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import type { Address } from 'viem'
import { outflowFeeUnits, outflowWindowSeconds } from '../../chain/recovery/outflow.ts'
import { decideClear, wakeOutflowLane } from '../../server/recovery-service/outflow.ts'
import { initiate, setup, type World } from './flows.ts'
import { world } from './world.ts'

type Fault = {
  hold: boolean
  dropSends: boolean
  loseReply: boolean
  lag: number
  restart: boolean
}

const faultArb: fc.Arbitrary<Fault> = fc.record({
  hold: fc.boolean(),
  dropSends: fc.boolean(),
  loseReply: fc.boolean(),
  lag: fc.integer({ min: 0, max: 2 }),
  restart: fc.boolean(),
})
const scheduleArb = fc.array(faultArb, { minLength: 1, maxLength: 12 })

// Faulty steps: each sets the chain's faults, maybe restarts the service, and advances once. A
// lost reply or an unavailable read fails that step; the next step resumes from the journal.
async function chaos(w: World, schedule: Fault[]) {
  for (const fault of schedule) {
    Object.assign(w.chain.faults, {
      hold: fault.hold,
      dropSends: fault.dropSends,
      loseReply: fault.loseReply,
      lag: fault.lag,
    })

    if (fault.restart) await w.restart()

    await w.advance().catch(() => {})
  }

  Object.assign(w.chain.faults, { hold: false, dropSends: false, loseReply: false, lag: 0 })
}

// Fault-free steps until `done`; a step may not fail. Bounded: convergence is the property.
async function until(w: World, done: () => Promise<boolean>, label: string) {
  for (let step = 0; step < 40; step++) {
    if (await done()) return

    await w.advance()
  }

  const wallet = w.a.key.wallet
  const lane = await w.outflowLane(wallet)
  const chain = { blocked: w.chain.blockedAtFinal(wallet), pool: w.chain.pool.size }
  assert.fail(`outflow lane did not converge: ${label} ${JSON.stringify({ lane, chain })}`)
}

async function settledAs(w: World, wallet: string, blocked: boolean) {
  if (w.chain.blockedAtFinal(wallet) !== blocked) return false

  const lane = await w.outflowLane(wallet)
  return (
    lane !== null &&
    lane.phase === 'clear' &&
    lane.blocked === blocked &&
    lane.confirmed === String(w.settings.generation)
  )
}

function landed(w: World, wallet: string) {
  return w.chain.landed.filter((l) => l.wallet === wallet.toLowerCase()).map((l) => l.target)
}

async function blockedRequest(w: World, schedule: Fault[]) {
  const locator = await setup(w)
  const wallet = w.a.key.wallet
  await w.startOutflow()
  await w.advance()
  assert.equal(await w.outflowLane(wallet), null, 'enrollment alone never blocks')
  const { operation } = await initiate(w, locator)
  await chaos(w, schedule)
  await until(w, () => settledAs(w, wallet, true), 'blocked while the request is open')
  await until(
    w,
    async () => w.state.mail?.purpose === 'notice',
    'notice dispatches only after TIP-403 pause confirms',
  )
  assert.notEqual((await w.post('status', { operation })).phase, 'vetoed')
  assert.deepEqual(landed(w, wallet), [true])
  return { operation, wallet }
}

const seed = Number(process.env.RECOVERY_SEED ?? 70251)

const slow = { timeout: 120000 }

test('a vetoed request blocks its wallet, then releases it, under faults', slow, async () => {
  await fc.assert(
    fc.asyncProperty(scheduleArb, scheduleArb, async (opening, closing) => {
      const w = await world(64091n)

      try {
        const { operation, wallet } = await blockedRequest(w, opening)
        const mail = w.state.mail
        assert.ok(mail?.purpose === 'notice', 'the notice is out while the wallet is blocked')
        await w.post('veto', { id: mail.id, token: mail.vetoToken })
        await chaos(w, closing)
        await until(w, () => settledAs(w, wallet, false), 'released after the veto')
        assert.equal((await w.post('status', { operation })).phase, 'vetoed')
        assert.deepEqual(landed(w, wallet), [true, false])

        // Converged: further steps change nothing on chain.
        await w.advance()
        await w.advance()
        assert.deepEqual(landed(w, wallet), [true, false])
      } finally {
        await w.close()
      }
    }),
    { seed, numRuns: 3, endOnFailure: true },
  )
})

test('a finalized replacement releases the wallet it blocked', slow, async () => {
  await fc.assert(
    fc.asyncProperty(scheduleArb, async (closing) => {
      const w = await world(64092n)

      try {
        const { operation, wallet } = await blockedRequest(w, [])
        const mail = w.state.mail
        assert.ok(mail?.purpose === 'notice')
        w.deliver(mail.id)
        await until(
          w,
          async () => (await w.post('status', { operation })).phase === 'waiting',
          'delivery evidence starts the wait',
        )
        const waiting = await w.post('status', { operation })
        assert.equal(w.chain.blockedAtFinal(wallet), true, 'blocked for the whole wait')
        w.set(waiting.notBeforeMs)
        w.state.final = true
        await until(
          w,
          async () => (await w.post('status', { operation })).phase === 'limited',
          'the replacement finalizes and B is activated',
        )
        await chaos(w, closing)
        await until(w, () => settledAs(w, wallet, false), 'released after the replacement')
        assert.deepEqual(landed(w, wallet), [true, false])
      } finally {
        await w.close()
      }
    }),
    { seed: seed + 1, numRuns: 2, endOnFailure: true },
  )
})

test('a restored generation releases a request it can no longer finish', slow, async () => {
  await fc.assert(
    fc.asyncProperty(scheduleArb, async (closing) => {
      const w = await world(64093n)

      try {
        const { wallet } = await blockedRequest(w, [])
        w.state.generation++
        await w.restore()

        // Earlier generations' intents are inert, so nothing wants the wallet blocked. The new
        // generation trusts a matching read only one signing window after it started.
        await chaos(w, closing)
        await until(w, () => settledAs(w, wallet, false), 'released by the new generation')
        assert.deepEqual(landed(w, wallet), [true, false])
      } finally {
        await w.close()
      }
    }),
    { seed: seed + 2, numRuns: 2, endOnFailure: true },
  )
})

test('notice waits for finalized TIP-403 pause; reverted outflow tx recovers cleanly', slow, async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (heldTicks) => {
      const w = await world(64094n)

      try {
        const locator = await setup(w)
        const wallet = w.a.key.wallet
        await w.startOutflow()
        w.chain.faults.hold = true
        const { operation } = await initiate(w, locator)

        // Advance while blocklist tx is held in mempool: notice MUST NOT be sent.
        for (let i = 0; i < heldTicks; i++) {
          await w.advance(2000)
          assert.equal(w.chain.blockedAtFinal(wallet), false)
          assert.notEqual(w.state.mail?.purpose, 'notice', 'notice must not precede TIP-403 pause')
        }

        // First mined blocklist tx reverts on-chain; lane must clear and retry instead of wedging.
        w.chain.faults.hold = false
        w.chain.faults.revertNext = true
        await until(w, () => settledAs(w, wallet, true), 'recovers after reverted blocklist tx')
        await until(
          w,
          async () => w.state.mail?.purpose === 'notice',
          'notice dispatches once pause is confirmed',
        )
        const mail = w.state.mail!
        assert.equal(mail.purpose, 'notice')
        await w.post('veto', { id: mail.id, token: mail.vetoToken })

        // Revert the unblock tx once too, verifying release also recovers cleanly.
        w.chain.faults.revertNext = true
        await until(w, () => settledAs(w, wallet, false), 'unblocks cleanly after revert')
        assert.equal((await w.post('status', { operation })).phase, 'vetoed')
      } finally {
        await w.close()
      }
    }),
    { seed: seed + 3, numRuns: 1, examples: [[3]], endOnFailure: true },
  )
})

test('2x fee-float headroom gates new recovery opens while 1x still permits unblock', slow, async () => {
  await fc.assert(
    fc.asyncProperty(fc.bigInt({ min: 1n, max: 5n }), async (shortfall) => {
      const w = await world(64095n)

      try {
        const locator = await setup(w)
        const wallet = w.a.key.wallet
        await w.startOutflow()
        const unitCost = outflowFeeUnits(3n) // 2 * baseFee(1) + priority(1)

        // Below 2x headroom: preparing a new replacement must fail closed before blocking.
        w.chain.faults.cosignerBalance = 2n * unitCost - shortfall
        const { operation: refused } = await w.post('start', { locator })
        const beginH = await w.post('begin', { operation: refused })
        await w.post('finish', {
          operation: refused,
          proofJSON: JSON.stringify(w.h.possess(beginH.options.challenge)),
        })
        const beginB = await w.post('begin', { operation: refused })
        await w.post('finish', {
          operation: refused,
          proofJSON: JSON.stringify(w.b.register(beginB.options.challenge)),
        })
        assert.equal(
          (await w.http('prepare', { operation: refused })).code,
          400,
          'prepare must refuse when C fee float is below 2x headroom',
        )

        // Restore >= 2x headroom: preparing and approving the same operation succeeds and pauses.
        w.chain.faults.cosignerBalance = 2n * unitCost
        const review = await w.post('prepare', { operation: refused })
        const beginB2 = await w.post('begin', { operation: refused })
        await w.post('finish', {
          operation: refused,
          proofJSON: JSON.stringify(w.b.possess(beginB2.options.challenge)),
        })
        const signature = await w.h.account.sign({ hash: review.digest })
        await w.post('approve', { operation: refused, signature })
        await until(w, () => settledAs(w, wallet, true), 'blocked with >= 2x headroom')
        await until(w, async () => w.state.mail?.purpose === 'notice', 'notice delivered')

        // Drop float to 1x (below 2x): unblocking after veto MUST still succeed.
        w.chain.faults.cosignerBalance = unitCost
        const mail = w.state.mail!
        assert.equal(mail.purpose, 'notice')
        await w.post('veto', { id: mail.id, token: mail.vetoToken })
        await until(w, () => settledAs(w, wallet, false), 'unblock succeeds with 1x headroom')
        assert.equal((await w.post('status', { operation: refused })).phase, 'vetoed')
      } finally {
        await w.close()
      }
    }),
    { seed: seed + 4, numRuns: 1, examples: [[1n]], endOnFailure: true },
  )
})

test('outflow validBefore and generation started_ms anchor to chain time (TLA-1)', slow, async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 29 }), async (earlyOffset) => {
      const w = await world(64096n)

      try {
        const locator = await setup(w)
        const wallet = w.a.key.wallet
        await w.startOutflow()
        const { operation } = await initiate(w, locator)

        // Hold mining so we can inspect the signed outflow transaction in mempool directly.
        w.chain.faults.hold = true
        await until(
          w,
          async () => w.chain.pool.size === 1,
          'blocklist transaction signed and broadcast to pool',
        )
        const lane = await w.outflowLane(wallet)
        assert.equal(lane?.phase, 'sealed')
        w.chain.faults.hold = false
        await until(w, () => settledAs(w, wallet, true), 'blocklist settled')

        // Confirm decideClear trusts only chain timestamps past chain-anchored startedMs + delay.
        const startedChainSec = BigInt(Math.floor(w.now() / 1000))
        const startedMs = Number(startedChainSec) * 1000
        assert.equal(
          decideClear({
            desired: true,
            chain: {
              blocked: true,
              timestamp: startedChainSec + BigInt(outflowWindowSeconds + earlyOffset),
            },
            startedMs,
          }).kind,
          'trust-at',
        )
        assert.equal(
          decideClear({
            desired: true,
            chain: {
              blocked: true,
              timestamp: startedChainSec + BigInt(outflowWindowSeconds + 30),
            },
            startedMs,
          }).kind,
          'confirm',
        )

        // Veto wakes the lane immediately even when parked, and releases cleanly.
        await until(w, async () => w.state.mail?.purpose === 'notice', 'notice delivered')
        const mail = w.state.mail!
        assert.equal(mail.purpose, 'notice')
        await w.post('veto', { id: mail.id, token: mail.vetoToken })
        await until(w, () => settledAs(w, wallet, false), 'released promptly after veto')
        assert.equal((await w.post('status', { operation })).phase, 'vetoed')
      } finally {
        await w.close()
      }
    }),
    { seed: seed + 5, numRuns: 1, examples: [[15]], endOnFailure: true },
  )
})

test("waking a lane needs only the operator role's column grants", slow, async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (wakes) => {
      const w = await world(64097n)

      try {
        const wallet = w.a.key.wallet
        await w.startOutflow()
        await w.underLaneGrants(async (tx) => {
          // The first wake inserts the wallet's lane; every later one updates the lane it made.
          for (let i = 0; i < wakes; i++) await wakeOutflowLane(tx, wallet as Address)

          const lane = await tx.query(
            `SELECT phase,seq::text,blocked,next_ms::text FROM recovery.outflow_lane
             WHERE wallet=$1`,
            [wallet.toLowerCase()],
          )
          assert.deepEqual(lane.rows, [{ phase: 'clear', seq: '0', blocked: false, next_ms: '0' }])
        })
        assert.equal(await w.outflowLane(wallet), null)
      } finally {
        await w.close()
      }
    }),
    { seed: seed + 6, numRuns: 2, examples: [[1], [2]], endOnFailure: true },
  )
})
