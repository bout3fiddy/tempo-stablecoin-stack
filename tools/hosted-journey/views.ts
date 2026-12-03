import type { Locator, Page } from '@playwright/test'
import { isDeepStrictEqual } from 'node:util'
import { formatUnits, parseUnits } from 'viem'
import { accountLabel } from '../../web/payments/terms.ts'
import { address, hex, uint, uuid } from '../../web/values.ts'
import { alias, button } from '../local-journey/browser.ts'
import { amounts, type Claim, type Kind, type Wallets } from '../local-journey/chain.ts'
import { check, explorer } from '../local-journey/safety.ts'
import { displayBalance, value } from '../local-journey/wallet.ts'

export const desktop = { width: 1440, height: 900 }
export const phone = { width: 390, height: 844 }
const titles = {
  deposit: 'Deposit issued',
  transfer: 'Transfer credited',
  redemption: 'Redemption paid',
}

// Address and transaction links coexist in the current wallet. Never navigate to the explorer.
export async function receipt(root: Locator, w: Wallets, kind: Kind, id: string): Promise<Claim> {
  await root.getByRole('heading', { name: titles[kind], exact: true }).waitFor({ timeout: 95_000 })
  check(
    (await root.locator('.figure').innerText()) === `${formatUnits(amounts[kind], 6)} demoUSD`,
    'Wrong settled amount',
  )

  if (kind !== 'transfer')
    check((await value(root, 'Bank account')) === accountLabel(alias), 'Wrong bank account')
  else
    check(
      address(await value(root, 'Entered recipient')) === w.recipient,
      'Wrong entered recipient',
    )

  if (kind !== 'redemption')
    check(
      address(await value(root, 'Actual credited address')) ===
        (kind === 'deposit' ? w.sender : w.recipient),
      'Wrong credited wallet',
    )

  const link = await root.getByRole('link', { name: 'View on Tempo Explorer' }).getAttribute('href')
  const prefix = `${explorer}/tx/`
  check(link && link.startsWith(prefix), 'Wrong explorer link')
  const fee = /^(0|[1-9]\d{0,71})(\.\d{1,6})? ([a-zA-Z0-9_-]{1,24})$/.exec(
    await value(root, 'Actual fee'),
  )
  check(fee && (kind === 'deposit' || fee[3] === 'demoUSD'), 'Wrong receipt fee')
  const payer = /^Demo Issuer (0x[\da-fA-F]{40})$/.exec(await value(root, 'Fee payer'))
  return {
    kind,
    id: uuid(id),
    hash: hex(link.slice(prefix.length), 32),
    ref: hex(await value(root, 'Reference'), 32),
    block: uint(await value(root, 'Finalized block')),
    payer: address(payer?.[1]),
    feeToken: address(await value(root, 'Fee token')),
    feeUnits: parseUnits(fee[1]! + (fee[2] ?? ''), 6),
    bankId: kind === 'transfer' ? null : uuid(await value(root, 'Bank receipt')),
  }
}

export async function senderHistory(page: Page, w: Wallets, claims: Claim[], narrow: boolean) {
  await page.setViewportSize(narrow ? phone : desktop)
  await displayBalance(page, 6_000_000n)
  await page.getByRole('tab', { name: 'Transaction history' }).click()
  const panel = page.getByRole('tabpanel', { name: 'Transaction history' })
  check(claims.length === 3, 'Incomplete wallet history')

  for (const claim of claims) {
    const row = `[data-entry="op:${claim.id}"]`
    await panel.locator(row).getByRole('button', { name: claim.id, exact: true }).click()
    const details = page.locator(narrow ? `${row} + .activity-inline` : '.inspector')
    const region = details.getByRole('region', { name: 'Operation details' })
    const id = uuid(await region.locator(':scope > p.mono').innerText())
    const copy = await receipt(region.locator('.receipt'), w, claim.kind, id)
    check(isDeepStrictEqual(copy, claim), 'Reopened receipt differs')

    if (claim.kind === 'transfer') {
      await panel.locator(row).getByText('Sent 1 demoUSD', { exact: true }).waitFor()
      check(
        (await panel.locator(`[data-entry^="log:${claim.hash}:"]`).count()) === 0,
        'Duplicate transfer in history',
      )
    }

    await button(page, 'Close details').click()
  }
}

export async function recipientHistory(page: Page, w: Wallets, c: Claim, index: number) {
  check(c.kind === 'transfer', 'Expected transfer log')
  await page.bringToFront()
  await page.setViewportSize(phone)
  await page.reload()
  check(
    address(await page.locator('p.address').innerText()) === w.recipient,
    'Wrong recipient session',
  )
  await displayBalance(page, amounts.transfer)
  await page.getByRole('tab', { name: 'Transaction history' }).click()
  const row = `[data-entry="log:${c.hash}:${index}"]`
  await page
    .locator(row)
    .getByRole('button', {
      name: `Details, Received 1 demoUSD, block ${c.block}, log ${index}`,
      exact: true,
    })
    .click()
  const detail = page
    .locator(`${row} + .activity-inline`)
    .getByRole('region', { name: 'Movement details' })
  const link = await detail.locator('a[href*="/tx/"]').getAttribute('href')
  check(
    link === `${explorer}/tx/${c.hash}` &&
      address(await value(detail, 'From')) === w.sender &&
      uint(await value(detail, 'Finalized block')) === c.block &&
      uint(await value(detail, 'Log index')) === BigInt(index),
    'Recipient movement differs from finalized delivery',
  )
}
