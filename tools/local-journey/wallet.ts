import type { Locator, Page } from '@playwright/test'
import { formatUnits, parseUnits, type Address } from 'viem'
import { operationRef } from '../../shared/protocol/reference.ts'
import { accountLabel } from '../../web/payments/terms.ts'
import { address, hex, uint, uuid } from '../../web/values.ts'
import { alias, button, type screen } from './browser.ts'
import { amounts, type Claim, type Kind, type Wallets } from './chain.ts'
import { check, explorer, type Journal, type Pins } from './safety.ts'

type Screen = Awaited<ReturnType<typeof screen>>
export const value = async (root: Locator, name: string) =>
  (
    await root
      .getByText(name, { exact: true })
      .locator('xpath=ancestor-or-self::dt[1]/following-sibling::dd[1]')
      .innerText()
  ).trim()

export async function openPinnedWallet(s: Screen, origin: string) {
  await s.page.goto(origin)
  await button(s.page, 'Create a wallet').waitFor()
  check(s.isPinned(), 'Wallet deployment unavailable')
}

export async function create(s: Screen) {
  await s.page.bringToFront()
  check(s.isPinned(), 'Wallet deployment unavailable')
  await button(s.page, 'Create a wallet').click()
  return address(await s.page.locator('p.address').innerText())
}

export async function returnToWallet(page: Page, owner: Address) {
  await button(page, 'Sign out').click()
  await button(page, 'Sign in with passkey').click()
  check(address(await page.locator('p.address').innerText()) === owner, 'Wrong returned wallet')
  await page.reload()
  check(address(await page.locator('p.address').innerText()) === owner, 'Reload lost wallet')
}

export async function displayBalance(page: Page, units: bigint) {
  await page
    .getByRole('heading', { name: `${formatUnits(units, 6)} demoUSD`, exact: true })
    .waitFor({ timeout: 45_000 })
}

export async function submit(s: Screen, p: Pins, w: Wallets, kind: Kind, journal: Journal) {
  const { page, permit } = s
  const deposit = kind === 'deposit'
  await page.bringToFront()
  await button(
    page,
    { deposit: 'Deposit', transfer: 'Send', redemption: 'Redeem' }[kind],
  ).click()
  await page.locator('#amount').fill(permit.amounts[kind])

  if (kind === 'transfer') await page.locator('#target').fill(w.recipient)
  else await page.locator('#target').selectOption(alias)

  permit.arm(kind, w.sender, w.recipient)
  await button(page, deposit ? 'Confirm deposit' : 'Prepare for review').click()
  const id = uuid(
    await page
      .locator('.operation > p.mono')
      .filter({
        hasText: /^[\da-f-]{36}$/,
      })
      .innerText({ timeout: 25_000 }),
  )
  journal.append('operation', { kind, id })

  if (!deposit) {
    const review = page.getByRole('region', { name: 'Payment review' })
    check(
      (await value(review, 'Network')) === 'Tempo Moderato (42431)' &&
        address(await value(review, 'Token contract')) === p.token &&
        // The review names the amount as the token reads it ('3.00' entered shows as '3').
        (await review.locator('.figure').innerText()) ===
          `${formatUnits(parseUnits(permit.amounts[kind], 6), 6)} demoUSD`,
      'Unexpected review terms',
    )

    if (kind === 'transfer') {
      check(address(await value(review, 'Entered recipient')) === w.recipient, 'Not direct credit')
    } else {
      check(
        address(await value(review, 'Controller')) === p.controller &&
          (await value(review, 'Payout account')) === accountLabel(alias) &&
          (await value(review, 'Burn reference')) === operationRef(42431, p.controller, kind, id),
        'Wrong redemption review',
      )
    }

    permit.arm(kind, w.sender, w.recipient, id)
    await button(page, 'Sign with passkey').click()
  }

  return id
}

export async function readClaim(
  root: Locator,
  w: Wallets,
  kind: Kind,
  id: string,
  expectedUnits = amounts[kind],
): Promise<Claim> {
  const name = {
    deposit: 'Deposit issued',
    transfer: 'Transfer credited',
    redemption: 'Redemption paid',
  }
  await root.getByRole('heading', { name: name[kind], exact: true }).waitFor({ timeout: 95_000 })
  check(
    (await root.locator('.figure').innerText()) === `${formatUnits(expectedUnits, 6)} demoUSD`,
    'Wrong settled amount',
  )

  if (kind !== 'redemption')
    check(
      address(await value(root, 'Actual credited address')) ===
        (kind === 'deposit' ? w.sender : w.recipient),
      'Wrong credited account',
    )

  if (kind !== 'transfer')
    check((await value(root, 'Bank account')) === accountLabel(alias), 'Wrong alias')

  const href = await root.locator('a').getAttribute('href')
  const prefix = `${explorer}/tx/`
  check(href && href.startsWith(prefix), 'Wrong receipt link')
  const hash = hex(href.slice(prefix.length), 32)
  const amount = /^(0|[1-9]\d{0,71})(\.\d{1,6})? ([a-zA-Z0-9_-]{1,24})$/.exec(
    await value(root, 'Actual fee'),
  )
  check(amount && (kind === 'deposit' || amount[3] === 'demoUSD'), 'Invalid fee units')
  const payer = /^Demo Issuer (0x[\da-fA-F]{40})$/.exec(await value(root, 'Fee payer'))
  return {
    kind,
    id: uuid(id),
    hash,
    ref: hex(await value(root, 'Reference'), 32),
    block: uint(await value(root, 'Finalized block')),
    payer: address(payer?.[1]),
    feeToken: address(await value(root, 'Fee token')),
    feeUnits: parseUnits(amount[1]! + (amount[2] ?? ''), 6),
    bankId: kind === 'transfer' ? null : uuid(await value(root, 'Bank receipt')),
  }
}
