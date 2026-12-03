// RECOVERY_DATABASE_URL: disposable loopback demousd_recovery, never the application ledger.
// node --import tsx --test integration/recovery-service/journey.database.test.ts
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { TxEnvelopeTempo } from 'ox/tempo'
import { keccak256, zeroHash } from 'viem'
import { vetoDelayMs } from '../../shared/protocol/recovery-service.ts'
import { recoveryDatabase } from '../../server/recovery-store/database.ts'
import { fixtureUrl } from '../recovery-store/world.ts'
import { sponsorSessionName } from './sponsor.ts'
import { classifyWorkerError } from '../../server/recovery-service/index.ts'
import { RecoveryRefusal } from '../../server/recovery-store/database.ts'
import { ceremony, initiate, setup, type World } from './flows.ts'
import { world } from './world.ts'

// Refuse an overlong Unix socket after the peer has acquired its session-private SQL journal.
// Regression: a rejected world used to leave both its directory and its peer session alive.
async function refusedSocket(prefixLength: number) {
  const root = await mkdtemp(join(tmpdir(), 'r'.repeat(prefixLength)))

  try {
    await assert.rejects(world(64083n, root), /Recovery fixture socket bind: Error/)
    assert.deepEqual(await readdir(root), [])
    const observer = recoveryDatabase(fixtureUrl())

    try {
      const sessions = await observer.transaction((tx) =>
        tx.query('SELECT 1 FROM pg_stat_activity WHERE application_name=$1', [sponsorSessionName]),
      )
      assert.equal(sessions.rowCount, 0, 'rejected world retained a sponsor backend')
    } finally {
      await observer.close()
    }
  } finally {
    await rm(root, { recursive: true })
  }
}

test('refused socket releases partial PostgreSQL world', { timeout: 15000 }, async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 100, max: 180 }), refusedSocket), {
    seed: 64083,
    numRuns: 2,
    examples: [[100]],
    endOnFailure: true,
  })
})

// Open the journal and send the one veto-only notice. Provider acceptance is not delivery.
async function sendNotice(w: World, operation: string) {
  const sends = w.state.sends
  await w.advance() // journal open
  await w.advance() // one notice
  assert.equal(w.state.sends, sends + 1)
  const mail = w.state.mail!
  assert.ok(mail.purpose === 'notice')
  assert.deepEqual(Object.keys(mail).sort(), ['id', 'inbox', 'purpose', 'review', 'vetoToken'])
  await w.advance() // no evidence: no clock, no second message
  assert.equal(w.state.sends, sends + 1)
  assert.equal((await w.post('status', { operation })).phase, 'awaiting-delivery')
  assert.equal(w.state.claims, 0)
  return { id: mail.id, token: mail.vetoToken }
}

// Nobody answers. Authenticated delivery evidence alone starts the full wait.
async function deliverNotice(w: World, operation: string) {
  const veto = await sendNotice(w, operation)
  assert.equal((await w.http('veto', veto, 'GET')).code, 405)
  assert.equal((await w.http('veto', { ...veto, token: '0x' + '00'.repeat(32) })).code, 400)
  assert.equal((await w.http('acknowledge', veto)).code, 400, 'no acknowledgement route')
  await w.restart()

  // Acceptance, a foreign configuration set or another sender is not delivery evidence.
  w.deliver(veto.id, (e) => (e.eventType = 'Send'))
  w.deliver(veto.id, (e) => (e.mail.tags['ses:configuration-set'] = ['tracked']))
  w.deliver(veto.id, (e) => (e.mail.source = 'other@demousd.example'))
  await w.advance()
  assert.equal((await w.post('status', { operation })).phase, 'awaiting-delivery')
  assert.equal(w.state.events.length, 0, 'unusable events are consumed, not retried forever')
  w.deliver(veto.id)
  const delivered = w.now()
  await w.advance()
  const waiting = await w.post('status', { operation })
  assert.equal(waiting.phase, 'waiting')
  assert.ok(waiting.notBeforeMs >= delivered + vetoDelayMs)
  return { veto, waiting }
}

// A veto that won answers its own capability again as received (a lost reply, or the link opened
// twice), before and after the operation settles. Any other token is still refused, so only the
// capability's holder learns the outcome.
async function vetoAgain(w: World, veto: { id: string; token: string }) {
  assert.deepEqual(await w.post('veto', veto), { received: true })
  assert.equal((await w.http('veto', { ...veto, token: '0x' + '00'.repeat(32) })).code, 400)
}

const demoOutcomes = ['veto', 'silent release', 'late evidence'] as const

async function demoVetoClock(outcome: (typeof demoOutcomes)[number], queueDelayMs: number) {
  const w = await world(20110n)

  try {
    const locator = await setup(w)

    if (outcome === 'veto') {
      for (const raw of ['', '0', '19', '020', '2e1', '20.5', '20\n', '86401']) {
        w.env.RECOVERY_VETO_SECONDS = raw
        await assert.rejects(w.restart(), /Recovery fixture service initialization/)
      }
    }

    w.env.RECOVERY_VETO_SECONDS = '20'
    await w.restart()
    const quoted = w.now()
    const { operation, review } = await initiate(w, locator)
    assert.equal(review.vetoSeconds, 20)
    assert.equal(review.validAfter, Math.floor(quoted / 1000) + 20)

    // Restore the production default BEFORE the intent opens. The existing review wins.
    delete w.env.RECOVERY_VETO_SECONDS
    await w.restart()
    await w.advance(1000)
    await w.advance(1000)
    const mail = w.state.mail!
    assert.ok(mail.purpose === 'notice')
    await w.advance(1000)
    assert.equal((await w.post('status', { operation })).phase, 'awaiting-delivery')

    if (outcome === 'late evidence') {
      const latest = (review.validBefore - w.policy.minSigningSeconds - 20) * 1000
      w.set(latest)
      w.deliver(mail.id)
      await w.advance(queueDelayMs) // too late for both the full wait and signing window
      assert.equal((await w.post('status', { operation })).phase, 'awaiting-delivery')
      w.set(review.validBefore * 1000)
      await w.advance()
      assert.equal((await w.post('status', { operation })).phase, 'expired')
      assert.equal(w.state.claims, 0)
      assert.equal(w.state.broadcast.length, 1)
      return
    }

    w.set(w.now() + 60_000) // SES delivery arrives a minute after acceptance
    w.deliver(mail.id)
    await w.advance(queueDelayMs) // queue latency is not deducted from the veto period
    const waiting = await w.post('status', { operation })
    assert.equal(waiting.notBeforeMs, w.now() + 20_000)
    assert.equal(waiting.expiresMs, review.validBefore * 1000)
    await w.restart()
    await w.advance(19_999)
    assert.deepEqual(await w.post('status', { operation }), waiting)
    assert.equal(w.state.claims, 0)
    assert.equal(w.state.broadcast.length, 1) // only the original enrollment

    const stop = outcome === 'veto'

    if (stop) await w.post('veto', { id: mail.id, token: mail.vetoToken })

    await w.advance(1)
    assert.equal(w.state.claims, stop ? 0 : 1)

    if (stop) {
      assert.equal((await w.post('status', { operation })).phase, 'vetoed')
      assert.equal(w.state.broadcast.length, 1)
      return
    }

    w.state.loseReply = true
    await assert.rejects(w.advance(1000))
    await w.restart()
    await w.advance() // reconcile by hash after the lost reply
    await w.advance() // queue activation
    await w.advance() // activate only after finality
    const limited = await w.post('status', { operation })
    assert.equal(limited.phase, 'limited')
    assert.equal(limited.notBeforeMs, waiting.notBeforeMs)
    assert.equal(w.state.claims, 1)
    assert.equal(w.state.broadcast.length, 2, 'lost reply reconciled without another dispatch')
  } finally {
    await w.close()
  }
}

for (const outcome of demoOutcomes) {
  test(`Stockholm veto clock across restart: ${outcome}`, { timeout: 60000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 2503 }), (queueDelayMs) =>
        demoVetoClock(outcome, queueDelayMs),
      ),
      {
        seed: 20110,
        numRuns: 2,
        examples: [[outcome === 'late evidence' ? 1 : 2503]],
        endOnFailure: true,
      },
    )
  })
}

for (const schedule of [
  'veto first',
  'veto before delivery evidence',
  'unavailable chain and lost signer',
  'rotate before dispatch',
  'restart too late to notify',
  'late delivery confirmation',
  'reverted',
  'finalize and expire',
] as const) {
  test(`Unix HTTP to PostgreSQL: ${schedule}`, { timeout: 60000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 30000 }), async (earlyMs) => {
        const w = await world(64083n)

        try {
          const locator = await setup(w)
          const { operation, review } = await initiate(w, locator)
          assert.equal(review.vetoSeconds, 86_400)
          w.env.RECOVERY_VETO_SECONDS = '20'
          await w.restart() // a shorter operator policy must never shorten this existing review

          if (schedule === 'restart too late to notify') {
            await w.restart()
            w.set(review.validBefore * 1000 - vetoDelayMs)
            await w.advance()
            assert.equal((await w.post('status', { operation })).phase, 'expired')
            assert.equal(w.state.claims, 0)
            assert.equal(w.state.mail?.purpose, 'verify-inbox')
            return
          }

          if (schedule === 'late delivery confirmation') {
            const veto = await sendNotice(w, operation)
            w.set((review.validBefore - w.policy.minSigningSeconds + 1) * 1000 - vetoDelayMs)
            w.deliver(veto.id)
            await w.advance() // too late for a full wait: never a shorter one
            assert.equal((await w.post('status', { operation })).phase, 'awaiting-delivery')
            w.set(review.validBefore * 1000)
            await w.advance()
            assert.equal((await w.post('status', { operation })).phase, 'expired')
            assert.equal(w.state.claims, 0)
            return
          }

          if (schedule === 'veto before delivery evidence') {
            const veto = await sendNotice(w, operation)
            await w.post('veto', veto)
            await vetoAgain(w, veto)
            w.deliver(veto.id)
            w.set(review.validAfter * 1000 + vetoDelayMs)
            await w.advance()
            await w.advance()
            assert.equal((await w.post('status', { operation })).phase, 'vetoed')
            await vetoAgain(w, veto)
            assert.equal(w.state.claims, 0)
            return
          }

          const { veto, waiting } = await deliverNotice(w, operation)
          w.set(waiting.notBeforeMs - 30001 - earlyMs)
          await w.advance() // every instant before the signed window must deny a claim
          assert.equal(w.state.claims, 0)

          if (schedule === 'veto first') {
            await w.post('veto', veto)
            await vetoAgain(w, veto)
            await w.advance()
            assert.equal((await w.post('status', { operation })).phase, 'vetoed')
            await w.restart()
            await vetoAgain(w, veto)
            assert.equal(w.state.claims, 0)
            return
          }

          if (schedule === 'unavailable chain and lost signer') {
            w.state.chainAvailable = false
            await assert.rejects(w.advance())
            assert.equal(w.state.claims, 0)
            w.state.chainAvailable = true
            w.state.loseClaim = true
            await assert.rejects(w.advance())
            await w.restart()
            await w.advance()
            assert.equal(w.state.claims, 1)
            assert.equal((await w.post('status', { operation })).phase, 'uncertain')
            assert.equal(w.state.broadcast.length, 1)
            return
          }

          await w.advance() // claim plus seal
          assert.equal((await w.http('veto', veto)).code, 400)

          if (schedule === 'rotate before dispatch') {
            w.state.rotateAtRelease = true
            await assert.rejects(w.advance())
            assert.equal(w.state.broadcast.length, 1) // only the earlier enrollment
            return
          }

          w.state.loseReply = true
          await assert.rejects(w.advance())
          await w.restart()
          w.state.final = false
          await w.advance()
          assert.equal(w.state.activated, 0)
          w.state.final = true
          w.state.revert = schedule === 'reverted'
          await w.advance()
          await w.advance()

          if (schedule === 'reverted') {
            assert.equal((await w.post('status', { operation })).phase, 'refused')
            assert.equal(w.state.activated, 0)
            return
          }

          w.state.wrongHeight = true
          await assert.rejects(w.advance())
          assert.equal(w.state.activated, 0, 'a mismatched finalized height cannot activate B')
          w.state.wrongHeight = false
          await w.advance()
          assert.equal(w.state.claims, 1)
          assert.equal(w.state.activated, 1)
          assert.equal(new Set(w.state.broadcast.slice(1)).size, 1)
          assert.notEqual(w.state.broadcast[0], w.state.broadcast[1])
          const limited = await w.post('status', { operation })
          assert.equal(limited.phase, 'limited')
          assert.equal(limited.transactionHash, w.state.broadcast[1])
          w.set((review.validAfter + 7 * 86400) * 1000)
          await w.advance()
          assert.equal((await w.post('status', { operation })).phase, 'expired')
          assert.equal(w.state.claims, 1)
          w.state.generation++
          assert.equal((await w.http('status', { operation })).code, 400)
          await w.restore()
          assert.equal((await w.http('status', { operation })).code, 400)
          const stale = await w.post('start', { locator })
          assert.equal((await w.http('begin', stale)).code, 400)
        } finally {
          await w.close()
        }
      }),
      {

        // Seed 70241, path 0: mixed-case SDK output must seal before either dispatch path.
        seed: Number(process.env.RECOVERY_SEED ?? 70241),
        numRuns: 2,
        examples: [[1]],
        endOnFailure: true,
      },
    )
  })
}

// Enrollment up to A's signature on the reviewed upgrade, as setup() does.
async function approvedUpgrade(w: World) {
  const enrollment = { inbox: 'recipient@example.invalid', bridge: w.bridge() }
  const { operation } = await w.post('enroll', enrollment)
  const mail = w.state.mail!
  assert.ok(mail.purpose === 'verify-inbox')
  await w.post('verify-inbox', { id: mail.id, token: mail.token })
  await ceremony(w, operation, w.h, 'H')
  const review = await w.post('prepare', { operation })
  await ceremony(w, operation, w.h, 'H')
  await w.post('approve', { operation, signature: await w.a.account.sign({ hash: review.digest }) })
  return { operation: operation as string, id: mail.id, review }
}

// An upgrade left uncertain (the ledger refused or lost the sponsor signature) or sealed and never
// included holds the onboarding index. Before its window passes, and after it without a finalized
// lapse proof, it stays and a new enrollment is refused. With the proof it expires and the wallet
// can enroll again. The proof's terms come from the review (uncertain) or the sealed bytes.
for (const strand of ['uncertain', 'sealed'] as const) {
  test(`upgrade ${strand} past its window expires only on a lapse proof`, { timeout: 60000 }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (unproven) => {
        const w = await world(64083n)

        try {
          const { operation, id, review } = await approvedUpgrade(w)
          w.state.refuseSponsor = strand === 'uncertain'
          w.state.neverIncluded = strand === 'sealed'

          if (strand === 'uncertain') await assert.rejects(w.advance())
          else await w.advance() // seal

          assert.equal((await w.stored(id)).phase, strand)
          const another = () =>
            w.http('enroll', { inbox: 'recipient@example.invalid', bridge: w.bridge() })

          // Inside the window, then past it without proof: nothing moves.
          await w.advance()
          w.set(review.validBefore * 1000)

          for (let i = 0; i < unproven; i++) await w.advance()

          assert.equal((await w.stored(id)).phase, strand)
          assert.equal((await another()).code, 400)
          const read = w.state.lapseReads.at(-1)
          assert.ok(read)

          if (strand === 'uncertain') {
            assert.deepEqual(read, {
              sender: w.a.key.wallet,
              nonceKey: 0n,
              nonce: BigInt(review.fee.nonce),
              validBefore: review.validBefore,
              hash: null,
              expectedConfig: zeroHash,
            })
          } else {
            const op = await w.stored(id)
            assert.ok(op.final_bytes && op.tx_hash)
            const tx = TxEnvelopeTempo.deserialize(op.final_bytes as TxEnvelopeTempo.Serialized)
            assert.deepEqual(read, {
              sender: w.a.key.wallet,
              nonceKey: tx.nonceKey ?? 0n,
              nonce: tx.nonce ?? 0n,
              validBefore: tx.validBefore,
              hash: op.tx_hash,
              expectedConfig: zeroHash,
            })
          }

          w.state.lapse = { blockNumber: 9n, blockHash: keccak256('0x09') }
          await w.advance()
          assert.equal((await w.stored(id)).phase, 'expired')
          assert.equal((await w.post('status', { operation })).phase, 'expired')
          assert.equal((await another()).code, 200)
        } finally {
          await w.close()
        }
      }),
      { seed: 51107, numRuns: 2, examples: [[1]], endOnFailure: true },
    )
  })
}

// A start whose reply was lost must leave its retry a working continue code. Each retry
// supersedes earlier starts that have proven nothing yet, and they read expired. Once a request
// has proven H it keeps the slot: a further start is unbacked, and the proven request is untouched.
test('a retried start supersedes unproven ones; a proven request keeps its slot', { timeout: 60000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (retries) => {
      const w = await world(64083n)

      try {
        const locator = await setup(w)
        const bearers: string[] = []

        for (let i = 0; i <= retries; i++) bearers.push((await w.post('start', { locator })).operation)

        for (const old of bearers.slice(0, -1))
          assert.equal((await w.post('status', { operation: old })).phase, 'expired')

        const live = bearers.at(-1)!
        assert.equal((await w.post('status', { operation: live })).phase, 'possess-H')
        await ceremony(w, live, w.h, 'H')
        const proven = (await w.post('status', { operation: live })).phase
        const later = (await w.post('start', { locator })).operation
        assert.notEqual((await w.http('status', { operation: later })).code, 200)
        assert.equal((await w.post('status', { operation: live })).phase, proven)
      } finally {
        await w.close()
      }
    }),
    { seed: 51109, numRuns: 2, examples: [[1]], endOnFailure: true },
  )
})

test(
  'late in-flight start attempt cannot supersede a newer displayed continue code',
  { timeout: 60000 },
  async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 10 }), async (newerAttempt) => {
        const w = await world(64084n)

        try {
          const locator = await setup(w)
          const second = await w.http('start', { locator }, 'POST', 'https://localhost', {
            'x-recovery-attempt': String(newerAttempt),
          })
          assert.equal(second.code, 200)
          const newer = second.body.operation as string
          assert.equal((await w.post('status', { operation: newer })).phase, 'possess-H')

          // Stale lower attempt arrives late after newerAttempt already displayed its bearer.
          const stale = await w.http('start', { locator }, 'POST', 'https://localhost', {
            'x-recovery-attempt': String(newerAttempt - 1),
          })
          assert.equal(stale.code, 200)
          assert.notEqual(
            (await w.http('status', { operation: stale.body.operation as string })).code,
            200,
          )
          assert.equal(
            (await w.post('status', { operation: newer })).phase,
            'possess-H',
            'newer bearer must stay alive when stale attempt arrives late',
          )

          // A genuine higher attempt still supersedes an unproven start.
          const third = await w.http('start', { locator }, 'POST', 'https://localhost', {
            'x-recovery-attempt': String(newerAttempt + 1),
          })
          assert.equal(third.code, 200)
          assert.equal((await w.post('status', { operation: newer })).phase, 'expired')
          assert.equal(
            (await w.post('status', { operation: third.body.operation as string })).phase,
            'possess-H',
          )
        } finally {
          await w.close()
        }
      }),
      { seed: 51110, numRuns: 2, examples: [[2]], endOnFailure: true },
    )
  },
)

test(
  'browser_step permits bounded retries on failed/reloaded prompts then stops at the cap',
  { timeout: 60000 },
  async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 6 }), async (badAttempt) => {
        const w = await world(64085n)

        try {
          const locator = await setup(w)
          const { operation } = await w.post('start', { locator })

          // 7 failed/cancelled attempts followed by an 8th valid attempt all succeed; 9th refused.
          for (let attempt = 1; attempt <= 7; attempt++) {
            const req = await w.post('begin', { operation })
            assert.equal(req.role, 'H')

            if (attempt === badAttempt) {
              const bad = await w.http('finish', { operation, proofJSON: '{}' })
              assert.equal(bad.code, 400)
            }
          }

          const eighth = await w.post('begin', { operation })
          assert.equal(eighth.role, 'H')

          // 9th begin exceeds the bounded attempt cap (8).
          const ninth = await w.http('begin', { operation })
          assert.equal(ninth.code, 400)

          // Completing the 8th issued challenge still advances cleanly.
          const done = await w.post('finish', {
            operation,
            proofJSON: JSON.stringify(w.h.possess(eighth.options.challenge)),
          })
          assert.equal(done.phase, 'register-B')

          // Verify secret-free worker error classification never leaks raw error payloads.
          assert.equal(classifyWorkerError(new RecoveryRefusal()), 'recovery_refusal')
          assert.equal(
            classifyWorkerError(Object.assign(new Error('secret=0xabc'), { code: '23505' })),
            'pg_23505',
          )
          assert.equal(
            classifyWorkerError(new Error('postgres://user:pass@host/db')),
            'error_Error',
          )
        } finally {
          await w.close()
        }
      }),
      { seed: 51111, numRuns: 1, examples: [[2]], endOnFailure: true },
    )
  },
)
