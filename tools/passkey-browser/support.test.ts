// Properties of the passkey browser harness's guards (ceremony.ts, site.ts): which requests the
// browser may send, how the rejection rewrite treats a submission, how a rejection is diagnosed,
// which storage it may use, and which requests the disposable site admits. The full ceremony
// through a real Chromium and virtual authenticator is the passkey browser lane
// (`node tools/passkey-browser/run.mjs`).
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { runs } from '../../sim/budget.ts'
import { allowed, checkRejectionResponse, rejectionPostData } from './ceremony.ts'
import { counts, disposableDatabase, site } from './site.ts'

const session = '/api/identity/session'
const challenge = '/api/identity/challenge'
// The only writes and reads the ceremony makes, besides the generated wallet assets.
const posts = [session, challenge, '/api/identity/logout', '/api/diagnostics/wallet-failure']
const reads = [session, '/api/wallet', '/api/deployment', '/favicon.ico']
const elsewhere = [
  '/',
  '/operator',
  '/.env',
  '/api/transfers',
  '/api/deposits',
  '/api/redemptions',
  '/api/operations/test/signature',
  '/api/admin/report',
]
const assetPaths = ['/', '/assets/wallet.js', '/assets/wallet.css', '/fonts/a.woff2']
const port = fc.integer({ min: 1024, max: 65_534 }) // and the next port, for another listener

test('the browser sends only exact-origin requests for the ceremony routes and assets', () => {
  const request = fc.record({
    port,
    method: fc.oneof({ weight: 4, arbitrary: fc.constantFrom('GET', 'POST') }, fc.constantFrom('PUT', 'DELETE', 'HEAD')),
    scheme: fc.oneof({ weight: 6, arbitrary: fc.constant('http') }, fc.constant('https')),
    host: fc.oneof({ weight: 6, arbitrary: fc.constant('localhost') }, fc.constantFrom('elsewhere', '127.0.0.1')),
    otherPort: fc.oneof({ weight: 6, arbitrary: fc.constant(false) }, fc.constant(true)),
    userinfo: fc.oneof({ weight: 6, arbitrary: fc.constant('') }, fc.constantFrom('user@', 'user:pw@')),
    path: fc.constantFrom(...posts, ...reads, ...elsewhere, ...assetPaths, '/assets/other.js', '/api/wallet/../.env', ''),
    query: fc.oneof({ weight: 6, arbitrary: fc.constant('') }, fc.constantFrom('?', '?query', '#', '#x')),
    assets: fc.subarray(assetPaths),
  })

  fc.assert(
    fc.property(request, (r) => {
      const origin = `http://localhost:${r.port}`
      const at = r.otherPort ? r.port + 1 : r.port
      const raw = `${r.scheme}://${r.userinfo}${r.host}:${at}${r.path}${r.query}`
      const assets = new Map(r.assets.map((path) => [path, 'asset']))
      const exact =
        r.scheme === 'http' &&
        r.host === 'localhost' &&
        !r.otherPort &&
        !r.userinfo &&
        r.path.startsWith('/') &&
        !r.path.includes('..') &&
        !r.query
      const listed =
        r.method === 'GET'
          ? reads.includes(r.path) || assets.has(r.path)
          : r.method === 'POST' && posts.includes(r.path)
      assert.equal(allowed(r.method, raw, origin, assets), exact && listed)
    }),
    {
      seed: 0xa110,
      numRuns: runs(200, 8000),
      // The fixture's two admitted requests: the page and a passkey sign-in.
      examples: [
        [{ port: 4444, method: 'GET', scheme: 'http', host: 'localhost', otherPort: false, userinfo: '', path: '/', query: '', assets: ['/'] }],
        [{ port: 4444, method: 'POST', scheme: 'http', host: 'localhost', otherPort: false, userinfo: '', path: session, query: '', assets: ['/'] }],
      ],
    },
  )
})

test('the rejection rewrite swaps only the challenge of an eligible submitted assertion', () => {
  const challengeArb = fc.stringMatching(/^[A-Za-z0-9_-]{64}$/)
  const submission = fc.record({
    original: challengeArb,
    other: challengeArb,
    response: fc.oneof(
      { weight: 6, arbitrary: fc.dictionary(fc.string(), fc.jsonValue(), { minKeys: 1, maxKeys: 3 }) },
      fc.constantFrom(null, 0, '', false), // a falsy response is not an assertion
    ),
    rest: fc.dictionary(fc.constantFrom('publicKey', 'extra', 'id'), fc.jsonValue(), { maxKeys: 2 }),
    change: fc.constantFrom(
      'none',
      'none',
      'none',
      'null',
      'truncated',
      'oversized',
      'limit',
      'no-assertion',
      'no-challenge',
      'short-challenge',
      'bad-challenge',
      'same-challenge',
    ),
  })

  fc.assert(
    fc.property(submission, (s) => {
      fc.pre(s.original !== s.other)
      const body: Record<string, unknown> = {
        ...s.rest,
        assertion: { response: s.response, id: 'cred' },
        challenge: s.original,
      }

      if (s.change === 'no-assertion') delete body.assertion

      if (s.change === 'no-challenge') delete body.challenge

      if (s.change === 'short-challenge') body.challenge = s.original.slice(1)

      if (s.change === 'bad-challenge') body.challenge = s.original.slice(1) + '='

      if (s.change === 'same-challenge') body.challenge = s.other

      const json = JSON.stringify(body)
      const data =
        s.change === 'null'
          ? null
          : s.change === 'truncated'
            ? Buffer.from(json.slice(0, -1))
            : s.change === 'oversized'
              ? Buffer.from(json.padEnd(32_769))
              : s.change === 'limit'
                ? Buffer.from(json.padEnd(32_768))
                : Buffer.from(json)
      // Eligible: a whole submission within the identity handler's body limit, carrying an
      // assertion response and its own well-formed challenge, which is not the other one.
      const eligible = ['none', 'limit'].includes(s.change) && !!s.response && data!.length <= 32_768
      const rewritten = rejectionPostData(data, s.other)

      if (!eligible) assert.equal(rewritten, null)
      else {
        // Everything the browser signed is kept; only the challenge names the other one.
        assert.ok(rewritten)
        assert.deepEqual(
          JSON.parse(rewritten),
          JSON.parse(JSON.stringify({ ...body, challenge: s.other })),
        )
      }
    }),
    { seed: 0x2e57, numRuns: runs(100, 5000) },
  )
})

test('a rejection is diagnosed at the first check it fails', async () => {
  const reply: fc.Arbitrary<{ status: number; body: string; cookie: string | null }> = fc.record({
    status: fc.oneof(
      { weight: 4, arbitrary: fc.constant(401) },
      fc.constantFrom(200, 204, 299, 400, 403, 429, 500, 599, 418, 302),
      fc.integer({ min: 100, max: 599 }),
    ),
    body: fc.oneof(
      { weight: 3, arbitrary: fc.constant('{"error":"Invalid passkey proof"}') },
      fc.constantFrom('unreadable', '{"error":"Fresh challenge required"}', 'null', '{}'),
      fc.jsonValue().map((value) => JSON.stringify(value)),
    ),
    cookie: fc.oneof({ weight: 3, arbitrary: fc.constant(null) }, fc.constantFrom('test-only', '')),
  })
  const classOf = (status: number) =>
    status >= 200 && status < 300
      ? 'reject-status-2xx'
      : status === 400
        ? 'reject-status-400'
        : status === 403
          ? 'reject-status-403'
          : status === 429
            ? 'reject-status-429'
            : status >= 500 && status < 600
              ? 'reject-status-5xx'
              : 'reject-status-other'

  await fc.assert(
    fc.asyncProperty(reply, async (r) => {
      const steps: string[] = []
      const check = checkRejectionResponse(
        { status: () => r.status, json: async () => JSON.parse(r.body), headerValue: async () => r.cookie },
        (value) => steps.push(value),
      )
      let parsed: unknown, readable = true

      try {
        parsed = JSON.parse(r.body)
      } catch {
        readable = false
      }

      const proof = readable && (parsed as { error?: unknown } | null)?.error === 'Invalid passkey proof'
      const expected =
        r.status !== 401
          ? [classOf(r.status)]
          : !readable
            ? ['reject-401-body']
            : !proof
              ? ['reject-401-body', 'reject-401-invalid-proof']
              : ['reject-401-body', 'reject-401-invalid-proof', 'reject-no-cookie']

      // Only an HTTP 401 naming an invalid proof and setting no cookie is the expected rejection.
      if (r.status === 401 && proof && r.cookie === null) await check
      else await assert.rejects(check)

      assert.deepEqual(steps, expected)
    }),
    {
      seed: 0xd1a6,
      numRuns: runs(100, 5000),
      // The fixtures this replaced: one per status class, and each 401 check failing in turn.
      examples: (
        [
          [200, '', null],
          [400, '', null],
          [403, '', null],
          [429, '', null],
          [500, '', null],
          [418, '', null],
          [401, 'unreadable', null],
          [401, '{"error":"Fresh challenge required"}', null],
          [401, '{"error":"Invalid passkey proof"}', 'test-only'],
        ] as const
      ).map(([status, body, cookie]): [{ status: number; body: string; cookie: string | null }] => [
        { status, body, cookie },
      ]),
    },
  )
})

test('any configured external database is refused before a pool opens', () => {
  const saved = process.env.DATABASE_URL

  try {
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom('forbidden', 'postgres://user:pw@db/demousd'), fc.string({ minLength: 1 })),
        (url) => {
          process.env.DATABASE_URL = url
          assert.throws(disposableDatabase, { message: 'Refusing external storage' })
        },
      ),
      { seed: 0xdb0, numRuns: runs(50, 2000) },
    )
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = saved
  }
})

test('the site admits only its run, and a missing proof spends its challenge', async (t) => {
  // Runnable under a parent suite that configures PostgreSQL: the store is always in-process.
  const saved = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  let store

  try {
    store = await disposableDatabase()
  } finally {
    if (saved !== undefined) process.env.DATABASE_URL = saved
  }

  t.after(store.close)
  const { db } = store
  const origin = 'http://localhost:4444'
  const assets = new Map([['/', 'test asset']])
  const call = (
    app: ReturnType<typeof site>['app'],
    path: string,
    init: {
      method?: string
      body?: object | undefined
      headers?: Record<string, string>
      base?: string
    },
  ) =>
    app.request((init.base ?? origin) + path, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', ...init.headers },
      ...(init.body && { body: JSON.stringify(init.body) }),
    })

  // Each run is a fresh site (its own run ticket) on the same store.
  const request = fc.record({
    base: fc.oneof(
      { weight: 6, arbitrary: fc.constant(origin) },
      fc.constantFrom('http://localhost:4445', 'https://localhost:4444', 'http://127.0.0.1:4444'),
    ),
    ticket: fc.oneof({ weight: 6, arbitrary: fc.constant('run') }, fc.constantFrom('incorrect', 'missing')),
    query: fc.oneof({ weight: 6, arbitrary: fc.constant('') }, fc.constant('?x=1')),
    route: fc.constantFrom(
      'GET /',
      'GET /missing.js',
      'GET /api/deployment',
      'GET /favicon.ico',
      'GET /api/wallet',
      'GET /api/identity/session',
      'POST /api/identity/challenge',
      'POST /api/identity/logout',
      'POST /api/transfers',
      'POST /api/deposits',
      'POST /api/redemptions',
      'POST /api/operations/test/signature',
      'POST /api/wallet',
    ),
    requestOrigin: fc.oneof({ weight: 4, arbitrary: fc.constant('same') }, fc.constantFrom('other', 'missing')),
  })
  const route = (r: { route: string; requestOrigin: string }) => {
    const [method, path] = r.route.split(' ') as [string, string]
    const guarded = method === 'POST' && path.startsWith('/api/identity/')

    if (guarded && r.requestOrigin !== 'same') return 403

    return (
      {
        'GET /': 200,
        'GET /api/deployment': 200,
        'GET /favicon.ico': 204,
        'GET /api/wallet': 401,
        'GET /api/identity/session': 401,
        'POST /api/identity/challenge': 200,
        'POST /api/identity/logout': 204,
      }[r.route] ?? 404
    )
  }

  await fc.assert(
    fc.asyncProperty(request, async (r) => {
      const { app, ticket } = site(db, origin, assets)
      const [method, path] = r.route.split(' ') as [string, string]
      const headers: Record<string, string> = {
        ...(r.ticket !== 'missing' && { 'x-test-run': r.ticket === 'run' ? ticket : 'incorrect' }),
        ...(r.requestOrigin !== 'missing' && {
          Origin: r.requestOrigin === 'same' ? origin : 'http://other',
        }),
        ...(path === '/api/wallet' && { 'X-Expected-Wallet': '0x' + '1'.repeat(40) }),
      }
      const response = await call(app, path + r.query, {
        method,
        body: method === 'POST' ? {} : undefined,
        headers,
        base: r.base,
      })

      // No request without the exact origin, this run's ticket and no query reaches a route;
      // past the gate, payment writes do not exist and wallet reads need a session.
      const admitted = r.base === origin && r.ticket === 'run' && !r.query
      assert.equal(response.status, admitted ? route(r) : 403, `${r.route}`)

      if (response.status === 200 && r.route === 'POST /api/identity/challenge') {
        assert.match((await response.json()).challenge, /^[A-Za-z0-9_-]{64}$/)
      }
    }),
    {
      seed: 0x517e,
      numRuns: runs(40, 600),
      // The fixtures this replaced: a wrong ticket, another port, and a foreign Origin.
      examples: [
        [{ base: origin, ticket: 'incorrect', query: '', route: 'GET /', requestOrigin: 'same' }],
        [{ base: 'http://localhost:4445', ticket: 'run', query: '', route: 'GET /', requestOrigin: 'same' }],
        [{ base: origin, ticket: 'run', query: '', route: 'POST /api/identity/challenge', requestOrigin: 'other' }],
      ],
    },
  )

  const missingProof = fc.constantFrom<Record<string, unknown>>(
    {},
    { assertion: null },
    { assertion: {} },
    { assertion: { id: 123 } },
    { assertion: { id: '' } },
    { assertion: { id: 'not a credential id!' } },
  )

  await fc.assert(
    fc.asyncProperty(missingProof, fc.integer({ min: 1, max: 3 }), async (proof, retries) => {
      const { app, ticket } = site(db, origin, assets)
      const headers = { 'x-test-run': ticket, Origin: origin }
      const { challenge: issued } = await (await call(app, challenge, { body: {}, headers })).json()

      // The first submission spends the challenge and is diagnosed as an invalid proof with
      // no session; every later one finds no fresh challenge.
      const denied = await call(app, session, { body: { ...proof, challenge: issued }, headers })
      assert.equal(denied.status, 401)
      const steps: string[] = []
      await checkRejectionResponse(
        {
          status: () => denied.status,
          json: () => denied.json(),
          headerValue: async (name) => denied.headers.get(name),
        },
        (value) => steps.push(value),
      )
      assert.deepEqual(steps, ['reject-401-body', 'reject-401-invalid-proof', 'reject-no-cookie'])

      for (let i = 0; i < retries; i++) {
        const spent = await call(app, session, { body: { ...proof, challenge: issued }, headers })
        assert.equal(spent.status, 401)
        assert.deepEqual(await spent.json(), { error: 'Fresh challenge required' })
      }

      assert.equal((await call(app, session, { headers })).status, 401)
      assert.deepEqual(await counts(db), { credentials: 0, sessions: 0 })
    }),
    { seed: 0x5e55, numRuns: runs(4, 60), examples: [[{}, 1]] },
  )
})
