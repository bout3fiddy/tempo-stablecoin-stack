import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from '@playwright/test'
import { audit, focused, noStorage, origin, phonePage, site } from './site'

test(
  'mobile email veto needs deliberate confirmation, survives decline and delivery failure',
  { timeout: 60_000 },
  async (t) => {
    const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium' })
    t.after(() => browser.close())
    const page = await phonePage(browser, 700)
    await site(page)
    const token = '0x' + 'bc'.repeat(32)
    const id = '726b9032-d905-43b4-a19e-b0680a7b85c6'
    let posts = 0
    await page.route('**/api/recovery/**', async (route) => {
      const req = route.request()
      assert.equal(new URL(req.url()).pathname, '/api/recovery/veto')
      assert.equal(req.method(), 'POST')
      assert.ok(req.postDataJSON().id === id && req.postDataJSON().token === token)
      posts++
      await route.abort()
    })
    await page.goto(`${origin}/recover/action#action=veto&id=${id}&token=${token}`)
    const card = '[data-testid="recovery-email-action"]'
    const heading = page.getByRole('heading', { name: 'Stop this recovery?' })
    const confirm = page.getByRole('button', { name: 'Stop recovery' })
    const decline = page.getByRole('button', { name: 'Decline' })
    const again = page.getByRole('button', { name: 'Review again' })
    await heading.waitFor()

    // The notice needs no answer: the page says so before offering the one destructive action.
    await page.getByText(/If it was you, close this page: nothing else is needed\./).waitFor()
    await audit(page, card, 'veto link')
    await decline.focus()
    await page.keyboard.press('Enter')
    await page
      .getByRole('status')
      .filter({ hasText: /^Declined\. Nothing was sent\./ })
      .waitFor()
    assert.ok(await focused(again), 'focus lands on the replacement control')
    assert.equal(posts, 0)
    assert.equal(page.url(), origin + '/recover/action')
    await page.keyboard.press('Enter')
    await confirm.waitFor()
    assert.ok(await focused(heading), 'Review again does not put focus on Stop recovery')
    assert.equal(posts, 0)
    const failed = page.getByRole('status').filter({ hasText: /^Not confirmed\./ })
    const veto = () => page.waitForRequest(origin + '/api/recovery/veto')
    await Promise.all([veto(), confirm.press('Enter')])
    await failed.waitFor()
    await audit(page, card, 'veto not confirmed')

    // The link survives a failed delivery: the same button tries again.
    await Promise.all([veto(), confirm.press('Enter')])
    await failed.waitFor()
    assert.equal(posts, 2)
    await noStorage(page)
    await page.reload()
    await page.getByText(/^This page works only from the complete link in your email\./).waitFor()
    assert.equal(posts, 2)
  },
)
