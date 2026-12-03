// Release acceptance only. Moves $10 fake USD in and sends 1 Moderato demoUSD, once each, between
// two wallets created here, the send by the promoted owner. No deployment, existing wallet or
// arbitrary recipient. Supply MANIFEST_PATH, JOURNEY_BUILD (40-hex service revision),
// JOURNEY_RUN_DIR (new private 0700 directory outside Git) and explicitly set
// JOURNEY_LIVE=disposable-recovery-deposit10-send1-promote. Then run, once per stage:
//   node --import tsx tools/hosted-journey/recovery/run.ts
// Exit 0 means reconciled, 75 means incomplete (rerun at the printed time), 1 means stopped.
// campaign.ts beside this file runs the stages back to back with the same environment.
//
// Veto-only notices: delivery starts the wait; there is no acknowledgement link or click.
// Use a dedicated empty mailbox for this campaign only. Put its address in the 0600 `mailbox`
// file. For verify.mail, veto.mail and notice.mail the human checks the addressee and purpose,
// then copies the actual message's Request UUID and its unmodified verify or veto URL on separate
// lines (0600). A notice with any link other than one veto link is a wrong deployment: stop.
// veto.mail is the first request's notice; the runner opens it and vetoes. notice.mail is the
// second request's notice; it proves actual delivery and is never opened.
// Enrollment returns no request UUID. Independently read the unique staged recovery_bridge.inbox
// record for this sender, generation and inbox; write its wallet and operation_id on separate
// lines in 0600 verify.reference. Never copy this reference from mail. It proves correlation,
// not delivery. The two replacement UUIDs come directly from the wallet's transaction reviews.
// `./deploy.sh recovery-input DIR` writes the input the checkpoint's stage needs, from these same
// independent sources (the demo inbox and the wallet ledger) and with these same checks.
// Never supply links in argv, synthesize receipt from SES, or rewrite a hosted URL for localhost.
// Release is automatic after the real wait; promotion waits for the real limited-grant expiry.
// A refusal names each answered POST with its route, HTTP status, short error code and time; it
// never prints a body, link or code. A refused `email` strands that setup: the service returns its
// continue and start codes only in a 200 enroll reply and keeps only their hashes, so no evidence
// recovers them. Leave any verification mail unopened; it cannot finish setup without them. The
// setup expires after 15 minutes and its staged inbox witness after 16. Only an explicit owner
// decision may abandon the campaign or authorize a new enrollment for the same wallets.
// Never replay an uncertain write or clear a busy fence. A stage sets the fence right before its
// first write, never earlier, so a stage that stops before it wrote nothing and simply reruns. A
// sign-in is no write: the saved passkey counter is advanced before every assertion instead. The
// vetoed request's replacement passkey stays in the checkpoint as vetoB until the veto is
// recorded; if that request releases instead, the veto stage says what remains possible.
//
// One owner-authorized fresh enrollment, on the same wallets, release and private directory, for
// a checkpoint left busy in `email` with no codes, nothing spent and no mail inputs:
//   node --import tsx tools/hosted-journey/recovery/run.ts --continue-stranded-email
// Before that, the host confirms read-only that the stranded witness expired unaccepted, the
// journal has no enrollment for the sender and finalized config and balances are zero. The runner
// rechecks the time, checkpoint and finalized chain. Then it writes continuation.json and makes a
// new enroll request. It runs once; any other shape, a second attempt or a missing or mismatched
// record is refused. Afterwards run the later stages without the flag. For verify.reference use
// only the staged record whose expires_at is 16 to 24 minutes after the printed continuation time.
// Every enroll refusal reads `recovery/enroll 400 recovery_unavailable`. The service commits the
// setup, then stages the witness, asks SES and fences the generation within one 3000 ms budget,
// and discards the codes on any failure there. A witness staged but never accepted, as before,
// places the failure in that budget; an elapsed time just above 3000 ms means it ran out.
// On `done`, receipt.json (0600) holds the reconciled public hashes, blocks and payment IDs for
// review and redaction. Remove the private directory after use.
import type { Browser } from '@playwright/test'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { publicKeyToAddress } from 'viem/accounts'
import type { Hex } from 'viem'
import { enrollment, limitedExpiry, recoveryPeriod } from '../../../chain/recovery/plan.ts'
import { verifyConfig, verifyLimitedKey } from '../../../chain/recovery/state.ts'
import { validMailbox } from '../../../server/recovery-mail/proof.ts'
import {
  reviewedVetoSeconds,
  type RecoveryStatus,
} from '../../../shared/protocol/recovery-service.ts'
import { outgoingPaused } from '../../../shared/protocol/fee-payment.ts'
import { address, hex, uuid } from '../../../web/values.ts'
import { button } from '../../local-journey/browser.ts'
import {
  amounts,
  balances,
  finalized,
  reader,
  type Client,
  type Wallets,
} from '../../local-journey/chain.ts'
import { check, Refusal, type Journal, type Pins } from '../../local-journey/safety.ts'
import { create, openPinnedWallet } from '../../local-journey/wallet.ts'
import { launch, options, origin } from '../config.ts'
import { actor, keyAddress, publicPoint, signIn, type Actor, type Credential } from './browser.ts'
import {
  boundContinuation,
  continueFlag,
  reserveContinuation,
  strandedEmail,
  type Continued,
} from './continuation.ts'
import {
  contractsAt,
  enrollmentFinal,
  payment,
  senderStatus,
  updateEvidence,
  verifyPromoted,
} from './evidence.ts'
import { exclusive, privateDirectory, privateInput } from './private.ts'
import { readOnly, stages, type Stage } from './stages.ts'
import * as ui from './ui.ts'

// The whole campaign may spend exactly this, once per kind, across all stages and restarts.
const budget = ['deposit', 'transfer'] as const
type Spend = (typeof budget)[number]
const stageBudgetMs = 8 * 60_000

interface State {
  version: 4
  stage: Stage
  busy: boolean
  origin: string
  build: string
  manifest: string
  spent: Spend[]
  payments: Partial<Record<Spend, string>>
  wallet?: Wallets
  recipientPoint?: Hex
  A?: Credential
  H?: Credential
  B?: Credential
  codes?: { operation: Hex; locator: Hex }
  verifyId?: string
  enrollment?: ui.Terms
  operation?: Hex
  vetoId?: string

  // The vetoed request's replacement passkey, kept until the veto is recorded. If that request
  // releases instead, the wallet's limited key is this passkey, and only this checkpoint holds it.
  vetoB?: Credential
  replacement?: ui.Terms
  approvedAt?: number
  notBefore?: number
  expires?: number
  wake?: number
  enrolled?: Awaited<ReturnType<typeof updateEvidence>>
  recovered?: Awaited<ReturnType<typeof updateEvidence>>
  deposit?: Awaited<ReturnType<typeof payment>>
  transfer?: Awaited<ReturnType<typeof payment>>
  promotion?: { id: string; digest: Hex; next: Hex }
  promotionBlock?: { number: string; hash: Hex }
  continued?: Continued

  // Outgoing payments pause (server/recovery-service/outflow.ts): finalized sender standing while
  // each request is open and after it ends, and the wallet's own refusal of a paused send.
  paused?: Partial<Record<'veto' | 'vetoed' | 'wait' | 'released', SenderStatus>> & {
    refused?: string
  }
}
type SenderStatus = Awaited<ReturnType<typeof senderStatus>>
interface Run {
  s: State
  w: Wallets
  p: Pins
  a: Actor
  client: Client
  browser: Browser
  journal: Journal
  save: (s: State) => void

  // Sets the busy fence once, right before the stage's first write (see execute).
  fence: () => void
}

function distinct(w: Wallets, p: Pins) {
  const roles = [w.sender, w.recipient, p.sponsor, p.issuer, p.controller, p.token, p.feeToken]
  check(new Set(roles.map(address)).size === roles.length, 'Overlapping deployment roles')
}

// Write-ahead: the reservation is durable before the payment is armed, so a crash can never
// lead to a silent second payment of the same kind. The payment is the stage's first write, so
// the same save sets the busy fence.
function reserve(r: Run, kind: Spend) {
  check(
    budget.includes(kind) && !r.s.spent.includes(kind) && r.s.spent.length < budget.length,
    'Spend budget already used',
  )
  check(!readOnly.includes(r.s.stage), 'A read-only stage attempted a payment')
  r.s.spent.push(kind)
  r.s.busy = true
  r.save(r.s)
}

async function fresh(
  browser: Browser,
  a: Actor,
  p: Pins,
  journal: Journal,
  s: State,
  fence: () => void,
) {
  const recipient = await actor(browser, p, journal, fence)
  await recipient.use('A')
  await openPinnedWallet(recipient, origin)
  const to = await create(recipient)
  s.recipientPoint = publicPoint(await recipient.key())
  check(to === publicKeyToAddress(s.recipientPoint), 'Recipient not a fresh wallet')
  await recipient.page.context().close()
  await a.use('A')
  const from = await create(a)
  s.A = await a.key()
  check(from === keyAddress(s.A), 'Sender not a fresh wallet')
  s.wallet = { sender: from, recipient: to }
  distinct(s.wallet, p)
}

// A continued enrollment starts only while the stranded setup provably spent nothing: the sender
// is still a primitive account and both wallets hold nothing at the finalized head.
async function unspent({ client, p, w }: Run) {
  const head = await finalized(client)
  await verifyConfig(await contractsAt(head.number, head.hash), w.sender, head.number, null)
  const now = await balances(client, p, w)
  check(now.sender === 0n && now.recipient === 0n, 'Balances differ from the unspent budget')
}

// A sign-in is not a campaign write, so it never sets the fence. The ledger still keeps each
// passkey's counter and refuses an assertion at or below it. Advance the saved counter before the
// assertion and save the asserted one after it: after a crash anywhere in between, the checkpoint
// is ahead of the ledger, and a rerun never presents a counter the ledger already accepted.
async function signInAs(r: Run, a: Actor, role: 'A' | 'B') {
  const saved = r.s[role]
  check(saved, 'Missing passkey')
  saved.signCount += 1
  r.save(r.s)
  await a.use(role, saved)
  await signIn(a.page, r.w.sender)
  const asserted = await a.key()
  check(
    asserted.credentialId === saved.credentialId && asserted.signCount > saved.signCount,
    'No fresh sign-in assertion',
  )
  r.s[role] = asserted
  r.save(r.s)
}

// Record the finalized sender standing once per point; a rerun keeps the first observation.
async function standing(r: Run, point: 'veto' | 'vetoed' | 'wait' | 'released', paused: boolean) {
  r.s.paused ??= {}

  if (r.s.paused[point]) return

  r.s.paused[point] = await senderStatus(r.client, r.p, r.w.sender, paused)
  r.save(r.s)
}

// While the replacement request is open, the daily passkey still signs in, and the wallet refuses
// its send at review, before any passkey signature, operation or fee: the sender is paused.
async function pausedSend(r: Run) {
  const { s, a, w } = r

  if (s.paused?.refused) return

  // The request flow leaves its own page open; sign-in starts from the wallet, as a stage does.
  await a.page.goto(origin)
  await signInAs(r, a, 'A')
  await button(a.page, 'Send').click()
  await a.page.locator('#amount').fill('1')
  await a.page.locator('#target').fill(w.recipient)
  const count = (await a.key()).signCount

  // The browser guard lets only an armed create through. The refusal creates no operation, so the
  // campaign's spend budget and payment journal stay untouched.
  a.permit.arm('transfer', w.sender, w.recipient)
  await button(a.page, 'Prepare for review').click()
  const note = a.page.getByRole('status').filter({ hasText: outgoingPaused })
  const shown = await note.first().innerText({ timeout: 25_000 })
  check(shown.startsWith(outgoingPaused), 'No paused-send refusal')
  check((await a.key()).signCount === count, 'A paused send asked for a passkey signature')
  s.paused = { ...s.paused, refused: shown }
  r.save(s)
  await button(a.page, 'Sign out').click()
  await button(a.page, 'Sign in with passkey').waitFor()
}

async function daily(r: Run) {
  await signInAs(r, r.a, 'A')
}

async function fund(r: Run) {
  const { s, a, w, client, p } = r
  check(s.codes && s.H && s.enrollment && !s.deposit, 'Missing reviewed enrollment')
  await daily(r)
  await ui.resume(a, w.sender, s.codes.operation, true)
  const hash = await ui.waitEnrolled(a, s.codes.operation)
  const owners = { a: w.sender, h: keyAddress(s.H), c: s.enrollment.cosigner }
  s.enrolled = await updateEvidence(client, p, owners, s.enrollment, hash)
  await a.page.goto(origin)
  reserve(r, 'deposit')
  s.deposit = await payment(r.browser, a, client, p, w, 'deposit', r.journal)
  check(s.payments.deposit === s.deposit.id, 'Deposit ID differs from journal')
  await button(a.page, 'Sign out').click()
  await button(a.page, 'Sign in with passkey').waitFor()
}

async function request(r: Run) {
  const { s, a, w, p, client } = r
  check(s.codes && s.H && s.enrolled && s.enrollment && s.deposit, 'Enrollment not verified')
  const head = await finalized(client)
  const owners = { a: w.sender, h: keyAddress(s.H), c: s.enrollment.cosigner }
  await verifyConfig(
    await contractsAt(head.number, head.hash),
    w.sender,
    head.number,
    enrollment(owners).config,
  )
  s.operation = await ui.start(a, w.sender, s.H)

  if (s.stage === 'deny') {
    await ui.denyWithoutBackup(a, w.sender, s.operation)

    // Setup lasts 15 minutes. Let this unapproved attempt expire, then verify its authoritative
    // status before starting a distinct operation.
    s.wake = Date.now() + 16 * 60_000
    return
  }

  // Delivery follows approval, so approval time bounds the start of the wait from below.
  const approvedAt = Date.now()
  const result = await ui.replace(a, p, w.sender, s.operation, s.H, owners.c)
  check(result.review.id !== s.vetoId, 'Reused vetoed request')
  s.replacement = result.review
  s.H = result.backup

  if (s.stage === 'request-veto') {
    s.vetoId = result.review.id
    s.vetoB = result.replacement
  } else {
    s.B = result.replacement
    s.approvedAt = approvedAt
  }
}

// Only the actual delivered notice for this request counts, and it is never opened. The
// service must report the committed deadline, even if the operator returns after release.
async function notice({ s, a, w }: Run) {
  check(s.operation && s.replacement && s.approvedAt && s.B, 'Missing replacement request')
  const status = await ui.resume(a, w.sender, s.operation)
  const observed = Date.now()

  if (status.phase === 'awaiting-delivery') {
    console.log('Notice delivery not yet authenticated by the service. Rerun notice later.')
    return false
  }

  if (status.phase === 'pending') return false

  const { phase, notBeforeMs } = status
  const expiresMs = s.replacement.validBefore * 1000
  const waitMs = reviewedVetoSeconds(s.replacement.vetoSeconds) * 1000
  check(
    (phase === 'waiting' || phase === 'limited') && notBeforeMs !== undefined,
    'Replacement left the delivery phases',
  )
  const validAfterMs = s.replacement.validAfter * 1000
  check(
    notBeforeMs >= Math.max(s.approvedAt + waitMs, validAfterMs) &&
      notBeforeMs <= Math.max(observed + waitMs, validAfterMs) &&
      notBeforeMs < expiresMs &&
      (phase !== 'waiting' || status.expiresMs === expiresMs),
    'Invalid veto window',
  )
  s.notBefore = notBeforeMs
  s.expires = expiresMs
  s.wake = Math.max(notBeforeMs, validAfterMs)
  return true
}

async function settle(r: Run) {
  const { s, w, a } = r
  check(
    s.operation && s.H && s.B && s.replacement && s.notBefore && s.expires,
    'Missing waiting request',
  )
  const status = await ui.resume(a, w.sender, s.operation)

  // Release in progress: the claim is consumed and the signed bytes are being sent ('uncertain'
  // until the signing reply is recorded, then 'pending' until finality). Observed on the hosted
  // service one second after the wait ended. Read again; never refuse a release still underway.
  if (status.phase === 'waiting' || status.phase === 'pending' || status.phase === 'uncertain') {
    check(
      status.phase !== 'waiting' ||
        (status.notBeforeMs === s.notBefore && status.expiresMs === s.expires),
      'Veto window changed',
    )
    const expires = new Date(s.expires).toISOString()
    console.log(`Release not finalized. Check settle again promptly; terms expire ${expires}.`)
    return false
  }

  check(status.phase === 'limited', 'Replacement did not finalize')
  check(status.expiresMs === limitedExpiry(s.replacement) * 1000, 'Unexpected limited expiry')
  const owners = { a: w.sender, h: keyAddress(s.H), c: s.replacement.cosigner }
  const hash = hex(status.transactionHash, 32)
  s.recovered = await updateEvidence(r.client, r.p, owners, s.replacement, hash, {
    b: keyAddress(s.B),
    notBefore: s.notBefore,
    expires: s.expires,
  })
  check(s.enrolled && s.recovered.hash !== s.enrolled.hash, 'Duplicate finalized hash')
  return true
}

// Retired A is refused; B gets a limited login and its finalized grant still holds the whole
// limited budget. The approved budget spends nothing here.
async function limited(r: Run) {
  const { s, w, a, client, p } = r
  check(s.A && s.B && s.replacement && s.recovered && !s.transfer, 'Missing limited access')
  await a.use('A', s.A)
  const [denied] = await Promise.all([
    a.page.waitForResponse(
      (response) =>
        response.url() === origin + '/api/identity/session' &&
        response.request().method() === 'POST',
    ),
    button(a.page, 'Sign in with passkey').click(),
  ])
  check(
    denied.status() === 401 && (await a.key()).signCount > s.A.signCount,
    'Old passkey was not explicitly denied',
  )

  // The page can discard the refused reply's body before it is read. The refusal is then its
  // status, the asserted counter and a page that is still signed out.
  const reason = await denied.json().then(
    (body: { error?: unknown }) => body.error,
    () => undefined,
  )
  check(reason === undefined || reason === 'Invalid passkey proof', 'Unexpected denial reason')

  if (reason === undefined) await button(a.page, 'Sign in with passkey').waitFor()

  // Checkpoint the asserted counters so a rerun of this read-only stage never replays them.
  s.A = await a.key()
  r.save(s)
  const recovered = await actor(r.browser, p, r.journal, r.fence)
  await openPinnedWallet(recovered, origin)
  await signInAs(r, recovered, 'B')
  const grant = { b: keyAddress(s.B), token: p.token, capUnits: BigInt(s.replacement.cap) }
  const head = await finalized(client)
  const expiry = BigInt(limitedExpiry(s.replacement))
  const contracts = await contractsAt(head.number, head.hash)
  await verifyLimitedKey(contracts, w.sender, grant, expiry, grant.capUnits, head.number)
  await recovered.page.context().close()
  const block = await client.getBlock({ blockNumber: BigInt(s.recovered.block) })
  check(block.hash === s.recovered.blockHash, 'Original replacement is not canonical')

  // Never skip the real grant expiry or the delay from the canonical inclusion block.
  const period = recoveryPeriod(s.replacement.recoveryPeriodSeconds)
  s.wake = Math.max(Number(expiry), Number(block.timestamp) + period) * 1000
  delete s.A
  delete s.codes
}

async function confirmPromotion({ s, w, a, client }: Run) {
  check(s.operation && s.promotion && s.B && !s.H, 'Missing promotion checkpoint')

  if (!(await ui.promotionRecorded(a, w.sender, s.operation, s.promotion.id))) {
    console.log('Promotion pending. Rerun confirm-promotion in a few minutes.')
    return false
  }

  const head = await finalized(client)
  await verifyPromoted(w.sender, keyAddress(s.B), s.promotion.next, head.number, head.hash)
  s.promotionBlock = { number: String(head.number), hash: head.hash }
  delete s.operation
  return true
}

// The only send in the campaign, signed by B as a configured owner after promotion.
async function promotedPayment(r: Run) {
  const { s, w, a, client, p } = r
  check(s.B && s.promotion && s.promotionBlock && s.deposit && !s.transfer, 'Missing promotion')
  await signInAs(r, a, 'B')
  const b = keyAddress(s.B)
  const head = await finalized(client)
  await verifyPromoted(w.sender, b, s.promotion.next, head.number, head.hash)
  reserve(r, 'transfer')
  const count = (await a.key()).signCount
  const paid = await payment(r.browser, a, client, p, w, 'transfer', r.journal)
  check((await a.key()).signCount > count, 'No promoted B payment assertion')
  check(s.payments.transfer === paid.id, 'Transfer ID differs from journal')
  await verifyPromoted(w.sender, b, s.promotion.next, BigInt(paid.block), paid.blockHash)
  s.transfer = paid
  delete s.B
}

type Mail = ui.Mail

// The veto is this campaign's negative control, so a closed window stops it for good. Say what is
// left before refusing: the vetoed request's passkey is kept, and once that request releases it is
// the wallet's only limited key. Public facts only: the phase, a signer address and a time.
function missedVeto(s: State, status: RecoveryStatus): never {
  const { phase } = status

  if (phase === 'vetoed') {
    console.log('The request is vetoed, but not by this runner. Reconcile by hand.')
    throw new Refusal('Veto is no longer open')
  }

  console.log(`The request to veto is ${phase}: its veto period closed without a veto.`)
  console.log('This campaign cannot pass acceptance. Keep its private directory unchanged.')

  if (phase === 'pending' || phase === 'uncertain') {
    console.log('Its release may still finalize: check its status with the continue code.')
  } else if (phase === 'limited') {
    const until = new Date(status.expiresMs ?? 0).toISOString()
    console.log(`It released: A is retired, and its passkey is the limited key until ${until}.`)
  } else if (phase === 'expired') {
    console.log('It expired. If it had released, A is retired and its limited access has ended.')
  }

  if (s.vetoB) {
    console.log(
      `That passkey is vetoB in the checkpoint (${keyAddress(s.vetoB)}). A browser that loads ` +
        'it as a virtual authenticator, as this runner does, can sign in with any limited access ' +
        'left, and with H request full access once that ended and the recovery period passed.',
    )
  } else console.log("This checkpoint predates vetoB: nobody holds that request's passkey.")

  console.log('A new attempt needs fresh wallets and a new private directory: an owner decision.')
  throw new Refusal('Veto is no longer open')
}

// Read-only discrepancy checks before any write. False means not yet actionable: wait, no change.
async function preflight(r: Run, mail?: Mail) {
  const { s, a, w, client, p } = r

  switch (s.stage) {
    case 'verify':
      check(mail?.landing, 'Link has no reviewed POST contract; coordinate before opening it')
      return true
    case 'promote': {
      check(s.operation, 'Missing limited operation')
      const { phase } = await ui.resume(a, w.sender, s.operation)

      if (phase === 'limited') return false

      check(phase === 'expired', 'Limited operation did not expire')
      return true
    }
    case 'request-veto': {
      check(s.operation, 'Missing denied request')
      const { phase } = await ui.resume(a, w.sender, s.operation)

      if (phase === 'possess-H') return false

      check(phase === 'expired', 'Denied request did not expire')
      return true
    }
    case 'veto': {
      check(mail?.landing, 'Link has no reviewed POST contract; coordinate before opening it')
      check(s.operation && s.vetoId && s.replacement?.id === s.vetoId, 'Missing request to veto')
      const status = await ui.resume(a, w.sender, s.operation)

      if (status.phase !== 'awaiting-delivery' && status.phase !== 'waiting') missedVeto(s, status)

      return true
    }
    case 'deposit':
    case 'pay': {
      const kind = s.stage === 'deposit' ? 'deposit' : 'transfer'
      const now = await balances(client, p, w)
      check(
        !s.spent.includes(kind) &&
          now.sender === (kind === 'deposit' ? 0n : amounts.deposit) &&
          now.recipient === 0n,
        'Balances differ from the unspent budget',
      )

      if (kind === 'transfer') return true

      // The wallet refuses every sign-in until the enrollment upgrade is final: it reads the
      // finalized configuration first. Wait for that state on the chain before signing in.
      check(s.H && s.enrollment, 'Missing reviewed enrollment')
      const owners = { a: w.sender, h: keyAddress(s.H), c: s.enrollment.cosigner }

      if (await enrollmentFinal(client, w.sender, enrollment(owners).config)) return true

      console.log('Enrollment upgrade not finalized yet.')
      return false
    }
    default:
      return true
  }
}

async function stepRequest(r: Run) {
  const { s } = r

  if (s.stage === 'request-replacement') await standing(r, 'vetoed', false)

  await request(r)

  // An approved request opens at once and stays open at least through notice delivery and
  // the full wait, so its wallet's pause is observed here, not after the wait.
  if (s.stage === 'request-veto') await standing(r, 'veto', true)

  if (s.stage === 'request-replacement') {
    await standing(r, 'wait', true)
    await pausedSend(r)
  }
}

async function stepVeto(r: Run, mail?: Mail) {
  const { s, a, w } = r
  check(mail?.action === 'veto', 'Wrong veto mail action')
  check(s.operation, 'Missing veto operation')
  check(s.vetoId === mail.id, 'Wrong veto mail ID')
  await ui.confirmMail(a, mail)
  const { phase } = await ui.resume(a, w.sender, s.operation)
  check(phase === 'vetoed', 'Veto not recorded')

  // The vetoed request can never release now, so its passkey opens nothing: drop it.
  delete s.vetoB

  // Allow the worker to settle the vetoed journal before trying another request.
  s.wake = Date.now() + 60_000
}

async function stepPromote(r: Run) {
  const { s, a, w } = r
  check(s.operation, 'Missing promotion operation')
  check(s.replacement, 'Missing replacement record')
  check(s.recovered, 'Missing recovered record')
  check(s.H, 'Missing backup key H')
  check(s.B, 'Missing replacement key B')
  check(!s.A, 'Primary key A still present')
  const { b, ...terms } = await ui.promote(
    a,
    r.p,
    w.sender,
    s.operation,
    s.H,
    s.B,
    s.replacement.cosigner,
    s.recovered.hash,
  )
  s.promotion = terms
  s.B = b
  delete s.H
}

async function step(r: Run, mail?: Mail, inbox?: string): Promise<boolean> {
  const { s, a, w } = r

  switch (s.stage) {
    case 'email':
      check(inbox, 'Dedicated mailbox required')
      await daily(r)
      s.codes = await ui.requestEmail(a, w.sender, inbox)
      return true
    case 'verify':
      check(mail?.action === 'verify-inbox', 'Received verification required')
      check(s.codes, 'Missing recovery codes')
      await ui.confirmMail(a, mail)
      s.verifyId = mail.id
      return true
    case 'enroll': {
      check(s.codes, 'Missing enrollment codes')
      check(s.verifyId, 'Missing verified inbox')
      await daily(r)
      const result = await ui.enroll(a, r.p, w.sender, s.codes.operation, s.verifyId)
      s.A = await a.key()
      s.H = result.backup
      s.enrollment = result.review
      return true
    }
    case 'deposit':
      await fund(r)
      return true
    case 'deny':
    case 'request-veto':
    case 'request-replacement':
      await stepRequest(r)
      return true
    case 'veto':
      await stepVeto(r, mail)
      return true
    case 'notice':
      check(mail?.action === 'veto', 'Wrong delivered notice action')
      check(s.replacement?.id === mail.id, 'Wrong delivered notice ID')
      return notice(r)
    case 'settle':
      return settle(r)
    case 'limited':
      await standing(r, 'released', false)
      await limited(r)
      return true
    case 'promote':
      await stepPromote(r)
      return true
    case 'confirm-promotion':
      return confirmPromotion(r)
    case 'pay':
      await promotedPayment(r)
      return true
    default:
      throw new Refusal('Unexpected stage')
  }
}

function readMail(dir: string, s: State): Mail | 'absent' | undefined {
  const files = { verify: 'verify.mail', veto: 'veto.mail', notice: 'notice.mail' } as const

  if (s.stage !== 'verify' && s.stage !== 'veto' && s.stage !== 'notice') return undefined

  const input = privateInput(dir, files[s.stage], 512)

  if (!input) {
    console.log(`Waiting for the delivered message in ${files[s.stage]}.`)
    return 'absent'
  }

  if (s.stage !== 'verify') {
    check(s.replacement, 'Missing expected request ID')
    return ui.receivedMail(input, 'veto', s.replacement.id)
  }

  const binding = privateInput(dir, 'verify.reference', 128)

  if (!binding) {
    console.log('Need the wallet and request UUID from the independently staged inbox record.')
    return 'absent'
  }

  const [wallet, id, ...rest] = binding.split(/\r?\n/)
  check(!rest.length, 'Extra lines in verification binding')
  check(address(wallet) === s.wallet?.sender, 'Wrong verification wallet')
  return ui.receivedMail(input, 'verify-inbox', uuid(id))
}

function receipt(s: State) {
  check(s.stage === 'done', 'Incomplete evidence: stage')
  check(s.enrolled, 'Incomplete evidence: enrollment')
  check(s.recovered, 'Incomplete evidence: recovery')
  check(s.deposit, 'Incomplete evidence: deposit')
  check(s.transfer, 'Incomplete evidence: transfer')
  check(s.promotion, 'Incomplete evidence: promotion')
  check(s.promotionBlock, 'Incomplete evidence: promotion block')
  check(s.paused?.veto, 'Incomplete evidence: paused veto')
  check(s.paused.vetoed, 'Incomplete evidence: paused vetoed')
  check(s.paused.wait, 'Incomplete evidence: paused wait')
  check(s.paused.refused, 'Incomplete evidence: paused refused')
  check(s.paused.released, 'Incomplete evidence: paused released')
  check(s.vetoId, 'Incomplete evidence: veto ID')
  check(!s.vetoB, 'Incomplete evidence: leftover veto passkey')
  check(s.replacement, 'Incomplete evidence: replacement')
  check(budget.every((kind) => s.spent.includes(kind)), 'Incomplete evidence: budget coverage')
  check(s.spent.length === budget.length, 'Incomplete evidence: budget length')
  check(!s.A, 'Incomplete evidence: leftover A')
  check(!s.B, 'Incomplete evidence: leftover B')
  check(!s.H, 'Incomplete evidence: leftover H')
  check(!s.operation, 'Incomplete evidence: leftover operation')
  check(!s.codes, 'Incomplete evidence: leftover codes')

  // Public chain facts and service IDs only: no credential, code, token or link.
  return {
    origin: s.origin,
    build: s.build,
    manifest: s.manifest,
    wallet: s.wallet,
    enrollment: s.enrolled,
    vetoedRequest: s.vetoId,
    replacementRequest: s.replacement.id,
    vetoWindow: { notBefore: s.notBefore, expires: s.expires },
    ...(s.continued && { continuedEnrollment: new Date(s.continued.at).toISOString() }),
    replacement: s.recovered,
    promotion: { id: s.promotion.id, next: s.promotion.next, finalized: s.promotionBlock },
    deposit: s.deposit,
    promotedTransfer: s.transfer,
    outgoingPause: s.paused,
  }
}

// True when this invocation may touch the network. Sets the exit code for every other outcome.
function actionable(s: State) {
  if (s.busy) {
    const reserved = s.spent.map((kind) => `${kind}${s.payments[kind] ? ' (created)' : ''}`)
    console.log(
      `Interrupted write in ${s.stage}; reserved spend: ${reserved.join(', ') || 'none'}.`,
    )
    throw new Refusal('Reconcile the interrupted stage by hand; never replay its writes')
  }

  if (s.stage === 'done') {
    receipt(s)
    process.exitCode = 0
    console.log('Checkpoint already reconciled. No new run was made.')
    return false
  }

  process.exitCode = 75

  if (s.wake && Date.now() < s.wake) {
    console.log(`Rerun ${s.stage} after ${new Date(s.wake).toISOString()}.`)
    return false
  }

  return true
}

// Binds each created payment ID to its prior reservation, durably, as soon as the wallet shows it.
function paymentJournal(s: State, save: (s: State) => void): Journal {
  return {
    append(event, data) {
      if (event !== 'operation' || !data || !('id' in data) || !('kind' in data)) return

      check(data.kind === 'deposit' || data.kind === 'transfer', 'Unexpected payment kind')
      check(s.spent.includes(data.kind), 'Unreserved payment')
      check(!s.payments[data.kind], 'Duplicate reserved payment')
      s.payments[data.kind] = uuid(data.id)
      save(s)
    },
    close() {},
  }
}

// The stage's one busy fence, set right before its first write and never earlier: a stage that
// stops before it wrote nothing, so it reruns as it is. A read-only stage must never write.
function stageFence(s: State, stage: Stage, save: (s: State) => void) {
  return () => {
    check(!readOnly.includes(stage), 'A read-only stage attempted a write')

    if (s.busy) return

    s.busy = true
    save(s)
  }
}

interface StageContext {
  s: State
  p: Pins
  client: ReturnType<typeof reader>
  browser: Awaited<ReturnType<typeof launch>>
  lock: ReturnType<typeof exclusive>
  fence: () => void
  journal: Journal
  mail: Mail | undefined
  inbox: string | undefined
  resume: { raw: string; continued: ReturnType<typeof strandedEmail> } | undefined
}

async function runStage(ctx: StageContext): Promise<boolean> {
  const { s, p, client, browser, lock, fence, journal, mail, inbox, resume } = ctx
  const stage = s.stage
  const a = await actor(browser, p, journal, fence)
  await openPinnedWallet(a, origin)

  if (stage === 'fresh') {

    // Creating the two wallets is this stage's first write.
    fence()
    await fresh(browser, a, p, journal, s, fence)
    return true
  }

  check(s.wallet, 'Missing wallet state')
  check(!s.A || keyAddress(s.A) === address(s.wallet.sender), 'Wrong wallet')
  check(
    publicKeyToAddress(hex(s.recipientPoint, 65)) === s.wallet.recipient,
    'Wrong disposable recipient',
  )
  distinct(s.wallet, p)
  const run = { s, w: s.wallet, p, client, browser, a, journal, save: lock.save, fence }

  if (!(await preflight(run, mail))) {
    console.log(`${stage} is not actionable yet. No write was made; rerun later.`)
    return false
  }

  // Reserve last, so a failed read or browser start leaves the stranded checkpoint as it was.
  if (resume) {
    await unspent(run)
    reserveContinuation(lock, s, resume.raw, resume.continued)
    console.log(`Continued ${stage} at ${new Date(resume.continued.at).toISOString()}.`)
  }

  delete s.wake
  return step(run, mail, inbox)
}

async function execute(
  s: State,
  p: Pins,
  dir: string,
  lock: ReturnType<typeof exclusive>,
  stranded: string | undefined,
) {
  const stage = s.stage
  const index = stages.indexOf(stage)
  check(index >= 0, 'Unknown stage')

  // Every continuation precondition the runner can check offline comes before any network read.
  const resume =
    stranded === undefined
      ? undefined
      : { raw: stranded, continued: strandedEmail(dir, s, stranded, Date.now()) }

  if (resume) process.exitCode = 75
  else if (!actionable(s)) return

  let inbox: string | undefined

  if (stage === 'fresh' || stage === 'email') {
    inbox = privateInput(dir, 'mailbox', 320)
    check(inbox, 'Dedicated private mailbox required')
    check(validMailbox(inbox), 'Invalid private mailbox')
  }

  const mail = readMail(dir, s)

  if (mail === 'absent') return

  const client = reader()
  await finalized(client, p.block, p.blockHash)
  const browser = await launch()
  const timer = setTimeout(() => void browser.close().catch(() => {}), stageBudgetMs)
  const journal = paymentJournal(s, lock.save)
  const fence = stageFence(s, stage, lock.save)

  try {
    const advanced = await runStage({
      s, p, client, browser, lock, fence, journal, mail, inbox, resume,
    })

    if (!advanced) return

    if (mail) unlinkSync(join(dir, stage + '.mail'))

    s.stage = stages[index + 1]!
    s.busy = false
    lock.save(s)

    if (s.stage === 'done') {
      lock.record('receipt.json', receipt(s))
      process.exitCode = 0
    }

    const next = s.wake ? ` after ${new Date(s.wake).toISOString()}` : ''
    console.log(`Finished ${stage}; next: ${s.stage}${next}.`)
  } finally {
    clearTimeout(timer)
    await browser.close()
  }
}

async function main() {
  check(
    process.env.JOURNEY_LIVE === 'disposable-recovery-deposit10-send1-promote',
    'Live opt-in required: JOURNEY_LIVE=disposable-recovery-deposit10-send1-promote',
  )
  check(
    process.env.JOURNEY_ORIGIN === undefined ||
      /^http:\/\/localhost:[1-9]\d{0,4}$/.test(process.env.JOURNEY_ORIGIN),
    'Unsupported origin',
  )
  check(
    !process.execArgv.some((arg) =>
      /^--(?:inspect|trace|tls-keylog|report|cpu-prof|heap-prof)/.test(arg),
    ),
    'Disable tracing',
  )
  const args = process.argv.slice(2)
  check(
    args.length === 0 || (args.length === 1 && args[0] === continueFlag),
    'Unknown argument; the only option is --continue-stranded-email',
  )
  process.umask(0o077)
  const { build, dir: path, pins } = options(process.env)
  const dir = privateDirectory(path)
  process.env.TMPDIR = dir
  const lock = exclusive(dir)

  try {
    const input = privateInput(dir, 'state.json')
    const state: State = input
      ? JSON.parse(input)
      : {
          version: 4,
          origin,
          build,
          manifest: pins.digest,
          stage: 'fresh',
          busy: false,
          spent: [],
          payments: {},
        }
    check(state.version === 4, 'Checkpoint version mismatch')
    check(state.origin === origin, 'Checkpoint origin mismatch')
    check(state.build === build, 'Checkpoint build mismatch')
    check(state.manifest === pins.digest, 'Checkpoint manifest mismatch')
    check(Array.isArray(state.spent), 'Checkpoint spend log corrupt')
    boundContinuation(dir, state)
    check(input || !args.length, 'No checkpoint to continue')
    await execute(state, pins, dir, lock, args.length ? input : undefined)
  } finally {
    lock.close()
  }
}

await main().catch((error: unknown) => {

  // Refusals carry fixed text written here. Other errors can contain credentials, fragments
  // and signed bodies, so they are never printed.
  if (error instanceof Refusal) console.error(`Refused: ${error.message}`)
  else {
    const kind =
      error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'unknown'
    console.error(
      `Recovery journey incomplete (${kind}). Inspect private checkpoint; never replay writes.`,
    )

    // A Playwright timeout names the action and the locator it waited for, both fixed in this
    // code. Print only those lines, with anything hex- or token-like removed.
    if (error instanceof Error && error.name === 'TimeoutError') {
      const lines = error.message.split('\n')
      const shown = [lines[0] ?? '', ...lines.filter((line) => /^\s*- waiting for /.test(line))]
      for (const line of shown.slice(0, 3)) {
        const safe = line.trim().replace(/0x[0-9a-fA-F]{8,}|[A-Za-z0-9_+/=-]{24,}/g, '…')
        console.error(`  ${safe.slice(0, 160)}`)
      }
    }
  }

  process.exitCode = 1
})
