// Regression guards for the wallet's front end as a person uses it: every view has a URL and
// Back works, confirmations never linger, forms start empty and accept what people type, an
// unsigned review can be cancelled, phones never scroll sideways or zoom into fields, and the
// shipped bundle stays small and fast. Each block names the class of problem it keeps out.
import { gzipSync } from 'node:zlib'
import type { Page } from '@playwright/test'
import { expect, fixedWallet, peers, test, type Wallet } from './fixtures'

const views = [
  { name: 'Overview', path: '/', title: 'Overview' },
  { name: 'Activity', path: '/activity', title: 'Activity' },
  { name: 'Profile', path: '/settings', title: 'Profile and security' },
  { name: 'Deposit', path: '/deposit', title: 'Deposit' },
  { name: 'Send', path: '/send', title: 'Send' },
  { name: 'Receive', path: '/receive', title: 'Receive' },
  { name: 'Redeem', path: '/redeem', title: 'Redeem' },
] as const

const phone = () => test.info().project.name.startsWith('phone')

/** Every document load this page made, counted by a marker that only a new document loses. */
async function markDocument(page: Page) {
  await page.evaluate(() => Object.assign(window, { __sameDocument: true }))
}
const sameDocument = (page: Page) =>
  page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true)

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/

/** Deposit from the form; resolves once the request is bound to its operation ID. */
async function deposit(wallet: Wallet, amount: string) {
  if (!(await wallet.page.getByLabel('Amount in USD').isVisible())) await wallet.go('Deposit')

  await wallet.page.getByLabel('Amount in USD').fill(amount)
  await wallet.button('Confirm deposit').click()
}

async function depositBound(wallet: Wallet, amount: string) {
  await deposit(wallet, amount)
  await expect(wallet.operation.locator('> p.mono')).toHaveText(uuid)
}

// ── URLs and history ────────────────────────────────────────────────────────────────────────

test.describe('every view has a URL and Back works', () => {
  test('choosing a view pushes its URL; Back and Forward move between views in one document', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await markDocument(page)
    const visited: string[] = []

    for (const v of views.slice(1)) {
      await wallet.go(v.name)
      await expect(page).toHaveURL(new RegExp(`${v.path}$`))
      await expect(page).toHaveTitle(`${v.title} – demoUSD`)
      visited.push(v.path)
    }

    for (const path of visited.slice(0, -1).reverse()) {
      await page.goBack()
      await expect(page).toHaveURL(new RegExp(`${path}$`))
    }

    await page.goBack()
    await expect(page).toHaveTitle('Overview – demoUSD')
    await page.goForward()
    await expect(page).toHaveTitle('Activity – demoUSD')
    expect(await sameDocument(page), 'Back and Forward never reload the app').toBe(true)
  })

  for (const v of views)
    test(`${v.path} opens ${v.title} directly and keeps it on reload`, async ({ wallet, page }) => {
      await wallet.open('funded', { path: v.path })
      await expect(page).toHaveTitle(`${v.title} – demoUSD`)
      await expect(page.getByRole('heading', { level: 1, name: v.title })).toBeAttached()
      await wallet.reload()
      await expect(page).toHaveTitle(`${v.title} – demoUSD`)
    })

  test('navigation items are real links, so they open in a new tab too', async ({ wallet }) => {
    await wallet.open('funded')
    await wallet.openMenu()

    for (const v of views)
      await expect(wallet.nav.getByRole('link', { name: v.name, exact: true })).toHaveAttribute(
        'href',
        v.path,
      )
  })

  test('the old /#activity link opens Activity at its own URL', async ({ wallet, page }) => {
    await wallet.open('funded', { hash: '#activity' })
    await expect(page).toHaveTitle('Activity – demoUSD')
    await expect(page).toHaveURL(/\/activity$/)
  })

  test('an unknown address shows a page-not-found view with a way home, as a 404', async ({
    wallet,
    page,
  }) => {
    wallet.allowConsole(/404 \(Not Found\)/)
    await wallet.open('funded', { path: '/nowhere', ready: 'shell' })
    await expect(page.getByRole('heading', { name: 'This page doesn’t exist.' })).toBeVisible()
    await expect(page).toHaveTitle('Page not found – demoUSD')
    const response = await page.request.get('/nowhere')
    expect(response.status()).toBe(404)
    await page.getByRole('button', { name: 'Go to overview' }).click()
    await expect(page).toHaveTitle('Overview – demoUSD')
  })

  test('opened details have a URL; Back closes them and the link reopens them', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/activity' })
    await wallet.tab('Transaction history').click()
    const id = page.locator('.activity-id button').first()
    const opId = (await id.innerText()).trim()
    await id.click()
    await expect(wallet.details).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`/activity\\?details=${opId}$`))
    await page.goBack()
    await expect(wallet.details).toHaveCount(0)
    await expect(page).toHaveURL(/\/activity$/)
    await page.goto(`/activity?details=${opId}`)
    await expect(wallet.details).toBeVisible()
    await expect(wallet.details).toContainText(opId)
  })

  test('changing view closes open details instead of carrying them along', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded', { path: '/activity' })
    await wallet.tab('Transaction history').click()
    await page.locator('.activity-id button').first().click()
    await expect(wallet.details).toBeVisible()
    await wallet.go('Deposit')
    await expect(wallet.details).toHaveCount(0)
  })
})

// ── confirmations never linger ──────────────────────────────────────────────────────────────

test.describe('a finished payment does not linger', () => {
  test('a deposit finishes on its view with one close mark; leaving closes it and the form starts empty', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await depositBound(wallet, '2.00')
    await wallet.advance(11_000)
    await expect(wallet.operation.getByRole('heading', { name: 'Deposit issued' })).toBeVisible()

    // One bare close mark in the card's top-right corner; no extra Done or New buttons.
    await expect(wallet.operation.getByRole('button')).toHaveText([''])
    await expect(wallet.operation.getByRole('button', { name: 'Dismiss receipt' })).toBeVisible()

    // Overview only ever shows work in flight.
    await wallet.go('Overview')
    await expect(wallet.operation).toHaveCount(0)
    await wallet.go('Deposit')
    await expect(wallet.operation).toHaveCount(0)
    await expect(page.getByLabel('Amount in USD')).toHaveValue('')
    await wallet.reload()
    await expect(wallet.operation).toHaveCount(0)
  })

  test('closing the receipt leaves an empty form, ready to type', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await depositBound(wallet, '3.00')
    await wallet.advance(11_000)
    await wallet.button('Dismiss receipt').click()
    await expect(wallet.operation).toHaveCount(0)
    const amount = page.getByLabel('Amount in USD')
    await expect(amount).toHaveValue('')

    if (!phone()) await expect(amount).toBeFocused()
  })

  test('a payment that finishes while the owner is elsewhere leaves nothing on Overview', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await depositBound(wallet, '4.00')
    await wallet.go('Overview')
    await expect(wallet.operation).toBeVisible()
    await wallet.advance(11_000)
    await expect(wallet.operation).toHaveCount(0)
    await wallet.go('Deposit')
    await expect(wallet.operation).toHaveCount(0)
    await expect(page.getByLabel('Amount in USD')).toHaveValue('')
  })

  for (const scenario of ['send-failed', 'redeem-expired', 'send-receipt', 'deposit-receipt'] as const)
    test(`${scenario}: a finished payment closes from the × at its top right`, async ({
      wallet,
      page,
    }) => {
      const view = scenario.startsWith('send')
        ? '/send'
        : scenario.startsWith('redeem')
          ? '/redeem'
          : '/deposit'
      await wallet.open(scenario, { path: view })
      await expect(wallet.operation).toBeVisible()
      const close = wallet.operation.getByRole('button', { name: 'Dismiss receipt' })
      const card = await wallet.operation.boundingBox()
      const mark = await close.boundingBox()
      expect(mark!.y - card!.y, 'in the top edge').toBeLessThan(48)
      expect(card!.x + card!.width - (mark!.x + mark!.width), 'at the right edge').toBeLessThan(48)
      await close.click()
      await expect(wallet.operation).toHaveCount(0)
      await expect(page.locator('.composer')).toBeVisible()
    })

  test('a status message can be dismissed and never repeats itself', async ({ wallet, page }) => {
    wallet.allowConsole(/503 \(Service Unavailable\)/)
    await wallet.open('funded')
    await wallet.control('outage', { on: true })
    await wallet.checkStatus()
    const note = page.locator('main > p.notice').first()
    await expect(note).toContainText('Wallet update unavailable.')
    const text = await note.innerText()
    const sentences = text.split(/(?<=\.)\s+/).filter(Boolean)
    expect(new Set(sentences).size, 'no sentence twice').toBe(sentences.length)
    expect(text).not.toContain('do not pay again')
    await note.getByRole('button', { name: 'Dismiss message' }).click()
    await expect(note).toHaveText('')
    await wallet.control('outage', { on: false })
  })
})

// ── forms ───────────────────────────────────────────────────────────────────────────────────

test.describe('forms start empty and accept what people type', () => {
  for (const [name, label] of [
    ['Deposit', 'Amount in USD'],
    ['Send', 'Amount in demoUSD'],
    ['Redeem', 'Amount in demoUSD'],
  ] as const)
    test(`${name} starts with an empty amount`, async ({ wallet, page }) => {
      await wallet.open('funded')
      await wallet.go(name)
      await expect(page.getByLabel(label)).toHaveValue('')
      await expect(page.locator('.composer form')).toHaveAttribute('novalidate', '')
    })

  test('an empty amount gets the form’s own message, not the browser’s', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Deposit')
    await wallet.button('Confirm deposit').click()
    await expect(page.getByRole('alert')).toHaveText('Enter an amount.')
    await expect(wallet.operation).toHaveCount(0)
  })

  for (const typed of ['  5 ', '$5', '5,00', '5.', '05.00'])
    test(`"${typed}" deposits 5.00 USD`, async ({ wallet }) => {
      await wallet.open('funded')
      await deposit(wallet, typed)
      await expect(wallet.operation.getByRole('heading', { name: 'Deposit 5.00 USD' })).toBeVisible()
    })

  test('an ambiguous amount is refused, never guessed', async ({ wallet, page }) => {
    await wallet.open('funded')
    await deposit(wallet, '1,000')
    await expect(page.getByRole('alert')).toContainText('Use a dot for decimals')
    await expect(wallet.operation).toHaveCount(0)
  })

  test('sending to your own address is refused', async ({ wallet, page }) => {
    await wallet.open('funded')
    await wallet.go('Send')
    await page.getByLabel('Amount in demoUSD').fill('1')
    await page.getByLabel('Recipient address').fill(fixedWallet)
    await wallet.button('Prepare for review').click()
    await expect(page.getByRole('alert')).toHaveText(
      'That is your own address. Enter the address you are paying.',
    )
    await expect(wallet.review).toHaveCount(0)
  })

  test('a created payment link empties the form, so Enter cannot make a duplicate', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Receive')
    const amount = page.getByLabel('Requested amount')
    await expect(amount).toHaveValue('')
    await amount.fill('2.5')
    await page.getByRole('button', { name: 'Create payment link' }).click()
    await expect(page.getByRole('heading', { name: 'Payment link for 2.5 demoUSD' })).toBeVisible()
    await expect(amount).toHaveValue('')
    await amount.press('Enter')
    await expect(page.getByRole('alert')).toHaveText('Enter an amount.')
    await expect(page.locator('.payment-links li')).toHaveCount(1)
  })

  test('a blocked form says why beside its button, with a way to the blocking payment', async ({
    wallet,
    page,
  }) => {
    await wallet.open('send-review', { path: '/deposit' })
    await expect(wallet.button('Confirm deposit')).toBeDisabled()
    const why = page.locator('.form-blocked')
    await expect(why).toContainText('Your transfer of')
    await why.getByRole('button', { name: 'Open it' }).click()
    await expect(page).toHaveTitle('Send – demoUSD')
    await expect(wallet.review).toBeVisible()
  })
})

// ── review ──────────────────────────────────────────────────────────────────────────────────

test.describe('an unsigned review can be cancelled', () => {
  test('Cancel returns to the form with what was entered and frees the other forms', async ({
    wallet,
    page,
  }) => {
    await wallet.open('funded')
    await wallet.go('Send')
    await page.getByLabel('Amount in demoUSD').fill('1.5')
    await page.getByLabel('Recipient address').fill(peers.ben)
    await wallet.button('Prepare for review').click()
    await expect(wallet.review).toBeVisible()
    await expect(wallet.review).toContainText(/expires in \d+:\d\d/)
    await wallet.go('Deposit')
    await expect(wallet.button('Confirm deposit')).toBeDisabled()
    await wallet.go('Send')
    await wallet.review.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(wallet.review).toHaveCount(0)
    await expect(page.getByLabel('Amount in demoUSD')).toHaveValue('1.5')
    await expect(page.getByLabel('Recipient address')).toHaveValue(peers.ben)
    await wallet.go('Deposit')
    await page.getByLabel('Amount in USD').fill('1.00')
    await expect(wallet.button('Confirm deposit')).toBeEnabled()
  })
})

// ── phones ──────────────────────────────────────────────────────────────────────────────────

test.describe('phones: nothing scrolls sideways, zooms in or hides', () => {
  for (const scenario of ['funded', 'long-history', 'send-receipt', 'deposit-receipt'] as const)
    for (const v of views)
      test(`${scenario} ${v.path}: no sideways scrolling`, async ({ wallet, page }) => {
        await wallet.open(scenario, { path: v.path })

        if (v.path === '/activity') await wallet.tab('Transaction history').click()

        const overflow = await page.evaluate(() => {
          const width = document.documentElement.clientWidth
          return [...document.querySelectorAll('main *')]
            .filter((e) => {
              const r = e.getBoundingClientRect()
              return r.width > 0 && (r.right > width + 1 || r.left < -1)
            })
            .map((e) => `${e.tagName.toLowerCase()}.${e.className}`)
        })
        expect(overflow).toEqual([])
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          await page.evaluate(() => document.documentElement.clientWidth),
        )
      })

  test('every field is at least 16px, so phones never zoom into it', async ({ wallet, page }) => {
    await wallet.open('funded')

    for (const name of ['Deposit', 'Send', 'Receive', 'Redeem']) {
      await wallet.go(name)
      const small = await page.evaluate(() =>
        [...document.querySelectorAll('main input, main select, main textarea')]
          .filter((e) => (e as HTMLElement).offsetParent)
          .map((e) => [e.id, parseFloat(getComputedStyle(e).fontSize)] as const)
          .filter(([, size]) => size < 16),
      )

      if (phone()) expect(small, name).toEqual([])
    }
  })

  test('opening a form on a phone does not pop the keyboard up', async ({ wallet, page }) => {
    test.skip(!phone(), 'touch screens only')
    await wallet.open('funded')

    for (const name of ['Deposit', 'Send', 'Redeem']) {
      await wallet.go(name)
      await expect(page.locator('.composer h2')).toBeFocused()
      await wallet.go('Overview')
    }
  })

  test('the menu holds every destination, and a tap outside closes it', async ({
    wallet,
    page,
  }) => {
    test.skip(!phone(), 'phone header menu only')
    await wallet.open('funded', { path: '/activity' })
    await wallet.openMenu()

    for (const v of views) await expect(wallet.button(v.name)).toBeVisible()

    expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe(
      'hidden',
    )
    await page.mouse.click(10, page.viewportSize()!.height - 10)
    await expect(wallet.button('Menu')).toHaveAttribute('aria-expanded', 'false')
  })
})

// ── speed and stability ─────────────────────────────────────────────────────────────────────

test.describe('fast and steady', () => {
  test('a finished operation is never asked about again', async ({ wallet, page }) => {
    await wallet.open('funded', { path: '/deposit' })
    await depositBound(wallet, '1.00')
    await wallet.advance(11_000)
    await expect(wallet.operation.getByRole('heading', { name: 'Deposit issued' })).toBeVisible()
    const reads: string[] = []
    page.on('request', (r) => {
      if (/\/api\/operations\//.test(r.url())) reads.push(r.url())
    })

    for (let i = 0; i < 3; i++) await wallet.advance(6_000)

    expect(reads).toEqual([])
  })

  test('a load reads the wallet once, even with a finished payment to close', async ({
    wallet,
    page,
  }) => {
    const reads: string[] = []
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === '/api/wallet') reads.push(r.url())
    })
    await wallet.open('deposit-receipt')
    await expect(wallet.operation).toHaveCount(0)
    await page.waitForTimeout(500)
    expect(reads).toHaveLength(1)
  })

  test('opening details does not move the page', async ({ wallet, page }) => {
    test.skip(phone() || page.viewportSize()!.width <= 1248, 'side by side on wide screens only')
    await wallet.open('funded', { path: '/activity' })
    await wallet.tab('Transaction history').click()
    const list = page.locator('#activity')
    const before = await list.boundingBox()
    await page.locator('.activity-id button').first().click()
    await expect(wallet.details).toBeVisible()
    expect(await list.boundingBox()).toEqual(before)
  })

  test('the largest paint lands quickly and switching views responds within a frame budget', async ({
    wallet,
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'LCP and Event Timing are Chromium APIs')
    await page.addInitScript(() => {
      const w = window as unknown as { lcp: number; slowest: number }
      w.lcp = 0
      w.slowest = 0
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.lcp = e.startTime
      }).observe({ type: 'largest-contentful-paint', buffered: true })
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.slowest = Math.max(w.slowest, e.duration)
      }).observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit)
    })
    await wallet.open('funded')

    for (const v of views) await wallet.go(v.name)

    const { lcp, slowest } = await page.evaluate(() => {
      const w = window as unknown as { lcp: number; slowest: number }
      return { lcp: w.lcp, slowest: w.slowest }
    })
    expect(lcp, 'largest contentful paint (ms)').toBeLessThan(1500)
    expect(slowest, 'slowest interaction (ms)').toBeLessThan(200)
  })

  test('the first load is small, cacheable and preloads its fonts', async ({ page, wallet }) => {
    const html = await (await page.request.get('/')).text()
    const scripts = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1]!)
    const fonts = [...html.matchAll(/rel="preload" as="font"[^>]*href="([^"]+)"/g)]
    expect(fonts.length, 'fonts are preloaded').toBeGreaterThan(0)

    await wallet.open('funded')
    const fontRequests = await page.evaluate(async () => {
      await document.fonts.ready
      return performance.getEntriesByType('resource')
        .map((entry) => new URL(entry.name).pathname)
        .filter((path) => /\.(woff2|otf)$/.test(path))
    })
    expect(new Set(fontRequests), 'first paint needs no fonts beyond its preloads').toEqual(
      new Set(fonts.map((match) => match[1])),
    )

    let total = 0

    for (const src of scripts) {
      const body = await (await page.request.get(src)).body()
      const size = gzipSync(body).length
      total += size

      if (/\/index-/.test(src)) expect(size, `${src} (gzip bytes)`).toBeLessThan(60_000)
    }

    expect(scripts.length, 'libraries load as their own cached chunks').toBeGreaterThan(1)
    expect(total, 'all scripts of the first load (gzip bytes)').toBeLessThan(210_000)
  })
})

// ── dark mode ───────────────────────────────────────────────────────────────────────────────

test.describe('dark mode keeps every mark visible', () => {
  test('the select chevron and the notice mark follow the theme', async ({ wallet, page }) => {
    await page.emulateMedia({ colorScheme: 'dark' })
    await wallet.open('funded')
    await wallet.go('Deposit')
    const contrast = await page.evaluate(() => {
      const rgb = (c: string) => c.match(/[\d.]+/g)!.slice(0, 3).map(Number)
      const lum = (c: string) => {
        const [r, g, b] = rgb(c).map((v) => {
          const s = v / 255
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
      }
      const ratio = (a: string, b: string) => {
        const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
        return (x! + 0.05) / (y! + 0.05)
      }
      const control = document.querySelector('.control:has(> select)')!
      const mark = getComputedStyle(control, '::after').backgroundColor
      const ground = getComputedStyle(document.querySelector('#target')!).backgroundColor
      const field = ground === 'rgba(0, 0, 0, 0)' ? getComputedStyle(control).backgroundColor : ground
      return ratio(mark, field)
    })
    expect(contrast, 'chevron against its field').toBeGreaterThanOrEqual(3)
  })
})
