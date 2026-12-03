// The scanner settling a finalized mint, on real PostgreSQL (S8a-1; the scanner behaviours of
// integration/finality.database.test.ts). A deposit is funded through the real payments code
// (createOperations) and bound to an issuer attempt; the scanner (server/workers/reconcile.ts)
// settles it through the outbox's reconcile (server/storage/outbox.ts) when it indexes the
// attempt's finalized receipt, block 7 of a seeded chain (world.ts). Two scenarios:
//
//   - race: two scanners that read the same prior cursor (both have asked for the page's logs
//     before either may go on) race the outbox's `finish` of the same attempt under a send lease.
//     Postings pause at seeded points inside their transactions. Every actor succeeds, exactly
//     one page commits, and there is exactly one set of rows (one attempt, one delivery, four
//     finalized events, one token activity row, one activity cursor, no partial page) with the
//     operation finalized.
//   - recovery: the attempt has stalled. A page interrupted after posting but before COMMIT
//     (`beforeCursorCommit`) leaves no event, delivery, cursor or token activity; a receipt
//     missing the controller's mint is refused ("Missing matched controller mint") without a
//     cursor; a receipt missing only the validator fee indexes the token activity without
//     settling, releasing the nonce or linking events to the operation. Then the receipt is
//     rediscovered with its logs in another seeded order, from a fresh cursor, by the stalled
//     poll and one or two scanners racing: it settles exactly once, and the wallet shows it.
// One or two scanners run each step of the recovery, from fresh instances (restarts).
import { keccak256, toHex, type Hex } from 'viem'
import { Addresses } from 'viem/tempo'
import { walletDTO } from '../../server/main/projections.ts'
import type { Hooks, Receipt } from '../../server/main/ports.ts'
import { createOperations, type Operation } from '../../server/payments/operations.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { scanner } from '../../server/workers/reconcile.ts'
import {
  blockHash,
  events,
  p,
  racing,
  receipt,
  rows,
  ScanChain,
  simulate,
  type Outcome,
  type World,
  type WorldOptions,
} from './world.ts'
import type { Cluster } from '../storage.ts'
import { feeUnits } from '../../shared/units.ts'

export const owner = toHex(0xabcd, { size: 20 })

/** The owner's funded deposit of 10.00, through the real payments code. */
async function fund(w: World, key: string) {
  await rows(w.db, 'INSERT INTO credentials VALUES($1,$2,$3,$4,0)', [
    owner,
    '0x' + 'aa'.repeat(64),
    'example.test',
    owner,
  ])
  const deposit = { amount: '10.00', alias: 'fake:checking' }
  return (await payments(w).create(owner, 'deposit', key, deposit)) as Operation
}

export function payments(w: World) {
  return createOperations({
    runtime: w.runtime,
    db: w.db,
    ...p,
    sponsorWallet: p.sponsor,
    reviewRoute: async (terms) => ({
      requestedAddress: terms.requestedAddress,
      resolvedReceiver: terms.requestedAddress,
      expectedDisposition: 'delivered',
      blockHash: blockHash(6n),
    }),
    relay: {
      async prepare() {
        throw new Error('unexpected relay')
      },
    },
  })
}

/** An issuer attempt bound to `op`, as issuance's bind leaves it, in `state`. */
async function bind(w: World, op: Operation, state: 'submitted' | 'stalled') {
  const id = w.runtime.entropy.uuid()
  const bytes = toHex(w.runtime.entropy.bytes(97))
  const hash = keccak256(bytes)
  await w.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,signed_bytes,
      network_hash,expires_at,state) VALUES($1,$2,$3,$4,$5,0,decode($6,'hex'),$7,
      now()+interval '240 seconds',$8)`,
      [id, op.id, p.chainId, p.issuer, String(p.nonceKey), bytes.slice(2), hash, state],
    )
    await tx.query('INSERT INTO issuance_attempts VALUES ($1,$2,$3,$4,$5)', [
      id,
      op.id,
      p.issuer,
      p.feeToken,
      '1000',
    ])
    await tx.query(`UPDATE mint_jobs SET state='bound' WHERE operation_id=$1`, [op.id])
    await tx.query('UPDATE operations SET state=$2 WHERE id=$1', [
      op.id,
      state === 'stalled' ? 'unknown' : state,
    ])
  })
  return { id, hash }
}

/** The finalized receipt of the attempt: Mint, memo transfer, Minted and the issuer's fee. */
function minted(hash: Hex, op: Operation): Receipt {
  const units = BigInt(op.units)
  return receipt(
    7n,
    0,
    hash,
    [
      events.mint(owner, units),
      events.memo(owner, op.reference as Hex, units),
      events.minted(op.reference as Hex, owner, units),
      events.transfer(p.issuer, Addresses.feeManager, 1n, p.feeToken),
    ],
    0,
    { feePayer: p.issuer, feeToken: p.feeToken },
  )
}

const count = async (w: World, sql: string, args: unknown[] = []) =>
  (await rows(w.db, `SELECT count(*)::int AS n FROM (${sql}) q`, args))[0]!.n as number

/** Pauses a posting inside its transaction for a seeded virtual time (slow I/O). */
function slowPostings(w: World, name: string): Hooks {
  const rng = w.sim.random.workload.fork(name)
  return {
    afterFinalityBeforeSettlement: async () => {
      const ms = rng.pick([0, 0, 1, 5, 50])

      if (ms) await w.runtime.scheduler.sleep(ms)
    },
  }
}

export const raceProperties = {
  actors: 'every racing actor succeeds',
  once: 'exactly one page commits',
  rows: 'exactly one set of rows, the operation finalized',
} as const

export async function runRace(cluster: Cluster, seed: bigint, options: WorldOptions = {}) {
  return simulate(cluster, seed, options, async (w) => {
    const rng = w.sim.random.workload.fork('race')
    const op = await fund(w, 'race-deposit')
    const { id, hash } = await bind(w, op, 'submitted')
    const chain = new ScanChain(w.sim, 7n)
    chain.put(minted(hash, op))
    const base = chain.source()
    const relay = outbox(w.db, p, base, slowPostings(w, 'postings'), () => w.runtime.entropy.uuid())
    const lease = await relay.store.claim(id, 10)
    const evidence = await relay.finalized({
      chainId: p.chainId,
      hash,
      operationId: op.id,
      generation: 1,
    })

    if (!lease || !evidence) {
      w.violate(raceProperties.actors, `lease ${!!lease}, evidence ${!!evidence}`)
      return
    }

    // Both scanners must have read the same prior cursor before either can commit.
    let release!: () => void
    const barrier = new Promise<void>((resolve) => (release = resolve))
    let arrivals = 0
    const source = {
      ...base,
      logs: async (first: bigint, last: bigint) => {
        if (++arrivals === 2) release()

        await barrier
        return base.logs(first, last)
      },
    }
    const committed: boolean[] = []
    const page = (name: string) =>
      w.actor(name, raceProperties.actors, async () => {
        const scan = scanner(w.mutant?.port?.(w.db) ?? w.db, p, source, relay.reconcile)
        committed.push(await scan())
      })
    const finish = w.actor('finish', raceProperties.actors, async () => {
      await barrier
      const delay = rng.pick([0, 1, 2, 10])

      if (delay) await w.runtime.scheduler.sleep(delay)

      await relay.store.finish(lease, { state: 'terminal', evidence, releaseUnits: feeUnits(0n) })
    })
    await Promise.all([page('scanner1'), page('scanner2'), finish])

    if (committed.filter(Boolean).length !== 1)
      w.violate(raceProperties.once, `pages committed: ${committed.join(',')}`)

    const counts = {
      attempts: await count(w, 'SELECT FROM signed_attempts'),
      deliveries: await count(w, 'SELECT FROM finalized_deliveries'),
      events: await count(w, 'SELECT FROM finalized_events'),
      activity: await count(w, 'SELECT FROM token_activity'),
      cursors: await count(w, `SELECT FROM scan_cursors WHERE stream='activity'`),
      partial: await count(w, 'SELECT FROM scan_partial'),
      state: (await rows(w.db, 'SELECT state FROM operations WHERE id=$1', [op.id]))[0]!.state,
    }
    const expected = {
      attempts: 1,
      deliveries: 1,
      events: 4,
      activity: 1,
      cursors: 1,
      partial: 0,
      state: 'finalized',
    }

    if (JSON.stringify(counts) !== JSON.stringify(expected))
      w.violate(raceProperties.rows, JSON.stringify(counts))
  })
}

export const recoveryProperties = {
  interrupted: 'an interrupted page rolls back',
  missingMint: 'a receipt missing the controller mint is refused',
  missingFee: 'a receipt missing only the fee indexes without settling',
  reordered: 'a reordered rediscovery settles once',
} as const

/** A seeded order of `logs` other than the given one. */
function shuffled<T>(logs: readonly T[], rng: World['sim']['random']['workload']): T[] {
  const out = [...logs]

  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }

  return out.every((l, i) => l === logs[i]) ? out.reverse() : out
}

export async function runRecovery(
  cluster: Cluster,
  seed: bigint,
  options: WorldOptions = {},
): Promise<Outcome> {
  return simulate(cluster, seed, options, async (w) => {
    const rng = w.sim.random.workload.fork('recovery')
    const op = await fund(w, 'stalled-deposit')
    const { hash } = await bind(w, op, 'stalled')
    const chain = new ScanChain(w.sim, 7n)
    const good = minted(hash, op)
    const source = chain.source()
    const relay = outbox(w.db, p, source, slowPostings(w, 'postings'), () =>
      w.runtime.entropy.uuid(),
    )

    const pages = (hooks: Hooks = {}) =>
      racing(w, rng, () =>
        scanner(w.mutant?.port?.(w.db) ?? w.db, p, source, relay.reconcile, hooks),
      )

    // Throw after the posting, before COMMIT: scanner, obligation, fee and state roll back.
    chain.put(good)
    const interrupted = await pages({
      beforeCursorCommit: async () => {
        throw new Error('interrupt before commit')
      },
    })

    if (interrupted.some((e) => e !== 'interrupt before commit'))
      w.violate(recoveryProperties.interrupted, `refused with ${interrupted.join(',')}`)

    const tables = ['finalized_events', 'finalized_deliveries', 'scan_cursors', 'token_activity']

    for (const table of tables)
      if (await count(w, `SELECT FROM ${table}`))
        w.violate(recoveryProperties.interrupted, `${table} kept rows`)

    // A missing token mint may not be hidden by a missing fee: activity is not yet complete.
    chain.put({ ...good, logs: good.logs.slice(1, -1) })

    for (const error of await pages())
      if (!error || !/Missing matched controller mint/.test(error))
        w.violate(recoveryProperties.missingMint, `refused with ${error}`)

    if (await count(w, 'SELECT FROM scan_cursors'))
      w.violate(recoveryProperties.missingMint, 'a cursor was written')

    // Only the validator fee is missing: index the token activity without settling, releasing
    // the nonce, or letting an unmatched controller row collide with recovery.
    chain.put({ ...good, logs: good.logs.slice(0, -1) })

    for (const error of await pages())
      if (error) w.violate(recoveryProperties.missingFee, `refused with ${error}`)

    const unsettled = {
      activity: await count(w, 'SELECT FROM token_activity'),
      state: (await rows(w.db, 'SELECT state FROM operations WHERE id=$1', [op.id]))[0]!.state,
      healthy: (await rows(w.db, 'SELECT healthy FROM issuer_health'))[0]!.healthy,
      linked: await count(w, 'SELECT FROM finalized_events WHERE operation_id IS NOT NULL'),
      unlinked: await count(w, 'SELECT FROM finalized_events WHERE operation_id IS NULL'),
      settlement: await count(w, `SELECT FROM scan_cursors WHERE stream='settlement'`),
      open: await count(w, 'SELECT FROM signed_attempts WHERE closed_at IS NULL'),
    }
    const expected = {
      activity: 1,
      state: 'unknown',
      healthy: false,
      linked: 0,
      unlinked: 2,
      settlement: 0,
      open: 1,
    }

    if (JSON.stringify(unsettled) !== JSON.stringify(expected))
      w.violate(recoveryProperties.missingFee, JSON.stringify(unsettled))

    // Restart and rediscover in another log order, from a fresh cursor: the stalled poll and
    // the scanners race; no broadcaster lease is needed to recover.
    chain.put(good)
    chain.order = (logs) => shuffled(logs, rng)
    await rows(w.db, 'UPDATE signed_attempts SET next_run_at=now()')
    await rows(w.db, `DELETE FROM scan_cursors WHERE stream='activity'`)
    const poll = w.actor('poller', recoveryProperties.reordered, () => relay.pollStalled())

    for (const error of await pages())
      if (error) w.violate(recoveryProperties.reordered, `refused with ${error}`)

    await poll

    // The scanner certifies the settlement cut once the gap is settled: a rescan from scratch.
    await rows(w.db, `DELETE FROM scan_cursors WHERE stream='activity'`)

    for (const error of await pages())
      if (error) w.violate(recoveryProperties.reordered, `rescan refused with ${error}`)

    const settled = {
      state: (await rows(w.db, 'SELECT state FROM operations WHERE id=$1', [op.id]))[0]!.state,
      events: await count(w, 'SELECT FROM finalized_events'),
      deliveries: await count(w, 'SELECT FROM finalized_deliveries'),
      minted: await count(w, 'SELECT FROM funded_obligations WHERE minted_event_id IS NOT NULL'),
      attempts: await count(w, `SELECT FROM signed_attempts WHERE state='finalized'`),
      cursors: await count(w, 'SELECT FROM scan_cursors'),
      settlement: await count(w, `SELECT FROM scan_cursors WHERE stream='settlement'`),
      credits: await count(w, 'SELECT FROM bank_movements'),
    }
    const final = {
      state: 'finalized',
      events: 4,
      deliveries: 1,
      minted: 1,
      attempts: 1,
      cursors: 3,
      settlement: 1,
      credits: 1,
    }

    if (JSON.stringify(settled) !== JSON.stringify(final))
      w.violate(recoveryProperties.reordered, JSON.stringify(settled))

    const wallet = await walletDTO(w.db, p, owner, async () => BigInt(op.units))
    const shown = wallet.finalized

    if (
      shown?.balanceUnits !== op.units ||
      shown.activity[0]?.id !== op.id ||
      wallet.pending.length !== 0
    )
      w.violate(
        recoveryProperties.reordered,
        `wallet ${shown?.balanceUnits}, first ${shown?.activity[0]?.id}, ` +
          `${wallet.pending.length} pending`,
      )

  })
}
