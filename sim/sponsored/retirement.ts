// Absence retirement of sponsored attempts (S8), a targeted seeded scenario
// on the sponsored world (world.ts). Wallets bind sponsored payments through the real HTTP app;
// none of them is ever mined; the host and database clocks move on past their validity and onto
// a later UTC day; the broadcast worker stalls them, and the outbox's stalled poll pages through
// the scripted chain history 16 blocks at a time, as server/storage/retirement.ts does, to prove
// each one absent, release it or fence it. The seed draws the chain's geometry (route block, the
// blocks that share the quote's second, the block interval, so two to four pages), each wallet's
// kind, which evidence fences or releases it, and which faults hit the walk and when.
//
// Wallets, one of each on every seed:
//   - S pays once (a delivered transfer quoted one block earlier in the same second), then signs
//     a second transfer that is never mined: the delivered payment must not fence the absent one;
//   - A signs a transfer or redemption that is never mined. The transient faults aim at its walk:
//     a moved quote nonce, a truncated block, a missing block, a block that no longer links to
//     its parent, its own receipt in a block above the finalized head. Before any of them, polls
//     find no event cursor, then a cursor short of validity;
//   - C is fenced by its inclusion in a block of the window. The history then forgets it (a
//     non-final fork) and C must stay fenced; on some seeds a late receipt shows it reverted,
//     which settles its fee once;
//   - V is fenced by a twin: its nonce moves under the same fields with a fresh sender signature,
//     paid by the sponsor under another hash, so V's reservation may be spent. It stays fenced
//     after the history forgets the move;
//   - R's nonce moves under a transaction the index cannot see: R's bytes can never land, so R is
//     released with its operation left unknown;
//   - E is fenced by an indexed event that contradicts its absence: its exact hash, or a link to
//     its operation under a hash no attempt signed;
//   - G is proven absent while something like its payment happened elsewhere: its principal moved
//     under another hash, its controller reference was used, or a stray copy of the wallet's own
//     delivered transfer is indexed. G is released with its operation left unknown.
// A process dies at a seeded statement of an early poll and a fresh one boots; the commit
// acknowledgement of the first absence decision may be lost; and when the first reservation is
// released, the scheduler holds the releasing transaction until a fresh wallet's bind, which
// needs exactly that slot of the sponsor float, waits on it.
//
// Properties, checked on every seed (`violations`):
//   - release: an absence proof is recorded iff complete, finalized absence past validity is
//     proven, exactly once, across the restart and the lost acknowledgement, and every
//     reservation is released on the day it was reserved (never the polling day);
//   - premature: no release in a poll without a cursor, with a cut short of validity, or whose
//     read of that attempt's history was faulted;
//   - fence: an inclusion, an indexed event contradicting absence or a possible twin keeps the
//     reservation and the attempt stalled and open, recorded as the fence; a history that later
//     looks clean does not release it; a late revert settles the fee once;
//   - unfreeze: bytes that can never land, under a nonce moved by other bytes or beside an effect
//     elsewhere, give back their reservation and their wallet's lane once, record why, and leave
//     the operation unknown, never expired; the wallet then binds a fresh review;
//   - delivery: a delivered payment in the same second does not fence a different absent one;
//   - health: restart admission and readiness admit expired, stalled and fenced sponsored attempts;
//   - lane: a fenced wallet cannot open another signing operation; a released one reports its old
//     operation expired (or unknown), cannot bind the old bytes again, and binds a fresh review;
//   - headroom: unresolved work (fenced, or released and unknown) counts against its own wallet's
//     pending work, never against the shared admission headroom (pendingWork in
//     server/payments/operations.ts);
//   - race: a fresh bind that needs the slot being released waits for the release on another
//     backend and is then admitted, and the float never exceeds the sponsor's capacity;
//   - quiet: nothing is sent after validity, and retirement never pays (no payable, no movement);
//   - conservation: the float and each wallet's day reserve exactly the open attempts' ceilings
//     and have spent exactly the settled fees;
//   - liveness: every absent attempt is released within a bound of polls after the faults stop.
import type { Hex } from 'viem'
import type { EventLog } from '../log.ts'
import { stream, type Random } from '../random.ts'
import { trips } from '../guard.ts'
import type { Cluster } from '../storage.ts'
import {
  ceiling,
  hashAt,
  healthy,
  recipient,
  seededWorld,
  type Answer,
  type HistoryFault,
  type Prepared,
  type SimWallet,
  type World,
} from './world.ts'
import { feeUnits } from '../../shared/units.ts'
import { pendingWork } from '../../server/payments/operations.ts'
import { fencedOperation } from '../../server/storage/fence.ts'

// MUTANTS of retirement and of the bind beside it, for showing that the properties fail. Each
// rewrites the service's own SQL as the simulated storage sends it.
const effects = 'SELECT e.id FROM finalized_events e WHERE e.chain_id=$1 AND'
const delivered = "AND d.event_id=e.id AND d.disposition='delivered'"
const conflicts = 'AND NOT EXISTS (SELECT FROM retirement_conflicts x WHERE x.attempt_id=a.id)'
const contradiction = 'SELECT EXISTS (SELECT FROM finalized_events e WHERE e.chain_id=$1 AND (e.'
const unsigned = 'AND NOT EXISTS (SELECT FROM signed_attempts y WHERE y.network_hash=f.tx_hash)'
const releaseDay = 'AND day=$2 RETURNING owner'
const sponsoredOnly = '(s.attempt_id IS NULL OR i.attempt_id IS NOT NULL)'
const openLane = 'SELECT 1 FROM signed_attempts WHERE sender=$1 AND closed_at IS NULL'
const ensureFloat = 'INSERT INTO sponsor_budget(payer,token) VALUES ($1,$2) ON CONFLICT DO NOTHING'
const floatRead = 'SELECT reserved,settled_block FROM sponsor_budget'
const release = 'UPDATE sponsor_budget SET reserved=reserved-'

export const retirementMutants = {
  /** The absence proof never finds an indexed effect of the operation. */
  'blind-effects': (sql: string) =>
    sql.replace(effects, effects.replace('WHERE', 'WHERE false AND')),
  /** A delivered payment never explains its own transfer event. */
  'blind-delivery': (sql: string) => sql.replace(delivered, `${delivered} AND false`),
  /** A recorded conflict no longer fences the attempt. */
  'forget-conflicts': (sql: string) => sql.replace(conflicts, ''),
  /** The walk never records its page cursor. */
  'no-page-cursor': (sql: string) =>
    sql.includes('INSERT INTO retirement_pages')
      ? 'SELECT $1::text,$2::text,$3::text,$4::text'
      : sql,
  /** A release ignores indexed evidence that contradicts the walk. */
  'blind-contradiction': (sql: string) =>
    sql.replace(contradiction, contradiction.replace('$1 AND (', '$1 AND false AND (')),
  /** A release after a nonce move ignores a sponsor fee debit under an unsigned hash. */
  'blind-twin': (sql: string) => sql.replace(unsigned, 'AND false'),
  /** Retirement charges the polling day's wallet budget, not the day it reserved. */
  'charge-poll-day': (sql: string) =>
    sql.replace(
      releaseDay,
      'AND day=floor(extract(epoch FROM now())/86400) AND $2::int IS NOT NULL RETURNING owner',
    ),
  /** Worker health treats a stalled sponsored attempt like a stalled issuer attempt. */
  'health-blocks-sponsored': (sql: string) => sql.replace(sponsoredOnly, 'true'),
  /** A wallet whose attempt is still open may open another signing operation. */
  'open-lane': (sql: string) => sql.replace(openLane, `${openLane} AND false`),
  /** The bind reads the sponsor float without waiting for a writer of it. */
  'unguarded-float': (sql: string) =>
    sql.includes(ensureFloat)
      ? 'SELECT $1::text,$2::text'
      : sql.includes(floatRead)
        ? sql.replace(' FOR UPDATE', '')
        : sql,
  /** Bytes that can never land under a moved nonce or beside an effect keep their fence. */
  'fence-forever': (sql: string) =>
    sql.replace(contradiction, contradiction.replace('SELECT EXISTS', 'SELECT true OR EXISTS')),
} as const
export type RetirementMutant = keyof typeof retirementMutants
export const retirementMutantNames = Object.keys(retirementMutants) as RetirementMutant[]

/** The mutants of each test file: the absence proof, and what a release touches. */
export const mutantSuites = {
  fence: [
    'blind-effects',
    'blind-delivery',
    'forget-conflicts',
    'no-page-cursor',
    'blind-contradiction',
    'blind-twin',
  ],
  release: [
    'charge-poll-day',
    'health-blocks-sponsored',
    'open-lane',
    'unguarded-float',
    'fence-forever',
  ],
} as const satisfies Record<string, readonly RetirementMutant[]>

if (Object.values(mutantSuites).flat().sort().join() !== [...retirementMutantNames].sort().join())
  throw new Error('every retirement mutant belongs to exactly one test file')

/** The property each mutant breaks, on every seed. */
export const retirementBreaks: Record<RetirementMutant, string> = {
  'blind-effects': 'fence',
  'blind-delivery': 'delivery',
  'forget-conflicts': 'fence',
  'no-page-cursor': 'liveness',
  'blind-contradiction': 'fence',
  'blind-twin': 'fence',
  'charge-poll-day': 'liveness',
  'health-blocks-sponsored': 'health',
  'open-lane': 'lane',
  'unguarded-float': 'race',
  'fence-forever': 'unfreeze',
}

/** Indexed evidence that contradicts E's absence, and effects elsewhere beside G's. */
export const contradictionKinds = ['linked-operation', 'exact-hash'] as const
export const effectKinds = ['principal', 'controller-ref', 'stray'] as const
type ContradictionKind = (typeof contradictionKinds)[number]
export type EffectKind = (typeof effectKinds)[number]
type Transient = 'quote-nonce' | 'truncated' | 'missing' | 'changed' | 'pending'
const transients: Transient[] = ['quote-nonce', 'truncated', 'missing', 'changed', 'pending']

export interface RetirementPlan {
  route: bigint
  sameFrom: bigint
  interval: bigint
  /** Finalized head of the early cut (short of validity) and of the full one. */
  early: bigint
  head: bigint
  kinds: { a: Kind; c: Kind; v: Kind; r: Kind; e: Kind; g: Kind }
  /** The block of C's inclusion (which consumes its nonce too), V's twin and R's nonce move. */
  conflictAt: bigint
  contradiction: ContradictionKind
  effect: EffectKind
  /** The block of G's moved principal. */
  effectAt: bigint
  lateRevert: boolean
  /** Transient faults of A's walk, each before the clean poll of its page. */
  faults: { fault: Transient; page: number }[]
  /** Broadcast once before validity (every send is lost). */
  sendEarly: boolean
  /** Poll before the first scan, so with no event cursor at all. */
  noCursor: boolean
  /**
   * A process dies just after the `at`-th statement of a poll that cannot release anything: the
   * first poll with no proving cut (0) or the clean poll of the first page (1).
   */
  crash?: { poll: 0 | 1; at: number } | undefined
  loseAck: boolean
  /** Whole days and extra milliseconds the clocks move on after binding. */
  days: number
  extraMs: number
}
type Kind = 'transfer' | 'redemption'

const kind = (rng: Random): Kind => rng.pick(['transfer', 'redemption'] as const)

export function drawPlan(rng: Random): RetirementPlan {
  const route = BigInt(4 + rng.int(5))
  const sameFrom = route - 1n - BigInt(rng.int(Number(route) - 2))
  const interval = BigInt(1 + rng.int(3))
  const validity = route + (60n + interval - 1n) / interval
  const pages = Math.ceil(Number(validity - sameFrom + 1n) / 16)
  const effect = rng.pick(effectKinds)
  const contradiction = rng.pick(contradictionKinds)
  const early = route + BigInt(rng.int(Number(validity - route)))
  const faults = transients
    .filter(() => rng.chance(0.6))
    .map((fault) => ({ fault, page: rng.int(pages) }))
    .sort((a, b) => a.page - b.page)
  // A receipt above the head does not stop a page short of validity: a walk it meets on the first
  // page moves on, so the first page's clean poll could release. Only then the crash moves to the
  // first poll.
  const advanced = faults.some((f) => f.fault === 'pending' && f.page === 0)
  const at = rng.chance(0.7) ? rng.int(2) : undefined
  const crash =
    at === undefined
      ? undefined
      : at === 1 && !advanced
        ? { poll: 1 as const, at: 1 + rng.int(50) }
        : { poll: 0 as const, at: 1 + rng.int(25) }
  return {
    route,
    sameFrom,
    interval,
    early,
    head: validity + BigInt(rng.int(8)),
    kinds: {
      a: kind(rng),
      c: kind(rng),
      // A twin repeats V's transfer, its principal included.
      v: 'transfer',
      r: kind(rng),
      e: kind(rng),
      g: effect === 'stray' ? 'transfer' : kind(rng),
    },
    // After the quote's block, which saw the nonce unconsumed, and no later than validity.
    conflictAt: route + 1n + BigInt(rng.int(Number(validity - route))),
    contradiction,
    effect,
    // A moved principal is indexed by the full cut's scan, after the early one.
    effectAt: early + 1n + BigInt(rng.int(Number(validity - early))),
    lateRevert: rng.chance(0.5),
    faults,
    sendEarly: rng.chance(0.5),
    noCursor: rng.chance(0.5),
    crash,
    loseAck: rng.chance(0.6),
    days: 1 + rng.int(3),
    extraMs: rng.int(6 * 3_600_000),
  }
}

export interface RetirementRun {
  seed: bigint
  hash: string
  plan: RetirementPlan
  statements: number
  virtualMs: number
  polls: number
  crashed: boolean
  /** The fresh bind waited on the release of the last slot. */
  raced: boolean
  applied: number
  violations: string[]
}

export interface RetirementOptions {
  mutant?: RetirementMutant
  log?: EventLog
}

interface Poll {
  crash?: number | undefined
  race?: boolean | undefined
  stuck?: boolean | undefined
}

interface Signed {
  wallet: SimWallet
  op: Prepared
  hash: Hex
  attempt: string
}

export async function runRetirement(
  cluster: Cluster,
  seed: bigint,
  options: RetirementOptions = {},
): Promise<RetirementRun> {
  let applied = 0
  const mutant = options.mutant && retirementMutants[options.mutant]
  const rewrite =
    mutant &&
    ((sql: string) => {
      const changed = mutant(sql)

      if (changed !== sql) applied++

      return changed
    })
  // S pays twice in a day: its allowance holds two ceilings, or a little more.
  const perWalletDay = 2n * ceiling + BigInt(stream(seed, 'policy').int(3))
  const { sim, world, close } = await seededWorld(cluster, seed, {
    rewrite,
    log: options.log,
    perWalletDay,
  })
  const rng = sim.random.workload.fork('retirement')
  const plan = drawPlan(rng)
  const chain = world.chain
  chain.route = plan.route
  chain.sameFrom = plan.sameFrom
  chain.interval = plan.interval
  chain.height = plan.route
  const validity = chain.validity
  const pages = Math.ceil(Number(validity - plan.sameFrom + 1n) / 16)
  const violations: string[] = []
  const fail = (property: string, what: string) => violations.push(`${property}: ${what}`)
  let polls = 0
  let crashed = false
  let raced = false
  let bindDay = 0
  let finished = false

  const absent = async () =>
    new Set(
      (
        await world.query<{ id: string }>(
          'SELECT attempt_id::text AS id FROM absent_attempts ORDER BY 1',
        )
      ).map((r) => r.id),
    )
  const attemptOf = async (op: Prepared) => {
    const [row] = await world.query<{ id: string; hash: Hex }>(
      'SELECT id::text,network_hash AS hash FROM signed_attempts WHERE operation_id=$1 ORDER BY id',
      [op.id],
    )
    return row!
  }
  const sign = async (wallet: SimWallet, kind: Kind): Promise<Signed> => {
    const op = await wallet.prepare(kind)
    const answer = await op.bind()

    if (answer.status !== 200) throw new Error(`${wallet.name}: bind answered ${answer.status}`)

    const { id, hash } = await attemptOf(op)
    return { wallet, op, hash, attempt: id }
  }
  const state = async (s: Signed) =>
    (
      await world.query<{ state: string; closed: boolean; op: string }>(
        `SELECT a.state,a.closed_at IS NOT NULL AS closed,o.state AS op FROM signed_attempts a
        JOIN operations o ON o.id=a.operation_id WHERE a.id=$1`,
        [s.attempt],
      )
    )[0]!
  const float = async () =>
    BigInt(
      (
        await world.query<{ r: string }>(
          'SELECT coalesce(sum(reserved),0)::text AS r FROM sponsor_budget',
        )
      )[0]!.r,
    )
  const health = async (when: string) => {
    try {
      await world.health()
    } catch (error) {
      fail('health', `${when}: ${(error as Error).message}`)
    }
  }

  /** A wallet's paid transfer, quoted one block before the route in the same second. */
  async function pay(wallet: SimWallet) {
    chain.quoteBlock = plan.route - 1n
    const paid = await sign(wallet, 'transfer')
    chain.delivered(paid.hash, plan.route, wallet.owner, recipient)
    chain.lane(wallet.owner).moves.push(plan.route)
    return paid
  }

  // The fresh wallet's bind, started when the first reservation is released.
  let fresh: SimWallet | undefined
  let freshOp: Prepared | undefined
  let freshAnswer: Promise<Answer> | undefined
  let capacity = 0n
  let waitedOn: string | undefined

  /** Arms the race for one poll: the first release it makes holds for the fresh bind. */
  async function armRace() {
    if (raced || !fresh) return

    chain.quoteBlock = chain.height
    freshOp = await fresh.prepare()
    capacity = await float()
    // The fresh bind needs exactly the slot a release frees.
    world.capacity = { ...healthy(), sponsorUnits: feeUnits(capacity) }
    let done = false
    world.hold = async (sql) => {
      if (raced || sim.actor() !== 'poller' || !sql.startsWith(release)) return

      raced = true
      const releasing = [...world.trace].reverse().find((s) => s.actor === 'poller')!.tx
      const from = world.storage.waits.length
      freshAnswer = sim.spawn('fresh', async () => {
        try {
          return await freshOp!.bind()
        } finally {
          done = true
        }
      })
      freshAnswer.catch(() => {})

      for (let i = 0; i < 10_000; i++) {
        const waited = world.storage.waits
          .slice(from)
          .some((w) => w.actor === 'fresh' && w.by.split(',').includes(releasing))

        if (waited) {
          waitedOn = releasing
          return
        }

        if (done) return

        await world.runtime.scheduler.sleep(1)
      }
    }
  }

  async function settleRace() {
    world.hold = undefined
    world.capacity = healthy()

    if (!freshAnswer) return

    const answer = await freshAnswer
    freshAnswer = undefined
    fresh = undefined

    if (!waitedOn)
      fail('race', `the fresh bind did not wait on the release (${answer.status})`)
    else if (answer.status !== 200)
      fail('race', `the fresh bind waited, then answered ${answer.status} ${answer.body.error}`)

    const reserved = await float()

    if (reserved > capacity) fail('race', `the float reserves ${reserved} of ${capacity}`)
  }

  /** The absence proofs, and A's page cursor. */
  async function progress() {
    const rows = await world.query<{ id: string; first: string; next: string; parent: Hex }>(
      `SELECT x.attempt_id::text AS id,NULL AS first,NULL AS next,NULL AS parent
      FROM absent_attempts x UNION ALL SELECT NULL,first_block::text,next_block::text,
      parent_hash::text FROM retirement_pages WHERE attempt_id=$1 ORDER BY 1,2`,
      [A.attempt],
    )
    const page = rows.find((r) => r.id === null)
    return { absent: new Set(rows.filter((r) => r.id !== null).map((r) => r.id)), page }
  }

  /**
   * One stalled poll, as its own process actor. `faulted` names the attempts whose history read
   * is faulted, or `all` when no cut can prove anything yet; a read that fails leaves A `stuck`.
   * The process dies after its `crash`-th statement; a poll that may release a reservation arms
   * the `race` (a process that may die never does: the fresh bind would die with it).
   */
  async function poll(faulted: 'all' | string[], { crash, race, stuck }: Poll = {}) {
    polls++
    const { absent: before, page: from } = await progress()
    await world.runtime.scheduler.sleep(61_000)

    if (race && crash === undefined) await armRace()

    // The restarted process (a fresh app, outbox and scanner on the same database) polls again.
    if ((await world.crashDuring('poller', crash, () => world.poll())).crashed) {
      crashed = true
      await world.crashDuring('poller', undefined, () => world.poll())
    }

    await settleRace()
    const { absent: after, page } = await progress()
    const released = [...after].filter((id) => !before.has(id))

    if (faulted === 'all' && released.length)
      fail('premature', `poll ${polls} released ${released.length} without a proving cut`)
    else if (faulted !== 'all')
      for (const id of released)
        if (faulted.includes(id)) fail('premature', `poll ${polls} released a faulted walk`)

    if (stuck && page?.next !== from?.next)
      fail('premature', `poll ${polls}: a failed read moved A's cursor to ${page?.next}`)

    // A's walk pages 16 blocks at a time from the window's first block, and its cursor keeps the
    // hash of the last block walked, from which a restart resumes.
    if (
      page &&
      (BigInt(page.first) !== plan.sameFrom ||
        (BigInt(page.next) - plan.sameFrom) % 16n !== 0n ||
        page.parent !== chain.hash(BigInt(page.next) - 1n))
    )
      fail('release', `poll ${polls}: A's cursor ${JSON.stringify(page)}`)

    await observeFences()
  }

  const signed: Signed[] = []
  let S!: Signed, A!: Signed, C!: Signed, V!: Signed, R!: Signed, E!: Signed, G!: Signed
  let fenceEvent: string | undefined
  let effectEvent: string | undefined
  const forgotten = new Set<string>()
  let forkedPolls = 0
  let reverted: ReturnType<typeof chain.reverted> | undefined

  /** C's and V's conflicts: once recorded, the history forgets them; on some seeds a late revert
   * of C follows. */
  async function observeFences() {
    const seen = forgotten.has(C.attempt)

    for (const f of [C, V]) {
      if (forgotten.has(f.attempt)) continue

      const rows = await world.query('SELECT FROM retirement_conflicts WHERE attempt_id=$1', [
        f.attempt,
      ])

      if (!rows.length) continue

      forgotten.add(f.attempt)
      chain.exclude(f.hash)
      chain.lane(f.wallet.owner).moves = []
      await health(`${f.wallet.name} fenced`)
      const lane = await f.wallet.request('redemption')

      if (lane.status !== 409 || !/signing lane/.test(String(lane.body.error)))
        fail('lane', `fenced ${f.wallet.name} opened another operation: ${lane.status}`)
    }

    if (!seen) return

    // Polls see the forked history for long enough to walk all of it; on some seeds a late
    // receipt then shows C reverted.
    forkedPolls++

    if (plan.lateRevert && !reverted && forkedPolls > pages) {
      reverted = chain.reverted(C.hash, plan.conflictAt, C.wallet.owner)
      chain.lane(C.wallet.owner).moves = [plan.conflictAt]
    }
  }

  let hash = ''
  let summary

  try {
    const main = sim.spawn('main', async () => {
      await world.query('INSERT INTO sponsor_budget VALUES($1,$2,0,0)', [
        world.d.sponsor.toLowerCase(),
        world.d.token.toLowerCase(),
      ])
      const [ws, wa, wc, wv, wr, we, wg, wf] = [
        await world.wallet('S'),
        await world.wallet('A'),
        await world.wallet('C'),
        await world.wallet('V'),
        await world.wallet('R'),
        await world.wallet('E'),
        await world.wallet('G'),
        await world.wallet('F'),
      ]
      fresh = wf
      bindDay = world.day
      const paidS = await pay(ws)
      const paidG = plan.effect === 'stray' ? await pay(wg) : undefined
      // The broadcast worker finds the delivered receipts final and settles them.
      await world.broadcast()

      for (const paid of [paidS, paidG])
        if (paid && (await state(paid)).op !== 'finalized')
          fail('delivery', `${paid.wallet.name}'s paid transfer did not finalize`)

      chain.quoteBlock = plan.route
      S = await sign(ws, 'transfer')
      A = await sign(wa, plan.kinds.a)
      C = await sign(wc, plan.kinds.c)
      V = await sign(wv, plan.kinds.v)
      R = await sign(wr, plan.kinds.r)
      E = await sign(we, plan.kinds.e)
      G = await sign(wg, plan.kinds.g)
      signed.push(S, A, C, V, R, E, G)

      if (plan.sendEarly) await world.broadcast()

      // The conflicts and G's moved principal are facts of the history from the start. C's own
      // inclusion consumes its nonce; V's twin (its fields under a fresh sender signature, paid
      // by the sponsor) consumes V's; a transaction the index cannot see consumes R's.
      chain.include(C.hash, plan.conflictAt)
      chain.delivered(randomHash(world), plan.conflictAt, wv.owner, V.op.review.receiver)

      for (const w of [wc, wv, wr]) chain.lane(w.owner).moves.push(plan.conflictAt)

      if (plan.effect === 'principal')
        chain.principal(randomHash(world), plan.effectAt, wg.owner, G.op.review.receiver)

      // The clocks move on, past validity and onto a later UTC day.
      await world.runtime.scheduler.sleep(plan.days * 86_400_000 + plan.extraMs)

      for (const w of [ws, wa, wc, wv, wr, we, wg, wf]) await w.login()

      if (plan.noCursor) {
        await world.broadcast()
        await poll('all', { crash: plan.crash?.poll === 0 ? plan.crash.at : undefined })
        chain.height = plan.early
        await world.scan()
        await health('stalled, short cut')
      } else {
        chain.height = plan.early
        await world.scan()
        // A restart's admission with expired attempts still queued.
        await health('expired, queued')
        await world.broadcast()
        await health('stalled')
      }

      for (const s of signed)
        if ((await state(s)).state !== 'stalled') fail('release', `${s.wallet.name} not stalled`)

      await poll('all', {
        crash: !plan.noCursor && plan.crash?.poll === 0 ? plan.crash.at : undefined,
      })
      chain.height = plan.head
      await world.scan()

      // E's contradicting event and G's effect, imported as the original fixtures did, or G's
      // moved principal.
      fenceEvent = await effect(world, plan.contradiction, E)
      effectEvent = await effect(world, plan.effect, G, paidG)

      for (let page = 0; page < pages; page++) {
        for (const { fault } of plan.faults.filter((f) => f.page === page)) {
          const next = await cursor(world, A, plan.sameFrom)
          const aimed: HistoryFault | undefined =
            fault === 'missing' || fault === 'changed'
              ? { kind: fault, at: next }
              : fault === 'pending'
                ? undefined
                : { kind: fault }
          chain.fault = aimed

          if (fault === 'pending') chain.unfinal(A.hash, wa.owner)

          // A receipt above the head lets a walk short of validity move on a page.
          await poll([A.attempt], { race: page >= pages - 2, stuck: fault !== 'pending' })
          chain.fault = undefined

          if (fault === 'pending') chain.receipts.delete(A.hash)
        }

        world.loseAck = plan.loseAck && page === pages - 1
        await poll([], {
          crash: plan.crash?.poll === 1 && page === 0 ? plan.crash.at : undefined,
          race: page >= pages - 2,
        })
      }

      world.loseAck = false

      // The faults have stopped: every absent attempt is released within a bound of polls.
      const bound = polls + pages + 4

      while (polls < bound) {
        const done = await absent()
        const settled = !plan.lateRevert || (reverted && (await state(C)).closed)

        const freed = done.has(G.attempt) && (await state(R)).closed

        if (done.has(A.attempt) && done.has(S.attempt) && freed && forkedPolls > pages && settled)
          break

        await poll([], { race: true })
      }

      await verdicts()
      finished = true
    })
    main.catch((error: unknown) =>
      fail('scenario', `main: ${(error as Error).stack ?? String(error)}`),
    )
    const tripped = trips().length
    summary = await sim.run()
    hash = sim.log.hash

    // A real clock, timer or socket used inside the run fails it, whatever its outcome (C2).
    for (const t of trips().slice(tripped)) fail('guard', t.what)

    if (!finished && !violations.length) fail('scenario', 'the scenario did not finish')
  } finally {
    await close()
  }

  /** The end state of every wallet, against what its history proves. */
  async function verdicts() {
    const done = await absent()

    for (const s of [A, S]) {
      const st = await state(s)

      if (!done.has(s.attempt) || st.state !== 'expired' || !st.closed || st.op !== 'expired')
        fail(
          s === S ? 'delivery' : 'liveness',
          `${s.wallet.name} absent but not released: ${JSON.stringify(st)}`,
        )
    }

    // A and S retired; G released beside its effect, with the proof that lets its nonce be reused.
    const proven = [A.attempt, S.attempt, G.attempt]
    const [proof] = await world.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM absent_attempts x JOIN sponsored_attempts s
      ON s.attempt_id=x.attempt_id WHERE x.attempt_id=ANY($1::uuid[]) AND x.generation=s.generation
      AND x.next_generation=s.generation+1 AND x.first_block=$2 AND x.block_number=$3`,
      [proven, String(plan.sameFrom), String(validity)],
    )

    if (done.size !== proven.length || proof!.n !== done.size)
      fail('release', `${done.size} absence proofs, ${proof!.n} for A, S and G at validity`)

    const reasons = new Map(
      (
        await world.query<{ id: string; reason: string }>(
          'SELECT attempt_id::text AS id,reason FROM retirement_conflicts',
        )
      ).map((r) => [r.id, r.reason]),
    )

    for (const [f, reason] of [
      [C, 'included'],
      [V, 'nonce'],
      [R, 'nonce'],
    ] as const)
      if (reasons.get(f.attempt) !== reason)
        fail(
          f === R ? 'unfreeze' : 'fence',
          `${f.wallet.name}'s ${reason} conflict recorded as ${reasons.get(f.attempt)}`,
        )

    const c = await state(C)

    if (plan.lateRevert) {
      if (c.state !== 'reverted' || c.op !== 'failed')
        fail('fence', `C's late revert left ${JSON.stringify(c)}`)

      // A replay of the reverted receipt (the scanner's path) settles nothing twice.
      if (reverted) await world.db.transaction((tx) => world.writer.reconcile(tx, reverted!))
    } else if (c.state !== 'stalled' || c.closed) fail('fence', `C: ${JSON.stringify(c)}`)

    const effects = new Map(
      (
        await world.query<{ id: string; event: string }>(
          'SELECT attempt_id::text AS id,event_id::text AS event FROM retirement_effects',
        )
      ).map((r) => [r.id, r.event]),
    )

    // V's twin may have spent its reservation; E's indexed event contradicts its absence.
    for (const [f, why] of [
      [V, 'a twin'],
      [E, `${plan.contradiction} (event ${effects.get(E.attempt)})`],
    ] as const) {
      const st = await state(f)

      if (st.state !== 'stalled' || st.closed || st.op !== 'unknown' || done.has(f.attempt))
        fail('fence', `${f.wallet.name}, fenced by ${why}: ${JSON.stringify(st)}`)
    }

    if (effects.get(E.attempt) !== fenceEvent)
      fail('fence', `E (${plan.contradiction}) recorded ${effects.get(E.attempt)}`)

    if (done.has(C.attempt)) fail('fence', 'C was released')

    // R's and G's bytes can never land: both are released once, and stay unknown.
    for (const f of [R, G]) {
      const st = await state(f)

      if (st.state !== 'expired' || !st.closed || st.op !== 'unknown')
        fail('unfreeze', `${f.wallet.name} not released as unknown: ${JSON.stringify(st)}`)
    }

    if (done.has(R.attempt)) fail('unfreeze', "R's moved nonce recorded as absent")

    if (effects.get(G.attempt) !== effectEvent)
      fail('unfreeze', `G (${plan.effect}) recorded ${effects.get(G.attempt)}, not ${effectEvent}`)

    await health('settled')

    // A fenced wallet's lane stays shut; a released one reopens for a fresh review only.
    for (const f of [V, E]) {
      const shut = await f.wallet.request('transfer')

      if (shut.status !== 409 || !/signing lane/.test(String(shut.body.error)))
        fail('lane', `fenced ${f.wallet.name} opened another operation: ${shut.status}`)
    }

    // headroom: unresolved work still counts against its own wallet, never against shared
    // admission (server/payments/operations.ts pendingWork), so such wallets cannot stop others.
    const t = new Date(world.host.clock.now())

    for (const f of plan.lateRevert ? [V, R, E, G] : [C, V, R, E, G]) {
      const [counts] = await world.db.transaction(async (tx) => [
        await pendingWork(tx, f.wallet.owner, t),
      ])
      const [open] = await world.query<{ n: string; fenced: boolean }>(
        `SELECT count(*)::text AS n,bool_and(${fencedOperation('o')}) AS fenced FROM operations o
        WHERE owner=$1 AND state NOT IN ('expired','settled','failed','finalized')`,
        [f.wallet.owner],
      )

      if (!counts || counts.owned !== Number(open?.n) || counts.owned < 1 || !open?.fenced)
        fail('headroom', `${f.wallet.name}: owned ${counts?.owned}, ${JSON.stringify(open)}`)
    }

    // Limit 0: consult the fence exclusion admission applies from its shared limit on.
    const shared = await world.db.transaction((tx) => pendingWork(tx, A.wallet.owner, t, 0))
    const [unfenced] = await world.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM operations o WHERE o.kind IN ('redemption','transfer')
      AND o.state NOT IN ('expired','settled','failed','finalized')
      AND (o.state<>'prepared' OR o.expires_at>$1) AND NOT ${fencedOperation('o')}`,
      [t],
    )

    if (shared.pending > Number(unfenced?.n))
      fail('headroom', `unresolved work consumed shared headroom: ${shared.pending}`)

    chain.quoteBlock = chain.height

    // G's fresh review signs its unconsumed nonce again; R's signs the next one.
    for (const s of [A, S, R, G]) {
      if (!(await state(s)).closed) continue

      const old = await s.op.bind()

      if (old.status !== 200 || old.body.status !== 'expired')
        fail('lane', `${s.wallet.name}'s old operation reports ${old.status} ${old.body.status}`)

      const again = await s.wallet.prepare(s.op.kind)

      if (again.id === s.op.id) fail('lane', `${s.wallet.name} reused its operation`)

      const replay = await again.bind(s.op.raw)

      if (replay.status !== 409) fail('lane', `${s.wallet.name} bound old bytes: ${replay.status}`)

      const bound = await again.bind()

      if (bound.status !== 200)
        fail('lane', `${s.wallet.name}'s fresh review answered ${bound.status} ${bound.body.error}`)
    }

    const [paid] = await world.query<{ p: number; m: number }>(
      `SELECT (SELECT count(*) FROM burn_payables)::int AS p,
      (SELECT count(*) FROM bank_movements WHERE kind='redemption')::int AS m`,
    )

    if (paid!.p || paid!.m) fail('release', `retirement paid: ${paid!.p} payables, ${paid!.m}`)

    // Only the early broadcast, before validity, ever sent the stalled attempts' bytes.
    const stalled = new Set(signed.map((s) => s.hash))
    const late = world.sends.filter((s) => stalled.has(s.hash) && s.at >= 60_000)

    if (late.length) fail('release', `${late.length} sends after validity`)

    await conservation()
  }

  /** The float and each wallet's day reserve the open ceilings and spent the settled fees. */
  async function conservation() {
    const rows = await world.query<{
      owner: string
      day: number
      reserved: string
      spent: string
      open: string
      settled: string
    }>(
      `SELECT b.owner,b.day,b.reserved::text,b.spent::text,
      (SELECT count(*) FROM signed_attempts a JOIN sponsored_attempts s ON s.attempt_id=a.id
        WHERE a.sender=b.owner AND s.budget_day=b.day AND a.closed_at IS NULL)::text AS open,
      (SELECT count(*) FROM signed_attempts a JOIN sponsored_attempts s ON s.attempt_id=a.id
        WHERE a.sender=b.owner AND s.budget_day=b.day AND a.state IN ('finalized','reverted'))::text
        AS settled FROM wallet_budget b ORDER BY b.owner,b.day`,
    )

    for (const r of rows) {
      if (BigInt(r.reserved) !== BigInt(r.open) * ceiling || r.spent !== r.settled)
        fail('release', `${r.owner} day ${r.day} is not conserved: ${JSON.stringify(r)}`)

      if (r.day !== bindDay && BigInt(r.settled))
        fail('release', `the polling day ${r.day} was charged`)
    }

    const [open] = await world.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM signed_attempts a JOIN sponsored_attempts s
      ON s.attempt_id=a.id WHERE a.closed_at IS NULL`,
    )
    const reserved = await float()

    if (reserved !== BigInt(open!.n) * ceiling)
      fail('release', `the float reserves ${reserved} for ${open!.n} open attempts`)
  }

  return {
    seed,
    hash,
    plan,
    statements: world.statements,
    virtualMs: summary.now,
    polls,
    crashed,
    raced,
    applied,
    violations,
  }
}

function randomHash(world: World): Hex {
  return `0x${Buffer.from(world.runtime.entropy.bytes(32)).toString('hex')}`
}

/** The next block A's walk reads: its stored cursor, or the window's first block. */
async function cursor(world: World, a: Signed, first: bigint) {
  const [row] = await world.query<{ next: string }>(
    'SELECT next_block::text AS next FROM retirement_pages WHERE attempt_id=$1',
    [a.attempt],
  )
  return row ? BigInt(row.next) : first
}

/** E's contradicting event or G's effect; returns the id of the event retirement must record. */
async function effect(
  world: World,
  kind: ContradictionKind | EffectKind,
  e: Signed,
  paid?: Signed,
): Promise<string> {
  if (kind === 'principal') {
    const [row] = await world.query<{ id: string }>(
      `SELECT id::text FROM finalized_events WHERE event_type='transfer' AND fields->>'from'=$1
      AND operation_id IS NULL ORDER BY id`,
      [e.wallet.owner],
    )
    return row!.id
  }

  if (kind === 'stray') {
    // Imported inconsistent linkage: the paid operation and its delivery are real, but this
    // copy of its transfer event in the window's first block is not what the delivery verified.
    const [row] = await world.query<{ id: string }>(
      `INSERT INTO finalized_events(chain_id,operation_id,emitter,block_number,
      block_hash,tx_hash,log_index,event_type,fields) SELECT chain_id,operation_id,emitter,$2,
      $3,$4,0,event_type,fields FROM finalized_events WHERE event_type='transfer'
      AND operation_id=$1 RETURNING id::text`,
      [
        paid!.op.id,
        String(world.chain.sameFrom),
        world.chain.hash(world.chain.sameFrom),
        hashAt(700n),
      ],
    )
    return row!.id
  }

  // An indexed controller event linked to the operation, carrying its exact hash, or its ref.
  const [row] = await world.query<{ id: string }>(
    `INSERT INTO finalized_events(chain_id,operation_id,emitter,block_number,block_hash,
    tx_hash,log_index,event_type,fields) SELECT chain_id,$2::uuid,controller,$3,$4,$5,0,'redeem',
    jsonb_build_object('ref',CASE WHEN $6 THEN reference ELSE $7 END) FROM operations
    WHERE id=$1 RETURNING id::text`,
    [
      e.op.id,
      kind === 'linked-operation' ? e.op.id : null,
      String(world.chain.route),
      world.chain.hash(world.chain.route),
      kind === 'exact-hash' ? e.hash : hashAt(kind === 'controller-ref' ? 813n : 812n),
      kind === 'controller-ref',
      hashAt(2n),
    ],
  )
  return row!.id
}
