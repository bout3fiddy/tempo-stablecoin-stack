// Enrollment and replacement requests driven through the service's Unix HTTP intake, shared by
// the recovery-service journeys. Each step is one scheduler advance, before any intent exists.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { keccak256 } from 'viem'
import { backupStartDomain } from '../../shared/protocol/recovery-credential.ts'
import type { world } from './world.ts'

export type World = Awaited<ReturnType<typeof world>>

// A step can be asked for again (a cancelled prompt, a reloaded page): each begin replaces the
// step's challenge, so a proof of the earlier one is refused, and refusing it leaves the step open.
export async function ceremony(w: World, operation: string, key: World['h'], role: string) {
  const prove = (request: Record<string, any>) =>
    request.kind === 'register'
      ? key.register(request.options.challenge)
      : key.possess(request.options.challenge)
  const replaced = await w.post('begin', { operation })
  const stale = JSON.stringify(prove(replaced))
  const reissued = await w.post('begin', { operation })
  assert.notEqual(reissued.options.challenge, replaced.options.challenge)
  assert.equal((await w.http('finish', { operation, proofJSON: stale })).code, 400)
  const request = await w.post('begin', { operation })
  assert.equal(request.role, role)
  const proof = prove(request)
  const args = { operation, proofJSON: JSON.stringify(proof) }
  const results = await Promise.all([w.http('finish', args), w.http('finish', args)])
  assert.deepEqual(results.map((r) => r.code).sort(), [200, 400])
}

export async function setup(w: World) {
  const enrollment = { inbox: 'recipient@example.invalid', bridge: w.bridge() }
  assert.equal((await w.http('enroll', enrollment, 'POST', 'https://unrelated.invalid')).code, 400)
  const { operation, locator } = await w.post('enroll', enrollment)
  assert.equal((await w.http('enroll', enrollment)).code, 400)
  const mail = w.state.mail!
  assert.ok(mail.purpose === 'verify-inbox')
  const verify = { id: mail.id, token: mail.token }
  assert.equal((await w.http('verify-inbox', verify, 'GET')).code, 405)
  assert.equal((await w.post('status', { operation })).phase, 'verify-inbox')
  await w.post('verify-inbox', verify)
  assert.equal((await w.http('verify-inbox', verify)).code, 400)
  await ceremony(w, operation, w.h, 'H')
  assert.equal((await w.http('begin', { operation })).code, 400, 'no pre-review H assertion')
  const review = await w.post('prepare', { operation })
  assert.equal(review.validBefore - review.validAfter, w.policy.quoteSeconds)
  await ceremony(w, operation, w.h, 'H')
  assert.deepEqual(await w.post('prepare', { operation }), review)
  const signature = await w.a.account.sign({ hash: review.digest })
  await w.post('approve', { operation, signature })
  await w.advance() // seal
  w.state.loseReply = true
  await assert.rejects(w.advance()) // bytes sent, reply lost
  await w.restart()
  await w.advance() // receipt above finalized head
  assert.equal((await w.post('status', { operation })).phase, 'pending')
  w.state.final = true
  await w.advance()
  const enrolled = await w.post('status', { operation })
  assert.equal(enrolled.phase, 'enrolled')
  assert.equal(enrolled.transactionHash, w.state.broadcast[0])
  assert.equal(w.state.broadcast.length, 1)
  return locator as string
}

// What the signed-out page sends after the backup key is chosen: a public-derived start handle.
export const backupStart = (w: World) =>
  `0x${createHash('sha256').update(backupStartDomain + w.h.key.id).digest('hex')}`

// Recovery starts from the backup key's handle or from the private locator issued at enrollment;
// which one a run uses follows from its locator, so both are exercised across runs.
export async function initiate(w: World, locator: string) {
  const handle = Number.parseInt(locator.slice(-1), 16) % 2 ? locator : backupStart(w)
  const { operation } = await w.post('start', { locator: handle })
  await ceremony(w, operation, w.h, 'H')
  await ceremony(w, operation, w.b, 'B')
  assert.equal((await w.http('begin', { operation })).code, 400, 'no pre-review B assertion')
  assert.equal((await w.http('prepare', { operation, vetoSeconds: 20 })).code, 400)
  const review = await w.post('prepare', { operation })
  assert.equal(review.validBefore - review.validAfter, w.policy.quoteSeconds)
  await ceremony(w, operation, w.b, 'B')
  assert.equal(review.credentialId, w.h.key.id)
  assert.equal(review.publicKey, w.h.key.publicKey)
  assert.equal(review.capUnits, '99000000')
  assert.equal(review.replacement, w.b.key.wallet)
  const signature = await w.h.account.sign({ hash: review.digest })
  assert.equal(
    (
      await w.http('approve', {
        operation,
        signature: await w.a.account.sign({ hash: review.digest }),
      })
    ).code,
    400,
  )
  const otherDigest = await w.h.account.sign({ hash: keccak256(review.digest) })
  assert.equal((await w.http('approve', { operation, signature: otherDigest })).code, 400)
  await w.post('approve', { operation, signature })
  return { operation, review }
}
