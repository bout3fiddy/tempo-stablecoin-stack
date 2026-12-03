// Local Chromium, disposable DATABASE_URL (demousd_test) and sibling demousd_recovery. No live peers.
// The whole journey runs at 320 CSS pixels wide, keyboard first: every control is reached with
// Enter on a located element, focus is checked where the page replaces what was pressed, and each
// recovery surface passes the automated audit in site.ts (see its limits there).
import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium, type Page } from '@playwright/test'
import type { RecoveryPhase } from '../../shared/protocol/recovery-service'
import { phaseText } from '../../web/recovery/client'
import { authenticator } from '../recovery-credential/site'
import { audit, description, focused, openRequest, origin, phonePage, site } from './site'
import { service } from './service'
import { promotionJourney } from './promotion-journey'

test(
  'post-week promotion with distinct native assertions and finalized ledger cutover',
  { timeout: 150_000 },
  (t) => promotionJourney(t, 'finalize'),
)

test('promotion expires between native B possession and H approval', { timeout: 150_000 }, (t) =>
  promotionJourney(t, 'expire'),
)

const panelSelector = '[data-testid="recovery-panel"]'
const panel = (page: Page) => page.getByTestId('recovery-panel')

async function press(page: Page, name: string) {
  const root = name === 'Check status' ? panel(page) : page
  await root.getByRole('button', { name, exact: true }).press('Enter')
}

// One press opens the passkey prompt; the button is gone once the step is verified.
async function step(page: Page, name: string) {
  await press(page, name)
  await page.getByRole('button', { name, exact: true }).waitFor({ state: 'detached' })
}

// The status line is a polite live region: screen readers hear each phase's next step from it.
async function says(page: Page, phase: RecoveryPhase) {
  await panel(page).getByRole('status').filter({ hasText: phaseText[phase] }).waitFor()
}

const links = {
  'verify-inbox': { heading: 'Confirm your recovery email', button: 'Confirm this email' },
  veto: { heading: 'Stop this recovery?', button: 'Stop recovery' },
} as const

async function mail(page: Page, action: keyof typeof links, id: string, token: string) {
  const { heading, button } = links[action]
  await page.goto(`${origin}/recovery/mail#${action}:${id}:${token}`)
  const title = page.getByTestId('recovery-email-action').getByRole('heading', { name: heading })
  await title.waitFor()
  assert.equal(page.url(), origin + '/recovery/mail')
  await audit(page, '[data-testid="recovery-email-action"]', `${action} link`)
  await press(page, button)
  await page
    .getByRole('status')
    .filter({ hasText: /^(Received|Email confirmed)\./ })
    .waitFor()
  assert.ok(await focused(title), 'focus stays on the page once its button is gone')
}

test(
  'profile enrollment to signed-out replacement and scoped veto',
  { timeout: 240_000 },
  async (t) => {
    const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium' })
    t.after(() => browser.close())
    const page = await phonePage(browser, 720)
    await site(page)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    const platform = await authenticator(cdp, 'internal')
    const daily = await page.evaluate(() => window.recoveryUI.key())
    const w = await service(daily)
    t.after(() => w.close())
    let enrollPosts = 0
    let startPosts = 0
    await page.route('**/api/recovery/**', async (route) => {
      if (route.request().url() === origin + '/api/recovery/enroll') enrollPosts++

      if (route.request().url() === origin + '/api/recovery/start') startPosts++

      await w.proxy(route)
    })
    // The wallet's own witness of a confirmed inbox comes first; the recovery service follows.
    const witnessed: string[] = []
    await page.route('**/api/identity/recovery-inbox', (route) => {
      witnessed.push(route.request().postDataJSON().id)
      return route.fulfill({ json: { received: true } })
    })
    const sessionPath = '**/api/identity/session'
    await page.route(sessionPath, (route) =>
      route.fulfill({
        json: { wallet: daily.address, publicKey: daily.publicKey, credentialId: daily.id },
      }),
    )
    await page.context().addCookies([{ name: 'session', value: 'original', url: origin }])
    let available = false
    let issue = false
    let issues = 0
    const bridgePath = '**/api/identity/recovery-bridge'
    await page.route(bridgePath, async (route) => {
      const req = route.request()
      assert.equal((await req.allHeaders()).cookie, 'session=original')
      assert.equal(req.headers()['x-expected-wallet'], daily.address)

      if (req.method() === 'GET') return route.fulfill({ json: { available } })

      assert.equal(req.method(), 'POST')
      assert.equal(req.headers().origin, origin)
      assert.deepEqual(req.postDataJSON(), { inbox: 'recipient@example.invalid' })
      issues++

      if (!issue) return route.fulfill({ status: 403 })

      return route.fulfill({ json: { bridge: w.issueBridge() } })
    })
    const availability = () =>
      page.waitForResponse((r) => r.url() === origin + '/api/identity/recovery-bridge')
    await Promise.all([availability(), page.goto(origin + '/settings')])

    // A disabled action says why, and the button's description carries the same reason.
    const setUp = panel(page).getByRole('button', { name: 'Set up recovery', exact: true })
    const blocked = panel(page).getByText(/^Setup is not available in this session\./)
    await blocked.waitFor()
    assert.ok(await setUp.isDisabled())
    assert.match(await description(setUp), /^Setup is not available in this session\./)
    await audit(page, panelSelector, 'profile setup unavailable')
    available = true
    await Promise.all([availability(), page.reload()])
    await blocked.waitFor({ state: 'detached' })

    // An unusable entry is refused on the page: no session proof is requested and focus moves to
    // the field, whose description now reads the refusal.
    const inbox = panel(page).getByLabel('Recovery email')
    const inboxRefusal = panel(page)
      .getByRole('alert')
      .filter({ hasText: 'Enter an email address you can open' })
    await inbox.fill('recipient@')
    await press(page, 'Set up recovery')
    await inboxRefusal.waitFor()
    assert.ok(await focused(inbox), 'focus moves to the refused field')
    assert.equal(await inbox.getAttribute('aria-invalid'), 'true')
    assert.match(await description(inbox), /Enter an email address you can open/)
    await audit(page, panelSelector, 'profile setup refusal')
    assert.equal(issues, 0)
    await inbox.fill('recipient@example.invalid')
    await inboxRefusal.waitFor({ state: 'detached' })
    await press(page, 'Set up recovery')
    await panel(page)
      .getByRole('status')
      .filter({ hasText: /^Setup did not start/ })
      .waitFor()
    assert.equal(Boolean(w.state.mail), false)
    assert.equal(issues, 1)
    assert.equal(enrollPosts, 0)
    assert.ok(await setUp.isDisabled())
    issue = true
    await Promise.all([availability(), page.reload()])
    await blocked.waitFor({ state: 'detached' })
    await inbox.fill('recipient@example.invalid')
    await press(page, 'Set up recovery')
    const setUpHeading = panel(page).getByRole('heading', { name: 'Set up wallet recovery' })
    await says(page, 'verify-inbox')
    assert.ok(await focused(setUpHeading), 'focus follows the new request')

    // Nothing to save or type back: the page shows no codes, and this browser keeps the request.
    assert.equal(await panel(page).getByText(/code/i).count(), 0)
    await audit(page, panelSelector, 'waiting for the email')

    async function fact(label: string) {
      return page
        .locator('.fact')
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator('dd')
        .innerText()
    }

    async function when(label: string) {
      const value = await page
        .locator('.fact')
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator('time')
        .getAttribute('datetime')
      assert.ok(value, `${label} has a machine-readable time`)
      return Date.parse(value)
    }

    const verify = w.state.mail
    assert.ok(verify?.purpose === 'verify-inbox')
    assert.equal(issues, 2)
    assert.equal(enrollPosts, 1)
    const setupSlot = 'demousd.recovery.v1:' + daily.address.toLowerCase()
    const stored = await page.evaluate(() => ({ ...localStorage }))
    assert.deepEqual(Object.keys(stored).sort(), ['demousd.recovery.v1:' + daily.address.toLowerCase(), 'demousd:last-passkey:v1'].sort())
    assert.deepEqual(JSON.parse(stored['demousd:last-passkey:v1']!), daily)

    // The email link opens in the same browser; coming back needs no code: setup reopens where
    // it was and has already moved on.
    await mail(page, 'verify-inbox', verify.id, verify.token)
    assert.deepEqual(witnessed, [verify.id])
    await Promise.all([availability(), page.goto(origin + '/settings')])
    await says(page, 'register-H')

    async function detach(authenticatorId: string) {
      const saved = await cdp.send('WebAuthn.getCredentials', { authenticatorId })
      assert.equal(saved.credentials.length, 1)
      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId })
      return saved.credentials[0]!
    }

    async function attach(
      transport: 'internal' | 'usb',
      credential: Awaited<ReturnType<typeof detach>>,
    ) {
      const authenticatorId = await authenticator(cdp, transport)
      await cdp.send('WebAuthn.addCredential', { authenticatorId, credential })
      return authenticatorId
    }

    // A prompt that produces nothing is not the end of the step. The device holding the sign-in
    // passkey cannot also hold the backup key: the page says so, and the same button asks again.
    await press(page, 'Add backup key')
    await panel(page)
      .getByRole('status')
      .filter({ hasText: /already holds a passkey for this wallet/ })
      .waitFor()
    await audit(page, panelSelector, 'backup key refused on the same device')
    const saved = await detach(platform)
    const usb = await authenticator(cdp, 'usb')
    await step(page, 'Add backup key')

    // The change opens for review by itself, bound to the backup key's test.
    await page.getByText('Possession intent', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Sign with daily passkey' }).count(), 0)
    await audit(page, panelSelector, 'enrollment terms before backup key proof')

    // Reloading in the middle loses nothing: the same step is offered again.
    await Promise.all([availability(), page.reload()])
    await says(page, 'possess-H')
    const review = page.getByRole('region', { name: 'Recovery transaction review' })
    const refused = page.getByRole('status').filter({ hasText: 'Could not open this step.' })
    const prepared = () =>
      page.waitForResponse((r) => r.url() === origin + '/api/recovery/prepare')
    w.state.corrupt = 'digest'
    await Promise.all([prepared(), step(page, 'Test backup key')])
    await refused.waitFor()
    assert.equal(await review.count(), 0)
    const savedBackup = await detach(usb)
    const platform2 = await attach('internal', saved)

    for (const fault of ['window', 'signer', 'intent'] as const) {
      w.state.corrupt = fault
      await Promise.all([prepared(), press(page, 'Review change')])
      await refused.waitFor()
      assert.equal(await review.count(), 0)
      assert.equal(await page.getByRole('button', { name: 'Sign with daily passkey' }).count(), 0)
    }

    w.state.corrupt = null
    await press(page, 'Review change')
    await review.or(refused).waitFor()
    assert.ok(await review.isVisible(), 'Unmodified review refused before Decline or signing.')
    await audit(page, panelSelector, 'enrollment review')
    await press(page, 'Decline')
    assert.equal(w.state.approvals, 0)

    // Check status reads the request again, and its review opens by itself.
    await press(page, 'Check status')
    await press(page, 'Sign with daily passkey')
    await says(page, 'pending')
    assert.equal(w.state.approvals, 1)
    await w.advance() // seal
    await w.advance() // broadcast
    await w.advance() // mined, above finalized head
    await says(page, 'pending')
    w.state.head = 7n
    await w.advance()

    // Nobody presses Check status: the page reads the result itself. A finished setup is no
    // longer kept in this browser.
    await says(page, 'enrolled')
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), setupSlot), null)
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: platform2 })
    await page.unroute(sessionPath)
    await page.context().clearCookies()

    // H lives on a detachable USB authenticator. Every request registers a fresh platform B: a
    // replacement key is never recycled, even after a vetoed attempt.
    let backupId = await attach('usb', savedBackup)

    async function requestReplacement(first: boolean) {
      await page.goto(origin + '/recover')
      const recover = panel(page).getByRole('button', { name: 'Recover with backup key' })
      await recover.waitFor()

      if (first) {
        // Setup remembered the backup key in this browser. Forget it here so the first request
        // exercises a browser that has never seen the key; the second uses the remembered one.
        await page.evaluate(() => localStorage.removeItem('demousd.backup.v1'))
        await audit(page, panelSelector, 'start form')

        // The sign-in passkey is not a backup key: choosing it starts nothing and says why.
        const posts = startPosts
        const backup = await detach(backupId)
        const wrong = await attach('internal', saved)
        await press(page, 'Recover with backup key')
        await panel(page)
          .getByRole('status')
          .filter({ hasText: /^That passkey is not a backup key\./ })
          .waitFor()
        assert.equal(startPosts, posts, 'the wrong passkey sends nothing')
        await audit(page, panelSelector, 'wrong passkey refused')
        await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: wrong })
        backupId = await attach('usb', backup)
      }

      // The backup key alone finds the wallet: no address and no code is typed.
      await press(page, 'Recover with backup key')
      const heading = panel(page).getByRole('heading', { name: 'Your recovery request' })
      await heading.waitFor()
      assert.ok(await focused(heading), 'focus follows the new request')
      assert.equal(await fact('Wallet to recover'), daily.address)

      // A remembered backup key is asked once, at the press that started the request.
      if (first) {
        await says(page, 'possess-H')
        await step(page, 'Confirm with backup key')
      } else await says(page, 'register-B')

      const backup = await detach(backupId)
      const replacement = await authenticator(cdp, 'internal')
      await step(page, 'Create new passkey')
      const budget = review.getByText('100 demoUSD total', { exact: true })
      await budget.waitFor()
      assert.equal(await page.getByRole('button', { name: 'Sign with backup key' }).count(), 0)

      // Veto-only recovery asks nothing of the inbox: the terms must never ask for a receipt.
      if (first) {
        const terms = page.getByRole('region', { name: 'Recovery transaction review' })
        await terms.getByText(/Nobody needs to reply\./).waitFor()
        assert.equal(await fact('Veto period'), '20 seconds')
        await terms.getByText(/20 seconds after the replacement finalizes/).waitFor()
        assert.doesNotMatch(await terms.innerText(), /confirm receipt|acknowledge/i)
        await audit(page, panelSelector, 'replacement terms')
      }

      await step(page, 'Confirm with new passkey')
      await page.getByRole('button', { name: 'Sign with backup key' }).waitFor()
      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: replacement })
      backupId = await attach('usb', backup)
      await budget.waitFor()
      await press(page, 'Sign with backup key')
      await says(page, 'pending')
      const kept = await page.evaluate((key) => localStorage.getItem(key), openRequest)
      assert.ok(kept, 'this browser keeps the open request')
      const progress: string = JSON.parse(kept).operation

      // A reload comes back to the same request without typing anything.
      if (first) {
        await page.reload()
        await says(page, 'pending')
      }

      return progress
    }

    // This browser reopens its request by itself.
    async function resumeReplacement(_progress: string) {
      await page.goto(origin + '/recover')
    }

    // Exact service deadlines through the same proxied same-origin POST the panel uses.
    async function status(operation: string) {
      return page.evaluate(async (body) => {
        const response = await fetch('/api/recovery/status', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        })
        return response.json()
      }, JSON.stringify({ operation }))
    }

    // Open the journal and send one veto-only notice. Provider acceptance is not delivery, so
    // further polling neither starts the clock nor sends a second message or token.
    async function sendNotice(progress: string) {
      const sends = w.state.sends
      await w.advance(1000) // journal open
      await w.advance(1000) // one notice
      const notice = w.state.mail
      assert.ok(notice?.purpose === 'notice')
      assert.equal(notice.inbox, 'recipient@example.invalid')
      assert.ok(!('token' in notice), 'a notice carries nothing to acknowledge')
      await w.advance()
      assert.equal(w.state.sends, sends + 1)
      await resumeReplacement(progress)
      await says(page, 'awaiting-delivery')
      assert.equal(await page.getByText('Come back after', { exact: true }).count(), 0)
      assert.equal((await status(progress)).phase, 'awaiting-delivery')
      return notice
    }

    // Negative control: the same delivery and the same silence release nothing after a veto.
    const vetoed = await requestReplacement(true)
    assert.equal(w.state.approvals, 2)
    const first = await sendNotice(vetoed)
    w.state.delivered.set(first.id, 'provider-veto-' + first.id) // unique like SES message IDs
    await w.advance()
    await resumeReplacement(vetoed)
    await says(page, 'waiting')
    assert.equal(await when('Come back after'), w.now() + 20_000)
    assert.ok((await when('Request ends')) > (await when('Come back after')))
    await audit(page, panelSelector, 'veto wait')
    await mail(page, 'veto', first.id, first.vetoToken)
    await resumeReplacement(vetoed)
    await says(page, 'vetoed')
    await w.advance() // settle the veto so a new attempt can open
    await w.advance(20_001)
    assert.equal((await status(vetoed)).phase, 'vetoed')
    assert.equal(w.state.claims, 0)
    assert.equal(w.state.mined.size, 1, 'only the enrollment upgrade reached the chain')

    // The successful path: from here on nothing visits the inbox landing or posts a decision.
    let inboxActions = 0
    page.on('request', (r) => {
      const path = new URL(r.url()).pathname

      if (
        ['/recover/action', '/recovery/mail', '/api/recovery/veto', '/api/recovery/verify-inbox'].includes(path)
      )
        inboxActions++
    })
    const silent = await requestReplacement(false)
    assert.equal(w.state.approvals, 3)
    const second = await sendNotice(silent)
    assert.notEqual(second.id, first.id)
    w.state.delivered.set(second.id, 'provider-silent-' + second.id)
    await w.advance() // authenticated delivery evidence starts the full wait
    const waiting = await status(silent)
    assert.equal(waiting.phase, 'waiting')
    assert.equal(waiting.notBeforeMs, w.now() + 20_000)
    await w.at(waiting.notBeforeMs - 1) // not yet: nothing is claimed or signed
    assert.equal((await status(silent)).phase, 'waiting')
    assert.equal(w.state.claims, 0)
    await w.at(waiting.notBeforeMs) // silence for the full wait: claim, H+C, sponsor, seal
    assert.equal(w.state.claims, 1)
    await w.advance(1000) // broadcast the sealed bytes
    await w.advance() // mined above the finalized head; the identical bytes are resent
    assert.equal(w.state.mined.size, 2)
    await resumeReplacement(silent)
    await says(page, 'pending')
    w.state.head = 9n
    await w.advance() // finalized and verified
    await w.advance(1000) // confirmed replacement queued activation without another lease
    assert.deepEqual(w.state.activated.length, 1)
    assert.equal(w.state.activated[0]!.wallet, daily.address.toLowerCase())
    assert.equal(w.state.activated[0]!.blockNumber, 9n)
    await resumeReplacement(silent)
    await says(page, 'limited')

    // Both frozen Stockholm demo timers on one replacement: release waited for the 20-second
    // veto deadline, and limited access ends exactly 20 seconds after the signed window closes.
    const limited = await status(silent)
    assert.equal(limited.phase, 'limited')
    assert.equal(limited.notBeforeMs, waiting.notBeforeMs)
    assert.equal(limited.expiresMs, waiting.expiresMs + 20_000)
    assert.equal(await when('Limited access ends'), limited.expiresMs)
    assert.ok(limited.expiresMs > w.now())
    await panel(page)
      .getByText(/^Full access never happens automatically\./)
      .waitFor()
    await audit(page, panelSelector, 'limited access')
    assert.equal(inboxActions, 0, 'the replacement needed no inbox interaction')
    assert.equal(w.state.claims, 1)

    // Released bytes cannot be vetoed: the link now reports failure instead of a decision.
    await page.goto(
      `${origin}/recovery/mail#veto:${second.id}:${second.vetoToken}`,
    )
    await press(page, 'Stop recovery')
    await page
      .getByRole('status')
      .filter({ hasText: /^Not confirmed\./ })
      .waitFor()
    assert.equal((await status(silent)).phase, 'limited')
    assert.equal(w.state.approvals, 3)
    assert.ok(
      await page.evaluate(
        (expected) =>
          // The sign-in hint, the open request and the remembered backup key; nothing else.
          Object.keys(localStorage).length === 3 &&
          localStorage.getItem('demousd.backup.v1') !== null &&
          localStorage.getItem('demousd:last-passkey:v1') === expected,
        stored['demousd:last-passkey:v1']!,
      ),
    )
    assert.equal(await page.evaluate(() => sessionStorage.length), 0)

    // The frozen period ends at its exact instant, and expiry never promotes B by itself.
    await w.at(limited.expiresMs - 1)
    assert.equal((await status(silent)).phase, 'limited')
    await w.at(limited.expiresMs)
    assert.deepEqual(await status(silent), { phase: 'expired', expiresMs: limited.expiresMs })
    assert.equal(w.state.claims, 1)
    assert.equal(w.state.mined.size, 2, 'expiry submitted no promotion')
  },
)
