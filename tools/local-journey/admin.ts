import { setTimeout as sleep } from 'node:timers/promises'
import type { Locator, Page } from '@playwright/test'
import { Abis, Addresses } from 'viem/tempo'
import { feeUnits, tokenUnits } from '../../shared/units.ts'
import { decimal } from '../../web/admin/format.ts'
import { address, hex, uint } from '../../web/values.ts'
import { alias, button } from './browser.ts'
import {
  balances,
  finalized,
  type Claim,
  type Client,
  type Snapshot,
  type Wallets,
} from './chain.ts'
import { check, explorer, type Pins } from './safety.ts'
import { value } from './wallet.ts'

async function signIn(page: Page, origin: string, credential: string) {
  await page.goto(`${origin}/operator`)
  check(page.url() === `${origin}/operator`, 'Missing operator screen')
  await page.getByLabel('Operator credential').fill(credential)
  await button(page, 'Sign in').click()
  await page.waitForURL(`${origin}/admin`)
  await page.getByRole('button', { name: /Sign out/ }).waitFor()
}

// The hosted reports are public and their screen stays read-only. Every other deployment answers
// 401 until an operator signs in, so there the journey is given ADMIN_CREDENTIAL (the local
// stack's is in /state/operator) and reads the reports from an operator screen, whose one
// permitted write is the sign-in.
export function dashboardRole(credential = process.env.ADMIN_CREDENTIAL) {
  return credential ? ('operator' as const) : ('viewer' as const)
}

export async function openDashboard(
  page: Page,
  origin: string,
  credential = process.env.ADMIN_CREDENTIAL,
) {
  const report = await page.goto(`${origin}/admin`)

  if (report?.status() === 401) {
    check(credential, 'Operator credential required')
    await signIn(page, origin, credential)
    await page.getByRole('heading', { name: 'Issuer balance sheet' }).waitFor()
    return
  }

  check(report?.ok() && page.url() === `${origin}/admin`, 'Missing public dashboard')
  await page.getByRole('heading', { name: 'Issuer balance sheet' }).waitFor()
  const exit = page.getByRole('link', { name: 'Sign out', exact: true })
  check((await exit.getAttribute('href')) === '/', 'Missing dashboard exit')
}

// Read the rendered block and reserve together; a live refresh must not mix two snapshots.
export async function verifyPool(page: Page, client: Client, p: Pins) {
  await page.getByRole('tab', { name: 'Fee AMM', exact: true }).click()
  const answers = page.locator('#fee-amm [data-pool-block]')
  await answers.waitFor()
  const shown = await answers.evaluate((el) => ({
    block: el.getAttribute('data-pool-block'),
    reserve: el.querySelector('[data-pool-reserve]')?.textContent?.trim().split(' ')[0],
  }))
  const number = uint(shown.block)
  check(number >= p.block, 'Pool predates the serving release')
  const pin = await finalized(client, number)
  const pool = await client.readContract({
    address: Addresses.feeManager,
    abi: Abis.feeAmm,
    functionName: 'getPool',
    args: [p.token, p.feeToken],
    blockHash: pin.hash,
    requireCanonical: true,
  })
  check(shown.reserve === decimal(feeUnits(pool.reserveValidatorToken)), 'Wrong pool reserve')
  return { ...pin, validatorUnits: pool.reserveValidatorToken }
}

// The separate recovery driver also exercises credentialed operator access.
export async function login(page: Page, origin: string, credential: string) {
  await signIn(page, origin, credential)
}

async function report(page: Page, minimum: bigint, p: Pins) {
  for (let i = 0; i < 8; i++) {
    await page.reload()
    const main = page.getByRole('main')
    const block = main
      .locator('p')
      .filter({ hasText: /^As of block / })
      .locator('strong')

    if ((await block.count()) === 1 && uint(await block.innerText()) >= minimum) {

      // The evidence lives inside collapsed native details. Open the drill-downs before
      // reading rendered values: Chromium returns empty innerText for their hidden fields.
      for (const id of ['line-result', 'line-cash', 'line-supply', 'line-mint', 'line-payout']) {
        const closed = main.locator(`details#${id}:not([open]) > summary`)
        if (await closed.count()) {
          await closed.evaluate((summary) => {
            if (!(summary instanceof HTMLElement)) throw new Error('Invalid report summary')
            summary.click()
          })
        }
      }

      const hash = await value(main, 'Block hash')
      check(/^0x[\da-f]{64}$/.test(hash), 'Missing operator block hash')
      check(address(await value(main, 'Token contract')) === p.token, 'Wrong operator token')

      // Truncated lists, bank discrepancies and unmatched chain events each raise a warning.
      const warnings = main.locator(
        '[data-warning="truncated"], [data-warning="discrepancy"], [data-warning="flagged"]',
      )
      check((await warnings.count()) === 0, 'Incomplete or discrepant report')
      return { main, number: uint(await block.innerText()), hash: hex(hash, 32) }
    }

    if (i < 7) await sleep(2200)
  }

  throw new Error('Admin checkpoint unavailable')
}

async function checkSource(main: Locator, owner: string, c: Claim) {
  const deposit = c.kind === 'deposit'
  const cents = deposit ? 1000 : 300
  const delta = deposit ? cents : -cents
  const section = main.locator(`section[id="op-${c.id}"]`)
  check(
    c.bankId &&
      (await section.count()) === 1 &&
      (await section.locator('h5').innerText()) === `${c.kind} ${c.id}`,
    'Missing unique bank source',
  )

  // Each source is a labelled evidence list in the Bank cash drill-down.
  const field = (label: string) => value(section, label)
  check(
    (await field('State')) === (deposit ? 'Minted' : 'Paid') &&
      (await field('Owner')).toLowerCase() === owner.toLowerCase() &&
      (await field('Account')) === alias,
    'Wrong bank source owner, alias or state',
  )
  check(
    (await field('Bank receipt')) === c.bankId &&
      (await main.getByText(c.bankId!, { exact: true }).count()) === 1 &&
      (await field('Cash movement')) === `${delta} cents` &&
      (await field('Reference')) === c.ref &&
      (await field('Face amount')) === `${cents} cents`,
    'Wrong bank movement or reference',
  )
  const tx = section.locator('a[href*="/tx/"]')
  check(
    (await tx.getAttribute('href')) === `${explorer}/tx/${c.hash}` &&
      (await field(deposit ? 'Mint' : 'Burn')) === `block ${c.block}, ${c.hash}`,
    'Wrong linked transaction',
  )
  return { id: c.id, bankId: c.bankId, deltaCents: delta, linkedHash: c.hash }
}

// The report joins each committed bank movement to its own operation. Count only complete cuts.
export function sourceCoverage(summary: string, rows: number) {
  check(Number.isSafeInteger(rows) && rows >= 0 && rows <= 512, 'Invalid source count')
  const expected =
    `Showing ${rows} of ${rows} sources, including 0 of 0 open at the checkpoint ` +
    'and 0 of 0 bank discrepancies.'
  check(summary === expected, 'Incomplete bank source coverage')
  return rows
}

export function bankDelta(
  baseline: { cashCents: bigint; sourceCount: number },
  current: { cashCents: bigint; sourceCount: number },
  kind: Claim['kind'],
) {
  const redemption = kind === 'redemption'
  check(
    current.cashCents === baseline.cashCents + (redemption ? 700n : 1000n) &&
      current.sourceCount === baseline.sourceCount + (redemption ? 2 : 1),
    'Bank delta differs',
  )
}

export async function inspect(
  page: Page,
  client: Client,
  p: Pins,
  w: Wallets,
  expected: Snapshot,
  minimum: bigint,
  sources: Claim[],
) {
  const { main, number, hash } = await report(page, minimum, p)
  const at = await balances(client, p, w, number, hash)

  for (const key of ['sender', 'recipient', 'sponsor', 'supply'] as const) {
    check(expected[key] === at[key], 'Concurrent activity or stale operator cut')
  }

  const stat = async (label: string, unit: string) => {
    const raw = await value(main, label)
    check(raw.endsWith(' ' + unit), 'Wrong admin unit')
    return uint(raw.slice(0, -unit.length - 1))
  }

  // Raw evidence sits in the balance sheet's drill-downs: cents and base units.
  const cash = await stat('Posted bank cash', 'cents')
  const unpaid = await stat('Burned, not yet paid', 'cents')
  const supply = await stat('Finalized supply', 'base units')
  check(
    unpaid === 0n &&
      supply === at.supply &&
      cash * 10_000n === supply &&
      (await stat('Cash less obligations', 'base units')) === 0n &&
      (await stat('Funded, not yet minted', 'cents')) === 0n,
    'Backing not reconciled',
  )

  for (const [role, wallet, units] of [
    ['user', w.sender, at.sender],
    ['user', w.recipient, at.recipient],
    ['sponsor', p.sponsor, at.sponsor],
  ] as const) {

    // Idle wallets may be absent from the event-derived list; a listed wrong balance is not zero.
    const holder = main.locator(
      `[data-holders="${role}"] li[data-wallet="${wallet.toLowerCase()}"]`,
    )

    if (units === 0n && (await holder.count()) === 0) continue

    check((await holder.count()) === 1, 'Missing or duplicate admin holder')
    const amount = (await holder.locator('.holder-amount').innerText()).trim()
    check(
      amount === `${decimal(tokenUnits(units))} demoUSD`,
      'Admin holdings do not match the public checkpoint',
    )
  }

  const links = []

  for (const source of sources) links.push(await checkSource(main, w.sender, source))

  const sourceCount = sourceCoverage(
    (await main.locator('#sources + p').innerText()).trim(),
    await main.locator('section[id^="op-"]').count(),
  )
  return { number, hash, cashCents: cash, supply, unpaidCents: unpaid, sourceCount, links }
}
