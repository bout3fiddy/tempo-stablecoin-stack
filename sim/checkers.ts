// History checkers (S6; criterion C6). They run after every workload over three
// inputs: the client-visible history (history.ts), the final ledger as the service left it in
// PostgreSQL, and the simulated chain. Each checker states one property of the design
// (design/design.md: the operation lifecycle, the ledger and the reconciliation) and returns
// the violations it finds; an empty list means the property held for this run.
//
//   conservation     fake-USD bank cash equals token supply plus payable obligations (the design's
//                    backing equation); ledger postings balance; supply is mints minus burns;
//                    chain balances match the ledger's wallet projections.
//   exactly-once     one operation per idempotency key, one bank credit per deposit instruction,
//                    at most one mint per funded deposit (to the recipient it names), one burn and
//                    one payout per redemption, one finalized delivery per transfer, and none for
//                    a review its owner withdrew.
//   transitions      every operation's observed states follow the documented state machine.
//   linearizability  the states clients observe for one operation, across polls, retries and
//                    wallet snapshots, fit one sequential order of its transitions: no state
//                    reappears after a later one.
//   report           every backing report's totals match the ledger and the chain at its pin.
//   liveness         after adversity stops, every operation reaches a terminal state within the
//                    stated virtual bound, and the ledger catches up with the chain.
import { parseUnits, type Address, type Hex } from 'viem'
import type { Chronicle, Exchange, Kind, Report } from './history.ts'

export const checkerNames = [
  'conservation',
  'exactly-once',
  'transitions',
  'linearizability',
  'report',
  'liveness',
] as const
export type CheckerName = (typeof checkerNames)[number]

export interface Violation {
  checker: CheckerName
  property: string
  detail: string
}

const unitsPerCent = 10_000n

// ------------------------------------------------------------------------------ inputs

export interface LedgerOperation {
  id: string
  owner: string
  kind: string
  requestKey: string
  state: string
  units: string
  cents: number | null
  alias: string | null
  recipient: string
  reference: Hex
}

/** The service's ledger at the end of the run (read once the simulation has stopped). */
export interface Ledger {
  operations: LedgerOperation[]
  bank: { id: string; operation: string; kind: string; cents: number; delta: number | null }[]
  cashPosition: number
  funded: { operation: string; credit: string; mintBlock: string | null }[]
  payables: {
    operation: string
    cents: number
    burnBlock: string
    receipt: string | null
  }[]
  /** finalized_events at the token emitter: mints and burns, by block. */
  supplyEvents: { type: 'mint' | 'burn'; block: string; units: string }[]
  /** token_activity: every indexed token movement. */
  activity: { block: string; sender: string; recipient: string; units: string }[]
  /** Finalized delivery attempts (signed_attempts closed as finalized) per operation. */
  finalizedAttempts: { operation: string; count: number }[]
  /** Every signed attempt of a transfer or redemption, in its state. */
  paymentAttempts: { operation: string; state: string }[]
  /**
   * Every issuer (mint) attempt: its network hash, its state, and whether it was retired with a
   * recorded absence proof (issuer_absences), after which issuance signed again for the deposit.
   */
  issuerAttempts: { operation: string; hash: string; state: string; proven: boolean }[]
  /** The contiguous activity scan cursor. */
  cursor: { block: string; hash: string } | null
}

/** Read-only view of the simulated chain (inspection, no RPC). */
export interface ChainView {
  latest(): bigint
  hash(block: bigint): Hex | undefined
  supply(block?: bigint): bigint
  balance(owner: Address, block?: bigint): bigint
  /** Every token balance at `block` (latest by default). */
  balances(block?: bigint): Map<string, bigint>
}

export interface CheckInput {
  history: Chronicle
  ledger: Ledger
  chain: ChainView
  deployment: { sponsor: Address; treasury: Address }
  /** Liveness bound after the `heal` mark, in virtual milliseconds. */
  boundMs: number
  /** System accounts whose token balance moves without a ledger activity row (fee manager). */
  system?: readonly Address[]
}

// ------------------------------------------------------------------------------ state machine

/**
 * The client-visible operation states and their one-step transitions (the API maps the ledger's
 * `signed` to `queued` and a redemption's `settled` to `finalized`). `unknown` is ambiguous
 * submission or review evidence and resolves both ways with `submitted`. One more edge,
 * `unknown` → `funded`, is a deposit's retirement and is allowed once per recorded absence proof
 * (`returnsToFunded`).
 */
export const transitions: Readonly<Record<string, readonly string[]>> = {
  funded: ['queued', 'unknown'],
  prepared: ['queued', 'unknown', 'expired'],
  queued: ['submitted', 'unknown', 'burned', 'finalized', 'failed', 'expired'],
  submitted: ['unknown', 'burned', 'finalized', 'failed', 'expired'],
  unknown: ['submitted', 'burned', 'finalized', 'failed', 'expired'],
  burned: ['finalized'],
  finalized: [],
  failed: [],
  expired: [],
}
const initial: Record<string, string> = {
  deposit: 'funded',
  corporate_deposit: 'funded',
  transfer: 'prepared',
  redemption: 'prepared',
}
const allowed: Record<string, ReadonlySet<string>> = {
  deposit: new Set(['funded', 'queued', 'submitted', 'unknown', 'finalized']),
  corporate_deposit: new Set(['funded', 'queued', 'submitted', 'unknown', 'finalized']),
  transfer: new Set([
    'prepared',
    'queued',
    'submitted',
    'unknown',
    'finalized',
    'failed',
    'expired',
  ]),
  redemption: new Set([
    'prepared',
    'queued',
    'submitted',
    'unknown',
    'burned',
    'finalized',
    'failed',
    'expired',
  ]),
}
const terminal = new Set(['finalized', 'failed', 'expired'])
/** Position along every path through the machine; `submitted` and `unknown` share one. */
const rank: Record<string, number> = {
  funded: 0,
  prepared: 0,
  queued: 1,
  submitted: 2,
  unknown: 2,
  burned: 3,
  finalized: 4,
  failed: 4,
  expired: 4,
}

/**
 * The fewest returns to `funded` that explain one operation's observations. A deposit whose mint
 * attempt stalled and was proven absent past its validity (issuer_absences) is retired: the
 * ledger moves it from `unknown` back to `funded`, and issuance signs again for the same
 * reference. Along any chain of observations in real-time order (one returned before the next
 * was sent), each step to an earlier state needs such a return in between; a step back from a
 * terminal state has none (Infinity). `seen` includes the final ledger state, observed last.
 */
function returnsToFunded(seen: readonly Seen[]): number {
  const order = [...seen].sort((a, b) => a.sent - b.sent)
  const epoch = new Map<Seen, number>()
  let most = 0

  for (const b of order) {
    let e = 0

    for (const a of order) {
      if (a.received >= b.sent) continue

      const back = rank[b.state]! < rank[a.state]!

      if (back && terminal.has(a.state)) return Infinity

      e = Math.max(e, epoch.get(a)! + (back ? 1 : 0))
    }

    epoch.set(b, e)
    most = Math.max(most, e)
  }

  return most
}

/**
 * Retired issuer attempts per deposit: each allows one return to `funded`. An attempt is retired
 * by an absence proof, or by its own finalized revert (nothing minted, the reference unconsumed:
 * server/storage/receipts.ts signs the deposit again).
 */
function proofsByOperation(ledger: Ledger) {
  const proofs = new Map<string, number>()

  for (const a of ledger.issuerAttempts ?? [])
    if (a.proven || a.state === 'reverted')
      proofs.set(a.operation, (proofs.get(a.operation) ?? 0) + 1)

  return proofs
}

/** The final ledger state as one more observation, after every client's. */
const finalObservation = (op: LedgerOperation): Seen => ({
  state: publicState(op.kind, op.state),
  sent: Number.MAX_SAFE_INTEGER,
  received: Number.MAX_SAFE_INTEGER,
  t: Number.MAX_SAFE_INTEGER,
  actor: 'ledger',
  n: -1,
})

const minted = new Set(['deposit', 'corporate_deposit'])

function reachable(from: string, to: string): boolean {
  const seen = new Set([from])
  const queue = [from]

  while (queue.length) {
    const s = queue.shift()!

    for (const next of transitions[s] ?? []) {
      if (next === to) return true

      if (!seen.has(next)) {
        seen.add(next)
        queue.push(next)
      }
    }
  }

  return false
}

/** The API's view of a ledger state. */
export function publicState(kind: string, state: string) {
  return state === 'signed' ? 'queued' : state === 'settled' ? 'finalized' : state
}

// ------------------------------------------------------------------------------ helpers

const createPath: Record<string, Kind> = {
  '/api/deposits': 'deposit',
  '/api/transfers': 'transfer',
  '/api/redemptions': 'redemption',
}
const ok = (e: Exchange) => e.outcome === 'response' && e.status! >= 200 && e.status! < 300
const big = (v: string | number | null | undefined) => BigInt(v ?? 0)
const lower = (a: string) => a.toLowerCase()

interface Seen {
  state: string
  sent: number
  received: number
  t: number
  actor: string
  n: number
}

/** Every client observation of every operation, by operation ID. */
function observations(history: Chronicle) {
  const byOp = new Map<string, Seen[]>()

  for (const e of history.exchanges) {
    if (!ok(e)) continue

    for (const o of e.ops) {
      const list = byOp.get(o.id) ?? []
      list.push({
        state: o.state,
        sent: e.sent.seq,
        received: e.received!.seq,
        t: e.received!.t,
        actor: e.actor,
        n: e.n,
      })
      byOp.set(o.id, list)
    }
  }

  return byOp
}

class Findings {
  readonly list: Violation[] = []
  constructor(readonly checker: CheckerName) {}
  fail(property: string, detail: string) {
    this.list.push({ checker: this.checker, property, detail })
  }
}

// ------------------------------------------------------------------------------ conservation

function conservation({ history, ledger, chain, system = [] }: CheckInput) {
  const f = new Findings('conservation')
  const ops = new Map(ledger.operations.map((o) => [o.id, o]))

  // Ledger postings balance: every bank movement has its one cash leg, signed by its kind, and
  // the cash control account is the sum of the legs.
  let cash = 0

  for (const b of ledger.bank) {
    const expected = b.kind === 'redemption' ? -b.cents : b.cents

    if (b.delta !== expected)
      f.fail('postings balance', `bank ${b.id} (${b.kind} ${b.cents}) has cash leg ${b.delta}`)

    cash += b.delta ?? 0
    const op = ops.get(b.operation)

    if (!op || op.kind !== b.kind || op.cents !== b.cents)
      f.fail('postings balance', `bank ${b.id} does not match operation ${b.operation}`)
  }

  if (cash !== ledger.cashPosition)
    f.fail('postings balance', `cash legs sum to ${cash}, cash position is ${ledger.cashPosition}`)

  const latest = chain.latest()
  let held = 0n

  for (const units of chain.balances(latest).values()) held += units

  if (held !== chain.supply(latest))
    f.fail('balances sum to supply', `balances ${held} != supply ${chain.supply(latest)}`)

  // Supply is mints minus burns, on the chain and in the ledger.
  let net = 0n

  for (const e of history.chain) {
    if (e.status !== 'success' || e.emitter !== 'token') continue

    if (e.type === 'Mint') net += big(e.units)

    if (e.type === 'Burn') net -= big(e.units)
  }

  if (net !== chain.supply(latest))
    f.fail('supply is mints minus burns', `chain events net ${net}, supply ${chain.supply(latest)}`)

  if (!ledger.cursor) {
    f.fail('backing equation', 'the ledger never indexed a block')
    return f.list
  }

  const pin = BigInt(ledger.cursor.block)
  let indexed = 0n

  for (const e of ledger.supplyEvents)
    if (BigInt(e.block) <= pin) indexed += e.type === 'mint' ? big(e.units) : -big(e.units)

  if (indexed !== chain.supply(pin))
    f.fail(
      'supply is mints minus burns',
      `ledger mints minus burns to block ${pin} = ${indexed}, chain supply ${chain.supply(pin)}`,
    )

  // The backing equation at the ledger's pin: cash credits less payouts (with debits for burns
  // after the pin added back) = funded and unminted + supply + finalized burns not yet paid.
  const payables = new Map(ledger.payables.map((p) => [p.operation, p]))
  let funded = 0n
  let unpaid = 0n
  let laterDebits = 0n

  for (const o of ledger.funded) {
    if (o.mintBlock === null || BigInt(o.mintBlock) > pin)
      funded += big(ops.get(o.operation)?.cents)
  }

  for (const p of ledger.payables) {
    const paid = ledger.bank.some((b) => b.operation === p.operation && b.kind === 'redemption')

    if (BigInt(p.burnBlock) <= pin && !paid) unpaid += big(p.cents)
  }

  for (const b of ledger.bank) {
    if (b.kind !== 'redemption') continue

    const p = payables.get(b.operation)

    if (!p || BigInt(p.burnBlock) > pin) laterDebits += big(b.cents)
  }

  const left = (big(cash) + laterDebits) * unitsPerCent
  const right = (funded + unpaid) * unitsPerCent + chain.supply(pin)

  if (left !== right)
    f.fail(
      'backing equation',
      `at block ${pin}: (cash ${cash} + later debits ${laterDebits}) x 10^4 = ${left}, but ` +
        `(funded ${funded} + unpaid ${unpaid}) x 10^4 + supply ${chain.supply(pin)} = ${right}`,
    )

  // Chain balances match the ledger's wallet projections (indexed token activity) at the pin.
  const projected = new Map<string, bigint>()

  for (const a of ledger.activity) {
    if (BigInt(a.block) > pin) continue

    projected.set(a.sender, (projected.get(a.sender) ?? 0n) - big(a.units))
    projected.set(a.recipient, (projected.get(a.recipient) ?? 0n) + big(a.units))
  }

  const ignore = new Set(['0x0000000000000000000000000000000000000000', ...system.map(lower)])
  const wallets = new Set([
    ...projected.keys(),
    ...Object.values(history.wallets).map(lower),
    ...[...chain.balances(pin).keys()].map(lower),
  ])

  for (const w of wallets) {
    if (ignore.has(w)) continue

    const onChain = chain.balance(w as Address, pin)
    const inLedger = projected.get(w) ?? 0n

    if (onChain !== inLedger)
      f.fail(
        'chain balances match ledger projections',
        `${w} at block ${pin}: chain ${onChain}, ledger ${inLedger}`,
      )
  }

  // And every wallet balance a client was shown is the chain's balance at the block it names.
  for (const e of history.exchanges) {
    if (!ok(e) || !e.wallet) continue

    const owner = history.wallets[e.actor]

    if (!owner) continue

    const onChain = chain.balance(owner, BigInt(e.wallet.block))

    if (onChain !== big(e.wallet.units))
      f.fail(
        'chain balances match ledger projections',
        `request ${e.n}: ${e.actor} shown ${e.wallet.units} at block ${e.wallet.block}, ` +
          `chain has ${onChain}`,
      )
  }

  return f.list
}

// ------------------------------------------------------------------------------ exactly once

function exactlyOnce({ history, ledger }: CheckInput) {
  const f = new Findings('exactly-once')
  const ops = new Map(ledger.operations.map((o) => [o.id, o]))
  const actorOf = new Map(Object.entries(history.wallets).map(([a, w]) => [lower(w), a]))

  // One operation per idempotency key: every acknowledged create under one key names one ID.
  const byKey = new Map<string, Set<string>>()

  for (const e of history.exchanges) {
    const kind = createPath[e.path]

    if (!kind || e.method !== 'POST' || !e.key || !ok(e)) continue

    const id = e.ops[0]?.id

    if (!id) continue

    const k = `${e.actor}|${kind}|${e.key}`
    const ids = byKey.get(k) ?? new Set()
    ids.add(id)
    byKey.set(k, ids)
  }

  for (const [k, ids] of byKey)
    if (ids.size > 1)
      f.fail(
        'one operation per idempotency key',
        `${k.split('|').slice(0, 2).join(' ')} key ${k.split('|')[2]} acknowledged as ` +
          `${ids.size} operations: ${[...ids].join(', ')}`,
      )

  // Every user operation in the ledger traces to one client instruction with its terms.
  const sent = new Map(history.instructions.map((i) => [`${i.actor}|${i.kind}|${i.key}`, i]))

  for (const o of ledger.operations) {
    const actor = actorOf.get(lower(o.owner))

    if (!actor || o.kind === 'corporate_deposit') continue

    const i = sent.get(`${actor}|${o.kind}|${o.requestKey}`)

    if (!i) {
      f.fail(
        'every operation traces to one instruction',
        `${o.kind} ${o.id} of ${actor} is stored under key ${o.requestKey}, which ${actor} ` +
          'never sent',
      )
      continue
    }

    const units = parseUnits(i.terms.amount, 6)
    const same =
      big(o.units) === units &&
      (o.kind === 'transfer'
        ? lower(o.recipient) === lower(i.terms.recipient ?? '')
        : o.alias === i.terms.alias)

    if (!same)
      f.fail(
        'every operation traces to one instruction',
        `${o.kind} ${o.id} differs from instruction ${i.id}`,
      )
  }

  // One bank credit per deposit instruction (owner + key), including unacknowledged retries.
  const credits = new Map<string, number>()

  for (const b of ledger.bank) {
    if (b.kind === 'deposit') credits.set(b.operation, (credits.get(b.operation) ?? 0) + 1)
  }

  const depositGroups = new Map<string, Set<string>>()

  for (const o of ledger.operations) {
    if (o.kind !== 'deposit') continue

    const gk = `${lower(o.owner)}|${o.requestKey}`
    const ids = depositGroups.get(gk) ?? new Set<string>()
    ids.add(o.id)
    depositGroups.set(gk, ids)
  }

  for (const [k, ids] of byKey) {
    if (!k.includes('|deposit|')) continue

    const [actor, , reqKey] = k.split('|')
    const owner = lower(history.wallets[actor!] ?? actor!)
    const gk = `${owner}|${reqKey}`
    const group = depositGroups.get(gk) ?? new Set<string>()

    for (const id of ids) group.add(id)

    depositGroups.set(gk, group)
  }

  for (const [gk, keyed] of depositGroups) {
    const n = [...keyed].reduce((sum, id) => sum + (credits.get(id) ?? 0), 0)

    if (n > 1) {
      const [owner, reqKey] = gk.split('|')
      f.fail('one bank credit per deposit instruction', `${owner} key ${reqKey}: ${n} bank credits`)
    }
  }

  // At most one mint per funded deposit, crediting the recipient the operation names; every mint
  // on the chain belongs to a funded deposit.
  const minted = new Map<string, typeof history.chain>()
  const redeemed = new Map<string, typeof history.chain>()

  for (const e of history.chain) {
    if (e.status !== 'success' || !e.ref) continue

    const into = e.type === 'Minted' ? minted : e.type === 'Redeemed' ? redeemed : undefined
    into?.set(e.ref, [...(into.get(e.ref) ?? []), e])
  }

  const byRef = new Map<string, LedgerOperation>(ledger.operations.map((o) => [o.reference, o]))
  const fundedOps = new Set(ledger.funded.map((o) => o.operation))

  for (const [ref, events] of minted) {
    const op = byRef.get(ref)

    if (!op || !fundedOps.has(op.id)) {
      f.fail('one mint per funded deposit', `mint ${events[0]!.tx} names no funded deposit`)
      continue
    }

    if (events.length > 1)
      f.fail('one mint per funded deposit', `${op.kind} ${op.id} minted ${events.length} times`)

    for (const e of events) {
      if (lower(e.to ?? '') !== lower(op.recipient) || big(e.units) !== big(op.units))
        f.fail(
          'one mint per funded deposit',
          `${op.kind} ${op.id} names ${op.recipient} for ${op.units}, but mint ${e.tx} ` +
            `credited ${e.to} with ${e.units}`,
        )

      const mint = history.chain.filter(
        (m) => m.tx === e.tx && m.type === 'Mint' && m.status === 'success',
      )

      if (mint.length !== 1 || lower(mint[0]!.to!) !== lower(e.to!) || mint[0]!.units !== e.units)
        f.fail('one mint per funded deposit', `mint ${e.tx}: token Mint differs from Minted`)
    }
  }

  // One burn per redemption, from its owner, of its units.
  for (const [ref, events] of redeemed) {
    const op = byRef.get(ref)

    if (!op || op.kind !== 'redemption') {
      f.fail('one burn per redemption', `redeem ${events[0]!.tx} names no redemption`)
      continue
    }

    if (events.length > 1)
      f.fail('one burn per redemption', `redemption ${op.id} burned ${events.length} times`)

    for (const e of events) {
      const burns = history.chain.filter(
        (b) => b.tx === e.tx && b.type === 'Burn' && b.status === 'success',
      )

      if (
        lower(e.from ?? '') !== lower(op.owner) ||
        big(e.units) !== big(op.units) ||
        burns.length !== 1 ||
        burns[0]!.units !== e.units
      )
        f.fail(
          'one burn per redemption',
          `redemption ${op.id} of ${op.units} by ${op.owner}: redeem ${e.tx} by ${e.from} ` +
            `of ${e.units} with ${burns.length} burn(s)`,
        )
    }
  }

  // One payout per redemption, and only for a redemption whose burn is on the chain.
  const payouts = new Map<string, number>()

  for (const b of ledger.bank) {
    if (b.kind !== 'redemption') continue

    payouts.set(b.operation, (payouts.get(b.operation) ?? 0) + 1)
    const op = ops.get(b.operation)

    if (!op || !redeemed.has(op.reference))
      f.fail('one payout per redemption', `payout ${b.id} for ${b.operation} without a burn`)
    else if (op.cents !== b.cents)
      f.fail('one payout per redemption', `payout ${b.id}: ${b.cents} cents for ${op.cents}`)
  }

  for (const [op, n] of payouts)
    if (n > 1) f.fail('one payout per redemption', `redemption ${op} paid ${n} times`)

  // One finalized delivery per transfer or redemption.
  for (const a of ledger.finalizedAttempts)
    if (a.count > 1)
      f.fail('one delivery per operation', `${a.operation} finalized ${a.count} attempts`)

  // A withdrawn review moves nothing: the ledger keeps it expired, and none of its attempts is
  // open or delivered. (A withdrawal answers `expired` too for a review whose signed attempt
  // expired unsent; one that a signature overtook is refused.)
  for (const e of history.exchanges) {
    if (e.method !== 'POST' || !e.opId || !e.path.endsWith('/cancel') || !ok(e)) continue

    const op = ops.get(e.opId)
    const live = ledger.paymentAttempts.filter(
      (a) => a.operation === e.opId && a.state !== 'expired',
    )

    if (op?.state !== 'expired' || e.ops[0]?.state !== 'expired' || live.length)
      f.fail(
        'a withdrawn review moves nothing',
        `${op?.kind} ${e.opId} withdrawn (request ${e.n}, ${e.ops[0]?.state}) ends ${op?.state}` +
          ` with attempts ${live.map((a) => a.state).join(', ') || 'none'} still counting`,
      )
  }

  // One settled mint per deposit, however many attempts it took: every other issuer attempt
  // closed as expired was retired with a recorded absence proof, and none of those is on the
  // chain (a retired attempt that landed would be a second mint, or a nonce it did not own).
  const onChain = new Set(history.chain.map((e) => lower(e.tx)))
  const settled = new Map<string, number>()

  for (const a of ledger.issuerAttempts ?? []) {
    if (a.state === 'finalized') settled.set(a.operation, (settled.get(a.operation) ?? 0) + 1)

    if (a.state === 'expired' && !a.proven)
      f.fail(
        'one settled mint per deposit',
        `issuer attempt ${a.hash} of ${a.operation} expired without an absence proof`,
      )

    if (a.proven && onChain.has(lower(a.hash)))
      f.fail(
        'one settled mint per deposit',
        `issuer attempt ${a.hash} of ${a.operation} was retired, yet it is on the chain`,
      )
  }

  for (const [op, n] of settled)
    if (n > 1) f.fail('one settled mint per deposit', `${op} settled ${n} issuer attempts`)

  return f.list
}

// ------------------------------------------------------------------------------ transitions

function stateMachine({ history, ledger }: CheckInput) {
  const f = new Findings('transitions')
  const ops = new Map(ledger.operations.map((o) => [o.id, o]))
  const proofs = proofsByOperation(ledger)

  for (const [id, seen] of observations(history)) {
    const op = ops.get(id)

    if (!op) {
      f.fail('observed operations exist', `clients saw ${id}, which the ledger does not hold`)
      continue
    }

    const kind = op.kind
    const states = [...new Set(seen.map((s) => s.state))]

    for (const s of states)
      if (!allowed[kind]?.has(s)) f.fail('valid states', `${kind} ${id} observed as ${s}`)

    const path = [initial[kind]!, ...states.sort((a, b) => rank[a]! - rank[b]!)]
    const last = publicState(kind, op.state)
    path.push(last)

    for (let i = 1; i < path.length; i++) {
      const [a, b] = [path[i - 1]!, path[i]!]

      if (a !== b && !reachable(a, b))
        f.fail(
          'valid transitions',
          `${kind} ${id}: no transition from ${a} to ${b} (observed ${states.join(', ')}; ` +
            `ledger ${op.state})`,
        )
    }

    // A deposit back in `funded` after a later state was retired (unknown → funded): only with
    // a recorded absence proof for each return.
    if (minted.has(kind)) {
      const returns = returnsToFunded([...seen, finalObservation(op)])
      const proven = proofs.get(id) ?? 0

      if (returns > proven) {
        const what =
          returns === Infinity ? 'back from a terminal state' : `${returns} return(s) to funded`
        f.fail(
          'valid transitions',
          `${kind} ${id}: ${what} (unknown → funded) with ${proven} recorded absence proof(s)`,
        )
      }
    }
  }

  return f.list
}

// ------------------------------------------------------------------------------ linearizability

function linearizability({ history, ledger }: CheckInput) {
  const f = new Findings('linearizability')
  const ops = new Map(ledger.operations.map((o) => [o.id, o]))
  const proofs = proofsByOperation(ledger)

  for (const [id, seen] of observations(history)) {
    const op = ops.get(id)
    const final = op && publicState(op.kind, op.state)
    const byReceipt = [...seen].sort((a, b) => a.received - b.received)
    const terminals = new Set(seen.filter((s) => terminal.has(s.state)).map((s) => s.state))

    if (final && terminal.has(final)) terminals.add(final)

    if (terminals.size > 1)
      f.fail('one terminal state', `${id} observed terminal in ${[...terminals].join(' and ')}`)

    // A deposit retired with a recorded absence proof starts over from `funded`: at most `proven`
    // sequential rank drops may occur (and never after a terminal state). Without proofs, zero
    // drops are permitted; with proofs, we still check every pair instead of skipping the op.
    const proven = op && minted.has(op.kind) ? (proofs.get(id) ?? 0) : 0
    const timeline = op ? [...seen, finalObservation(op)] : [...seen]
    const ordered = timeline.sort((a, b) => a.received - b.received)

    // Never regress after a terminal state, regardless of absence proofs.
    for (const later of ordered) {
      for (const earlier of ordered) {
        if (earlier.received >= later.sent) break

        if (terminal.has(earlier.state) && rank[later.state]! < rank[earlier.state]!) {
          f.fail(
            'no state reappears after a later one',
            `${id}: ${later.actor} saw ${later.state} after terminal ${earlier.state}`,
          )
          break
        }
      }
    }

    if (proven === 0) {
      for (const later of seen) {
        for (const earlier of byReceipt) {
          if (earlier.received >= later.sent) break

          if (rank[later.state]! < rank[earlier.state]!) {
            f.fail(
              'no state reappears after a later one',
              `${id}: request ${later.n} (${later.actor}) saw ${later.state} after request ` +
                `${earlier.n} had returned ${earlier.state}`,
            )
            break
          }
        }
      }

      if (final) {
        const highest = Math.max(...seen.map((s) => rank[s.state]!))

        if (rank[final]! < highest)
          f.fail(
            'no state reappears after a later one',
            `${id}: the ledger ends in ${op.state} after clients saw rank ${highest}`,
          )
      }
    } else {
      // Longest strictly-decreasing rank chain over happens-before (received < sent):
      // each proven retirement permits at most one rank drop across the whole timeline.
      const drops = Array.from<number>({ length: ordered.length }).fill(0)
      let worst = 0

      for (let i = 0; i < ordered.length; i++) {
        const later = ordered[i]!

        for (let j = 0; j < i; j++) {
          const earlier = ordered[j]!

          if (earlier.received >= later.sent) continue

          if (rank[later.state]! < rank[earlier.state]!) {
            const next = drops[j]! + 1

            if (next > drops[i]!) drops[i] = next
          }
        }

        if (drops[i]! > worst) worst = drops[i]!
      }

      if (worst > proven) {
        f.fail(
          'no state reappears after a later one',
          `${id}: ${worst} sequential rank drop(s) exceeded ${proven} recorded absence proof(s)`,
        )
      }
    }
  }

  return f.list
}

// ------------------------------------------------------------------------------ report

function reports({ history, ledger, chain }: CheckInput) {
  const f = new Findings('report')
  const ops = new Map(ledger.operations.map((o) => [o.id, o]))
  const bankOf = new Map(ledger.bank.map((b) => [`${b.operation}|${b.kind}`, b]))
  const fundedOf = new Map(ledger.funded.map((o) => [o.operation, o]))
  const payableOf = new Map(ledger.payables.map((p) => [p.operation, p]))
  const reportRequests = history.exchanges.filter((e) => e.path === '/api/admin/backing')
  const read = history.exchanges.filter((e) => ok(e) && e.report?.state === 'available')

  if (reportRequests.length > 0 && read.length === 0)
    f.fail('report available', 'backing report was requested but no available report was ever read')

  for (const e of read) {
    const r = e.report as Report & { pin: { number: string; hash: string } }
    const at = `report ${e.n} at block ${r.pin.number}`
    const pin = BigInt(r.pin.number)
    const supply = big(r.supplyUnits)
    const holdings = r.holdings.reduce((n, h) => n + big(h.units), 0n)

    // Its own arithmetic.
    const liabilities = (big(r.fundedCents) + big(r.unpaidCents)) * unitsPerCent + supply
    const difference = (big(r.cashCents) + big(r.postPinDebitCents)) * unitsPerCent - liabilities

    if (big(r.liabilityUnits) !== liabilities || big(r.differenceUnits) !== difference)
      f.fail('report arithmetic', `${at}: liability or difference does not add up`)

    if (big(r.unattributedUnits) !== supply - holdings)
      f.fail('report arithmetic', `${at}: unattributed ${r.unattributedUnits} != supply - holdings`)

    // The backing equation holds and nothing is flagged.
    if (r.differenceUnits !== '0' || r.discrepancies !== '0')
      f.fail(
        'report shows full backing',
        `${at}: difference ${r.differenceUnits}, discrepancies ${r.discrepancies}`,
      )

    // The chain at the pin.
    if (chain.hash(pin) !== r.pin.hash)
      f.fail('report matches the chain', `${at}: pin hash is not the chain's block hash`)

    if (chain.supply(pin) !== supply)
      f.fail('report matches the chain', `${at}: supply ${supply}, chain ${chain.supply(pin)}`)

    for (const h of r.holdings) {
      const units = chain.balance(h.wallet as Address, pin)

      if (units !== big(h.units))
        f.fail('report matches the chain', `${at}: ${h.wallet} holds ${h.units}, chain ${units}`)
    }

    // The ledger at the same snapshot: each source agrees with the final (append-only) ledger,
    // and the totals are the sums over the sources.
    for (const s of r.sources) {
      const op = ops.get(s.id)

      if (!op) {
        f.fail('report matches the ledger', `${at}: source ${s.id} is not in the ledger`)
        continue
      }

      const bank = bankOf.get(`${s.id}|${op.kind}`)

      if (s.bankId !== null && (bank?.id !== s.bankId || String(bank.delta) !== s.deltaCents))
        f.fail('report matches the ledger', `${at}: source ${s.id} bank leg differs`)

      const fund = fundedOf.get(s.id)

      if (s.mintBlock !== null && fund?.mintBlock !== s.mintBlock)
        f.fail('report matches the ledger', `${at}: source ${s.id} mint block differs`)

      const payable = payableOf.get(s.id)

      if (s.burnBlock !== null && payable?.burnBlock !== s.burnBlock)
        f.fail('report matches the ledger', `${at}: source ${s.id} burn block differs`)
    }

    if (!r.truncated.sources) {
      let cash = 0n
      let funded = 0n
      let unpaid = 0n

      for (const s of r.sources) {
        cash += big(s.deltaCents)

        if (s.funded && (s.mintBlock === null || BigInt(s.mintBlock) > pin)) funded += big(s.cents)

        if (s.burnBlock !== null && BigInt(s.burnBlock) <= pin && s.bankId === null)
          unpaid += big(s.cents)
      }

      // Unpaid also counts controller burns no app request matched, which are not sources.
      if (
        cash !== big(r.cashCents) ||
        funded !== big(r.fundedCents) ||
        unpaid + big(r.unclaimedCents) !== big(r.unpaidCents)
      )
        f.fail(
          'report matches the ledger',
          `${at}: sources sum to cash ${cash}, funded ${funded}, unpaid ${unpaid}; totals say ` +
            `${r.cashCents}, ${r.fundedCents}, ${r.unpaidCents}`,
        )

      // Snapshot completeness: every bank movement seen before the report was requested is in it.
      const listed = new Set(r.sources.map((s) => s.bankId))

      for (const b of history.bank)
        if (b.seq < e.sent.seq && !listed.has(b.id))
          f.fail('report matches the ledger', `${at}: bank movement ${b.id} is missing`)
    }
  }

  // The last report, read after everything settled, must exist and show the final ledger's cash.
  const settled = history.marks.find((m) => m.name === 'settled')
  const last = read.at(-1)

  if (settled && reportRequests.length > 0) {
    if (!last || last.sent.seq <= settled.seq) {
      f.fail('report available', 'no available backing report was read after settlement')
    } else {
      const lastEventBlock = history.chain.reduce(
        (m, e) => (BigInt(e.block) > m ? BigInt(e.block) : m),
        0n,
      )

      if (BigInt(last.report!.pin!.number) < lastEventBlock) {
        f.fail(
          'report available',
          `final report pinned at ${last.report!.pin!.number}, before last event block ` +
            `${lastEventBlock}`,
        )
      }

      const cash = ledger.bank.reduce((n, b) => n + (b.delta ?? 0), 0)

      if (big(last.report!.cashCents) !== big(cash))
        f.fail(
          'report matches the ledger',
          `final report cash ${last.report!.cashCents}, ledger ${cash}`,
        )
    }
  }

  return f.list
}

// ------------------------------------------------------------------------------ liveness

function liveness({ history, ledger, chain, boundMs }: CheckInput) {
  const f = new Findings('liveness')
  const heal = history.marks.find((m) => m.name === 'heal')

  if (!heal) {
    f.fail('adversity stops', 'the run never healed (the scripted phase did not finish)')
    return f.list
  }

  const deadline = heal.t + boundMs

  // Every client finished its script and followed its work (the run marks one that did not).
  for (const m of history.marks)
    if (m.name.startsWith('unfinished'))
      f.fail('clients finish', `${m.name.replace('unfinished ', '')} by ${m.t} ms`)

  // Every operation in the ledger ends terminal; a burned redemption ends paid (settled).
  for (const o of ledger.operations) {
    const state = publicState(o.kind, o.state)

    if (!terminal.has(state))
      f.fail('every operation terminates', `${o.kind} ${o.id} ends ${o.state}`)
  }

  // Every operation a client learned of was seen terminal by the bound.
  for (const [id, seen] of observations(history)) {
    const first = seen.filter((s) => terminal.has(s.state)).sort((a, b) => a.t - b.t)[0]

    if (!first) f.fail('terminal within the bound', `${id}: no client saw a terminal state`)
    else if (first.t > deadline)
      f.fail(
        'terminal within the bound',
        `${id}: first seen ${first.state} at ${first.t} ms, bound ${deadline} ms`,
      )
  }

  // The ledger caught up with every token event on the chain.
  const lastEvent = history.chain.reduce((n, e) => (BigInt(e.block) > n ? BigInt(e.block) : n), 0n)

  if (!ledger.cursor || BigInt(ledger.cursor.block) < lastEvent)
    f.fail(
      'the ledger catches up',
      `scan cursor ${ledger.cursor?.block ?? 'none'}, last token event at block ${lastEvent} ` +
        `(chain at ${chain.latest()})`,
    )

  return f.list
}

// ------------------------------------------------------------------------------ all

export const checkers: Record<CheckerName, (input: CheckInput) => Violation[]> = {
  conservation,
  'exactly-once': exactlyOnce,
  transitions: stateMachine,
  linearizability,
  report: reports,
  liveness,
}

/** Runs every checker; a checker that throws is itself a violation. */
export function check(input: CheckInput): Violation[] {
  const out: Violation[] = []

  for (const name of checkerNames) {
    try {
      out.push(...checkers[name](input))
    } catch (error) {
      out.push({ checker: name, property: 'checker ran', detail: String(error) })
    }
  }

  return out
}
