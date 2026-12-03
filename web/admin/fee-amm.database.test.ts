import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { after, before } from 'node:test'
import { runInNewContext } from 'node:vm'
import { setTimeout as sleep } from 'node:timers/promises'
import fc from 'fast-check'
import { keccak256 } from 'viem'
import { runs } from '../../sim/budget.ts'
import { testDatabase } from '../../db/test-database.ts'
import { createAdmin } from '../../server/identity/admin.ts'
import { treasuryRoutes } from '../../server/admin/treasury.ts'
import { feeOperations } from '../../server/admin/amm-service.ts'
import { envelope, type Intent } from '../../server/admin/amm-policy.ts'
import type { SignedProof } from '../../server/admin/amm-journal.ts'
import { id, p, r, sign, storage } from '../../chain/fee-amm/fixture.test-support.ts'
import { system } from '../../shared/runtime/index.ts'

// Exercise the actual script served by /admin through its guarded HTTP endpoints. This DOM port
// tests handlers without claiming a real browser download prompt, CSP or testnet transaction;
// tools/fee-amm/browser (the fee browser check) drives the same page in Chromium.

const origin = 'http://localhost'
const credential = 'only the separately authenticated operator cookie works'
const root = '/api/admin/fee-amm'
const base = 'https://explore.testnet.tempo.xyz'
const decimal = (n: bigint) => `${n / 1_000_000n}.${String(n % 1_000_000n).padStart(6, '0')}`

type Chain = Parameters<typeof feeOperations>[2]

async function operator() {
  const { db, close } = await testDatabase()
  const admin = createAdmin({ runtime: system, db, origin, credential })
  const login = await treasuryRoutes(admin, null).request('/api/operator/session', {
    method: 'POST',
    headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  })
  assert.equal(login.status, 204)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!
  return { admin, cookie, close }
}

// One operator session on one database for the file; each run gets its own Fee AMM journal.
let session: Awaited<ReturnType<typeof operator>>
before(async () => {
  session = await operator()
})
after(() => session.close())

// --------------------------------------------------------------------- guards

const reads = [
  '/admin/treasury',
  '/admin/fee-amm.js',
  '/pool',
  '/latest',
  '/:id/instruction',
  '/:id/status',
]
const writes = ['/preview', '/:id/submit', '/:id/retry']
const request = fc.record({
  path: fc.constantFrom(...reads, ...writes),
  id: fc.oneof(fc.constant(id), fc.uuid({ version: 4 })),
  cookie: fc.constantFrom('none', 'wallet', 'forged', 'operator'),
  origin: fc.oneof(
    fc.constantFrom('none', origin, 'https://elsewhere.invalid', 'null', 'https://localhost'),
    fc.domain().map((d) => `https://${d}`),
  ),
  body: fc.constantFrom('exact', 'extra', 'missing', 'typed'),
})

// Every treasury request needs the separately authenticated operator session, and every write
// also the exact origin; a wallet session or any other cookie is no operator. A refused request
// and a preview with anything but its exact fields reach neither the journal nor the chain.
test('treasury routes admit only the operator, writes only from the exact origin', async (t) => {
  const { admin, cookie } = session
  const { journal } = storage(t)
  const touched: string[] = []
  const chain: Chain = {
    snapshot: async () => (touched.push('snapshot'), r.at),
    quote: async (request, kind, amount) => {
      touched.push('quote')
      return { ...r, id: request, kind, amountUnits: String(amount) }
    },
    final: async () => (touched.push('final'), null),
    network: {
      lookup: async () => (touched.push('lookup'), 'absent'),
      send: async () => (touched.push('send'), Promise.reject(Error('unreachable'))),
    },
  }
  const app = treasuryRoutes(admin, feeOperations(p, journal, chain, () => 1001))
  const wallet = cookie.replace('__Host-demousd-admin', '__Host-demousd-wallet')
  const forged = cookie.replace(/=.*/, '=' + 'A'.repeat(43))

  await fc.assert(
    fc.asyncProperty(request, async (q) => {
      const path = (q.path.startsWith('/admin') ? q.path : root + q.path).replace(':id', q.id)
      const write = writes.includes(q.path)
      const terms = { id: q.id, kind: 'mint', amount: '0.01' }
      const body = !write
        ? undefined
        : q.path !== '/preview'
          ? q.path.endsWith('submit')
            ? { bytes: sign() }
            : {}
          : q.body === 'exact'
            ? terms
            : q.body === 'extra'
              ? { ...terms, recipient: p.token }
              : q.body === 'missing'
                ? { id: q.id, kind: 'mint' }
                : { ...terms, amount: 0.01 }
      const headers: Record<string, string> = {
        cookie: { none: '', wallet, forged, operator: cookie }[q.cookie],
      }

      if (q.origin !== 'none') headers.origin = q.origin

      if (write) headers['Content-Type'] = 'application/json'

      const before = { op: JSON.stringify(journal.find()), touched: touched.length }
      const res = await app.request(path, {
        method: write ? 'POST' : 'GET',
        headers,
        ...(body && { body: JSON.stringify(body) }),
      })
      const refused =
        write && q.origin !== origin ? 403 : q.cookie !== 'operator' ? 401 : undefined

      if (refused) assert.equal(res.status, refused, `${q.path} ${q.cookie} ${q.origin}`)
      else assert.ok(![401, 403].includes(res.status), `${q.path} admitted`)

      if (refused || (q.path === '/preview' && q.body !== 'exact')) {
        if (!refused) assert.equal(res.status, 409)

        assert.equal(JSON.stringify(journal.find()), before.op)
        assert.equal(touched.length, before.touched)
      }
    }),
    {
      seed: 0xfa01,
      numRuns: runs(34, 400),
      examples: [
        ...[...reads, ...writes].flatMap((path) =>
          ['none', 'wallet', 'forged'].map((cookie) => [
            { path, id, cookie, origin, body: 'exact' } as const,
          ]),
        ),
        ...writes.flatMap((path) =>
          ['none', 'https://elsewhere.invalid'].map((origin) => [
            { path, id, cookie: 'operator', origin, body: 'exact' } as const,
          ]),
        ),
        [{ path: '/preview', id, cookie: 'operator', origin, body: 'extra' }],
      ],
    },
  )
})

// --------------------------------------------------------------------- the operator page

class NodePort {
  textContent = ''
  hidden = false
  disabled = false
  href = ''
  value = ''
  files: { size: number; text(): Promise<string> }[] = []
  children: NodePort[] = []
  replaceChildren(...parts: (NodePort | string)[]) {
    this.children = parts.filter((part) => typeof part !== 'string')
    this.textContent = parts
      .map((part) => (typeof part === 'string' ? part : part.textContent))
      .join('')
  }
  removeAttribute(name: string) {
    if (name === 'href') this.href = ''
  }
  onclick!: () => Promise<void>
  onchange!: () => void
}

// What the operator asks for and what the chain then proves: an amount within the reserve, its
// quote, and the finalized outcome (spend, minted shares, fee, reserves and whether it matched
// the preview). A secret detail of a later RPC failure must never reach the page.
const scenario = fc
  .record({
    kind: fc.constantFrom<Intent['kind']>('mint', 'rebalance'),
    units: fc.bigInt({ min: 1n, max: 20_000n }),
    quote: fc.bigInt({ min: 1n, max: 1_000_000n }),
    shares: fc.bigInt({ min: 0n, max: 100_000n }),
    fee: fc.bigInt({ min: 1n, max: 100_000n }),
    gained: fc.bigInt({ min: 0n, max: 10n ** 9n }),
    previewMatch: fc.boolean(),
    secret: fc.stringMatching(/^[a-z]{6,12}$/).map((s) => `private RPC ${s}`),
  })
  .map((s) => ({ ...s, quote: s.kind === 'rebalance' ? 1n + (s.quote % s.units) : s.quote }))

// The served controls preview, hand off the exact instruction and its digest, submit only the
// imported signed file once, never show the signed bytes, never broadcast from a poll, report
// finality as the chain proves it (warning when it differs from the preview), and fall back to
// a stale state, without the RPC's detail, when the chain becomes unavailable.
test('the operator page hands off, submits once and reports what the chain proves', async (t) => {
  const { admin, cookie } = session

  await fc.assert(
    fc.asyncProperty(scenario, async (s) => {
      const { journal } = storage(t)
      const mint = s.kind === 'mint'
      const terms: Intent = {
        ...r,
        kind: s.kind,
        amountUnits: String(s.units),
        quoteUnits: String(s.quote),
      }
      const raw = sign(envelope(p, { ...terms, id }))
      const validatorUnits = BigInt(r.at.validatorUnits) + s.gained
      let included = false,
        reads = 0,
        writes = 0,
        unavailable = false
      const proof: SignedProof = {
        state: 'finalized',
        block: r.at.block,
        blockHash: r.at.blockHash,
        feeUnits: String(s.fee),
        validatorSpendUnits: String(mint ? s.units : s.quote),
        lpReceiveShares: String(s.shares),
        after: { ...r.at, validatorUnits: String(validatorUnits) },
        previewMatch: s.previewMatch,
      }
      const ops = feeOperations(
        p,
        journal,
        {
          snapshot: async () => {
            if (unavailable) throw Error(s.secret)

            reads++
            const units = included ? String(validatorUnits) : r.at.validatorUnits
            return { ...r.at, validatorUnits: units }
          },
          quote: async (request, kind, amount) => ({
            ...terms,
            id: request,
            kind,
            amountUnits: String(amount),
          }),
          final: async () => (included ? proof : null),
          network: {
            lookup: async () => 'absent',
            send: async (bytes) => {
              writes++
              return keccak256(bytes)
            },
          },
        },
        () => 1001,
      )
      const app = treasuryRoutes(admin, ops)
      const fetchPage = (path: string, options?: RequestInit) =>
        app.request(path, { ...options, headers: { ...options?.headers, origin, cookie } })
      const html = await (await fetchPage('/admin/treasury')).text()
      const nodes = new Map<string, NodePort>()

      for (const [, name] of html.matchAll(/id="(amm-[\w-]+)"/g)) nodes.set(name!, new NodePort())

      const el = (name: string) => nodes.get('amm-' + name)!
      let tick!: () => void
      const js = await (await fetchPage('/admin/fee-amm.js')).text()
      runInNewContext(js, {
        document: {
          getElementById: (name: string) => nodes.get(name),
          createElement: () => new NodePort(),
          hidden: false,
        },
        crypto: { randomUUID: () => id },
        fetch: fetchPage,
        Date: class extends Date {
          static override now() {
            return 1001000
          }
        },
        setInterval: (fn: () => void) => {
          tick = fn
        },
      })

      async function until(predicate: () => boolean) {
        for (let i = 0; i < 150 && !predicate(); i++) await sleep(10)

        assert.ok(predicate())
      }

      await until(() => reads === 1 && !!el('pool').textContent)
      assert.deepEqual(
        el('pool').children.map((node) => node.href),
        [p.token, p.validatorToken, r.at.validator].map((value) => `${base}/address/${value}`),
      )
      el('amount').value = decimal(s.units)
      el('kind').value = s.kind
      await el('preview').onclick()
      const spend = decimal(mint ? s.units : s.quote)
      const receives = mint ? `${s.quote} LP shares` : `${decimal(s.units)} demousd`
      assert.ok(
        el('review').textContent.includes(
          `spend ${spend} validator token; treasury receives ${receives}`,
        ),
        el('review').textContent,
      )
      assert.deepEqual(
        el('review').children.map((node) => node.href),
        [`${base}/address/${r.treasury}`],
      )
      assert.equal(el('download').hidden, false)
      const download = await fetchPage(el('download').href)
      assert.equal(download.headers.get('cache-control'), 'no-store')
      assert.match(download.headers.get('content-disposition')!, /attachment/)
      const text = await download.text()
      assert.deepEqual(JSON.parse(text).intent, { ...terms, id })
      assert.ok(el('review').textContent.includes(createHash('sha256').update(text).digest('hex')))
      assert.equal(writes, 0)
      el('file').files = [{ size: raw.length, text: async () => raw }]
      el('file').onchange()
      assert.equal(el('submit').disabled, false)
      await el('submit').onclick()
      assert.equal(writes, 1)
      assert.match(el('review').textContent, /pending/)
      assert.equal(el('download').hidden, true)
      assert.equal(el('retry').hidden, false)

      for (const node of nodes.values()) assert.ok(!node.textContent.includes(raw))

      included = true
      tick()
      await until(() => el('review').textContent.startsWith(`${s.kind} · finalized · ${id}`))
      assert.ok(el('pool').textContent.includes(decimal(validatorUnits) + ' validator token'))
      assert.equal(el('retry').hidden, true)
      assert.ok(el('review').textContent.includes(`minted ${s.shares} LP shares`))
      assert.ok(el('review').textContent.includes(`Actual fee ${decimal(s.fee)} validator`))
      assert.equal(
        el('review').textContent.includes('Warning: finalized observations differ'),
        !s.previewMatch,
      )
      assert.equal(el('receipt').href, `${base}/tx/${keccak256(raw)}`)
      assert.equal(writes, 1, 'poll cannot broadcast')

      for (const node of nodes.values()) assert.ok(!node.textContent.includes(raw))

      unavailable = true
      await el('refresh').onclick()
      assert.match(el('pool').textContent, /Stale or unavailable/)
      assert.equal(el('preview').disabled, true)
      const error = await fetchPage(root + '/pool')
      assert.equal(error.status, 503)
      assert.ok(!(await error.text()).includes(s.secret))

      for (const node of nodes.values()) assert.ok(!node.textContent.includes(s.secret))
    }),
    {
      seed: 0xfa02,
      numRuns: runs(1, 15),
      examples: [
        [
          {
            kind: 'mint',
            units: 10_000n,
            quote: 5000n,
            shares: 4999n,
            fee: 1n,
            gained: 10_000n,
            previewMatch: false,
            secret: 'private RPC detail',
          },
        ],
        [
          {
            kind: 'rebalance',
            units: 10_000n,
            quote: 9990n,
            shares: 0n,
            fee: 1n,
            gained: 9990n,
            previewMatch: true,
            secret: 'private RPC detail',
          },
        ],
      ],
    },
  )
})
