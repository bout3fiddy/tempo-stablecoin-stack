// A stalled issuer lane (S8a-1: the issuer behaviours of integration/finality.database.test.ts),
// a targeted seeded scenario on the ledger world (world.ts). The owner deposits through the real
// HTTP app; the real issuer (server/workers/issuance.ts) signs with the issuer key, the real
// broadcaster (broadcastDue) sends through a network port, and the outbox's stalled poll and the
// scanner read a seeded chain of finalized receipts (ScanChain), all on real PostgreSQL in virtual
// time, as the service's issue, broadcast, poll_stalled and scan tasks do. The seed picks how the
// lane stalls:
//   - quotes: every mint quote fails, so the mint job backs off on the database clock and keeps
//     retrying past its tenth failure, with no attempt (a count of failures never stalls it);
//   - sends: the attempt is bound, and every send loses its response ('RPC response lost'), so the
//     outbox backs off and stalls it at its tenth failure; the issuer's host clock leads the
//     database's by 3 to 10 minutes, so the attempt is still valid there after ten backed-off
//     sends (on one clock, its 240 s of validity end before the tenth);
//   - expired: the issuer's host clock lags the database's by 5 to 15 minutes, so it signs an
//     attempt already past its validity there; the broadcaster's claim stalls it unsent.
// While stalled, the owner, the bootstrap code and the workers act at once for a few virtual
// minutes. Then, for a bound attempt, the chain finalizes its receipt, either a revert carrying
// only the issuer's fee debit (no token or controller log, so the scanner never sees it) or the
// full mint. The stalled poll's settlement is interrupted after finality zero to two times
// (`afterFinalityBeforeSettlement`); scanners page; then a fresh poller races a scanner. After a
// revert the lane heals (on time, every send answered) and the issuers run on.
// Properties (`laneProperties`), each a list of violations:
//   - stall: the lane stalls exactly where its cause says, though two issuers race for it: the
//     mint job still ready and funded after ten failed quotes, with no attempt; one attempt,
//     signed once, after ten sends of its own signed bytes; the expired attempt unsent;
//   - paused: from the first read of false issuer health on (the first failure), and while
//     stalled, every new deposit is refused (HTTP 503 'Issuance paused', corporate 'Issuer
//     reconciliation') and no new credit is posted; the original key still answers its operation;
//   - held: while the attempt is unresolved the issuer never signs again and nothing more is sent;
//     an absent receipt leaves the attempt open;
//   - interrupted: an interrupted settlement fails the poll ('Stalled receipt poll incomplete') and
//     leaves no event and the attempt open;
//   - stored-hash: a finalized revert with no token log is found only through the attempt's stored
//     hash: the scanner leaves it unsettled, the poll closes it as reverted with exactly its fee
//     event, no delivery and the obligation unminted, and the issuer does not sign again within
//     the retry delay; a finalized mint settles once (finalized, its obligation linked, four
//     events);
//   - retry: a finalized revert left the reference unconsumed, so once the lane heals the deposit
//     signs exactly one new attempt, at the next nonce, and its mint settles once: two attempts,
//     one mint, the operation finalized;
//   - wallet: once settled, a wallet read while the balance RPC fails answers exactly the last
//     block-pinned read, which showed the chain's balance; never a balance made up of nothing.
// Mutants (`laneMutants`, through the simulated storage):
//   - unpaused: the ledger's issuer_admission trigger is dropped ("paused", any cause);
//   - uncapped-sends: the outbox reads every attempt's failures as zero ("stall", cause sends);
//   - stored-hash-blind: the stalled poll skips stalled attempts ("stored-hash", a revert);
//   - issuer-rebind: the issuer forgets its binding and signs the deposit again (sim/outbox.ts;
//     "held", causes sends and expired);
//   - revert-binds: the issuer keeps a reverted attempt as the deposit's binding ("retry").
import { keccak256, type Hex } from 'viem'
import { Addresses } from 'viem/tempo'
import type { Hooks } from '../../server/main/ports.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { broadcastDue, type Network } from '../../server/submission/broadcast.ts'
import { issuance } from '../../server/workers/issuance.ts'
import { scanner } from '../../server/workers/reconcile.ts'
import type { EventLog } from '../log.ts'
import { outboxMutants } from '../outbox.ts'
import type { Random } from '../random.ts'
import { events, receipt, refused, ScanChain } from '../scanner/world.ts'
import { uuid } from '../service.ts'
import type { Cluster } from '../storage.ts'
import {
  count,
  hexOf,
  p,
  payments,
  register,
  replacing,
  rows,
  served,
  signer,
  simulate,
  type Mutant,
  type Outcome,
} from './world.ts'

export const causes = ['quotes', 'sends', 'expired'] as const
export type Cause = (typeof causes)[number]
export const outcomes = ['reverted', 'minted'] as const
export type Settled = (typeof outcomes)[number]

export const laneProperties = {
  stall: 'the lane stalls where its cause says',
  paused: 'while stalled every new deposit is refused and nothing is credited',
  held: 'while unresolved the issuer never signs again and nothing more is sent',
  interrupted: 'an interrupted settlement leaves nothing',
  storedHash: 'a finalized receipt is settled once through the stored hash',
  retry: 'a finalized revert is signed again once and mints once',
  wallet: 'a wallet read without the balance RPC answers the last block-pinned read',
} as const

export const laneMutants = {
  unpaused: () =>
    replacing([['§never§', '']], 'DROP TRIGGER issuer_admission ON bank_movements'),
  'uncapped-sends': () =>
    replacing([['a.state,a.failures,a.expires_at', 'a.state,0 AS failures,a.expires_at']]),
  'stored-hash-blind': () => replacing([["(a.state='stalled' OR (NOT", '(false OR (NOT']]),
  'revert-binds': () =>
    replacing([["AND NOT (a.state='reverted' AND a.closed_at IS NOT NULL) ORDER BY", 'ORDER BY']]),
  'issuer-rebind': () => {
    const rebind = outboxMutants['issuer-rebind']
    let applied = 0
    return {
      schema:
        'DROP INDEX live_operation; DROP INDEX live_nonce; ' +
        'DROP TRIGGER issuer_retry ON issuance_attempts',
      rewrite(sql: string) {
        const out = rebind(sql)

        if (out !== sql) applied++

        return out
      },
      get applied() {
        return applied
      },
    }
  },
} satisfies Record<string, () => Mutant>
export type LaneMutant = keyof typeof laneMutants

export interface LaneOptions {
  mutant?: LaneMutant
  /** Overrides the seed's cause (a mutant's test aims at the cause that exposes it). */
  cause?: Cause
  /** Overrides the seed's settlement of a bound attempt. */
  settled?: Settled
  log?: EventLog
}

const alias = 'fake:checking'
const dollars = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

export async function runLane(
  cluster: Cluster,
  seed: bigint,
  options: LaneOptions = {},
): Promise<Outcome> {
  const mutant = options.mutant && laneMutants[options.mutant]()
  return simulate(cluster, seed, { mutant, log: options.log }, async (w) => {
    const rng = w.sim.random.workload.fork('lane')
    const cause = options.cause ?? rng.pick(causes)
    const settled = options.settled ?? rng.pick(outcomes)
    const interrupts = rng.int(3)
    w.notes.cause = cause
    w.notes.settled = cause === 'quotes' ? 'none' : settled
    const fail = (property: keyof typeof laneProperties, detail: string) =>
      w.violate(laneProperties[property], detail)
    const id = () => w.runtime.entropy.uuid()
    const sleep = (ms: number) => w.runtime.scheduler.sleep(ms)
    const seconds = () => Math.floor(w.runtime.clock.now() / 1000)

    const owner = await register(
      w,
      hexOf(BigInt(`0x${Buffer.from(rng.bytes(20)).toString('hex')}`) | 1n, 20),
    )
    const ops = payments(w)
    // The wallet's balance at the scan cursor's block, as the chain answers it, unless offline.
    let balance = 0n
    let offline = false
    const request = served(w, ops, async () => {
      if (offline) throw new Error('balance RPC offline')

      return balance
    })
    const cents = 1 + rng.int(10_000)
    const key = uuid(rng)
    const deposit = await request('/api/deposits', owner, {
      body: { amount: dollars(cents), alias },
      key,
    })

    if (deposit.status !== 200) return fail('paused', `the first deposit: ${deposit.status}`)

    const operation = String(deposit.body.id)
    // The issuer's host clock against the database's, in seconds.
    let skew =
      cause === 'expired' ? -(300 + rng.int(601)) : cause === 'sends' ? 180 + rng.int(421) : 0
    const host = () => seconds() + skew
    w.notes.skew = skew
    const { price, signs } = signer(host)
    const quote = cause === 'quotes' ? async () => Promise.reject(new Error('no quote')) : price
    const chain = new ScanChain(w.sim, 7n)
    const source = chain.source()
    const sent: Hex[] = []
    let healed = false
    const network: Network = {
      chainId: p.chainId,
      lookup: async () => 'absent',
      async send(bytes) {
        sent.push(bytes)

        if (!healed) throw new Error('RPC response lost')

        return null
      },
    }
    let stop = false
    const loop = (name: string, every: number, pass: () => Promise<unknown>) =>
      w.sim.spawn(name, async () => {
        const r = w.sim.random.workload.fork(name)

        while (!stop) {
          await pass().catch(() => {})
          await sleep(every + r.int(every))
        }
      })
    const workers = () => [
      // Two issuer instances, as two processes would race (the lifetime fence aside).
      loop('issue', 2_000, issuance(w.db, p, quote, host, {}, id)),
      loop('issue2', 2_000, issuance(w.db, p, quote, host, {}, id)),
      loop('broadcast', 2_000, () =>
        broadcastDue({ ...outbox(w.db, p, source, {}, id), network }),
      ),
    ]

    // ------------------------------------------------------------ the stall
    // Once issuer health reads false it stays false through the stall, whichever failure brought
    // it: every deposit tried after that read must be refused.
    const probing = rng.fork('probe')
    let unhealthy = false
    let probes = 0
    const probe = async () => {
      if (!unhealthy) {
        unhealthy = (await rows(w.db, 'SELECT healthy FROM issuer_health'))[0]!.healthy === false
        return
      }

      probes++
      const amount = dollars(1 + probing.int(10_000))
      const why = await refused(() => ops.corporateDeposit(`probe-${uuid(probing)}`, amount))

      if (!why || !/Issuer reconciliation/.test(why))
        fail('paused', `a corporate deposit during the stall: ${why ?? 'admitted'}`)
    }
    let running = [...workers(), loop('probe', 10_000, probe)]
    const stalled = async () =>
      (await count(
        w.db,
        `SELECT FROM mint_jobs WHERE state='stalled' OR failures>=10 UNION ALL
        SELECT FROM signed_attempts WHERE state='stalled'`,
      )) > 0

    // A lane still sending past its tenth failure has already broken "stall": stop there.
    for (let t = 0; t < 600 && sent.length <= 10 && !(await stalled()); t += 5) await sleep(5_000)

    stop = true
    await Promise.all(running)
    const job = (
      await rows(w.db, 'SELECT state,failures FROM mint_jobs WHERE operation_id=$1', [operation])
    )[0]!
    const attempts = await rows(
      w.db,
      'SELECT id,network_hash,state,failures FROM signed_attempts WHERE operation_id=$1',
      [operation],
    )
    const state = (await rows(w.db, 'SELECT state FROM operations WHERE id=$1', [operation]))[0]!
    const bound = attempts[0]
    w.notes.sends = sent.length
    w.notes.probes = probes

    if (cause === 'quotes') {
      const retrying = job.failures >= 10
      const at = { job: job.state, retrying, attempts: attempts.length, ...state }
      const want = { job: 'ready', retrying: true, attempts: 0, state: 'funded' }

      if (JSON.stringify(at) !== JSON.stringify(want)) fail('stall', JSON.stringify(at))
    } else if (attempts.length !== 1 || bound?.state !== 'stalled' || signs() !== 1)
      fail('stall', `${attempts.length} attempts (${bound?.state}), ${signs()} signatures`)
    else if (cause === 'sends') {
      const bytes = await rows(
        w.db,
        `SELECT '0x'||encode(signed_bytes,'hex') AS bytes FROM signed_attempts`,
      )

      if (sent.length !== 10 || sent.some((b) => b.toLowerCase() !== bytes[0]!.bytes))
        fail('stall', `${sent.length} sends, ${new Set(sent.map((b) => keccak256(b))).size} hashes`)
    } else if (sent.length) fail('stall', `the expired attempt was sent ${sent.length} times`)

    // ------------------------------------------------------------ paused
    const credits = await count(w.db, 'SELECT FROM bank_movements')
    const signed = signs()
    const sends = sent.length
    const health = await rows(w.db, 'SELECT healthy FROM issuer_health')

    if (health[0]!.healthy !== false) fail('paused', 'issuer health is true while stalled')

    stop = false
    const poll = () => outbox(w.db, p, source, {}, id).pollStalled()
    running = [...workers(), loop('poll', 5_000, poll)]
    const callers = async (r: Random) => {
      const steps = shuffle(
        [
          ...Array.from({ length: 1 + r.int(3) }, () => async () => {
            const sent = await request('/api/deposits', owner, {
              body: { amount: dollars(1 + r.int(10_000)), alias },
              key: uuid(r),
            })

            if (sent.status !== 503 || !/Issuance paused/.test(String(sent.body.error)))
              fail('paused', `a new deposit: ${sent.status} ${JSON.stringify(sent.body)}`)
          }),
          ...Array.from({ length: 1 + r.int(3) }, () => async () => {
            const why = await refused(() =>
              ops.corporateDeposit(`corporate-${uuid(r)}`, dollars(1 + r.int(10_000))),
            )

            if (!why || !/Issuer reconciliation/.test(why))
              fail('paused', `a corporate deposit: ${why ?? 'admitted'}`)
          }),
          async () => {
            const again = await request('/api/deposits', owner, {
              body: { amount: dollars(cents), alias },
              key,
            })

            if (again.status !== 200 || again.body.id !== operation)
              fail('paused', `the original key: ${again.status} ${JSON.stringify(again.body)}`)
          },
        ],
        r,
      )

      for (const step of steps) {
        await sleep(r.int(30_000))
        await step()
      }
    }
    await w.actor('callers', laneProperties.paused, () => callers(rng.fork('callers')))
    await sleep(30_000 + rng.int(60_000))
    stop = true
    await Promise.all(running)

    if ((await count(w.db, 'SELECT FROM bank_movements')) !== credits)
      fail('paused', 'a credit was posted while stalled')

    if (signs() !== signed || sent.length !== sends)
      fail('held', `${signs() - signed} new signatures, ${sent.length - sends} new sends`)

    const open = await count(w.db, 'SELECT FROM signed_attempts WHERE closed_at IS NULL')

    if (bound && open !== 1) fail('held', `${open} open attempts after an absent receipt`)

    if (!bound || cause === 'quotes') return

    // ------------------------------------------------------------ the stored hash
    const hash = bound.network_hash as Hex
    const fee = events.transfer(p.issuer, Addresses.feeManager, 1n, p.feeToken)
    const fields = { from: p.issuer, feePayer: p.issuer, feeToken: p.feeToken }
    const units = BigInt(cents) * 10_000n
    const [{ reference }] = (await rows(w.db, 'SELECT reference FROM operations WHERE id=$1', [
      operation,
    ])) as [{ reference: Hex }]
    chain.put(
      settled === 'reverted'
        ? receipt(7n, 0, hash, [fee], 0, { ...fields, status: 'reverted' })
        : receipt(
            7n,
            0,
            hash,
            [
              events.mint(owner.address, units),
              events.memo(owner.address, reference, units),
              events.minted(reference, owner.address, units),
              fee,
            ],
            0,
            fields,
          ),
    )
    let scans = 0
    const pages = () =>
      w.sim.spawn(`scan${++scans}`, () =>
        refused(() => scanner(w.db, p, source, outbox(w.db, p, source, {}, id).reconcile)()),
      )
    const linked = () =>
      count(w.db, 'SELECT FROM finalized_events WHERE operation_id=$1', [operation])
    const unsettled = () => count(w.db, 'SELECT FROM signed_attempts WHERE closed_at IS NULL')
    const interrupt: Hooks = {
      afterFinalityBeforeSettlement: async () => {
        throw new Error('interrupt after finality')
      },
    }

    for (let i = 0; i < interrupts; i++) {
      await sleep(61_000)
      const why = await refused(() => outbox(w.db, p, source, interrupt, id).pollStalled())

      if (!why || !/Stalled receipt poll incomplete/.test(why))
        fail('interrupted', `the poll answered ${why ?? 'complete'}`)

      if ((await linked()) || (await unsettled()) !== 1)
        fail('interrupted', `${await linked()} events, ${await unsettled()} open attempts`)
    }

    // The scanner pages first: it never sees a revert that carries no token log.
    await Promise.all(Array.from({ length: 1 + rng.int(2) }, pages))

    if (settled === 'reverted' && ((await linked()) || (await unsettled()) !== 1))
      fail('storedHash', 'the scanner settled a revert it cannot see')

    await sleep(61_000)
    await Promise.all([w.sim.spawn('poller', () => refused(poll)), pages()])
    stop = false
    running = [loop('issue', 2_000, issuance(w.db, p, quote, host, {}, id))]
    await sleep(15_000)
    stop = true
    await Promise.all(running)

    const end = (await rows(
      w.db,
      `SELECT a.state,a.closed_at IS NOT NULL AS closed,o.state AS op,
      f.minted_event_id IS NOT NULL AS minted,
      (SELECT count(*)::int FROM finalized_events e WHERE e.operation_id=o.id) AS events,
      (SELECT count(*)::int FROM finalized_events e WHERE e.operation_id=o.id
        AND e.event_type='fee') AS fees,
      (SELECT count(*)::int FROM signed_attempts) AS attempts
      FROM signed_attempts a JOIN operations o ON o.id=a.operation_id
      JOIN funded_obligations f ON f.operation_id=o.id`,
    ))[0]!
    const delivery = (await ops.status(owner.address, operation)).finalizedDelivery
    const expected =
      settled === 'reverted'
        ? { state: 'reverted', closed: true, minted: false, events: 1, fees: 1, attempts: 1 }
        : { state: 'finalized', closed: true, op: 'finalized', minted: true, events: 4, fees: 1 }
    const seen = Object.fromEntries(Object.keys(expected).map((k) => [k, end[k]]))

    if (JSON.stringify(seen) !== JSON.stringify(expected) || (settled === 'reverted') !== !delivery)
      fail('storedHash', `${JSON.stringify(end)}, delivery ${!!delivery}`)

    if (signs() !== signed) fail('held', `${signs() - signed} signatures after the settlement`)

    // ------------------------------------------------------------ the retry after a revert
    // The revert minted nothing: once the lane heals, the deposit signs one new attempt after
    // its delay, at the next nonce, and that attempt's mint settles once.
    let retried = false

    if (settled === 'reverted') {
      healed = true
      skew = 0
      stop = false
      running = workers()
      const before = sent.length

      for (let t = 0; t < 300 && sent.length === before; t += 5) await sleep(5_000)

      stop = true
      await Promise.all(running)
      const open = await rows(
        w.db,
        'SELECT network_hash FROM signed_attempts WHERE operation_id=$1 AND closed_at IS NULL',
        [operation],
      )

      if (signs() !== signed + 1 || open.length !== 1)
        fail('retry', `${signs() - signed} new signatures, ${open.length} open attempts`)
      else {
        chain.head = 8n
        chain.put(
          receipt(
            8n,
            0,
            open[0]!.network_hash as Hex,
            [
              events.mint(owner.address, units),
              events.memo(owner.address, reference, units),
              events.minted(reference, owner.address, units),
              fee,
            ],
            0,
            fields,
          ),
        )
        await sleep(61_000)
        await Promise.all([w.sim.spawn('retry-poller', () => refused(poll)), pages()])
        const [done] = await rows(
          w.db,
          `SELECT o.state,f.minted_event_id IS NOT NULL AS minted,
          (SELECT count(*)::int FROM signed_attempts a WHERE a.operation_id=o.id) AS attempts,
          (SELECT count(*)::int FROM finalized_events e WHERE e.operation_id=o.id
            AND e.event_type='mint') AS mints
          FROM operations o JOIN funded_obligations f ON f.operation_id=o.id WHERE o.id=$1`,
          [operation],
        )
        const want = { state: 'finalized', minted: true, attempts: 2, mints: 1 }
        retried = JSON.stringify(done) === JSON.stringify(want)

        if (!retried) fail('retry', JSON.stringify(done))
      }
    }

    // ------------------------------------------------------------ the wallet, offline
    balance = settled === 'minted' || retried ? units : 0n
    const online = await request('/api/wallet', owner)
    offline = true

    for (let i = 0; i < 1 + rng.int(2); i++) {
      const read = await request('/api/wallet', owner)

      const [was, is] = [online, read].map((a) => JSON.stringify(a.body.finalized))

      if (JSON.stringify(read) !== JSON.stringify(online)) fail('wallet', `${is} after ${was}`)
    }

    if (online.status !== 200 || online.body.finalized?.balanceUnits !== String(balance))
      fail('wallet', `the online read: ${online.status} ${JSON.stringify(online.body.finalized)}`)
  })
}

function shuffle<T>(items: readonly T[], r: Random): T[] {
  const out = [...items]

  for (let i = out.length - 1; i > 0; i--) {
    const j = r.int(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }

  return out
}
