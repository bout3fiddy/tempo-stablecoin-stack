// The isolated pool funding broker end to end over its real journal store (PostgreSQL, or PGlite
// without DATABASE_URL), real Tempo transaction encoding and signatures, the production wire
// contract, capability client and host relay socket. Each property replays from its fixed seed.
//
// Send counts are `world.sendCalls`, every invocation of the chain's send whatever its fault,
// never a set of distinct bytes: one signed hash is one network submission.
//
// Negative controls (one-off patches to server/pool-funding/broker.ts, each reverted, all failing
// at the push budget): letting signOnce call KMS without first committing the `signing` marker
// fails "duplicate and concurrent confirmations" with a second signature; broadcasting before
// the `signed` commit fails "stored bytes whose one send never ran" (bytes reach the network
// although the commit's process died); restoring a send of the stored bytes in observe fails
// "duplicate and concurrent confirmations" and "an unclear send is never resent" with a second
// send invocation; dropping both the per-ID faucet guard and the faucet cooldown check fails
// "a low float" with one request ID asking the faucet twice.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test, { after } from 'node:test'
import fc from 'fast-check'
import { TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, toHex } from 'viem'
import { relayHandler } from '../../deploy/pool-broker/relay.ts'
import { runs } from '../../sim/budget.ts'
import { poolBroker } from '../../server/pool-funding/broker.ts'
import { poolFundingCapability } from '../../server/pool-funding/capability.ts'
import {
  BrokerBusy,
  BrokerRefusedInvoke,
  type BrokerReply,
} from '../../server/pool-funding/contract.ts'
import { brokerJournal, unhaltLane, type RecordStore } from '../../server/pool-funding/journal.ts'
import {
  bindFloat,
  cooldownSeconds,
  daySeconds,
  floatRequiredUnits,
  manifestPins,
  mintsPerDay,
  sendMarginSeconds,
  signingDigest,
} from '../../server/pool-funding/terms.ts'
import {
  brokerFor,
  closeDatabase,
  controlledWorld,
  database,
  faultyStore,
  hostRelay,
  laneOf,
  manifestBytes,
  manifestDigest,
  postgresRecords,
  type World,
} from './world.test-support.ts'

after(closeDatabase)

const fund = (w: World, store: RecordStore, id: string) =>
  brokerFor(w, store).handle({ requestId: id, action: 'fund' })

const status = (w: World, store: RecordStore, id: string) =>
  brokerFor(w, store).handle({ requestId: id, action: 'status' })

/** Advances time and the chain until the request leaves `pending`, within a bounded budget. */
async function settle(
  w: World,
  store: RecordStore,
  id: string,
  stepSeconds = 10,
  rounds = 24,
  read = status,
) {
  let reply: BrokerReply = await read(w, store, id)

  for (let round = 0; round < rounds && reply.outcome === 'pending'; round++) {
    w.mine()
    w.advance(stepSeconds)
    reply = await read(w, store, id)
  }

  return reply
}

/** How often each signed transaction reached the chain's send, whatever its answer. */
const sendsOf = (w: World, bytes: string | null) =>
  w.world.sendCalls.filter((call) => call.bytes === bytes).length

/** Every send invocation carried distinct bytes: nothing signed was ever submitted twice. */
function assertEachSentOnce(w: World) {
  const bytes = w.world.sendCalls.map((call) => call.bytes)
  assert.equal(new Set(bytes).size, bytes.length, 'signed bytes were submitted twice')
}

const freshStore = async () => postgresRecords(await database(), randomUUID())

/** A fresh broker instance (a cold process) whose KMS stand-in logs every digest it signs. */
function loggedBroker(w: World, store: RecordStore, signed: string[]) {
  return poolBroker({
    pins: w.pins,
    journal: brokerJournal(store),
    chain: w.chain,
    sign: async (digest) => {
      signed.push(toHex(digest))
      return w.kms(digest)
    },
    faucet: w.faucet,
    now: () => w.world.seconds,
  })
}

test('wrong terms and malformed requests are refused before any signature', async () => {
  const wrong = fc.constantFrom('chain', 'code', 'pool', 'no-lp', 'tip', 'base', 'gas', 'liquidity')

  await fc.assert(
    fc.asyncProperty(
      wrong,
      fc.bigInt({ min: 1n, max: 1n << 64n }),
      fc.integer({ min: 1, max: 4 }),
      async (fault, k, repeats) => {
        const w = controlledWorld()
        const s = w.world

        if (fault === 'chain') s.chainId = 4_217 + Number(k % 1_000n)
        else if (fault === 'code') s.codeHash = keccak256(toHex(k))
        else if (fault === 'pool') s.poolId = keccak256(toHex(k))
        else if (fault === 'no-lp') s.history[0]!.shares = 0n
        else if (fault === 'tip') s.tip = 5_000_000_000n + k
        else if (fault === 'base') s.baseFee = 50_000_000_000n + k
        else if (fault === 'gas') s.gasEstimate = 413_000n + k
        else s.liquidity = 0n

        const store = await freshStore()
        const id = randomUUID()

        // Every repeated confirmation reports the same refusal and signs nothing.
        for (let n = 0; n < repeats; n++) {
          const reply = await fund(w, store, id)
          assert.equal(reply.outcome, 'refused', `${fault}: ${JSON.stringify(reply)}`)
          assert.equal(reply.stage, 'refused')
          assert.equal(reply.transaction, null)
          assert.ok(reply.notice)
        }

        assert.equal(s.signatures, 0)
        assert.equal(s.sent.length, 0)
        const lane = await laneOf(store)
        assert.deepEqual(lane?.reservations, [], 'a refusal consumes no daily slot')
        assert.equal(lane?.inFlight, null)
      },
    ),
    { seed: 0x9001, numRuns: runs(12, 120) },
  )

  // Only a request ID and an action are accepted: never bytes, digests, addresses or amounts.
  const w = controlledWorld()
  const store = await freshStore()
  const smuggled = fc.constantFrom('bytes', 'digest', 'to', 'amount', 'address', 'gas', 'treasury')
  const malformed = fc.oneof(
    fc
      .tuple(smuggled, fc.string({ maxLength: 40 }))
      .map(([key, value]) => ({ requestId: randomUUID(), action: 'fund', [key]: value })),
    fc.record({ requestId: fc.string({ maxLength: 40 }), action: fc.constant('fund') }),
    fc.record({
      requestId: fc.constant(randomUUID().toUpperCase()),
      action: fc.constantFrom('fund', 'status'),
    }),
    fc.record({
      requestId: fc.constant(randomUUID()),
      action: fc.string().filter((a) => a !== 'fund' && a !== 'status'),
    }),
    fc.anything(),
  )

  await fc.assert(
    fc.asyncProperty(malformed, async (input) => {
      const reply = await brokerFor(w, store).handle(input)
      assert.equal(reply.outcome, 'refused')
      assert.equal(reply.stage, 'absent')
    }),
    { seed: 0x9002, numRuns: runs(40, 400) },
  )
  assert.equal(await laneOf(store), null, 'nothing was journaled')
  assert.equal(w.world.signatures, 0)

  // The float is a separate identity, and the manifest must be the reviewed one.
  assert.throws(() => bindFloat(w.pins, w.pins.treasury), /must differ/)
  assert.throws(() => manifestPins(manifestBytes, '0'.repeat(64)), /reviewed digest/)
  const edited = JSON.parse(manifestBytes.toString())
  edited.lpCapability.token = edited.feeRoute.validatorToken
  const bytes = Buffer.from(JSON.stringify(edited))
  const digest = createHash('sha256').update(bytes).digest('hex')
  assert.throws(() => manifestPins(bytes, digest), /token pair/)
  assert.ok(manifestPins(manifestBytes, manifestDigest).treasury)
})

test('duplicate and concurrent confirmations sign and send at most one mint', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 5 }),
      fc.boolean(),
      fc.subarray([0, 1, 2, 3, 4, 5, 6]),
      fc.option(fc.integer({ min: 0, max: 6 })),
      fc.constantFrom('ok', 'fail-before', 'fail-after'),
      fc.integer({ min: 0, max: 3 }),
      async (confirmations, concurrent, lostAcks, crash, send, finalityLag) => {
        const w = controlledWorld({ finalityLag })
        w.world.faults.send = send as World['world']['faults']['send']
        const store = await freshStore()

        // Writes: accept, reserve, mark signing, store bytes, then finality; any may crash.
        const flaky = faultyStore(store, {
          lostAcks: new Set(lostAcks),
          crashBefore: new Set(crash === null ? [] : [crash]),
        })
        const id = randomUUID()
        const confirm = () => fund(w, flaky, id)
        const replies: BrokerReply[] = []

        if (concurrent)
          replies.push(...(await Promise.all(Array.from({ length: confirmations }, confirm))))
        else for (let n = 0; n < confirmations; n++) replies.push(await confirm())

        for (const reply of replies) {
          assert.equal(reply.requestId, id)
          assert.notEqual(reply.outcome, 'refused', JSON.stringify(reply))
        }

        // After an unknown reply the caller confirms the same ID again, as the service does.
        w.world.faults.send = 'ok'
        await fund(w, store, id)
        const final = await settle(w, store, id)
        assert.ok(['final', 'expired'].includes(final.outcome), JSON.stringify(final))
        assert.ok(w.world.signatures <= 1, 'KMS signed at most once')
        const calls = w.world.sendCalls
        assert.ok(calls.length <= 1, `the chain's send was invoked ${calls.length} times`)
        assert.ok(w.world.sent.length <= 1, 'the node received at most one submission')
        const stored = (await brokerJournal(store).read(id)).request!.value

        if (calls.length) assert.equal(calls[0]!.bytes, stored.bytes, 'only stored bytes are sent')

        // A first send that never reached the node is not repeated, even once sends succeed.
        if (calls[0]?.fault === 'fail-before') assert.equal(final.outcome, 'expired')

        const included = [...w.world.included.values()]
        assert.equal(included.length, final.outcome === 'final' ? 1 : 0)

        if (final.outcome === 'final') {
          assert.equal(final.transaction, included[0]!.transactionHash)
          assert.deepEqual(final.effects, {
            block: String(included[0]!.blockNumber),
            liquidity: String(w.world.liquidity),
            feeUnits: String(w.world.feeUnits),
            validatorUnits: '100000',
          })
          assert.equal(w.floatState().shares, 12_499_000n + w.world.liquidity)
        } else {
          assert.equal(w.floatState().nonce, 0, 'an expired request consumed no nonce')
          assert.match(final.notice ?? '', /nothing was (sent|signed|spent)/)
        }

        const lane = (await laneOf(store))!
        assert.equal(lane.inFlight, null)
        assert.equal(lane.nonce, w.floatState().nonce)

        // Later confirmations reconcile from the journal and change nothing.
        const signatures = w.world.signatures
        const again = await fund(w, store, id)
        assert.equal(again.outcome, final.outcome)
        assert.equal(again.transaction, final.transaction)
        assert.equal(w.world.signatures, signatures)
      },
    ),
    { seed: 0x9003, numRuns: runs(30, 300) },
  )
})

test('stored bytes whose one send never ran are never sent; they expire unspent', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 4 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 3 }),
      async (repeats, concurrent, finalityLag) => {
        const w = controlledWorld({ finalityLag })
        const store = await freshStore()

        // The `signed` commit lands, then its process dies before sending: the caller only
        // sees an error, so the journal holds bytes that never reached the network.
        let dying = true
        const fragile: RecordStore = {
          read: (keys) => store.read(keys),
          write: async (entries) => {
            const ok = await store.write(entries)

            if (dying && entries.some((e) => e.body.includes('"stage":"signed"'))) {
              dying = false
              throw new Error('the process died after storing the bytes')
            }

            return ok
          },
        }
        const [id, other] = [randomUUID(), randomUUID()]
        assert.equal((await fund(w, fragile, id)).outcome, 'pending')
        const stored = (await brokerJournal(store).read(id)).request!.value
        assert.equal(stored.stage, 'signed')
        assert.equal(w.world.sendCalls.length, 0)

        // Restarted processes confirm and read it, and confirm another ID behind it.
        for (let n = 0; n < repeats; n++) {
          const calls = [() => fund(w, store, id), () => status(w, store, id)]
          calls.push(
            () => fund(w, store, other),
            () => status(w, store, other),
          )

          if (concurrent) await Promise.all(calls.map((call) => call()))
          else for (const call of calls) await call()

          w.mine()
          w.advance(10)
        }

        assert.equal(sendsOf(w, stored.bytes), 0, 'recovery sent bytes its winner never sent')
        const expired = await settle(w, store, id)
        assert.equal(expired.outcome, 'expired', JSON.stringify(expired))
        assert.match(expired.notice ?? '', /nothing was spent/)
        assert.equal(expired.transaction, stored.hash)
        assert.equal(sendsOf(w, stored.bytes), 0)
        assert.equal(w.world.signatures, 1)
        assert.equal(w.floatState().nonce, 0)
        assert.deepEqual([(await laneOf(store))!.nonce, (await laneOf(store))!.inFlight], [0, null])

        // The lane recovers: the next request reuses the nonce and is sent exactly once.
        w.advance(cooldownSeconds)
        const next = randomUUID()
        await fund(w, store, next)
        const minted = await settle(w, store, next)
        assert.equal(minted.outcome, 'final', JSON.stringify(minted))
        const nextBytes = (await brokerJournal(store).read(next)).request!.value.bytes
        assert.equal(sendsOf(w, nextBytes), 1)
        assert.equal(w.floatState().nonce, 1)
        assertEachSentOnce(w)
      },
    ),
    { seed: 0x900b, numRuns: runs(10, 100) },
  )
})

test('interrupted signing never signs again; unstored bytes expire provably unsent', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('fail', 'lose-reply', 'wrong-key'),
      fc.integer({ min: 1, max: 4 }),
      fc.subarray([0, 1, 2, 3]),
      async (kms, repeats, crashes) => {
        const w = controlledWorld()
        w.world.faults.kms = kms as World['world']['faults']['kms']
        const store = await freshStore()
        const id = randomUUID()
        const first = await fund(w, store, id)
        const signedOnce = kms === 'fail' ? 0 : 1
        assert.equal(w.world.signatures, signedOnce)

        // Repeats, restarts and crashed writes before the expiry neither sign nor send.
        for (let n = 0; n < repeats; n++) {
          w.advance(5)
          const flaky = faultyStore(store, { crashBefore: new Set(crashes) })
          await fund(w, flaky, id)
        }

        assert.equal(w.world.signatures, signedOnce, 'no second signature')
        assert.equal(w.world.sendCalls.length, 0)

        if (kms === 'wrong-key') {
          assert.equal(first.outcome, 'refused')
          assert.match(first.notice ?? '', /not the bound float key/)
          const lane = (await laneOf(store))!
          assert.ok(lane.halted, 'a foreign key halts the lane')
          w.advance(cooldownSeconds + 1)
          w.world.faults.kms = 'ok'
          const next = await fund(w, store, randomUUID())
          assert.equal(next.outcome, 'refused')
          assert.match(next.notice ?? '', /halted/)
          assert.equal(w.world.signatures, 1)
          return
        }

        assert.equal(first.outcome, 'pending')
        assert.equal(first.stage, 'signing')
        const expired = await settle(w, store, id)
        assert.equal(expired.outcome, 'expired')
        assert.match(expired.notice ?? '', /nothing was sent/)
        assert.equal(w.world.signatures, signedOnce)
        assert.equal(w.floatState().nonce, 0)

        // The lane recovers: the next request mints with the same nonce.
        w.world.faults.kms = 'ok'
        w.advance(cooldownSeconds)
        const next = randomUUID()
        await fund(w, store, next)
        const minted = await settle(w, store, next)
        assert.equal(minted.outcome, 'final', JSON.stringify(minted))
        assert.equal(w.world.signatures, signedOnce + 1)
        assert.equal(w.floatState().nonce, 1)
      },
    ),
    { seed: 0x9004, numRuns: runs(12, 120) },
  )
})

test('the cooldown and the rolling daily mint cap hold across restarts', async () => {
  const gap = fc.constantFrom(1, 30, 59, 61, 600, 3_600, 7_200, 43_200)

  await fc.assert(
    fc.asyncProperty(fc.array(gap, { minLength: 11, maxLength: 16 }), async (gaps) => {
      const w = controlledWorld()
      const store = await freshStore()
      const open = new Set<string>()
      const outcomes = new Map<string, BrokerReply>()

      const poll = async () => {
        for (const id of open) {
          const reply = await status(w, store, id)
          outcomes.set(id, reply)

          if (reply.outcome !== 'pending') open.delete(id)
        }
      }

      for (const seconds of gaps) {
        w.advance(seconds)
        await poll()
        const id = randomUUID()
        outcomes.set(id, await fund(w, store, id))
        open.add(id)
        w.mine()
        w.advance(1)
        await poll()
      }

      for (let round = 0; round < 12 && open.size; round++) {
        w.advance(cooldownSeconds)
        await poll()
        w.mine()
        w.advance(1)
        await poll()
      }

      const minted = [...w.world.included.values()]
        .map((r) => Number(r.blockNumber))
        .sort((a, b) => a - b)
      const finals = [...outcomes.values()].filter((r) => r.outcome === 'final')
      assert.equal(finals.length, minted.length)
      assert.equal(w.world.signatures, minted.length)
      assert.equal(w.world.sendCalls.length, minted.length, 'one send per signed mint')

      for (let i = 1; i < minted.length; i++)
        assert.ok(minted[i]! - minted[i - 1]! >= cooldownSeconds, 'one mint per cooldown')

      for (const start of minted)
        assert.ok(
          minted.filter((t) => t >= start && t < start + daySeconds).length <= mintsPerDay,
          'at most ten mints in any 24 hours',
        )

      for (const reply of outcomes.values())
        assert.ok(['final', 'refused'].includes(reply.outcome), JSON.stringify(reply))
    }),
    { seed: 0x9005, numRuns: runs(6, 60) },
  )
})

test('a low float is faucet-funded once per cooldown, never from the treasury', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.bigInt({ min: 0n, max: floatRequiredUnits - 1n }),
      fc.constantFrom('ok', 'fail', 'lose-reply'),
      fc.integer({ min: 1, max: 3 }),
      fc.array(fc.integer({ min: 1, max: 1_800 }), { minLength: 4, maxLength: 12 }),
      async (balance, faucet, requests, steps) => {
        const w = controlledWorld({ floatBalance: balance })
        w.world.faults.faucet = faucet as World['world']['faults']['faucet']
        const store = await freshStore()
        const ids = Array.from({ length: requests }, () => randomUUID())
        const start = w.world.seconds

        // Each call is a cold process whose faucet records the request ID it serves.
        const asked = new Map<string, number>()
        const attributed = (action: 'fund' | 'status') => (_: World, s: RecordStore, id: string) =>
          poolBroker({
            pins: w.pins,
            journal: brokerJournal(s),
            chain: w.chain,
            sign: w.kms,
            faucet: async (account) => {
              asked.set(id, (asked.get(id) ?? 0) + 1)
              return w.faucet(account)
            },
            now: () => w.world.seconds,
          }).handle({ requestId: id, action })

        // Every visitor keeps confirming while the float is low: no storm of faucet requests.
        for (const seconds of steps) {
          for (const id of ids) await attributed('fund')(w, store, id)

          w.mine()
          w.advance(seconds)
        }

        const replies = []

        for (const id of ids) replies.push(await settle(w, store, id, 60, 20, attributed('status')))

        const calls = w.world.faucetCalls

        // An unknown faucet answer is never followed by a second request for the same ID.
        for (const [id, count] of asked) assert.equal(count, 1, `${id} asked the faucet twice`)

        assert.equal(
          [...asked.values()].reduce((sum, n) => sum + n, 0),
          calls.length,
        )
        const elapsed = w.world.seconds - start
        assert.ok(calls.length >= 1, 'a low float asks the faucet')
        assert.ok(
          calls.every((c) => c.account === w.pins.float),
          'only the float is funded',
        )
        assert.ok(calls.length <= 1 + Math.floor(elapsed / 3_600))

        for (let i = 1; i < calls.length; i++)
          assert.ok(calls[i]!.at - calls[i - 1]!.at >= 3_600, 'one faucet request per hour')

        for (const c of calls)
          assert.ok(calls.filter((d) => d.at >= c.at && d.at < c.at + daySeconds).length <= 3)

        assert.ok(w.floatState().balance >= 0n)
        assert.ok(
          [...w.world.included.values()].every((r) => r.from === w.pins.float),
          'nothing is ever sent from the treasury',
        )

        // A request that waited past its window is refused, having signed nothing.
        for (const reply of replies) {
          assert.ok(['final', 'refused'].includes(reply.outcome), JSON.stringify(reply))

          if (reply.outcome === 'refused')
            assert.match(reply.notice ?? '', /Waited too long|allowance is used/)
        }

        if (faucet === 'fail') {
          assert.equal(w.world.signatures, 0, 'nothing is signed for an unfunded float')
          assert.ok(
            replies.every((r) => r.outcome === 'refused'),
            JSON.stringify(replies),
          )
          return
        }

        // Funded once, the float serves the next confirmed request without another grant.
        const granted = calls.length
        const next = randomUUID()
        await fund(w, store, next)
        assert.equal((await settle(w, store, next, 60, 5)).outcome, 'final')
        assert.equal(w.world.faucetCalls.length, granted)
        assert.equal(w.world.signatures, w.world.included.size)
      },
    ),
    { seed: 0x9006, numRuns: runs(10, 100) },
  )
})

test('an unclear send is never resent; only finality or expiry resolves its hash', async () => {
  const sendFault = fc.constantFrom('ok', 'fail-before', 'fail-after') as fc.Arbitrary<
    World['world']['faults']['send']
  >

  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('land', 'revert', 'never', 'wrong-recipient', 'nonce-moved'),
      sendFault,
      fc.array(fc.tuple(sendFault, fc.boolean()), { minLength: 1, maxLength: 5 }),
      fc.integer({ min: 0, max: 3 }),
      async (mode, first, reads, finalityLag) => {
        const w = controlledWorld({ finalityLag })
        const store = await freshStore()
        const [id, other] = [randomUUID(), randomUUID()]
        w.world.faults.send = first
        const funded = await fund(w, store, id)
        assert.deepEqual([funded.outcome, funded.stage], ['pending', 'signed'])
        assert.match(funded.notice ?? '', first === 'ok' ? /^Sent once/ : /unclear; it is never/)
        assert.equal(w.world.sendCalls.length, 1)
        const hash = funded.transaction
        assert.ok(hash)

        // Restarted processes read and confirm this ID, and confirm another one, concurrently
        // and under any send fault: the holder of the lane is observed, never sent again.
        for (const [send, withOther] of reads) {
          w.advance(5)
          w.world.faults.send = send
          const [read, ...rest] = await Promise.all([
            status(w, store, id),
            fund(w, store, id),
            ...(withOther ? [fund(w, store, other), status(w, store, other)] : []),
          ])
          assert.equal(read!.outcome, 'pending')
          assert.match(read!.notice ?? '', /sent at most once; never resent/)
          assert.equal(read!.transaction, hash)
          assert.ok(rest.every((r) => r.outcome !== 'final'))
          assert.equal(w.world.sendCalls.length, 1, 'a read or a recovery sent again')
        }

        // Never included: the node drops what it held. Sends would now succeed; none may run.
        if (mode === 'never' || mode === 'nonce-moved') w.world.mempool.clear()

        w.world.faults.send = 'ok'

        if (mode === 'revert') w.world.faults.inclusion = 'revert'

        if (mode === 'wrong-recipient') w.world.faults.inclusion = 'wrong-recipient'

        if (mode === 'nonce-moved') w.moveNonce()

        const reply = await settle(w, store, id, 20, 30)
        assert.equal(w.world.signatures, 1)
        assert.equal(w.world.sendCalls.length, 1, 'the one hash was submitted again')
        assert.equal(reply.transaction, hash, 'reconciled by the stored hash')
        const lane = (await laneOf(store))!

        // Bytes that never reached the node cannot land; an unclear answer that did can.
        const reached = first !== 'fail-before'
        const expected =
          mode === 'nonce-moved'
            ? 'unknown'
            : mode === 'never' || !reached
              ? 'expired'
              : { land: 'final', revert: 'reverted', 'wrong-recipient': 'unknown' }[mode]
        assert.equal(reply.outcome, expected, JSON.stringify(reply))

        if (mode === 'land' && reached) {
          assert.equal(lane.nonce, 1)
          assert.equal(w.floatState().shares, 12_499_000n + w.world.liquidity)
        } else if (mode === 'revert' && reached) {
          assert.equal(reply.outcome, 'reverted')
          assert.deepEqual(reply.effects, {
            block: reply.effects!.block,
            liquidity: '0',
            feeUnits: String(w.world.feeUnits),
            validatorUnits: '0',
          })
          assert.equal(lane.nonce, 1)
          assert.equal(w.floatState().shares, 12_499_000n)
        } else if (expected === 'expired') {
          assert.match(reply.notice ?? '', /nothing was spent/)
          assert.equal(lane.nonce, 0)
          assert.equal(w.floatState().nonce, 0)
          assert.equal(w.world.included.size, 0)
        } else {
          assert.equal(reply.outcome, 'unknown', JSON.stringify(reply))
          assert.equal(reply.stage, 'uncertain')
          assert.ok(lane.halted, 'an impossible chain state halts the lane')
          w.advance(cooldownSeconds)
          const next = await fund(w, store, randomUUID())
          assert.equal(next.outcome, 'refused')
          assert.equal(w.world.signatures, 1)
        }

        assert.equal(lane.inFlight, null)
      },
    ),
    { seed: 0x9007, numRuns: runs(15, 150) },
  )
})

// The operator's un-halt (deploy/pool-broker/unhalt.ts). A halt after a moved nonce or wrong
// effects clears only at the version the operator reviewed, never while the float has an
// unfinalized transaction, and resumes on the finalized nonce: the next top-up signs and lands.
test('an un-halt clears only the reviewed halt and resumes on the finalized nonce', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('nonce-moved', 'wrong-recipient'),
      fc.integer({ min: 0, max: 3 }),
      async (mode, finalityLag) => {
        const w = controlledWorld({ finalityLag })
        const store = await freshStore()
        const journal = brokerJournal(store)
        const lane = async () => (await journal.read(randomUUID())).lane!
        const nonces = async () => {
          const f = await w.chain.float((await w.chain.finalized()).number)
          return { finalized: f.nonce, pending: f.pendingNonce }
        }
        const id = randomUUID()
        assert.equal((await fund(w, store, id)).stage, 'signed')

        if (mode === 'nonce-moved') {
          w.world.mempool.clear()
          w.moveNonce()
        } else w.world.faults.inclusion = 'wrong-recipient'

        assert.equal((await settle(w, store, id, 20, 30)).stage, 'uncertain')
        const halted = await lane()
        assert.ok(halted.value.halted, 'the lane halts')
        await assert.rejects(unhaltLane(journal, nonces, halted.version - 1), /review it again/)

        // A request accepted after the review moves the lane: that review no longer clears it.
        assert.equal((await fund(w, store, randomUUID())).outcome, 'refused')
        const reviewed = await lane()
        assert.ok(reviewed.version > halted.version && reviewed.value.halted)
        await assert.rejects(unhaltLane(journal, nonces, halted.version), /review it again/)

        // A float transaction not yet final keeps the halt.
        w.world.mempool.set('0x01', '0x76')
        await assert.rejects(unhaltLane(journal, nonces, reviewed.version), /unfinalized/)
        w.world.mempool.clear()
        w.world.faults.inclusion = 'mint'
        w.advance(finalityLag + 1)
        const done = await unhaltLane(journal, nonces, reviewed.version)
        const chainNonce = w.floatState().nonce
        assert.deepEqual(done, {
          cleared: reviewed.value.halted,
          nonce: chainNonce,
          version: reviewed.version + 1,
        })
        await assert.rejects(unhaltLane(journal, nonces, done.version), /not halted/)

        w.advance(cooldownSeconds)
        const next = randomUUID()
        assert.equal((await fund(w, store, next)).stage, 'signed')
        const resumed = await settle(w, store, next)
        assert.equal(resumed.outcome, 'final', JSON.stringify(resumed))
        assert.equal(w.world.signatures, 2)
        const after = await lane()
        assert.equal(after.value.halted, null)
        assert.equal(after.value.nonce, chainNonce + 1)
      },
    ),
    { seed: 0x0a17, numRuns: runs(6, 40) },
  )
})

test('the app reaches the broker only by request ID, through the host relay', async () => {
  const w = controlledWorld()
  const store = await freshStore()
  const relay = await hostRelay(
    relayHandler(async (payload) => JSON.stringify(await brokerFor(w, store).handle(payload))),
  )
  const invoke = relay.invoke

  try {
    const smuggled = fc.constantFrom('bytes', 'digest', 'to', 'amount', 'address', 'fee')
    const forged = fc.oneof(
      fc
        .tuple(smuggled, fc.string({ maxLength: 60 }))
        .map(([key, value]) =>
          JSON.stringify({ requestId: randomUUID(), action: 'fund', [key]: value }),
        ),
      fc.constant(JSON.stringify({ requestId: randomUUID() })),
      fc.constant(JSON.stringify([randomUUID(), 'fund'])),
      fc.string({ minLength: 257, maxLength: 400 }).map((s) => s.replaceAll('\n', ' ')),
      fc.string({ maxLength: 80 }).map((s) => s.replaceAll('\n', ' ')),
    )

    await fc.assert(
      fc.asyncProperty(forged, async (payload) => {
        await assert.rejects(invoke(payload), BrokerRefusedInvoke)
      }),
      { seed: 0x9008, numRuns: runs(25, 250) },
    )
    assert.equal(await laneOf(store), null, 'no forged request reached the journal')

    // The capability sends the ID alone; the reply is the broker's checked status.
    const capability = poolFundingCapability(invoke)
    const id = randomUUID()
    const accepted = await capability.fund(id)
    assert.equal(accepted.outcome, 'pending')
    w.mine()
    w.advance(1)
    const final = await capability.status(id)
    assert.equal(final.outcome, 'final', JSON.stringify(final))
    assert.equal(final.effects?.validatorUnits, '100000')
    assert.equal(w.world.signatures, 1)
    assert.equal(w.world.sendCalls.length, 1)
    await assert.rejects(capability.fund('not-a-request-id'), /Invalid request ID/)

    // A busy broker and a stopped relay are reported as unknown and certainly unsent, never as
    // an outcome; a broker that ran but whose answer was lost is unknown and may have run.
    const busy = await hostRelay(
      relayHandler(async () => {
        throw new BrokerBusy('throttled')
      }),
    )
    const throttled = await poolFundingCapability(busy.invoke).fund(id)
    await busy.close()
    assert.deepEqual([throttled.outcome, throttled.stage], ['unknown', 'unsent'])
    assert.match(throttled.notice ?? '', /busy/)
    const lost = await hostRelay(
      relayHandler(async (payload) => {
        await brokerFor(w, store).handle(payload)
        throw new Error('reply lost')
      }),
    )
    const unknown = await poolFundingCapability(lost.invoke).status(id)
    await lost.close()
    assert.deepEqual([unknown.outcome, unknown.stage], ['unknown', 'unreachable'])

    // The capability never reports a client-side stage as the broker's: a reply naming one is
    // unreadable, not an outcome.
    const forgedStage = await poolFundingCapability(async () =>
      JSON.stringify({ ...final, stage: 'unsent', outcome: 'unknown' }),
    ).status(id)
    assert.deepEqual(
      [forgedStage.stage, forgedStage.notice],
      ['unreachable', 'The pool funding broker answered unexpectedly'],
    )

    // One process holds at most two broker calls open; a third is answered unsent at once.
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => (release = resolve))
    let invoked = 0
    const slow = poolFundingCapability(async (payload) => {
      invoked++
      await held
      return JSON.stringify(await brokerFor(w, store).handle(payload))
    })
    const open = [slow.status(id), slow.status(id)]
    const third = await slow.status(id)
    assert.deepEqual([third.stage, invoked], ['unsent', 2])
    release()
    assert.deepEqual(
      (await Promise.all(open)).map((r) => r.outcome),
      ['final', 'final'],
    )
  } finally {
    await relay.close()
  }

  const stopped = await poolFundingCapability(invoke).status(randomUUID())
  assert.deepEqual([stopped.outcome, stopped.stage], ['unknown', 'unsent'])
  assert.match(stopped.notice ?? '', /not reachable/)
})

test('a status read never signs for another request; it only expires a lapsed one', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 6 }),
      fc.constantFrom(1, 15, 40, 90),
      fc.option(fc.integer({ min: 0, max: 5 })),
      async (reads, gap, ownPoll) => {
        const w = controlledWorld()
        const store = await freshStore()
        const signed: string[] = []
        const call = (id: string, action: 'fund' | 'status') =>
          loggedBroker(w, fragile, signed).handle({ requestId: id, action })

        // While set, every `signing` marker write crashes first: the request keeps its
        // reservation and the lane, as when its process dies right before KMS.
        let crashing = true
        const fragile: RecordStore = {
          read: (keys) => store.read(keys),
          write: async (entries) => {
            if (crashing && entries.some((e) => e.body.includes('"stage":"signing"')))
              throw new Error('crashed before the signing marker')

            return store.write(entries)
          },
        }

        // A reserves the lane and dies; B is accepted behind it (its fund also tried A).
        const [a, b] = [randomUUID(), randomUUID()]
        assert.equal((await call(a, 'fund')).outcome, 'pending')
        await call(b, 'fund')
        crashing = false
        const held = (await brokerJournal(store).read(a)).request!.value
        assert.equal(held.stage, 'reserved')
        assert.equal((await brokerJournal(store).read(b)).request!.value.stage, 'waiting')
        const aDigest = toHex(signingDigest(w.pins, held.terms!))

        // B's visitor polls; A's own visitor may poll once. Only A's own read, while A is still
        // valid, signs A.
        let ownSigned = false

        for (let n = 0; n < reads; n++) {
          if (ownPoll === n) {
            ownSigned = w.world.seconds + sendMarginSeconds < held.terms!.validBefore
            await call(a, 'status')
          }

          const before = signed.length
          await call(b, 'status')
          assert.ok(!signed.slice(before).includes(aDigest), 'a status read signed another ID')
          w.mine()
          w.advance(gap)
        }

        // Settled by B's reads alone: A ends without ever being signed unless A asked.
        for (let round = 0; round < 40; round++) {
          if ((await call(b, 'status')).outcome !== 'pending') break

          w.mine()
          w.advance(20)
        }

        assert.equal(signed.filter((d) => d === aDigest).length, ownSigned ? 1 : 0)
        assert.equal(new Set(signed).size, signed.length, 'no digest is signed twice')
        assertEachSentOnce(w)
        const stageOf = async (id: string) => (await brokerJournal(store).read(id)).request!.value
        const [finalA, finalB] = [await stageOf(a), await stageOf(b)]

        if (!ownSigned) assert.equal(finalA.hash, null, 'A was never signed')

        assert.ok(['final', 'expired'].includes(finalA.stage), finalA.stage)
        assert.ok(['final', 'expired', 'refused'].includes(finalB.stage), finalB.stage)
        assert.equal((await laneOf(store))!.inFlight, null)
      },
    ),
    { seed: 0x9009, numRuns: runs(12, 120) },
  )
})

test('mixed IDs from concurrent cold processes keep one lane and one nonce order', async () => {
  const call = fc.tuple(fc.nat(7), fc.boolean())
  const round = fc.tuple(
    fc.array(call, { minLength: 1, maxLength: 6 }),
    fc.constantFrom(0, 1, 30, 61),
  )

  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 5 }),
      fc.array(round, { minLength: 2, maxLength: 8 }),
      fc.subarray(
        Array.from({ length: 40 }, (_, n) => n),
        { maxLength: 6 },
      ),
      fc.integer({ min: 0, max: 2 }),
      async (count, rounds, lostAcks, finalityLag) => {
        const w = controlledWorld({ finalityLag })
        const store = await freshStore()
        const flaky = faultyStore(store, { lostAcks: new Set(lostAcks) })
        const ids = Array.from({ length: count }, () => randomUUID())
        const signed: string[] = []

        // Each call is its own cold process; calls of a round run concurrently, some of them
        // losing their journal acknowledgements, for any mix of IDs and actions.
        for (const [calls, gap] of rounds) {
          await Promise.all(
            calls.map(([i, isFund]) =>
              loggedBroker(w, flaky, signed).handle({
                requestId: ids[i % count]!,
                action: isFund ? 'fund' : 'status',
              }),
            ),
          )
          w.mine()
          w.advance(gap)
        }

        // Every ID is confirmed once more, then each is read until it leaves `pending`.
        for (const id of ids)
          await loggedBroker(w, store, signed).handle({ requestId: id, action: 'fund' })

        const outcome = new Map<string, BrokerReply>()

        for (let n = 0; n < 40 && outcome.size < count; n++) {
          for (const id of ids) {
            if (outcome.has(id)) continue

            const reply = await loggedBroker(w, store, signed).handle({
              requestId: id,
              action: 'status',
            })

            if (reply.outcome !== 'pending') outcome.set(id, reply)
          }

          w.mine()
          w.advance(cooldownSeconds + 1)
        }

        assert.equal(outcome.size, count, 'every request reached an outcome')

        for (const reply of outcome.values())
          assert.ok(['final', 'expired', 'refused'].includes(reply.outcome), JSON.stringify(reply))

        // One signature per digest; one network transaction per nonce; nonces in order.
        assert.equal(new Set(signed).size, signed.length, 'a digest was signed twice')
        assertEachSentOnce(w)
        assert.ok(w.world.sendCalls.length <= signed.length, 'only signed bytes are sent')
        const sent = w.world.sendCalls.map(({ bytes }) =>
          Number(TxEnvelopeTempo.deserialize(bytes as `0x76${string}`).nonce),
        )
        assert.equal(new Set(sent).size, sent.length, 'two transactions shared a nonce')
        const finals = [...outcome.values()].filter((r) => r.outcome === 'final')
        assert.equal(finals.length, w.world.included.size)
        assert.equal(w.floatState().nonce, w.world.included.size)

        const minted = [...w.world.included.values()]
          .map((r) => Number(r.blockNumber))
          .sort((x, y) => x - y)

        for (let i = 1; i < minted.length; i++)
          assert.ok(minted[i]! - minted[i - 1]! >= cooldownSeconds, 'one mint per cooldown')

        assert.ok(minted.length <= mintsPerDay)
        const lane = (await laneOf(store))!
        assert.deepEqual(
          [lane.inFlight, lane.halted, lane.nonce ?? 0],
          [null, null, w.floatState().nonce],
        )
      },
    ),
    { seed: 0x900a, numRuns: runs(8, 80) },
  )
})
