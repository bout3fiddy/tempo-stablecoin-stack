// The workstation redesign, end to end on the production bundle over the preview mock:
// - @render: every reviewed screen in light and dark, saved as a PNG for a person to look at,
//   with the rules a render alone cannot prove (square controls, sentence case, flat tabs with
//   visible focus, the canvas per theme, axe colour contrast).
// - The thermal receipt: a narrow centred sheet, statement lines, dotted rules and a strong total
//   that says what it is; a redemption's total is the burn, never the payout.
// - Cancel and leave: drafts and unsent steps cancel without a single write; leaving a review
//   keeps it; a signed or ambiguous instruction offers neither.
// - Send with a real passkey (Chromium virtual authenticator): the tab's own signature request
//   reads as in progress, never as uncertain; a failed request stays uncertain with one signature
//   and no retry; the finalized receipt's `Dismiss receipt` hides the view only (keyboard, focus)
//   and Activity reopens the same receipt and transaction link.
// - Comfortable touch targets on phones, and reflow at 320px and at 200% zoom.
import type { Page } from '@playwright/test'
import {
  EPOCH,
  accessibilityViolations,
  expect,
  expectNoLayoutIssues,
  paymentPanelScreens,
  test,
  virtualAuthenticator,
  type Wallet,
} from '../ui/fixtures'

type Theme = 'light' | 'dark'
type Open = (wallet: Wallet) => Promise<void>

const themes: Theme[] = ['light', 'dark']
const canvas: Record<Theme, string> = { light: 'rgb(255, 255, 240)', dark: 'rgb(30, 32, 35)' }
const sampleLink = 'previewPaymentLink0000'
const unsignedHint =
  /^Not signed yet\. You can leave and come back; unsigned, it expires in \d+:\d\d\.$/
const checkoutBlocked = /Finish or cancel your open payment in the wallet before paying this link\./
const refusal = 'Sponsorship declined: the sponsor cannot cover this fee right now.'

// Requests that create, prepare or sign money movement. Reads and session checks are not writes.
const writePath = /^\/api\/(deposits|transfers|redemptions|links|operations)(\/|$)/

/** Every payment write the page sends from now on, as "METHOD /path". */
function recordWrites(page: Page) {
  const sent: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())

    if (request.method() !== 'GET' && writePath.test(pathname))
      sent.push(`${request.method()} ${pathname}`)
  })
  return sent
}

async function openCheckout(w: Wallet) {
  await w.open('funded', { epoch: EPOCH, path: `/pay/${sampleLink}`, ready: 'shell' })
  await expect(w.page.getByRole('heading', { name: 'Payment request', exact: true })).toBeVisible()
}

async function reviewCheckout(w: Wallet) {
  await openCheckout(w)
  const review = w.button('Review payment')
  await expect(review).toBeEnabled()
  await review.click()
  await expect(w.review).toBeVisible()
}

/** The next transfer preparation is refused by the sponsor (the service's real 422 shape). */
async function declineSponsorship(w: Wallet) {
  w.allowConsole(/status of 422/)
  await w.page.route('**/api/transfers', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 422, json: { error: refusal } })
      : route.fallback(),
  )
}

const openHistory: Open = async (w) => {
  await w.open('funded', { epoch: EPOCH })
  await w.go('Activity')
  await w.tab('Transaction history').click()
  await expect(w.tab('Transaction history')).toHaveAttribute('aria-selected', 'true')
}

const screens: Record<string, Open> = {
  overview: (w) => w.open('funded', { epoch: EPOCH }),
  profile: async (w) => {
    await w.open('funded', { epoch: EPOCH })
    await w.go('Profile')
    await expect(w.page.getByLabel('Recovery email')).toBeVisible()
    await expect(w.button('Set up recovery')).toBeDisabled()
  },
  'lost-passkey': async (w) => {
    await w.open('signed-out', { epoch: EPOCH })
    await w.page.getByRole('link', { name: 'Lost your passkey?' }).click()
    await expect(w.button('Recover with backup key')).toBeVisible()
  },
  'activity-history': openHistory,
  'details-receipt': async (w) => {
    await openHistory(w)
    await w.page.getByRole('tabpanel').locator('.activity-id button').first().click()
    await expect(w.details.locator('.receipt')).toBeVisible()
  },
  'send-form': async (w) => {
    await w.open('funded', { epoch: EPOCH })
    await w.go('Send')
    await expect(w.page.locator('#amount')).toBeVisible()
  },
  'send-review': (w) => paymentPanelScreens['send-panel-review'](w, EPOCH),
  'sign-cancelled': async (w) => {
    await w.open('send-review', { epoch: EPOCH })
    await w.button('Sign with passkey').click()
    await expect(w.page.locator('main > p.notice').first()).toContainText(
      'Verification cancelled. No signature was submitted.',
    )
  },
  'sponsor-declined': async (w) => {
    await declineSponsorship(w)
    await w.open('funded', { epoch: EPOCH })
    await w.go('Send')
    await w.page.locator('#amount').fill('2.5')
    await w.button('Prepare for review').click()
    await expect(w.button('Pay fee in demoUSD')).toBeVisible()
  },
  'send-receipt': async (w) => {
    await w.open('send-receipt', { epoch: EPOCH, path: '/send' })
    await expect(w.operation.locator('.receipt')).toBeVisible()
  },
  'deposit-receipt': async (w) => {
    await w.open('deposit-receipt', { epoch: EPOCH, path: '/deposit' })
    await expect(w.operation.locator('.receipt')).toBeVisible()
  },
  'redeem-paid': (w) => paymentPanelScreens['redeem-panel-paid'](w, EPOCH),
  'redeem-payout-pending': (w) => w.open('redeem-payout-pending', { epoch: EPOCH }),
  'redeem-page-review': async (w) => {
    await w.open('redeem-review', { epoch: EPOCH, path: '/redeem', ready: 'shell' })
    await expect(w.review).toBeVisible()
  },
  receive: async (w) => {
    await w.open('funded', { epoch: EPOCH })
    await w.go('Receive')
    await expect(w.page.getByRole('heading', { level: 1 })).toHaveText('Receive')
  },
  checkout: openCheckout,
  'checkout-review': reviewCheckout,
  'menu-open': async (w) => {
    await w.open('funded', { epoch: EPOCH })
    await w.openMenu()
    await expect(w.nav).toBeVisible()
  },
}

/** Wait until transitions started by the last interaction have finished. */
async function settle(page: Page) {
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity,
      ),
  )
}

/**
 * Runs in the page. Visible controls and surfaces that are not square, and any visible text
 * set in capitals by CSS (labels are sentence case; values are never transformed).
 */
function shapeAndCaseIssues(): string[] {
  const issues: string[] = []
  const square = '.btn, .tab, .nav-item, .quick-action, .badge, .control, .card, .receipt'
  const visible = (el: Element) => el.checkVisibility() && el.getBoundingClientRect().width > 0

  for (const el of document.querySelectorAll(square)) {
    const radius = getComputedStyle(el).borderTopLeftRadius

    if (visible(el) && radius !== '0px')
      issues.push(`rounded ${radius}: ${el.className} "${el.textContent?.trim().slice(0, 30)}"`)
  }

  for (const el of document.body.querySelectorAll('*'))
    if (visible(el) && getComputedStyle(el).textTransform !== 'none')
      issues.push(`text-transform: ${el.className} "${el.textContent?.trim().slice(0, 30)}"`)

  return issues
}

test.describe('renders in light and dark', { tag: '@render' }, () => {
  for (const theme of themes)
    for (const [name, open] of Object.entries(screens))
      test(`${name} (${theme})`, async ({ wallet, page }, info) => {
        test.skip(name === 'menu-open' && !info.project.name.startsWith('phone'), 'phone only')
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
        await open(wallet)
        await settle(page)
        await expect(page.locator('html')).toHaveCSS('background-color', canvas[theme])
        await page.evaluate(() => window.scrollTo(0, 0))

        // For review: the actual render, attached to the report and kept in the output folder.
        const path = info.outputPath(`${name}-${theme}.png`)
        await page.screenshot({ path, fullPage: true })
        await info.attach(`${name}-${theme}`, { path, contentType: 'image/png' })

        expect(await page.evaluate(shapeAndCaseIssues), 'square, sentence-case controls').toEqual(
          [],
        )
        const contrast = (await accessibilityViolations(page)).filter((v) =>
          v.startsWith('color-contrast'),
        )
        expect(contrast, `${name} in ${theme}`).toEqual([])
      })
})

test.describe('tabs and navigation', () => {
  for (const theme of themes)
    test(`the selected tab is a flat highlight with bold ink and visible focus (${theme})`, async ({
      wallet,
      page,
    }) => {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
      await openHistory(wallet)

      // Keyboard: arrows move selection and focus; the focused tab draws a solid 2px ring.
      await page.keyboard.press('ArrowLeft')
      const pending = wallet.tab('Pending work')
      await expect(pending).toBeFocused()
      await expect(pending).toHaveAttribute('aria-selected', 'true')
      const tabs = await page.getByRole('tab').evaluateAll((els) =>
        els.map((el) => {
          const s = getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return {
            selected: el.getAttribute('aria-selected') === 'true',
            focused: el === document.activeElement,
            background: s.backgroundColor,
            weight: s.fontWeight,
            shadow: s.boxShadow,
            underline: s.textDecorationLine,
            bottom: s.borderBottomWidth,
            outline: `${s.outlineStyle} ${s.outlineWidth}`,
            top: Math.round(r.top),
            height: Math.round(r.height),
          }
        }),
      )
      const [selected, other] = [tabs.find((t) => t.selected)!, tabs.find((t) => !t.selected)!]
      expect(selected.background).not.toBe(other.background)
      expect(selected.weight).toBe('700')
      expect(other.weight).toBe('400')

      // Nothing protrudes: no shadow, underline or bar, and both tabs share one row and height.
      expect([selected.shadow, selected.underline, selected.bottom]).toEqual([
        'none',
        'none',
        '0px',
      ])
      expect([selected.top, selected.height]).toEqual([other.top, other.height])
      expect(selected.focused && selected.outline).toBe('solid 2px')
    })

  test('the current navigation item is a flat highlight, not a raised pill', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { epoch: EPOCH })
    await wallet.openMenu()
    const current = wallet.nav.locator('[aria-current="page"]')
    await expect(current).toHaveText('Overview')
    await expect(current).toHaveCSS('font-weight', '700')
    await expect(current).toHaveCSS('box-shadow', 'none')
    await expect(current).toHaveCSS('border-radius', '0px')
    await expect(current).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(page.locator('.nav-item:not([aria-current])').first()).toHaveCSS(
      'background-color',
      'rgba(0, 0, 0, 0)',
    )
  })
})

/** Runs in the page: the receipt sheet's geometry and type, measured at rest. */
function receiptSheet(sheet: Element) {
  const box = sheet.getBoundingClientRect()
  const frame = sheet.parentElement!
  const outer = frame.getBoundingClientRect()
  const pad = getComputedStyle(frame)
  const left = box.left - (outer.left + parseFloat(pad.paddingLeft))
  const right = outer.right - parseFloat(pad.paddingRight) - box.right
  const style = (selector: string) => getComputedStyle(sheet.querySelector(selector)!)
  const values = [...sheet.querySelectorAll('.fact dd')].map((dd) => getComputedStyle(dd))
  return {
    width: box.width,
    centred: Math.abs(left - right) <= 2,
    shadow: getComputedStyle(sheet).boxShadow !== 'none',
    paper: getComputedStyle(sheet).backgroundColor,
    frame: getComputedStyle(frame).backgroundColor,
    mono: /mono/i.test(getComputedStyle(sheet).fontFamily),
    title: style('.receipt-head').textAlign,
    headRule: style('.receipt-head').borderBottomStyle,
    totalRule: style('.receipt-total').borderTopStyle,
    valuesRight: values.every((s) => s.textAlign === 'right'),
    totalWeight: style('.receipt-total .figure').fontWeight,
    totalLarger:
      parseFloat(style('.receipt-total .figure').fontSize) >=
      1.5 * Math.max(...values.map((s) => parseFloat(s.fontSize))),
    artwork: sheet.querySelectorAll('img, canvas, svg:not(.icon)').length,
  }
}

test.describe('the receipt is a thermal slip', () => {
  const cases = [
    ['send-receipt', 'Transfer credited', 'Credited'],
    ['deposit-receipt', 'Deposit issued', 'Issued'],
    ['redeem-paid', 'Redemption paid', 'Burned'],
  ] as const

  for (const [name, title, total] of cases)
    test(`${name}: centred sheet, statement lines, dotted rules, "${total}" total`, async ({
      wallet,
    }, info) => {
      await screens[name]!(wallet)
      const receipt = wallet.operation.locator('.receipt')
      await expect(receipt.getByRole('heading')).toHaveText(title)
      await expect(receipt.locator('.receipt-total .figure-label')).toHaveText(total)
      await expect(receipt.locator('.figure')).toHaveCount(1)
      await expect(receipt.locator('.receipt-total .figure')).toHaveText(/^[\d.]+ demoUSD$/)
      const sheet = await receipt.evaluate(receiptSheet)
      expect(sheet).toMatchObject({
        centred: true,
        shadow: true,
        mono: true,
        title: 'center',
        headRule: 'dotted',
        totalRule: 'dotted',
        valuesRight: true,
        totalWeight: '700',
        totalLarger: true,
        artwork: 0,
      })

      // Warm paper, not stark white, and one step off its card so the sheet still reads.
      expect(sheet.paper, 'toned-down paper').not.toBe('rgb(255, 255, 255)')
      expect(sheet.paper, 'paper distinct from its card').not.toBe(sheet.frame)

      // A narrow roll on wide screens (25rem); the full width of a phone.
      if (!info.project.name.startsWith('phone')) expect(sheet.width).toBeLessThanOrEqual(400.5)
    })

  test('a redemption totals the burn and proves the payout only by its bank receipt', async ({
    wallet,
  }) => {
    await screens['redeem-paid']!(wallet)
    const receipt = wallet.operation.locator('.receipt')
    await expect(receipt.locator('.receipt-total')).toContainText('Burned')
    await expect(receipt.locator('.receipt-total')).not.toContainText(/paid|payout/i)
    await expect(receipt.locator('dt', { hasText: 'Bank receipt' })).toHaveCount(1)
  })

  test('a burn awaiting payout prints no receipt and never says paid', async ({ wallet, page }) => {
    await screens['redeem-payout-pending']!(wallet)
    await expect(wallet.operation.locator('.operation-head .badge')).toHaveText(
      'Burned, payout pending',
    )
    await expect(page.locator('.receipt')).toHaveCount(0)
    await expect(page.getByText('Redemption paid')).toHaveCount(0)
  })

  test('the review names the burn as a burn and the transfer as a send', async ({ wallet }) => {
    await screens['redeem-page-review']!(wallet)
    await expect(wallet.review.locator('.figure-label')).toHaveText('You burn')
    await expect(wallet.review.locator('dt', { hasText: 'Payout account' })).toHaveCount(1)
  })
})

test.describe('cancel and leave', () => {
  test('Back cancels a draft without a write; leaving through the menu keeps it', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { epoch: EPOCH })
    const writes = recordWrites(page)
    const amount = page.locator('#amount')
    await wallet.go('Send')
    await amount.fill('2.5')

    // Leaving is not cancelling: the typed draft is still there on return.
    await wallet.go('Overview')
    await wallet.go('Send')
    await expect(amount).toHaveValue('2.5')

    // Back cancels: the draft is gone and the form starts fresh.
    await wallet.button('Back').click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview')
    await wallet.go('Send')
    await expect(amount).toHaveValue('')
    expect(writes).toEqual([])
  })

  test('Cancel after a sponsor refusal writes nothing and keeps the draft', async ({
    wallet,
    page,
  }) => {
    await screens['sponsor-declined']!(wallet)
    const writes = recordWrites(page)

    // The refusal reads once, in the wallet's status line; the card carries the choice.
    await expect(page.getByText(refusal)).toHaveCount(1)
    await expect(page.locator('main > p.notice').first()).toHaveText(refusal)
    await expect(page.locator('#sponsor-declined-title')).toBeVisible()
    await wallet.button('Cancel').click()
    await expect(wallet.button('Pay fee in demoUSD')).toHaveCount(0)
    await expect(wallet.button('Prepare for review')).toBeEnabled()
    await expect(page.locator('#amount')).toHaveValue('2.5')
    expect(writes).toEqual([])
  })

  test('a review stays saved when the owner leaves it, and says so', async ({ wallet, page }) => {
    await wallet.open('send-review', { epoch: EPOCH })
    const writes = recordWrites(page)
    await expect(wallet.review.getByText(unsignedHint)).toBeVisible()
    await expect(wallet.button('Cancel')).toBeEnabled()
    await wallet.go('Activity')
    await wallet.go('Overview')
    await expect(wallet.operation.locator('.operation-head .badge')).toHaveText(
      'Awaiting signature',
    )
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    expect(writes).toEqual([])
  })

  test('a cancelled passkey prompt submits nothing and leaves the review open', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review', { epoch: EPOCH })
    const writes = recordWrites(page)
    await wallet.button('Sign with passkey').click()
    await expect(page.locator('main > p.notice').first()).toContainText(
      'Verification cancelled. No signature was submitted.',
    )
    await expect(wallet.review).toBeVisible()
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    expect(writes.filter((w) => w.endsWith('/signature'))).toEqual([])
  })

  for (const [scenario, warning] of [
    ['send-handed-off', 'Signature delivery is uncertain. Do not sign again.'],
    ['uncertain', 'Outcome not confirmed yet. Do not pay again'],
    ['send-submitted', 'Signed. Your balance updates after finality.'],
  ] as const)
    test(`${scenario}: no cancel, no leave hint and no second signature`, async ({
      wallet,
      page,
    }) => {
      await wallet.open(scenario, { epoch: EPOCH })
      await expect(wallet.operation.getByText(warning)).toBeVisible()

      for (const name of ['Cancel', 'Sign with passkey', 'Back'])
        await expect(wallet.button(name)).toHaveCount(0)

      await expect(page.getByText(unsignedHint)).toHaveCount(0)
    })

  test('checkout: Cancel before review leaves without a write', async ({ wallet, page }) => {
    await openCheckout(wallet)
    const writes = recordWrites(page)
    await page.getByRole('link', { name: 'Cancel', exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe('/')
    await wallet.ready('snapshot')
    await expect(wallet.operation).toHaveCount(0)
    expect(writes).toEqual([])
  })

  test('checkout: leaving a prepared review keeps it in the wallet, unsigned', async ({
    wallet,
    page,
  }) => {
    await reviewCheckout(wallet)
    const writes = recordWrites(page)
    await expect(wallet.review.getByText(unsignedHint)).toBeVisible()
    await expect(page.getByRole('link', { name: 'Cancel', exact: true })).toHaveCount(0)
    await page.getByRole('link', { name: 'Return to wallet', exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe('/')
    await wallet.ready('snapshot')
    await expect(wallet.operation.locator('.operation-head .badge')).toHaveText(
      'Awaiting signature',
    )
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    expect(writes).toEqual([])
  })

  test('/redeem: navigating away preserves the unsigned review', async ({ wallet, page }) => {
    await screens['redeem-page-review']!(wallet)
    const writes = recordWrites(page)
    const id = await wallet.operation.locator(':scope > p.mono').innerText()
    await expect(wallet.review.getByText(unsignedHint)).toBeVisible()
    await wallet.go('Overview')
    await wallet.go('Redeem')
    await expect(wallet.operation.locator(':scope > p.mono')).toHaveText(id)
    await expect(wallet.button('Sign with passkey')).toBeEnabled()
    expect(writes).toEqual([])
  })
})

const uncertainCopy = 'Signature delivery is uncertain. Do not sign again.'

/** A prepared Send under review on the Send view, signable with the mock's fixed passkey. */
async function openSendReview(w: Wallet) {
  await w.open('send-review', { passkeys: 'virtual' })
  await virtualAuthenticator(w.page)
  await w.go('Send')
  await expect(w.button('Sign with passkey')).toBeEnabled()
  const id = w.operation.locator(':scope > p.mono')
  await expect(id).toHaveText(/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/)
  return (await id.textContent())!
}

/**
 * Records, in the page, each uncertainty wording that is ever present from now on (callout,
 * badge or spoken step state), however briefly: a transient flash counts.
 */
async function watchUncertainty(page: Page) {
  await page.evaluate(
    (phrases) => {
      const seen = new Set<string>()
      const check = () => {
        const text = document.body.textContent ?? ''

        for (const phrase of phrases) if (text.includes(phrase)) seen.add(phrase)
      }
      ;(window as unknown as { uncertainSeen: Set<string> }).uncertainSeen = seen
      check()
      new MutationObserver(check).observe(document.body, {
        childList: true,
        characterData: true,
        subtree: true,
      })
    },
    [uncertainCopy, 'Checking signature delivery', '(uncertain)'],
  )
  return () =>
    page.evaluate(() => [...(window as unknown as { uncertainSeen: Set<string> }).uncertainSeen])
}

/** Holds the operation's signature request until `release`, then lets the mock accept it. */
async function holdSignature(page: Page, id: string) {
  let release = () => {}
  let arrived = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  const held = new Promise<void>((resolve) => (arrived = resolve))
  await page.route(`**/api/operations/${id}/signature`, async (route) => {
    arrived()
    await released
    await route.continue()
  })
  return { held, release }
}

/** Sign the open review and let the mock finalize it to a credited receipt. */
async function settleSend(w: Wallet) {
  const badge = w.operation.locator('.operation-head .badge')
  await expect(badge).toHaveText('Queued for submission')
  await w.advance(2_000)
  await expect(badge).toHaveText('Submitted, awaiting finality')
  await w.advance(5_000)
  await expect(w.operation.locator('.receipt h3')).toHaveText('Transfer credited')
}

test.describe('Send: signature delivery and the receipt', () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'the virtual authenticator is Chromium only')
  })

  test('an ordinary Send shows its own delivery, never the uncertainty warning', async ({
    wallet,
    page,
  }) => {
    const id = await openSendReview(wallet)
    const writes = recordWrites(page)
    const uncertain = await watchUncertainty(page)
    const signature = await holdSignature(page, id)
    await wallet.button('Sign with passkey').click()

    // The passkey approved and the request is in flight: this tab's own delivery is progress.
    await signature.held
    await expect(wallet.operation.locator('.operation-head .badge')).toHaveText('Sending signature')
    await expect(wallet.operation.getByText('Sending signature.', { exact: true })).toBeVisible()
    await expect(wallet.operation.locator('.step[aria-current="step"]')).toHaveText(
      'Review and sign (in progress)',
    )
    await expect(wallet.operation.locator('.callout-warning')).toHaveCount(0)
    await expect(wallet.button('Sign with passkey')).toHaveCount(0)
    signature.release()

    await settleSend(wallet)
    expect(await uncertain()).toEqual([])
    expect(writes).toEqual([`POST /api/operations/${id}/signature`])
    wallet.expectNoErrors()
  })

  test('a failed signature request stays uncertain: one signature, no retry', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/status of 503/)
    const id = await openSendReview(wallet)
    const writes = recordWrites(page)
    await page.route(`**/api/operations/${id}/signature`, (route) =>
      route.fulfill({ status: 503, json: { error: 'Relay unavailable' } }),
    )
    await wallet.button('Sign with passkey').click()

    const callout = wallet.operation.locator('.callout-warning')
    await expect(callout).toHaveText(uncertainCopy)
    await expect(wallet.operation.locator('.operation-head .badge')).toHaveText(
      'Checking signature delivery',
    )
    await expect(wallet.operation.locator('.step[aria-current="step"]')).toHaveText(
      'Review and sign (uncertain)',
    )

    // Re-reading keeps it uncertain; nothing offers a second signature, a retry or a cancel.
    await wallet.checkStatus()
    await expect(callout).toHaveText(uncertainCopy)

    for (const name of ['Sign with passkey', 'Review updated quote', 'Cancel', 'Back'])
      await expect(wallet.button(name)).toHaveCount(0)

    expect(writes).toEqual([`POST /api/operations/${id}/signature`])
  })

  test('Dismiss receipt hides the view only; Activity reopens the same receipt', async ({
    wallet,
    page,
  }) => {
    const id = await openSendReview(wallet)
    await wallet.button('Sign with passkey').click()
    await settleSend(wallet)

    const receipt = wallet.operation.locator('.receipt')
    const link = receipt.getByRole('link', { name: 'View on Tempo Explorer', exact: true })
    const href = await link.getAttribute('href')
    const total = await receipt.locator('.receipt-total .figure').innerText()
    expect(href).toMatch(/0x[\da-f]{64}/)

    // The explorer is an ordinary text link that opens a new tab, with a small decorative
    // external mark (its name stays the text), never a button.
    await expect(link).not.toHaveClass(/\bbtn\b/)
    await expect(link).toHaveCSS('text-decoration-line', 'underline')
    await expect(link).toHaveCSS('box-shadow', 'none')
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link.locator('svg.icon')).toHaveAttribute('aria-hidden', 'true')

    // The close control sits in the payment card's top right, outside the receipt sheet.
    const dismiss = wallet.operation.getByRole('button', { name: 'Dismiss receipt', exact: true })
    const [card, button] = await Promise.all([
      wallet.operation.boundingBox(),
      dismiss.boundingBox(),
    ])
    expect(card!.x + card!.width - (button!.x + button!.width)).toBeLessThan(16)
    expect(button!.y - card!.y).toBeLessThan(16)
    const bare = () =>
      dismiss.evaluate((el) => {
        const s = getComputedStyle(el)
        return [s.backgroundColor, s.boxShadow, s.borderTopStyle]
      })
    expect(await bare()).toEqual(['rgba(0, 0, 0, 0)', 'none', 'none'])
    await dismiss.hover()
    expect(await bare(), 'no box on hover either').toEqual(['rgba(0, 0, 0, 0)', 'none', 'none'])

    // Its hit area still reaches past the glyph (44px): 4px outside the box hits the button.
    const outside = await dismiss.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left - 4, r.top + r.height / 2)
      return hit === el || el.contains(hit)
    })
    expect(outside, 'comfortable hit area').toBe(true)

    // Keyboard only: it is the next stop after the instruction's heading, and Enter dismisses.
    const writes = recordWrites(page)
    await wallet.operation.locator('.operation-title').focus()
    await page.keyboard.press('Tab')
    await expect(dismiss).toBeFocused()
    await expect(dismiss, 'the shared focus ring').toHaveCSS('outline-style', 'solid')
    await page.keyboard.press('Enter')

    // The view is gone and focus continues where the Send view starts; nothing was written.
    await expect(wallet.operation).toHaveCount(0)
    const touch = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
    await expect(page.locator(touch ? '.composer h2' : '#amount')).toBeFocused()
    await expect(wallet.button('Prepare for review')).toBeVisible()
    await wallet.go('Overview')
    await expect(wallet.operation).toHaveCount(0)

    // Activity keeps the original receipt, with the same transaction link.
    await wallet.go('Activity')
    await wallet.tab('Transaction history').click()
    await page.getByRole('button', { name: id, exact: true }).click()
    const reopened = wallet.details.locator('.receipt')
    await expect(reopened.locator('h3')).toHaveText('Transfer credited')
    await expect(reopened.locator('.receipt-total .figure')).toHaveText(total)
    await expect(
      reopened.getByRole('link', { name: 'View on Tempo Explorer', exact: true }),
    ).toHaveAttribute('href', href!)
    await expect(reopened.getByRole('button', { name: 'Dismiss receipt' })).toHaveCount(0)
    expect(writes).toEqual([])
    wallet.expectNoErrors()
  })
})

/** Open the sample checkout on the current scenario's world (same query: no reseed). */
async function revisitCheckout(w: Wallet) {
  await w.page.goto(`/pay/${sampleLink}${new URL(w.page.url()).search}`)
  await w.ready('shell')
  await expect(w.page.getByRole('heading', { name: 'Payment request', exact: true })).toBeVisible()
}

test.describe('checkout after earlier work', () => {
  test('a finalized deposit does not block a link; only Review payment closes it', async ({
    wallet,
    page,
  }) => {

    // Fund the payer: the deposit's receipt is final and nobody has closed it.
    await wallet.open('deposit-receipt', { epoch: EPOCH, path: '/deposit' })
    await expect(wallet.operation.locator('.receipt h3')).toHaveText('Deposit issued')
    await revisitCheckout(wallet)
    await expect(page.getByText(checkoutBlocked)).toHaveCount(0)
    await expect(wallet.button('Review payment')).toBeEnabled()

    // Return to the deposit itself: Overview intentionally closes finished instructions.
    const writes = recordWrites(page)
    await page.goBack()
    await wallet.ready('snapshot')
    await expect(wallet.operation.locator('.receipt h3')).toHaveText('Deposit issued')
    expect(writes).toEqual([])

    // The explicit next submit closes the finalized deposit and prepares the link payment.
    await revisitCheckout(wallet)
    await wallet.button('Review payment').click()
    await expect(wallet.review).toBeVisible()
    await expect(wallet.operation).toHaveCount(1)
    await expect(wallet.operation.locator('.operation-title')).toHaveText(/^Pay 4\.2\b/)
    await expect(page.locator('.receipt')).toHaveCount(0)
    expect(writes).toEqual([`POST /api/links/${sampleLink}/payments`])
  })

  for (const scenario of ['uncertain', 'send-handed-off', 'send-submitted'] as const)
    test(`${scenario}: unresolved work still blocks a link payment`, async ({ wallet, page }) => {
      await wallet.open(scenario, { epoch: EPOCH })
      const writes = recordWrites(page)
      await revisitCheckout(wallet)
      await expect(page.getByText(checkoutBlocked)).toBeVisible()
      await expect(wallet.button('Review payment')).toHaveCount(0)
      expect(writes).toEqual([])
    })
})

test.describe('touch, zoom and narrow screens', () => {
  for (const name of ['overview', 'send-form', 'send-review', 'checkout'] as const)
    test(`${name}: phone controls are comfortable touch targets`, async ({
      wallet,
      page,
    }, info) => {
      test.skip(!info.project.name.startsWith('phone'), 'touch screens only')
      await screens[name]!(wallet)
      const small = await page.locator('.btn, .tab, .quick-action, a.btn').evaluateAll((els) =>
        els
          .filter((el) => el.checkVisibility() && el.getBoundingClientRect().width > 0)
          .map((el) => {
            const r = el.getBoundingClientRect()
            const link = el.classList.contains('btn-link')
            const square = el.classList.contains('btn-square')
            const least = link ? 24 : square ? 32 : 44
            return r.height < least ? `${Math.round(r.height)}px "${el.textContent}"` : ''
          })
          .filter(Boolean),
      )
      expect(small).toEqual([])
    })

  for (const name of ['send-receipt', 'redeem-paid', 'details-receipt', 'checkout-review'])
    test(`${name}: reflows at 320px and at 200% zoom`, async ({ wallet, page }, info) => {
      test.skip(info.project.name !== 'desktop', 'one engine at forced widths')
      await screens[name]!(wallet)

      // 320 CSS px is WCAG reflow; 640 x 450 is a 1280 x 900 window zoomed to 200%.
      for (const [width, height] of [
        [320, 640],
        [640, 450],
      ] as const) {
        await page.setViewportSize({ width, height })
        await settle(page)
        await expectNoLayoutIssues(page)
      }
    })
})
