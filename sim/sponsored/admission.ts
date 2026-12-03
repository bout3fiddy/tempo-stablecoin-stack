// Sponsored bind admission (S8), a targeted seeded scenario on the sponsored
// world (world.ts): wallets bind their signed reviews through the real HTTP app while the seed
// decides, round by round, which admission conditions a bind violates and by how much, in what
// order the rounds run, and how the contenders for the last sponsor slot interleave.
//
// Rounds. Every seed binds one prepared review once under each condition alone (`refusals`), in
// a seeded order, plus a few seeded combinations, and every parameter a round leaves satisfied is
// drawn up to its boundary (the wallet's day spend, the sponsor float, the route capacity, the
// observation's age, an unrelated closed nonce). Then the review is bound after a seeded delay of
// the host clock: it is admitted up to 50 s after the quote, refused as expiring until 60 s and
// as no longer open for signing after that (when refused, the wallet signs a fresh review). A
// legacy wallet holds a copy of the review in an unsupported intent version, and a wallet signs
// while the host clock stands on another UTC day than the database. Twice, first and last, two
// wallets contend for the only free slot of the sponsor float: both pass preflight before either
// binds, and the scheduler holds the first after it has read the float until the other has run as
// far as it can. The first race finds the float's row missing on some seeds, so both contenders
// create it; the last always finds it there.
//
// Properties, checked on every seed (`violations`):
//   - admission: a bind is admitted iff every admission condition holds; a refused bind answers
//     409 with the refusal of one of the conditions it violates (412 for a stale quote);
//   - refusal: a refused bind leaves no attempt and no reservation, and nothing is ever sent but
//     an admitted attempt's bytes;
//   - last slot: of two contenders for the only free slot exactly one commits, and the float is
//     reserved once;
//   - unsupported: a prepared review in an unsupported intent version is readable by its owner
//     only, offers no signing quote, and cannot be bound;
//   - conservation: the sponsor float and each wallet's day budget reserve exactly the ceilings
//     of the open attempts.
import type { Hex } from 'viem'
import type { EventLog } from '../log.ts'
import { stream, type Random } from '../random.ts'
import { trips } from '../guard.ts'
import type { Cluster } from '../storage.ts'
import {
  ceiling,
  healthy,
  seededWorld,
  type Answer,
  type Prepared,
  type SimWallet,
  unsigned,
  type World,
} from './world.ts'
import { feeUnits } from '../../shared/units.ts'

// MUTANTS of the bind, for showing that the properties fail. Each rewrites the service's own SQL
// as the simulated storage sends it, so the service code runs unmodified.
const walletRead = 'SELECT spent,reserved FROM wallet_budget'
const floatRead = 'SELECT reserved,settled_block FROM sponsor_budget'
const nonceHistory = 'SELECT FROM signed_attempts a WHERE chain_id=$1 AND sender=$2'
const ownerRead = 'WHERE o.owner=$1 AND o.id=$2'

export const admissionMutants = {
  /** The bind reads the wallet's day budget as untouched. */
  'blind-wallet-budget': (sql: string) =>
    sql.replace(walletRead, 'SELECT 0 AS spent,0 AS reserved FROM wallet_budget'),
  /** The bind reads the sponsor float as unreserved. */
  'blind-float': (sql: string) =>
    sql.replace(floatRead, 'SELECT 0 AS reserved,settled_block FROM sponsor_budget'),
  /** The bind ignores how far the sponsor float has been settled. */
  'unsettled-float': (sql: string) =>
    sql.replace(floatRead, 'SELECT reserved,0 AS settled_block FROM sponsor_budget'),
  /** The bind reads the sponsor float without locking it. */
  'unlocked-float': (sql: string) =>
    sql.includes(floatRead) ? sql.replace(' FOR UPDATE', '') : sql,
  /** The bind never finds an earlier attempt on the wallet's nonce lane. */
  'blind-nonce-history': (sql: string) =>
    sql.replace(nonceHistory, nonceHistory.replace('WHERE', 'WHERE false AND')),
  /** An operation is read by id alone, whoever asks. */
  'owner-blind-read': (sql: string) =>
    sql.replace(ownerRead, 'WHERE (o.owner=$1 OR true) AND o.id=$2'),
} as const
export type AdmissionMutant = keyof typeof admissionMutants
export const admissionMutantNames = Object.keys(admissionMutants) as AdmissionMutant[]

/** The property each mutant breaks, on every seed. */
export const admissionBreaks: Record<AdmissionMutant, string> = {
  'blind-wallet-budget': 'admission',
  'blind-float': 'admission',
  'unsettled-float': 'admission',
  'unlocked-float': 'last slot',
  'blind-nonce-history': 'admission',
  'owner-blind-read': 'unsupported',
}

/** Each admission condition a round can violate, with the refusal it must cause. */
export const refusals = {
  'bad-bytes': /^Rejected signed action$/,
  'other-nonce': /^Rejected signed action$/,
  'other-key': /^Rejected signed action$/,
  'stale-quote': /^Stale quote$/,
  simulation: /^Insufficient payment capacity$/,
  'route-capacity': /^Insufficient payment capacity$/,
  'old-block': /^Insufficient payment capacity$/,
  'sponsor-capacity': /^Insufficient payment capacity$/,
  'stale-capacity': /^Payment observation is stale$/,
  'wallet-limit': /^Wallet daily fee limit reached$/,
  'sponsor-snapshot': /^Sponsor balance snapshot is stale$/,
  'nonce-history': /^Nonce history conflict$/,
} as const
export type Condition = keyof typeof refusals
const conditions = Object.keys(refusals) as Condition[]
const signatures: Condition[] = ['bad-bytes', 'other-nonce', 'other-key']

export interface AdmissionRun {
  seed: bigint
  hash: string
  statements: number
  virtualMs: number
  /** Binds the rounds made, and how many were admitted. */
  binds: number
  admitted: number
  /** Statements the mutant rewrote. */
  applied: number
  violations: string[]
}

export interface AdmissionOptions {
  mutant?: AdmissionMutant
  log?: EventLog
}

function shuffle<T>(rng: Random, items: T[]): T[] {
  const out = [...items]

  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }

  return out
}

/** Seeded rounds: each condition alone in a seeded order, and a few seeded combinations. */
function drawRounds(rng: Random): Condition[][] {
  const rounds = shuffle(rng, conditions).map((c) => [c])

  for (let n = rng.int(3); n > 0; n--) {
    const others = shuffle(
      rng,
      conditions.filter((c) => !signatures.includes(c)),
    ).slice(0, 1 + rng.int(3))
    const combo = rng.chance(0.5) ? [rng.pick(signatures), ...others] : others
    rounds.splice(rng.int(rounds.length + 1), 0, combo)
  }

  return rounds
}

export async function runAdmission(
  cluster: Cluster,
  seed: bigint,
  options: AdmissionOptions = {},
): Promise<AdmissionRun> {
  let applied = 0
  const mutant = options.mutant && admissionMutants[options.mutant]
  const rewrite =
    mutant &&
    ((sql: string) => {
      const changed = mutant(sql)

      if (changed !== sql) applied++

      return changed
    })
  // The wallet's day allowance: one ceiling, or room for a little more.
  const perWalletDay = ceiling + BigInt(stream(seed, 'policy').int(4))
  const { sim, world, close } = await seededWorld(cluster, seed, {
    rewrite,
    log: options.log,
    perWalletDay,
  })
  const rng = sim.random.workload.fork('admission')
  const violations: string[] = []
  const fail = (property: string, what: string) => violations.push(`${property}: ${what}`)
  const admitted = new Set<Hex>()
  let binds = 0,
    admissions = 0

  const day = () => world.day
  const sponsor = [world.d.sponsor.toLowerCase(), world.d.token.toLowerCase()]
  const float = async () => {
    const [row] = await world.query<{ reserved: string; settled: string }>(
      `SELECT reserved::text,settled_block::text AS settled FROM sponsor_budget
      WHERE payer=$1 AND token=$2`,
      sponsor,
    )
    return row ? { reserved: BigInt(row.reserved), settled: BigInt(row.settled) } : undefined
  }
  /** The sponsor float, the wallet's day budget and the attempts, in one read. */
  const ledger = async (w: SimWallet) => {
    const [r] = await world.query<Record<string, string | null>>(
      `SELECT f.reserved::text AS float,f.settled_block::text AS settled,b.reserved::text,
      b.spent::text,(SELECT count(*) FROM signed_attempts)::text AS attempts
      FROM (SELECT 1) one LEFT JOIN sponsor_budget f ON f.payer=$1 AND f.token=$2
      LEFT JOIN wallet_budget b ON b.owner=$3 AND b.day=$4`,
      [...sponsor, w.owner, day()],
    )
    const n = (v: string | null | undefined) => BigInt(v ?? 0)
    return {
      float: r!.float === null ? undefined : { reserved: n(r!.float), settled: n(r!.settled) },
      reserved: n(r!.reserved),
      spent: n(r!.spent),
      attempts: n(r!.attempts),
    }
  }
  const attempts = async (id?: string) =>
    (
      await world.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM signed_attempts a
        WHERE $1::uuid IS NULL OR a.operation_id=$1`,
        [id ?? null],
      )
    )[0]!.n

  /** A bind's answer against the conditions it violates; returns whether it was admitted. */
  function judge(what: string, answer: Answer, violated: readonly Condition[]): boolean {
    const message = String(answer.body.error ?? '')

    if (!violated.length) {
      if (answer.status !== 200 || answer.body.status !== 'queued')
        fail('admission', `${what}: no condition violated, answered ${answer.status} ${message}`)
    } else if (
      answer.status !== (refusals['stale-quote'].test(message) ? 412 : 409) ||
      !violated.some((c) => refusals[c].test(message))
    )
      fail('admission', `${what}: breaks ${violated.join('+')}; ${answer.status} ${message}`)

    return answer.status === 200
  }

  /** Binds `op` once, with every condition in `violated` broken and every other one held. */
  async function round(w: SimWallet, op: Prepared, violated: Condition[], helper: Prepared) {
    const has = (c: Condition) => violated.includes(c)
    const mine = await ledger(w)
    const before = mine.float
    const reserved = before?.reserved ?? 0n
    const route = world.chain.quoteBlock
    const threshold = perWalletDay - mine.reserved - ceiling
    const spent = has('wallet-limit')
      ? threshold + 1n + BigInt(rng.int(3))
      : BigInt(rng.int(Number(threshold) + 1))
    // The round imports the wallet's day spend and, for some conditions, a sponsor float.
    const imports: [string, unknown[]][] = [
      [
        `INSERT INTO wallet_budget AS b VALUES($1,$2,0,$3) ON CONFLICT(owner,day)
        DO UPDATE SET spent=excluded.spent`,
        [w.owner, day(), String(spent)],
      ],
    ]
    const raise = has('sponsor-capacity') ? 1n + BigInt(rng.int(3)) : 0n
    const blockNumber = has('old-block') ? route - 1n : route
    const settled = has('sponsor-snapshot') ? blockNumber + 1n + BigInt(rng.int(3)) : undefined

    if (before && (raise || settled !== undefined))
      imports.push([
        `UPDATE sponsor_budget SET reserved=reserved+$3,settled_block=coalesce($4,settled_block)
        WHERE payer=$1 AND token=$2`,
        [...sponsor, String(raise), settled === undefined ? null : String(settled)],
      ])
    else if (raise || settled !== undefined)
      imports.push([
        'INSERT INTO sponsor_budget VALUES($1,$2,$3,$4)',
        [...sponsor, String(raise), String(settled ?? 0n)],
      ])

    const slack = (broken: boolean) => (broken ? -1n - BigInt(rng.int(3)) : BigInt(rng.int(3)))
    // The bind compares both the float and the route with the reserved float plus its ceiling.
    const need = reserved + raise + ceiling
    world.capacity = {
      ...healthy(),
      // A raised float alone breaks the sponsor's capacity; the float before it suffices.
      sponsorUnits: feeUnits(
        has('sponsor-capacity') ? reserved + ceiling + raise - 1n : need + slack(false),
      ),
      routeCapacityUnits: feeUnits(need + slack(has('route-capacity'))),
      simulationPassed: !has('simulation'),
      // An underfunded issuer is drawn either way and never refuses a payment (it only mints).
      issuerGasReady: rng.chance(0.5),
      age: has('stale-capacity')
        ? rng.chance(0.7)
          ? 60 + rng.int(30)
          : -1 - rng.int(30)
        : rng.int(60),
      blockNumber,
    }
    // An earlier attempt on the wallet's nonce lane: a conflict while it is open or at or past
    // the review's nonce (no absence proof), and none when closed below it.
    const nonce = BigInt(op.review.transaction.nonce)
    const conflict = has('nonce-history')
    const closedBelow = !conflict && nonce > 0n && rng.chance(0.5)
    const lane = conflict || closedBelow ? world.runtime.entropy.uuid() : undefined

    if (lane) {
      const open = conflict && rng.chance(0.5)
      const at = conflict ? nonce + BigInt(open ? rng.int(3) - 1 : rng.int(2)) : nonce - 1n
      imports.push([
        `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,
        signed_bytes,network_hash,expires_at,closed_at,state)
        VALUES($1,$2,$3,$4,$5,$6,'\\x00',$7,now(),CASE WHEN $8 THEN NULL ELSE now() END,
        CASE WHEN $8 THEN 'queued' ELSE 'reverted' END)`,
        [
          lane,
          helper.id,
          world.d.chainId,
          w.owner,
          String(world.d.nonceKey),
          String(at < 0n ? 0n : at),
          randomHash(world),
          open,
        ],
      ])
    }

    await world.batch(imports)

    let raw = op.raw

    if (has('bad-bytes'))
      raw = `0x78${Buffer.from(world.runtime.entropy.bytes(1 + rng.int(8))).toString('hex')}`
    else if (has('other-nonce')) {
      const tx = unsigned(op.review)
      raw = op.sign({ ...tx, nonce: (tx.nonce ?? 0n) + 1n + BigInt(rng.int(3)) })
    } else if (has('other-key')) raw = op.sign(undefined, otherKey(world))

    const quoteId = has('stale-quote') ? world.runtime.entropy.uuid() : op.quoteId
    const answer = await op.bind(raw, quoteId)
    binds++
    const ok = judge(`round ${binds}`, answer, violated)

    // Restore what the round imported: the lane, the wallet's day spend and the sponsor float.
    await world.batch([
      ['DELETE FROM signed_attempts WHERE id=$1', [lane ?? null]],
      [
        'UPDATE wallet_budget SET spent=$3 WHERE owner=$1 AND day=$2',
        [w.owner, day(), String(mine.spent)],
      ],
      [
        `UPDATE sponsor_budget SET reserved=reserved-$3,settled_block=$4
        WHERE payer=$1 AND token=$2`,
        [...sponsor, String(raise), String(before?.settled ?? 0n)],
      ],
    ])
    world.capacity = healthy()
    const now = await ledger(w)
    const after = now.float?.reserved ?? 0n
    const added = now.attempts - mine.attempts

    if (ok) {
      admitted.add(answer.body.hash)
      admissions++

      if (added !== 1n || after !== reserved + ceiling || now.reserved !== mine.reserved + ceiling)
        fail('admission', `round ${binds}: admitted, ${added} attempts, float ${after}`)
    } else if (added || after !== reserved || now.reserved !== mine.reserved)
      fail('refusal', `round ${binds}: refused, but left ${added} attempts or a reservation`)

    await sent()
    return ok
  }

  /** A broadcast pass; nothing is ever sent but an admitted attempt's bytes. */
  async function sent() {
    await world.broadcast()

    for (const s of world.sends)
      if (!admitted.has(s.hash)) fail('refusal', `sent ${s.hash}, which no admitted bind made`)
  }

  async function unsupported(owner: SimWallet, legacy: SimWallet, op: Prepared) {
    const id = world.runtime.entropy.uuid()
    await world.query(
      `INSERT INTO operations(id,owner,kind,request_key,chain_id,controller,token,
      reference,units,cents,alias,recipient,state,intent,expires_at,created_at,reviewed_route)
      SELECT $1,$2::wallet_address,kind,'legacy',chain_id,controller,token,$3,units,cents,alias,
        CASE WHEN kind='transfer' THEN recipient ELSE $2::wallet_address END,state,
        jsonb_set(intent,'{formatVersion}','2'),expires_at,created_at,reviewed_route
      FROM operations WHERE id=$4`,
      [id, legacy.owner, randomHash(world), op.id],
    )
    const url = `/api/operations/${id}`
    const stranger = await owner.get(url)

    if (stranger.status !== 404)
      fail('unsupported', `another wallet reads the legacy review: ${stranger.status}`)

    const read = await legacy.get(url)
    const e = read.body

    if (
      read.status !== 200 ||
      e.id !== id ||
      e.recordedState !== 'prepared' ||
      e.recordedVersion !== 2 ||
      e.quote !== undefined
    )
      fail('unsupported', `its owner reads ${read.status} ${JSON.stringify(e).slice(0, 200)}`)

    const bound = await legacy.post(`${url}/signature`, {
      signedTransaction: op.raw,
      quoteId: op.quoteId,
    })

    if (bound.status !== 409 || (await attempts(id)))
      fail('unsupported', `its bind answered ${bound.status}`)
  }

  /** Two wallets contend for the last sponsor slot; each binds as the actor of its name. */
  async function lastSlot(x: SimWallet, y: SimWallet) {
    // A session issued on a host clock days ahead purged theirs: both sign in again.
    await x.login()
    await y.login()
    const [a, b] = [await x.prepare(), await y.prepare()]
    const reserved = (await float())?.reserved ?? 0n
    const counted = await attempts()
    world.capacity = { ...healthy(), sponsorUnits: feeUnits(reserved + ceiling) }
    let arrived = 0
    let open!: () => void
    const barrier = new Promise<void>((resolve) => (open = resolve))
    world.gate = async () => {
      if (++arrived === 2) open()

      await barrier
    }
    const done = new Set<string>()
    let held = false
    // The rival may already wait when the first reader gets here (on the row it inserted): only
    // the first reader's open transaction holds anything the rival could wait on.
    const from = world.storage.waits.length
    world.hold = async (sql) => {
      const actor = sim.actor()

      if (held || !sql.includes(floatRead) || ![x.name, y.name].includes(actor)) return

      held = true
      const rival = actor === x.name ? y.name : x.name

      // Hold the first reader until its rival waits on a lock or has finished.
      for (let i = 0; i < 10_000; i++) {
        if (done.has(rival) || world.storage.waits.slice(from).some((w) => w.actor === rival))
          return

        await world.runtime.scheduler.sleep(1)
      }
    }
    const contend = (name: string, op: Prepared) =>
      sim.spawn(name, async () => {
        try {
          return await op.bind()
        } finally {
          done.add(name)
        }
      })
    const answers = await Promise.all([contend(x.name, a), contend(y.name, b)])
    world.gate = undefined
    world.hold = undefined
    world.capacity = healthy()
    binds += 2
    const statuses = answers.map((r) => r.status).sort()
    const refused = answers.find((r) => r.status !== 200)

    if (
      String(statuses) !== '200,409' ||
      !/^Insufficient payment capacity$/.test(String(refused?.body.error))
    ) {
      const said = answers.map((r) => `${r.status} ${r.body.error ?? ''}`).join(', ')
      fail('last slot', `the contenders answered ${said}`)
    }

    for (const r of answers)
      if (r.status === 200) {
        admitted.add(r.body.hash)
        admissions++
      }

    const after = (await float())?.reserved
    const added = (await attempts()) - counted

    if (added !== 1 || after !== reserved + ceiling)
      fail('last slot', `${added} attempts, the float reserves ${after} of ${reserved + ceiling}`)
  }

  /** The sponsor float and each wallet's day reserve exactly the open attempts' ceilings. */
  async function conservation() {
    const rows = await world.query<{ owner: string; day: number; reserved: string; open: string }>(
      `SELECT b.owner,b.day,b.reserved::text,(SELECT count(*) FROM signed_attempts a
        JOIN sponsored_attempts s ON s.attempt_id=a.id
        WHERE a.sender=b.owner AND s.budget_day=b.day AND a.closed_at IS NULL)::text AS open
      FROM wallet_budget b ORDER BY b.owner,b.day`,
    )

    for (const r of rows)
      if (BigInt(r.reserved) !== BigInt(r.open) * ceiling)
        fail('conservation', `${r.owner} day ${r.day} reserves ${r.reserved} for ${r.open}`)

    const [open] = await world.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM signed_attempts a JOIN sponsored_attempts s
      ON s.attempt_id=a.id WHERE a.closed_at IS NULL`,
    )

    const reserved = (await float())?.reserved ?? 0n

    if (reserved !== BigInt(open!.n) * ceiling)
      fail('conservation', `the float reserves ${reserved} for ${open!.n} attempts`)
  }

  let hash = ''
  let summary

  try {
    const main = sim.spawn('main', async () => {
      const chain = world.chain
      chain.route = chain.quoteBlock = BigInt(3 + rng.int(6))
      const w = await world.wallet('w')
      const helper = await world.wallet('helper')
      const legacy = await world.wallet('legacy')
      const late = await world.wallet('late')
      const [x0, y0] = [await world.wallet('x0'), await world.wallet('y0')]
      const [x, y] = [await world.wallet('x'), await world.wallet('y')]
      chain.lane(w.owner).base = BigInt(rng.int(3))

      if (rng.chance(0.5))
        await world.query('INSERT INTO sponsor_budget VALUES($1,$2,0,$3)', [
          ...sponsor,
          String(rng.int(Number(chain.route))),
        ])

      // The first sponsored binds race for the float's only slot: both create its row when it is
      // missing, and the second waits on the first's insert; or both lock the row that exists.
      await lastSlot(x0, y0)

      const op = await w.prepare(rng.pick(['transfer', 'redemption'] as const))
      const ballast = await helper.prepare()
      const rounds = drawRounds(rng)
      const legacyAt = rng.int(rounds.length + 1)

      for (const [i, violated] of rounds.entries()) {
        if (i === legacyAt) await unsupported(w, legacy, op)

        // Every round breaks a condition: an admission already broke the property, and the
        // bound review cannot be bound again.
        if (await round(w, op, violated, ballast)) return
      }

      if (legacyAt === rounds.length) await unsupported(w, legacy, op)

      // The host clock moves on before the bind: open for 50 s, expiring until 60 s, then gone.
      const wait = rng.int(71)
      await world.runtime.scheduler.sleep(wait * 1000)
      const answer = await op.bind()
      binds++
      const expected =
        wait <= 50
          ? undefined
          : wait < 60
            ? /^Review expiring$/
            : /^Operation is not open for signing$/
      const refused = answer.status === 409 && expected?.test(String(answer.body.error))

      if (expected ? !refused : answer.status !== 200)
        fail('admission', `bound ${wait} s after its quote: ${answer.status} ${answer.body.error}`)

      if (answer.status === 200) {
        admitted.add(answer.body.hash)
        admissions++
      } else {
        // The wallet's lane reopens when the review expires; a fresh review binds.
        await world.runtime.scheduler.sleep(Math.max(0, 61 - wait) * 1000)
        const again = await w.prepare()
        const bound = await again.bind()
        binds++

        if (bound.status !== 200) fail('admission', `a fresh review answered ${bound.status}`)
        else {
          admitted.add(bound.body.hash)
          admissions++
        }
      }

      await sent()

      // The host clock stands on another UTC day than the database while a wallet signs.
      const since = world.sim.now % 86_400_000
      world.skew = rng.chance(0.5)
        ? (1 + rng.int(3)) * 86_400_000
        : -(since + 1_000 + rng.int(6 * 3_600_000))
      await late.login()
      const shifted = await late.prepare()
      const answer2 = await shifted.bind()
      binds++
      world.skew = 0

      if (answer2.status !== 409 || answer2.body.error !== 'Signing day changed')
        fail('admission', `signed on another day: ${answer2.status} ${answer2.body.error ?? ''}`)

      if (await attempts(shifted.id)) fail('refusal', 'the other-day bind left an attempt')

      await lastSlot(x, y)
      await sent()
      await conservation()
    })
    main.catch((error: unknown) =>
      fail('scenario', `main: ${(error as Error).stack ?? String(error)}`),
    )
    const tripped = trips().length
    summary = await sim.run()
    hash = sim.log.hash

    // A real clock, timer or socket used inside the run fails it, whatever its outcome (C2).
    for (const t of trips().slice(tripped)) fail('guard', t.what)
  } finally {
    await close()
  }

  return {
    seed,
    hash,
    statements: world.statements,
    virtualMs: summary.now,
    binds,
    admitted: admissions,
    applied,
    violations,
  }
}

function randomHash(world: World): Hex {
  return `0x${Buffer.from(world.runtime.entropy.bytes(32)).toString('hex')}`
}

/** A passkey that is not the wallet's: a 31-byte scalar, inside the P-256 group. */
function otherKey(world: World): Hex {
  const scalar = BigInt(`0x${Buffer.from(world.runtime.entropy.bytes(31)).toString('hex')}`) + 1n
  return `0x${scalar.toString(16).padStart(64, '0')}`
}
