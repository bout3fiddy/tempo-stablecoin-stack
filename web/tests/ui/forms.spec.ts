// Payment forms: Deposit, Send and Redeem (each its own wallet view and path) and Receive's
// payment-request form. Empty starts and placeholders, labels and hints, the forms' own refusal
// copy (web/payments/terms.ts normalizeAmount and units, web/values.ts) with focus on the refused
// field, tolerant amount input sent in its normalized form, the exact create request,
// double-submit protection, why a disabled submit is disabled, drafts and typed input surviving
// polling, and a created payment link's card.
import type { Page, Route } from '@playwright/test'
import {
  destinations,
  expect,
  fixedWallet,
  peers,
  test,
  type Scenario,
  type Wallet,
} from './fixtures'

type Kind = 'deposit' | 'transfer' | 'redemption'

type Surface = {

  /** The destination link that opens the form; also the page h1 while it is open. */
  name: 'Deposit' | 'Send' | 'Redeem'
  kind: Kind
  path: '/deposit' | '/send' | '/redeem'
  title: string
  submit: string

  /** A valid amount to submit when the amount itself is not under test. */
  example: string
  amount: { label: string; placeholder: string; hint: string; unit: string }
  target: { label: string; value: string; hint: string }
  endpoint: string
}

const balanceHint = 'Balance 42.5 demoUSD'
const bankHint = 'Demo accounts only.'

const deposit: Surface = {
  name: 'Deposit',
  kind: 'deposit',
  path: '/deposit',
  title: 'Deposit USD',
  submit: 'Confirm deposit',
  example: '10.00',
  amount: { label: 'Amount in USD', placeholder: '0.00', hint: 'Up to $100.', unit: 'USD' },
  target: { label: 'Bank account', value: 'fake:checking', hint: bankHint },
  endpoint: '/api/deposits',
}
const send: Surface = {
  name: 'Send',
  kind: 'transfer',
  path: '/send',
  title: 'Send demoUSD',
  submit: 'Prepare for review',
  example: '1',
  amount: { label: 'Amount in demoUSD', placeholder: '0', hint: balanceHint, unit: 'demoUSD' },
  target: {
    label: 'Recipient address',
    value: '0xBeC9242F1D275f69f6aD019e3d60618c84f55f94',
    hint: 'Defaults to the demo admin wallet. Transfers can’t be reversed.',
  },
  endpoint: '/api/transfers',
}
const redeem: Surface = {
  name: 'Redeem',
  kind: 'redemption',
  path: '/redeem',
  title: 'Redeem to USD',
  submit: 'Prepare for review',
  example: '3.00',
  amount: {
    label: 'Amount in demoUSD',
    placeholder: '0.00',
    hint: `${balanceHint}. Up to 100 demoUSD.`,
    unit: 'demoUSD',
  },
  target: { label: 'Bank account', value: 'fake:checking', hint: bankHint },
  endpoint: '/api/redemptions',
}
const surfaces = [deposit, send, redeem]

// Refusal copy, from normalizeAmount()/units()/parseTerms() in web/payments/terms.ts,
// address() in web/values.ts and the form's own-address and finalized-balance checks.
const empty = 'Enter an amount.'
const plain = 'Enter a number such as 10.50, without signs or letters.'
const ambiguous = 'Use a dot for decimals and no thousands separators, for example 10.50.'
const positive = 'Enter an amount greater than zero.'
const tooLarge = 'That amount is too large.'
const cents = 'Enter dollars and whole cents only.'
const redeemCents = 'Redemptions pay out in whole cents: use at most two decimal places.'
const sixPlaces = 'Enter up to six decimal places.'
const depositLimit = 'Deposits are limited to $100.'
const redeemLimit = 'Redemptions are limited to 100 demoUSD.'
const badAddress = 'Enter a valid nonzero Tempo address.'
const ownAddress = 'That is your own address. Enter the address you are paying.'
const overBalance = 'That is more than your finalized balance of 42.5 demoUSD.'

// 10^85 base units is beyond uint256; 10^76 fits in uint256 but not the $100 bank limit.
const overflow = '9'.repeat(79)
const huge = `1${'0'.repeat(70)}`

const shared: [string, string][] = [
  ['', empty],
  ['   ', empty],
  ['$', empty],
  ['0', positive],
  ['0.00', positive],
  ['.0', positive],
  ...['-1', '+1', 'abc', '1e3', '1..5', '5$', '1 000'].map((a): [string, string] => [a, plain]),

  // A comma before three digits could be a thousands separator: refused, never guessed.
  ['1,000', ambiguous],
  ['12,345.67', ambiguous],
  [overflow, tooLarge],
]
const invalidAmounts: Record<Kind, [string, string][]> = {
  deposit: [
    ...shared,
    ['1.234', cents],
    ['0.0000001', cents],
    ['100.01', depositLimit],
    ['1000', depositLimit],
    [huge, depositLimit],
  ],
  transfer: [
    ...shared,
    ['1.2345678', sixPlaces],
    ['0.0000001', sixPlaces],

    // Spends are also checked against the finalized balance (42.5) before any request.
    ['42.500001', overBalance],
    ['100', overBalance],
    [huge, overBalance],
  ],
  redemption: [
    ...shared,
    ['1.234', redeemCents],
    ['0.0000001', redeemCents],
    ['100.01', redeemLimit],
    ['1000', redeemLimit],
    [huge, redeemLimit],
    ['42.51', overBalance],
    ['100', overBalance],
  ],
}

/** What the owner types, and the plain decimal the create request carries. */
const validAmounts: Record<Kind, [string, string][]> = {
  deposit: [
    ['0.01', '0.01'],
    ['7.5', '7.5'],
    ['100', '100'],
    ['100.00', '100.00'],
    [' 5 ', '5'],
    ['$ 5.25', '5.25'],
    ['5,50', '5.50'],
    ['.5', '0.5'],
    ['5.', '5'],
    ['005.00', '5.00'],
  ],
  transfer: [
    ['0.000001', '0.000001'],
    ['1.234', '1.234'],
    ['42.5', '42.5'],
    ['  2 ', '2'],
    ['$1.5', '1.5'],
    ['1,25', '1.25'],
    ['.75', '0.75'],
    ['007', '7'],
  ],
  redemption: [
    ['0.01', '0.01'],
    ['7.5', '7.5'],
    ['42.50', '42.50'],
    ['$2', '2'],
    ['2,50', '2.50'],
    ['05.', '5'],
  ],
}

function flipFirstLetter(address: string) {
  const i = address.slice(2).search(/[a-f]/i) + 2
  const c = address[i]!
  const flipped = c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()
  return address.slice(0, i) + flipped + address.slice(i + 1)
}

const recipients: [string, string][] = [
  ['', 'nothing entered'],
  ['   ', 'only spaces'],
  ['0x123', 'too short'],
  [`0x${'g'.repeat(40)}`, 'not hex'],
  [peers.ben.slice(2), 'no 0x prefix'],
  [`0x${'0'.repeat(40)}`, 'zero address'],
  [flipFirstLetter(peers.ben), 'wrong checksum'],
  [`${peers.ben}7`, '43 characters'],
  [`${peers.ben}${peers.ada.slice(2)}`, 'two pasted addresses'],
]

const v4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const operationId = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

/** The echo under a complete recipient: `0x` then the rest in groups of four. */
const echoOf = (s: string) => `0x ${s.slice(2).match(/.{1,4}/g)!.join(' ')}`

/** Intl medium date + short time in the suite's en-US locale ("Nov 2, 2026, 12:00 PM"). */
const mediumDateTime = /^[A-Z][a-z]{2} \d{1,2}, \d{4}(,| at) \d{1,2}:\d{2}\s[AP]M$/

type Create = { path: string; raw: string | null; headers: Record<string, string> }

/** Records every create POST (via page.route) and lets it continue to the mock. */
async function recordCreates(page: Page, pattern = /\/api\/(deposits|transfers|redemptions)$/) {
  const creates: Create[] = []
  await page.route(pattern, async (route) => {
    const r = route.request()

    if (r.method() === 'POST')
      creates.push({
        path: new URL(r.url()).pathname,
        raw: r.postData(),
        headers: await r.allHeaders(),
      })

    await route.continue()
  })
  return creates
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function form(page: Page, s: Surface) {
  const root = page.getByRole('region', { name: s.title, exact: true })
  return {
    root,
    heading: root.getByRole('heading', { name: s.title, exact: true }),
    amount: root.getByLabel(s.amount.label, { exact: true }),
    target: root.getByLabel(s.target.label, { exact: true }),
    echo: root.locator('.field-echo'),
    submit: root.getByRole('button', { name: s.submit, exact: true }),
    back: root.getByRole('button', { name: 'Back', exact: true }),
    alert: root.getByRole('alert'),
    blocked: root.locator('.form-blocked'),
  }
}

type Form = ReturnType<typeof form>

/** A destination link in the Wallet navigation, whether or not it is shown (phone menu). */
const navItem = (wallet: Wallet, name: string) =>
  wallet.page
    .getByRole('navigation', { name: 'Wallet', includeHidden: true })
    .getByRole('link', { name, exact: true, includeHidden: true })

/** Touch screens: opening a form focuses its heading, not the field (no surprise keyboard). */
const coarse = (page: Page) => page.evaluate(() => matchMedia('(pointer: coarse)').matches)

/** Where focus lands when the owner opens the form: the amount, or on touch the heading. */
async function expectOpenFocus(page: Page, f: Form) {
  if (await coarse(page)) {
    await expect(f.heading).toBeFocused()
    await expect(f.heading).toHaveAttribute('tabindex', '-1')
  } else await expect(f.amount).toBeFocused()
}

async function openForm(wallet: Wallet, s: Surface, scenario: Scenario = 'funded') {
  await wallet.open(scenario)
  await wallet.go(s.name)
  const f = form(wallet.page, s)
  await expect(f.root).toBeVisible()

  if (s.kind !== 'deposit') await expect(f.amount).toHaveAccessibleDescription(s.amount.hint)

  await expect(f.submit).toBeEnabled()
  return f
}

/** Fills the form with valid terms except for the given overrides. */
async function fill(f: Form, s: Surface, amount: string, target?: string) {
  await f.amount.fill(amount)

  if (s.kind === 'transfer') await f.target.fill(target ?? peers.ada)
  else if (target) await f.target.selectOption(target)
}

/**
 * Waits for the saved instruction that replaces the form after a valid submit to be bound to its
 * operation (its status leaves "Checking original request"), and returns the operation ID.
 */
async function expectBound(page: Page) {
  const card = page.locator('.operation')
  await expect(card.locator('.operation-head .badge')).not.toHaveText('Checking original request')
  const id = card.locator(':scope > p.mono')
  await expect(id).toHaveText(operationId)
  return (await id.innerText()).trim()
}

/** The payment session's own status line (web/payments/usePayments.ts `note`). */
const paymentsNote = (page: Page) => page.locator('main > p.notice').first()

const journal = async (wallet: Wallet) => {
  const { journalKey } = await wallet.state()
  return wallet.page.evaluate((k) => localStorage.getItem(k), journalKey)
}

const expectedBody = (s: Surface, amount: string, target: string) =>
  JSON.stringify(s.kind === 'transfer' ? { amount, recipient: target } : { amount, alias: target })

/** Destinations stay links, never disabled, whatever blocks a form. */
async function expectDestinations(wallet: Wallet) {
  for (const name of destinations) {
    const link = navItem(wallet, name)
    await expect(link).toHaveAttribute('href', /^\//)
    await expect(link).not.toHaveAttribute('aria-disabled')
  }
}

for (const s of surfaces) {
  test.describe(`${s.name} form`, () => {
    test('starts empty with a placeholder, labels, hints and accessible descriptions', async ({
      wallet,
      page,
    }) => {
      const f = await openForm(wallet, s)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(s.name)
      await expect(f.root.getByRole('heading')).toHaveText([s.title])
      await expect(f.root.getByRole('heading')).toHaveAttribute('id', /-title$/)

      // One title, two labelled fields and their hints: no eyebrow or lede.
      await expect(f.root.locator('.eyebrow, .muted')).toHaveCount(0)
      await expect(f.root.locator('label')).toHaveText([s.amount.label, s.target.label])

      // The form checks its own input: no browser constraint bubble ever shows.
      await expect(f.root.locator('form')).toHaveAttribute('novalidate', '')

      // Empty, never last time's amount; the placeholder shows the shape.
      await expect(f.amount).toHaveValue('')
      await expect(f.amount).toHaveAttribute('placeholder', s.amount.placeholder)
      await expect(f.amount).toHaveAttribute('id', 'amount')
      await expect(f.amount).toHaveAttribute('type', 'text')
      await expect(f.amount).toHaveAttribute('inputmode', 'decimal')
      await expect(f.amount).toHaveAttribute('autocomplete', 'off')
      await expect(f.amount).toHaveAttribute('maxlength', '79')
      await expect(f.amount).toHaveAttribute('required', '')
      await expect(f.amount).not.toHaveAttribute('aria-invalid')
      await expect(f.amount).toHaveAccessibleDescription(s.amount.hint)
      await expect(f.root.locator('.control-affix')).toHaveText(s.amount.unit)
      await expect(f.root.locator('.control-affix')).toHaveAttribute('aria-hidden', 'true')

      await expect(f.target).toHaveAttribute('id', 'target')
      await expect(f.target).toHaveValue(s.target.value)
      await expect(f.target).toHaveAccessibleDescription(s.target.hint)
      await expect(f.echo).toHaveCount(s.kind === 'transfer' ? 1 : 0)

      if (s.kind === 'transfer') {
        await expect(f.echo).toHaveText(echoOf(s.target.value))
        await expect(f.target).toHaveAttribute('placeholder', '0x…')

        // Long enough that no paste is silently truncated into a different valid address.
        await expect(f.target).toHaveAttribute('maxlength', '128')
        await expect(f.target).toHaveAttribute('spellcheck', 'false')
        await expect(f.target).toHaveAttribute('autocapitalize', 'none')
        await expect(f.target).toHaveAttribute('autocomplete', 'off')
        await expect(f.target).toHaveAttribute('required', '')
      } else {

        // Shown as plain account names; the submitted values stay the demo aliases.
        await expect(f.target.locator('option')).toHaveText(['Checking', 'Savings'])
        await expect(f.target.locator('option').first()).toHaveAttribute('value', 'fake:checking')
        await expect(f.target.locator('option').last()).toHaveAttribute('value', 'fake:savings')
        await expect(f.root).not.toContainText(/fake/i)
      }

      // Hints are wired by id to the field they describe and nothing else.
      for (const field of [f.amount, f.target]) {
        const ids = (await field.getAttribute('aria-describedby'))?.split(' ') ?? []
        expect(ids).toHaveLength(1)
        await expect(page.locator(`[id="${ids[0]}"]`)).toHaveClass('field-hint')
      }

      await expect(f.alert).toHaveCount(0)
      await expect(f.blocked).toHaveCount(0)
      await expect(f.submit).toHaveAttribute('type', 'submit')
      await expect(f.submit).toBeEnabled()
      await expect(f.submit).not.toHaveAttribute('aria-describedby')
      await expect(f.back).toBeEnabled()
      await expect(f.back).toHaveAttribute('type', 'button')
    })

    test('opening the form marks its link current, sets the URL and focuses the form', async ({
      wallet,
      page,
    }) => {
      const f = await openForm(wallet, s)
      await expect(navItem(wallet, s.name)).toHaveAttribute('aria-current', 'page')
      await expect(navItem(wallet, 'Overview')).not.toHaveAttribute('aria-current')
      await expectOpenFocus(page, f)
      await expect(page).toHaveTitle(`${s.name} – demoUSD`)
      await expect(page).toHaveURL(new RegExp(`:\\d+${s.path}$`))

      // Form views show the balance above the form, not the address or the quick actions.
      await expect(page.getByRole('heading', { name: '42.5 demoUSD', exact: true })).toBeVisible()
      await expect(page.getByRole('navigation', { name: 'Move money' })).toHaveCount(0)
      await expect(page.locator('.balance p.address')).toHaveCount(0)
    })

    test('a draft survives visiting other views and returning to the form', async ({
      wallet,
      page,
    }) => {
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      const target = s.kind === 'transfer' ? peers.ben : 'fake:savings'
      await fill(f, s, '12.34', target)
      const others = surfaces.filter((o) => o !== s)

      for (const view of ['Overview', 'Activity', 'Receive', ...others.map((o) => o.name)]) {
        await wallet.go(view)
        await expect(f.root).toHaveCount(0)
        await wallet.go(s.name)
        await expect(f.amount).toHaveValue('12.34')
        await expect(f.target).toHaveValue(target)
        await expectOpenFocus(page, f)
      }

      // Each form keeps its own draft: the others are still empty.
      for (const o of others) {
        await wallet.go(o.name)
        await expect(form(page, o).amount).toHaveValue('')
      }

      expect(creates).toEqual([])
    })

    test('Back discards the draft and returns to Overview without a request', async ({
      wallet,
      page,
    }) => {
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      await fill(f, s, '12.34', s.kind === 'transfer' ? peers.ben : 'fake:savings')
      await f.back.click()
      await expect(f.root).toHaveCount(0)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')
      await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
      await expect(page).toHaveTitle('Overview – demoUSD')
      await expect(page).toHaveURL(/:\d+\/$/)
      await expect(navItem(wallet, 'Overview')).toHaveAttribute('aria-current', 'page')
      await expect(wallet.operation).toHaveCount(0)
      expect(creates).toEqual([])
      expect(await journal(wallet)).toBeNull()

      await wallet.go(s.name)
      await expect(f.amount).toHaveValue('')
      await expect(f.target).toHaveValue(s.target.value)
    })

    test('Enter submits one create with the exact body and a UUID Idempotency-Key', async ({
      wallet,
      page,
    }) => {
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      const target = s.kind === 'transfer' ? peers.ben : 'fake:checking'

      if (s.kind === 'transfer') await f.target.fill(target)

      await f.amount.fill(s.example)
      await f.amount.press('Enter')
      const id = await expectBound(page)
      await expect(f.root).toHaveCount(0)

      // The wallet moves focus to the new saved instruction's title, on the same view.
      await expect(page.locator('.operation h2.operation-title')).toBeFocused()
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(s.name)

      expect(creates).toHaveLength(1)
      const [create] = creates
      expect(create!.path).toBe(s.endpoint)
      expect(create!.raw).toBe(expectedBody(s, s.example, target))
      expect(create!.headers['idempotency-key']).toMatch(v4)
      expect(create!.headers['content-type']).toBe('application/json')
      expect(create!.headers['accept']).toBe('application/json')
      expect(create!.headers['x-expected-wallet']).toBe(fixedWallet)

      // The key and the original text were saved before the request and bound to its result.
      expect(JSON.parse((await journal(wallet))!)).toEqual({
        key: create!.headers['idempotency-key'],
        terms:
          s.kind === 'transfer'
            ? { kind: s.kind, amount: s.example, recipient: target }
            : { kind: s.kind, amount: s.example, alias: target },
        handedOff: false,
        id,
      })
    })

    for (const [typed, sent] of validAmounts[s.kind]) {
      const shown = typed === sent ? JSON.stringify(typed) : `${JSON.stringify(typed)} as ${sent}`
      test(`sends ${shown}`, async ({ wallet, page }) => {
        const creates = await recordCreates(page)
        const f = await openForm(wallet, s)
        const target = s.kind === 'transfer' ? peers.ada : 'fake:savings'
        await fill(f, s, typed, target)
        await f.submit.click()
        await expectBound(page)
        expect(creates.map((c) => c.raw)).toEqual([expectedBody(s, sent, target)])
      })
    }

    test('a double click sends one request', async ({ wallet, page }) => {
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      await fill(f, s, s.example)
      await f.submit.dblclick()
      await expectBound(page)
      expect(creates).toHaveLength(1)
    })

    test('repeated Enter presses send one request', async ({ wallet, page }) => {
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      await fill(f, s, s.example)
      await f.amount.focus()

      for (let i = 0; i < 4; i++) await page.keyboard.press('Enter')

      await expectBound(page)
      expect(creates).toHaveLength(1)
    })

    test('two submits in the same task send one request', async ({ wallet, page }) => {
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      await fill(f, s, s.example)
      await f.root.locator('form').evaluate((el: HTMLFormElement) => {
        el.requestSubmit()
        el.requestSubmit()
      })
      await expectBound(page)
      expect(creates).toHaveLength(1)
      await expect(paymentsNote(page)).toHaveText('')
    })

    for (const [amount, message] of invalidAmounts[s.kind]) {
      const shown = amount.length > 12 ? `${amount.slice(0, 6)}…(${amount.length})` : amount
      test(`refuses amount ${JSON.stringify(shown)} with its own message`, async ({
        wallet,
        page,
      }) => {
        const creates = await recordCreates(page)
        const f = await openForm(wallet, s)
        await fill(f, s, amount)
        await f.submit.click()
        await expect(f.alert).toHaveText(message)
        await expect(f.alert).toHaveClass('form-error')
        await expect(f.amount).toHaveValue(amount)

        // The refusal is tied to the amount field, not the recipient or alias, and focus moves
        // there so the message is read out where it can be fixed.
        await expect(f.amount).toHaveAttribute('aria-invalid', 'true')
        await expect(f.amount).toHaveAccessibleDescription(`${s.amount.hint} ${message}`)
        await expect(f.amount).toBeFocused()
        await expect(f.target).not.toHaveAttribute('aria-invalid')
        await expect(f.target).toHaveAccessibleDescription(s.target.hint)
        await expect(f.root).toBeVisible()
        await expect(f.submit).toBeEnabled()
        expect(creates).toEqual([])
        expect(await journal(wallet)).toBeNull()
      })
    }

    if (s.kind === 'transfer') {
      for (const [recipient, why] of recipients) {
        test(`refuses a recipient with ${why}`, async ({ wallet, page }) => {
          const creates = await recordCreates(page)
          const f = await openForm(wallet, s)
          await f.amount.fill('1')
          await f.target.fill(recipient)

          // Kept exactly as pasted: never cut down to a different valid address.
          await expect(f.target).toHaveValue(recipient)
          await f.submit.click()
          await expect(f.alert).toHaveText(badAddress)
          await expect(f.target).toHaveAttribute('aria-invalid', 'true')
          await expect(f.target).toHaveAccessibleDescription(`${s.target.hint} ${badAddress}`)
          await expect(f.target).toBeFocused()
          await expect(f.amount).not.toHaveAttribute('aria-invalid')
          await expect(f.root).toBeVisible()
          expect(creates).toEqual([])
        })
      }

      test('refuses the wallet’s own address, in any case', async ({ wallet, page }) => {
        const creates = await recordCreates(page)
        const f = await openForm(wallet, s)
        await f.amount.fill('1')

        for (const own of [fixedWallet, fixedWallet.toLowerCase(), ` ${fixedWallet} `]) {
          await f.target.fill(own)
          await f.submit.click()
          await expect(f.alert).toHaveText(ownAddress)
          await expect(f.target).toHaveAttribute('aria-invalid', 'true')
          await expect(f.target).toHaveAccessibleDescription(`${s.target.hint} ${ownAddress}`)
          await expect(f.target).toBeFocused()
          await expect(f.amount).not.toHaveAttribute('aria-invalid')
        }

        await expect(wallet.review).toHaveCount(0)
        expect(creates).toEqual([])
      })

      test('a recipient pasted with surrounding spaces is trimmed and sent checksummed', async ({
        wallet,
        page,
      }) => {
        const creates = await recordCreates(page)
        const f = await openForm(wallet, s)
        await f.amount.fill('1')
        await f.target.fill(`  ${peers.ben.toLowerCase()} `)
        await expect(f.echo).toHaveText(echoOf(peers.ben.toLowerCase()))
        await f.submit.click()
        await expectBound(page)
        expect(creates.map((c) => c.raw)).toEqual([expectedBody(s, '1', peers.ben)])
      })

      test('a complete address is echoed as 0x and groups of four, hidden from assistive tech', async ({
        wallet,
      }) => {
        const f = await openForm(wallet, s)
        await f.target.fill(peers.ben.slice(0, 41))
        await expect(f.echo).toHaveCount(0)
        await f.target.fill(peers.ben)
        await expect(f.echo).toHaveText(echoOf(peers.ben))
        expect(echoOf(peers.ben)).toMatch(/^0x( [\da-fA-F]{4}){10}$/)
        await expect(f.echo).toHaveAttribute('aria-hidden', 'true')
        await expect(f.target).toHaveAccessibleDescription(s.target.hint)

        // The echo shows what was typed, case included.
        await f.target.fill(peers.ben.toLowerCase())
        await expect(f.echo).toHaveText(echoOf(peers.ben.toLowerCase()))
        await f.target.fill(`${peers.ben}7`)
        await expect(f.echo).toHaveCount(0)
        await f.target.fill(`0x${'g'.repeat(40)}`)
        await expect(f.echo).toHaveCount(0)
      })

      test('accepts an all-capitals address and sends its checksummed form', async ({
        wallet,
        page,
      }) => {
        const creates = await recordCreates(page)
        const f = await openForm(wallet, s)
        await f.amount.fill('1')
        await f.target.fill(`0x${peers.ben.slice(2).toUpperCase()}`)
        await f.submit.click()
        await expectBound(page)
        expect(creates.map((c) => c.raw)).toEqual([expectedBody(s, '1', peers.ben)])
      })

      test('accepts a lowercase address and sends its checksummed form', async ({
        wallet,
        page,
      }) => {
        const creates = await recordCreates(page)
        const f = await openForm(wallet, s)
        await f.amount.fill('1')
        await f.target.fill(peers.ben.toLowerCase())
        await f.submit.click()
        await expectBound(page)
        expect(creates.map((c) => c.raw)).toEqual([expectedBody(s, '1', peers.ben)])
        await expect(wallet.review).toContainText(peers.ben)
      })
    }

    test('an error clears on edit, returns on resubmit, and a valid submit sends', async ({
      wallet,
      page,
    }) => {
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      await fill(f, s, 'abc')
      await f.submit.click()
      await expect(f.alert).toHaveText(plain)

      // Editing the field withdraws the stale refusal and its field marking.
      await f.amount.fill('0')
      await expect(f.alert).toHaveCount(0)
      await expect(f.amount).not.toHaveAttribute('aria-invalid')
      await expect(f.amount).toHaveAccessibleDescription(s.amount.hint)
      await f.amount.press('Enter')
      await expect(f.alert).toHaveText(positive)
      expect(creates).toEqual([])

      if (s.kind === 'transfer') {
        await f.target.fill('0x123')
        await expect(f.alert).toHaveCount(0)
      } else {
        await f.target.selectOption('fake:savings')
        await expect(f.alert).toHaveCount(0)
        await f.amount.press('Enter')
        await expect(f.alert).toHaveText(positive)
      }

      await fill(f, s, s.example)
      await expect(f.alert).toHaveCount(0)
      await f.submit.click()
      await expectBound(page)
      await expect(page.getByRole('alert')).toHaveCount(0)
      expect(creates).toHaveLength(1)
    })

    test('pending work disables submit, says why under it, and Back still closes the form', async ({
      wallet,
      page,
    }) => {
      const reason = 'Wait for your pending payment to finish.'
      const creates = await recordCreates(page)
      const f = await openForm(wallet, s)
      await f.amount.fill('4.00')
      await wallet.control('pending')
      await wallet.checkStatus()
      await expect(f.amount).toHaveValue('4.00')
      await expect(f.submit).toBeDisabled()

      // The reason sits right under the actions and describes the disabled button. Server-only
      // work has no local instruction to open.
      await expect(f.blocked).toHaveText(reason)
      await expect(f.submit).toHaveAccessibleDescription(reason)
      await expect(f.blocked.getByRole('button')).toHaveCount(0)
      expect(
        await f.blocked.evaluate((el) => el.previousElementSibling?.classList.contains('form-actions')),
        'the reason follows the actions row',
      ).toBe(true)

      // The old sidebar and quick-action hints are gone; destinations stay plain links.
      await expect(page.locator('.nav-hint, .quick-hint')).toHaveCount(0)
      await expectDestinations(wallet)

      // Never strand the user on a form they cannot submit.
      await expect(f.back).toBeEnabled()
      await f.back.click()
      await expect(f.root).toHaveCount(0)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')
      await expect(page.locator('.form-blocked')).toHaveCount(0)
      expect(creates).toEqual([])
    })

    test('a delayed create replaces the form with its original request key', async ({
      wallet,
      page,
    }) => {
      const f = await openForm(wallet, s)
      const arrived = deferred()
      const release = deferred()
      let key = ''
      await page.route(`**${s.endpoint}`, async (route: Route) => {
        key = route.request().headers()['idempotency-key'] ?? ''
        arrived.resolve()
        await release.promise
        await route.continue()
      })
      await fill(f, s, s.example)
      await f.submit.click()
      await arrived.promise
      expect(key).toMatch(v4)
      await expect(f.root).toHaveCount(0)
      const check = wallet.button('Check status')
      // This tab is creating it: submitting, not a request being recovered.
      await expect(wallet.operation.locator('.badge')).toHaveText('Submitting')
      await expect(wallet.operation.locator('.operation-id-label')).toHaveCount(0)

      // Before binding, the key is labelled so it can't pass for the operation UUID.
      await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(`Request key: ${key}`)
      await expect(check).toBeDisabled()
      release.resolve()
      await expectBound(page)
      await expect(wallet.operation.locator('.operation-id-label')).toHaveText('ID')
      await expect(check).toBeEnabled()
    })

    test('typed values keep focus and value through a background poll', async ({
      wallet,
      page,
    }) => {
      await page.clock.install()
      const f = await openForm(wallet, s)
      const target = s.kind === 'transfer' ? peers.ben.slice(0, 20) : 'fake:savings'

      if (s.kind === 'transfer') await f.target.fill(target)
      else await f.target.selectOption(target)

      await f.amount.fill('12.3')
      await expect(f.amount).toBeFocused()
      const read = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/wallet')
      await wallet.advance(5_000, false)
      const { block } = await wallet.state()
      await page.clock.fastForward(20_000) // the next automatic check is due
      await read

      // The poll re-rendered the form…
      await expect(page.getByText(`Last confirmed at block ${block}.`)).toBeVisible()

      // …without stealing focus or replacing what the user typed.
      await expect(f.amount).toBeFocused()
      await expect(f.amount).toHaveValue('12.3')
      await expect(f.target).toHaveValue(target)
      await page.keyboard.type('4')
      await expect(f.amount).toHaveValue('12.34')
    })

    test('Check status keeps typed values while the wallet re-reads', async ({ wallet, page }) => {
      const f = await openForm(wallet, s)
      const target = s.kind === 'transfer' ? peers.ben : 'fake:savings'
      await fill(f, s, '6.50', target)
      await wallet.advance(3_000)
      const { block } = await wallet.state()
      await expect(page.getByText(`Last confirmed at block ${block}.`)).toBeVisible()
      await expect(f.amount).toHaveValue('6.50')
      await expect(f.target).toHaveValue(target)

      // Typing continues to edit the same controlled value.
      await f.amount.focus()
      await f.amount.evaluate((el: HTMLInputElement) => el.setSelectionRange(4, 4))
      await page.keyboard.type('1')
      await expect(f.amount).toHaveValue('6.501')
    })
  })
}

test.describe('form availability', () => {
  test('a submitted draft is consumed: dismissing the finished card leaves an empty form', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Deposit')
    const f = form(page, deposit)
    await f.amount.fill('12.34')
    await wallet.go('Overview')
    await wallet.go('Deposit')
    await expect(f.amount).toHaveValue('12.34')
    await f.submit.click()
    await expectBound(page)
    await expect(page.locator('.operation h2.operation-title')).toHaveText('Deposit 12.34 USD')
    await wallet.advance(10_000)
    await expect(
      page.locator('.operation .receipt').getByRole('heading', { name: 'Deposit issued' }),
    ).toBeVisible()

    // The finished card has one close mark, no buttons that duplicate it, and no form under it.
    const dismiss = wallet.operation.getByRole('button', { name: 'Dismiss receipt', exact: true })
    await expect(dismiss).toBeVisible()
    await expect(dismiss).toHaveText('')
    await expect(wallet.operation.getByRole('button', { name: /^(New |Done$)/ })).toHaveCount(0)
    await expect(f.root).toHaveCount(0)
    await dismiss.click()
    await expect(wallet.operation).toHaveCount(0)
    await expect(f.amount).toHaveValue('')
    await expectOpenFocus(page, f)
    await expect(f.submit).toBeEnabled()
  })

  test('a new wallet can open every destination; spends say why they are blocked', async ({
    wallet,
    page,
  }) => {
    const reason = 'You need a finalized balance to send or redeem.'
    await wallet.open('new-wallet')
    await expectDestinations(wallet)
    await expect(page.getByText('Your wallet is empty.', { exact: true })).toBeVisible()

    for (const s of [send, redeem]) {
      await wallet.go(s.name)
      const f = form(page, s)
      await expect(f.submit).toBeDisabled()
      await expect(f.blocked).toHaveText(reason)
      await expect(f.submit).toHaveAccessibleDescription(reason)
      await expect(f.back).toBeEnabled()
    }

    await expect(form(page, redeem).amount).toHaveAccessibleDescription(
      'Balance 0 demoUSD. Up to 100 demoUSD.',
    )
    await wallet.go('Overview')
    await wallet.button('Make a deposit').click()
    const f = form(page, deposit)
    await expect(f.amount).toHaveValue('')
    await expectOpenFocus(page, f)
    await expect(f.amount).toHaveAccessibleDescription(deposit.amount.hint)
    await expect(f.submit).toBeEnabled()
    await expect(f.blocked).toHaveCount(0)
  })

  test('another kind’s open payment blocks the form, with a way to it', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review', { path: '/redeem' })
    const f = form(page, redeem)
    await expect(f.submit).toBeDisabled()
    await expect(f.blocked).toContainText(/^Your transfer of .+ is still open\. Finish or cancel/)
    await expect(f.submit).toHaveAccessibleDescription(/^Your transfer of .+ is still open/)
    await f.blocked.getByRole('button', { name: 'Open it', exact: true }).click()
    await expect(page).toHaveURL(/:\d+\/send$/)
    await expect(wallet.review).toBeVisible()
  })

  test('/redeem opens the Redeem view, disabled until the first snapshot lands', async ({
    wallet,
    page,
  }) => {
    const release = deferred()
    await page.route('**/api/wallet', async (route) => {
      await release.promise
      await route.continue()
    })
    await wallet.open('funded', { path: '/redeem', ready: 'shell' })
    const f = form(page, redeem)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Redeem')
    await expect(page.getByRole('region', { name: 'demoUSD redemption' })).toHaveCount(0)
    await expect(f.amount).toHaveAccessibleDescription('Up to six decimals.')
    await expect(f.submit).toBeDisabled()
    await expect(f.blocked).toHaveText('Loading your balance…')
    release.resolve()
    await expect(f.amount).toHaveAccessibleDescription(redeem.amount.hint)
    await expect(f.submit).toBeEnabled()
    await expect(f.blocked).toHaveCount(0)
  })
})

// Receive: the payment-request form and the card of a created link ----------------------------

function requestForm(page: Page) {
  const root = page.getByRole('region', { name: 'Request a payment', exact: true })
  return {
    root,
    amount: root.getByLabel('Requested amount', { exact: true }),
    expiry: root.getByLabel('Link expires after', { exact: true }),
    create: root.getByRole('button', { name: 'Create payment link', exact: true }),
    alert: root.getByRole('alert'),
  }
}

const requestHint = 'The exact amount the payer sends, up to six decimals.'

test.describe('Receive request form', () => {
  test('starts empty, refuses with its own messages and sends nothing', async ({
    wallet,
    page,
  }) => {
    const creates = await recordCreates(page, /\/api\/links$/)
    await wallet.open('funded', { path: '/receive' })
    const r = requestForm(page)
    await expect(r.root.locator('form')).toHaveAttribute('novalidate', '')
    await expect(r.amount).toHaveValue('')
    await expect(r.amount).toHaveAttribute('placeholder', '0')
    await expect(r.amount).toHaveAttribute('inputmode', 'decimal')
    await expect(r.amount).toHaveAttribute('autocomplete', 'off')
    await expect(r.amount).toHaveAccessibleDescription(requestHint)
    await expect(r.expiry).toHaveValue('24h')
    await expect(r.expiry.locator('option')).toHaveText(['1 hour', '24 hours', '7 days'])

    // Refresh sits in the "Payment links" header row, a small ghost button.
    const head = page.locator('.list-head', {
      has: page.getByRole('heading', { name: 'Payment links', exact: true }),
    })
    const refresh = page.getByRole('button', { name: 'Refresh', exact: true })
    await expect(refresh).toHaveCount(1)
    await expect(head.getByRole('button', { name: 'Refresh', exact: true })).toBeVisible()
    await expect(refresh).toHaveClass(/\bbtn-ghost\b/)
    await expect(refresh).toHaveClass(/\bbtn-sm\b/)

    for (const [typed, message] of [
      ['', empty],
      ['  ', empty],
      ['abc', plain],
      ['-2', plain],
      ['1,000', ambiguous],
      ['0', positive],
      ['1.1234567', sixPlaces],
    ]) {
      await r.amount.fill(typed!)
      await r.create.click()
      await expect(r.alert, JSON.stringify(typed)).toHaveText(message!)
      await expect(r.amount).toHaveAttribute('aria-invalid', 'true')
      await expect(r.amount).toHaveAccessibleDescription(`${requestHint} ${message}`)
      await expect(r.amount).toHaveValue(typed!)
    }

    await r.amount.fill('3')
    await expect(r.alert).toHaveCount(0)
    await expect(r.amount).not.toHaveAttribute('aria-invalid')
    await expect(page.locator('.payment-links li')).toHaveCount(0)
    expect(creates).toEqual([])
  })

  test('a created link empties the form, takes focus on its card and opens its row', async ({
    wallet,
    page,
  }) => {
    const creates = await recordCreates(page, /\/api\/links$/)
    await wallet.open('funded', { path: '/receive' })
    const r = requestForm(page)
    await r.amount.fill(' $2,50 ')
    await r.create.click()

    // Sent in its normalized form; the amount empties so Enter cannot make a duplicate.
    const heading = page.getByRole('heading', { name: 'Payment link for 2.5 demoUSD', exact: true })
    await expect(heading).toBeFocused()
    await expect(heading).toBeInViewport()
    await expect(r.amount).toHaveValue('')
    expect(creates).toHaveLength(1)
    expect(JSON.parse(creates[0]!.raw!)).toMatchObject({ amount: '2.50' })

    const card = page.locator('section.details', { has: heading })
    const anchor = card.locator('.payment-link-url a')
    const url = (await anchor.getAttribute('href'))!
    expect(url).toMatch(/^http:\/\/localhost:\d+\/pay\/[A-Za-z0-9_-]{22}$/)
    await expect(anchor).toHaveText(url)

    // Facts: who is paid, until when, and the reference the payer's transfer carries.
    const facts = card.locator('dl.facts')
    await expect(facts.locator('dt')).toHaveText(['Amount', 'Paid to', 'Expires', 'Reference'])
    const value = (label: string) =>
      facts.locator('.fact', { has: page.locator('dt', { hasText: label }) }).locator('dd')
    await expect(value('Amount')).toHaveText('2.5 demoUSD')
    expect(await value('Paid to').innerText()).toBe(fixedWallet)
    await expect(value('Expires')).toHaveText(mediumDateTime)
    const reference = value('Reference').locator('span.hex')
    await expect(reference).toHaveText(/^0x[\da-f]{64}$/)
    expect(await reference.innerText()).toBe(await reference.getAttribute('title'))

    // The selected row is open, and its created date reads like every other date.
    const row = page.locator('.payment-links li')
    await expect(row).toHaveCount(1)
    await expect(row).toHaveClass(/\bis-open\b/)
    const toggle = row.getByRole('button')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const label = (await toggle.innerText()).trim()
    expect(label).toMatch(/^2\.5 demoUSD, created /)
    expect(label.replace(/^2\.5 demoUSD, created /, '')).toMatch(mediumDateTime)

    await toggle.click()
    await expect(card).toHaveCount(0)
    await expect(row).not.toHaveClass(/\bis-open\b/)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  })

  for (const canShare of [true, false])
    test(`a link card ${canShare ? 'offers' : 'has no'} Share where the browser ${canShare ? 'can' : 'cannot'} share`, async ({
      wallet,
      page,
    }) => {
      await page.addInitScript((canShare) => {
        const w = window as unknown as { shared: unknown[] }
        w.shared = []
        Object.defineProperty(Navigator.prototype, 'share', {
          configurable: true,
          value: canShare
            ? (data: unknown) => {
                w.shared.push(data)
                return Promise.resolve()
              }
            : undefined,
        })
      }, canShare)
      await wallet.open('funded', { path: '/receive' })
      const r = requestForm(page)
      await r.amount.fill('1')
      await r.create.click()
      const card = page.locator('section.details', {
        has: page.getByRole('heading', { name: 'Payment link for 1 demoUSD' }),
      })
      await expect(card.getByRole('button', { name: 'Copy link', exact: true })).toBeVisible()
      const share = card.getByRole('button', { name: 'Share', exact: true })

      if (!canShare) {
        await expect(share).toHaveCount(0)
        return
      }

      const url = await card.locator('.payment-link-url a').getAttribute('href')
      await share.click()
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { shared: unknown[] }).shared))
        .toEqual([{ title: 'demoUSD payment request', url }])
    })
})
