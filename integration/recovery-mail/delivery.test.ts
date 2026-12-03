import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import {
  consumeMailPost,
  recoveryMailOrigin,
  type MailBinding,
} from '../../server/recovery-mail/proof.ts'
import { createRecoveryMailer } from '../../server/recovery-mail/ses.ts'
import { readLink, sesTransport, type Fault } from './transport.ts'

const sender = 'recovery@demousd.example'
const fixtureKey = Buffer.alloc(32, 17)
const seed = Number(process.env.MAIL_TEST_SEED ?? 42431)

/** The journal boundary uses a real unique index and conditional transition, not a token map. */
function journal(db: DatabaseSync, binding: MailBinding, digest: string) {
  db.exec(`CREATE TABLE claims (
    id TEXT PRIMARY KEY, purpose TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL DEFAULT 'pending', expires INTEGER NOT NULL
  ) STRICT`)
  db.prepare('INSERT INTO claims (id,purpose,digest,expires) VALUES (?,?,?,2)').run(
    binding.requestId,
    binding.purpose,
    digest,
  )
  const apply = db.prepare(`UPDATE claims SET state = CASE purpose
      WHEN 'cancel' THEN 'vetoed' WHEN 'verify' THEN 'verified' END
    WHERE purpose = ? AND digest = ? AND state = 'pending' AND expires > 1`)

  return async (purpose: string, proof: string) => apply.run(purpose, proof).changes === 1
}

async function recovery(binding: MailBinding, fault: Fault) {
  const { deps, state, messages } = sesTransport()
  const mail = () => createRecoveryMailer(deps, sender, fixtureKey)
  const digest = mail().digest(binding)
  const db = new DatabaseSync(':memory:')

  try {
    const consume = journal(db, binding, digest)
    const sibling = { ...binding, requestId: `${binding.requestId}-new` }
    db.prepare('INSERT INTO claims (id,purpose,digest,expires) VALUES (?,?,?,2)').run(
      sibling.requestId,
      sibling.purpose,
      mail().digest(sibling),
    )
    const other = binding.purpose === 'cancel' ? 'verify' : 'cancel'
    const changes = [
      { ...binding, purpose: other } as MailBinding,
      sibling,
      { ...binding, recipient: `new-${binding.recipient}` },
    ]

    for (const changed of changes) assert.equal(await mail().send(changed, digest), 'mismatch')

    assert.equal(state.requests, 0)
    state.fault = fault
    assert.equal(await mail().send(binding, digest), 'unknown')
    state.fault = 'ok'
    assert.equal(await mail().send(binding, digest), 'accepted')
    assert.equal(messages.length, 2)
    assert.ok(messages[0] === messages[1], 'a restarted worker sends the identical proof')
    const url = readLink(messages[0]!, binding.recipient)
    assert.equal(url.origin, recoveryMailOrigin)
    assert.equal(url.pathname, `/recovery/${binding.purpose}`)
    assert.equal(url.search, '')
    const token = url.hash.slice(1)
    assert.ok(!digest.includes(token) && /^[a-f0-9]{64}$/.test(token))
    const confirm = (method: string, origin: string, purpose = binding.purpose) =>
      consumeMailPost(method, origin, purpose, token, consume)

    assert.equal(await confirm('GET', url.origin), false)
    assert.equal(await confirm('HEAD', url.origin), false)
    assert.equal(await confirm('POST', 'https://other.invalid'), false)
    assert.equal(await confirm('POST', url.origin, other), false)
    assert.deepEqual(
      await Promise.all([confirm('POST', url.origin), confirm('POST', url.origin)]),
      [true, false],
    )
    const status = db.prepare('SELECT state FROM claims WHERE id = ?')
    assert.equal(status.get(sibling.requestId)?.state, 'pending')
    assert.equal(
      status.get(binding.requestId)?.state,
      binding.purpose === 'cancel' ? 'vetoed' : 'verified',
    )
  } finally {
    db.close()
  }
}

test('a lost SES success and restart preserve one scoped journal transition', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uuid(),
      fc.nat(1_000_000),
      fc.constantFrom('verify' as const, 'cancel' as const),
      fc.constantFrom('disconnect' as const, 'oversize' as const, 'empty-id' as const),
      async (requestId, alias, purpose, fault) => {
        await recovery({ purpose, requestId, recipient: `test+${alias}@example.net` }, fault)
      },
    ),
    { seed, numRuns: 16 },
  )
})

test('unverified and busy senders shed load, then recover', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 5, max: 12 }), async (count) => {
      const { deps, state, messages } = sesTransport()
      const mail = createRecoveryMailer(deps, sender, fixtureKey)
      const binding = { purpose: 'cancel', requestId: 'a', recipient: 'test@example.net' } as const
      const digest = mail.digest(binding)
      state.fault = 'unverified'
      const attempts = Array.from({ length: count }, () => mail.send(binding, digest))
      const outcomes = await Promise.all(attempts)
      assert.equal(outcomes.filter((s) => s === 'unavailable').length, 4)
      assert.equal(outcomes.filter((s) => s === 'busy').length, count - 4)
      assert.equal(state.requests, 4)
      assert.equal(messages.length, 0)
      state.fault = 'refused'
      assert.equal(await mail.send(binding, digest), 'refused')
      assert.equal(messages.length, 0)
      state.fault = 'ok'
      assert.equal(await mail.send(binding, digest), 'accepted')
      assert.equal(messages.length, 1)
    }),
    { seed, numRuns: 6 },
  )
})
