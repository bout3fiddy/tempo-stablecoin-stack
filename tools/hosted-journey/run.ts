// Payments through the public wallet at https://demousd.example: two fresh passkey wallets make a $10
// deposit, a sponsored 1 demoUSD send and a $3 redemption, each checked against finalized
// Moderato logs, the wallet history and the operator balance sheet at desktop and phone widths.
// It moves real testnet tokens. Run it with `./deploy.sh journey`, which supplies the published
// manifest and deployed revision and gives each run a private journal. A rerun uses new wallets.
// With JOURNEY_ORIGIN=http://localhost:PORT it pays through the local stack instead (local/run.sh),
// whose reports need the operator: also pass ADMIN_CREDENTIAL, the contents of /state/operator.
import type { Browser, Page } from '@playwright/test'
import { isAddressEqual } from 'viem'
import { Abis } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import {
  bankDelta,
  dashboardRole,
  inspect,
  openDashboard,
  verifyPool,
} from '../local-journey/admin.ts'
import { alias, button, inputAmount, screen } from '../local-journey/browser.ts'
import {
  balances,
  finalized,
  reader,
  rpc,
  verify,
  type Claim,
  type Client,
  type Wallets,
} from '../local-journey/chain.ts'
import { check, createJournal, Refusal, type Journal, type Pins } from '../local-journey/safety.ts'
import {
  create,
  displayBalance,
  openPinnedWallet,
  returnToWallet,
  submit,
} from '../local-journey/wallet.ts'
import { launch, options, origin } from './config.ts'
import { desktop, phone, receipt, recipientHistory, senderHistory } from './views.ts'

type Screen = Awaited<ReturnType<typeof screen>>

async function deployment(client: Client, p: Pins) {
  const health = await fetch(`${origin}/health/ready`, {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  await health.body?.cancel()
  check(health.status === 204, 'Hosted service is not ready')
  await finalized(client, p.block, p.blockHash)
  const head = await finalized(client)
  const ctl = { address: p.controller, abi: controllerAbi, blockNumber: head.number } as const
  check(
    isAddressEqual(await client.readContract({ ...ctl, functionName: 'token' }), p.token) &&
      isAddressEqual(await client.readContract({ ...ctl, functionName: 'issuer' }), p.issuer) &&
      (await client.readContract({
        address: p.token,
        abi: Abis.tip20,
        blockNumber: head.number,
        functionName: 'decimals',
      })) === 6,
    'Incorrect public deployment',
  )
}

async function newWallet(
  browser: Browser,
  p: Pins,
  journal: Journal,
  role: 'sender' | 'recipient',
) {
  const wallet = await screen(browser, origin, p, journal, role)
  await wallet.page.setViewportSize(desktop)
  await openPinnedWallet(wallet, origin)
  const owner = await create(wallet)
  journal.append('created-wallet', { role, owner })
  await returnToWallet(wallet.page, owner)
  await displayBalance(wallet.page, 0n)
  journal.append('returned-wallet', { role, owner })
  return { wallet, owner }
}

async function bankViews(page: Page, claims: Claim[]) {
  await page.bringToFront()
  await page.getByRole('tab', { name: 'Balance sheet', exact: true }).click()
  const closed = page.locator('#line-cash:not([open]) > summary')

  if (await closed.count()) await closed.click()

  for (const viewport of [desktop, phone]) {
    await page.setViewportSize(viewport)

    for (const c of claims) {
      if (!c.bankId) continue

      await page.locator(`#op-${c.id}`).getByText(c.bankId, { exact: true }).waitFor()
    }
  }
}

interface Participants {
  w: Wallets
  sender: Screen
  recipient: Screen
  admin: Page
}

async function verifyHostedHistoryAndAdmin(
  actors: Participants,
  claims: Claim[],
  journal: Journal,
) {
  const { w, sender, admin } = actors
  await sender.page.bringToFront()
  await button(sender.page, 'Overview').click()
  await returnToWallet(sender.page, w.sender)

  for (const narrow of [false, true]) {
    await senderHistory(sender.page, w, claims, narrow)
    journal.append('reopened-sender-history', {
      ids: claims.map((c) => c.id),
      viewport: narrow ? phone : desktop,
    })
  }

  await bankViews(admin, claims)
  await admin.getByRole('tab', { name: 'Holders', exact: true }).click()
  await admin.locator(`[data-wallet="${w.sender.toLowerCase()}"] a[href^="#holder-"]`).click()
  const history = admin.locator(`[data-holder="${w.sender.toLowerCase()}"]`)

  for (const claim of claims.filter((c) => c.bankId))
    await history.locator(`a[href="#op-${claim.id}"]`).waitFor()

  journal.append('bank-views', {
    viewports: [desktop, phone],
    ids: claims.filter((c) => c.bankId).map((c) => c.bankId),
  })
}

async function payments(client: Client, p: Pins, journal: Journal, actors: Participants) {
  const { w, sender, recipient, admin } = actors
  let snapshot = await balances(client, p, w)
  check(snapshot.sender === 0n, 'Require fresh sender wallet')
  check(snapshot.recipient === 0n, 'Require fresh recipient wallet')
  check(snapshot.sponsor > 0n, 'Require funded sponsor')
  const baseline = await inspect(admin, client, p, w, snapshot, p.block, [])
  journal.append('baseline', { public: snapshot, admin: baseline })
  const claims: Claim[] = []

  for (const kind of ['deposit', 'transfer', 'redemption'] as const) {
    check(!admin.isClosed(), 'Lost admin page')
    check(!recipient.page.isClosed(), 'Lost recipient page')
    check(sender.isPinned(), 'Lost guarded sender session')
    journal.append('intent', {
      kind,
      ...w,
      amount: inputAmount[kind],
      alias: kind === 'transfer' ? undefined : alias,
    })
    const id = await submit(sender, p, w, kind, journal)
    const c = await receipt(sender.page.locator('.operation .receipt'), w, kind, id)
    journal.append('wallet-receipt', c)
    check(
      !claims.some(
        (prior) =>
          prior.id === id ||
          prior.hash === c.hash ||
          prior.ref === c.ref ||
          (c.bankId && prior.bankId === c.bankId),
      ),
      'Reused payment evidence',
    )
    check(kind === 'deposit' || c.feeUnits <= 100_000n, 'Fee above sponsorship limit')
    claims.push(c)
    const { after, events } = await verify(client, p, w, c, snapshot)
    journal.append('finalized', { id, events, public: after })
    await displayBalance(sender.page, after.sender)
    check((await button(sender.page, 'Done').count()) === 0, 'Unexpected dismissal action')

    if (kind === 'transfer') {
      check(events.transfer !== undefined, 'No verified transfer log')
      await recipientHistory(recipient.page, w, c, events.transfer)
      journal.append('recipient-movement', {
        id,
        hash: c.hash,
        log: events.transfer,
        viewport: phone,
      })
    }

    const cut = await inspect(
      admin,
      client,
      p,
      w,
      after,
      after.number,
      claims.filter((claim) => claim.bankId),
    )
    bankDelta(baseline, cut, kind)
    journal.append('ledger', { id, ...cut })
    snapshot = after
  }

  await verifyHostedHistoryAndAdmin(actors, claims, journal)
}

async function run() {
  const { build, dir, pins } = options(process.env)
  const journal = createJournal(dir)
  let browser: Browser | undefined
  const timeout = setTimeout(() => {
    void browser?.close().catch(() => {})
  }, 10 * 60_000)

  try {
    journal.append('start', {
      origin,
      build,
      manifest: pins.digest,
      chainId: 42431,
      rpc,
      token: pins.token,
      controller: pins.controller,
      sponsor: pins.sponsor,
    })
    const client = reader()
    await deployment(client, pins)
    browser = await launch()

    const recipient = await newWallet(browser, pins, journal, 'recipient')
    const viewer = await screen(browser, origin, pins, journal, dashboardRole())
    await viewer.page.setViewportSize(desktop)
    await openDashboard(viewer.page, origin)
    journal.append('public-pool', await verifyPool(viewer.page, client, pins))
    const sender = await newWallet(browser, pins, journal, 'sender')
    const w = { sender: sender.owner, recipient: recipient.owner }
    check(
      new Set([
        ...Object.values(w),
        pins.sponsor,
        pins.issuer,
        pins.token,
        pins.feeToken,
        pins.controller,
      ]).size === 7,
      'Overlapping wallet roles',
    )
    await payments(client, pins, journal, {
      w,
      sender: sender.wallet,
      recipient: recipient.wallet,
      admin: viewer.page,
    })
    journal.append('ready-for-review')
    console.log('All three payments finalized and reconciled.')
  } catch (error) {

    // Refusals have fixed messages. Third-party errors can contain request bodies or DOM text.
    const reason = error instanceof Refusal ? error.message : 'Required evidence unavailable'
    journal.append('incomplete', { reason })
    process.exitCode = 1
    console.error(`Incomplete (${reason}). The service still settles anything already submitted.`)
  } finally {
    clearTimeout(timeout)

    try {
      await browser?.close()
    } finally {
      journal.close()
    }
  }
}

// Standalone host command, never registered in a suite. Browser exceptions may contain secrets.
await run().catch(() => {
  process.exitCode = 1
  console.error('Run refused or interrupted; see the journal.')
})
