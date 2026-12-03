import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { type Address, zeroHash } from 'viem'
import { Addresses } from 'viem/tempo'
import { pins } from '../server/admin/amm-policy.ts'
import { chainInventory, type ReadInventory } from '../server/admin/chain.ts'
import { topUpJournal } from '../server/admin/demo-journal.ts'
import { demoTopUps } from '../server/admin/demo-topups.ts'
import type { DemoDashboard } from '../server/admin/demo-wiring.ts'
import { testDatabase } from '../db/test-database.ts'
import { createLedger } from '../server/admin/ledger.ts'
import { createReport } from '../server/admin/report.ts'
import { issueSession } from '../server/identity/http.ts'
import { application } from '../server/main/app.ts'
import { Diagnostics } from '../server/observability/diagnostics.ts'
import { createOperations } from '../server/payments/operations.ts'
import { system } from '../shared/runtime/index.ts'
import { tokenUnits } from '../shared/units.ts'
import { credential, operator, origin, p } from '../sim/service.ts'

const emptyInventory: ReadInventory = async (_deployment, pin, wallets) => ({
  blockHash: zeroHash,
  head: BigInt(pin.number),
  supply: tokenUnits(0n),
  balances: new Map(wallets.map((wallet) => [wallet, tokenUnits(0n)])),
  poolId: zeroHash,
  lpShares: 0n,
  lpSupply: 0n,
})

// Real HTTP routes, ledger, report SQL and session storage. No live network dependencies.
async function fixture(
  t: TestContext,
  readServices = async (): Promise<[]> => [],
  read = emptyInventory,
  deployed = p,
  enableDemo = true,
) {
  const { db, close } = await testDatabase()
  t.after(close)
  const deployment = { ...deployed, ...operator, validatorToken: deployed.feeToken }
  const report = createReport(db, deployment, read)
  const ledger = createLedger(db, deployment, {
    feeSymbol: p.feeSymbol,
    maxFeeUnits: p.maxFeeUnits,
    services: readServices,
  })
  const wallet = await db.transaction(async (tx) => {
    await tx.query("INSERT INTO scan_cursors VALUES ($1,$2,'settlement',1,$3)", [
      p.chainId,
      p.controller.toLowerCase(),
      zeroHash,
    ])
    await tx.query('INSERT INTO credentials VALUES ($1,$2,$3,$4,0)', [
      'demo-wallet',
      '0x' + 'ab'.repeat(64),
      'localhost',
      p.issuer.toLowerCase(),
    ])
    return issueSession(tx, system.entropy, new Date(), 'demo-wallet')
  })
  const unexpected = async () => {
    throw new Error('Unexpected chain call')
  }
  const ops = createOperations({
    ...deployed,
    db,
    sponsorWallet: p.sponsor,
    runtime: system,
    relay: { prepare: unexpected },
    reviewRoute: async ({ requestedAddress }) => ({
      requestedAddress,
      resolvedReceiver: requestedAddress,
      blockHash: zeroHash,
      expectedDisposition: 'delivered',
    }),
  })
  const demo: DemoDashboard | null = enableDemo
    ? {
        origin,
        topUps: demoTopUps({
          journal: topUpJournal(db),
          explorerBase: operator.explorerBase,
          now: () => new Date(system.clock.now()),
          recipients: {
            sponsor: deployed.sponsor,
            issuer: deployed.issuer,
            treasury: operator.treasury,
            poolId: zeroHash,
            feeToken: deployed.feeToken,
            feeSymbol: deployed.feeSymbol,
          },
          sponsor: { deposit: unexpected, delivered: async () => null },
          faucet: { fund: unexpected, receipt: async () => null },
          pool: null,
        }),
      }
    : null
  const app = application(
    db,
    deployed,
    ops,
    unexpected,
    { origin, rpId: 'localhost', credential, runtime: system },
    undefined,
    undefined,
    Object.assign(report, { ledger }),
    new Diagnostics(() => {}, system),
    demo,
  )
  const get = (path: string, cookie = '') => app.request(path, { headers: { cookie } })
  const post = (path: string, body: object, cookie = '', from = origin) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', origin: from, cookie },
      body: JSON.stringify(body),
    })
  return { app, get, post, wallet: `__Host-demousd-wallet=${wallet.value}` }
}

type Service = Awaited<ReturnType<typeof fixture>>

async function publicViews({ app, get, wallet }: Service) {

  // Only the signed-in wallet funds a deposit. A different, empty cookie jar can trace it in
  // the balance sheet but cannot fetch even that same operation through the owner's private API.
  const deposit = await app.request('/api/deposits', {
    method: 'POST',
    headers: {
      origin,
      cookie: wallet,
      'X-Expected-Wallet': p.issuer,
      'Content-Type': 'application/json',
      'Idempotency-Key': '00000000-0000-4000-8000-000000000001',
    },
    body: JSON.stringify({ amount: '10', alias: 'fake:checking' }),
  })
  assert.equal(deposit.status, 200)
  const { id, state } = await deposit.json()
  assert.equal(state, 'funded')
  assert.equal((await get(`/api/operations/${id}`)).status, 401)
  const sourcesAfter = '1.1.3.1.00000000-0000-4000-8000-000000000001'
  const views = [
    ['/admin', 'Sign out</a>'],
    ['/admin/report', `id="op-${id}"`],
    [`/admin/holders/${p.issuer}`, `href="#op-${id}"`],
    [`/admin/holders?at=1.${zeroHash}`, 'id="holder-directory-title"'],
    [`/admin/sources?after=${sourcesAfter}`, 'id="source-page-title"'],
    ['/admin/tabs.js', 'DOMContentLoaded'],
    ['/admin/live.js', 'EventSource'],
  ] as const

  for (const [path, content] of views) {
    const response = await get(path)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('set-cookie'), null, path)
    assert.equal(response.headers.get('cache-control'), 'no-store', path)
    const rendered = await response.text()
    assert.ok(rendered.includes(content), path)

    if (path === '/admin') {

      // One way out: the shared Sign out link (ghost button with its icon) back to the wallet.
      assert.match(rendered, /<a [^>]*href="\/"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Sign out<\/a>/)
      assert.doesNotMatch(rendered, /<form\b|amm-preview|amm-submit|Operator sign in/)
      assert.ok(rendered.includes('data-events="/admin/events"'))
    }
  }

  const stream = await get('/admin/events')
  assert.equal(stream.headers.get('content-type'), 'text/event-stream')
  const reader = stream.body!.getReader()

  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: ledger\ndata:/)
  } finally {
    await reader.cancel()
  }
}

async function demoOperatorRefused({ get, post, wallet }: Service) {
  for (const cookie of ['', wallet]) {
    for (const path of [
      '/api/admin/backing',
      '/api/admin/events',
      `/api/admin/holders/${p.sponsor}`,
      '/api/operator/diagnostics',
      '/api/operator/progress',
      '/admin/treasury',
      '/api/admin/fee-amm/latest',
    ])
      assert.equal((await get(path, cookie)).status, 401, path)

    assert.equal((await post('/api/admin/fee-amm/preview', {}, cookie)).status, 401)
    assert.equal((await post('/admin/report', {}, cookie)).status, 401)
  }

  assert.equal((await get('/api/wallet')).status, 401)
  assert.equal((await post('/api/deposits', {})).status, 401)

  // Demo mode removes operator sign-in and session routes altogether.
  assert.equal((await get('/operator')).status, 404)
  assert.equal((await post('/api/operator/session', { credential })).status, 404)
}

async function nonDemoOperatorAccess(t: TestContext) {
  const { get, post, wallet } = await fixture(t, undefined, emptyInventory, p, false)
  const sourcesAfter = '1.1.3.1.00000000-0000-4000-8000-000000000001'
  const protectedViews = [
    '/admin',
    '/admin/report',
    `/admin/holders/${p.issuer}`,
    `/admin/holders?at=1.${zeroHash}`,
    `/admin/sources?after=${sourcesAfter}`,
    '/admin/events',
    '/admin/tabs.js',
    '/admin/live.js',
  ]

  for (const cookie of ['', wallet]) {
    for (const path of protectedViews) {
      assert.equal((await get(path, cookie)).status, 401, `${path} must require operator auth`)
    }
  }

  assert.match(await (await get('/operator')).text(), /Operator credential/)
  const login = await post('/api/operator/session', { credential })
  assert.equal(login.status, 204)
  const adminCookie = login.headers.get('set-cookie')!.split(';')[0]!
  assert.equal((await get('/api/admin/backing', adminCookie)).status, 200)
  assert.equal((await get('/api/wallet', adminCookie)).status, 401)
  assert.equal(
    (await post('/api/operator/logout', {}, adminCookie, 'https://other.invalid')).status,
    403,
  )
  assert.equal((await get('/api/operator/diagnostics', adminCookie)).status, 200)

  for (const path of protectedViews.filter((v) => v !== '/admin/events')) {
    assert.equal((await get(path, adminCookie)).status, 200, `${path} accessible to operator`)
  }

  const stream = await get('/admin/events', adminCookie)
  assert.equal(stream.status, 200)
  assert.equal(stream.headers.get('content-type'), 'text/event-stream')
  await stream.body!.cancel()

  assert.equal((await post('/api/operator/logout', {}, adminCookie)).status, 204)
  assert.equal((await get('/api/admin/backing', adminCookie)).status, 401)
  assert.equal((await get('/admin', adminCookie)).status, 401)
  assert.equal((await get('/admin/events', adminCookie)).status, 401)

  const spa = await get('/')
  const cspHeader = spa.headers.get('content-security-policy') ?? ''
  assert.ok(cspHeader.includes("default-src 'none'"), 'CSP default-src')
  assert.ok(cspHeader.includes("script-src 'self'"), 'CSP script-src')
  assert.ok(cspHeader.includes("frame-ancestors 'none'"), 'CSP frame-ancestors')
  assert.ok(cspHeader.includes("object-src 'none'"), 'CSP object-src')
  assert.equal(spa.headers.get('x-frame-options'), 'DENY')
  assert.equal(spa.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(spa.headers.get('referrer-policy'), 'no-referrer')
}

test('the demo report is public; operator and wallet capabilities remain separate', async (t) => {
  const service = await fixture(t)
  await publicViews(service)
  await demoOperatorRefused(service)
  await nonDemoOperatorAccess(t)
})

test('public pool follows the serving release, not the local treasury manifest', async (t) => {
  const local = pins(system.files, new URL('../chain/manifests/moderato.json', import.meta.url))
  const hosted = { ...p, token: '0x20c0000000000000000000000000000000000019' as Address }
  assert.notEqual(hosted.token.toLowerCase(), local.token.toLowerCase())
  let block = { number: 45257797n, hash: `0x${'ab'.repeat(32)}` }
  let offline = false
  let reserve = 25_000_000n
  type Client = Parameters<typeof chainInventory>[0]
  const client = {
    getChainId: async () => hosted.chainId,
    getBlock: async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) => {
      if (blockTag === 'finalized') return block

      assert.equal(blockNumber, 1n)
      return { number: 1n, hash: zeroHash }
    },
    readContract: async (call: {
      address: Address
      blockHash: string
      requireCanonical: boolean
      functionName: string
      args?: unknown[]
    }) => {
      assert.equal(call.requireCanonical, true)
      assert.ok(call.blockHash === block.hash || call.blockHash === zeroHash)

      if (call.address === hosted.token) {
        assert.ok(['balanceOf', 'totalSupply'].includes(call.functionName))
        return 0n
      }

      assert.equal(call.address, Addresses.feeManager)

      if (call.functionName === 'getPool' || call.functionName === 'getPoolId') {
        assert.deepEqual(call.args, [hosted.token, hosted.feeToken])

        if (call.functionName === 'getPoolId') return zeroHash

        assert.equal(call.blockHash, block.hash)

        if (offline) throw new Error('Reserve unavailable')

        return { reserveUserToken: 0n, reserveValidatorToken: reserve }
      }

      if (call.functionName === 'liquidityBalances') {
        assert.deepEqual(call.args, [zeroHash, operator.treasury])
        return 0n
      }

      assert.ok(['totalSupply', 'M', 'N', 'SCALE'].includes(call.functionName))
      return 1000n
    },
  }
  const read = chainInventory(client as unknown as Client, system.clock)
  const { get } = await fixture(t, undefined, read, hosted)
  const initial = await (await get('/admin')).text()
  assert.ok(initial.includes('Pool at finalized block 45257797'), 'Missing hosted pool checkpoint')
  assert.match(initial, /25\.00 <small>pathUSD/)
  offline = true
  const failed = await (await get('/admin/report')).text()
  assert.match(failed, /Pool unavailable/)
  assert.doesNotMatch(failed, /Report unavailable:|25\.00 <small>pathUSD/)
  offline = false
  block = { number: 45257798n, hash: `0x${'cd'.repeat(32)}` }
  reserve = 24_125_000n
  assert.match(await (await get('/admin/report')).text(), /24\.125 <small>pathUSD/)
  assert.equal((await get('/api/admin/fee-amm/pool')).status, 401)
})

test('slow public reads shed load without consuming the operator gate, and recover', async (t) => {
  let release!: () => void
  const paused = new Promise<void>((resolve) => {
    release = resolve
  })
  const { get } = await fixture(t, async () => {
    await paused
    return []
  })
  const busy = Array.from({ length: 8 }, () => get('/admin/report'))

  try {

    // This view does not need the paused services, but shares the public read budget.
    assert.equal((await get(`/admin/holders/${p.sponsor}`)).status, 429)
    assert.equal((await get('/admin/treasury')).status, 401)
  } finally {
    release()

    for (const res of await Promise.all(busy)) assert.equal(res.status, 200)
  }

  assert.equal((await get(`/admin/holders/${p.sponsor}`)).status, 200)
})
