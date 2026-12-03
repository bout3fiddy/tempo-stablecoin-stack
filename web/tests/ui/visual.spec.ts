// Pixel baselines for every wallet screen state (@visual: chromium, phone-chromium, tablet and
// laptop). wallet.open(…, { epoch: EPOCH }) fixes the mock world and the browser clock, so ids,
// blocks, quote expiry and "Valid until" render identically on every run; nothing is masked.
// Refresh with --update-snapshots after a reviewed product change, then look at every image.
import { EPOCH, expect, paymentPanelScreens, test, type Scenario, type Wallet } from './fixtures'

// Screen states --------------------------------------------------------------------------------
// The same table lives in a11y.spec.ts and visual.spec.ts (Playwright forbids spec files importing
// each other); keep the three in step.

type Open = (wallet: Wallet, epoch?: number) => Promise<void>

const scenarios: Scenario[] = [
  'signed-out',
  'new-wallet',
  'funded',
  'long-history',
  'deposit-pending',
  'deposit-receipt',
  'send-review',
  'send-hold',
  'send-handed-off',
  'send-submitted',
  'send-receipt',
  'send-failed',
  'uncertain',
  'redeem-review',
  'redeem-payout-pending',
  'redeem-paid',
  'redeem-expired',
]

const heading = (w: Wallet, name: string) => w.page.getByRole('heading', { name, exact: true })
const notice = (w: Wallet) => w.page.locator('main > p.notice').first()

async function openForm(w: Wallet, epoch: number | undefined, nav: string, title: string) {
  await w.open('funded', { epoch })
  await w.go(nav)
  await expect(heading(w, title)).toBeVisible()
}

async function rejectInput(w: Wallet, submit: string, error: RegExp, amount: string, to?: string) {
  await w.page.locator('#amount').fill(amount)

  if (to !== undefined) await w.page.locator('#target').fill(to)

  await w.button(submit).click()
  await expect(w.page.getByRole('alert')).toHaveText(error)
}

async function openDetails(w: Wallet, row: 'finalized' | 'failed') {
  await w.tab('Transaction history').click()
  const panel = w.page.getByRole('tabpanel')

  // The newest finalized request rides on its movement row, under its full ID.
  if (row === 'finalized') await panel.locator('.activity-id button').first().click()
  else
    await panel
      .locator('.activity-row', { hasText: 'Failed, not settled' })
      .getByRole('button')
      .click()

  await expect(w.details.locator('.badge')).toHaveText(
    row === 'finalized' ? 'Finalized' : 'Failed, not settled',
  )
}

// A finished payment shows only on its own view (Overview shows work in flight), so those
// scenarios open there.
const viewOf: Partial<Record<Scenario, string>> = {
  'deposit-receipt': '/deposit',
  'send-receipt': '/send',
  'send-failed': '/send',
  'redeem-paid': '/redeem',
  'redeem-expired': '/redeem',
}

const screens: Record<string, Open> = {
  ...paymentPanelScreens,
  ...Object.fromEntries(
    scenarios.map((s): [string, Open] => [
      s,
      async (w, epoch) => {
        await w.open(s, { epoch, path: viewOf[s] ?? '/' })

        if (viewOf[s]) await expect(w.button('Dismiss receipt')).toBeVisible()
      },
    ]),
  ),
  'landing-passkey-cancelled': async (w, epoch) => {
    await w.open('signed-out', { epoch })
    await w.button('Sign in with passkey').click()
    await expect(
      w.page.getByRole('status').filter({ hasText: 'Passkey request not completed.' }),
    ).toBeVisible()
  },
  'landing-unsupported-browser': async (w, epoch) => {
    await w.open('signed-out', { epoch, passkeys: 'unsupported' })
    await expect(w.page.getByRole('alert')).toBeVisible()
    await expect(w.button('Create a wallet')).toBeDisabled()
  },
  'landing-session-expired': async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.control('expire')
    await w.checkStatus()
    await w.ready('landing')
    await expect(
      w.page.getByRole('status').filter({ hasText: 'Session expired. Sign in with your passkey' }),
    ).toBeVisible()
  },
  splash: async (w, epoch) => {

    // The session check never answers, so the boot splash stays up.
    await w.page.route('**/api/identity/session', () => {})
    await w.open('funded', { epoch, ready: 'none' })
    await expect(w.page.locator('main.splash')).toContainText('Checking session…')
  },
  'deployment-mismatch': async (w, epoch) => {
    await w.page.route('**/api/deployment', async (route) => {
      const pin = (await (await route.fetch()).json()) as Record<string, unknown>
      await route.fulfill({ json: { ...pin, maxFeeUnits: '1' } })
    })
    await w.open('funded', { epoch, ready: 'shell' })
    await expect(heading(w, 'Wallet connected.')).toBeVisible()
  },
  'deposit-form': (w, epoch) => openForm(w, epoch, 'Deposit', 'Deposit USD'),
  'deposit-form-error': async (w, epoch) => {
    await openForm(w, epoch, 'Deposit', 'Deposit USD')
    await rejectInput(w, 'Confirm deposit', /\$100/, '250.00')
  },
  'send-form': (w, epoch) => openForm(w, epoch, 'Send', 'Send demoUSD'),
  'send-form-error': async (w, epoch) => {
    await openForm(w, epoch, 'Send', 'Send demoUSD')
    await rejectInput(w, 'Prepare for review', /address/, '1', '0x12')
  },
  'redeem-form': (w, epoch) => openForm(w, epoch, 'Redeem', 'Redeem to USD'),
  'redeem-form-error': async (w, epoch) => {
    await openForm(w, epoch, 'Redeem', 'Redeem to USD')
    await rejectInput(w, 'Prepare for review', /whole cents/, '3.001')
  },
  receive: async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.go('Receive')
    await expect(w.page.getByRole('heading', { level: 1 })).toHaveText('Receive')
  },
  activity: async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.go('Activity')
    await expect(w.page.getByRole('heading', { level: 1 })).toHaveText('Activity')
  },

  // Phones: the header menu open (navigation and account); desktop shows the same overview.
  'menu-open': async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.openMenu()
    await expect(w.nav).toBeVisible()
  },
  'pending-tab-empty': async (w, epoch) => {
    await w.open('funded', { epoch })
    await w.tab('Pending work').click()
    await expect(w.page.getByRole('tabpanel')).toContainText('No pending operations.')
  },
  'history-tab': async (w, epoch) => {
    await w.open('deposit-pending', { epoch })
    await w.tab('Transaction history').click()
    await expect(w.tab('Transaction history')).toHaveAttribute('aria-selected', 'true')
  },
  'details-finalized': async (w, epoch) => {
    await w.open('funded', { epoch })
    await openDetails(w, 'finalized')
  },
  'details-failed': async (w, epoch) => {
    await w.open('funded', { epoch })
    await openDetails(w, 'failed')
  },
  outage: async (w, epoch) => {
    await w.open('funded', { epoch })
    w.allowConsole(/status of 503/)
    await w.control('outage', { on: true })
    await w.checkStatus()
    await expect(notice(w)).toContainText('Wallet update unavailable.')
  },
  'sign-cancelled': async (w, epoch) => {
    await w.open('send-review', { epoch })
    await w.button('Sign with passkey').click()
    await expect(notice(w)).toContainText('Verification cancelled. No signature was submitted.')
  },

  // /redeem is the wallet's Redeem view: its own review, burn and a form blocked by other work.
  'redeem-view-review': async (w, epoch) => {
    await w.open('redeem-review', { epoch, path: '/redeem' })
    await expect(w.review).toBeVisible()
  },
  'redeem-view-payout-pending': async (w, epoch) => {
    await w.open('redeem-payout-pending', { epoch, path: '/redeem' })
    await expect(w.operation).toBeVisible()
  },
  'redeem-view-blocked': async (w, epoch) => {
    await w.open('send-review', { epoch, path: '/redeem' })
    await expect(w.page.locator('.form-blocked')).toContainText('Your transfer of')
  },
  'receive-link': async (w, epoch) => {
    await w.open('funded', { epoch, path: '/receive' })
    await w.page.getByLabel('Requested amount').fill('2.5')
    await w.button('Create payment link').click()
    await expect(heading(w, 'Payment link for 2.5 demoUSD')).toBeFocused()
  },
  'not-found': async (w, epoch) => {
    w.allowConsole(/404 \(Not Found\)/)
    await w.open('funded', { epoch, path: '/nowhere', ready: 'shell' })
    await expect(heading(w, 'This page doesn’t exist.')).toBeVisible()
  },
}

// Measure only once the transitions started by the last interaction (tab colours, hovers) end.
for (const [name, open] of Object.entries(screens))
  screens[name] = async (w, epoch) => {
    await open(w, epoch)
    await w.page.waitForFunction(() =>
      document
        .getAnimations()
        .every(
          (a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity,
        ),
    )
  }

// Baselines -------------------------------------------------------------------------------------

test.describe('every screen state', { tag: '@visual' }, () => {
  for (const [name, open] of Object.entries(screens))
    test(`${name}: full page matches its baseline`, async ({ wallet, page }) => {
      await open(wallet, EPOCH)

      // Sign-in controls do not wait for the panorama, but its pixels belong in the baseline.
      if (await page.locator('main.landing').count()) {
        await expect(page.locator('.landing-art svg')).toBeAttached()
      }

      // A full-page capture draws sticky headers where the current scroll leaves them; start
      // every capture from the top so they sit where a reader first sees them.
      await page.evaluate(() => window.scrollTo(0, 0))

      // A payment link's URL and QR code carry the page's origin, and the gate serves this suite
      // on a free port: mask them, or a baseline would match only the port it was recorded on.
      // The QR code's content is checked by decoding it (sim/payment-links/qr-reader.ts).
      const origin = [page.locator('.qr'), page.locator('.payment-link-url')]
      await expect(page).toHaveScreenshot(`${name}.png`, { fullPage: true, mask: origin })
    })
})
