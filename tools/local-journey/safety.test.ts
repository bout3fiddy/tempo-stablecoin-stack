// Properties of the live local journey's safety rails (safety.ts, browser.ts): who may start it,
// which origin and requests the browser may reach, which writes a payment permission admits,
// what the journal records, and which public replies may become evidence.
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { getAddress, type Address } from 'viem'
import { runs } from '../../sim/budget.ts'
import { chromiumArgs, inputAmount, PaymentPermit, sameSite } from './browser.ts'
import type { Kind } from './chain.ts'
import {
  boundedJson,
  createJournal,
  localOrigin,
  options,
  Refusal,
  type Journal,
} from './safety.ts'

// ---------------------------------------------------------------- origins

type Origin = { scheme: string; host: string; port: string | undefined; suffix: string }
const defaults: Record<string, string> = { http: '80', https: '443' }
const originArb: fc.Arbitrary<Origin> = fc.record({
  scheme: fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom('http', 'https') },
    fc.constantFrom('HTTP', 'ws', 'file'),
  ),
  host: fc.oneof(
    { weight: 4, arbitrary: fc.constant('localhost') },
    fc.constantFrom(
      '127.0.0.1',
      '[::1]',
      'localhost.',
      'LOCALHOST',
      'local.test',
      '127.1',
      'user@localhost',
      'localhost@remote.test',
      '[::ffff:7f00:1]',
    ),
  ),
  port: fc.oneof(
    fc.constant(undefined),
    fc.integer({ min: 1, max: 65_535 }).map(String),
    fc.constantFrom('80', '443', '3000', '0', '03000', '65536', '99999'),
  ),
  suffix: fc.oneof(
    { weight: 4, arbitrary: fc.constant('') },
    fc.constantFrom('/', '/api', '?key=secret', '#x'),
  ),
})
const text = (o: Origin) =>
  `${o.scheme}://${o.host}${o.port === undefined ? '' : ':' + o.port}${o.suffix}`
const local: Origin = { scheme: 'http', host: 'localhost', port: '3000', suffix: '' }

/** localOrigin's verdict from the parts: the exact canonical http(s)://localhost[:port] only. */
function verdict(o: Origin | undefined): 'ok' | 'explicit' | 'invalid' | 'canonical' {
  if (!o || !['http', 'https'].includes(o.scheme) || o.host !== 'localhost' || o.suffix) {
    return 'explicit'
  }

  if (o.port === undefined) return 'ok'

  if (!/^[1-9]\d{0,4}$/.test(o.port)) return 'explicit'

  if (Number(o.port) > 65_535) return 'invalid'

  return o.port === defaults[o.scheme] ? 'canonical' : 'ok'
}

const refusals = {
  explicit: { message: 'Explicit localhost origin required' },
  canonical: { message: 'Expected canonical localhost origin' },
  invalid: TypeError,
}

test('only an exact canonical secure-loopback origin is accepted', () => {
  fc.assert(
    fc.property(fc.option(originArb, { freq: 12 }), (o) => {
      const raw = o ? text(o) : undefined
      const want = verdict(o ?? undefined)

      if (want === 'ok') {
        assert.equal(localOrigin(raw), raw)

        // The browser resolves only localhost, to 127.0.0.1, behind a dead proxy it may bypass
        // for this one origin and port.
        const port = o!.port ?? defaults[o!.scheme]
        assert.deepEqual(
          chromiumArgs(raw!).filter((arg) => /^--(proxy-|host-resolver-rules)/.test(arg)),
          [
            '--proxy-server=http://127.0.0.1:1',
            `--proxy-bypass-list=<-loopback>;${o!.scheme}://localhost:${port}`,
            '--host-resolver-rules=MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ^NOTFOUND',
          ],
        )
      } else {
        assert.throws(() => localOrigin(raw), refusals[want])
        assert.throws(() => chromiumArgs(raw as string), refusals[want])
      }
    }),
    {
      seed: 0x10ca1,
      numRuns: runs(60, 5000),

      // The default port of each scheme, spelled out, is not canonical.
      examples: [[{ ...local, port: '80' }], [{ ...local, scheme: 'https', port: '443' }]],
    },
  )
})

test('only requests to the exact application origin leave the browser, by path', () => {
  const valid = originArb.map((o) => ({ ...o, suffix: '' })).filter((o) => verdict(o) === 'ok')
  const request = fc.record({
    scheme: fc.oneof(
      { weight: 4, arbitrary: fc.constantFrom('http', 'https') },
      fc.constantFrom('ws', 'file'),
    ),
    host: fc.oneof(
      { weight: 4, arbitrary: fc.constant('localhost') },
      fc.constantFrom('other.test', '127.0.0.1'),
    ),
    port: fc.oneof(
      { weight: 3, arbitrary: fc.constant('same') },
      fc.constantFrom(undefined, '80', '443', '3001'),
    ),
    userinfo: fc.oneof(
      { weight: 4, arbitrary: fc.constant('') },
      fc.constantFrom('user@', 'user:pw@', ':pw@'),
    ),
    path: fc
      .array(fc.stringMatching(/^[a-z0-9_-]{0,6}$/), { maxLength: 4 })
      .map((parts) => (parts.length ? '/' + parts.join('/') : '')),
    query: fc.oneof(
      { weight: 4, arbitrary: fc.constant('') },
      fc.constantFrom('?', '?a=1', '?key=secret'),
    ),
    hash: fc.oneof({ weight: 4, arbitrary: fc.constant('') }, fc.constantFrom('#', '#f')),
  })

  fc.assert(
    fc.property(valid, request, (o, r) => {
      const origin = text(o)
      const port = r.port === 'same' ? o.port : r.port
      const raw =
        r.scheme === 'file'
          ? `file://${r.path || '/'}`
          : `${r.scheme}://${r.userinfo}${r.host}${port === undefined ? '' : ':' + port}` +
            `${r.path}${r.query}${r.hash}`
      const effective = (scheme: string, p: string | undefined) => p ?? defaults[scheme]
      const same =
        r.scheme === o.scheme &&
        r.host === 'localhost' &&
        effective(r.scheme, port) === effective(o.scheme, o.port) &&
        !r.userinfo &&
        r.query.length < 2 &&
        r.hash.length < 2

      if (same) assert.equal(sameSite(raw, origin), r.path || '/')
      else assert.throws(() => sameSite(raw, origin), { message: 'Outside application origin' })
    }),
    { seed: 0x5a3e, numRuns: runs(60, 5000) },
  )
})

// ---------------------------------------------------------------- live opt-in

const optIns = ['moderato-42431-deposit10-send1', 'moderato-42431-deposit10-send1-redeem3']
const automation = [
  'SELENIUM_REMOTE_URL',
  'selenium_grid',
  'PW_TEST_CONNECT_WS_ENDPOINT',
  'Pw_Chromium',
  'PLAYWRIGHT_DOWNLOAD_HOST',
  'npm_config_pw_flags',
  'npm_package_config_pw_x',
]
const debugging = ['DEBUG', 'NODE_OPTIONS', 'NODE_DEBUG', 'SSLKEYLOGFILE', 'NODE_USE_ENV_PROXY']
type Env = {
  live: string | undefined
  automation: string[]
  exempt: string[]
  emptyAutomation: boolean
  debugging: string[]
  tls: string | undefined
  origin: Origin
  revision: string | undefined
  dir: string | undefined
  manifest: string | undefined
}
const complete: Env = {
  live: optIns[1],
  automation: [],
  exempt: [],
  emptyAutomation: false,
  debugging: [],
  tls: undefined,
  origin: local,
  revision: 'a'.repeat(40),
  dir: '/run/journey',
  manifest: '/run/manifest.json',
}

test('the live journey starts only on explicit opt-in, unautomated, with complete inputs', () => {
  const env: fc.Arbitrary<Env> = fc.record({
    live: fc.oneof(
      { weight: 6, arbitrary: fc.constantFrom(...optIns) },
      fc.constantFrom(undefined, '', `${optIns[0]} `, optIns[1]!.toUpperCase()),
      fc.string(),
    ),
    automation: fc.subarray(automation, { maxLength: 2 }),
    exempt: fc.subarray(['PWD', 'PLAYWRIGHT_BROWSERS_PATH']),
    emptyAutomation: fc.boolean(), // an override named but empty is not an override
    debugging: fc.subarray(debugging, { maxLength: 1 }),
    tls: fc.constantFrom(undefined, '1', '0'),
    origin: fc.oneof({ weight: 6, arbitrary: fc.constant(local) }, originArb),
    revision: fc.oneof(
      { weight: 6, arbitrary: fc.stringMatching(/^[a-f0-9]{40}$/) },
      fc.constantFrom(undefined, 'A'.repeat(40), 'a'.repeat(39)),
    ),
    dir: fc.oneof(
      { weight: 6, arbitrary: fc.constant('/run/journey') },
      fc.constantFrom(undefined, 'run/journey'),
    ),
    manifest: fc.oneof(
      { weight: 6, arbitrary: fc.constant('/run/manifest.json') },
      fc.constantFrom(undefined, 'manifest.json'),
    ),
  })

  fc.assert(
    fc.property(env, (e) => {
      const input: NodeJS.ProcessEnv = {
        JOURNEY_LIVE: e.live,
        APP_ORIGIN: text(e.origin),
        JOURNEY_BUILD: e.revision,
        JOURNEY_RUN_DIR: e.dir,
        MANIFEST_PATH: e.manifest,
        NODE_TLS_REJECT_UNAUTHORIZED: e.tls,
      }

      for (const key of [...e.automation, ...e.exempt]) input[key] = e.emptyAutomation ? '' : 'set'

      for (const key of e.debugging) input[key] = '1'

      const origin = verdict(e.origin)
      const call = () => options(input)

      // Refusals in order: the opt-in first, before anything else is read.
      if (!optIns.includes(e.live as string))
        assert.throws(call, { message: 'Live opt-in required' })
      else if (e.automation.length && !e.emptyAutomation) {
        assert.throws(call, { message: 'Disable browser automation overrides' })
      } else if (e.debugging.length || e.tls === '0') {
        assert.throws(call, { message: 'Disable debugging, TLS overrides and protocol logging' })
      } else if (origin !== 'ok') assert.throws(call, refusals[origin])
      else if (!e.revision || !/^[a-f0-9]{40}$/.test(e.revision)) {
        assert.throws(call, { message: 'Expected service build commit' })
      } else if (!e.dir?.startsWith('/') || !e.manifest?.startsWith('/')) {
        assert.throws(call, { message: 'Absolute paths required' })
      } else {
        assert.deepEqual(call(), {
          origin: input.APP_ORIGIN,
          revision: e.revision,
          dir: e.dir,
          manifest: e.manifest,
          sendOnly: e.live === optIns[0],
        })
      }
    }),
    {
      seed: 0x0b71,
      numRuns: runs(60, 5000),
      examples: [

        // The fixtures this replaced: no opt-in at all, and a Selenium override with opt-in.
        [{ ...complete, live: undefined }],
        [{ ...complete, automation: ['SELENIUM_REMOTE_URL'], origin: { ...local, port: '4444' } }],

        // A complete journey needs no operator credential.
        [complete],
      ],
    },
  )
})

// ---------------------------------------------------------------- payment permission

const kinds = ['deposit', 'transfer', 'redemption'] as const
const addressArb = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((bytes) => ('0x' + Buffer.from(bytes).toString('hex')) as Address)
const uuidArb = fc.uuid().map((id) => id.toLowerCase())
const operationId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/

/** Ways a submitted write can differ from the one the operator armed. */
const faults = [
  'unarmed',
  'path',
  'owner',
  'no-owner',
  'amount',
  'alias',
  'recipient',
  'recipient-case',
  'extra-term',
  'missing-term',
  'not-json',
  'oversized',
  'no-key',
  'bad-key',
] as const
type Fault = (typeof faults)[number]
type Write = {
  kind: Kind
  parties: Address[]
  sign: string | null
  amounts: Record<Kind, string> | null
  ownerCase: 'lower' | 'upper' | 'checksum'
  headerCase: 'lower' | 'title' | 'upper'
  reversed: boolean
  length: number
  key: string
  faults: Fault[]
}

test('a payment permission admits exactly the armed write, once', () => {
  const write: fc.Arbitrary<Write> = fc.record({
    kind: fc.constantFrom(...kinds),
    parties: fc.uniqueArray(addressArb, { minLength: 3, maxLength: 3 }), // owner, recipient, other
    sign: fc.option(uuidArb, { freq: 3 }),
    amounts: fc.option(
      fc.record({
        deposit: fc.stringMatching(/^\d{1,3}\.\d{2}$/),
        transfer: fc.stringMatching(/^\d{1,3}$/),
        redemption: fc.stringMatching(/^\d{1,3}\.\d{2}$/),
      }),
      { freq: 3 },
    ),
    ownerCase: fc.constantFrom('lower', 'upper', 'checksum'),
    headerCase: fc.constantFrom('lower', 'title', 'upper'),
    reversed: fc.boolean(), // key order of the terms

    // The body's length after trailing spaces; the size limit and one over it are edge cases.
    length: fc.oneof(
      { weight: 4, arbitrary: fc.constant(0) },
      fc.constantFrom(256, 257),
      fc.integer({ min: 0, max: 300 }),
    ),
    key: uuidArb,
    faults: fc.oneof(
      { weight: 2, arbitrary: fc.constant([] as Fault[]) },
      fc.subarray([...faults], { minLength: 1, maxLength: 2 }),
    ),
  })

  fc.assert(
    fc.property(write, (w) => {
      const [owner, recipient, other] = w.parties as [Address, Address, Address]
      const events: { event: string; data: object }[] = []
      const journal: Journal = {
        append: (event, data = {}) => void events.push({ event, data }),
        close() {},
      }
      const permit = new PaymentPermit(journal, w.amounts ?? undefined)
      const has = (fault: Fault) => w.faults.includes(fault)
      const id = w.sign ?? undefined
      const path = id ? `/api/operations/${id}/signature` : `/api/${w.kind}s`

      if (!has('unarmed')) {
        permit.arm(w.kind, owner, recipient, id)
        assert.deepEqual(events.splice(0), [
          { event: 'before-click', data: { kind: w.kind, action: id ? 'sign' : 'create', id } },
        ])
      }

      // The submitted write: the armed one, changed by the drawn faults.
      const amounts = w.amounts ?? inputAmount
      const terms: Record<string, string> = {
        amount: amounts[w.kind] + (has('amount') ? '0' : ''),
      }

      if (!has('missing-term')) {
        if (w.kind === 'transfer') {
          terms.recipient = has('recipient')
            ? other
            : has('recipient-case')
              ? '0x' + recipient.slice(2).toUpperCase()
              : recipient
        } else terms.alias = has('alias') ? 'fake:savings' : 'fake:checking'
      }

      if (has('extra-term')) terms.memo = 'x'

      const ordered = w.reversed ? Object.fromEntries(Object.entries(terms).reverse()) : terms
      const json = JSON.stringify(ordered)
      const body = has('not-json')
        ? json.slice(0, -1)
        : has('oversized')
          ? json.padEnd(257)
          : json.padEnd(w.length)
      const name = (header: string) =>
        w.headerCase === 'lower'
          ? header
          : w.headerCase === 'upper'
            ? header.toUpperCase()
            : header.replace(/(^|-)(\w)/g, (_, dash: string, c: string) => dash + c.toUpperCase())
      const shown = has('owner') ? other : owner
      const wallet =
        w.ownerCase === 'upper'
          ? shown.toUpperCase()
          : w.ownerCase === 'checksum'
            ? getAddress(shown)
            : shown
      const key = has('bad-key') ? w.key.toUpperCase() : w.key
      const headers: Record<string, string> = {
        cookie: 'not-evidence',
        ...(!has('no-owner') && { [name('x-expected-wallet')]: wallet }),
        ...(!has('no-key') && { [name('idempotency-key')]: key }),
      }
      const target = !has('path')
        ? path
        : id
          ? `/api/${w.kind}s`
          : `/api/${kinds.find((k) => k !== w.kind)}s`
      const consume = () => permit.consume(target, headers, body)

      // Admitted only if it is the armed write: its path, the session's wallet (any case) and,
      // for a create, a small body with exactly the armed terms and a valid operation key.
      let parsed: Record<string, unknown> | undefined

      try {
        parsed = JSON.parse(body)
      } catch {
        parsed = undefined
      }

      const exact =
        !!parsed &&
        Object.keys(parsed).length === 2 &&
        parsed.amount === amounts[w.kind] &&
        (w.kind === 'transfer' ? parsed.recipient === recipient : parsed.alias === 'fake:checking')
      const refusal =
        has('unarmed') || target !== path
          ? { message: 'Unarmed write' }
          : has('no-owner') || wallet.toLowerCase() !== owner.toLowerCase()
            ? { message: 'Wrong session' }
            : id
              ? undefined
              : body.length > 256
                ? { message: 'Invalid create body' }
                : !parsed
                  ? SyntaxError
                  : !exact
                    ? { message: 'Unexpected payment terms' }
                    : has('no-key')
                      ? { message: 'Invalid text.' }
                      : !operationId.test(key)
                        ? { message: 'Invalid operation ID.' }
                        : undefined

      if (refusal) {
        assert.throws(consume, refusal)
        assert.deepEqual(events, [])
      } else {
        consume()

        // Only the kind and the public operation key are journaled, never other headers.
        assert.deepEqual(
          events,
          id ? [] : [{ event: 'before-request', data: { kind: w.kind, key } }],
        )
      }

      // One-shot: whatever happened, the permission is spent and its path cannot be re-armed.
      assert.throws(consume, { message: 'Unarmed write' })

      if (!has('unarmed')) {
        assert.throws(() => permit.arm(w.kind, owner, recipient, id), {
          message: 'Duplicate submission',
        })
      }
    }),
    {
      seed: 0x9e1a,
      numRuns: runs(80, 8000),
      examples: (
        [

          // The fixtures this replaced: wrong amount, owner, alias, recipient and path.
          ['deposit', ['amount']],
          ['deposit', ['owner']],
          ['deposit', ['alias']],
          ['transfer', ['recipient']],
          ['redemption', ['path']],

          // And a recipient spelled in other letter case: the terms must match byte for byte.
          ['transfer', ['recipient-case']],
        ] as const
      ).map(([kind, f]): [Write] => [
        {
          kind,
          parties: ['0a', '0b', '0c'].map((byte) => `0x${byte.repeat(20)}` as Address),
          sign: null,
          amounts: null,
          ownerCase: 'lower',
          headerCase: 'lower',
          reversed: false,
          length: 0,
          key: '00112233-4455-6677-8899-aabbccddeeff',
          faults: [...f] as Fault[],
        },
      ]),
    },
  )
})

// ---------------------------------------------------------------- journal

test('the journal is exclusive, private and a permanent tombstone of every armed write', (t) => {
  const step = fc.oneof(
    fc.record({
      op: fc.constant('arm' as const),
      kind: fc.constantFrom(...kinds),
      sign: fc.option(uuidArb, { freq: 3 }),
    }),
    fc.record({ op: fc.constant('consume' as const), key: uuidArb }),
    fc.constant({ op: 'reopen' as const }),
  )
  const shared = fc.oneof({ weight: 3, arbitrary: fc.constant(false) }, fc.constant(true))
  const scratch = mkdtempSync(join(tmpdir(), 'journal-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  let n = 0

  fc.assert(
    fc.property(fc.array(step, { maxLength: 8 }), shared, (steps, open) => {
      const dir = mkdtempSync(join(scratch, `${n++}-`))

      // A group- or world-accessible directory is refused before any file exists.
      if (open) {
        chmodSync(dir, 0o750)
        assert.throws(() => createJournal(dir), { message: 'Private directory required' })
        assert.throws(() => statSync(join(dir, 'journey.jsonl')), { code: 'ENOENT' })
        return
      }

      const journal = createJournal(dir)
      const permit = new PaymentPermit(journal)
      const sender = `0x${'33'.repeat(20)}` as Address
      const recipient = `0x${'34'.repeat(20)}` as Address
      let pending: { path: string; kind: Kind; sign: boolean } | undefined
      const used = new Set<string>()
      const written: string[] = []
      const keys: string[] = []

      for (const s of steps) {

        // Exclusive creation is the lock: no second journal while this one is open.
        if (s.op === 'reopen') {
          assert.throws(() => createJournal(dir), { code: 'EEXIST' })
          continue
        }

        if (s.op === 'arm') {
          const id = s.sign ?? undefined
          const path = id ? `/api/operations/${id}/signature` : `/api/${s.kind}s`
          const arm = () => permit.arm(s.kind, sender, recipient, id)

          if (pending || used.has(path)) assert.throws(arm, { message: 'Duplicate submission' })
          else {
            arm()
            pending = { path, kind: s.kind, sign: !!id }
            used.add(path)
            written.push('before-click')
          }

          continue
        }

        // The armed write exactly or, once spent (its response lost), the same request again.
        const p = pending
        const kind = p?.kind ?? 'deposit'
        const terms =
          kind === 'transfer'
            ? { amount: inputAmount[kind], recipient }
            : { amount: inputAmount[kind], alias: 'fake:checking' }
        const consume = () =>
          permit.consume(
            p?.path ?? '/api/deposits',
            { 'x-expected-wallet': sender, 'Idempotency-Key': s.key, cookie: 'not-evidence' },
            JSON.stringify(terms),
          )
        pending = undefined

        if (!p) assert.throws(consume, { message: 'Unarmed write' })
        else {
          consume()

          if (!p.sign) {
            written.push('before-request')
            keys.push(s.key)
          }
        }
      }

      // The file is also the tombstone: closed, it still refuses a relaunch in this directory.
      journal.close()
      assert.throws(() => createJournal(dir), { code: 'EEXIST' })
      const file = join(dir, 'journey.jsonl')
      const content = readFileSync(file, 'utf8')
      assert.deepEqual(
        content
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line).event),
        written,
      )
      assert.ok(keys.every((key) => content.includes(key)) && !content.includes('not-evidence'))
      assert.equal(statSync(file).mode & 0o777, 0o600)
    }),
    {
      seed: 0x70a1,
      numRuns: runs(2, 300),

      // The fixture this replaced: a deposit whose response is lost may not be sent or armed again.
      examples: [
        [
          [
            { op: 'reopen' },
            { op: 'consume', key: '00112233-4455-6677-8899-aabbccddeeff' },
            { op: 'arm', kind: 'deposit', sign: null },
            { op: 'consume', key: '00112233-4455-6677-8899-aabbccddeeff' },
            { op: 'consume', key: '00112233-4455-6677-8899-aabbccddeeff' },
            { op: 'arm', kind: 'deposit', sign: null },
          ],
          false,
        ],

        // A shared directory is refused (a cheap case the push budget always runs).
        [[], true],
      ],
    },
  )
})

// ---------------------------------------------------------------- bounded replies

test('only an available, declared-small, fully read and parsed reply becomes evidence', async () => {
  const invalid = fc.oneof(fc.string(), fc.constantFrom('oops', ' ', '{', '')).filter((s) => {
    try {
      JSON.parse(s)
      return false
    } catch {
      return true
    }
  })
  const reply: fc.Arbitrary<Reply> = fc.record({
    body: fc.oneof(
      {
        weight: 3,
        arbitrary: fc.jsonValue().map((value) => ({ json: true, text: JSON.stringify(value) })),
      },
      invalid.map((text) => ({ json: false, text })),
    ),
    status: fc.oneof(
      { weight: 4, arbitrary: fc.constantFrom(200, 201, 299) },
      fc.constantFrom(300, 404, 429, 500, 503),
    ),
    empty: fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, fc.constant(true)), // no body
    declared: fc.constantFrom('none', 'exact', 'less', 'more', 'garbage'),
    chunks: fc.integer({ min: 1, max: 6 }),
    slack: fc.integer({ min: -3, max: 3 }), // the byte limit minus the reply's size
  })

  await fc.assert(
    fc.asyncProperty(reply, async (r) => {
      const bytes = Buffer.from(r.body.text)
      const size = bytes.length
      const limit = Math.max(0, size + r.slack)
      const declared = {
        none: undefined,
        exact: String(size),
        less: String(Math.max(0, size - 1)),
        more: String(size + 1),
        garbage: 'x',
      }[r.declared]
      const step = Math.ceil(size / r.chunks) || 1
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < size; at += step) controller.enqueue(bytes.subarray(at, at + step))

          controller.close()
        },
      })
      const response = new Response(r.empty ? null : stream, {
        status: r.status,
        ...(declared !== undefined && { headers: { 'content-length': declared } }),
      })
      const read = boundedJson(response, limit)
      const available = r.status < 300 && !r.empty && Number(declared ?? 0) <= limit

      if (!available) await assert.rejects(read, { message: 'Read unavailable or too large' })
      else if (size > limit) await assert.rejects(read, { message: 'Response exceeds byte budget' })
      else if (!r.body.json) await assert.rejects(read, SyntaxError)
      else assert.deepEqual(await read, JSON.parse(r.body.text))

      await read.catch((error: unknown) => {
        assert.ok(error instanceof Refusal || error instanceof SyntaxError)
      })
    }),
    {
      seed: 0xb0d1,
      numRuns: runs(12, 4000),

      // The fixtures this replaced: a small object, eleven bytes over ten, text, and a 503.
      examples: [
        [reply1('{"id":1}', true, 200, 2)],
        [reply1(' '.repeat(11), false, 200, -1)],
        [reply1('oops', false, 200, 6)],
        [reply1('{}', true, 503, 8)],
      ],
    },
  )
})

type Reply = {
  body: { json: boolean; text: string }
  status: number
  empty: boolean
  declared: 'none' | 'exact' | 'less' | 'more' | 'garbage'
  chunks: number
  slack: number
}

function reply1(text: string, json: boolean, status: number, slack: number): Reply {
  return { body: { json, text }, status, empty: false, declared: 'none', chunks: 1, slack }
}
