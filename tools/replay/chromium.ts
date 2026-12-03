import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Browser } from '@playwright/test'
import { handlers } from '../../server/main/composition.ts'
import { required } from '../../server/main/config.ts'
import { standalone } from '../../server/main/index.ts'
import { runListener } from '../../server/main/listener.ts'
import { address, uuid } from '../../web/values.ts'
import { login } from '../local-journey/admin.ts'
import { button, launch, screen } from '../local-journey/browser.ts'
import { checkBrowserEnvironment, type Journal } from '../local-journey/safety.ts'
import { create, openPinnedWallet, readClaim, submit, value } from '../local-journey/wallet.ts'
import { amount, launchSettings, load, settings, type Kind, type Original } from './evidence.ts'
import { newRun, runStages } from './live.ts'
import { system } from '../../shared/runtime/index.ts'
import { connect } from '../../chain/deploy/network.ts'
import { Journal as FeeJournal } from '../../server/admin/amm-journal.ts'
import { runtimeOperations } from '../../server/admin/amm-service.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { configuredSink } from '../../server/observability/sinks.ts'

type Launch = ReturnType<typeof launchSettings>
type Screen = Awaited<ReturnType<typeof screen>>

// Only after the owning listener has acknowledged bind. Only readiness GETs may be retried.
async function ready(port: number) {
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`http://127.0.0.1:${port}/health/ready`, {
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    })

    if (r.status === 204) return

    assert.equal(r.status, 503)
    await r.body?.cancel()
    await sleep(250)
  }

  throw Error('Listener not ready')
}

// Enrollment and final inspection have no payment POSTs or scheduled service workers. Acquire
// exactly the same lifetime fence as a submit child and drain before returning to the supervisor.
async function view(config: Launch, signal: AbortSignal, action: () => Promise<void>) {
  const stop = new AbortController()
  const deadline = AbortSignal.timeout(120000)
  const lifetime = AbortSignal.any([signal, stop.signal, deadline])
  await standalone(lifetime, async (c) => {
    for (const role of ['token', 'sponsor', 'controller', 'issuer', 'feeToken'] as const)
      assert.equal(address(c.p[role]), config.pins[role])

    const app = await handlers(
      c.db,
      c.p,
      c.client,
      c.service,
      c.operator,
      {
        origin: config.origin,
        rpId: 'localhost',
        credential: required(system.env, 'ADMIN_CREDENTIAL'),
        runtime: system,
      },
      new Diagnostics(configuredSink(system.env), system),
      () => runtimeOperations(system, connect(), (dir) => new FeeJournal(dir)),
    )
    const probe = async () => {
      await c.db.transaction((tx) => tx.query('SELECT 1'))
    }
    let browserWork: Promise<void> | undefined
    let completed = false

    try {
      await runListener(
        { hostname: '127.0.0.1', port: config.port },
        (req) => {
          const path = new URL(req.url).pathname

          if (
            req.method !== 'GET' &&
            !(
              req.method === 'POST' &&
              [
                '/api/identity/session',
                '/api/identity/challenge',
                '/api/operator/session',
              ].includes(path)
            )
          )
            return new Response(null, { status: 403 })

          return app.fetch(req)
        },
        [probe],
        probe,
        lifetime,
        () => {
          browserWork = ready(config.port)
            .then(action)
            .then(() => {
              completed = true
            })
            .catch(() => {})
            .finally(() => stop.abort())
        },
        { runtime: system },
      )
    } finally {
      await browserWork
    }

    deadline.throwIfAborted()
    signal.throwIfAborted()
    assert.ok(completed)
  })
}

async function verifyReceipt(
  s: Screen,
  config: Launch,
  sender: ReturnType<typeof address>,
  kind: Kind,
  journal: Journal,
) {
  const original = load<Original>(config.dir, kind + '-original')

  // History is durable even after the wallet is ready for another instruction.
  await s.page.getByRole('tab', { name: 'Transaction history' }).click()
  await button(s.page, original.id).click()
  const details = s.page.getByRole('region', { name: 'Operation details' })
  assert.equal(uuid(await details.locator('p.mono').innerText()), original.id)
  const claim = await readClaim(
    details.locator('.receipt'),
    {
      sender,
      recipient: address(config.recipient),
    },
    kind,
    original.id,
    BigInt(amount[kind]) * 1000000n,
  )
  const phase = { deposit: 'recover', redemption: 'recheck', transfer: 'submit' }[kind]
  const done = load<{ sql: { bank: string | null }; hash: string }>(config.dir, `${kind}-${phase}`)
  assert.equal(claim.hash, original.hash)
  assert.equal(claim.hash, done.hash)
  assert.equal(claim.ref, original.ref)
  assert.equal(claim.bankId, done.sql.bank)
  journal.append('terminal-wallet-receipt', {
    kind,
    id: original.id,
    hash: claim.hash,
    bank: claim.bankId,
  })

  await button(s.page, 'Close details').click()
}

async function run() {
  const config = launchSettings(process.env)
  checkBrowserEnvironment(process.env)
  assert.ok(!process.env.RECOVERY_OWNER, 'Automated mode enrolls its own fresh passkey')
  const journal = newRun(config.dir)
  const stop = new AbortController()
  let browser: Browser | undefined
  const cancel = () => {
    stop.abort()
    void browser?.close().catch(() => {})
  }
  process.once('SIGTERM', cancel)
  process.once('SIGINT', cancel)

  try {
    journal.append('browser-start', {
      build: process.env.JOURNEY_BUILD,
      manifest: config.pins.digest,
      recipient: config.recipient,
    })
    browser = await launch(config.origin)
    const s = await screen(browser, config.origin, config.pins, journal, 'sender', amount)
    let enrolled: string | undefined
    await view(config, stop.signal, async () => {
      await openPinnedWallet(s, config.origin)
      enrolled = await create(s)
      journal.append('passkey-wallet', { owner: enrolled })
      await s.page.waitForLoadState('networkidle')
      await s.page.goto('about:blank')
    })
    assert.ok(enrolled)
    const sender = address(enrolled)
    const env = { ...process.env, RECOVERY_OWNER: sender }
    let previous: Kind | undefined
    await runStages(settings(env), env, journal, async (kind) => {
      stop.signal.throwIfAborted()
      await ready(config.port)
      await s.page.goto(config.origin)
      assert.equal(address(await s.page.locator('p.address').innerText()), sender)

      if (previous) await verifyReceipt(s, config, sender, previous, journal)

      // Observe the actual response before parking. A Playwright click can return before the
      // WebAuthn prompt or request has finished. An ambiguous response never grants a retry.

      const [id, response] = await Promise.all([
        submit(s, config.pins, { sender, recipient: address(config.recipient) }, kind, journal),
        s.page.waitForResponse(
          (r) =>
            r.request().method() === 'POST' &&
            (kind === 'deposit'
              ? r.url() === config.origin + '/api/deposits'
              : r.url().startsWith(config.origin + '/api/operations/') &&
                r.url().endsWith('/signature')),
          { timeout: 45000 },
        ),
      ])
      assert.ok(response.ok() && !(await response.finished()))

      if (kind !== 'deposit')
        assert.equal(response.url(), `${config.origin}/api/operations/${id}/signature`)

      const request = load<{ key: string }>(config.dir, kind + '-request')
      const saved = await s.page.evaluate((name) => {
        const raw = localStorage.getItem(name)

        if (!raw || raw.length > 2048) return null

        const { key, id, handedOff } = JSON.parse(raw)
        return { key, id, handedOff }
      }, `demousd:operation:v1:42431:${config.pins.token}:${sender}`)
      assert.deepEqual(saved, { key: uuid(request.key), id, handedOff: kind !== 'deposit' })
      await s.page.waitForLoadState('networkidle')
      await s.page.goto('about:blank')
      previous = kind
      return id
    })
    await view(config, stop.signal, async () => {
      await s.page.goto(config.origin)
      assert.equal(address(await s.page.locator('p.address').innerText()), sender)
      await verifyReceipt(s, config, sender, 'transfer', journal)
      const operator = await screen(browser!, config.origin, config.pins, journal, 'operator')
      await login(operator.page, config.origin, required(system.env, 'ADMIN_CREDENTIAL'))

      for (const kind of ['deposit', 'redemption'] as const) {
        const o = load<Original>(config.dir, kind + '-original')
        const row = operator.page.locator(`section[id="op-${o.id}"]`)
        const bank =
          kind === 'deposit'
            ? o.credit
            : load<{ effect: string }>(config.dir, 'redemption-cut').effect

        // The source is labelled evidence in the balance sheet's collapsed Bank cash line.
        await row.waitFor({ state: 'attached' })
        assert.equal(await value(row, 'Bank receipt'), uuid(bank))
        assert.equal(await value(row, 'Cash movement'), `${kind === 'deposit' ? 200 : -100} cents`)
        assert.equal(
          await row.locator('a').getAttribute('href'),
          `https://explore.testnet.tempo.xyz/tx/${o.hash}`,
        )
      }

      journal.append('operator-sources-checked')
    })
    journal.append('ready-for-host-review')
  } catch (error) {
    journal.append('stopped-reconcile-only')
    throw error
  } finally {
    try {
      await browser?.close()
    } finally {
      journal.close()
    }

    process.off('SIGTERM', cancel)
    process.off('SIGINT', cancel)
  }
}

if (import.meta.main)
  await run().catch(() => {
    console.error('Browser replay stopped. Keep the permanent journal and ledger; reconcile only.')
    process.exitCode = 1
  })
