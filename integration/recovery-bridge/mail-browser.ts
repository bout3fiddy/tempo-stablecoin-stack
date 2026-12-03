import assert from 'node:assert/strict'
import { chromium } from '@playwright/test'
import { build } from 'vite'
import type { Hex } from 'viem'
import { landingLink, landingPath } from '../../server/recovery-bridge/landing.ts'
import { site } from '../../server/recovery-bridge/protocol.ts'

// The wallet app itself is the landing document: build it once and serve it at the mail path.
async function walletApp() {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: { wallet: 'web/main.tsx' }, formats: ['es'], fileName: () => 'wallet.js' },
    },
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  })
  const output = Array.isArray(bundle) ? bundle[0] : bundle
  assert.ok(output && 'output' in output)
  const scripts = new Map<string, string>(
    output.output.flatMap((file) =>
      file.type === 'chunk' ? [[`/${file.fileName}`, file.code] as const] : [],
    ),
  )
  const css = output.output.find((file) => file.type === 'asset' && file.fileName.endsWith('.css'))
  assert.ok(scripts.has('/wallet.js') && css?.type === 'asset')
  const html =
    `<!doctype html><style>${css.source}</style><main id="root"></main>` +
    '<script type="module" src="/wallet.js"></script>'
  return { scripts, html }
}

// Drive the real landing document and the real wallet inbox handler. Interrupt the next hop to
// the journal: recording the independent witness must not display a successful recovery decision.
export async function visitMail(
  id: string,
  token: Hex,
  fetchWallet: (request: Request) => Response | Promise<Response>,
  accepted: () => Promise<unknown>,
) {
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chromium' })

  try {
    const page = await browser.newPage()
    const wallet = await walletApp()
    const writes: string[] = []

    // The first witness reply is a 200 without a receipt: the page must stop before deciding.
    let receipt = false
    await page.route('**/*', async (route) => {
      const r = route.request()
      const url = new URL(r.url())
      assert.equal(url.origin, site)
      assert.ok(!r.url().includes(token))

      if (r.method() === 'POST') {
        writes.push(url.pathname)
        // At most the bare origin: never the landing path or its fragment.
        assert.ok([null, site + '/'].includes(await r.headerValue('referer')))

        if (url.pathname === '/api/recovery/verify-inbox') return route.abort()

        assert.equal(url.pathname, '/api/identity/recovery-inbox')

        if (!receipt) {
          receipt = true
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
        }
      } else {
        const script = wallet.scripts.get(url.pathname)

        if (script) return route.fulfill({ contentType: 'application/javascript', body: script })

        if (url.pathname === landingPath)
          return route.fulfill({ contentType: 'text/html', body: wallet.html })

        // The app's own boot reads (session, deployment): signed out and unpinned here.
        return route.fulfill({ status: 401 })
      }

      const headers = await r.allHeaders()
      headers.host = url.host
      const result = await fetchWallet(
        new Request(r.url(), {
          method: r.method(),
          headers,
          body: r.postData(),
        }),
      )
      return route.fulfill({
        status: result.status,
        headers: Object.fromEntries(result.headers),
        body: await result.text(),
      })
    })
    await page.goto(landingLink('verify-inbox', id, token).href)
    const button = page.getByRole('button', { name: 'Confirm this email' })
    await button.waitFor({ timeout: 5000 })
    assert.equal(new URL(page.url()).hash, '')
    assert.deepEqual(writes, [])
    assert.equal(await accepted(), null)
    const refused = page.getByText(/^Not confirmed\./)
    await button.click()
    await refused.waitFor({ timeout: 5000 })
    assert.deepEqual(writes, ['/api/identity/recovery-inbox'], 'no decision without a receipt')
    assert.equal(await accepted(), null)
    await button.click()

    for (let tries = 0; writes.length < 3 && tries < 100; tries++) await page.waitForTimeout(50)

    await refused.waitFor({ timeout: 5000 })
    assert.deepEqual(writes, [
      '/api/identity/recovery-inbox',
      '/api/identity/recovery-inbox',
      '/api/recovery/verify-inbox',
    ])
  } finally {
    await browser.close()
  }
}
