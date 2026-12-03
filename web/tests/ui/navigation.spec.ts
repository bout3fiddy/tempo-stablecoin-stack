// Wallet navigation on both layouts: the desktop sidebar, and on phones (≤54rem) the header menu
// (every destination and the account) plus the money quick actions under the balance on Overview.
// Every destination is a link with its own path. Covers each view's title, current item, content
// and focus target; drafts kept per form; when a submit is disabled and why (said under it); saved
// instructions across views; history (Back, Forward, scroll, the current view, modified clicks);
// /redeem, /pay and the brand link; the phone menu and action row; and the copy-address action.
// frontend.spec.ts holds the URL guards for each path, 404, legacy hash and details.
import type { Locator, Page } from '@playwright/test'
import { expect, fixedWallet, peers, test, type Scenario, type Wallet } from './fixtures'

type Form = { heading: string; label: string; placeholder: string; target: string; submit: string }
type Item = { name: string; path: string; title: string; form?: Form }

// The editable recipient suggestion every Send form starts with (web/payments/PaymentForm.tsx).
const demoRecipient = '0xBeC9242F1D275f69f6aD019e3d60618c84f55f94'

const overview: Item = { name: 'Overview', path: '/', title: 'Overview' }
const activity: Item = { name: 'Activity', path: '/activity', title: 'Activity' }
const receive: Item = { name: 'Receive', path: '/receive', title: 'Receive' }
const deposit: Item = {
  name: 'Deposit',
  path: '/deposit',
  title: 'Deposit',
  form: {
    heading: 'Deposit USD',
    label: 'Amount in USD',
    placeholder: '0.00',
    target: 'fake:checking',
    submit: 'Confirm deposit',
  },
}
const send: Item = {
  name: 'Send',
  path: '/send',
  title: 'Send',
  form: {
    heading: 'Send demoUSD',
    label: 'Amount in demoUSD',
    placeholder: '0',
    target: demoRecipient,
    submit: 'Prepare for review',
  },
}
const redeem: Item = {
  name: 'Redeem',
  path: '/redeem',
  title: 'Redeem',
  form: {
    heading: 'Redeem to USD',
    label: 'Amount in demoUSD',
    placeholder: '0.00',
    target: 'fake:checking',
    submit: 'Prepare for review',
  },
}
const profile: Item = { name: 'Profile', path: '/settings', title: 'Profile and security' }
const items = [overview, activity, profile, deposit, send, receive, redeem]
const forms = [deposit, send, redeem]
const moneyActions = [deposit, send, receive, redeem]
const money = new Set(moneyActions.map((i) => i.name))
const byName = (name: string) => items.find((i) => i.name === name)!

/** Why a submit is disabled, said under it (`.form-blocked`). */
const reasons = {
  empty: 'You need a finalized balance to send or redeem.',
  pending: 'Wait for your pending payment to finish.',
  unavailable: 'Wallet data is unavailable. Payments resume once it loads.',
  open: (noun: string, amount: string) =>
    `Your ${noun} of ${amount} is still open. Finish or cancel it first.`,
}
const receiveHint = 'Send only demoUSD on Tempo. Credited after finality.'

/** Saved instructions still in flight: the form that owns each, and how it is named elsewhere. */
const inFlight: {
  scenario: Scenario
  form: Item
  noun: string
  amount: string

  /** Counted in the "N pending" badge (moving work); null where the rule says nothing. */
  moving: boolean | null
}[] = [
  {
    scenario: 'deposit-pending',
    form: deposit,
    noun: 'deposit',
    amount: '25.00 USD',
    moving: true,
  },
  { scenario: 'send-review', form: send, noun: 'transfer', amount: '5 demoUSD', moving: false },
  { scenario: 'send-hold', form: send, noun: 'transfer', amount: '5 demoUSD', moving: false },
  { scenario: 'send-handed-off', form: send, noun: 'transfer', amount: '5 demoUSD', moving: null },
  { scenario: 'send-submitted', form: send, noun: 'transfer', amount: '5 demoUSD', moving: true },
  { scenario: 'uncertain', form: send, noun: 'transfer', amount: '5 demoUSD', moving: true },
  {
    scenario: 'redeem-review',
    form: redeem,
    noun: 'redemption',
    amount: '20 demoUSD',
    moving: false,
  },
  {
    scenario: 'redeem-payout-pending',
    form: redeem,
    noun: 'redemption',
    amount: '20 demoUSD',
    moving: true,
  },
]
const finishedScenarios: Scenario[] = [
  'deposit-receipt',
  'send-receipt',
  'send-failed',
  'redeem-paid',
  'redeem-expired',
]

/** Phones and the tablet portrait width use the compact header layout (≤54rem). */
const isPhone = (page: Page) => page.viewportSize()!.width <= 864

/** Touch screens focus a form's heading instead of its field (no surprise keyboard). */
const coarse = (page: Page) => page.evaluate(() => matchMedia('(pointer: coarse)').matches)

const title = (page: Page) => page.getByRole('heading', { level: 1 })
const composer = (page: Page) => page.locator('section.composer')
const back = (page: Page) => composer(page).getByRole('button', { name: 'Back', exact: true })
const quick = (page: Page) => page.getByRole('navigation', { name: 'Move money' })
const quickItem = (page: Page, name: string) => quick(page).getByRole('link', { name, exact: true })
const menuToggle = (wallet: Wallet) => wallet.button('Menu')
const navItem = (wallet: Wallet, name: string) =>
  wallet.nav.getByRole('link', { name, exact: true })
const current = (page: Page) => page.locator('nav[aria-label="Wallet"] [aria-current="page"]')
const brand = (page: Page) => page.getByRole('link', { name: 'demoUSD', exact: true })

/** The note under a disabled submit, and its sentence (without the "Open it" action). */
const blocked = (page: Page) => page.locator('.form-blocked')
const reason = (page: Page) => blocked(page).locator(':scope > span')

const journal = async (wallet: Wallet) => {
  const { journalKey } = await wallet.state()
  return wallet.page.evaluate((key) => localStorage.getItem(key), journalKey)
}

/** Opens the phone menu (no-op on desktop) and waits until its panel has settled in view. */
async function openMenu(wallet: Wallet) {
  await wallet.openMenu()

  if (isPhone(wallet.page)) await expect(wallet.nav).toBeInViewport({ ratio: 1 })
}

type How = 'click' | 'Enter'

/**
 * Open a view the way a user would on this layout: the sidebar link; on phones the quick action
 * under the balance (money views, from Overview) or the header menu. `inPlace` focuses the link
 * without scrolling first, so the view change alone decides where the page ends up.
 */
async function activate(wallet: Wallet, name: string, how: How = 'click', inPlace = false) {
  const { page } = wallet
  let target = navItem(wallet, name)

  if (isPhone(page)) {
    const open = (await menuToggle(wallet).getAttribute('aria-expanded')) === 'true'

    if (!open && money.has(name) && (await quick(page).isVisible())) target = quickItem(page, name)
    else if (!open) {
      if (how === 'click') await menuToggle(wallet).click()
      else {
        await menuToggle(wallet).focus()
        await page.keyboard.press('Enter')
      }

      await expect(menuToggle(wallet)).toHaveAttribute('aria-expanded', 'true')
      await openMenu(wallet)
    }
  }

  // A destination is always a link to its own path, never disabled.
  await expect(target, `${name} is a link`).toHaveAttribute('href', byName(name).path)
  await expect(target).not.toHaveAttribute('aria-disabled', 'true')

  if (how === 'click' && !inPlace) return target.click()

  if (inPlace) await target.evaluate((el: HTMLElement) => el.focus({ preventScroll: true }))
  else await target.focus()

  await expect(target).toBeFocused()
  await page.keyboard.press('Enter')
}

/** Where focus lands when the user opens a view. */
async function focusTarget(page: Page, item: Item): Promise<Locator> {
  if (item.form)
    return (await coarse(page))
      ? composer(page).getByRole('heading', { level: 2 })
      : page.getByLabel(item.form.label, { exact: true })

  if (item === activity) return page.locator('#activity').getByRole('heading', { name: 'Activity' })

  if (item === receive)
    return page.locator('.receive').getByRole('heading', { name: 'Your Tempo address' })

  return title(page)
}

/** The view's path, title, the one current item and what the main column shows for it. */
async function expectView(wallet: Wallet, item: Item) {
  const { page } = wallet
  const balance = page.getByRole('region', { name: 'Balance' })
  const panel = page.getByRole('tablist', { name: 'Wallet activity' })
  const address = page.locator('p.address')

  await expect(title(page)).toHaveText(item.title)
  await expect(title(page)).toHaveCount(1)
  await expect(title(page)).toBeVisible()
  await expect(page).toHaveTitle(`${item.title} – demoUSD`)
  await expect(page).toHaveURL((url) => url.pathname === item.path && !url.search && !url.hash)
  await expect(current(page)).toHaveText([item.name])
  await expect(current(page)).toHaveAttribute('href', item.path)
  await expect(page.locator('[aria-current="page"]')).toHaveCount(1)

  // Overview and forms: balance + activity. Activity: only the panel. Receive: only Receive.
  if (item === activity || item === receive || item === profile)
    await expect(balance).toHaveCount(0)
  else await expect(balance).toBeVisible()

  if (item === receive || item === profile) await expect(page.getByRole('tab')).toHaveCount(0)
  else {
    await expect(panel).toBeVisible()
    await expect(wallet.tab('Pending work')).toBeVisible()
    await expect(wallet.tab('Transaction history')).toBeVisible()
  }

  // The full address and its copy action: on Overview (in the balance) and Receive only.
  if (item === overview || item === receive) {
    await expect(address).toHaveCount(1)
    await expect(address).toHaveText(fixedWallet)
    await expect(address).toBeVisible()
    await expect(wallet.button('Copy address')).toHaveCount(1)
    await expect(item === overview ? balance.locator('p.address') : address).toBeVisible()
  } else {
    await expect(address).toHaveCount(0)
    await expect(wallet.button('Copy address')).toHaveCount(0)
  }

  // The phone action row sits under the balance on Overview only; desktop never shows it.
  if (isPhone(page) && item === overview) {
    await expect(quick(page)).toBeVisible()
    await expect(quick(page).getByRole('link')).toHaveText(moneyActions.map((i) => i.name))

    for (const action of moneyActions)
      await expect(quickItem(page, action.name)).toHaveAttribute('href', action.path)
  } else await expect(quick(page)).toBeHidden()

  if (item.form) {
    await expect(composer(page)).toHaveCount(1)
    await expect(composer(page).getByRole('heading', { level: 2 })).toHaveText(item.form.heading)
    await expect(page.getByLabel(item.form.label, { exact: true })).toBeVisible()
    await expect(page.locator('#target')).toBeVisible()
    await expect(
      page.getByLabel(item === send ? 'Recipient address' : 'Bank account', {
        exact: true,
      }),
    ).toBeVisible()

    // Bank accounts are shown by name; the demo aliases stay the submitted values.
    if (item !== send) {
      await expect(page.locator('#target option')).toHaveText(['Checking', 'Savings'])
      expect(
        await page
          .locator('#target option')
          .evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value)),
      ).toEqual(['fake:checking', 'fake:savings'])
    }

    // No "fake" wording anywhere in the form a user fills in.
    await expect(composer(page)).not.toContainText(/fake/i)
    await expect(page.getByRole('button', { name: item.form.submit, exact: true })).toBeEnabled()
    await expect(blocked(page)).toHaveCount(0)
    await expect(back(page)).toBeEnabled()
  } else await expect(composer(page)).toHaveCount(0)

  if (item === receive) {
    const card = page.locator('.receive')
    await expect(card).toBeVisible()
    await expect(card.getByRole('heading', { level: 2 })).toHaveText('Your Tempo address')
    await expect(card.locator('p.address')).toHaveText(fixedWallet)
    await expect(card.locator('.field-hint')).toHaveText(receiveHint)
  } else await expect(page.locator('.receive')).toHaveCount(0)

  // No side cards: the right column only holds operation details while they are open.
  await expect(wallet.details).toHaveCount(0)
  await expect(page.getByRole('heading', { name: /Tempo Moderato|How it works/ })).toHaveCount(0)
}

async function expectDraft(page: Page, item: Item, amount: string, recipient: string) {
  await expect(composer(page).getByRole('heading', { level: 2 })).toHaveText(item.form!.heading)
  await expect(page.getByLabel(item.form!.label, { exact: true })).toHaveValue(amount)
  await expect(page.locator('#target')).toHaveValue(recipient)
}

/** A form nobody has typed into: an empty amount showing its shape, the default target. */
async function expectFresh(page: Page, item: Item) {
  await expectDraft(page, item, '', item.form!.target)
  await expect(page.getByLabel(item.form!.label, { exact: true })).toHaveAttribute(
    'placeholder',
    item.form!.placeholder,
  )
}

/** Every destination stays a link to its path, whatever the payment state. */
async function expectDestinations(wallet: Wallet) {
  const nav = wallet.page.getByRole('navigation', { name: 'Wallet', includeHidden: true })

  for (const item of items) {
    const link = nav.getByRole('link', { name: item.name, exact: true, includeHidden: true })
    await expect(link, item.name).toHaveAttribute('href', item.path)
    await expect(link, item.name).not.toHaveAttribute('aria-disabled', 'true')
  }
}

// WebKit (like Safari) moves Tab between text fields only; Option+Tab reaches every control.
const tab = (browserName: string, shift = false) =>
  `${browserName === 'webkit' ? 'Alt+' : ''}${shift ? 'Shift+' : ''}Tab`

/** Marks this document; only a new document load loses the mark. */
async function markDocument(page: Page) {
  await page.evaluate(() => Object.assign(window, { sameDocument: true }))
}

const sameDocument = (page: Page) =>
  page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument === true)

test.describe('views', () => {
  test('Profile keeps an unsigned review across Back and Forward', async ({ wallet, page }) => {
    await wallet.open('send-review')
    await activate(wallet, send.name)
    await expect(wallet.review).toBeVisible()
    const instruction = await journal(wallet)
    expect(instruction).not.toBeNull()
    await markDocument(page)
    const availability = page.waitForResponse('**/api/identity/recovery-bridge')
    await activate(wallet, profile.name, 'Enter')
    const response = await availability
    expect(response.status()).toBe(200)
    expect(await response.json()).toEqual({ available: false })
    await expectView(wallet, profile)
    await expect(title(page)).toBeFocused()
    await expect(page.getByRole('main').getByRole('link', { name: fixedWallet })).toBeVisible()
    await expect(page.getByLabel('Recovery email')).toBeVisible()
    await expect(wallet.button('Set up recovery')).toBeDisabled()
    await expect(wallet.button('Set up recovery')).toHaveAccessibleDescription(
      /^Setup is not available in this session\./,
    )
    await page.goBack()
    await expect(wallet.review).toBeVisible()
    expect(await journal(wallet)).toBe(instruction)
    await page.goForward()
    await expect(title(page)).toHaveText(profile.title)
    expect(await sameDocument(page)).toBe(true)
  })

  test('Lost passkey opens recovery without creating a wallet', async ({ wallet, page }) => {
    await wallet.open('signed-out')
    await page.getByRole('link', { name: 'Lost your passkey?' }).click()
    await expect(page).toHaveURL(/\/recover$/)
    await expect(title(page)).toHaveText('Recover wallet')
    await expect(title(page)).toBeFocused()
    await wallet.reload('none')

    // One action and nothing to type: the backup key finds the wallet.
    await expect(wallet.button('Recover with backup key')).toBeVisible()
    await expect(page.getByRole('textbox')).toHaveCount(0)
    await expect(wallet.button('Create a wallet')).toHaveCount(0)
    await page.goBack()
    await expect(wallet.button('Sign in with passkey')).toBeVisible()
    await page.goForward()
    await page.getByRole('link', { name: 'Return to sign in' }).click()
    await expect(wallet.button('Sign in with passkey')).toBeVisible()
  })

  test('every item opens its view by mouse, and Overview returns', async ({ wallet, page }) => {

    // Walks every view with full checks: allow for a loaded machine.
    test.slow()
    await wallet.open('funded')
    await expectView(wallet, overview)

    for (const item of items) {
      await activate(wallet, item.name)
      await expectView(wallet, item)

      if (item.form) await expectFresh(page, item)

      await activate(wallet, 'Overview')
      await expectView(wallet, overview)
    }
  })

  test('opening a view moves focus into it', async ({ wallet, page }) => {
    await wallet.open('funded')

    // Forms focus the amount field (their heading on touch screens), Activity and Receive their
    // heading, Overview the page title.
    for (const item of [deposit, activity, send, receive, redeem, overview, deposit]) {
      await activate(wallet, item.name)
      await expect(title(page)).toHaveText(item.title)
      await expect(await focusTarget(page, item)).toBeFocused()
    }
  })

  test('the page title is visible on every layout and takes focus on Overview', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await expect(title(page)).toBeVisible()
    const box = (await title(page).boundingBox())!
    expect(box.width).toBeGreaterThan(24)
    expect(box.height).toBeGreaterThan(8)
    await expect(title(page)).not.toHaveClass(/sr-only/)

    await activate(wallet, 'Activity')
    await expect(title(page)).toBeVisible()
    await activate(wallet, 'Overview')
    await expect(title(page)).toBeFocused()
  })

  test('Enter on each link opens its view and moves focus into it', async ({ wallet, page }) => {

    // Walks every view with full checks: allow for a loaded machine.
    test.slow()
    await wallet.open('funded')

    for (const item of [...items.slice(1), overview]) {
      await activate(wallet, item.name, 'Enter')
      await expectView(wallet, item)
      await expect(await focusTarget(page, item)).toBeFocused()
    }
  })

  test('Back on each form returns to Overview', async ({ wallet, page }) => {
    await wallet.open('funded')

    for (const item of forms) {
      await activate(wallet, item.name)
      await expectView(wallet, item)
      await back(page).click()
      await expectView(wallet, overview)
      await expect(title(page)).toBeFocused()
    }
  })

  test('activating a view far down a long page brings its focus target into view', async ({
    wallet,
    page,
  }) => {

    // Walks every view with full checks: allow for a loaded machine.
    test.slow()
    await wallet.open('long-history')

    for (const item of [...items.slice(1), overview]) {

      // Start from a long page: Overview (or Activity, to test Overview) with the full history.
      const from = item === overview ? activity : overview

      if ((await title(page).textContent()) !== from.title) await activate(wallet, from.name)

      await expect(title(page)).toHaveText(from.title)
      const history = wallet.tab('Transaction history')

      if ((await history.getAttribute('aria-selected')) !== 'true') await history.click()

      const rows = page
        .getByRole('tabpanel', { name: 'Transaction history' })
        .locator('[data-entry]')
      await expect(rows).toHaveCount(25)
      await rows.last().scrollIntoViewIfNeeded()
      await expect(rows.last()).toBeInViewport()
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300)

      // Focus without scrolling, then activate: the view change itself must reveal its target.
      // On phones the menu is in the sticky header, so it opens from anywhere on the page.
      await activate(wallet, item.name, 'Enter', true)
      await expect(title(page)).toHaveText(item.title)
      const target = await focusTarget(page, item)
      await expect(target).toBeFocused()

      // Activity's own heading is visually hidden there; its tabs show the section instead.
      await expect(
        item === activity ? page.getByRole('tablist', { name: 'Wallet activity' }) : target,
      ).toBeInViewport()
    }
  })

  test('each form keeps its own draft across views; Back discards it', async ({ wallet, page }) => {

    // Walks every view with full checks: allow for a loaded machine.
    test.slow()
    await wallet.open('funded')
    const amount = page.locator('#amount')
    const recipient = page.locator('#target')

    await activate(wallet, 'Deposit')
    await expectFresh(page, deposit)
    await amount.fill('55.00')
    await recipient.selectOption('fake:savings')

    // A draft never leaks into another kind of form.
    await activate(wallet, 'Send')
    await expectFresh(page, send)
    await amount.fill('2.5')
    await recipient.fill(peers.ada)
    await activate(wallet, 'Redeem')
    await expectFresh(page, redeem)
    await amount.fill('7.00')
    await recipient.selectOption('fake:savings')

    // Switching forms, or visiting any other view, keeps each draft.
    await activate(wallet, 'Deposit')
    await expectDraft(page, deposit, '55.00', 'fake:savings')
    await activate(wallet, 'Overview')
    await activate(wallet, 'Send')
    await expectDraft(page, send, '2.5', peers.ada)
    await activate(wallet, 'Receive')
    await activate(wallet, 'Redeem')
    await expectDraft(page, redeem, '7.00', 'fake:savings')
    await activate(wallet, 'Activity')
    await activate(wallet, 'Deposit')
    await expectDraft(page, deposit, '55.00', 'fake:savings')

    // Browser Back and Forward between forms keep drafts too.
    await page.goBack()
    await expect(title(page)).toHaveText('Activity')
    await page.goForward()
    await expectDraft(page, deposit, '55.00', 'fake:savings')

    // The form's Back discards only that form's draft.
    await back(page).click()
    await expectView(wallet, overview)
    await activate(wallet, 'Deposit')
    await expectFresh(page, deposit)
    await activate(wallet, 'Send')
    await expectDraft(page, send, '2.5', peers.ada)
    await back(page).click()
    await activate(wallet, 'Send')
    await expectFresh(page, send)
    await activate(wallet, 'Redeem')
    await expectDraft(page, redeem, '7.00', 'fake:savings')
    await back(page).click()
    await activate(wallet, 'Redeem')
    await expectFresh(page, redeem)
  })

  test("an invalid draft's error does not follow the user to another form", async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await activate(wallet, 'Deposit')
    await page.locator('#amount').fill('abc')
    await page.getByRole('button', { name: 'Confirm deposit', exact: true }).click()
    await expect(composer(page).getByRole('alert')).toHaveCount(1)
    await expect(page.locator('#amount')).toHaveAttribute('aria-invalid', 'true')
    await activate(wallet, 'Send')
    await expectView(wallet, send)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.locator('#amount')).not.toHaveAttribute('aria-invalid', 'true')
  })

  test('Overview shows the balance, address, copy action and activity; nothing beside', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await expectView(wallet, overview)
    const balance = page.getByRole('region', { name: 'Balance' })
    await expect(balance.getByRole('heading', { name: '42.5 demoUSD', exact: true })).toBeVisible()
    await expect(balance.locator('svg').first()).toBeVisible()
    await expect(balance.getByText(/^Last confirmed at block \d+\.$/)).toBeVisible()
    await expect(balance.getByRole('button', { name: 'Copy address', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Activity', level: 2 })).toBeVisible()
    await expect(page.getByText('Your wallet is empty.')).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText(/demousd/)

    // No environment pill and no "fake" wording in the navigation or the action row.
    await expect(page.getByText('Tempo testnet · simulated USD')).toHaveCount(0)
    await expect(page.locator('.env-pill')).toHaveCount(0)

    await expect(page.locator('nav[aria-label="Wallet"]')).not.toContainText(/fake/i)
    await expect(page.locator('.quick-actions')).not.toContainText(/fake/i)

    // Nothing blocks a funded wallet, so nothing explains a block.
    await expect(blocked(page)).toHaveCount(0)
  })

  test('form views show only the balance above the form', async ({ wallet, page }) => {
    await wallet.open('funded')

    for (const item of forms) {
      await activate(wallet, item.name)
      const balance = page.getByRole('region', { name: 'Balance' })
      await expect(balance.getByRole('heading', { name: '42.5 demoUSD' })).toBeVisible()
      await expect(balance.getByText(/^Last confirmed at block \d+\.$/)).toBeVisible()
      await expect(balance.locator('p.address, .address-line, .quick-actions')).toHaveCount(0)
      await expect(balance.getByRole('button')).toHaveCount(0)
      await expect(balance.getByRole('link')).toHaveCount(0)
    }
  })

  test('Receive shows only the one full address, a copy action and one hint', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await activate(wallet, 'Receive')
    await expectView(wallet, receive)
    const card = page.getByRole('region', { name: 'Your Tempo address' })
    await expect(card).toHaveCount(1)
    await expect(card.locator('p.address')).toHaveText(fixedWallet)
    await expect(card.getByRole('button', { name: 'Copy address', exact: true })).toBeVisible()

    // A small copy icon right after the address, not a labelled button.
    await expect(card.getByRole('button', { name: 'Copy address' })).toHaveClass(/\bbtn-square\b/)
    await expect(card.locator('p:not([role])')).toHaveText([fixedWallet, receiveHint])
    await expect(page.getByText(/^Last confirmed at block/)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Activity', level: 2 })).toHaveCount(0)
    await expect(page.getByRole('heading', { level: 2 })).toHaveText(['Your Tempo address'])
  })

  test('Activity shows only the activity panel, titled once, with both tabs working', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await activate(wallet, 'Activity')
    await expectView(wallet, activity)
    await expect(page.getByText(/^Last confirmed at block \d+\.$/)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '42.5 demoUSD', exact: true })).toHaveCount(0)

    // The page title names the view; the section keeps its heading for assistive technology only.
    const section = page.locator('#activity h2')
    await expect(page.getByRole('heading', { level: 2 })).toHaveText(['Activity'])
    await expect(section).toHaveClass(/\bsr-only\b/)

    // Pending work comes first, even when there is none, with a way to the history.
    await expect(wallet.tab('Pending work')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByText('No pending operations.', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Show transaction history', exact: true }).click()
    await expect(wallet.tab('Transaction history')).toHaveAttribute('aria-selected', 'true')
    await expect(wallet.tab('Transaction history')).toBeFocused()
    await expect(page.getByText('Received 12 demoUSD')).toBeVisible()
    await expect(title(page)).toHaveText('Activity')

    // Elsewhere the section heading is visible again.
    await activate(wallet, 'Overview')
    await expectView(wallet, overview)
    await expect(page.getByRole('heading', { name: '42.5 demoUSD', exact: true })).toBeVisible()
    await expect(section).not.toHaveClass(/\bsr-only\b/)
    await expect(section).toBeVisible()
  })
})

test.describe('keyboard order', () => {
  test('the first Tab stop skips to the page title', async ({ wallet, page, browserName }) => {
    await wallet.open('funded')
    await page.keyboard.press(tab(browserName))
    const skip = page.getByRole('button', { name: 'Skip to content', exact: true })
    await expect(skip).toBeFocused()

    // A focused control is never invisible.
    const box = (await skip.boundingBox())!
    expect(box.width).toBeGreaterThan(1)
    expect(box.height).toBeGreaterThan(1)
    await expect(skip).toBeInViewport()
    await page.keyboard.press('Enter')
    await expect(title(page)).toHaveText('Overview')
    await expect(title(page)).toBeFocused()
  })

  test('Tab walks the navigation and account in order', async ({ wallet, page, browserName }) => {
    await wallet.open('funded')
    await brand(page).focus()
    const next = async (locator: Locator) => {
      await page.keyboard.press(tab(browserName))
      await expect(locator).toBeFocused()
    }

    if (isPhone(page)) {

      // Brand, the menu button; opening the menu moves focus to its first destination.
      await next(menuToggle(wallet))
      await page.keyboard.press('Enter')
      await expect(menuToggle(wallet)).toHaveAttribute('aria-expanded', 'true')
      await expect(navItem(wallet, 'Overview')).toBeFocused()

      for (const item of items.slice(1)) await next(navItem(wallet, item.name))
    } else for (const item of items) await next(navItem(wallet, item.name))

    await next(page.locator('.account a'))
    await next(wallet.button('Sign out'))

    await page.keyboard.press(tab(browserName, true))
    await expect(page.locator('.account a')).toBeFocused()

    for (const item of [...items].reverse()) {
      await page.keyboard.press(tab(browserName, true))
      await expect(navItem(wallet, item.name)).toBeFocused()
    }
  })

  test('on phones the action row follows the address in Tab order', async ({
    wallet,
    page,
    browserName,
  }) => {
    test.skip(!isPhone(page), 'phone layout only')
    await wallet.open('funded')
    const balance = page.getByRole('region', { name: 'Balance' })
    await balance.getByRole('button', { name: 'Copy address' }).focus()

    for (const item of moneyActions) {
      await page.keyboard.press(tab(browserName))
      await expect(quickItem(page, item.name)).toBeFocused()
    }
  })
})

test.describe('when a new payment cannot start', () => {
  test('a new wallet can deposit; Send and Redeem say they need a finalized balance', async ({
    wallet,
    page,
    browserName,
  }) => {
    await wallet.open('new-wallet')
    await expectDestinations(wallet)

    // Overview explains nothing: the reason is said where the user tries.
    await expect(blocked(page)).toHaveCount(0)

    // Every destination stays in the Tab order.
    const first = isPhone(page) ? quickItem(page, 'Deposit') : navItem(wallet, 'Deposit')
    await first.focus()
    await page.keyboard.press(tab(browserName))
    await expect(isPhone(page) ? quickItem(page, 'Send') : navItem(wallet, 'Send')).toBeFocused()

    for (const name of ['Send', 'Redeem']) {
      await activate(wallet, name)
      await expect(title(page)).toHaveText(name)
      await expect(wallet.button('Prepare for review')).toBeDisabled()
      await expect(reason(page)).toHaveText(reasons.empty)
      await expect(blocked(page).getByRole('button')).toHaveCount(0)
    }

    await activate(wallet, 'Deposit')
    await expect(title(page)).toHaveText('Deposit')
    await expect(wallet.button('Confirm deposit')).toBeEnabled()
    await expect(blocked(page)).toHaveCount(0)
  })

  test('a funded wallet with nothing pending enables every form and explains nothing', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await expectDestinations(wallet)

    for (const item of forms) {
      await activate(wallet, item.name)
      await expect(wallet.button(item.form!.submit)).toBeEnabled()
      await expect(blocked(page)).toHaveCount(0)
    }
  })

  for (const s of inFlight) {
    test(`${s.scenario}: views keep the saved instruction; other forms say what is open`, async ({
      wallet,
      page,
    }) => {
      await wallet.open(s.scenario)

      // Overview shows work in flight.
      await expect(wallet.operation).toHaveCount(1)
      await expectDestinations(wallet)
      const id = await wallet.operation.locator(':scope > p.mono').innerText()
      const badge = page.getByRole('region', { name: 'Balance' }).locator('.badge', {
        hasText: /pending$/,
      })

      // Only moving work counts as pending; an unsigned review does not.
      if (s.moving === true) await expect(badge).toHaveText('1 pending')
      else if (s.moving === false) await expect(badge).toHaveCount(0)

      for (const item of forms) {
        await activate(wallet, item.name)
        await expect(title(page)).toHaveText(item.title)
        const submit = wallet.button(item.form!.submit)

        if (item === s.form) {

          // Its own view shows it instead of a form.
          await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(id)
          await expect(composer(page)).toHaveCount(0)
          await expect(submit).toHaveCount(0)
        } else {
          await expect(wallet.operation).toHaveCount(0)
          await expect(submit).toBeDisabled()
          await expect(reason(page)).toHaveText(reasons.open(s.noun, s.amount))
          await expect(blocked(page).getByRole('button', { name: 'Open it' })).toBeVisible()
        }
      }

      // "Open it" leads from a blocked form to the instruction that blocks it.
      const other = forms.find((f) => f !== s.form)!
      await activate(wallet, other.name)
      await blocked(page).getByRole('button', { name: 'Open it' }).click()
      await expect(title(page)).toHaveText(s.form.title)
      await expect(page).toHaveURL((url) => url.pathname === s.form.path)
      await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(id)

      await expect(wallet.button('Make a deposit')).toHaveCount(0)

      // Overview keeps its summary, separate from read-only destinations.
      for (const [item, cards] of [
        [activity, 0],
        [overview, 1],
        [receive, 0],
        [overview, 1],
      ] as const) {
        await activate(wallet, item.name)
        await expect(title(page)).toHaveText(item.title)
        await expect(current(page)).toHaveText([item.name])
        await expect(wallet.operation).toHaveCount(cards)
        await expect(composer(page)).toHaveCount(0)
      }

      await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(id)
      expect(await journal(wallet)).not.toBeNull()
    })
  }

  for (const scenario of finishedScenarios) {
    test(`${scenario}: finished while the owner is elsewhere, it closes; forms are free`, async ({
      wallet,
      page,
    }) => {
      await wallet.open(scenario)

      // Overview only shows work in flight: the verified terminal entry leaves the journal.
      await expect.poll(() => journal(wallet)).toBeNull()
      await expect(wallet.operation).toHaveCount(0)
      await expect(wallet.button('Dismiss receipt')).toHaveCount(0)

      for (const item of forms) {
        await activate(wallet, item.name)
        await expectView(wallet, item)
        await expectFresh(page, item)
        await expect(wallet.operation).toHaveCount(0)
      }
    })
  }

  test('a receipt stays on its own view until the owner leaves; Activity keeps it', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-receipt', { path: '/send' })
    await expect(wallet.operation.locator('.receipt')).toContainText('Transfer credited')
    const id = await wallet.operation.locator(':scope > p.mono').innerText()

    // One way to close it, the icon-only × in the card; no buttons that duplicate closing.
    await expect(wallet.operation.getByRole('button', { name: 'Dismiss receipt' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^(New transfer|Done)$/ })).toHaveCount(0)
    await expect(composer(page)).toHaveCount(0)

    // A reload is not leaving: the receipt is still there.
    await wallet.reload()
    await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(id)
    expect(await journal(wallet)).not.toBeNull()

    // Leaving for another form closes it: nothing finished blocks another payment, and coming
    // back finds an empty form, not the old receipt.
    await activate(wallet, 'Deposit')
    await expect(wallet.operation).toHaveCount(0)
    await expect(wallet.button('Confirm deposit')).toBeEnabled()
    await activate(wallet, 'Send')
    await expect(wallet.operation).toHaveCount(0)
    await expectFresh(page, send)
    await expect.poll(() => journal(wallet)).toBeNull()

    await activate(wallet, 'Activity')
    await wallet.tab('Transaction history').click()
    await wallet.button(id).click()
    await expect(wallet.details.locator('.receipt')).toContainText('Transfer credited')
    await expect(title(page)).toHaveText('Activity')
  })

  test('a payment that finishes while the owner is on another form closes there too', async ({
    wallet,
    page,
  }) => {
    await wallet.open('deposit-pending')
    await activate(wallet, 'Send')
    await expect(reason(page)).toHaveText(reasons.open('deposit', '25.00 USD'))

    // The mint finalizes while Send is open: Send is free at once.
    await wallet.advance(13_000)
    await expect(wallet.button('Prepare for review')).toBeEnabled()
    await expect(blocked(page)).toHaveCount(0)

    // Its own view no longer holds a finished receipt; Activity keeps it.
    await activate(wallet, 'Deposit')
    await expect(wallet.operation).toHaveCount(0)
    await expectFresh(page, deposit)
    await expect.poll(() => journal(wallet)).toBeNull()
  })

  test('wallet data that never loaded blocks new payments until it does', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await page.route('**/api/wallet', (route) => route.fulfill({ status: 503 }))
    await wallet.open('funded', { ready: 'shell' })
    await expect(page.getByText(/^Last confirmed at block/)).toHaveCount(0)

    // Moving between views never depends on wallet data.
    await expectDestinations(wallet)

    if (isPhone(page)) await expect(quickItem(page, 'Deposit')).toHaveAttribute('href', '/deposit')

    await activate(wallet, 'Deposit')
    await expect(title(page)).toHaveText('Deposit')
    await expect(wallet.button('Confirm deposit')).toBeDisabled()
    await expect(reason(page)).toHaveText(reasons.unavailable)

    // Typing and pressing Enter cannot start anything while it is blocked.
    await page.locator('#amount').fill('1.00')
    await page.locator('#amount').press('Enter')
    await expect(wallet.operation).toHaveCount(0)

    await page.unroute('**/api/wallet')
    await wallet.checkStatus()
    await expect(page.getByText(/^Last confirmed at block \d+\.$/)).toBeVisible()
    await expect(wallet.button('Confirm deposit')).toBeEnabled()
    await expect(blocked(page)).toHaveCount(0)
    await expect(page.locator('#amount')).toHaveValue('1.00')
  })

  test('pending work started elsewhere blocks every form, with nothing to open', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.control('pending')
    await wallet.checkStatus()
    await expect(page.getByRole('region', { name: 'Balance' }).getByText('1 pending')).toBeVisible()
    await expect(wallet.operation).toHaveCount(0)
    await expectDestinations(wallet)

    for (const item of forms) {
      await activate(wallet, item.name)
      await expect(wallet.button(item.form!.submit)).toBeDisabled()
      await expect(reason(page)).toHaveText(reasons.pending)
      await expect(blocked(page).getByRole('button')).toHaveCount(0)
    }
  })

  test('pending work that appears while a form is open blocks its submit', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await activate(wallet, 'Send')
    await expectView(wallet, send)
    await page.locator('#amount').fill('1')
    await wallet.control('pending')
    await wallet.checkStatus()
    await expect(reason(page)).toHaveText(reasons.pending)
    await expect(wallet.button('Prepare for review')).toBeDisabled()
    await expect(wallet.button('Prepare for review')).toHaveAccessibleDescription(
      new RegExp(`^${reasons.pending}`),
    )

    // Enter in the field cannot prepare a second payment beside the pending one.
    await page.locator('#amount').press('Enter')
    await expect(wallet.review).toHaveCount(0)
    await expect(wallet.operation).toHaveCount(0)

    // The open form stays the current view; Overview still leaves it.
    await expect(current(page)).toHaveText(['Send'])
    await activate(wallet, 'Overview')
    await expect(title(page)).toHaveText('Overview')
    await expect(composer(page)).toHaveCount(0)
  })

  test('Back still leaves a form that can no longer be submitted', async ({ wallet, page }) => {
    await wallet.open('funded')
    await activate(wallet, 'Deposit')
    await wallet.control('pending')
    await wallet.checkStatus()
    await expect(page.getByRole('button', { name: 'Confirm deposit' })).toBeDisabled()
    await expect(back(page)).toBeEnabled()
    await back(page).click()
    await expect(title(page)).toHaveText('Overview')
  })

  for (const [scenario, form, text, setup] of [
    ['new-wallet', send, reasons.empty, null],
    ['send-review', deposit, reasons.open('transfer', '5 demoUSD'), null],
    ['funded', redeem, reasons.pending, 'pending'],
  ] as const) {
    test(
      `${scenario}: a disabled ${form.name} submit says why right under it at this width`,
      {
        tag: '@layout',
      },
      async ({ wallet, page }) => {
        await wallet.open(scenario)

        if (setup) {
          await wallet.control(setup)
          await wallet.checkStatus()
        }

        await activate(wallet, form.name)
        const submit = wallet.button(form.form!.submit)
        await expect(submit).toBeDisabled()
        await expect(reason(page)).toHaveText(text)
        await expect(blocked(page)).toBeVisible()
        await expect(submit).toHaveAccessibleDescription(new RegExp(`^${text}`))

        // Under the button, inside the form's card.
        await blocked(page).scrollIntoViewIfNeeded()
        await expect(blocked(page)).toBeInViewport({ ratio: 1 })
        const note = (await blocked(page).boundingBox())!
        const button = (await submit.boundingBox())!
        const card = (await composer(page).boundingBox())!
        expect(note.y).toBeGreaterThanOrEqual(button.y + button.height)
        expect(note.x).toBeGreaterThanOrEqual(card.x)
        expect(note.x + note.width).toBeLessThanOrEqual(card.x + card.width + 1)
        expect(note.y + note.height).toBeLessThanOrEqual(card.y + card.height + 1)
      },
    )
  }
})

test.describe('Make a deposit', () => {
  const empty = 'Your wallet is empty.'

  test('a fresh, empty wallet offers it on Overview and it opens Deposit', async ({
    wallet,
    page,
  }) => {
    await wallet.open('new-wallet')
    const cta = wallet.button('Make a deposit')
    const balance = page.getByRole('region', { name: 'Balance' })
    await expect(balance.getByRole('heading', { name: '0 demoUSD', exact: true })).toBeVisible()
    await expect(balance.getByText(empty, { exact: true })).toBeVisible()
    await expect(balance.getByRole('button', { name: 'Make a deposit' })).toBeEnabled()
    await expect(cta).toHaveCount(1)

    await cta.click()
    await expectView(wallet, deposit)
    await expectFresh(page, deposit)
    await expect(await focusTarget(page, deposit)).toBeFocused()
    await expect(cta).toHaveCount(0)
    await back(page).click()
    await expectView(wallet, overview)
    await expect(cta).toBeEnabled()

    // Views without the balance do not show it.
    for (const item of [activity, receive]) {
      await activate(wallet, item.name)
      await expect(title(page)).toHaveText(item.title)
      await expect(cta).toHaveCount(0)
    }
  })

  test('pending work elsewhere blocks submit rather than the deposit destination', async ({
    wallet,
    page,
  }) => {
    await wallet.open('new-wallet')
    await wallet.control('pending')
    await wallet.checkStatus()
    await activate(wallet, 'Deposit')
    await expect(wallet.button('Confirm deposit')).toBeDisabled()
    await expect(reason(page)).toHaveText(reasons.pending)
  })

  test('stale wallet data hides it until a check succeeds', async ({ wallet, page }) => {
    wallet.allowConsole(/status of 503/)
    await wallet.open('new-wallet')
    await expect(wallet.button('Make a deposit')).toBeVisible()
    await wallet.control('outage', { on: true })
    await wallet.checkStatus()
    await expect(page.getByText('Showing last known data', { exact: true })).toBeVisible()
    await expect(wallet.button('Make a deposit')).toHaveCount(0)
    await activate(wallet, 'Send')
    await expect(wallet.button('Prepare for review')).toBeDisabled()
    await expect(reason(page)).toHaveText(reasons.empty)
    await expect(page.getByLabel('Amount in demoUSD')).toHaveAccessibleDescription(
      'Balance 0 demoUSD',
    )
    await activate(wallet, 'Receive')
    await expect(page.locator('.receive p.address')).toHaveText(fixedWallet)
    await activate(wallet, 'Overview')

    await wallet.control('outage', { on: false })
    await wallet.checkStatus()
    await expect(page.getByText('Showing last known data', { exact: true })).toHaveCount(0)
    await expect(wallet.button('Make a deposit')).toBeEnabled()
  })

  test('an empty wallet with a resolved request is not offered it', async ({ wallet, page }) => {

    // A zero-balance wallet whose only request failed: not fresh any more.
    await page.route('**/api/wallet', async (route) => {
      const response = await route.fetch()
      const json = (await response.json()) as Record<string, unknown>
      await route.fulfill({
        response,
        json: {
          ...json,
          history: {
            ...(json.history as object),
            items: [
              {
                key: 'op:0bad0bad-0000-4000-8000-000000000001',
                request: {
                  id: '0bad0bad-0000-4000-8000-000000000001',
                  kind: 'deposit',
                  units: '1000000',
                  state: 'failed',
                  createdAt: '2026-01-01T00:00:00.000Z',
                },
                movement: null,
              },
            ],
            next: null,
          },
        },
      })
    })
    await wallet.open('new-wallet')
    await expect(page.getByRole('heading', { name: '0 demoUSD', exact: true })).toBeVisible()
    await wallet.tab('Transaction history').click()
    await expect(page.getByText('Deposit 1.00 USD', { exact: true })).toBeVisible()
    await expect(wallet.button('Make a deposit')).toHaveCount(0)
    await expect(page.getByText(empty, { exact: true })).toHaveCount(0)
  })

  for (const scenario of ['funded', 'send-review', 'deposit-pending'] as const) {
    test(`${scenario}: not offered`, async ({ wallet, page }) => {
      await wallet.open(scenario)
      await expect(wallet.button('Make a deposit')).toHaveCount(0)
      await expect(page.getByText(empty, { exact: true })).toHaveCount(0)
    })
  }
})

test.describe('history and links', () => {
  test('Back returns to the previous view where it was scrolled, and announces it', async ({
    wallet,
    page,
  }) => {
    await wallet.open('long-history')
    await markDocument(page)
    await wallet.tab('Transaction history').click()
    const rows = page.getByRole('tabpanel', { name: 'Transaction history' }).locator('[data-entry]')
    await expect(rows).toHaveCount(25)
    await rows.last().scrollIntoViewIfNeeded()
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(300)
    const scrolled = await page.evaluate(() => scrollY)

    // The new view starts at its own focus target, not at the old scroll position.
    await activate(wallet, 'Deposit', 'Enter', true)
    await expect(title(page)).toHaveText('Deposit')
    await expect(await focusTarget(page, deposit)).toBeInViewport()

    await page.goBack()
    await expect(title(page)).toHaveText('Overview')
    await expect(wallet.tab('Transaction history')).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThanOrEqual(scrolled - 2)
    expect(await page.evaluate(() => scrollY)).toBeLessThanOrEqual(scrolled + 2)
    await expect(title(page)).toBeFocused()

    await page.goForward()
    await expect(title(page)).toHaveText('Deposit')
    await expect(current(page)).toHaveText(['Deposit'])
    await expect(title(page)).toBeFocused()
    expect(await sameDocument(page), 'Back and Forward never reload the app').toBe(true)
  })

  test('choosing the view that is already open adds no history entry', async ({ wallet, page }) => {
    await wallet.open('funded', { path: '/deposit' })
    const length = await page.evaluate(() => history.length)

    await activate(wallet, 'Deposit')
    await expect(page).toHaveURL((url) => url.pathname === '/deposit')
    await expect(await focusTarget(page, deposit)).toBeFocused()
    expect(await page.evaluate(() => history.length)).toBe(length)

    await activate(wallet, 'Send')
    await expectView(wallet, send)
    expect(await page.evaluate(() => history.length)).toBe(length + 1)

    // The form's Back is a step forward to Overview; browser Back returns to the form.
    await back(page).click()
    await expectView(wallet, overview)
    expect(await page.evaluate(() => history.length)).toBe(length + 2)
    await page.goBack()
    await expect(title(page)).toHaveText('Send')
    await page.goBack()
    await expect(title(page)).toHaveText('Deposit')
  })

  test('a modified click opens a destination in a new tab and leaves this view alone', async ({
    wallet,
    page,
    context,
  }) => {
    test.skip(isPhone(page), 'pointer modifiers are a desktop gesture')
    await wallet.open('funded', { path: '/send' })
    const length = await page.evaluate(() => history.length)
    const [opened] = await Promise.all([
      context.waitForEvent('page'),
      navItem(wallet, 'Activity').click({ modifiers: ['ControlOrMeta'] }),
    ])
    await expect(opened).toHaveURL(/\/activity$/)
    await expect(opened).toHaveTitle('Activity – demoUSD')
    await expect(opened.getByRole('heading', { level: 1 })).toHaveText('Activity')
    await opened.close()

    await expectView(wallet, send)
    expect(await page.evaluate(() => history.length)).toBe(length)
  })

  test('the URL alone decides the view: a new tab at / opens Overview', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await activate(wallet, 'Receive')
    await wallet.reload()
    await expectView(wallet, receive)

    const fresh = await page.context().newPage()
    await fresh.goto(new URL('/', page.url()).toString())
    await expect(fresh.getByRole('heading', { level: 1 })).toHaveText('Overview')
    await expect(fresh).toHaveTitle('Overview – demoUSD')
    await fresh.close()
  })

  test('/redeem is the wallet’s Redeem view, with every destination', async ({ wallet, page }) => {
    await wallet.open('funded', { path: '/redeem' })
    await markDocument(page)
    await expectView(wallet, redeem)
    await expectFresh(page, redeem)
    await expect(page.getByRole('region', { name: 'Redeem to USD' })).toBeVisible()

    // The separate redemption page is gone.
    await expect(page.getByRole('region', { name: 'demoUSD redemption' })).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Back to wallet' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Back to wallet' })).toHaveCount(0)

    await openMenu(wallet)
    await expect(wallet.nav.getByRole('link')).toHaveText(items.map((i) => i.name))

    for (const item of items)
      await expect(navItem(wallet, item.name)).toHaveAttribute('href', item.path)

    await navItem(wallet, 'Activity').click()
    await expectView(wallet, activity)
    await page.goBack()
    await expectView(wallet, redeem)
    expect(await sameDocument(page)).toBe(true)
  })

  test('/pay keeps the wallet navigation, with no destination current', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/pay/previewPaymentLink0000', ready: 'shell' })
    await markDocument(page)
    await expect(title(page)).toHaveText('Pay')
    await openMenu(wallet)
    await expect(wallet.nav.getByRole('link')).toHaveText(items.map((i) => i.name))

    for (const item of items)
      await expect(navItem(wallet, item.name)).toHaveAttribute('href', item.path)

    await expect(current(page)).toHaveCount(0)

    // Leaving checkout by the navigation stays in the app, and Back returns to checkout.
    await navItem(wallet, 'Overview').click()
    await wallet.ready('snapshot')
    await expectView(wallet, overview)
    await page.goBack()
    await expect(title(page)).toHaveText('Pay')
    await expect(page).toHaveURL(/\/pay\/previewPaymentLink0000$/)
    expect(await sameDocument(page)).toBe(true)
  })

  test('the brand link opens Overview in place from any view, and Back returns', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/send' })
    await markDocument(page)
    await expect(brand(page)).toHaveCount(1)
    await expect(brand(page)).toBeVisible()
    await expect(brand(page)).toHaveAttribute('href', '/')
    const length = await page.evaluate(() => history.length)
    await brand(page).click()
    await expectView(wallet, overview)
    expect(await page.evaluate(() => history.length)).toBe(length + 1)

    await activate(wallet, 'Activity')
    await brand(page).click()
    await expectView(wallet, overview)
    await page.goBack()
    await expectView(wallet, activity)
    expect(await sameDocument(page), 'the brand link never reloads the app').toBe(true)
  })
})

test.describe('layout', () => {
  const noSideScroll = async (page: Page, label: string) =>
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
      `${label}: page scrolls horizontally`,
    ).toBe(true)

  async function expectWhole(locator: Locator, label: string, size: number) {
    await expect(locator, label).toBeVisible()
    await expect(locator, label).toBeInViewport()
    const box = (await locator.boundingBox())!
    expect(box.width, label).toBeGreaterThanOrEqual(size)
    expect(box.height, label).toBeGreaterThanOrEqual(size)

    // The label is not clipped inside its control.
    expect(await locator.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), label).toBe(true)
  }

  test(
    'desktop: the sidebar shows all six links, no menu button and no action row',
    {
      tag: '@layout',
    },
    async ({ wallet, page }) => {
      test.skip(isPhone(page), 'desktop layout only')

      // Walks every view with full checks: allow for a loaded machine.
      test.slow()
      await wallet.open('funded')
      await expect(menuToggle(wallet)).toBeHidden()
      await expect(quick(page)).toBeHidden()
      await expect(page.locator('.menu-backdrop')).toHaveCount(0)
      await expect(wallet.nav.getByRole('link')).toHaveText(items.map((i) => i.name))
      await expect(wallet.nav.getByRole('button')).toHaveCount(0)
      await expect(wallet.nav.locator('.nav-heading, .eyebrow')).toHaveCount(0)

      for (const item of items) await expectWhole(navItem(wallet, item.name), item.name, 24)

      // The account sits at the foot of the column.
      const foot = page.locator('.sidebar-foot')
      await expect(foot.locator('.account')).toHaveText(/^Passkey wallet\s*0x[\da-fA-F]{4}…/)
      await expect(foot.getByRole('button', { name: 'Sign out' })).toHaveClass(/\bbtn-ghost\b/)

      // Operator sign-in lives only on the signed-out landing, never in a wallet.
      await expect(foot.getByRole('link', { name: 'Operator sign in' })).toHaveCount(0)

      for (const item of [...items.slice(1), overview]) {
        await navItem(wallet, item.name).click()
        await expectView(wallet, item)
        await noSideScroll(page, item.name)
      }
    },
  )

  test(
    'phones: a sticky header menu holds every destination and the account',
    {
      tag: '@layout',
    },
    async ({ wallet, page }) => {
      test.skip(!isPhone(page), 'phone layout only')
      await wallet.open('funded')
      const toggle = menuToggle(wallet)
      const backdrop = page.locator('.menu-backdrop')
      const html = page.locator('html')
      await expectWhole(toggle, 'Menu', 24)
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      const panel = page.locator(`[id="${await toggle.getAttribute('aria-controls')}"]`)
      await expect(panel).toHaveClass(/\bsidebar-menu\b/)
      await expect(brand(page)).toBeInViewport()

      // Collapsed: nothing in the menu is visible or focusable, and the page scrolls freely.
      await expect(panel).toBeHidden()
      await expect(wallet.nav).toHaveCount(0)
      await expect(wallet.button('Sign out')).toHaveCount(0)
      await expect(backdrop).toHaveCount(0)
      await expect(html).not.toHaveClass(/\bmenu-open\b/)

      // Open: every destination, the page held behind a backdrop, focus on the first item.
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await expect(panel).toBeVisible()
      await expect(wallet.nav).toBeInViewport({ ratio: 1 })
      await expect(wallet.nav.getByRole('link')).toHaveText(items.map((i) => i.name))
      await expect(navItem(wallet, 'Overview')).toBeFocused()
      await expect(backdrop).toHaveCount(1)
      await expect(backdrop).toHaveAttribute('aria-hidden', 'true')
      await expect(html).toHaveClass(/\bmenu-open\b/)

      // Full-height touch rows (44px).
      for (const item of items) await expectWhole(navItem(wallet, item.name), item.name, 44)

      await expect(wallet.button('Sign out')).toBeVisible()
      await expect(page.getByRole('link', { name: 'Operator sign in' })).toHaveCount(0)
      await expect(page.locator('.account .mono')).toBeVisible()

      // Escape closes it, releases the page and returns focus to the Menu button.
      await navItem(wallet, 'Activity').focus()
      await page.keyboard.press('Escape')
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(panel).toBeHidden()
      await expect(toggle).toBeFocused()
      await expect(backdrop).toHaveCount(0)
      await expect(html).not.toHaveClass(/\bmenu-open\b/)
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await expect(wallet.nav).toBeInViewport({ ratio: 1 })

      // Choosing an item closes the menu; so does the button itself.
      await navItem(wallet, 'Activity').click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(panel).toBeHidden()
      await expect(html).not.toHaveClass(/\bmenu-open\b/)
      await expectView(wallet, activity)
      await toggle.click()
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(backdrop).toHaveCount(0)

      // The header stays on screen when the page scrolls.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
      await expect(toggle).toBeInViewport()
      await noSideScroll(page, 'Activity')
    },
  )

  test(
    'phones: the money actions sit in one row under the balance on Overview',
    {
      tag: '@layout',
    },
    async ({ wallet, page, hasTouch }) => {
      test.skip(!isPhone(page), 'phone layout only')

      // Walks every view with full checks: allow for a loaded machine.
      test.slow()
      await wallet.open('funded')
      await expect(quick(page)).toBeVisible()
      await expect(quick(page).getByRole('link')).toHaveText(moneyActions.map((i) => i.name))
      const tops = new Set<number>()

      for (const item of moneyActions) {
        const link = quickItem(page, item.name)
        await expectWhole(link, item.name, 44)
        await expect(link).toHaveAttribute('href', item.path)
        tops.add(Math.round((await link.boundingBox())!.y))
      }

      expect(tops.size, 'one row').toBe(1)
      const balanceBottom = await page
        .getByRole('heading', { name: '42.5 demoUSD' })
        .evaluate((h) => h.getBoundingClientRect().bottom)
      expect((await quick(page).boundingBox())!.y).toBeGreaterThan(balanceBottom)

      for (const item of moneyActions) {
        const link = quickItem(page, item.name)

        if (hasTouch) await link.tap()
        else await link.click()

        await expectView(wallet, item)
        await noSideScroll(page, item.name)
        await activate(wallet, 'Overview')
        await expectView(wallet, overview)
      }
    },
  )
})

test.describe('copy address', () => {
  for (const view of [overview, receive]) {
    test(`${view.name}: Copy address puts the full address on the clipboard and confirms`, async ({
      wallet,
      page,
      context,
      browserName,
    }) => {
      if (browserName === 'chromium')
        await context.grantPermissions(['clipboard-read', 'clipboard-write'])

      await wallet.open('funded')

      if (view !== overview) await activate(wallet, view.name)

      await expectView(wallet, view)
      const row = page.locator(view === overview ? '.balance .address-line' : '.receive')
      const status = row.getByRole('status')
      await expect(status).toHaveText('')
      await row.getByRole('button', { name: 'Copy address', exact: true }).click()
      await expect(status).toHaveText('Address copied.')

      // The icon itself turns into a check.
      await expect(row.getByRole('button', { name: 'Copy address', exact: true })).toHaveAttribute(
        'data-state',
        'copied',
      )

      if (browserName === 'chromium')
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fixedWallet)

      // The confirmation is transient.
      await expect(status).toHaveText('', { timeout: 8000 })
    })

    test(`${view.name}: a refused clipboard asks the user to select the address instead`, async ({
      wallet,
      page,
    }) => {
      await wallet.open('funded')
      await page.evaluate(() => {
        Object.defineProperty(navigator.clipboard, 'writeText', {
          configurable: true,
          value: () =>
            Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError')),
        })
      })

      if (view !== overview) await activate(wallet, view.name)

      const row = page.locator(view === overview ? '.balance .address-line' : '.receive')
      await row.getByRole('button', { name: 'Copy address', exact: true }).click()
      await expect(row.getByRole('status')).toHaveText('Select and copy the full address.')

      // The fallback works: the address selects as one unit.
      const select = await row.locator('p.address').evaluate((el) => {
        const style = getComputedStyle(el)
        return style.userSelect || style.webkitUserSelect
      })
      expect(select).toBe('all')
    })
  }
})
