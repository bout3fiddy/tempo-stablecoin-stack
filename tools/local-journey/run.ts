import type { Browser } from '@playwright/test'
import { isAddressEqual } from 'viem'
import { Abis } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import { bankDelta, dashboardRole, inspect, openDashboard, verifyPool } from './admin.ts'
import { button, launch, screen } from './browser.ts'
import { balances, finalized, reader, rpc, verify, type Claim } from './chain.ts'
import { check, createJournal, explorer, options, readManifest, Refusal } from './safety.ts'
import {
  create,
  displayBalance,
  openPinnedWallet,
  readClaim,
  returnToWallet,
  submit,
} from './wallet.ts'

type Client = ReturnType<typeof reader>
type Manifest = ReturnType<typeof readManifest>
type Journal = ReturnType<typeof createJournal>
type Screen = Awaited<ReturnType<typeof screen>>
type Balances = Awaited<ReturnType<typeof balances>>

async function verifyLiveDeployment(client: Client, p: Manifest) {
  await finalized(client, p.block, p.blockHash)
  const head = await finalized(client)
  const ctl = { address: p.controller, abi: controllerAbi, blockNumber: head.number } as const
  const token = await client.readContract({ ...ctl, functionName: 'token' })
  const issuer = await client.readContract({ ...ctl, functionName: 'issuer' })
  const decimals = await client.readContract({
    address: p.token,
    abi: Abis.tip20,
    blockNumber: head.number,
    functionName: 'decimals',
  })
  check(isAddressEqual(token, p.token), 'Incorrect live deployment: token mismatch')
  check(isAddressEqual(issuer, p.issuer), 'Incorrect live deployment: issuer mismatch')
  check(decimals === 6, 'Incorrect live deployment: decimals mismatch')
}

async function verifyTransferHistory(
  senderScreen: Screen,
  receiver: Screen,
  w: { sender: `0x${string}`; recipient: `0x${string}` },
  claim: Claim,
  after: Balances,
  id: string,
  enter: (name: string) => void,
) {
  const { page } = senderScreen
  enter('return-to-transfer-receipt')
  await button(page, 'Overview').click()
  await returnToWallet(page, w.sender)
  await page.getByRole('tab', { name: 'Transaction history' }).click()

  // One history entry: the send rides on its proven log; no second row for that log.
  const panel = '[role="tabpanel"]:not([hidden])'
  const entries = page.locator(`${panel} [data-entry]`)
  check(
    (await entries.filter({ has: button(page, id) }).count()) === 1,
    'Transfer not listed once in the unified history',
  )
  check(
    (await page.locator(`${panel} [data-entry="op:${id}"]`).count()) === 1,
    'Transfer operation row missing in unified history',
  )
  check(
    (await page.locator(`${panel} [data-entry^="log:${claim.hash}:"]`).count()) === 0,
    'Duplicate transfer log row present in unified history',
  )
  await button(page, id).click()
  const reopened = await readClaim(
    page.locator('[aria-label="Operation details"] .receipt'),
    w,
    'transfer',
    id,
  )
  check(reopened.hash === claim.hash, 'Receipt hash changed')
  check(reopened.ref === claim.ref, 'Receipt ref changed')
  check(reopened.block === claim.block, 'Receipt block changed')
  check(reopened.feeUnits === claim.feeUnits, 'Receipt feeUnits changed')
  check(reopened.payer === claim.payer, 'Receipt payer changed')
  check(reopened.feeToken === claim.feeToken, 'Receipt feeToken changed')
  await button(page, 'Close details').click()
  await receiver.page.bringToFront()
  await receiver.page.reload()
  await displayBalance(receiver.page, after.recipient)
}

async function runPayments(
  config: ReturnType<typeof options>,
  client: Client,
  p: Manifest,
  journal: Journal,
  senderScreen: Screen,
  receiver: Screen,
  viewer: Screen,
  w: { sender: `0x${string}`; recipient: `0x${string}` },
  baseline: Awaited<ReturnType<typeof inspect>>,
  initial: Balances,
  enter: (name: string) => void,
) {
  let snapshot = initial
  const claims: Claim[] = []
  const { page } = senderScreen

  for (const kind of ['deposit', 'transfer', 'redemption'] as const) {
    if (config.sendOnly && kind === 'redemption') break

    enter(`${kind}-instruction`)
    const id = await submit(senderScreen, p, w, kind, journal)
    enter(`${kind}-receipt`)
    const claim = await readClaim(page.locator('.operation .receipt'), w, kind, id)
    journal.append('wallet-receipt', { ...claim, explorer: `${explorer}/tx/${claim.hash}` })
    check(
      !claims.some(
        (c) =>
          c.hash === claim.hash ||
          c.id === id ||
          c.ref === claim.ref ||
          (c.bankId && c.bankId === claim.bankId),
      ),
      'Reused evidence',
    )
    claims.push(claim)
    enter(`${kind}-finality`)
    const { after, events } = await verify(client, p, w, claim, snapshot)
    journal.append('verified-on-chain', { kind, events, public: after })
    await displayBalance(page, after.sender)

    if (kind === 'transfer')
      await verifyTransferHistory(senderScreen, receiver, w, claim, after, id, enter)

    enter(`${kind}-admin`)
    const bankSources = claims.filter((c) => c.kind !== 'transfer')
    const admin = await inspect(viewer.page, client, p, w, after, after.number, bankSources)
    bankDelta(baseline, admin, kind)
    journal.append('verified-admin', { kind, ...admin })
    snapshot = after

    if (kind !== 'deposit')
      journal.append('evidence-ready-for-review', { gate: kind === 'transfer' ? 1 : 2 })
  }
}

async function registerWallets(
  browser: Browser,
  config: ReturnType<typeof options>,
  client: ReturnType<typeof reader>,
  p: ReturnType<typeof readManifest>,
  journal: Journal,
  enter: (name: string) => void,
) {
  enter('wallet-deployment')
  const receiver = await screen(browser, config.origin, p, journal, 'recipient')
  await openPinnedWallet(receiver, config.origin)
  enter('public-dashboard')
  const viewer = await screen(browser, config.origin, p, journal, dashboardRole())
  await openDashboard(viewer.page, config.origin)
  journal.append('public-pool', await verifyPool(viewer.page, client, p))
  enter('recipient-registration')
  const recipient = await create(receiver)
  journal.append('recipient-created', { recipient })
  await displayBalance(receiver.page, 0n)
  enter('sender-registration')
  const senderScreen = await screen(browser, config.origin, p, journal, 'sender')
  await openPinnedWallet(senderScreen, config.origin)
  const sender = await create(senderScreen)
  journal.append('sender-created', { sender })
  const w = { sender, recipient }
  check(
    new Set([sender, recipient, p.sponsor, p.issuer, p.token, p.feeToken, p.controller]).size === 7,
    'Overlapping wallet roles',
  )
  enter('return-and-reload')
  await returnToWallet(senderScreen.page, sender)
  await displayBalance(senderScreen.page, 0n)
  return { receiver, viewer, senderScreen, w }
}

async function run() {
  const config = options(process.env)
  const p = readManifest(config.manifest)
  const journal = createJournal(config.dir)
  let stage = 'deployment'
  let browser: Browser | undefined
  const deadline = Date.now() + 10 * 60_000
  const watchdog = setTimeout(() => void browser?.close().catch(() => {}), 10 * 60_000)
  const enter = (name: string) => {
    check(Date.now() < deadline, 'Journey deadline exceeded')
    stage = name
    journal.append('stage', { stage })
  }

  try {
    journal.append('start', {
      origin: config.origin,
      revision: config.revision,
      chainId: 42431,
      manifest: p.digest,
      rpc,
      token: p.token,
      controller: p.controller,
      sponsor: p.sponsor,
    })
    const client = reader()
    await verifyLiveDeployment(client, p)
    enter('chromium')
    browser = await launch(config.origin)
    const { receiver, viewer, senderScreen, w } = await registerWallets(
      browser,
      config,
      client,
      p,
      journal,
      enter,
    )
    enter('baseline')
    const snapshot = await balances(client, p, w)
    check(snapshot.sender === 0n, 'Expected fresh sender wallet')
    check(snapshot.recipient === 0n, 'Expected fresh recipient wallet')
    check(snapshot.sponsor > 0n, 'Expected funded sponsor')
    const baseline = await inspect(viewer.page, client, p, w, snapshot, p.block, [])
    journal.append('baseline', { public: snapshot, admin: baseline })
    await runPayments(
      config,
      client,
      p,
      journal,
      senderScreen,
      receiver,
      viewer,
      w,
      baseline,
      snapshot,
      enter,
    )
    console.log('Evidence collected in journey.jsonl. Independent verification is still required.')
  } catch (error) {
    const reason = error instanceof Refusal ? error.message : 'Required evidence unavailable'
    journal.append('unavailable', { stage, reason })
    console.error(`Stopped at ${stage}. Reconcile the journal; do not resubmit.`)
    process.exitCode = 1
  } finally {
    clearTimeout(watchdog)

    try {
      await browser?.close()
    } finally {
      journal.close()
    }
  }
}

// Standalone host entry point only. No live journey is registered with a test runner.
await run().catch(() => {
  console.error(
    'Run refused. Check explicit options, manifest, private directory and prior journal.',
  )
  process.exitCode = 1
})
