// The DOM contract the browser evidence drivers rely on (web/design/AGENTS.md): exact button and
// link names, unique hooks and dt/dd values, exercised the same way tools/local-journey reads them.
import type { Locator } from '@playwright/test'
import { destinations, expect, fixedWallet, peers, test, textOf, type Wallet } from './fixtures'

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/
const address = /^0x[\da-fA-F]{40}$/
const bytes32 = /^0x[\da-f]{64}$/

// Same lookup as tools/local-journey/wallet.ts `value()`.
const value = async (root: Locator, label: string) =>
  (
    await root
      .getByText(label, { exact: true })
      .locator('xpath=ancestor-or-self::dt[1]/following-sibling::dd[1]')
      .innerText()
  ).trim()

/** Exactly one visible control (link for a destination, button otherwise) by each exact name. */
async function expectUnique(wallet: Wallet, names: string[]) {
  for (const name of names) await expect(wallet.button(name), name).toHaveCount(1)
}

test.describe('signed out', () => {
  test('offers exactly one sign-in and one create action, with a status inside main', async ({
    wallet,
    page,
  }) => {
    await wallet.open('signed-out')
    await expectUnique(wallet, ['Sign in with passkey', 'Create a wallet'])
    await expect(page.getByRole('main').getByRole('status')).toHaveCount(1)
    await expect(page.getByRole('tab')).toHaveCount(0)
    await expect(page.locator('p.address')).toHaveCount(0)
  })
})

test.describe('wallet overview', () => {
  test('new wallet: zero balance heading, one full address, unique actions', async ({
    wallet,
    page,
  }) => {
    await wallet.open('new-wallet')
    await expect(page.getByRole('heading', { name: '0 demoUSD', exact: true })).toBeVisible()
    await expect(page.locator('p.address')).toHaveText(fixedWallet)
    await expectUnique(wallet, ['Deposit', 'Send', 'Redeem', 'Check status'])
    await wallet.openMenu()
    await expectUnique(wallet, ['Sign out'])
    await expect(page.getByText(/Last confirmed at block \d+\./)).toHaveCount(1)
  })

  test('every destination is exactly one visible link to its own path', async ({ wallet }) => {
    const paths: Record<string, string> = {
      Overview: '/',
      Activity: '/activity',
      Profile: '/settings',
      Deposit: '/deposit',
      Send: '/send',
      Receive: '/receive',
      Redeem: '/redeem',
    }
    expect([...destinations].sort()).toEqual(Object.keys(paths).sort())

    // Activity has no quick actions, so the sidebar (or the open phone menu) holds the only copy.
    await wallet.open('funded', { path: '/activity' })
    await wallet.openMenu()

    for (const name of destinations) {
      await expect(wallet.button(name), name).toHaveCount(1)
      await expect(wallet.button(name), name).toHaveAttribute('href', paths[name]!)
      await expect(wallet.page.getByRole('button', { name, exact: true }), name).toHaveCount(0)
    }
  })

  test('funded wallet: balance heading uses formatted units', async ({ wallet, page }) => {
    await wallet.open('funded')
    await expect(page.getByRole('heading', { name: '42.5 demoUSD', exact: true })).toBeVisible()
  })

  test("the wallet's own status line is the first direct status child of main", async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    const first = page.locator('main > p.notice').first()
    await expect(first).toHaveText('')
    await expect(first.getByRole('button')).toHaveCount(0)
    await wallet.control('outage', { on: true })
    wallet.allowConsole(/status of 503/)
    await wallet.checkStatus()
    await expect(first).toContainText('Wallet update unavailable')
    await expect(first.getByRole('button', { name: 'Dismiss message', exact: true })).toHaveCount(1)
  })

  test('deposit form exposes #amount, #target and the labelled amount field', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Deposit')
    await expect(page.getByLabel('Amount in USD', { exact: true })).toBeVisible()
    await expect(page.locator('#amount')).toHaveCount(1)
    await expect(page.locator('#target')).toHaveCount(1)
    await expect(page.locator('#target option')).toHaveText(['Checking', 'Savings'])
    expect(
      await page.locator('#target option').evaluateAll((all) =>
        all.map((o) => (o as HTMLOptionElement).value),
      ),
    ).toEqual(['fake:checking', 'fake:savings'])
    await expectUnique(wallet, ['Confirm deposit', 'Back'])
  })
})

test.describe('saved instruction', () => {
  for (const [scenario, kind, path] of [
    ['send-review', 'transfer', '/'],
    ['send-review', 'transfer', '/send'],
    ['redeem-review', 'redemption', '/'],
    ['redeem-review', 'redemption', '/redeem'],
  ] as const) {
    test(`${scenario} on ${path}: review region reads like the local journey driver`, async ({
      wallet,
      page,
    }) => {
      await wallet.open(scenario, { path })
      await expect(wallet.operation).toHaveCount(1)
      expect(await textOf(page.locator('.operation > p.mono'))).toMatch(uuid)
      const review = wallet.review
      await expect(review).toHaveCount(1)
      expect(await value(review, 'Network')).toBe('Tempo Moderato (42431)')
      expect(await value(review, 'Token contract')).toMatch(address)
      expect(await textOf(review.locator('.figure'))).toMatch(/^\d+(\.\d+)? demoUSD$/)
      expect(await value(review, 'Valid until')).not.toBe('')

      if (kind === 'transfer') expect(await value(review, 'Entered recipient')).toBe(peers.ada)
      else {
        expect(await value(review, 'Controller')).toMatch(address)
        expect(await value(review, 'Payout account')).toBe('Checking')
        expect(await value(review, 'Burn reference')).toMatch(bytes32)
        expect(await value(review, 'You receive')).toBe('20.00 USD')
      }

      await expectUnique(wallet, ['Sign with passkey', 'Cancel'])
      await expect(wallet.button('Dismiss receipt')).toHaveCount(0)
    })
  }

  for (const [scenario, heading, kind, path] of [
    ['deposit-receipt', 'Deposit issued', 'deposit', '/deposit'],
    ['send-receipt', 'Transfer credited', 'transfer', '/send'],
    ['redeem-paid', 'Redemption paid', 'redemption', '/redeem'],
  ] as const) {
    test(`${scenario}: receipt facts parse, one link, exactly one Dismiss receipt`, async ({
      wallet,
      page,
    }) => {
      await wallet.open(scenario, { path })
      await expect(wallet.operation).toHaveCount(1)
      const root = page.locator('.operation .receipt')
      await expect(root).toHaveCount(1)
      await expect(root.getByRole('heading', { name: heading, exact: true })).toBeVisible()
      await expect(root.locator('.figure')).toHaveCount(1)
      expect(await textOf(root.locator('.receipt-total .figure'))).toMatch(/^\d+(\.\d+)? demoUSD$/)

      if (kind !== 'redemption')
        expect(await value(root, 'Actual credited address')).toMatch(address)

      if (kind !== 'transfer') {
        expect(await value(root, 'Bank account')).toMatch(/^(Checking|Savings)$/)
        expect(await value(root, 'Bank receipt')).toMatch(uuid)
      }

      const transaction = root.locator('a[href*="/tx/"]')
      await expect(transaction).toHaveCount(1)
      await expect(transaction).toHaveAttribute(
        'href',
        /^https:\/\/explore\.testnet\.tempo\.xyz\/tx\/0x[\da-f]{64}$/,
      )
      await expect(root.getByRole('link', { name: 'View on Tempo Explorer' })).toHaveCount(1)

      // Soft: one unreadable value must not hide whether the rest of the contract holds.
      const fee = /^(0|[1-9]\d*)(\.\d{1,6})? [\w-]{1,24}$/
      expect.soft(await value(root, 'Actual fee')).toMatch(fee)
      expect.soft(await value(root, 'Fee payer')).toMatch(/^Demo Issuer 0x[\da-fA-F]{40}$/)
      expect.soft(await value(root, 'Reference')).toMatch(bytes32)
      expect.soft(await value(root, 'Finalized block')).toMatch(/^\d+$/)
      expect.soft(await value(root, 'Fee token')).toMatch(address)

      // A finished payment's card has one icon-only way to close it, and no duplicates.
      await expectUnique(wallet, ['Dismiss receipt'])
      await expect(
        wallet.operation.locator('.operation-head').getByRole('button', { name: 'Dismiss receipt' }),
      ).toHaveText('')

      for (const name of ['Done', `New ${kind}`]) await expect(wallet.button(name)).toHaveCount(0)

      // Leaving its view closes it.
      await wallet.go('Activity')
      await expect(wallet.operation).toHaveCount(0)
    })
  }
})

test.describe('activity', () => {
  test('history tab, operation buttons named by UUID, details with exactly one link', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await expect(wallet.tab('Pending work')).toHaveAttribute('aria-selected', 'true')
    await expect(wallet.tab('Transaction history')).toHaveAttribute('aria-selected', 'false')
    await wallet.tab('Transaction history').click()
    await expect(page.getByText('Received 12 demoUSD')).toBeVisible()
    await expect(page.getByText('Sent 2 demoUSD')).toBeVisible()
    const first = page.getByRole('tabpanel').locator('.activity-meta button').first()
    const id = await textOf(first)
    expect(id).toMatch(uuid)
    await wallet.button(id).click()
    await expect(wallet.details.locator('.receipt')).toBeVisible()
    await expect(wallet.details.locator('a[href*="/tx/"]')).toHaveCount(1)
    await wallet.button('Close details').click()
    await expect(wallet.details).toHaveCount(0)
  })
})

test.describe('redeem view', () => {
  test('/redeem is the wallet’s Redeem view; its form explains when it is blocked', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/redeem' })
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Redeem')
    const form = page.getByRole('region', { name: 'Redeem to USD' })
    await expect(form).toHaveCount(1)
    await expect(form.locator('#target')).toHaveAccessibleName('Bank account')
    await expect(form.locator('#amount')).toHaveAccessibleName('Amount in demoUSD')
    await expect(form.getByLabel('Amount in demoUSD')).toHaveValue('')
    const prepare = form.getByRole('button', { name: 'Prepare for review', exact: true })
    await expect(prepare).toBeEnabled()
    await expectUnique(wallet, ['Prepare for review', 'Back'])
    await expect(page.locator('main > p.notice').first()).toHaveText('')

    // The removed standalone redemption page left no trace behind.
    await expect(page.getByRole('region', { name: 'demoUSD redemption' })).toHaveCount(0)
    await expect(wallet.button('Back to wallet')).toHaveCount(0)

    // Pending work elsewhere blocks it; the reason sits under the disabled button.
    await wallet.control('pending')
    await wallet.reload()
    await expect(prepare).toBeDisabled()
    await expect(form.locator('.form-blocked')).toHaveText(
      'Wait for your pending payment to finish.',
    )
  })
})
