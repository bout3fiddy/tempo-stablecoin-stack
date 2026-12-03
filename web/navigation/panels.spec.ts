import type { BrowserContext, Page, Route } from '@playwright/test'
import { destinations, expect, peers, test } from '../tests/ui/fixtures'

// The wallet's destinations are links (each view has its own URL); everything else a button.
const button = (page: Page, name: string) =>
  page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
const title = (page: Page) => page.getByRole('heading', { level: 1 })
const stored = (page: Page, key: string) => page.evaluate((key) => localStorage.getItem(key), key)

// Observe across documents and tabs, including a credential prompt that produces no HTTP request.
async function observe(context: BrowserContext) {
  const writes: string[] = []
  let prompts = 0
  context.on('request', (request) => {
    const path = new URL(request.url()).pathname

    if (path.startsWith('/api/') && request.method() !== 'GET') writes.push(path)
  })
  await context.exposeFunction('unexpectedPrompt', () => {
    prompts++
  })
  await context.addInitScript(() => {
    Object.defineProperty(navigator.credentials, 'get', {
      value: async () => {
        await (window as unknown as { unexpectedPrompt(): Promise<void> }).unexpectedPrompt()
        throw new DOMException('Unexpected credential prompt', 'NotAllowedError')
      },
    })
  })
  return (expected: string[]) => {
    expect(writes).toEqual(expected)
    expect(prompts).toBe(0)
  }
}

/** Opens a wallet view as a person does: the sidebar, or on a phone the header menu first. */
async function select(page: Page, name: string) {
  if (!(await button(page, name).isVisible())) {
    const menu = button(page, 'Menu')

    if ((await menu.getAttribute('aria-expanded')) !== 'true') await menu.click()
  }

  await button(page, name).click()
  await expect(title(page)).toHaveText(name)
}

test('a late prepare cannot move the user; both tabs reopen the original Send', async ({
  wallet,
  page,
  context,
}) => {
  const verify = await observe(context)
  await wallet.open('funded', { passkeys: 'virtual' })
  const { journalKey } = await wallet.state()
  await select(page, 'Send')
  await page.getByLabel('Recipient address').fill(peers.ada)
  await page.getByLabel('Amount in demoUSD').fill('1')

  // Delay the response after the server has prepared the transfer but before the ID binds.
  let accept!: (value: Route) => void
  const intercepted = new Promise<Route>((resolve) => {
    accept = resolve
  })
  await page.route('**/api/transfers', (route) => accept(route), { times: 1 })
  await button(page, 'Prepare for review').click()
  const route = await intercepted
  const response = await route.fetch()
  expect(response.ok()).toBe(true)
  const { id } = (await response.json()) as { id: string }
  const unbound = JSON.parse((await stored(page, journalKey))!)
  expect(unbound.id).toBeUndefined()
  expect(unbound.key).toBe(route.request().headers()['idempotency-key'])
  await select(page, 'Deposit')
  await expect(button(page, 'Confirm deposit')).toBeDisabled()
  const draft = page.getByLabel('Amount in USD')
  await draft.fill('7.50')
  expect(await stored(page, journalKey)).toBe(JSON.stringify(unbound))
  await route.fulfill({ response })
  await expect.poll(async () => JSON.parse((await stored(page, journalKey))!).id).toBe(id)
  await expect(button(page, 'Check status')).toBeEnabled()
  await expect(title(page)).toHaveText('Deposit')
  await expect(draft).toHaveValue('7.50')
  await expect(draft).toBeFocused()
  await select(page, 'Redeem')
  await expect(page.getByLabel('Bank account')).toBeVisible()
  await expect(button(page, 'Prepare for review')).toBeDisabled()
  await select(page, 'Activity')
  await expect(wallet.tab('Pending work')).toBeVisible()
  await select(page, 'Receive')
  await expect(page.getByRole('heading', { name: 'Your Tempo address' })).toBeVisible()

  const inspect = async (tab: Page) => {
    await expect(title(tab)).toHaveText('Send')
    await expect(tab.locator('.operation > p.mono')).toHaveText(id)
    const review = tab.getByRole('region', { name: 'Payment review' })
    await expect(review).toContainText(peers.ada)
    await expect(button(tab, 'Sign with passkey')).toBeEnabled()
    expect(JSON.parse((await stored(tab, journalKey))!)).toEqual({ ...unbound, id })
  }
  const other = await context.newPage()
  await other.goto('/')
  await expect(title(other)).toHaveText('Overview')
  await select(other, 'Send')
  await inspect(other)
  await expect(title(page)).toHaveText('Receive')
  await other.reload()
  await inspect(other)
  await select(page, 'Send')
  await inspect(page)
  verify(['/api/transfers'])
})

test('a paid redemption survives reload until its × closes it; history keeps its evidence', async ({
  wallet,
  page,
  context,
}) => {
  const verify = await observe(context)
  await wallet.open('redeem-paid', { path: '/redeem', ready: 'shell', passkeys: 'virtual' })
  const receipt = page.locator('.receipt')
  await expect(receipt.getByRole('heading')).toHaveText('Redemption paid')
  const evidence = await receipt.innerText()
  const id = await page.locator('.operation > p.mono').innerText()
  await expect(button(page, 'Done')).toHaveCount(0)
  await page.reload()
  await expect(receipt.getByRole('heading')).toHaveText('Redemption paid')

  // A finished payment is never replaced by a new one until its owner closes it.
  await expect(button(page, 'Prepare for review')).toHaveCount(0)
  verify([])
  await button(page, 'Dismiss receipt').click()
  await page.getByLabel('Amount in demoUSD').fill('1.00')
  await button(page, 'Prepare for review').click()
  await expect(wallet.review).toBeVisible()
  await expect(page.locator('.operation > p.mono')).not.toHaveText(id)
  await select(page, 'Activity')
  await wallet.tab('Transaction history').click()
  await button(page, id).click()
  await expect(wallet.details.locator('.receipt')).toHaveText(evidence, { useInnerText: true })
  verify(['/api/redemptions'])
})

test('standalone redemption does not replace a prepare whose response was lost', async ({
  page,
  context,
  wallet,
}) => {
  const verify = await observe(context)
  wallet.allowConsole(/status of 503/)
  await wallet.open('funded', { path: '/redeem', ready: 'shell', passkeys: 'virtual' })
  const { journalKey } = await wallet.state()
  await page.route(
    '**/api/redemptions',
    async (route) => {
      const accepted = await route.fetch()
      expect(accepted.ok()).toBe(true)
      await route.fulfill({ status: 503, json: {} })
    },
    { times: 1 },
  )
  await page.getByLabel('Amount in demoUSD').fill('1.00')
  await button(page, 'Prepare for review').click()
  await expect(
    page.getByRole('status').filter({ hasText: 'Check the saved request later' }),
  ).toBeVisible()
  const unbound = JSON.parse((await stored(page, journalKey))!)
  expect(unbound.id).toBeUndefined()
  const { prepared } = await wallet.state()
  expect(prepared).not.toBeNull()
  await page.reload()
  await expect(page.getByText(`Request key: ${unbound.key}`, { exact: true })).toBeVisible()
  await expect(button(page, 'Prepare for review')).toHaveCount(0)
  await expect(wallet.review).toHaveCount(0)
  verify(['/api/redemptions'])

  // Only explicit recovery ("Check status") may replay the same idempotency key and bind the
  // original ID.
  await expect(page.getByText('Use “Check status” to recover this request.')).toBeVisible()
  await button(page, 'Check status').click()
  await expect(wallet.review).toBeVisible()
  expect(JSON.parse((await stored(page, journalKey))!)).toEqual({ ...unbound, id: prepared })
  verify(['/api/redemptions', '/api/redemptions'])
})

test('an empty wallet can inspect money panels, including a server-only instruction', async ({
  page,
  wallet,
  context,
}) => {
  const verify = await observe(context)
  await wallet.open('new-wallet', { passkeys: 'virtual' })
  await select(page, 'Send')
  await expect(page.getByLabel('Recipient address')).toBeVisible()
  await expect(button(page, 'Prepare for review')).toBeDisabled()
  const { journalKey } = await wallet.state()
  const pending = await wallet.control('pending')
  expect(typeof pending?.id).toBe('string')
  await wallet.checkStatus()
  await select(page, 'Deposit')
  const card = page.getByRole('region', { name: 'Pending instruction' })
  await expect(card).toContainText(String(pending!.id))
  await expect(card).toContainText('Bank credit recorded, mint pending')
  await expect(card.getByRole('heading')).toHaveText('Deposit 1.00 USD')
  await expect(button(page, 'Confirm deposit')).toBeDisabled()
  await select(page, 'Redeem')
  await expect(card).toHaveCount(0)
  await expect(page.getByLabel('Bank account')).toBeVisible()
  await expect(button(page, 'Prepare for review')).toBeDisabled()
  expect(await stored(page, journalKey)).toBeNull()
  verify([])
})
