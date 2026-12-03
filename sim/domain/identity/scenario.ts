// Identity and ownership under an adversary (S8a): the whole service under the
// simulator (sim/service.ts), an honest wallet driven by the real wallet code (web/wallet,
// web/payments), and raw clients that hold their own passkeys (sim/domain/authenticator.ts): Bob,
// who registers honestly, and Mallory, who attacks. Each seed draws Mallory's attacks and their
// parameters from its workload stream and runs every kind of attack in a seeded order:
//   - malformed, legacy, unknown, expired and replayed login challenges, a challenge that expires
//     while its proof is verified; concurrent double submission of one proof;
//   - assertions that claim another origin, RP ID, ceremony type, a cross-origin frame, flags
//     without user verification (or with attested-data or extension bits but no data), a
//     signature over another challenge, another wallet's address, another key, a malformed key, a
//     counter that does not advance, a second credential ID for one key, another person's
//     credential ID, or no well-formed assertion at all;
//   - wallet requests with no cookie, a forged cookie, a logged-out or expired cookie, a missing,
//     malformed or foreign X-Expected-Wallet, a foreign Origin, extra body fields, another owner's
//     operation; operator routes with a wallet cookie and wallet routes with an operator cookie;
//   - operator sign-in guesses past the shared rate limit, and operator sessions past their life.
//
// Properties, judged as the run goes (`violations`):
//   - every attack is refused with the status its kind calls for, sets no session cookie, and
//     leaves the security state as it found it: credentials and their counters, wallet and
//     operator sessions, operations, bank movements and cash;
//   - honest use keeps working: challenges are 48 random bytes in base64url and never repeat, a
//     login sets a __Host- cookie that is Secure, HttpOnly, SameSite=Strict and Path=/, a key
//     given with the 04 prefix is stored as X || Y, a returning login needs no key, one of two
//     concurrent submissions of a proof succeeds, logout ends only its own session;
//   - operator sign-in follows the shared limit exactly: five attempts per 60 s window, then 429
//     even for the right credential, until the window passes;
//   - with `faults`, database faults aimed at honest returning logins (a statement timeout at the
//     session insert or the counter update, a connection lost at COMMIT, a lost commit
//     acknowledgement): a failed login sets no cookie and changes nothing unless its COMMIT
//     landed; the service reports a credential write or a session as done only once committed,
//     and only for a login that answered 200.
import { Client as PgClient } from 'pg'
import { request } from '../../../web/http.ts'
import { deployment as webDeployment } from '../../../web/deployment.ts'
import { payments as walletApi } from '../../../web/payments/api.ts'
import { openWallet } from '../../../web/wallet/session.ts'
import { EventLog } from '../../log.ts'
import type { Random } from '../../random.ts'
import { credential, runService, type JourneyWorld } from '../../service.ts'
import type { Cluster, StatementInfo, StorageFaults } from '../../storage.ts'
import { authenticator, origin, type Authenticator, type Claims } from '../authenticator.ts'

// MUTANTS of identity and ownership, for showing that the properties fail (S8a).
// Nothing here reaches the app: each rewrites the service's own SQL as the simulated storage sends
// it (as sim/workload/mutants.ts does), or alters the seed's database before the run, so the
// service code runs unmodified and only this simulation can switch a mutant on.
const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim()
const freshChallenge = 'FROM login_challenges WHERE challenge=$1 AND expires_at>$2'
const challengeFields = 'expires_at,issued_order'
const spend = `DELETE ${freshChallenge} RETURNING ${challengeFields}`
const counter = 'UPDATE credentials SET counter=$2 WHERE id=$1'
const activeSession = 'WHERE s.digest=$1 AND s.expires_at>$2 AND c.rp_id=$3'
const operatorSession = 'SELECT 1 FROM admin_sessions WHERE digest=$1 AND expires_at>$2'
const limit = 'WHERE l.window_start<=$2 OR l.attempts<5 RETURNING attempts'
const signOut = 'DELETE FROM wallet_sessions WHERE digest=$1'

function exact(from: string, to: string) {
  return (sql: string) => (flat(sql) === from ? to : sql)
}

function within(from: string, to: string) {
  return (sql: string) => (flat(sql).includes(from) ? flat(sql).replace(from, to) : sql)
}

interface MutantSpec {
  rewrite(sql: string): string
  /** DDL run on the seed's database before the service starts. */
  schema?: string
}

const specs = {
  /** A login challenge is read, not spent: the same proof logs in again. */
  'challenge-reuse': {
    rewrite: exact(spend, `SELECT ${challengeFields} ${freshChallenge}`),
  },
  /** A spent challenge never expires: an old challenge still logs in. */
  'challenge-forever': {
    rewrite: exact(
      spend,
      'DELETE FROM login_challenges WHERE challenge=$1 AND $2::timestamptz IS NOT NULL ' +
        "RETURNING expires_at + interval '1 day' AS expires_at,issued_order",
    ),
  },
  /** The signature counter is never stored: a replayed counter passes. */
  'counter-frozen': {
    rewrite: exact(counter, 'UPDATE credentials SET counter=0 WHERE id=$1 AND $2::bigint IS NOT NULL'),
  },
  /** Wallet sessions never expire. */
  'session-forever': {
    rewrite: within(activeSession, 'WHERE s.digest=$1 AND $2::timestamptz IS NOT NULL AND c.rp_id=$3'),
  },
  /** Operator sessions never expire. */
  'operator-forever': {
    rewrite: exact(
      operatorSession,
      'SELECT 1 FROM admin_sessions WHERE digest=$1 AND $2::timestamptz IS NOT NULL',
    ),
  },
  /** Operator sign-in allows a hundred times the attempts. */
  'operator-unlimited': {
    rewrite: within(limit, 'WHERE l.window_start<=$2 OR l.attempts<500 RETURNING attempts'),
  },
  /** Logout leaves the session in place. */
  'logout-noop': {
    rewrite: exact(signOut, 'SELECT 1 WHERE $1::text IS NOT NULL'),
  },
  /** Operation and redemption reads ignore the owner. */
  'owner-blind': {
    rewrite: (sql: string) => {
      const s = flat(sql)

      if (s.includes('WHERE o.owner=$1 AND o.id=$2'))
        return s.replace('WHERE o.owner=$1 AND o.id=$2', 'WHERE $1::text IS NOT NULL AND o.id=$2')

      if (s.includes("WHERE o.id=$1 AND o.owner=$2 AND o.kind='redemption'"))
        return s.replace('AND o.owner=$2', 'AND $2::text IS NOT NULL')

      return sql
    },
  },
  /** The schema lost UNIQUE(wallet): a second credential ID binds a wallet already bound. */
  'second-credential': {
    schema: 'ALTER TABLE credentials DROP CONSTRAINT credentials_wallet_key CASCADE',
    rewrite: (sql: string) => sql,
  },
} as const satisfies Record<string, MutantSpec>
export type IdentityMutant = keyof typeof specs
export const identityMutants: Record<IdentityMutant, MutantSpec> = specs
export const identityMutantNames = Object.keys(identityMutants) as IdentityMutant[]

/** Every kind of attack a seed runs, each at least once. */
export const attackKinds = [
  'malformed-challenge',
  'legacy-challenge',
  'unknown-challenge',
  'expired-challenge',
  'expires-mid-proof',
  'replayed-proof',
  'wrong-origin',
  'wrong-rp',
  'wrong-type',
  'cross-origin',
  'no-user-verification',
  'flags-without-data',
  'other-challenge',
  'other-address',
  'other-key',
  'malformed-key',
  'stale-counter',
  'second-credential-id',
  'borrowed-credential-id',
  'malformed-assertion',
  'no-cookie',
  'forged-cookie',
  'missing-expected-wallet',
  'malformed-expected-wallet',
  'foreign-expected-wallet',
  'foreign-origin',
  'extra-fields',
  'foreign-operation',
  'wallet-cookie-as-operator',
  'operator-cookie-as-wallet',
  'logged-out-cookie',
  'expired-session',
  'operator-guess',
] as const
export type AttackKind = (typeof attackKinds)[number]

export type LoginFault = 'insert-timeout' | 'update-timeout' | 'commit-loss' | 'ack-lost'
const loginFaults: LoginFault[] = ['insert-timeout', 'update-timeout', 'commit-loss', 'ack-lost']

export interface IdentityOptions {
  log?: EventLog
  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string
  mutant?: IdentityMutant | undefined
  /** Aim database faults at honest returning logins. */
  faults?: boolean
  /** End the run at its first violation (a witness needs only one). */
  stopAtFirst?: boolean
}

/** Ends a run at its first violation. */
class Stop extends Error {}

export interface IdentityRun {
  seed: bigint
  hash: string
  events: number
  statements: number
  virtualMs: number
  /** Attacks run, by kind. */
  attacks: Partial<Record<AttackKind, number>>
  /** Faults that fired on honest logins, by kind. */
  faulted: Partial<Record<LoginFault, number>>
  /** Honest returning logins run. */
  logins: number
  /** Statements the mutant rewrote. */
  mutantApplied?: number
  violations: string[]
}

interface Answer {
  status: number
  cookies: string[]
  body: string
}

/** Wallet routes an attack aims at: method, path and a body for the writes. */
type Route = { method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> }

/** DDL on the seed's database before the run (a mutant's schema change). */
async function alter(cluster: Cluster, database: string, ddl: string) {
  const client = new PgClient({ connectionString: cluster.connectionString(database) })
  await client.connect()

  try {
    await client.query(ddl)
  } finally {
    await client.end()
  }
}

const sessionCookie = /^__Host-demousd-(?:wallet|admin)=[^;]/
const cookieValue = (set: string[], name: string) =>
  set.find((c) => c.startsWith(`${name}=`))?.split(';')[0]

export async function runIdentity(
  cluster: Cluster,
  seed: bigint,
  options: IdentityOptions = {},
): Promise<IdentityRun> {
  const violations: string[] = []
  const attacks: Partial<Record<AttackKind, number>> = {}
  const faulted: Partial<Record<LoginFault, number>> = {}
  const mutant = options.mutant ? identityMutants[options.mutant] : undefined
  let applied = 0
  const rewrite =
    mutant &&
    ((sql: string) => {
      const out = mutant.rewrite(sql)

      if (out !== sql) applied++

      return out
    })
  const database = options.database ?? (await cluster.create())
  const schema = mutant?.schema

  if (schema) await alter(cluster, database, schema)

  // ------------------------------------------------------------ faults aimed at honest logins
  let armed: LoginFault | undefined
  let fired: LoginFault | undefined
  let loginTx: string | undefined
  /** Called when a login writes its credential, inside its transaction (after verification). */
  let onCredentialWrite: (() => void) | undefined
  const take = (fault: LoginFault) => {
    armed = undefined
    fired = fault
    faulted[fault] = (faulted[fault] ?? 0) + 1
  }
  const storageFaults: StorageFaults = {
    send(s: StatementInfo) {
      const sql = flat(s.sql)

      if (onCredentialWrite && (sql === counter || sql.startsWith('INSERT INTO credentials'))) {
        onCredentialWrite()
        onCredentialWrite = undefined
      }

      if (!armed) return undefined

      if (sql.startsWith('INSERT INTO wallet_sessions')) {
        loginTx = s.tx

        if (armed === 'insert-timeout') {
          take(armed)
          return 'statement-timeout'
        }
      }

      if (armed === 'update-timeout' && sql === counter) {
        take(armed)
        return 'statement-timeout'
      }

      if (armed === 'commit-loss' && s.kind === 'end' && sql === 'COMMIT' && s.tx === loginTx) {
        take(armed)
        return 'connection-loss'
      }

      return undefined
    },
    commitAck(s: StatementInfo) {
      if (armed !== 'ack-lost' || s.tx !== loginTx) return false

      take(armed)
      return true
    },
  }

  // ------------------------------------------------------------ diagnostics, by support ref
  const records: Record<string, unknown>[] = []
  /** Honest returning logins: the reference their records carry and how each ended. */
  const logins: { who: string; ref: string; status: number; fault?: LoginFault }[] = []

  async function journey(world: JourneyWorld) {
    const { sim } = world
    const r: Random = sim.random.workload.fork('identity')
    const keys = sim.random.entropy.fork('identity')
    const fail = (what: string) => {
      violations.push(what)

      if (options.stopAtFirst) throw new Stop(what)
    }
    const pick = <T>(items: readonly T[]) => items[r.int(items.length)]!
    // The service host's clock runs ahead of virtual time by every jump: sessions, challenges and
    // the operator limit are judged on it.
    let skew = 0
    const hostNow = () => sim.now + skew
    const jump = (ms: number) => {
      skew += ms
      world.jump(ms)
    }

    await world.until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )
    world.mark('ready')

    // ---------------------------------------------------------- raw requests
    async function send(
      method: 'GET' | 'POST',
      path: string,
      init: {
        body?: unknown
        cookie?: string
        origin?: string | null
        wallet?: string
        /** Idempotency-Key: also names the support reference of an identity request. */
        key?: string | undefined
      } = {},
    ): Promise<Answer> {
      const headers = new Headers({ Accept: 'application/json' })
      const from = init.origin === undefined ? origin : init.origin

      if (from !== null) headers.set('Origin', from)

      if (init.cookie) headers.set('Cookie', init.cookie)

      if (init.wallet !== undefined) headers.set('X-Expected-Wallet', init.wallet)

      if (method === 'POST') {
        headers.set('Content-Type', 'application/json')
        headers.set('Idempotency-Key', init.key ?? world.key())
      }

      const res = await world.send(
        new Request(new URL(path, origin), {
          method,
          headers,
          ...(method === 'POST' && { body: JSON.stringify(init.body ?? {}) }),
        }),
      )
      return { status: res.status, cookies: res.headers.getSetCookie(), body: await res.text() }
    }

    const json = (a: Answer) => {
      try {
        return JSON.parse(a.body) as Record<string, unknown>
      } catch {
        return {}
      }
    }

    // ---------------------------------------------------------- the security state
    async function state() {
      const { rows } = await world.db.transaction((tx) =>
        tx.query(`SELECT
          (SELECT coalesce(json_agg(json_build_object('id',id,'wallet',wallet,'key',public_key,
            'rp',rp_id,'counter',counter::text) ORDER BY id),'[]') FROM credentials) AS credentials,
          (SELECT coalesce(json_agg(json_build_object('digest',digest,'credential',credential_id)
            ORDER BY digest),'[]') FROM wallet_sessions) AS sessions,
          (SELECT coalesce(json_agg(digest ORDER BY digest),'[]') FROM admin_sessions) AS operators,
          (SELECT coalesce(json_agg(json_build_object('id',id,'owner',owner,'kind',kind,
            'key',request_key,'units',units::text,'cents',cents::text,'alias',alias,
            'recipient',recipient) ORDER BY id),'[]') FROM operations) AS operations,
          (SELECT count(*)::int FROM bank_movements) AS bank,
          (SELECT cents::text FROM cash_position WHERE singleton) AS cash`),
      )
      return JSON.stringify(rows[0])
    }

    async function attack(
      kind: AttackKind,
      expected: readonly number[],
      run: () => Promise<Answer>,
    ) {
      const before = await state()
      const a = await run()
      const after = await state()
      attacks[kind] = (attacks[kind] ?? 0) + 1

      if (!expected.includes(a.status))
        fail(`${kind}: answered ${a.status}, expected ${expected.join(' or ')}: ${a.body}`)

      if (a.cookies.some((c) => sessionCookie.test(c))) fail(`${kind}: set a session cookie`)

      if (before !== after) fail(`${kind}: changed the security state`)

      return a
    }

    /** An attack on X-Expected-Wallet: refused, and the refusal names the header. */
    async function expectedWallet(
      kind: AttackKind,
      expected: readonly number[],
      run: () => Promise<Answer>,
    ) {
      const a = await attack(kind, expected, run)

      if (expected.includes(a.status) && !/X-Expected-Wallet/.test(String(json(a).error)))
        fail(`${kind}: the refusal does not name X-Expected-Wallet: ${a.body}`)
    }

    // ---------------------------------------------------------- logins
    const challenges = new Set<string>()

    /** A fresh challenge, and the support reference of the key it was asked under. */
    async function challenge(key?: string): Promise<{ ch: string; ref: string }> {
      const a = await send('POST', '/api/identity/challenge', { body: {}, key })
      const body = json(a)
      const value = body.challenge

      if (a.status !== 200 || typeof value !== 'string') {
        fail(`challenge: answered ${a.status}`)
        return { ch: '', ref: '' }
      }

      if (!/^[A-Za-z0-9_-]{64}$/.test(value) || Buffer.from(value, 'base64url').length !== 48)
        fail(`challenge ${value} is not 48 bytes of base64url`)

      if (challenges.has(value)) fail(`challenge ${value} was issued twice`)

      challenges.add(value)
      return { ch: value, ref: String(body.supportRef) }
    }
    const fresh = async () => (await challenge()).ch

    /** The login body for `auth`, with whatever the attack forges. */
    const proof = (
      auth: Authenticator,
      ch: string,
      claims: Claims = {},
      extra: Record<string, unknown> = {},
    ) => ({ challenge: ch, assertion: auth.assert(ch, claims), ...extra })

    const login = (body: unknown, key?: string) =>
      send('POST', '/api/identity/session', { body, key })

    /** An honest login: 200, a well-formed cookie and the identity it proves. */
    function admitted(who: string, a: Answer, auth: Authenticator) {
      if (a.status !== 200) {
        fail(`${who}: honest login answered ${a.status}: ${a.body}`)
        return ''
      }

      const set = a.cookies.find((c) => c.startsWith('__Host-demousd-wallet='))

      for (const attr of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/'])
        if (!set?.split(/;\s*/).includes(attr)) fail(`${who}: session cookie lacks ${attr}`)

      const body = json(a)

      if (
        body.wallet !== auth.wallet ||
        body.publicKey !== auth.publicKey ||
        body.credentialId !== auth.id
      )
        fail(`${who}: login answered identity ${a.body}`)

      return cookieValue(a.cookies, '__Host-demousd-wallet') ?? ''
    }

    // ---------------------------------------------------------- the honest wallets
    const alice = await openWallet('register')
    const manifest = webDeployment(await request('/api/deployment'))
    const api = walletApi({ owner: alice.address, deployment: manifest })
    const aliceWallet = alice.address.toLowerCase()
    const aliceIdentity = (await request('/api/identity/session')) as Record<string, string>
    const deposit = await api.create(
      { kind: 'deposit', amount: '25.00', alias: 'fake:checking' },
      world.key(),
    )

    const bob = authenticator(keys.fork('bob'))
    const mallory = authenticator(keys.fork('mallory'))
    // Bob registers with the key in its uncompressed SEC1 form (04 || X || Y).
    const bobCookie = admitted(
      'bob',
      await login(proof(bob, await fresh(), {}, { publicKey: `0x04${bob.publicKey.slice(2)}` })),
      bob,
    )
    const bobOp = String(
      json(
        await send('POST', '/api/deposits', {
          cookie: bobCookie,
          wallet: bob.wallet,
          body: { amount: '1.00', alias: 'fake:savings' },
        }),
      ).id,
    )
    // Mallory registers, then signs in again without her key: two sessions on one credential.
    let count = 1
    const registration = world.key()
    const first = await challenge(registration)
    const registered = await login(
      proof(mallory, first.ch, { counter: count }, {
        publicKey: mallory.publicKey,
        address: mallory.wallet,
      }),
      registration,
    )
    logins.push({ who: 'mallory registers', ref: first.ref, status: registered.status })
    let malloryCookie = admitted('mallory', registered, mallory)
    const malloryOther = admitted(
      'mallory',
      await login(proof(mallory, await fresh(), { counter: ++count })),
      mallory,
    )
    const operatorLogin = await send('POST', '/api/operator/session', { body: { credential } })
    const operatorCookie = cookieValue(operatorLogin.cookies, '__Host-demousd-admin') ?? ''

    if (operatorLogin.status !== 204 || !operatorCookie) fail('operator: honest sign-in failed')

    world.mark('setup')

    /**
     * Mallory's honest returning login, advancing her counter. With `faults`, a database fault
     * may be aimed at it: then it must fail with no cookie, and change nothing unless its COMMIT
     * landed (a lost acknowledgement), when it changed exactly what a login changes.
     */
    async function returning() {
      // Diagnostics keep at most 128 distinct records a second; past that they are suppressed.
      // A login a second after the last burst has its records reported in full.
      await world.sleep(1_000)
      const key = world.key()
      const { ch, ref } = await challenge(key)
      const fault = options.faults && r.chance(0.6) ? pick(loginFaults) : undefined
      const before = await state()
      armed = fault
      fired = undefined
      loginTx = undefined
      const next = count + 1
      const a = await login(proof(mallory, ch, { counter: next }), key)
      armed = undefined
      // Set by the storage fault hook while the login ran.
      const hit = fired as LoginFault | undefined
      const after = await state()
      logins.push({ who: 'mallory', ref, status: a.status, ...(hit && { fault: hit }) })

      if (fault && !hit) fail(`returning login: ${fault} never reached its statement`)

      if (!hit) {
        const cookie = admitted('mallory returning', a, mallory)
        count = next
        return cookie
      }

      if (a.status === 200) fail(`returning login: ${hit} still answered 200`)

      if (a.cookies.some((c) => sessionCookie.test(c))) fail(`returning login: ${hit} set a cookie`)

      if (hit === 'ack-lost') {
        if (before === after) fail('returning login: a COMMIT that landed left no trace')

        count = next
      } else if (before !== after) fail(`returning login: ${hit} changed the security state`)

      return undefined
    }

    // ---------------------------------------------------------- the attacks
    const routes = (op: string): Route[] => [
      { method: 'POST', path: '/api/deposits', body: { amount: '1.00', alias: 'fake:checking' } },
      { method: 'POST', path: '/api/transfers', body: { amount: '1', recipient: aliceWallet } },
      {
        method: 'POST',
        path: '/api/redemptions',
        body: { amount: '1.00', alias: 'fake:checking' },
      },
      { method: 'GET', path: `/api/operations/${op}` },
      { method: 'GET', path: '/api/wallet' },
      { method: 'GET', path: '/api/wallet/history' },
      { method: 'GET', path: `/api/redemptions/${op}` },
      {
        method: 'POST',
        path: `/api/operations/${op}/signature`,
        body: { signedTransaction: '0x76', quoteId: world.key() },
      },
    ]
    const otherOrigins = [
      'https://localhost',
      'http://localhost:3000',
      'http://127.0.0.1',
      'http://LOCALHOST',
      'http://localhost.evil.example',
      'null',
    ]
    const label = () => Buffer.from(r.bytes(4 + r.int(6))).toString('hex')
    const forgedOrigin = () => (r.chance(0.5) ? pick(otherOrigins) : `https://${label()}.example`)
    const forgedRp = () =>
      pick(['localhost.', 'LOCALHOST', 'evil.localhost', 'example.org', `${label()}.test`])
    const b64 = (n: number) => Buffer.from(r.bytes(n)).toString('base64url')
    /** A challenge the server could not have issued in its format. */
    const malformed = (ch: string): unknown => {
      let value: unknown

      switch (r.int(7)) {
        case 0:
          value = b64(pick([0, 16, 32, 47, 49, 64]))
          break
        case 1:
          value = `${ch}=`
          break
        case 2: {
          const at = r.int(64)
          value = `${ch.slice(0, at)}${pick(['+', '/', '=', ' ', '.'])}${ch.slice(at + 1)}`
          break
        }
        case 3:
          value = ch.slice(0, 63)
          break
        case 4:
          value = `${ch}A`
          break
        case 5:
          value = pick([null, 48, ['x'], {}, true])
          break
        default:
          value = Buffer.from(ch, 'base64url').toString('base64')
      }

      // Every 64-character base64url string is in the format; make sure this one is not.
      return typeof value === 'string' && /^[A-Za-z0-9_-]{64}$/.test(value) ? `${value}=` : value
    }
    const forgedCookie = () => {
      const value = malloryCookie.split('=')[1]!

      switch (r.int(4)) {
        case 0:
          return `__Host-demousd-wallet=${b64(32)}`
        case 1: {
          const at = r.int(value.length)
          return `__Host-demousd-wallet=${value.slice(0, at)}${value[at] === 'A' ? 'B' : 'A'}${value.slice(at + 1)}`
        }
        case 2:
          return `__Host-demousd-admin=${value}`
        default:
          return `__Host-demousd-wallet=${value}x`
      }
    }
    const malformedWallet = () =>
      pick([
        mallory.wallet.slice(2),
        mallory.wallet.slice(0, 41),
        `${mallory.wallet}0`,
        `0x${'g'.repeat(40)}`,
        'invalid',
        '',
      ])
    const victim = () => pick([deposit.id, bobOp])

    // One attack of each kind, then more drawn at random, in a seeded order.
    const late: readonly AttackKind[] = ['logged-out-cookie', 'expired-session', 'operator-guess']
    const order: AttackKind[] = attackKinds.filter((k) => !late.includes(k))

    for (let i = 0; i < 6; i++) order.push(pick(order))

    for (let i = order.length - 1; i > 0; i--) {
      const j = r.int(i + 1)
      ;[order[i], order[j]] = [order[j]!, order[i]!]
    }

    for (const kind of order) {
      // Mallory's counter keeps moving between attacks, as a real authenticator's does.
      if (r.chance(0.35)) {
        const cookie = await returning()

        if (cookie) malloryCookie = cookie
      }

      switch (kind) {
        case 'malformed-challenge': {
          const value = malformed(await fresh())
          await attack(kind, [400], () =>
            login({ ...proof(mallory, String(value), { counter: count + 1 }), challenge: value }),
          )
          break
        }
        case 'legacy-challenge': {
          // A 32-byte challenge issued before the 48-byte format, still unexpired.
          const legacy = b64(32)
          await world.db.transaction((tx) =>
            tx.query(
              `INSERT INTO login_challenges(challenge,expires_at)
              VALUES ($1,now()+interval '2 minutes')`,
              [legacy],
            ),
          )
          await attack(kind, [400], () => login(proof(mallory, legacy, { counter: count + 1 })))
          break
        }
        case 'unknown-challenge': {
          const never = b64(48)
          await attack(kind, [401], () => login(proof(mallory, never, { counter: count + 1 })))
          break
        }
        case 'expired-challenge': {
          const old = await fresh()
          // Past its two minutes on the service host's clock.
          jump(120_000 + r.int(60_000))
          await attack(kind, [401], () => login(proof(mallory, old, { counter: count + 1 })))
          break
        }
        case 'expires-mid-proof': {
          // The challenge is fresh when spent, and expires while the proof is verified: the
          // service judges expiry again after verification and refuses, rolling the write back.
          const ch = await fresh()
          onCredentialWrite = () => jump(120_000 + r.int(60_000))
          await attack(kind, [401], () => login(proof(mallory, ch, { counter: count + 1 })))

          if ((onCredentialWrite as (() => void) | undefined) !== undefined)
            fail(`${kind}: the login never wrote its credential`)

          onCredentialWrite = undefined
          break
        }
        case 'malformed-assertion': {
          const ch = await fresh()
          const good = mallory.assert(ch, { counter: count + 1 }) as {
            id: string
            response: Record<string, string>
          }
          const assertion = pick<unknown>([
            undefined,
            null,
            'assertion',
            { ...good, id: `${good.id}+` },
            { ...good, id: '' },
            { ...good, response: { ...good.response, signature: b64(70) } },
            { ...good, response: { ...good.response, clientDataJSON: undefined } },
            { ...good, response: { ...good.response, authenticatorData: b64(10) } },
          ])
          await attack(kind, [401], () =>
            login({ challenge: ch, assertion, address: mallory.wallet }),
          )
          break
        }
        case 'replayed-proof': {
          // Bob's passkey is counterless (its counter stays 0, as synced passkeys report): only
          // spending the challenge stops a replay. An honest login, then the same bytes again.
          const body = proof(bob, await fresh())
          admitted('bob replayed', await login(body), bob)
          await attack(kind, [401], () => login(body))

          // Two submissions of one proof at once: exactly one logs in.
          const twice = proof(bob, await fresh())
          const both = await Promise.all([login(twice), login(twice)])
          const statuses = both.map((a) => a.status).sort()

          if (statuses.join() !== '200,401') fail(`concurrent proof answered ${statuses.join()}`)
          else admitted('bob twice', both.find((a) => a.status === 200)!, bob)

          break
        }
        case 'wrong-origin':
          await attack(kind, [401], async () =>
            login(proof(mallory, await fresh(), { counter: count + 1, origin: forgedOrigin() })),
          )
          break
        case 'wrong-rp':
          await attack(kind, [401], async () =>
            login(proof(mallory, await fresh(), { counter: count + 1, rpId: forgedRp() })),
          )
          break
        case 'wrong-type':
          await attack(kind, [401], async () =>
            login(
              proof(mallory, await fresh(), {
                counter: count + 1,
                type: pick(['webauthn.create', 'webauthn.get ', 'WEBAUTHN.GET', 'payment.get']),
              }),
            ),
          )
          break
        case 'cross-origin':
          await attack(kind, [401], async () =>
            login(
              proof(mallory, await fresh(), {
                counter: count + 1,
                // A browser that omits topOrigin (as Safari does) only says crossOrigin: true;
                // the WebAuthn library accepts that, so the service must refuse it itself.
                crossOrigin: true,
                ...(r.chance(0.3) && { topOrigin: forgedOrigin() }),
              }),
            ),
          )
          break
        case 'no-user-verification':
          await attack(kind, [401], async () =>
            // User present, not verified; any backup state (BE, BE and BS), no other bits.
            login(
              proof(mallory, await fresh(), {
                counter: count + 1,
                flags: 0x01 | pick([0x00, 0x08, 0x18]),
              }),
            ),
          )
          break
        case 'flags-without-data':
          await attack(kind, [401], async () =>
            login(
              proof(mallory, await fresh(), {
                counter: count + 1,
                flags: 0x05 | pick([0x40, 0x80, 0xc0]),
              }),
            ),
          )
          break
        case 'other-challenge':
          await attack(kind, [401], async () => {
            const asked = await fresh()
            const signed = r.chance(0.5) ? await fresh() : b64(48)
            return login({
              challenge: asked,
              assertion: mallory.assert(signed, { counter: count + 1 }),
            })
          })
          break
        case 'other-address':
          await attack(kind, [401], async () =>
            login(
              proof(mallory, await fresh(), { counter: count + 1 }, {
                address: pick([aliceWallet, bob.wallet, `0x${'1'.repeat(40)}`]),
              }),
            ),
          )
          break
        case 'other-key':
          await attack(kind, [401], async () =>
            login(
              proof(mallory, await fresh(), { counter: count + 1 }, {
                publicKey: pick([bob.publicKey, aliceIdentity.publicKey!]),
              }),
            ),
          )
          break
        case 'malformed-key':
          await attack(kind, [401], async () =>
            login(
              proof(mallory, await fresh(), { counter: count + 1 }, {
                publicKey: pick([
                  `0x02${mallory.publicKey.slice(2)}`,
                  mallory.publicKey.slice(0, 66),
                  `${mallory.publicKey}00`,
                  mallory.publicKey.slice(2),
                  `0x${'z'.repeat(128)}`,
                  7,
                ]),
              }),
            ),
          )
          break
        case 'stale-counter':
          await attack(kind, [401], async () =>
            login(proof(mallory, await fresh(), { counter: r.int(count + 1) })),
          )
          break
        case 'second-credential-id': {
          // The same key under a new credential ID names the same wallet: UNIQUE(wallet).
          const id = b64(24)
          await attack(kind, [401], async () =>
            login(
              proof(mallory, await fresh(), { counter: 1, id }, { publicKey: mallory.publicKey }),
            ),
          )
          break
        }
        case 'borrowed-credential-id': {
          // Another person's credential ID, signed with Mallory's key.
          const id = pick([aliceIdentity.credentialId!, bob.id])
          await attack(kind, [401], async () =>
            login(proof(mallory, await fresh(), { counter: 1_000, id })),
          )
          break
        }
        case 'no-cookie': {
          const route = pick(routes(victim()))
          await attack(kind, [401], () =>
            send(route.method, route.path, { body: route.body, wallet: mallory.wallet }),
          )
          break
        }
        case 'forged-cookie': {
          const route = pick(routes(victim()))
          await attack(kind, [401], () =>
            send(route.method, route.path, {
              body: route.body,
              cookie: forgedCookie(),
              wallet: mallory.wallet,
            }),
          )
          break
        }
        case 'missing-expected-wallet': {
          const route = pick(routes(victim()))
          await expectedWallet(kind, [400], () =>
            send(route.method, route.path, { body: route.body, cookie: malloryCookie }),
          )
          break
        }
        case 'malformed-expected-wallet': {
          const route = pick(routes(victim()))
          await expectedWallet(kind, [400], () =>
            send(route.method, route.path, {
              body: route.body,
              cookie: malloryCookie,
              wallet: malformedWallet(),
            }),
          )
          break
        }
        case 'foreign-expected-wallet': {
          const route = pick(routes(victim()))
          await expectedWallet(kind, [401], () =>
            send(route.method, route.path, {
              body: route.body,
              cookie: malloryCookie,
              wallet: pick([aliceWallet, bob.wallet, `0x${aliceWallet.slice(2).toUpperCase()}`]),
            }),
          )
          break
        }
        case 'foreign-origin': {
          const route = pick(routes(victim()).filter((x) => x.method === 'POST'))
          await attack(kind, [403], () =>
            send(route.method, route.path, {
              body: route.body,
              cookie: malloryCookie,
              wallet: mallory.wallet,
              origin: r.chance(0.3) ? null : forgedOrigin(),
            }),
          )
          break
        }
        case 'extra-fields': {
          const [path, body] = pick([
            ['/api/deposits', { amount: '1.00', alias: 'fake:checking' }],
            ['/api/redemptions', { amount: '1.00', alias: 'fake:checking' }],
            ['/api/transfers', { amount: '1', recipient: aliceWallet }],
          ] as const)
          const extra = pick([
            { corporate: true },
            { owner: aliceWallet },
            { calls: [] },
            { kind: 'corporate_deposit' },
            { wallet: aliceWallet },
          ])
          await attack(kind, [400], () =>
            send('POST', path, {
              body: { ...body, ...extra },
              cookie: malloryCookie,
              wallet: mallory.wallet,
            }),
          )
          break
        }
        case 'foreign-operation': {
          // Mallory's own session asks for someone else's operation.
          const op = victim()
          const [path, method] = pick([
            [`/api/operations/${op}`, 'GET'],
            [`/api/redemptions/${op}`, 'GET'],
            [`/api/operations/${op}/signature`, 'POST'],
          ] as const)
          await attack(kind, [404], () =>
            send(method, path, {
              cookie: malloryCookie,
              wallet: mallory.wallet,
              ...(method === 'POST' && {
                body: { signedTransaction: '0x76', quoteId: world.key() },
              }),
            }),
          )
          break
        }
        case 'wallet-cookie-as-operator':
          await attack(kind, [401], () =>
            send(
              'GET',
              pick([
                '/api/admin/backing',
                '/admin/treasury',
                '/api/admin/events',
                '/api/operator/progress',
              ]),
              { cookie: malloryCookie, wallet: mallory.wallet },
            ),
          )
          break
        case 'operator-cookie-as-wallet': {
          const route = pick(routes(victim()))
          await attack(kind, [401], () =>
            send(route.method, route.path, {
              body: route.body,
              cookie: operatorCookie,
              wallet: pick([mallory.wallet, aliceWallet]),
            }),
          )
          break
        }
      }
    }

    // The honest sessions still work after every attack.
    const whoAmI = (cookie: string) => send('GET', '/api/identity/session', { cookie })

    if (JSON.stringify(await request('/api/identity/session')) !== JSON.stringify(aliceIdentity))
      fail('alice: her session changed during the attacks')

    if (json(await whoAmI(bobCookie)).wallet !== bob.wallet) fail('bob: his session ended')

    // ---------------------------------------------------------- logout ends one session
    const out = await send('POST', '/api/identity/logout', {
      cookie: malloryCookie,
      wallet: mallory.wallet,
    })

    if (out.status !== 204) fail(`logout answered ${out.status}`)

    for (let i = 0; i < 2; i++) {
      const route = pick<Route>([
        ...routes(victim()),
        { method: 'GET', path: '/api/identity/session' },
      ])
      await attack('logged-out-cookie', [401], () =>
        send(route.method, route.path, {
          body: route.body,
          cookie: malloryCookie,
          wallet: mallory.wallet,
        }),
      )
    }

    if ((await whoAmI(malloryOther)).status !== 200)
      fail('logout ended another session of the same credential')

    // ---------------------------------------------------------- operator sign-in limit
    // The shared limit as a model: a window opens at an attempt 60 s or more after the last one
    // opened; within it five attempts are admitted and the rest refused (429) without counting.
    jump(60_000)
    let windowAt = -Infinity
    let used = 0

    // Two windows: a few guesses and the right credential within the limit, then enough guesses
    // to pass it, the right credential refused with them. Small jumps inside a window keep it.
    for (const guesses of [r.int(5), 5 + r.int(4)]) {
      for (let i = 0; i <= guesses; i++) {
        const right = i === guesses
        const now = hostNow()
        let admittedNow = true

        if (windowAt <= now - 60_000) {
          windowAt = now
          used = 1
        } else if (used < 5) used++
        else admittedNow = false

        const guess = right
          ? credential
          : pick<unknown>([
              '',
              `${credential}x`,
              credential.slice(0, -1),
              credential.toUpperCase(),
              b64(32),
              7,
            ])
        const expected = !admittedNow ? 429 : right ? 204 : 401
        const before = await state()
        const a = await send('POST', '/api/operator/session', { body: { credential: guess } })

        if (!right) attacks['operator-guess'] = (attacks['operator-guess'] ?? 0) + 1

        if (a.status !== expected)
          fail(
            `operator attempt ${i + 1} (${right ? 'right' : 'wrong'}): ${a.status}, ` +
              `model ${expected}`,
          )

        if (expected !== 204) {
          if (before !== (await state()))
            fail(`operator attempt ${i + 1} changed the security state`)

          if (a.cookies.some((c) => sessionCookie.test(c)))
            fail(`operator attempt ${i + 1} set a cookie`)
        }

        if (r.chance(0.3)) jump(r.int(10_000))
      }

      jump(60_000)
    }

    // The window passed; the right credential works again.
    const later = await send('POST', '/api/operator/session', { body: { credential } })

    if (later.status !== 204) fail(`operator sign-in after the window answered ${later.status}`)

    const operatorLater = cookieValue(later.cookies, '__Host-demousd-admin') ?? ''

    if ((await send('GET', '/api/admin/backing', { cookie: operatorLater })).status !== 200)
      fail('operator: a fresh operator session cannot read the backing report')

    // ---------------------------------------------------------- sessions end
    // Eight hours on the service host's clock: every wallet and operator session has expired.
    jump(8 * 3600_000 + 1_000)

    for (const [cookie, wallet] of [
      [bobCookie, bob.wallet],
      [malloryOther, mallory.wallet],
      [operatorLater, undefined],
    ] as const) {
      await attack('expired-session', [401], () =>
        wallet === undefined
          ? send('GET', pick(['/api/admin/backing', '/admin/treasury']), { cookie })
          : send('GET', pick(['/api/identity/session', '/api/wallet', `/api/operations/${bobOp}`]), {
              cookie,
              wallet,
            }),
      )
    }
  }

  try {
    const run = await runService(cluster, seed, {
      log: options.log ?? new EventLog(),
      database,
      limitMs: 4_000_000,
      journey,
      faults: storageFaults,
      onDiagnostic: (record) => records.push(record),
      ...(rewrite && { rewrite }),
    })
    violations.push(
      ...run.trips.map((t) => `the C2 guard tripped: ${t.what}`),
      ...(options.stopAtFirst ? [] : run.errors),
    )

    for (const kind of attackKinds)
      if (!attacks[kind]) violations.push(`no ${kind} attack ran`)

    // A credential write and a session are reported done only once committed, and only for a
    // login that answered 200: each returning login's records, by its support reference.
    for (const l of logins) {
      const mine = records.filter((x) => x.event === 'identity' && x.supportRef === l.ref)
      const ok = (stage: string) => mine.some((x) => x.stage === stage && x.outcome === 'ok')
      const wrote = ok('counter_update') || ok('credential_insert')

      if (wrote !== (l.status === 200) || ok('session') !== (l.status === 200))
        violations.push(
          `login ${l.ref} answered ${l.status}${l.fault ? ` under ${l.fault}` : ''} but reported ` +
            (mine.map((x) => `${x.stage}:${x.outcome}`).join(', ') || 'nothing'),
        )
    }

    return {
      seed,
      hash: run.hash,
      events: run.events,
      statements: run.statements,
      virtualMs: run.virtualMs,
      attacks,
      faulted,
      logins: logins.length,
      ...(mutant && { mutantApplied: applied }),
      violations,
    }
  } finally {
    if (!options.database) await cluster.drop(database)
  }
}

/** The exact command that replays a run. */
export const identityReplay = (
  seed: bigint | string,
  options: { mutant?: string; faults?: boolean } = {},
) =>
  `npm run sim -- --scenario identity${options.faults ? ' --db-faults' : ''}` +
  `${options.mutant ? ` --mutant ${options.mutant}` : ''} --seed ${seed}`
