import assert from 'node:assert/strict'
import AxeBuilder from '@axe-core/playwright'
import type { Browser, Locator, Page } from '@playwright/test'
import { build } from 'vite'
import type {} from './browser'

export const origin = 'https://localhost'
export const token = '0x20c0000000000000000000000000000000000001'

const deployment = {
  chainId: 42431,
  decimals: 6,
  token,
  controller: '0x20c0000000000000000000000000000000000002',
  sponsor: '0x20c0000000000000000000000000000000000003',
  explorer: 'https://explore.testnet.tempo.xyz',
  maxFeeUnits: '10000',
}

export async function site(page: Page, pin = deployment) {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: {
        entry: { driver: 'integration/recovery-ui/browser.tsx', wallet: 'web/main.tsx' },
        formats: ['es'],
        fileName: (_format, entry) => `${entry}.js`,
      },
    },
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
      'import.meta.env.VITE_DEMOUSD_DEPLOYMENT': JSON.stringify(JSON.stringify(pin)),
    },
  })
  const output = Array.isArray(bundle) ? bundle[0] : bundle
  assert.ok(output && 'output' in output)
  const scripts = new Map<string, string>(
    output.output.flatMap((file) =>
      file.type === 'chunk' ? [[`/${file.fileName}`, file.code] as const] : [],
    ),
  )
  const css = output.output.find((file) => file.type === 'asset' && file.fileName.endsWith('.css'))
  assert.ok(scripts.has('/driver.js') && scripts.has('/wallet.js') && css?.type === 'asset')
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())

    if (url.origin !== origin) return route.abort()

    const script = scripts.get(url.pathname)

    if (script)
      return route.fulfill({
        contentType: 'application/javascript',
        body: script,
      })

    if (url.pathname === '/api/deployment') return route.fulfill({ json: pin })

    if (url.pathname === '/api/identity/session') return route.fulfill({ status: 401 })

    if (
      !['/', '/settings', '/recover', '/recover/action', '/recovery/mail', '/send', '/redeem'].includes(
        url.pathname,
      )
    )
      return route.abort()

    return route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html>' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        `<style>${css.source}</style><main id="root"></main>` +
        `<script type="module" src="/${url.pathname === '/' ? 'driver' : 'wallet'}.js"></script>`,
    })
  })
  page.setDefaultTimeout(10_000)
  await page.goto(origin)
}

// A 320 px wide phone page in its own context. axe-core finishes each audit in a scratch page
// of the audited page's context, which Playwright allows only for browser.newContext() contexts,
// not for the implicit context behind browser.newPage().
export async function phonePage(browser: Browser, height: number) {
  const context = await browser.newContext({ viewport: { width: 320, height } })
  return context.newPage()
}

// Machine-checkable accessibility evidence for one recovery surface in its current state: axe-core
// WCAG 2.2 A/AA rules plus best practices inside `selector`, and no sideways scrolling. This finds
// missing names, roles, labels, invalid ARIA, contrast and target-size failures only. It cannot
// tell whether the wording is understood, whether focus order feels right, or what a real screen
// reader announces; no person or assistive technology took part in producing this evidence.
export async function audit(page: Page, selector: string, state: string) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .include(selector)
    .analyze()
  const found = violations.map(
    (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`,
  )
  assert.deepEqual(found, [], `${state}: accessibility violations`)
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  assert.ok(fits, `${state}: the page scrolls sideways`)
}

// True once keyboard focus is on this element, so the next key press acts there. React moves focus
// in an effect after the render that shows the element, so wait a bounded moment for it.
export async function focused(locator: Locator) {
  const element = await locator.elementHandle()
  assert.ok(element, 'focus target is missing')

  try {
    await locator
      .page()
      .waitForFunction((target) => target === document.activeElement, element, { timeout: 2_000 })
    return true
  } catch {
    return false
  } finally {
    await element.dispose()
  }
}

// What a screen reader reads after the field's name: the text of its aria-describedby targets.
export async function description(locator: Locator) {
  return locator.evaluate((element) =>
    (element.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' '),
  )
}

export async function noStorage(page: Page) {
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0)
}

// Where the signed-out recovery page keeps the request this browser has open (web/recovery/
// client.ts). A journey that starts mid-request puts it there, as an earlier visit would have.
export const openRequest = 'demousd.recovery.v1:signed-out'

export async function reopen(page: Page, wallet: string, operation: string) {
  if (new URL(page.url()).origin !== origin) await page.goto(origin + '/recover')

  await page.evaluate(
    ([key, value]) => localStorage.setItem(key!, value!),
    [openRequest, JSON.stringify({ operation, action: 'replace', wallet })],
  )
  await page.goto(origin + '/recover')
}

// The open request is the only thing recovery keeps in this browser.
export async function onlyOpenRequest(page: Page, operation: string) {
  const kept = await page.evaluate(() => ({ ...localStorage }))
  assert.deepEqual(Object.keys(kept), [openRequest])
  assert.equal(JSON.parse(kept[openRequest]!).operation, operation)
  assert.equal(await page.evaluate(() => sessionStorage.length), 0)
}
