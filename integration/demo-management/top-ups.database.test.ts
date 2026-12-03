import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { connect } from '../../chain/deploy/network.ts'
import { servingPins } from '../../server/admin/amm-policy.ts'
import { demoDashboard, sponsorCapability } from '../../server/admin/demo-wiring.ts'
import {
  isDemoDeployment,
  demoOrigin as hostedOrigin,
  limits,
  topUpTerms,
} from '../../server/admin/demo.ts'
import { TopUpRefused, topUpJournal } from '../../server/admin/demo-journal.ts'
import { cooldownSeconds } from '../../server/pool-funding/terms.ts'
import { system } from '../../shared/runtime/index.ts'
import { manifestDigest } from '../pool-funding/world.test-support.ts'
import {
  controlledWorld,
  demoOrigin,
  explorerBase,
  faucetHash,
  feePins,
  migratedDatabase,
  p,
  paymentOperations,
  poolBroker,
  serve,
} from './fixture.test-support.ts'

type Service = Awaited<ReturnType<typeof serve>>
type Database = Awaited<ReturnType<typeof migratedDatabase>>

async function json(response: Response) {
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function topUp(s: Service, target: string, id = randomUUID()) {
  const proposed = await json(await s.post('/api/demo/top-ups', { id, target }))
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body))
  assert.equal(proposed.body.state, 'proposed')
  assert.match(proposed.body.confirmation, /^[a-f0-9]{64}$/)
  const confirm = () =>
    s.post(`/api/demo/top-ups/${id}/confirm`, { confirmation: proposed.body.confirmation })
  return { id, proposed: proposed.body, confirm, confirmed: await json(await confirm()) }
}

async function ledgerRows(db: Database) {
  return db.transaction(async (tx) => {
    const demo = await tx.query(
      `SELECT id::text, target, state, reference, confirmed_at IS NOT NULL AS confirmed
      FROM demo_top_ups ORDER BY proposed_at, id`,
    )
    const deposits = await tx.query(
      `SELECT owner, kind, units::text FROM operations WHERE kind='corporate_deposit'`,
    )
    return { demo: demo.rows, deposits: deposits.rows }
  })
}

async function remaining(s: Service, target: string) {
  const catalog = await json(await s.get('/api/demo/top-ups'))
  assert.equal(catalog.status, 200)
  return catalog.body.targets.find((x: { target: string }) => x.target === target).remainingToday
}

const sponsorDeposit = {
  owner: p.sponsor.toLowerCase(),
  kind: 'corporate_deposit',
  units: '1000000',
}

test('anonymous visitors use the whole admin dashboard; operator pages do not exist', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const s = await serve(t, db, world, true)

  const page = await s.get('/admin')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('set-cookie'), null)
  const html = await page.text()

  for (const part of [
    'Admin dashboard',
    'id="top-ups"',
    'href="#top-ups"',
    'href="#fee-amm"',
    'data-events="/admin/events"',
    '<script src="/admin/top-ups.js" defer></script>',
    'href="/admin/page.css"',
  ])
    assert.ok(html.includes(part), part)

  assert.match(html, /<a [^>]*href="\/"[^>]*>(?:<svg[\s\S]*?<\/svg>)?Sign out<\/a>/)
  assert.doesNotMatch(html, /\/operator|Operator sign in|Read-only|<form\b/)

  for (const path of ['/admin/page.css', '/admin/top-ups.js', '/admin/tabs.js', '/admin/live.js'])
    assert.equal((await s.get(path)).status, 200, path)

  // The serving application has no operator sign-in, assets or session API on the demo.
  for (const path of ['/operator', '/operator/', '/operator/page.css', '/operator/sign-in.js'])
    assert.equal((await s.get(path)).status, 404, path)

  for (const path of ['/api/operator/session', '/api/operator/logout'])
    assert.equal((await s.post(path, { credential: 'x'.repeat(40) })).status, 404, path)

  assert.equal((await s.get('/api/operator/diagnostics')).status, 401)

  // Drill-down stays public: history and holder pages render from the same ledger.
  assert.equal((await s.get(`/admin/holders/${p.sponsor}`)).status, 200)

  // Fixed recipients and terms; without a pool broker the Fee AMM pool is listed, unavailable.
  const catalog = await json(await s.get('/api/demo/top-ups'))
  assert.equal(catalog.status, 200)
  assert.deepEqual(
    catalog.body.targets.map(
      (x: { target: string; recipient: string; amount: string | null; available: boolean }) => [
        x.target,
        x.recipient.toLowerCase(),
        x.amount,
        x.available,
      ],
    ),
    [
      ['sponsor', p.sponsor.toLowerCase(), '1.00', true],
      ['issuer', p.issuer.toLowerCase(), null, true],
      ['treasury', feePins.treasury.toLowerCase(), null, true],
      ['pool', feePins.poolId, '0.10', false],
    ],
  )
})

test('every top-up acts once on its fixed target; repeats reconcile', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const s = await serve(t, db, world, true)

  // Sponsor: the existing checked corporate deposit, keyed by the top-up ID.
  const sponsor = await topUp(s, 'sponsor')
  assert.equal(sponsor.confirmed.status, 200)
  assert.equal(sponsor.confirmed.body.state, 'submitted')
  assert.equal(sponsor.confirmed.body.amount, '1.00')
  assert.equal((await json(await sponsor.confirm())).body.state, 'submitted')
  assert.equal(world.deposits, 1)

  // Issuer and treasury: one faucet request each to the fixed wallet, never repeated.
  const issuer = await topUp(s, 'issuer')
  assert.equal(issuer.confirmed.body.state, 'submitted')
  assert.deepEqual(issuer.confirmed.body.transactions, [
    { hash: faucetHash(1), url: `${explorerBase}/tx/${faucetHash(1)}` },
  ])
  const treasury = await topUp(s, 'treasury')
  assert.equal(treasury.confirmed.body.state, 'submitted')
  await issuer.confirm()
  await treasury.confirm()
  assert.deepEqual(world.faucet, [p.issuer, feePins.treasury])

  // Status reads observe the original receipts only; finality settles both grants.
  assert.equal((await json(await s.get(`/api/demo/top-ups/${issuer.id}`))).body.state, 'submitted')
  world.included = true

  for (const { id } of [issuer, treasury]) {
    const status = await json(await s.get(`/api/demo/top-ups/${id}`))
    assert.equal(status.body.state, 'settled', id)
  }

  const reads = world.receipts
  assert.ok(reads >= 3)

  // Settled is final: further reads and confirmations touch neither the faucet nor the chain.
  assert.equal((await json(await issuer.confirm())).body.state, 'settled')
  assert.equal((await json(await s.get(`/api/demo/top-ups/${issuer.id}`))).body.state, 'settled')
  assert.equal(world.receipts, reads)
  assert.deepEqual(world.faucet, [p.issuer, feePins.treasury])

  // The real ledger holds exactly one sponsor deposit for one dollar, owned by the sponsor.
  const rows = await ledgerRows(db)
  assert.deepEqual(rows.deposits, [sponsorDeposit])
  const references = new Map(rows.demo.map((row) => [row.id, JSON.parse(row.reference)]))
  assert.deepEqual(rows.demo.map((row) => [row.target, row.state]).sort(), [
    ['issuer', 'settled'],
    ['sponsor', 'submitted'],
    ['treasury', 'settled'],
  ])
  assert.deepEqual(references.get(issuer.id), { hashes: [faucetHash(1)] })
  assert.deepEqual(references.get(treasury.id), { hashes: [faucetHash(2)] })
  assert.deepEqual(Object.keys(references.get(sponsor.id)), ['operation'])
  assert.match(references.get(sponsor.id).operation, /^[a-f0-9-]{36}$/)

  // The recent list is public; it carries no keys or raw journal fields.
  const catalog = await (await s.get('/api/demo/top-ups')).text()
  assert.doesNotMatch(catalog, /privateKey|claimedAt|reference|operation/)
})

test('a crashed execution is reclaimed; no faucet call or deposit repeats', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const s = await serve(t, db, world, true)
  const journal = topUpJournal(db)

  // A faucet request whose response was lost stays uncertain and is never repeated.
  world.faucetLost = true
  const lost = await topUp(s, 'treasury')
  assert.equal(lost.confirmed.body.state, 'uncertain')
  world.faucetLost = false
  assert.equal((await json(await lost.confirm())).body.state, 'uncertain')
  assert.deepEqual(world.faucet, [feePins.treasury])

  // A process claimed this faucet top-up and died before calling out.
  world.seconds += 601
  const id = randomUUID()
  const proposed = await json(await s.post('/api/demo/top-ups', { id, target: 'issuer' }))
  await journal.confirm(id, proposed.body.confirmation, new Date(world.seconds * 1000))
  assert.ok(await journal.claim(id, new Date(world.seconds * 1000)))
  const held = await json(await s.post(`/api/demo/top-ups/${id}/confirm`, proposed.body))
  assert.equal(held.status, 400, 'only the exact confirmation field is accepted')
  const confirmation = { confirmation: proposed.body.confirmation }
  const busy = await json(await s.post(`/api/demo/top-ups/${id}/confirm`, confirmation))
  assert.equal(busy.body.state, 'executing', 'a live claim is never executed twice')
  world.seconds += 121
  const reclaimed = await json(await s.post(`/api/demo/top-ups/${id}/confirm`, confirmation))
  assert.equal(reclaimed.body.state, 'uncertain')
  assert.deepEqual(world.faucet, [feePins.treasury], 'the reclaimed faucet call never ran')

  // The ledger committed a sponsor deposit but its reply was lost. Inside the lease a repeat
  // waits; after it, a second service process repeats the same idempotency key and finds the
  // one deposit instead of creating another.
  world.depositLost = true
  const sponsor = await topUp(s, 'sponsor')
  assert.equal(sponsor.confirmed.body.state, 'executing')
  assert.equal((await json(await sponsor.confirm())).body.state, 'executing')
  assert.equal(world.deposits, 1)
  world.seconds += 121
  const other = await serve(t, db, world, true)
  const again = await json(
    await other.post(`/api/demo/top-ups/${sponsor.id}/confirm`, {
      confirmation: sponsor.proposed.confirmation,
    }),
  )
  assert.equal(again.body.state, 'submitted', JSON.stringify(again.body))
  assert.equal(world.deposits, 2)
  assert.deepEqual((await ledgerRows(db)).deposits, [sponsorDeposit])

  // Uncertain grants keep their slots: the faucet may have paid.
  assert.equal(await remaining(s, 'treasury'), limits.treasury.perDay - 1)
  assert.equal(await remaining(s, 'issuer'), limits.issuer.perDay - 1)
})

test('refused and reverted top-ups fail once; only a refusal returns the slot', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const s = await serve(t, db, world, true)

  // The ledger refuses the deposit: nothing was created, so the slot and cooldown return.
  world.depositRefused = true
  const refused = await topUp(s, 'sponsor')
  assert.equal(refused.confirmed.body.state, 'failed')
  assert.match(refused.confirmed.body.notice, /^Deposit refused: deposits paused$/)
  assert.equal((await json(await refused.confirm())).body.state, 'failed')
  assert.equal(world.deposits, 1)
  assert.equal(await remaining(s, 'sponsor'), limits.sponsor.perDay)
  const next = await topUp(s, 'sponsor')
  assert.equal(next.confirmed.body.state, 'submitted', 'no cooldown after a refusal')

  // A reverted faucet grant fails from its own receipt and keeps its slot.
  const reverted = await topUp(s, 'treasury')
  assert.equal(reverted.confirmed.body.state, 'submitted')
  world.reverted = true
  const failed = await json(await s.get(`/api/demo/top-ups/${reverted.id}`))
  assert.equal(failed.body.state, 'failed')
  assert.equal(failed.body.transactions[0].hash, faucetHash(1))
  assert.equal((await json(await reverted.confirm())).body.state, 'failed')
  assert.deepEqual(world.faucet, [feePins.treasury])
  assert.equal(await remaining(s, 'treasury'), limits.treasury.perDay - 1)
  assert.deepEqual((await ledgerRows(db)).deposits, [sponsorDeposit])
})

test('a faucet grant settles only from a final, canonical credit of the fee token', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const s = await serve(t, db, world, true)
  const state = async (id: string) =>
    (await json(await s.get(`/api/demo/top-ups/${id}`))).body.state

  // Included in a block the canonical chain no longer has: not final evidence yet.
  const issuer = await topUp(s, 'issuer')
  assert.equal(issuer.confirmed.body.state, 'submitted')
  world.included = true
  world.reorged = true
  assert.equal(await state(issuer.id), 'submitted')

  // Final and canonical, but it credits another wallet: not this grant.
  world.reorged = false
  world.creditTo = p.sponsor
  assert.equal(await state(issuer.id), 'failed')

  // Credited to the wallet, but only in another asset: not a fee-token grant.
  world.creditTo = null
  world.creditAsset = p.token
  const treasury = await topUp(s, 'treasury')
  assert.equal(await state(treasury.id), 'failed')
  assert.deepEqual(world.faucet, [p.issuer, feePins.treasury])

  // The quotas count confirmed history, which the database never lets the service delete.
  await assert.rejects(
    db.transaction((tx) => tx.query(`DELETE FROM demo_top_ups WHERE state<>'proposed'`)),
    /confirmed top-ups are retained/,
  )
  assert.equal((await ledgerRows(db)).demo.length, 2)
})

test('the disabled pool cannot write or consume budget', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const s = await serve(t, db, world, true)
  const journal = topUpJournal(db)
  const now = () => new Date(world.seconds * 1000)

  // A proposal for the pool is refused before any journal write.
  const id = randomUUID()
  const proposal = await json(await s.post('/api/demo/top-ups', { id, target: 'pool' }))
  assert.deepEqual(proposal, {
    status: 503,
    body: { error: 'This top-up is not configured on this deployment' },
  })
  assert.deepEqual((await ledgerRows(db)).demo, [])
  assert.equal((await s.get(`/api/demo/top-ups/${id}`)).status, 404)

  // A pool proposal written by another release is never confirmed or executed here.
  const recipients = {
    sponsor: p.sponsor,
    issuer: p.issuer,
    treasury: feePins.treasury,
    poolId: feePins.poolId,
    feeSymbol: p.feeSymbol,
    feeToken: feePins.validatorToken,
  }
  const foreign = randomUUID()
  const confirmation = 'c'.repeat(64)
  await journal.propose(foreign, topUpTerms('pool', recipients), confirmation, now())

  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await json(
      await s.post(`/api/demo/top-ups/${foreign}/confirm`, { confirmation }),
    )
    assert.equal(refused.status, 503)
  }

  // The row stays a readable, unconfirmed proposal; no limit counts it.
  const status = await json(await s.get(`/api/demo/top-ups/${foreign}`))
  assert.equal(status.body.state, 'proposed')
  assert.deepEqual((await ledgerRows(db)).demo, [
    { id: foreign, target: 'pool', state: 'proposed', reference: null, confirmed: false },
  ])
  assert.equal((await journal.usage(now())).size, 0)
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay)

  // The shared budget is intact: every service target still tops up at once.
  for (const target of ['sponsor', 'issuer', 'treasury']) {
    const done = await topUp(s, target)
    assert.equal(done.confirmed.body.state, 'submitted', target)
  }

  assert.deepEqual(world.faucet, [p.issuer, feePins.treasury])
  assert.equal(world.deposits, 1)
  assert.deepEqual(
    (await ledgerRows(db)).demo.map((row) => [row.target, row.state, row.confirmed]).sort(),
    [
      ['issuer', 'submitted', true],
      ['pool', 'proposed', false],
      ['sponsor', 'submitted', true],
      ['treasury', 'submitted', true],
    ],
  )
})

test('shared limits hold across service processes and concurrent confirmations', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const [a, b] = [await serve(t, db, world, true), await serve(t, db, world, true)]
  const first = await json(
    await a.post('/api/demo/top-ups', { id: randomUUID(), target: 'sponsor' }),
  )
  const second = await json(
    await b.post('/api/demo/top-ups', { id: randomUUID(), target: 'sponsor' }),
  )
  const results = await Promise.all([
    a.post(`/api/demo/top-ups/${first.body.id}/confirm`, {
      confirmation: first.body.confirmation,
    }),
    b.post(`/api/demo/top-ups/${second.body.id}/confirm`, {
      confirmation: second.body.confirmation,
    }),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 429], 'one per cooldown')

  // The daily cap counts every process's confirmations.
  for (let n = 1; n < limits.sponsor.perDay; n++) {
    world.seconds += 61
    const done = await topUp(n % 2 ? b : a, 'sponsor')
    assert.equal(done.confirmed.status, 200, `top-up ${n}`)
    assert.equal(done.confirmed.body.state, 'submitted', `top-up ${n}`)
  }

  world.seconds += 61
  const capped = await topUp(a, 'sponsor')
  assert.equal(capped.confirmed.status, 429)
  assert.match(capped.confirmed.body.error, /Daily demo top-up limit/)
  const { deposits } = await ledgerRows(db)
  assert.equal(deposits.length, limits.sponsor.perDay)
  assert.equal(world.deposits, limits.sponsor.perDay)
  assert.equal(await remaining(b, 'sponsor'), 0)
})

test('unauthorized and malformed requests change nothing', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const s = await serve(t, db, world, true)
  const id = randomUUID()
  const refused: [string, unknown, string | null, number][] = [
    ['/api/demo/top-ups', { id, target: 'sponsor' }, null, 403],
    ['/api/demo/top-ups', { id, target: 'sponsor' }, 'https://evil.example', 403],
    ['/api/demo/top-ups', { id, target: 'sponsor' }, 'http://demousd.example', 403],
    ['/api/demo/top-ups', { id, target: 'sponsor', recipient: p.token }, hostedOrigin, 400],
    ['/api/demo/top-ups', { id, target: 'sponsor', amount: '1000' }, hostedOrigin, 400],
    ['/api/demo/top-ups', { id, target: 'admin' }, hostedOrigin, 400],
    ['/api/demo/top-ups', { id: 'not-a-uuid', target: 'issuer' }, hostedOrigin, 400],
    [`/api/demo/top-ups/${id}/confirm`, { confirmation: 'a'.repeat(64) }, hostedOrigin, 404],
  ]

  for (const [path, body, origin, status] of refused)
    assert.equal((await s.post(path, body, origin)).status, status, `${path} ${origin}`)

  const proposed = await json(await s.post('/api/demo/top-ups', { id, target: 'sponsor' }))
  const wrong = await s.post(`/api/demo/top-ups/${id}/confirm`, { confirmation: 'b'.repeat(64) })
  assert.equal(wrong.status, 409)

  // Reusing an ID for other terms is refused; an expired review cannot be confirmed.
  assert.equal((await s.post('/api/demo/top-ups', { id, target: 'issuer' })).status, 409)
  world.seconds += 301
  const late = await s.post(`/api/demo/top-ups/${id}/confirm`, {
    confirmation: proposed.body.confirmation,
  })
  assert.equal(late.status, 409)

  // Operator-only and private surfaces still refuse anonymous and forged sessions.
  const forged = { cookie: `__Host-demousd-admin=${'A'.repeat(43)}` }

  for (const headers of [{}, forged]) {
    for (const path of [
      '/api/admin/backing',
      '/api/admin/events',
      `/api/admin/holders/${p.sponsor}`,
      '/admin/treasury',
      '/admin/fee-amm.js',
    ])
      assert.equal((await s.get(path, headers)).status, 401, path)
  }

  assert.equal(world.faucet.length + world.deposits, 0)
  const { demo, deposits } = await ledgerRows(db)
  assert.deepEqual(
    demo.map((row) => row.state),
    ['proposed'],
  )
  assert.equal(deposits.length, 0)
})

test('the demo clause is the trusted Stockholm origin on chain 42431, nothing else', async (t) => {
  assert.equal(isDemoDeployment({ origin: 'https://demousd.example', chainId: 42431 }), true)

  for (const config of [
    { origin: 'http://localhost:3000', chainId: 42431 },
    { origin: 'https://demousd.example', chainId: 4217 },
    { origin: 'https://demousd.example.evil.example', chainId: 42431 },
    { origin: 'https://www.demousd.example', chainId: 42431 },
    { origin: 'https://demousd.example/', chainId: 42431 },
  ])
    assert.equal(isDemoDeployment(config), false, JSON.stringify(config))

  // The hosted wiring builds nothing for another origin, before reading any key or manifest.
  const forbidden = new Proxy(
    {},
    {
      get() {
        throw new Error('Touched a capability outside the demo')
      },
    },
  )
  assert.equal(
    demoDashboard({
      origin: 'http://localhost:3000',
      chainId: 42431,
      db: forbidden as never,
      client: forbidden as never,
      runtime: system,
      manifestBytes: Buffer.alloc(0),
      explorerBase,
      sponsor: p.sponsor,
      issuer: p.issuer,
      treasury: feePins.treasury,
      feeSymbol: p.feeSymbol,
      ops: forbidden as never,
      pool: forbidden as never,
    }),
    null,
  )

  // A guarded deployment keeps operator sign-in, and no request header turns on the demo.
  const db = await migratedDatabase(t)
  const s = await serve(t, db, controlledWorld(), false)
  const spoofed = { 'x-forwarded-host': 'demousd.example', forwarded: 'host=demousd.example;proto=https' }
  assert.equal((await s.get('/admin?demo=1', spoofed)).status, 401)
  assert.equal((await s.get('/operator')).status, 200)
  assert.equal((await s.get('/admin/top-ups.js')).status, 401)
  assert.equal((await s.get('/api/demo/top-ups')).status, 404)
  assert.equal(
    (await s.post('/api/demo/top-ups', { id: randomUUID(), target: 'sponsor' }, demoOrigin)).status,
    404,
  )
})

test('the serving wiring mints the sponsor deposit to the payment sponsor; no pool', async (t) => {
  const db = await migratedDatabase(t)
  const manifestBytes = readFileSync(
    new URL('../../chain/manifests/moderato.json', import.meta.url),
  )
  const { pins } = servingPins(manifestBytes)

  // The production Moderato client; the catalog and the sponsor deposit never call it.
  const client = connect()
  const ops = paymentOperations(db, () => new Date(system.clock.now()))
  const config = {
    origin: hostedOrigin,
    chainId: 42431,
    db,
    client,
    runtime: system,
    manifestBytes,
    explorerBase: pins.explorerBase,
    sponsor: p.sponsor,
    issuer: p.issuer,
    treasury: pins.treasury,
    feeSymbol: p.feeSymbol,
    ops,
    pool: null,
  }
  const { topUps } = demoDashboard(config)!
  const catalog = await topUps.catalog()
  assert.deepEqual(
    catalog.targets.map((x) => [x.target, x.recipient.toLowerCase(), x.available]),
    [
      ['sponsor', p.sponsor.toLowerCase(), true],
      ['issuer', p.issuer.toLowerCase(), true],
      ['treasury', pins.treasury.toLowerCase(), true],
      ['pool', pins.poolId.toLowerCase(), false],
    ],
  )
  await assert.rejects(
    topUps.propose(randomUUID(), 'pool'),
    (error) => error instanceof TopUpRefused && error.status === 503,
  )

  // Confirmed once (and repeated), the corporate deposit is the sponsor's own, minted to it.
  const id = randomUUID()
  const proposed = await topUps.propose(id, 'sponsor')
  assert.equal((await topUps.confirm(id, proposed.confirmation)).state, 'submitted')
  assert.equal((await topUps.confirm(id, proposed.confirmation)).state, 'submitted')
  assert.equal((await topUps.status(id)).state, 'submitted', 'not finalized yet')
  const { demo, deposits } = await ledgerRows(db)
  assert.deepEqual(deposits, [sponsorDeposit])
  const operation = JSON.parse(demo[0]!.reference).operation
  const op = await ops.status(p.sponsor, operation)
  assert.equal(op.recipient.toLowerCase(), p.sponsor.toLowerCase())

  // A capability bound to another wallet cannot read the sponsor's deposit as its own.
  await assert.rejects(sponsorCapability(ops, p.issuer).delivered(operation))

  // Wired with a sponsor other than the payment operations' own, the deposit the ledger makes
  // (always the real sponsor's) is never reported as this top-up: it stays unsubmitted.
  const separate = await migratedDatabase(t)
  const misattributed = demoDashboard({
    ...config,
    db: separate,
    ops: paymentOperations(separate, () => new Date(system.clock.now())),
    sponsor: p.token,
  })!.topUps
  const other = randomUUID()
  const review = await misattributed.propose(other, 'sponsor')
  assert.equal(review.recipient, p.token)
  assert.equal((await misattributed.confirm(other, review.confirmation)).state, 'executing')
  assert.equal((await misattributed.confirm(other, review.confirmation)).state, 'executing')
  const { rows } = await separate.transaction((tx) =>
    tx.query(`SELECT state, reference FROM demo_top_ups WHERE id = $1`, [other]),
  )
  assert.deepEqual(rows, [{ state: 'executing', reference: null }])

  // Wrong or overlapping service wallets refuse to build the dashboard.
  assert.throws(() => demoDashboard({ ...config, treasury: p.sponsor }), /treasury mismatch/)
  assert.throws(() => demoDashboard({ ...config, sponsor: p.issuer }), /overlap/)
})

type Pool = Awaited<ReturnType<typeof poolBroker>>

/** Lets both cooldowns pass: the dashboard's pool limit and the broker's own mint cooldown. */
function cooldown(world: ReturnType<typeof controlledWorld>, pool: Pool) {
  world.seconds += limits.pool.cooldownSeconds + 1
  pool.chain.advance(cooldownSeconds + 1)
}

async function poolRows(db: Database) {
  const { rows } = await db.transaction((tx) =>
    tx.query<{ id: string; state: string; reference: string | null }>(
      `SELECT id::text, state, reference FROM demo_top_ups WHERE target = 'pool'
      ORDER BY confirmed_at, id`,
    ),
  )
  return new Map(rows.map((row) => [row.id, row]))
}

const actions = (pool: Pool, id: string) =>
  pool.received.filter((r) => r.requestId === id).map((r) => r.action)

test('the pool tops up through the host relay to its final receipt, once', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const pool = await poolBroker(t, db, world)
  const s = await serve(t, db, world, true, pool.port)

  // The catalog offers the pool while the relay pins this release's manifest; listing it
  // invokes nothing.
  const catalog = await json(await s.get('/api/demo/top-ups'))
  const listed = catalog.body.targets.find((x: { target: string }) => x.target === 'pool')
  assert.deepEqual(
    [listed.available, listed.recipient, listed.amount, listed.method],
    [true, feePins.poolId, '0.10', 'fee amm mint'],
  )
  assert.deepEqual(pool.received, [])

  // One confirmation: the broker accepts, reserves, signs once and sends, all for this ID.
  const done = await topUp(s, 'pool')
  assert.equal(done.proposed.recipient, feePins.poolId)
  assert.equal(done.confirmed.status, 200, JSON.stringify(done.confirmed.body))
  assert.equal(done.confirmed.body.state, 'submitted')
  const hash = done.confirmed.body.transactions[0].hash
  assert.match(hash, /^0x[0-9a-f]{64}$/)
  assert.deepEqual(actions(pool, done.id), ['fund'])

  // Finality: the visitor's status read asks the broker about this ID, which proves the receipt.
  pool.chain.mine()
  pool.chain.advance(1)
  const settled = await json(await s.get(`/api/demo/top-ups/${done.id}`))
  assert.equal(settled.body.state, 'settled', JSON.stringify(settled.body))
  assert.deepEqual(settled.body.transactions, [{ hash, url: `${explorerBase}/tx/${hash}` }])

  // The dashboard row, the broker journal and the chain agree on one mint into the pool.
  const record = (await pool.record(done.id))!
  const receipt = pool.chain.world.included.get(hash)!
  assert.deepEqual([record.stage, record.hash, receipt.status], ['final', hash, 'success'])
  assert.equal(record.effects?.liquidity, String(pool.chain.world.liquidity))
  assert.equal(pool.chain.floatState().shares, 12_499_000n + pool.chain.world.liquidity)
  assert.equal(pool.chain.world.signatures, 1)
  assert.deepEqual(JSON.parse((await poolRows(db)).get(done.id)!.reference!), {
    pool: 'final',
    hashes: [hash],
  })

  // Settled is final: repeats ask the broker nothing more, and the slot counts once.
  assert.equal((await json(await done.confirm())).body.state, 'settled')
  assert.equal((await json(await s.get(`/api/demo/top-ups/${done.id}`))).body.state, 'settled')
  assert.deepEqual(actions(pool, done.id), ['fund', 'status'])
  assert.equal(pool.received.length, 2)
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 1)
})

test('pool refusals free the slot; reverted and uncertain ones keep it and the hash', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const pool = await poolBroker(t, db, world)
  const s = await serve(t, db, world, true, pool.port)

  // The broker refuses fees above its cap before signing: failed, no hash, the slot returns.
  pool.chain.world.tip = 6_000_000_000n
  const refused = await topUp(s, 'pool')
  assert.equal(refused.confirmed.body.state, 'failed', JSON.stringify(refused.confirmed.body))
  assert.match(refused.confirmed.body.notice, /above the cap/)
  assert.deepEqual(refused.confirmed.body.transactions, [])
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay)
  pool.chain.world.tip = 1_000_000_000n

  // The relay's invoke is refused before the broker runs: certainly unsent, so it fails at
  // once and the slot returns; the broker never heard of it.
  pool.faults.refuseNextInvoke = true
  const unsent = await topUp(s, 'pool')
  assert.equal(unsent.confirmed.body.state, 'failed')
  assert.match(unsent.confirmed.body.notice, /^Not sent: /)
  assert.deepEqual(actions(pool, unsent.id), [])
  assert.equal(await pool.record(unsent.id), null)
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay)
  assert.equal(pool.chain.world.signatures, 0)

  // Reverted: the fee was spent, so the hash and the slot stay.
  pool.chain.world.faults.inclusion = 'revert'
  const reverted = await topUp(s, 'pool')
  assert.equal(reverted.confirmed.body.state, 'submitted')
  const revertedHash = reverted.confirmed.body.transactions[0].hash
  pool.chain.mine()
  pool.chain.advance(1)
  const failed = await json(await s.get(`/api/demo/top-ups/${reverted.id}`))
  assert.equal(failed.body.state, 'failed')
  assert.match(failed.body.notice, /only the fee was spent/)
  assert.deepEqual(
    failed.body.transactions.map((x: { hash: string }) => x.hash),
    [revertedHash],
  )
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 1)
  pool.chain.world.faults.inclusion = 'mint'

  // Uncertain: the float nonce moves without the stored bytes landing, and the broker halts.
  // The row keeps its hash and slot; later top-ups are refused by the halted broker.
  cooldown(world, pool)
  const lost = await topUp(s, 'pool')
  assert.equal(lost.confirmed.body.state, 'submitted')
  const lostHash = lost.confirmed.body.transactions[0].hash
  pool.chain.world.mempool.clear()
  pool.chain.world.faults.send = 'fail-before'
  pool.chain.moveNonce()
  pool.chain.advance(120 + 300 + 1)
  const uncertain = await json(await s.get(`/api/demo/top-ups/${lost.id}`))
  assert.equal(uncertain.body.state, 'uncertain', JSON.stringify(uncertain.body))
  assert.deepEqual(
    uncertain.body.transactions.map((x: { hash: string }) => x.hash),
    [lostHash],
  )
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 2)
  cooldown(world, pool)
  const halted = await topUp(s, 'pool')
  assert.equal(halted.confirmed.body.state, 'failed')
  assert.match(halted.confirmed.body.notice, /halted/)
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 2)
  assert.equal(pool.chain.world.signatures, 2)

  // The journal keeps exactly what each outcome proves.
  const rows = await poolRows(db)
  assert.deepEqual(
    [refused, unsent, reverted, lost, halted].map(({ id }) => {
      const row = rows.get(id)!
      return [row.state, row.reference && JSON.parse(row.reference)]
    }),
    [
      ['failed', null],
      ['failed', null],
      ['failed', { pool: 'reverted', hashes: [revertedHash] }],
      ['uncertain', { pool: 'uncertain', hashes: [lostHash] }],
      ['failed', null],
    ],
  )
})

test('a lost pool answer never duplicates; status reads ask only the same request', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const pool = await poolBroker(t, db, world)
  const s = await serve(t, db, world, true, pool.port)

  // The broker ran and signed, but its answer was lost: the outcome is unknown, so the claim
  // stays and the slot is kept.
  pool.faults.loseNextReply = true
  const lost = await topUp(s, 'pool')
  assert.equal(lost.confirmed.status, 200)
  assert.equal(lost.confirmed.body.state, 'executing')
  assert.equal(pool.chain.world.signatures, 1)
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 1)

  // The visitor's own response was lost too: confirming again inside the lease asks nothing.
  assert.equal((await json(await lost.confirm())).body.state, 'executing')
  assert.deepEqual(actions(pool, lost.id), ['fund'])

  // Status reads, from this and another service process, ask the broker about this ID only.
  const seen = await json(await s.get(`/api/demo/top-ups/${lost.id}`))
  assert.equal(seen.body.state, 'submitted')
  assert.equal(seen.body.transactions[0].hash, (await pool.record(lost.id))!.hash)
  const other = await serve(t, db, world, true, pool.port)
  pool.chain.mine()
  pool.chain.advance(1)
  assert.equal((await json(await other.get(`/api/demo/top-ups/${lost.id}`))).body.state, 'settled')
  assert.deepEqual(actions(pool, lost.id), ['fund', 'status', 'status'])

  // A lost answer, then a lapsed claim: the next confirmation asks again with the same ID, and
  // the broker reconciles from its journal instead of signing again.
  cooldown(world, pool)
  pool.faults.loseNextReply = true
  const again = await topUp(s, 'pool')
  assert.equal(again.confirmed.body.state, 'executing')

  // A reclaimed attempt that certainly never ran proves nothing about the first one: it stays.
  world.seconds += 121
  pool.faults.refuseNextInvoke = true
  assert.equal((await json(await again.confirm())).body.state, 'executing')
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 2)
  world.seconds += 121
  const reclaimed = await json(await again.confirm())
  assert.equal(reclaimed.body.state, 'submitted', JSON.stringify(reclaimed.body))
  assert.deepEqual(actions(pool, again.id), ['fund', 'fund'])
  pool.chain.mine()
  pool.chain.advance(1)
  assert.equal((await json(await s.get(`/api/demo/top-ups/${again.id}`))).body.state, 'settled')

  // The request itself was lost: the broker never accepted it, so status reads find nothing
  // and change nothing (the slot stays held); the next confirmation after the lease funds it.
  cooldown(world, pool)
  pool.faults.dropNextRequest = true
  const dropped = await topUp(s, 'pool')
  assert.equal(dropped.confirmed.body.state, 'executing')
  const absent = await json(await s.get(`/api/demo/top-ups/${dropped.id}`))
  assert.equal(absent.body.state, 'executing', JSON.stringify(absent.body))
  assert.equal(await pool.record(dropped.id), null)
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 3)
  world.seconds += 121
  assert.equal((await json(await dropped.confirm())).body.state, 'submitted')
  assert.deepEqual(actions(pool, dropped.id), ['status', 'fund'])
  pool.chain.mine()
  pool.chain.advance(1)
  assert.equal((await json(await s.get(`/api/demo/top-ups/${dropped.id}`))).body.state, 'settled')

  // Three top-ups, three signatures, three mints; every broker request named its own row.
  assert.equal(pool.chain.world.signatures, 3)
  assert.equal(new Set(pool.chain.world.sent).size, 3)
  assert.equal(pool.chain.world.included.size, 3)
  const mine = new Set<string>([lost.id, again.id, dropped.id])
  assert.deepEqual(
    pool.received.filter((r) => !mine.has(r.requestId)),
    [],
  )
  assert.equal(await remaining(s, 'pool'), limits.pool.perDay - 3)
})

test('pool availability follows the relay and the manifest it pins', async (t) => {
  const db = await migratedDatabase(t)
  const world = controlledWorld()
  const pool = await poolBroker(t, db, world)
  const s = await serve(t, db, world, true, pool.port)
  const offered = async () =>
    (await json(await s.get('/api/demo/top-ups'))).body.targets.find(
      (x: { target: string }) => x.target === 'pool',
    ).available
  const propose = async () =>
    (await s.post('/api/demo/top-ups', { id: randomUUID(), target: 'pool' })).status

  assert.equal(await offered(), true)

  // A relay pinned to another release's manifest is not this deployment's broker.
  pool.pin('0'.repeat(64))
  world.seconds += 5
  assert.equal(await offered(), false)
  assert.equal(await propose(), 503)
  pool.pin(manifestDigest)
  world.seconds += 5
  assert.equal(await offered(), true)

  // A request ID the broker cannot take is refused before any write.
  const nonRandom = '00000000-0000-1000-8000-000000000000'
  const refused = await s.post('/api/demo/top-ups', { id: nonRandom, target: 'pool' })
  assert.equal(refused.status, 400)

  // A stopped relay withdraws the pool; nothing was ever journaled or invoked.
  await pool.stop()
  world.seconds += 5
  assert.equal(await offered(), false)
  assert.equal(await propose(), 503)
  assert.deepEqual((await ledgerRows(db)).demo, [])
  assert.deepEqual(pool.received, [])
})
