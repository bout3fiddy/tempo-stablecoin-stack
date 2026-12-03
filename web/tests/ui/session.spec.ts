// Session lifecycle: the splash while the deployment and session checks run, the signed-out
// landing (and its tab title on wallet and payment paths), passkey prompts that are cancelled,
// never settle or are unavailable, real WebAuthn sign-in and wallet creation (Chromium virtual
// authenticator), sign out, server-side expiry, a deployment that does not match the pinned
// build, and a failed sign out.
import { createPrivateKey } from 'node:crypto'
import type { CDPSession, Page, Request, Route } from '@playwright/test'
import * as P256 from 'ox/P256'
import * as PublicKey from 'ox/PublicKey'
import { AccountConfig, TxEnvelopeTempo } from 'ox/tempo'
import { getAddress, hexToBytes, type Address, type Hex } from 'viem'
import { Account } from 'viem/tempo'
import { enrollment, limitedExpiry } from '../../../chain/recovery/plan'
import { preparePromotion } from '../../../chain/recovery/promotion'
import { deployment } from '../../deployment'
import { pin } from '../../preview/mock'
import {
  EPOCH,
  destinations,
  expect,
  fixedWallet,
  test,
  virtualAuthenticator,
  type Wallet,
} from './fixtures'

const cancelled = 'Passkey request not completed. Nothing changed.'
const deviceRefused =
  'Your device ended the request without saying why. It may have been cancelled, timed out or had no passkey for this site.'
const verifyFailed = 'Could not verify the session. Check your connection and use the same passkey.'
const signOutFailed = 'Could not sign out. Check your connection and try again.'
const setupFailed = 'Could not finish setup. If your passkey was created, use Sign in with passkey.'
const expired = 'Session expired. Sign in with your passkey to resume saved work.'
const unreachable = 'Unable to check the wallet service on this origin.'
const unsupported = 'Passkeys need a current browser over HTTPS (or localhost).'

// Removed from the landing at the user's request; asserted absent.
const passkeyNote = 'Your passkey never leaves this device. Demo Issuer can’t recover a lost one.'
const disabledCopy = 'Payments are disabled until the reviewed Moderato deployment is configured.'
const lastPasskey = 'demousd:last-passkey:v1'
const firstUse = 'demousd:first-use:v1'
const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`
const address = /^0x[\da-fA-F]{40}$/

/** Requests for one path (optionally one method), collected as the page sends them. */
function track(page: Page, path: string, method?: string) {
  const seen: Request[] = []
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === path && (!method || r.method() === method)) seen.push(r)
  })
  return seen
}

/** Holds matching requests until release(); `reached` settles when the first one arrives. */
async function hold(page: Page, glob: string, method = 'GET') {
  let release = () => {}
  let arrive = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const reached = new Promise<void>((resolve) => {
    arrive = resolve
  })
  await page.route(glob, async (route) => {
    if (route.request().method() !== method) return route.fallback()

    arrive()
    await gate
    await route.fallback()
  })
  return { release, reached }
}

const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key)

const storedIdentity = async (page: Page) =>
  JSON.parse((await stored(page, lastPasskey)) ?? 'null') as {
    id: string
    publicKey: string
    rpId: string
    address: string
  } | null

/** Counts navigator.credentials prompts from now on (wraps whatever is installed). */
async function countPrompts(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { prompts: string[] }
    const real = navigator.credentials
    w.prompts = []
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: (o?: CredentialRequestOptions) => {
          w.prompts.push('get')
          return real.get(o)
        },
        create: (o?: CredentialCreationOptions) => {
          w.prompts.push('create')
          return real.create(o)
        },
        store: (c: Credential) => real.store(c),
        preventSilentAccess: () => real.preventSilentAccess(),
      },
    })
  })
  return () => page.evaluate(() => (window as unknown as { prompts: string[] }).prompts)
}

/** The landing's own status line (sign-in diagnostics have their own, in the support slot). */
const note = (page: Page) => page.locator('.signin-body > p[role="status"]')
const support = (page: Page) => page.locator('#wallet-support-status')

const paths: Record<string, string> = {
  Overview: '/',
  Activity: '/activity',
  Profile: '/settings',
  Deposit: '/deposit',
  Send: '/send',
  Receive: '/receive',
  Redeem: '/redeem',
}

/** The current item of the wallet navigation, read even while the phone menu is closed. */
const current = (page: Page) => page.locator('nav[aria-label="Wallet"] [aria-current="page"]')

/** The payments-disabled shell: nothing that could start, sign or poll a payment. */
async function expectNoPayments(page: Page) {
  await expect(page.getByText(disabledCopy, { exact: true })).toBeVisible()

  for (const name of [
    'Check status',
    'Make a deposit',
    'Copy address',
    'Sign with passkey',
    'Confirm deposit',
    'Prepare for review',
    'Create payment link',
  ])
    await expect(
      page.getByRole('button', { name, exact: true, includeHidden: true }),
      name,
    ).toHaveCount(0)

  await expect(page.getByRole('tab')).toHaveCount(0)
  await expect(page.getByText(/Last confirmed at block/)).toHaveCount(0)
  await expect(page.locator('#amount, #request-amount, .composer, .operation')).toHaveCount(0)
}

/** Sign out lives in the phone menu; read its state wherever it is. */
const signOutButton = (page: Page) =>
  page
    .locator('.sidebar-foot')
    .getByRole('button', { name: 'Sign out', exact: true, includeHidden: true })

/**
 * Sign out from the sidebar, or on phones from the header menu once its open transition has
 * revealed the button (the expanding panel clips it until then).
 */
async function signOut(wallet: Wallet) {
  await wallet.openMenu()
  const button = wallet.button('Sign out')
  await expect(button).toBeInViewport({ ratio: 1 })
  await button.click()
}

async function expectLanding(wallet: Wallet, text = '') {
  const { page } = wallet
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your demoUSD wallet.')
  await expect(wallet.button('Sign in with passkey')).toBeEnabled()
  await expect(wallet.button('Create a wallet')).toBeEnabled()
  await expect(note(page)).toHaveText(text)
}

/** Nothing of the signed-in wallet stays in the document. */
async function expectNoWallet(wallet: Wallet, owner: string = fixedWallet) {
  const { page } = wallet
  await expect(page.locator('nav, .app, .sidebar, .main-panel, .balance')).toHaveCount(0)
  await expect(page.locator('p.address')).toHaveCount(0)
  await expect(page.getByRole('tab')).toHaveCount(0)
  await expect(page.locator('.operation')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Payment review' })).toHaveCount(0)

  for (const name of ['Sign out', 'Menu', 'Check status', 'Copy address', 'Dismiss receipt'])
    await expect(
      page.getByRole('button', { name, exact: true, includeHidden: true }),
      name,
    ).toHaveCount(0)

  // The wallet's destinations are links; none of them, nor a button of the same name, remains.
  for (const name of destinations)
    for (const role of ['link', 'button'] as const)
      await expect(
        page.getByRole(role, { name, exact: true, includeHidden: true }),
        `${role} ${name}`,
      ).toHaveCount(0)

  await expect(page.locator('body')).not.toContainText(owner)
  await expect(page.locator('body')).not.toContainText(short(owner))
  await expect(page.getByText(/Last confirmed at block/)).toHaveCount(0)
}

async function expectWallet(wallet: Wallet, owner: string, balance: string) {
  const { page } = wallet
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')
  await expect(page).toHaveTitle('Overview – demoUSD')
  await expect(page.locator('p.address')).toHaveText(owner)
  await expect(page.getByRole('heading', { name: `${balance} demoUSD`, exact: true })).toBeVisible()
  await expect(page.getByText(/^Last confirmed at block \d+\.$/)).toBeVisible()
  await expect(page.locator('.account .mono')).toHaveText(short(owner))
  await expect(page.locator('.account .mono')).toHaveAttribute('title', owner)
  await expect(signOutButton(page)).toBeEnabled()
  await expect(page.locator('main.landing')).toHaveCount(0)
  await expect(wallet.button('Sign in with passkey')).toHaveCount(0)
  await expect(wallet.button('Create a wallet')).toHaveCount(0)
}

test.describe('session check', () => {
  test('shows the splash while the session check is in flight, then the landing', async ({
    wallet,
    page,
  }) => {
    const session = await hold(page, '**/api/identity/session')
    await wallet.open('signed-out', { ready: 'none' })
    await session.reached
    const splash = page.locator('main.splash')
    await expect(splash).toBeVisible()
    await expect(splash.getByRole('status')).toHaveText('Checking session…')
    await expect(splash.locator('svg.logo')).toHaveAttribute('aria-hidden', 'true')

    // Named for assistive technology, without a visible heading.
    await expect(page.getByRole('heading')).toHaveText(['demoUSD'])
    await expect(page.getByRole('heading', { level: 1, name: 'demoUSD' })).toHaveClass(/sr-only/)
    await expect(page).toHaveTitle('demoUSD')
    await expect(page.getByRole('button')).toHaveCount(0)
    await expect(page.locator('nav')).toHaveCount(0)

    session.release()
    await expect(splash).toHaveCount(0)
    await expectLanding(wallet)
  })

  test('a live session goes from the splash straight to the wallet, never the landing', async ({
    wallet,
    page,
  }) => {
    await page.addInitScript(() => {
      new MutationObserver(() => {
        if (document.querySelector('main.landing'))
          document.documentElement.dataset.sawLanding = '1'
      }).observe(document, { childList: true, subtree: true })
    })
    const session = await hold(page, '**/api/identity/session')
    await wallet.open('funded', { ready: 'none' })
    await session.reached
    await expect(page.locator('main.splash').getByRole('status')).toHaveText('Checking session…')
    await expect(page.locator('.app')).toHaveCount(0)

    session.release()
    await wallet.ready('snapshot')
    await expectWallet(wallet, fixedWallet, '42.5')
    await expect(page.locator('main.splash')).toHaveCount(0)
    await expect(page.locator('html')).not.toHaveAttribute('data-saw-landing', '1')
  })

  test('shows the splash while the deployment pin is being fetched', async ({ wallet, page }) => {
    const deployment = await hold(page, '**/api/deployment')
    await wallet.open('signed-out', { ready: 'none' })
    await deployment.reached
    await expect(page.locator('main.splash svg.logo')).toBeVisible()
    await expect(page.locator('main.splash').getByRole('status')).toHaveText('Checking session…')
    deployment.release()
    await expectLanding(wallet)
  })

  for (const [label, fulfil] of [
    ['answers 500', { status: 500, body: '' }],
    ['answers with a non-JSON page', { status: 200, contentType: 'text/html', body: '<p>hi</p>' }],
  ] as const) {
    test(`a session check that ${label} lands signed out with the service note`, async ({
      wallet,
      page,
    }) => {
      wallet.allowConsole(/status of 500/)
      await page.route('**/api/identity/session', (route) =>
        route.request().method() === 'GET' ? route.fulfill(fulfil) : route.fallback(),
      )

      // The server-side session is live: only the failed check keeps the wallet closed.
      await wallet.open('funded', { ready: 'landing' })
      await expectLanding(wallet, unreachable)
      await expectNoWallet(wallet)
    })
  }

  test('a session check that never reaches the server lands signed out with the note', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/Failed to load resource|network connection was lost|ERR_FAILED/)
    await page.route('**/api/identity/session', (route) => route.abort('failed'))
    await wallet.open('funded', { ready: 'landing' })
    await expectLanding(wallet, unreachable)
    await expectNoWallet(wallet)
  })
})

test.describe('landing', () => {
  test('operator entry and exit return to the landing without credentials', async ({ wallet, page }) => {
    await wallet.open('signed-out')
    const writes: string[] = []
    page.on('request', (r) => {
      if (r.method() !== 'GET') writes.push(r.method() + ' ' + new URL(r.url()).pathname)
    })
    await page.getByRole('link', { name: 'Operator sign in', exact: true }).click()
    await expect(page).toHaveURL(/\/admin$/)
    await expect(page.getByRole('link', { name: 'Operator sign in' })).toHaveCount(0)
    await expect(page.locator('input[type=password]')).toHaveCount(0)

    // On phones the admin sidebar folds Sign out into its header menu.
    const menu = page.locator('.menu-toggle')

    if (await menu.isVisible()) await menu.click()

    await page.getByRole('link', { name: 'Sign out', exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('link', { name: 'Operator sign in', exact: true })).toBeVisible()
    expect(writes).toEqual([])
  })

  test('shows the brand, environment, passkey actions, passkey note and showcase', async ({
    wallet,
    page,
  }) => {
    await wallet.open('signed-out')
    await expect(page).toHaveTitle('demoUSD')
    const signin = page.getByRole('region', { name: 'Your demoUSD wallet.' })
    await expect(signin.locator('.brand')).toHaveText('demoUSD')
    await expect(signin.locator('.brand svg.logo')).toHaveAttribute('aria-hidden', 'true')

    // No environment pill on the landing any more.
    await expect(page.locator('.env-pill')).toHaveCount(0)
    await expect(page.getByText('Tempo testnet · simulated USD')).toHaveCount(0)
    await expect(signin.getByRole('heading', { level: 1 })).toHaveText('Your demoUSD wallet.')
    await expect(signin.locator('.lede')).toHaveText(
      'Deposit, send and redeem demoUSD with a passkey.',
    )

    // One primary action (sign in), then create; both enabled, the status empty.
    const actions = signin.locator('.signin-actions').getByRole('button')
    await expect(actions).toHaveText(['Sign in with passkey', 'Create a wallet'])
    await expect(wallet.button('Sign in with passkey')).toHaveClass(/\bbtn-primary\b/)
    await expect(wallet.button('Create a wallet')).not.toHaveClass(/\bbtn-primary\b/)
    await expectLanding(wallet)
    await expect(page.getByRole('main').getByRole('status')).toHaveCount(1)
    await expect(page.locator('#wallet-support-slot')).toBeEmpty()
    await expect(page.getByRole('alert')).toHaveCount(0)

    // No reassurance copy under the actions: the landing stays to two buttons.
    await expect(page.getByText(passkeyNote)).toHaveCount(0)

    const operator = page.getByRole('link', { name: 'Operator sign in', exact: true })
    await expect(signin.locator('.signin-foot')).toHaveText('Operator sign in')
    await expect(operator).toHaveAttribute('href', '/admin')
    await expect(signin.getByRole('link', { name: 'Lost your passkey?' })).toHaveAttribute(
      'href', '/recover',
    )
    await expect(page.getByRole('link')).toHaveCount(2)

    // The showcase is one heading; the drawn scene and the statement excerpt are decoration.
    const showcase = page.getByRole('region', { name: /^Dollars in\.\s*demoUSD out\.$/ })
    await expect(showcase).toBeVisible()
    await expect(showcase.locator('.landing-art')).toHaveAttribute('aria-hidden', 'true')
    await expect(showcase.locator('.landing-art svg')).toBeVisible()
    await expect(showcase.locator('.statement')).toHaveAttribute('aria-hidden', 'true')
    await expect(showcase.locator('.statement-row > :first-child')).toHaveText([
      'Statement',
      'Deposit',
      'Sent to 0x8a3f…2b3c',
      'Redeemed',
      'Balance',
    ])
    await expect(page.getByRole('heading')).toHaveText([
      'Your demoUSD wallet.',
      /^Dollars in\.\s*demoUSD out\.$/,
    ])
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1)

    // Signed out means no wallet surface at all.
    await expectNoWallet(wallet)
  })

  test('signed out on a wallet path the tab names the product; signed in, it opens', async ({
    wallet,
    page,
  }) => {
    await wallet.open('signed-out', { path: '/activity' })
    await expect(page).toHaveTitle('demoUSD')
    await expectLanding(wallet)
    await expectNoWallet(wallet)
    await expect(page).toHaveURL(/\/activity$/)

    // The address is kept: once the session exists, the wallet opens on the view it names.
    await wallet.control('session')
    await wallet.reload()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Activity')
    await expect(page).toHaveTitle('Activity – demoUSD')
  })

  test('signed out on a payment link, the tab says Pay and the landing says why', async ({
    wallet,
    page,
  }) => {
    await wallet.open('signed-out', { path: '/pay/previewPaymentLink0000' })
    await expect(page).toHaveTitle('Pay – demoUSD')
    await expectLanding(wallet, 'Sign in or create a wallet to pay this request.')
    await expectNoWallet(wallet)
  })

  test('no product copy still uses the old lower-case name', async ({ wallet, page }) => {
    await wallet.open('signed-out')
    await expect(page.locator('body')).not.toContainText(/demousd/)
  })
})

test.describe('passkey prompts', () => {
  for (const [name, flow] of [
    ['Sign in with passkey', 'get'],
    ['Create a wallet', 'create'],
  ] as const) {
    test(`${name}: a cancelled prompt explains that nothing happened and stays signed out`, async ({
      wallet,
      page,
    }) => {
      await wallet.open('signed-out')
      const challenges = track(page, '/api/identity/challenge')
      const sessions = track(page, '/api/identity/session', 'POST')
      const prompts = await countPrompts(page)
      await wallet.button(name).click()
      await expectLanding(wallet, cancelled)

      // The diagnostics note sits inline, beside the sign-in actions.
      await expect(page.locator('#wallet-support-slot > #wallet-support-status')).toHaveText(
        deviceRefused,
      )
      await expect(support(page)).toHaveAttribute('role', 'status')
      expect(await prompts()).toEqual([flow])

      // Sign in fetched a challenge before the prompt; create stops at the credential prompt.
      expect(challenges).toHaveLength(flow === 'get' ? 1 : 0)
      expect(sessions).toHaveLength(0)
      expect(await stored(page, firstUse)).toBeNull()
      expect(await stored(page, lastPasskey)).toBeNull()
      expect((await wallet.state()).signedIn).toBe(false)
      await expectNoWallet(wallet)

      // The next attempt starts with a clear status and reports again.
      await page.evaluate(() => {
        const w = window as unknown as { prompts: string[] }
        w.prompts.length = 0
      })
      await wallet.button(name).click()
      await expect(note(page)).toHaveText(cancelled)
      await expect(support(page)).toHaveCount(1)
      await expect(support(page)).toHaveText(deviceRefused)
      expect(await prompts()).toEqual([flow])
    })

    test(`${name}: a prompt that never settles disables both actions and is sent once`, async ({
      wallet,
      page,
    }) => {
      await wallet.open('signed-out', { passkeys: 'pending' })
      const challenges = track(page, '/api/identity/challenge')
      const prompts = await countPrompts(page)
      await wallet.button(name).dblclick()
      await expect(wallet.button('Sign in with passkey')).toBeDisabled()
      await expect(wallet.button('Create a wallet')).toBeDisabled()
      await expect(note(page)).toHaveText('')
      await expect(support(page)).toHaveCount(0)
      await expect.poll(prompts).toEqual([flow])

      // Busy actions stay focusable (aria-disabled), but neither can start a second ceremony
      // by keyboard or click while the first is open.
      for (const other of ['Sign in with passkey', 'Create a wallet']) {
        await wallet.button(other).focus()
        await expect(wallet.button(other)).toBeFocused()
        await expect(wallet.button(other)).toHaveAttribute('aria-disabled', 'true')
        await page.keyboard.press('Enter')
        await page.keyboard.press('Space')
        await wallet.button(other).dispatchEvent('click')
      }

      expect(await prompts()).toEqual([flow])
      expect(challenges).toHaveLength(flow === 'get' ? 1 : 0)
      await expect(wallet.button('Sign in with passkey')).toBeDisabled()
      await expect(wallet.button('Create a wallet')).toBeDisabled()
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your demoUSD wallet.')
    })
  }

  test('an unsupported browser disables both actions and says why', async ({ wallet, page }) => {
    await wallet.open('signed-out', { passkeys: 'unsupported' })
    await expect(wallet.button('Sign in with passkey')).toBeDisabled()
    await expect(wallet.button('Create a wallet')).toBeDisabled()
    await expect(page.getByRole('alert')).toHaveText(unsupported)
    await expect(page.locator('.signin-body').getByRole('alert')).toHaveCount(1)
    await expect(page.getByText(passkeyNote)).toHaveCount(0)
    await expect(note(page)).toHaveText('')
  })

  test('a failed sign-in challenge (503) says to check the connection and re-enables', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await wallet.open('signed-out')
    await page.route('**/api/identity/challenge', (route) => route.fulfill({ status: 503 }))
    const prompts = await countPrompts(page)
    await wallet.button('Sign in with passkey').click()
    await expectLanding(wallet, verifyFailed)

    // A server refusal is not a device refusal: no diagnostics note.
    await expect(support(page)).toHaveCount(0)
    expect(await prompts()).toEqual([])
  })
})

test.describe('WebAuthn', { tag: '@webauthn' }, () => {
  test('Sign in with passkey verifies the fixed passkey and opens its wallet', async ({
    wallet,
    page,
  }) => {
    await wallet.open('signed-out', { passkeys: 'virtual' })
    await virtualAuthenticator(page)
    const sessions = track(page, '/api/identity/session', 'POST')
    await wallet.button('Sign in with passkey').click()
    await wallet.ready('snapshot')
    await expectWallet(wallet, fixedWallet, '42.5')
    await expect(page.locator('main > p.notice')).toHaveText(['', ''])

    // A returning user proves the credential; the binding is not re-sent.
    expect(sessions).toHaveLength(1)
    const body = sessions[0]!.postDataJSON() as Record<string, unknown>
    expect((body.assertion as { id: string }).id).toBe('AA')
    expect(body.publicKey).toBeUndefined()
    expect(body.address).toBeUndefined()
    expect(await storedIdentity(page)).toEqual({
      id: 'AA',
      publicKey: expect.stringMatching(/^0x[\da-f]{128}$/),
      rpId: 'localhost',
      address: fixedWallet,
    })
    expect((await wallet.state()).signedIn).toBe(true)
  })

  test('Create a wallet registers a passkey and shows a dismissible signup reminder', async ({
    wallet,
    page,
  }) => {
    await wallet.open('signed-out', { passkeys: 'virtual' })
    const authenticator = await virtualAuthenticator(page, false)
    const sessions = track(page, '/api/identity/session', 'POST')
    await wallet.button('Create a wallet').click()
    await wallet.ready('snapshot')

    const [credential, ...others] = await authenticator.credentials()
    expect(others).toEqual([])
    const saved = await storedIdentity(page)
    expect(saved?.id).toBe(Buffer.from(credential!.credentialId, 'base64').toString('base64url'))
    expect(saved?.address).toMatch(address)
    expect(saved?.address).not.toBe(fixedWallet)
    const owner = saved!.address
    expect((await wallet.state()).wallet).toBe(owner)
    await expectWallet(wallet, owner, '0')
    await expect(page.getByText('Your wallet is empty.', { exact: true })).toBeVisible()
    await expect(wallet.button('Make a deposit')).toBeEnabled()

    const prompt = page.getByText('Keep your passkey available.', { exact: false })
    await expect(prompt).toBeVisible()
    await wallet.button('Dismiss recovery reminder').click()
    await expect(prompt).toHaveCount(0)
    await expect(wallet.button('Make a deposit')).toBeEnabled()

    // A new wallet can only deposit; Send says why under its disabled submit.
    await expect(page.locator('.form-blocked')).toHaveCount(0)
    await wallet.go('Send')
    await expect(wallet.button('Prepare for review')).toBeDisabled()
    await expect(page.locator('.form-blocked > span')).toHaveText(
      'You need a finalized balance to send or redeem.',
    )

    // First use sends the new binding once and clears the pending registration.
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.postDataJSON()).toMatchObject({
      publicKey: saved!.publicKey,
      address: owner,
    })
    expect(await stored(page, firstUse)).toBeNull()
  })

  test('a registration interrupted after the passkey exists finishes with Sign in', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await wallet.open('signed-out', { passkeys: 'virtual' })
    await virtualAuthenticator(page, false)
    await page.route(
      '**/api/identity/session',
      (route) =>
        route.request().method() === 'POST' ? route.fulfill({ status: 503 }) : route.fallback(),
      { times: 1 },
    )
    await wallet.button('Create a wallet').click()
    await expectLanding(wallet, setupFailed)
    await expect(support(page)).toHaveCount(0)
    const pending = JSON.parse((await stored(page, firstUse)) ?? 'null') as { address: string }
    expect(pending.address).toMatch(address)

    // A second Create finishes first use with the passkey that already exists, not a new one.
    await wallet.button('Create a wallet').click()
    await wallet.ready('snapshot')
    await expectWallet(wallet, pending.address, '0')
    expect(await stored(page, firstUse)).toBeNull()
  })

  test('a first-use passkey that is gone no longer blocks Create a wallet', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await wallet.open('signed-out', { passkeys: 'virtual' })
    const device = await virtualAuthenticator(page, false)
    await page.route(
      '**/api/identity/session',
      (route) =>
        route.request().method() === 'POST' ? route.fulfill({ status: 503 }) : route.fallback(),
      { times: 1 },
    )
    await wallet.button('Create a wallet').click()
    await expectLanding(wallet, setupFailed)
    expect(await stored(page, firstUse)).not.toBeNull()

    // The person deletes that passkey. Create asks for it once, is refused, and forgets it.
    await device.clear()
    await wallet.button('Create a wallet').click()
    await expectLanding(wallet, cancelled)
    expect(await stored(page, firstUse)).toBeNull()

    // The next Create starts over with a fresh passkey and opens its wallet.
    await wallet.button('Create a wallet').click()
    await wallet.ready('snapshot')
    expect(await device.credentials()).toHaveLength(1)
    expect(await stored(page, firstUse)).toBeNull()
  })

  test('a device with no passkey for this site cancels sign in', async ({ wallet, page }) => {
    await wallet.open('signed-out', { passkeys: 'virtual' })
    await virtualAuthenticator(page, false)
    await wallet.button('Sign in with passkey').click()
    await expectLanding(wallet, cancelled)
    await expect(support(page)).toHaveText(deviceRefused)
  })

  test('a passkey this wallet service does not know is refused', async ({ wallet, page }) => {
    await wallet.open('signed-out', { passkeys: 'virtual' })
    await virtualAuthenticator(page, false)
    await wallet.button('Create a wallet').click()
    await wallet.ready('snapshot')
    await signOut(wallet)
    await expectLanding(wallet)

    // A fresh world knows only the fixed passkey; the authenticator holds only the new one.
    await wallet.open('signed-out', { passkeys: 'virtual' })
    await wallet.button('Sign in with passkey').click()
    await expectLanding(wallet, verifyFailed)
    await expect(support(page)).toHaveCount(0)
    expect((await wallet.state()).signedIn).toBe(false)
  })

  test('Sign in works again after signing out', async ({ wallet, page }) => {
    await wallet.open('funded', { passkeys: 'virtual' })
    await virtualAuthenticator(page)
    await signOut(wallet)
    await expectLanding(wallet)
    await expectNoWallet(wallet)
    await wallet.button('Sign in with passkey').click()
    await wallet.ready('snapshot')
    await expectWallet(wallet, fixedWallet, '42.5')
  })

  test('after server-side expiry, Sign in resumes the saved instruction in place', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review', { passkeys: 'virtual' })
    await virtualAuthenticator(page)
    const id = (await page.locator('.operation > p.mono').innerText()).trim()
    await wallet.control('expire')
    await wallet.checkStatus()
    await expectLanding(wallet, expired)
    await wallet.button('Sign in with passkey').click()
    await expect(page.locator('.operation > p.mono')).toHaveText(id)
    await expect(wallet.review).toBeVisible()
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(page.locator('main > p.notice')).toHaveText(['', ''])
  })
})

test.describe('sign out', () => {
  test('Sign out ends the session, leaves no wallet behind and survives a reload', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/send' })
    await expect(page).toHaveTitle('Send – demoUSD')
    const logouts = track(page, '/api/identity/logout')
    await signOut(wallet)
    await expectLanding(wallet)
    await expectNoWallet(wallet)

    // The tab no longer names a wallet view.
    await expect(page).toHaveTitle('demoUSD')

    expect(logouts).toHaveLength(1)
    expect(logouts[0]!.method()).toBe('POST')
    expect(await logouts[0]!.headerValue('x-expected-wallet')).toBe(fixedWallet)
    expect((await wallet.state()).signedIn).toBe(false)

    await wallet.reload('landing')
    await expectLanding(wallet)
    await expectNoWallet(wallet)

    // The landing is live again: a (cancelled) sign in reaches the passkey prompt.
    await wallet.button('Sign in with passkey').click()
    await expectLanding(wallet, cancelled)
  })

  test('Sign out is unavailable while the request is in flight', async ({ wallet, page }) => {
    await wallet.open('funded')
    const logout = await hold(page, '**/api/identity/logout', 'POST')
    await signOut(wallet)
    await logout.reached

    // On phones choosing Sign out closes the menu; reopen it to look at the button.
    await wallet.openMenu()
    await expect(wallet.button('Sign out')).toBeDisabled()
    await expect(wallet.button('Sign out')).toHaveAttribute('aria-disabled', 'true')
    await expect(page.locator('p.address')).toHaveText(fixedWallet)
    logout.release()
    await expectLanding(wallet)
    await expectNoWallet(wallet)
  })

  test('a failed sign out (503) keeps the wallet open with an error note', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    await wallet.open('funded')
    await page.route('**/api/identity/logout', (route) => route.fulfill({ status: 503 }))
    await signOut(wallet)

    // The app's own note follows the wallet's status line inside main (shown as a toast).
    await expect(page.locator('main > p.notice').nth(1)).toHaveText(signOutFailed)
    await expect(page.locator('main > p.notice').nth(1)).toBeVisible()
    await expect(page.locator('main > p.notice').first()).toHaveText('')
    await expect(signOutButton(page)).toBeEnabled()
    await expectWallet(wallet, fixedWallet, '42.5')
    await wallet.openMenu()
    await expect(wallet.nav).toBeVisible()
    expect((await wallet.state()).signedIn).toBe(true)

    await page.unroute('**/api/identity/logout')
    await signOut(wallet)
    await expectLanding(wallet)
    await expectNoWallet(wallet)
  })
})

test.describe('session expiry', () => {
  test('expiry shows the landing note; the saved instruction resumes after sign in', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review')
    const id = (await page.locator('.operation > p.mono').innerText()).trim()
    await wallet.control('expire')
    await wallet.checkStatus()
    await expectLanding(wallet, expired)
    await expectNoWallet(wallet)
    await expect(page.getByRole('main').getByRole('status')).toHaveCount(1)

    await wallet.control('session')
    await wallet.reload()
    await expect(page.locator('.operation > p.mono')).toHaveText(id)
    await expect(page.locator('.operation .operation-title')).toHaveText('Transfer 5 demoUSD')
    await expect(wallet.review).toBeVisible()
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    await expect(page.getByText(expired)).toHaveCount(0)
  })
})

test.describe('signing change', () => {
  // Recovery setup finalizing gives the same passkey a new signing mode (primitive -> enrolled).
  // That is the same identity with new authority, not an expiry: the wallet re-reads its session
  // and stays open, with whatever it shows (recovery codes, a draft) intact.
  test('a new signing mode for the same passkey keeps the wallet and its draft open', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const sessions = track(page, '/api/identity/session', 'GET')
    const enrolled = {
      version: 1,
      wallet: fixedWallet,
      signer: fixedWallet,
      phase: 'enrolled',
      config: AccountConfig.toRpc(
        enrollment({
          a: fixedWallet as Address,
          h: '0x1111111111111111111111111111111111111111',
          c: '0x2222222222222222222222222222222222222222',
        }).config,
      ),
    }
    const withSigning = async (route: Route) => {
      const response = await route.fetch()

      if (!response.ok()) return route.fulfill({ response })

      return route.fulfill({ response, json: { ...(await response.json()), signing: enrolled } })
    }

    await wallet.go('Send')
    const send = page.getByRole('region', { name: 'Send demoUSD', exact: true })
    await send.getByLabel('Amount in demoUSD', { exact: true }).fill('12.34')
    const before = sessions.length

    // The server now reports the enrolled mode for this session and its wallet reads.
    await page.route('**/api/identity/session', withSigning)
    await page.route('**/api/wallet', withSigning)
    await wallet.checkStatus()
    await expect.poll(() => sessions.length).toBeGreaterThan(before)

    await expect(send.getByLabel('Amount in demoUSD', { exact: true })).toHaveValue('12.34')
    await expect(page.getByText(expired)).toHaveCount(0)
    await expect(wallet.button('Create a wallet')).toHaveCount(0)
  })

  // TLA-03 / TLA-12: a transient 503 or network drop while refreshing signing mode must never
  // unmount the wallet (which would wipe one-time recovery codes or open drafts) and must keep
  // PaymentSession alive so the next poll retries and finishes the upgrade.
  test('transient 503 and network failure during signing-mode refresh preserve state and retry', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503|Failed to load resource|ERR_FAILED/)
    await wallet.open('funded')
    const enrolled = {
      version: 1,
      wallet: fixedWallet,
      signer: fixedWallet,
      phase: 'enrolled',
      config: AccountConfig.toRpc(
        enrollment({
          a: fixedWallet as Address,
          h: '0x1111111111111111111111111111111111111111',
          c: '0x2222222222222222222222222222222222222222',
        }).config,
      ),
    }

    await wallet.go('Send')
    const send = page.getByRole('region', { name: 'Send demoUSD', exact: true })
    await send.getByLabel('Amount in demoUSD', { exact: true }).fill('12.34')

    let sessionRefreshes = 0
    await page.route('**/api/identity/session', async (route) => {
      if (route.request().method() !== 'GET') return route.continue()

      sessionRefreshes++

      if (sessionRefreshes === 1)
        return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable.' } })

      if (sessionRefreshes === 2) return route.abort('failed')

      const response = await route.fetch()
      return route.fulfill({ response, json: { ...(await response.json()), signing: enrolled } })
    })
    await page.route('**/api/wallet', async (route) => {
      const response = await route.fetch()

      if (!response.ok()) return route.fulfill({ response })

      return route.fulfill({ response, json: { ...(await response.json()), signing: enrolled } })
    })

    // First refresh hits 503: wallet stays mounted, draft intact.
    await wallet.checkStatus()
    await expect.poll(() => sessionRefreshes).toBe(1)
    await expect(send.getByLabel('Amount in demoUSD', { exact: true })).toHaveValue('12.34')
    await expect(page.getByText(expired)).toHaveCount(0)
    await expect(wallet.button('Create a wallet')).toHaveCount(0)

    // Second refresh hits network abort: PaymentSession stayed alive and retried; draft still intact.
    await wallet.checkStatus()
    await expect.poll(() => sessionRefreshes).toBe(2)
    await expect(send.getByLabel('Amount in demoUSD', { exact: true })).toHaveValue('12.34')
    await expect(page.getByText(expired)).toHaveCount(0)
    await expect(wallet.button('Create a wallet')).toHaveCount(0)

    // Third refresh succeeds: signing mode updates in place and subsequent polls no longer re-read.
    await wallet.checkStatus()
    await expect.poll(() => sessionRefreshes).toBe(3)
    await expect(send.getByLabel('Amount in demoUSD', { exact: true })).toHaveValue('12.34')
    await expect(page.getByText(expired)).toHaveCount(0)
    await expect(wallet.button('Create a wallet')).toHaveCount(0)

    await wallet.checkStatus()
    expect(sessionRefreshes).toBe(3)
  })

  for (const status of [401, 403] as const) {
    test(`explicit ${status} during signing-mode refresh signs out to landing`, async ({
      wallet,
      page,
    }) => {
      wallet.allowConsole(new RegExp(`status of ${status}|Failed to load resource`))
      await wallet.open('funded')
      const enrolled = {
        version: 1,
        wallet: fixedWallet,
        signer: fixedWallet,
        phase: 'enrolled',
        config: AccountConfig.toRpc(
          enrollment({
            a: fixedWallet as Address,
            h: '0x1111111111111111111111111111111111111111',
            c: '0x2222222222222222222222222222222222222222',
          }).config,
        ),
      }
      await page.route('**/api/identity/session', async (route) => {
        if (route.request().method() !== 'GET') return route.continue()

        return route.fulfill({ status, json: { error: 'Session invalidated.' } })
      })
      await page.route('**/api/wallet', async (route) => {
        const response = await route.fetch()

        if (!response.ok()) return route.fulfill({ response })

        return route.fulfill({ response, json: { ...(await response.json()), signing: enrolled } })
      })

      await wallet.checkStatus()
      await expect(wallet.button('Create a wallet')).toBeVisible()
      await expect(page.getByText(expired)).toBeVisible()
    })
  }
})

test.describe('deployment pin', () => {
  for (const [label, wrong] of [
    ['names a different token', 'token'],
    ['is unavailable (503)', 'status'],
  ] as const) {
    test(`a deployment that ${label} opens the wallet with payments disabled`, async ({
      wallet,
      page,
    }) => {
      wallet.allowConsole(/status of 503/)
      await page.route('**/api/deployment', async (route) => {
        if (wrong === 'status') return route.fulfill({ status: 503 })

        const response = await route.fetch()
        const json = (await response.json()) as Record<string, unknown>
        await route.fulfill({
          response,
          json: { ...json, token: '0x2000000000000000000000000000000000000009' },
        })
      })
      const reads = track(page, '/api/wallet')
      await wallet.open('funded', { ready: 'shell' })

      const title = page.getByRole('heading', { level: 1 })
      await expect(title).toHaveText('Overview')
      await expect(
        page.getByRole('heading', { name: 'Wallet connected.', exact: true }),
      ).toBeVisible()
      await expect(page.locator('main .card .mono')).toHaveText(fixedWallet)
      await expect(page.getByText(disabledCopy, { exact: true })).toBeVisible()
      await expect(page.getByText('Tempo testnet · simulated USD')).toHaveCount(0)

      // The wallet navigation stays, with Overview current, but nothing could start, sign or
      // poll a payment.
      await wallet.openMenu()
      await expect(wallet.nav.getByRole('link', { name: 'Overview' })).toHaveAttribute('href', '/')
      await expect(current(page)).toHaveText(['Overview'])
      await expect(wallet.nav.getByRole('button')).toHaveCount(0)
      await expectNoPayments(page)
      await expect(signOutButton(page)).toBeEnabled()

      // Following any link it offers keeps the payments-disabled page and never reads the
      // wallet. No dead links: the current item and the title name where the user is.
      await expect(wallet.nav.getByRole('link')).toHaveText(Object.keys(paths))

      for (const name of Object.keys(paths)) {
        await wallet.go(name)
        await expect(page).toHaveURL((url) => url.pathname === paths[name])
        await expectNoPayments(page)
        await expect
          .soft(current(page), `${name} is current at ${paths[name]}`)
          .toHaveText([name], { timeout: 1000 })
        await expect.soft(title, `the title at ${paths[name]}`).toHaveText(
          name === 'Profile' ? 'Profile and security' : name,
          { timeout: 1000 },
        )

        if (name === 'Profile') {
          await expect(title).toBeFocused()
          await expect(page.getByText('Recovery enrollment is not available yet.')).toBeVisible()
          await expect(page.getByLabel('Recovery email')).toHaveCount(0)
        }
      }

      expect(reads).toHaveLength(0)

      // Sign out still works from the degraded shell.
      await signOut(wallet)
      await expectLanding(wallet)
    })
  }

  test('a mismatched deployment does not change the signed-out landing', async ({
    wallet,
    page,
  }) => {
    await page.route('**/api/deployment', async (route) => {
      const response = await route.fetch()
      const json = (await response.json()) as Record<string, unknown>
      await route.fulfill({ response, json: { ...json, token: json.controller } })
    })
    await wallet.open('signed-out')
    await expectLanding(wallet)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
})

test('a signed-in wallet user cannot read the private operator API', async ({ wallet, page }) => {
  await wallet.open('funded')
  await page.goto(new URL('/operator', page.url()).toString())
  await expect(page).toHaveURL(/\/$/)
  await wallet.ready('snapshot')
  const admin = await page.request.get(new URL('/api/admin/backing', page.url()).toString())
  expect(admin.status()).toBe(401)
})

// F-01 + F-07: a non-platform (USB / cross-platform) replacement passkey B completes promotion-B
// and promotion-H within 30s client clock skew; validAfter > 30s ahead is refused.
test.describe('recovery promotion @webauthn', () => {
  const tip20Token = getAddress('0x20c0000000000000000000000000000000000001')
  const promoManifest = deployment({ ...pin, token: tip20Token })
  const operationCode = `0x${'ab'.repeat(32)}` as Hex
  const promotionId = '11111111-2222-4333-8444-555555555555'
  const originalTxHash = `0x${'cd'.repeat(32)}` as Hex
  const intentNonce = `0x${'ef'.repeat(32)}` as Hex
  const walletAddr = getAddress('0x4444444444444444444444444444444444444444')
  const cosignerAddr = getAddress('0x5555555555555555555555555555555555555555')

  function webauthnKey(id: string, privHex: Hex) {
    const publicKey = PublicKey.toHex(P256.getPublicKey({ privateKey: privHex }), {
      includePrefix: false,
    })
    const addr = getAddress(Account.fromWebAuthnP256({ id, publicKey }).address)
    return { id, privateKey: privHex, publicKey, address: addr }
  }

  const keyB = webauthnKey(
    Buffer.from('usb-replace-keyB').toString('base64url'),
    `0x${'22'.repeat(32)}`,
  )
  const keyH = webauthnKey(
    Buffer.from('usb-backup-keyH1').toString('base64url'),
    `0x${'33'.repeat(32)}`,
  )

  async function attachUsbCredential(cdp: CDPSession, key: ReturnType<typeof webauthnKey>) {
    const bytes = Buffer.from(hexToBytes(key.publicKey))
    const privBytes = Buffer.from(hexToBytes(key.privateKey))
    const privateKey = createPrivateKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: bytes.subarray(0, 32).toString('base64url'),
        y: bytes.subarray(32).toString('base64url'),
        d: privBytes.toString('base64url'),
      },
    })
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'usb',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: Buffer.from(key.id, 'base64url').toString('base64'),
        rpId: 'localhost',
        isResidentCredential: true,
        userHandle: Buffer.from(key.id, 'base64url').toString('base64'),
        privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        signCount: 1,
      },
    })
    return authenticatorId
  }

  function buildPromotionPayload(nowSec: number, skewSec: number) {
    const recoveryPeriodSeconds = 604_800
    const quoteSeconds = 120
    const originalValidAfter = nowSec - recoveryPeriodSeconds - 300
    const replacementWindow = {
      recoveryPeriodSeconds,
      validAfter: originalValidAfter,
      validBefore: originalValidAfter + quoteSeconds,
    }
    const expiry = BigInt(limitedExpiry(replacementWindow))
    const finalizedAt = BigInt(originalValidAfter + 10)
    const validAfter = nowSec + skewSec
    const validBefore = validAfter + quoteSeconds
    const fee = {
      feeToken: promoManifest.token as Address,
      gas: 1_000_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 100_000_000n,
    }
    const plan = preparePromotion({
      owners: { a: walletAddr, h: keyH.address, c: cosignerAddr },
      grant: { b: keyB.address, token: promoManifest.token as Address, capUnits: 10_000_000n },
      original: { transactionHash: originalTxHash, epoch: 1, finalizedAt, expiry },
      replacementWindow,
      currentEpoch: 1,
      intentNonce,
      window: { validAfter, validBefore },
      fee,
    })
    return {
      expiresMs: Number(expiry) * 1000,
      review: {
        id: promotionId,
        wallet: walletAddr,
        token: promoManifest.token,
        sponsor: promoManifest.sponsor,
        cosigner: cosignerAddr,
        b: { id: keyB.id, publicKey: keyB.publicKey, address: keyB.address },
        h: { id: keyH.id, publicKey: keyH.publicKey, address: keyH.address },
        epoch: 1,
        recoveryPeriodSeconds,
        originalValidAfter,
        originalFinalizedAt: String(finalizedAt),
        originalTransactionHash: originalTxHash,
        limitedExpiry: String(expiry),
        limitedCapUnits: '10000000',
        intentNonce,
        validAfter,
        validBefore,
        fee: {
          gas: String(fee.gas),
          maxFeePerGas: String(fee.maxFeePerGas),
          maxPriorityFeePerGas: String(fee.maxPriorityFeePerGas),
        },
        currentConfig: AccountConfig.getCommitment(plan.currentConfig),
        nextConfig: AccountConfig.getCommitment(plan.nextConfig),
        digest: plan.digest,
        possession: plan.possession,
        unsignedTransaction: TxEnvelopeTempo.serialize(plan.transaction),
      },
    }
  }

  test('non-platform USB replacement key B completes promotion within 30s clock skew', async ({
    wallet,
    page,
  }) => {
    const nowSec = Math.floor(EPOCH / 1000)
    const { expiresMs, review } = buildPromotionPayload(nowSec, 15)
    type Submitted = { operation?: string; id?: string; b?: string; h?: string }
    const submitted: Submitted[] = []

    await page.addInitScript(
      ({ op, addr }) => {
        localStorage.setItem(
          'demousd.recovery.v1:signed-out',
          JSON.stringify({ operation: op, action: 'replace', wallet: addr }),
        )
      },
      { op: operationCode, addr: walletAddr },
    )
    await page.route('**/assets/*.js', async (route) => {
      const response = await route.fetch()
      return route.fulfill({
        response,
        body: (await response.text()).replaceAll(pin.token, tip20Token),
      })
    })
    await page.route('**/api/deployment', (route) =>
      route.fulfill({ status: 200, json: { ...pin, token: tip20Token } }),
    )
    await page.route('**/api/recovery/*', async (route) => {
      const endpoint = new URL(route.request().url()).pathname.split('/').pop()

      if (endpoint === 'status')
        return route.fulfill({ status: 200, json: { phase: 'expired', expiresMs } })

      if (endpoint === 'promotion-status')
        return route.fulfill({ status: 200, json: { phase: 'none' } })

      if (endpoint === 'promotion-open') return route.fulfill({ status: 200, json: review })

      if (endpoint === 'promotion-approve') {
        submitted.push(route.request().postDataJSON() as Submitted)
        return route.fulfill({ status: 200, json: { phase: 'pending', id: promotionId } })
      }

      return route.fulfill({ status: 404, json: { error: 'Unexpected route' } })
    })

    await wallet.open('signed-out', {
      path: '/recover',
      passkeys: 'virtual',
      epoch: EPOCH,
      ready: 'none',
    })
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    const authB = await attachUsbCredential(cdp, keyB)

    await page.getByRole('button', { name: 'Check full access status', exact: true }).click()
    await page.getByRole('button', { name: 'Request full access', exact: true }).click()
    await page.getByRole('button', { name: 'Verify replacement passkey', exact: true }).click()
    await expect(
      page.getByText('Replacement passkey confirmed. Now approve with your backup key.', {
        exact: true,
      }),
    ).toBeVisible()

    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: authB })
    await attachUsbCredential(cdp, keyH)
    await page.getByRole('button', { name: 'Approve with backup key', exact: true }).click()
    await expect(
      page.getByText('Submitted, not final yet. Check again in a minute. Do not approve again.', {
        exact: true,
      }),
    ).toBeVisible()

    expect(submitted).toHaveLength(1)
    expect(submitted[0]?.operation).toBe(operationCode)
    expect(submitted[0]?.id).toBe(promotionId)
    expect(submitted[0]?.b).toMatch(/^0x[\da-f]+$/i)
    expect(submitted[0]?.h).toMatch(/^0x[\da-f]+$/i)
  })

  test('promotion review with validAfter 35s ahead of browser clock is refused', async ({
    wallet,
    page,
  }) => {
    const nowSec = Math.floor(EPOCH / 1000)
    const { expiresMs, review } = buildPromotionPayload(nowSec, 35)

    await page.addInitScript(
      ({ op, addr }) => {
        localStorage.setItem(
          'demousd.recovery.v1:signed-out',
          JSON.stringify({ operation: op, action: 'replace', wallet: addr }),
        )
      },
      { op: operationCode, addr: walletAddr },
    )
    await page.route('**/assets/*.js', async (route) => {
      const response = await route.fetch()
      return route.fulfill({
        response,
        body: (await response.text()).replaceAll(pin.token, tip20Token),
      })
    })
    await page.route('**/api/deployment', (route) =>
      route.fulfill({ status: 200, json: { ...pin, token: tip20Token } }),
    )
    await page.route('**/api/recovery/*', async (route) => {
      const endpoint = new URL(route.request().url()).pathname.split('/').pop()

      if (endpoint === 'status')
        return route.fulfill({ status: 200, json: { phase: 'expired', expiresMs } })

      if (endpoint === 'promotion-status')
        return route.fulfill({ status: 200, json: { phase: 'none' } })

      if (endpoint === 'promotion-open') return route.fulfill({ status: 200, json: review })

      return route.fulfill({ status: 404, json: { error: 'Unexpected route' } })
    })

    await wallet.open('signed-out', {
      path: '/recover',
      passkeys: 'virtual',
      epoch: EPOCH,
      ready: 'none',
    })
    await page.getByRole('button', { name: 'Check full access status', exact: true }).click()
    await page.getByRole('button', { name: 'Request full access', exact: true }).click()
    await expect(
      page.getByText(
        'No valid full access review. It opens only after limited access expires ' +
          'and the recovery wait ends. Nothing was signed.',
        { exact: true },
      ),
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Verify replacement passkey', exact: true }),
    ).toHaveCount(0)
  })
})
