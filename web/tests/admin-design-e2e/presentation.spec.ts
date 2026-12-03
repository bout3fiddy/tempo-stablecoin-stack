// What each panel says first. The overview leads with the backing statement (cash less
// obligations), each section heading states its finding, figures are tabular and aligned, risk
// warnings stay on every tab, and the Fee AMM panel leads with whether the pool needs a top up.
// The last test attaches each screen, in both themes, for review in the HTML report.
import { expect, test, type Page } from '@playwright/test'
import {
  expectTheme,
  openDashboard,
  panels,
  selectPanel,
  tab,
  watchProblems,
  type Theme,
} from './journey'

const wide = (page: Page) => page.viewportSize()!.width > 54 * 16

test('the overview leads with the backing statement and states each finding', async ({ page }) => {
  const problems = await watchProblems(page)
  await openDashboard(page, { audience: 'operator' })
  const overview = page.locator('#overview')

  await expect(overview.locator('.hero-status')).toHaveText('Fully backed')
  await expect(overview.locator('.reconcile dt')).toHaveText([
    'Bank cash',
    'Obligations',
    'Surplus',
    'Coverage',
  ])
  await expect(overview.locator('.reconcile dd').first()).toHaveText('$4,250.00')
  await expect(overview.locator('.reconcile dd').nth(1)).toHaveText('$4,212.75')
  await expect(overview.locator('.reconcile dd').nth(2)).toHaveText('$37.25')
  await expect(overview.locator('.reconcile dd').nth(3)).toHaveText(/^\d+\.\d{4}%$/)
  await expect(overview.getByRole('heading', { level: 3 })).toHaveText([
    'Network and service funding',
    'Cash covers obligations',
    'Supply by holder',
  ])
  await expect(overview.locator('.services .block-head p')).toHaveText(
    'Every service covers at least 200 more transactions.',
  )
  await expect(overview.getByText('Largest share: Treasury, 47.8%.')).toBeVisible()

  // The statement is the first thing in the panel, above the funding table.
  const hero = (await overview.locator('.hero').boundingBox())!
  const funding = (await overview.locator('.services').boundingBox())!
  expect(hero.y + hero.height).toBeLessThanOrEqual(funding.y)

  // Amounts use tabular figures; on wide screens the funding columns align right.
  for (const cell of await overview.locator('.reconcile dd, .services td').all())
    await expect(cell).toHaveCSS('font-variant-numeric', 'tabular-nums')

  if (wide(page))
    for (const cell of await overview.locator('.services td').all())
      await expect(cell).toHaveCSS('text-align', 'right')

  problems.expectNone()
})

test('a shortfall and strained services read as findings, with warnings on every tab', async ({
  page,
}) => {
  const problems = await watchProblems(page)
  await openDashboard(page, { audience: 'public', report: 'shortfall', live: 'strained' })
  const overview = page.locator('#overview')

  await expect(page.locator('[data-rail-status]')).toHaveText('Shortfall')
  await expect(page.locator('[data-rail-status] > .badge')).toHaveClass(/\bbadge-danger\b/)
  await expect(overview.locator('.hero-status')).toHaveText('Shortfall')
  await expect(overview.locator('.reconcile dt').nth(2)).toHaveText('Unbacked')
  await expect(overview.locator('.reconcile dd').nth(2)).toHaveText('$112.75')
  await expect(overview.locator('#chart-cover')).toHaveText('Cash falls short of obligations')
  await expect(overview.locator('.services .block-head p')).toHaveText(
    'Treasury needs a top up now.',
  )
  await expect(overview.locator('[data-service="treasury"] .status')).toHaveText('Top up')
  await expect(overview.locator('[data-service="issuer"] .status')).toHaveText('Low')

  // Risk disclosures are never trimmed: every warning shows, on every tab.
  const kinds = ['shortfall', 'discrepancy', 'flagged', 'stale', 'service-treasury']

  for (const [name, id] of panels) {
    await selectPanel(page, name, id)

    for (const kind of kinds) await expect(page.locator(`[data-warning="${kind}"]`)).toBeVisible()
  }

  problems.expectNone()
})

test('balance sheet lines align their figures and totals close each side', async ({ page }) => {
  const problems = await watchProblems(page)
  await openDashboard(page, {}, '#sheet')
  const sheet = page.locator('#sheet')

  await expect(sheet.getByRole('heading', { level: 2 })).toHaveText('Balance sheet')
  await expect(sheet.locator('.sheet-group')).toHaveText([
    'Assets',
    'Obligations',
    'Result',
    'Fees',
  ])
  await expect(sheet.locator('.sheet-total')).toHaveText([
    /^Total assets\s*\$4,250\.00$/,
    /^Total obligations\s*\$4,212\.75$/,
  ])

  // Every line's figure ends on the same edge as the totals, in tabular figures.
  const edges = await sheet
    .locator('.line-value, .sheet-total > span:last-child')
    .evaluateAll((list) => list.map((el) => Math.round(el.getBoundingClientRect().right)))
  expect(new Set(edges).size, `right edges ${edges.join(', ')}`).toBe(1)

  for (const value of await sheet.locator('.line-value').all())
    await expect(value).toHaveCSS('font-variant-numeric', 'tabular-nums')

  problems.expectNone()
})

test('the Fee AMM panel leads with whether the pool needs a top up', async ({ page }) => {
  const problems = await watchProblems(page)

  for (const [live, answer, reserve] of [
    ['healthy', 'Not needed', '180.00 pathUSD'],
    ['strained', 'Soon', '14.00 pathUSD'],
  ] as const) {
    await openDashboard(page, { live }, '#fee-amm')
    const amm = page.locator('#fee-amm')
    const lead = amm.locator('.answer').first()

    await expect(lead).toHaveClass(/answer-lead/)
    await expect(lead.getByRole('heading', { name: 'Pool top up' })).toBeVisible()
    await expect(lead.locator('.answer-value')).toHaveText(answer)
    await expect(
      lead.getByRole('img', { name: /fees covered; top up below 50, low below 200$/ }),
    ).toBeVisible()
    await expect(lead.locator('.meter-key li')).toHaveText(['Top up at 50', 'Low at 200'])
    await expect(amm.locator('[data-pool-reserve]')).toHaveText(reserve)
  }

  problems.expectNone()
})

test('screens for review: every panel in both themes', async ({ page }, info) => {
  test.skip(!['desktop', 'narrow'].includes(info.project.name), 'one wide and one narrow set')
  test.setTimeout(120_000)
  const shoot = async (name: string) =>
    info.attach(name, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })

  for (const theme of ['light', 'dark'] as Theme[]) {
    await page.emulateMedia({ colorScheme: theme })

    for (const [report, live] of [
      ['backed', 'healthy'],
      ['shortfall', 'strained'],
    ] as const) {
      await openDashboard(page, { audience: 'operator', report, live })
      await expectTheme(page, theme)

      for (const [name, id] of panels) {
        await selectPanel(page, name, id)
        await shoot(`${theme} ${report} ${id}`)
      }
    }

    await tab(page, 'Balance sheet').click()
    await page.locator('#line-cash > summary').click()
    await shoot(`${theme} bank cash drill-down`)
    await openDashboard(page, { audience: 'operator', report: 'unavailable' })
    await shoot(`${theme} unavailable report`)
  }
})
