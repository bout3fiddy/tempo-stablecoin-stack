import { limitedExpiry, recoveryPeriod } from '../../../chain/recovery/plan.ts'
import { createHash } from 'node:crypto'
import { parseUnits, type Address, type Hex } from 'viem'
import { backupStartDomain } from '../../../shared/protocol/recovery-credential.ts'
import {
  recoveryPath,
  reviewedVetoSeconds,
  type RecoveryPhase,
  type RecoveryRouteInputs,
  type RecoveryStatus,
} from '../../../shared/protocol/recovery-service.ts'
import { address, choice, hex, uuid } from '../../../web/values.ts'
import { button } from '../../local-journey/browser.ts'
import { check, type Pins } from '../../local-journey/safety.ts'
import { value } from '../../local-journey/wallet.ts'
import { origin } from '../config.ts'
import {
  keyAddress,
  reply as readReply,
  type Actor,
  type Credential,
  type Post,
} from './browser.ts'

const panel = (a: Actor) => a.page.getByTestId('recovery-panel')
const path = (route: keyof RecoveryRouteInputs) => `${recoveryPath}${route}` as const
const post = (operation: string, route: keyof RecoveryRouteInputs): Post => ({
  path: path(route),
  fields: { operation },
})

// Exhaustive over the shared protocol, so a renamed or added phase fails typecheck here.
const known = {
  'verify-inbox': true,
  'possess-A': true,
  'register-H': true,
  'possess-H': true,
  'register-B': true,
  'possess-B': true,
  prepare: true,
  approve: true,
  pending: true,
  enrolled: true,
  'awaiting-delivery': true,
  waiting: true,
  limited: true,
  expired: true,
  vetoed: true,
  refused: true,
  uncertain: true,
} satisfies Record<RecoveryPhase, true>
const phases = Object.keys(known) as RecoveryPhase[]

function millis(raw: unknown) {
  check(typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0, 'Invalid service time')
  return raw
}

// The service's typed status is the authority. Displayed copy may change without notice.
export function typedStatus(raw: Record<string, unknown>): RecoveryStatus {
  const phase = choice(raw.phase, phases)

  if (phase === 'enrolled') return { phase, transactionHash: hex(raw.transactionHash, 32) }

  if (phase === 'limited') {
    const transactionHash = hex(raw.transactionHash, 32)
    const expiresMs = millis(raw.expiresMs)

    if (raw.notBeforeMs === undefined) return { phase, transactionHash, expiresMs }

    const notBeforeMs = millis(raw.notBeforeMs)
    check(notBeforeMs < expiresMs, 'Invalid veto window')
    return { phase, transactionHash, notBeforeMs, expiresMs }
  }

  if (phase !== 'waiting') {
    return raw.expiresMs === undefined ? { phase } : { phase, expiresMs: millis(raw.expiresMs) }
  }

  const notBeforeMs = millis(raw.notBeforeMs)
  const expiresMs = millis(raw.expiresMs)
  check(notBeforeMs < expiresMs, 'Invalid veto window')
  return { phase, notBeforeMs, expiresMs }
}

export async function settings(a: Actor, wallet: Address) {
  await a.page.goto(origin + '/settings')
  check(address(await value(panel(a), 'Current wallet')) === wallet, 'Profile wallet mismatch')
}

export async function requestEmail(a: Actor, wallet: Address, inbox: string) {
  await settings(a, wallet)
  await panel(a).getByLabel('Recovery email').fill(inbox)
  const [, enrolled] = await a.click(
    'Set up recovery',
    {
      path: '/api/identity/recovery-bridge',
      fields: { inbox },
      owner: wallet,
    },
    { path: path('enroll'), fields: { inbox }, extra: 'bridge' },
  )
  check(enrolled, 'Missing enrollment reply')
  const codes = { operation: hex(enrolled.operation, 32), locator: hex(enrolled.locator, 32) }

  // The page shows no codes. This browser keeps the request so that a reload reopens it.
  check((await kept(a, wallet.toLowerCase())) === codes.operation, 'Browser did not keep the request')
  return codes
}

// Where the wallet keeps the request a browser has open (web/recovery/client.ts).
const slot = (scope: string) => `demousd.recovery.v1:${scope}`

async function kept(a: Actor, scope: string) {
  const saved = await a.page.evaluate((key) => localStorage.getItem(key), slot(scope))
  return saved ? hex(JSON.parse(saved).operation, 32) : null
}

export type Action = 'verify-inbox' | 'veto'
export interface Mail {
  url: string
  action: Action
  id: string
  token: Hex

  // Only the wallet's landing codec has a reviewed POST contract; see confirmMail.
  landing: boolean
}

// Only a verbatim delivered link in a private file. Never synthesize a witness or rewrite origins.
// The request line binds a cancel link, whose fragment carries only the token, to its request.
export function receivedMail(content: string, action: Action, expected: string): Mail {
  const [reference, url, ...rest] = content.split(/\r?\n/)
  const id = uuid(reference)
  check(id === expected && !rest.length && url && url.length <= 256, 'Wrong mail')
  const landing = `${origin}/recovery/mail#${action}:${id}:`
  const cancel = `${origin}/recovery/cancel#`

  if (url.startsWith(landing)) {
    const token = hex(url.slice(landing.length), 32)
    check(url === landing + token, 'Invalid mail token')
    return { url, action, id, token, landing: true }
  }

  check(action === 'veto' && url.startsWith(cancel), 'Wrong mail link')
  const token = hex('0x' + url.slice(cancel.length), 32)
  check(url === cancel + token.slice(2), 'Invalid mail token')
  return { url, action, id, token, landing: false }
}

// The landing page's first button is its one decision. Locate it by role, not by its copy.
export async function confirmMail(a: Actor, mail: Mail) {
  check(mail.landing, 'Cancel link has no reviewed POST contract; coordinate before vetoing')
  const { action, id, token } = mail
  await a.page.goto(mail.url)
  const control = a.page.getByTestId('recovery-email-action').getByRole('button').first()
  await control.waitFor()
  check(a.page.url() === origin + '/recovery/mail', 'Mail fragment was not cleared')
  const fields = { id, token }
  const decision = { path: path(action), fields }
  const replies =
    action === 'verify-inbox'
      ? await a.press(control, { path: '/api/identity/recovery-inbox', fields }, decision)
      : await a.press(control, decision)
  check(replies.at(-1)?.received === true, 'Decision not received')
}

const statusReply = (a: Actor) =>
  a.page.waitForResponse(
    (r) => r.url() === origin + path('status') && r.request().method() === 'POST',
  )

// While a phase advances by itself the page reads status on its own and offers no button; then a
// reload reopens the kept request and reads it once.
export async function status(a: Actor, operation: Hex) {
  const manual = panel(a).getByRole('button', { name: 'Check status', exact: true })

  if (await manual.isVisible()) {
    const [reply] = await a.click('Check status', post(operation, 'status'))
    check(reply, 'Missing status reply')
    return typedStatus(reply)
  }

  const answered = statusReply(a)
  await a.page.reload()
  return typedStatus(await readReply(await answered))
}

// A later visit in the browser that started the request: it kept the request and reopens it on
// load. Each stage runs in a new browser context, so put back what the earlier one kept.
export async function resume(a: Actor, wallet: Address, operation: Hex, profile = false) {
  const target = origin + (profile ? '/settings' : '/recover')
  const scope = profile ? wallet.toLowerCase() : 'signed-out'
  const request = { operation, action: profile ? 'upgrade' : 'replace', wallet }

  // The page reads its deployment after load. Let that finish before reloading: the guard
  // inspects the reply, and a reload that cancels it mid-read stops the whole run.
  const loaded = a.page.waitForResponse((r) => r.url() === origin + '/api/deployment')
  await a.page.goto(target)
  await loaded
  await a.page.evaluate(
    ([key, value]) => localStorage.setItem(key!, value!),
    [slot(scope), JSON.stringify(request)],
  )
  const answered = statusReply(a)
  await a.page.reload()
  const reply = typedStatus(await readReply(await answered))

  if (profile) check(address(await value(panel(a), 'Current wallet')) === wallet, 'Wrong profile')

  return reply
}

// Signed out, the backup key alone starts recovery: it names its wallet, and the page sends the
// start handle derived from its credential ID. No address and no code is typed.
export async function start(a: Actor, wallet: Address, h: Credential) {
  await a.use('H', h)
  await a.page.goto(origin + '/recover')
  const id = Buffer.from(h.credentialId, 'base64').toString('base64url')
  const locator = `0x${createHash('sha256').update(backupStartDomain + id).digest('hex')}`
  const [started] = await a.click('Recover with backup key', {
    path: path('start'),
    fields: { locator },
  })
  check(started, 'Missing start reply')
  const operation = hex(started.operation, 32)
  check((await kept(a, 'signed-out')) === operation, 'Browser did not keep the request')
  check(address(await value(panel(a), 'Wallet to recover')) === wallet, 'Wrong wallet found')
  check((await status(a, operation)).phase === 'possess-H', 'Recovery did not await H')
  return operation
}

const begin = (operation: string) => post(operation, 'begin')
const finish = (operation: string): Post => ({ ...post(operation, 'finish'), extra: 'proofJSON' })

// One press per passkey prompt: the page asks for the challenge and opens the prompt itself.
async function credential(a: Actor, operation: string, label: string) {
  await a.click(label, begin(operation), finish(operation))
}

// The same press, when the step it finishes leads to a review the page opens by itself.
async function credentialThenReview(a: Actor, operation: string, label: string) {
  const [, , prepared] = await a.click(
    label,
    begin(operation),
    finish(operation),
    post(operation, 'prepare'),
  )
  check(prepared, 'Missing review reply')
  return prepared
}

// A prompt that produces nothing must leave the step open: the page says why, sends no proof,
// and the next press gets a new challenge. `label` is pressed with an authenticator that cannot
// answer (it already holds one of the wallet's passkeys).
async function refusedPrompt(a: Actor, operation: string, label: string) {
  await a.click(label, begin(operation))
  await panel(a).getByRole('status').filter({ hasText: /already holds a passkey/ }).waitFor()
}

// The service's possession challenge lasts at most 120,000 ms. With no matching credential the
// browser prompt cannot answer it. No finish or approve permit is armed, so any finish POST is
// blocked and stops the context.
export async function denyWithoutBackup(a: Actor, _wallet: Address, operation: Hex) {
  await a.use('H') // Empty USB authenticator; no matching enrolled H.
  await a.click('Confirm with backup key', begin(operation))
  await a.page.waitForTimeout(125_000)
  const { phase } = await status(a, operation)
  check(phase === 'possess-H', 'Unproven H advanced recovery')
}

// The journal worker seals, broadcasts, then reconciles. Each poll is a status read, never
// a second approval. A receipt without finalized enrollment cannot release the deposit.
export async function waitEnrolled(a: Actor, operation: Hex) {
  for (let poll = 0; poll < 48; poll++) {
    const { phase, transactionHash } = await status(a, operation)

    if (phase === 'enrolled') return hex(transactionHash, 32)

    check(phase === 'pending', 'Enrollment left the pending phase without finalizing')
    await a.page.waitForTimeout(5_000)
  }

  throw new Error('Enrollment not finalized within 240 seconds')
}

function instant(text: string) {
  const date = Date.parse(text.replace(' ', 'T').replace(' UTC', 'Z'))
  check(Number.isSafeInteger(date) && date > 0, 'Invalid displayed time')
  return date
}

function assertPreparedMatches(
  prepared: Record<string, unknown>,
  expected: {
    id: string
    digest: Hex
    intent: Hex
    wallet: Address
    h: Address
    cosigner: Address
    p: Pins
    validAfter: number
    validBefore: number
    cap: string
    b: Address | undefined
  },
) {
  const { id, digest, intent, wallet, h, cosigner, p, validAfter, validBefore, cap, b } = expected
  check(prepared.action === (b ? 'replace' : 'upgrade'), 'Review action mismatch')
  check(uuid(prepared.operationId) === id, 'Review operationId mismatch')
  check(hex(prepared.digest, 32) === digest, 'Review digest mismatch')
  check(hex(prepared.intent, 32) === intent, 'Review intent mismatch')
  check(address(prepared.wallet) === wallet, 'Review wallet mismatch')
  check(address(prepared.backup) === h, 'Review backup mismatch')
  check(address(prepared.cosigner) === cosigner, 'Review cosigner mismatch')
  check(address(prepared.token) === p.token, 'Review token mismatch')
  check(address(prepared.sponsor) === p.sponsor, 'Review sponsor mismatch')
  check(prepared.validAfter === validAfter, 'Review validAfter mismatch')
  check(prepared.validBefore === validBefore, 'Review validBefore mismatch')
  check(prepared.capUnits === cap, 'Review capUnits mismatch')
  check(
    b ? address(prepared.replacement) === b : prepared.replacement === null,
    'Review replacement mismatch',
  )
}

// `prepared` is the service's reply for the review the page opened after the last passkey step.
async function boundReview(
  a: Actor,
  operation: string,
  prepared: Record<string, unknown>,
  p: Pins,
  wallet: Address,
  h: Address,
  b?: Address,
) {
  const card = panel(a).getByRole('region', { name: 'Recovery transaction review' })
  check(address(await value(card, 'Wallet')) === wallet, 'Wrong recovery review wallet')
  check(address(await value(card, 'Backup signer')) === h, 'Wrong recovery review backup')
  check(address(await value(card, 'Token')) === p.token, 'Wrong recovery review token')
  check(address(await value(card, 'Sponsor')) === p.sponsor, 'Wrong recovery review sponsor')
  const id = uuid(await value(card, 'Operation ID'))
  const digest = hex(await value(card, 'Signing digest'), 32)
  const intent = hex(await value(card, 'Possession intent'), 32)
  const cosigner = address(await value(card, 'Recovery cosigner'))
  const validAfter = instant(await value(card, 'Executable from')) / 1000
  const validBefore = instant(await value(card, 'Executable before')) / 1000
  check(validAfter < validBefore, 'Review window inverted')
  check(validBefore - validAfter <= 120, 'Review window exceeds 120s')
  const period = prepared.recoveryPeriodSeconds
  const terms = {
    validAfter,
    validBefore,
    ...(period !== undefined && { recoveryPeriodSeconds: recoveryPeriod(period) }),
  }
  let cap = '0'
  const vetoSeconds = reviewedVetoSeconds(prepared.vetoSeconds)

  if (b) {
    check((await value(card, 'Veto period')) === `${vetoSeconds} seconds`, 'Wrong veto period')
    check(
      instant(await value(card, 'Access expires')) === limitedExpiry(terms) * 1000,
      'Unexpected displayed expiry',
    )
    check(address(await value(card, 'Replacement signer')) === b, 'Wrong replacement')
    const limit = /^(\d{1,3}(?:\.\d{1,6})?) demoUSD total$/.exec(
      await value(card, 'Limited transfer budget'),
    )
    check(Boolean(limit?.[1]), 'Invalid replacement budget')
    const units = parseUnits(limit![1]!, 6)
    check(units >= 1_000_000n && units <= 100_000_000n, 'Unexpected replacement budget')
    cap = String(units)
  }

  assertPreparedMatches(prepared, {
    id,
    digest,
    intent,
    wallet,
    h,
    cosigner,
    p,
    validAfter,
    validBefore,
    cap,
    b,
  })
  await credentialThenReview(a, operation, b ? 'Confirm with new passkey' : 'Test backup key')
  return { id, digest, intent, cosigner, cap, ...terms, vetoSeconds }
}

export type Terms = Awaited<ReturnType<typeof boundReview>>

async function promotionPhase(a: Actor, operation: Hex) {
  const [reply] = await a.click('Check full access status', post(operation, 'promotion-status'))
  check(reply, 'Missing promotion status')
  return reply
}

export async function promote(
  a: Actor,
  p: Pins,
  wallet: Address,
  operation: Hex,
  h: Credential,
  b: Credential,
  cosigner: Address,
  original: Hex,
) {
  check((await resume(a, wallet, operation)).phase === 'expired', 'Limited grant not expired')

  // An existing attempt is reconciled read-only in confirm-promotion, never opened twice.
  const before = await promotionPhase(a, operation)
  check(before.phase === 'none' || before.phase === 'review', 'Promotion already attempted')
  const [opened] = await a.click('Request full access', post(operation, 'promotion-open'))
  check(opened, 'Missing promotion review')
  const card = panel(a).getByRole('region', { name: 'Full access review' })
  await card.getByText('Transaction details', { exact: true }).click()
  check(
    address(await value(card, 'Wallet')) === wallet &&
      address(await value(card, 'Replacement signer')) === keyAddress(b) &&
      address(await value(card, 'Backup signer')) === keyAddress(h) &&
      address(await value(card, 'Recovery cosigner')) === cosigner &&
      address(await value(card, 'Sponsor')) === p.sponsor &&
      address(await value(card, 'Fee token')) === p.token &&
      hex(await value(card, 'Replacement transaction'), 32) === original,
    'Unexpected promotion terms',
  )
  const id = uuid(await value(card, 'Promotion ID'))
  const digest = hex(await value(card, 'Signing digest'), 32)
  const next = hex(await value(card, 'New configuration'), 32)
  check(
    uuid(opened.id) === id &&
      hex(opened.digest, 32) === digest &&
      hex(opened.nextConfig, 32) === next &&
      hex(opened.originalTransactionHash, 32) === original &&
      address(opened.wallet) === wallet &&
      address(opened.cosigner) === cosigner &&
      address(opened.sponsor) === p.sponsor &&
      address(opened.token) === p.token,
    'Displayed promotion differs from the service terms',
  )
  await a.use('B', b)
  await button(a.page, 'Verify replacement passkey').click()
  await button(a.page, 'Approve with backup key').waitFor()
  const verified = await a.key()
  check(
    verified.signCount > b.signCount && digest === (await value(card, 'Signing digest')),
    'Missing fresh replacement proof or changed terms',
  )
  await a.use('H', h)
  const [approved] = await a.click('Approve with backup key', {
    path: path('promotion-approve'),
    fields: { operation, id },
    extra: 'promotionProofs',
  })
  check(approved?.phase === 'pending' && approved.id === id, 'Promotion not accepted')
  check((await a.key()).signCount > h.signCount, 'Missing fresh hardware approval')
  return { id, digest, next, b: verified }
}

// Returns true once recorded, false while pending or uncertain. Anything else stops the run.
export async function promotionRecorded(a: Actor, wallet: Address, operation: Hex, id: string) {
  await resume(a, wallet, operation)
  const reply = await promotionPhase(a, operation)
  const phase = choice(reply.phase, [
    'none',
    'review',
    'pending',
    'uncertain',
    'recorded',
    'expired',
    'reverted',
  ])
  check(phase !== 'none' && phase !== 'review' && reply.id === id, 'Promotion attempt missing')

  if (phase === 'pending' || phase === 'uncertain') return false

  check(phase === 'recorded', 'Promotion did not finalize')
  return true
}

async function approve(a: Actor, operation: string, review: Terms, replace: boolean) {
  const card = panel(a).getByRole('region', { name: 'Recovery transaction review' })
  check(
    hex(await value(card, 'Possession intent'), 32) === review.intent &&
      hex(await value(card, 'Signing digest'), 32) === review.digest &&
      uuid(await value(card, 'Operation ID')) === review.id,
    'Review changed after possession',
  )
  const [reply] = await a.click(replace ? 'Sign with backup key' : 'Sign with daily passkey', {
    ...post(operation, 'approve'),
    extra: 'signature',
  })
  check(reply, 'Missing approval reply')
  const { phase } = typedStatus(reply)
  const accepted: RecoveryPhase[] = replace
    ? ['pending', 'awaiting-delivery', 'waiting']
    : ['pending', 'enrolled']
  check(accepted.includes(phase), 'Approval not accepted')
}

export async function enroll(a: Actor, p: Pins, wallet: Address, operation: Hex, mailId: string) {
  check((await resume(a, wallet, operation, true)).phase === 'register-H', 'Inbox not confirmed')
  const daily = await a.key()

  // Cancel and retry: the device holding the sign-in passkey cannot hold the backup key too.
  await refusedPrompt(a, operation, 'Add backup key')
  await a.use('H')
  const prepared = await credentialThenReview(a, operation, 'Add backup key')
  const h = keyAddress(await a.key())
  const review = await boundReview(a, operation, prepared, p, wallet, h)
  check(review.id === mailId, 'Verification mail belongs to another enrollment')
  const backup = await a.key()
  await a.use('A', daily)
  await approve(a, operation, review, false)
  return { backup, review }
}

export async function replace(
  a: Actor,
  p: Pins,
  wallet: Address,
  operation: Hex,
  h: Credential,
  cosigner: Address,
) {
  await a.use('H', h)
  await credential(a, operation, 'Confirm with backup key')
  const verified = await a.key()
  check(verified.signCount > h.signCount, 'No backup assertion')
  await a.use('B')
  const prepared = await credentialThenReview(a, operation, 'Create new passkey')
  const b = keyAddress(await a.key())
  check(![wallet, keyAddress(h)].includes(b), 'Overlapping replacement')
  const review = await boundReview(a, operation, prepared, p, wallet, keyAddress(h), b)
  check(review.cosigner === cosigner, 'Cosigner changed')
  const replacement = await a.key()
  await a.use('H', verified)
  await approve(a, operation, review, true)
  return { replacement, backup: await a.key(), review }
}
