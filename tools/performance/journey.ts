import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import { id, m } from '../../web/tests/samples'
import { fixture, hash, origin } from './fixture'
import { probeWork, rendererProbe } from './probe'
import { keyDelay, receiptDelay, type Control } from './report'

// The wallet's destinations are links (each view has its own URL); everything else a button.
const destinations = new Set(['Overview', 'Activity', 'Deposit', 'Send', 'Receive', 'Redeem'])

async function timed(action: () => Promise<void>) {
  const start = performance.now()
  await action()
  return performance.now() - start
}

export async function journey(page: Page, files: Map<string, Buffer>, control: Control) {
  page.setDefaultTimeout(5000)
  page.setDefaultNavigationTimeout(10_000)
  const api = await fixture(page, files, receiptDelay(control))
  const button = (name: string) =>
    page.getByRole(destinations.has(name) ? 'link' : 'button', { name, exact: true })
  const history = page.getByRole('tab', { name: 'Transaction history' })
  const receipt = page.getByRole('region', { name: 'Operation details' })
  const amount = page.getByLabel('Amount in USD', { exact: true })
  const blockMs = keyDelay(control)
  await page.goto(origin)
  await expect(page.getByText('Last confirmed at block 10.')).toBeVisible()
  await expect(history).toHaveAttribute('aria-selected', 'false')

  return {
    async throttle(rate: number) {
      const session = await page.context().newCDPSession(page)
      const before = await page.evaluate(rendererProbe, probeWork)
      await session.send('Emulation.setCPUThrottlingRate', { rate })
      const after = await page.evaluate(rendererProbe, probeWork)
      return { before, after }
    },
    history: () =>
      timed(async () => {
        await history.click()
        await page.getByText('Received 1 demoUSD').waitFor()
      }),
    async checkHistory() {
      await expect(history).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByText('Sent 1 demoUSD')).toBeVisible()
      await expect(receipt).not.toBeVisible()
    },
    receipt: () =>
      timed(async () => {
        await button(id).click()
        await receipt.getByRole('heading', { name: 'Redemption paid' }).waitFor()
      }),
    checkReceipt: () =>
      expect(receipt.locator('a[href*="/tx/"]')).toHaveAttribute(
        'href',
        `${m.explorer}/tx/${hash}`,
      ),
    async prepareInput() {
      await button('Deposit').click()

      // Wake the real read loop outside the timed interval. Its normal cadence is five
      // seconds; the benchmark measures typing during a held read, not that timer.
      if (!api.polling()) await page.evaluate(() => window.dispatchEvent(new Event('online')))

      await expect.poll(api.polling, { timeout: 5000 }).toBe(true)
      await amount.fill('2.')
      await expect(amount).toHaveValue('2.')

      if (blockMs) {
        await amount.evaluate((element, ms) => {
          const input = element as HTMLInputElement
          let count = 0
          input.addEventListener(
            'keydown',
            () => {
              input.dataset.keydowns = String(++count)

              if (count > 2) return

              const end = performance.now() + ms

              // Deliberate, time-bounded main-thread stall in the benchmark context only.

              while (performance.now() < end) {
                /* spin */
              }
            },
            { capture: true },
          )
        }, blockMs)
      }
    },
    typing: () =>
      timed(async () => {
        await amount.pressSequentially('75')
        await expect(amount).toBeVisible()
        await expect(amount).toHaveValue('2.75')
      }),
    async finish() {
      if (blockMs) assert.equal(await amount.getAttribute('data-keydowns'), '2')

      await expect(page.getByText('Last confirmed at block 10.')).toBeVisible()
      await api.release()
      await expect(page.getByText('Last confirmed at block 11.')).toBeVisible()
      await expect(amount).toHaveValue('2.75')
      await expect(amount).toBeFocused()
      await expect(button('Confirm deposit')).toBeEnabled()
      api.verify()
    },
  }
}
