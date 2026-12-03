// Generated ledgers for the history properties (pages.database.test.ts). One case seed draws a
// ledger the indexer and the payment flows could have written: three owners' requests in every
// state, verified deliveries whose transactions carry zero, one or two matching legs (exact log or
// a single leg), shared transactions two requests claim, forwarded and held transfers, reorged
// evidence, a request whose leg is final but not yet proven, many incoming credits (several logs
// per transaction), self transfers, movements of other wallets and another token, movements above
// the pinned block, coarse creation times that tie, and wallets with and without a pinned read.
// Then a change a walk may meet: new open requests and movements, a pin that advances (neither
// may move an existing entry), and status changes and new proofs (which may).
import { zeroAddress, type Address, type Hex } from 'viem'
import type { Sql } from '../../../db/index.ts'
import type { Random } from '../../random.ts'

export const chainId = 42431
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
export const token = addr(0x0a)
export const controller = addr(0x0b)
const otherToken = addr(0x99)
export const owners = { a: addr(0xa1), b: addr(0xb2), c: addr(0xc3) }
const externals = [addr(0xe1), addr(0xe2), addr(0xe3)]
const guard = addr(0x6d)
const master = addr(0x3a)
export const scope = { chainId, token }
/** 2026-01-01T00:00:00Z in microseconds. */
const epochMicros = 1_767_225_600_000_000n

/** A version 4 UUID from the case's stream. */
export function uuid(r: Random) {
  const bytes = r.bytes(16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return [0, 8, 12, 16, 20].map((at, i, cuts) => hex.slice(at, cuts[i + 1])).join('-')
}

const hex32 = (r: Random): Hex => `0x${Buffer.from(r.bytes(32)).toString('hex')}`
const blockHash = (n: bigint): Hex => `0x${(0xb10c00000000n + n).toString(16).padStart(64, '0')}`

export interface OpRow {
  id: string
  owner: Address
  kind: 'deposit' | 'transfer' | 'redemption'
  key: string
  reference: Hex
  units: string
  cents: number | null
  recipient: Address
  state: string
  micros: bigint
}

export interface DeliveryRow {
  op: string
  tx: Hex
  log: number
  block: bigint
  hash: Hex
  eventType: string
  emitter: Address
  requested: Address
  resolved: Address
  credited: Address | null
  units: string
  disposition: 'delivered' | 'held' | 'burned'
}

export interface ActivityRow {
  token: Address
  tx: Hex
  log: number
  block: bigint
  hash: Hex
  sender: Address
  recipient: Address
  units: string
}

export interface Generated {
  ops: OpRow[]
  deliveries: DeliveryRow[]
  activity: ActivityRow[]
  pins: Map<Address, bigint>
  /** Undelivered requests whose matching leg is already final: a later proof links them. */
  pending: DeliveryRow[]
}

const states = {
  deposit: ['funded', 'signed', 'submitted', 'unknown', 'finalized'],
  transfer: ['prepared', 'signed', 'submitted', 'unknown', 'finalized', 'failed', 'expired'],
  redemption: [
    'prepared',
    'signed',
    'submitted',
    'unknown',
    'burned',
    'settled',
    'failed',
    'expired',
  ],
} as const
const delivered = new Set(['finalized', 'settled', 'burned'])

/** A generator over one case's random stream. */
export class LedgerGen {
  readonly g: Generated = { ops: [], deliveries: [], activity: [], pins: new Map(), pending: [] }
  readonly head: bigint
  /** Next free log index per block: a log index is a position in its block, as on the chain. */
  #logs = new Map<bigint, number>()
  #clock: bigint

  constructor(
    readonly r: Random,
    /** Rows already written: their log positions are taken. */
    taken?: Generated,
  ) {
    this.head = taken?.pins.get(owners.a) ?? BigInt(20 + r.int(60))
    this.#clock = epochMicros

    for (const x of [
      ...(taken?.activity ?? []),
      ...(taken?.deliveries ?? []),
      ...(taken?.pending ?? []),
    ])
      this.#logs.set(x.block, Math.max(this.#logs.get(x.block) ?? 0, x.log + 1))
  }

  /** The next free log index of a block (shared by its events and token legs). */
  log(block: bigint) {
    const n = this.#logs.get(block) ?? this.r.int(3)
    this.#logs.set(block, n + 1 + this.r.int(2))
    return n
  }

  block(above = false) {
    return above
      ? this.head + 1n + BigInt(this.r.int(8))
      : 1n + BigInt(this.r.int(Number(this.head)))
  }

  /** Coarse creation times: ties are common, time never goes back. */
  created() {
    this.#clock += BigInt(this.r.pick([0, 0, 1_000_000, 60_000_000, 1]))
    return this.#clock
  }

  move(row: Omit<ActivityRow, 'token' | 'log' | 'hash'> & { token?: Address; log?: number }) {
    const a: ActivityRow = {
      ...row,
      token: row.token ?? token,
      log: row.log ?? this.log(row.block),
      hash: blockHash(row.block),
    }
    this.g.activity.push(a)
    return a
  }

  op(
    owner: Address,
    options: {
      open?: boolean
      kind?: OpRow['kind']
      recipient?: Address
      units?: string
      others?: OpRow[]
    } = {},
  ): OpRow {
    const r = this.r
    const kind = options.kind ?? r.pick(['deposit', 'deposit', 'transfer', 'redemption'] as const)
    let state: string = options.open
      ? r.pick(
          states[kind].filter((s) => !['finalized', 'settled', 'failed', 'expired'].includes(s)),
        )
      : r.pick(states[kind])
    const lane = [...this.g.ops, ...(options.others ?? [])]

    // One unsigned preparation per wallet (the wallet_unsigned_lane index).
    if (state === 'prepared' && lane.some((o) => o.owner === owner && o.state === 'prepared'))
      state = 'signed'

    const cents =
      kind === 'transfer'
        ? null
        : options.units !== undefined
          ? Number(BigInt(options.units) / 10_000n)
          : r.pick([1, 2, 5, 100, 1 + r.int(10_000)])
    const units =
      options.units ??
      (cents === null
        ? String(r.pick([10_000, 20_000, 1, 1_000_000, 1 + r.int(9_999_999)]))
        : String(cents * 10_000))
    const recipient =
      kind === 'transfer'
        ? (options.recipient ??
          r.pick([...Object.values(owners).filter((o) => o !== owner), ...externals]))
        : owner
    const id = uuid(r)
    const o: OpRow = {
      id,
      owner,
      kind,
      key: `k-${id}`,
      reference: hex32(r),
      units,
      cents,
      recipient,
      state,
      micros: this.created(),
    }
    this.g.ops.push(o)
    return o
  }

  /** The legs a delivery of `o` may match, and its event; `prove` false leaves it pending. */
  deliver(o: OpRow, prove: boolean, at?: { tx: Hex; block: bigint; matching?: number }) {
    const r = this.r
    const tx = at?.tx ?? hex32(r)
    const block = at?.block ?? this.block(r.chance(0.08))
    const held = o.kind === 'transfer' && r.chance(0.1)
    const forwarded = o.kind === 'transfer' && !held && r.chance(0.15)
    const credited =
      o.kind === 'redemption' ? null : held ? guard : forwarded ? master : o.recipient
    const leg = () =>
      o.kind === 'deposit'
        ? { sender: zeroAddress as Address, recipient: o.owner }
        : o.kind === 'redemption'
          ? { sender: o.owner, recipient: r.pick([controller, zeroAddress as Address]) }
          : { sender: o.owner, recipient: r.pick([o.recipient, credited!]) }
    const matching = at?.matching ?? r.pick([0, 1, 1, 1, 1, 2])
    const legs = Array.from({ length: matching }, () =>
      this.move({ tx, block, units: o.units, ...leg() }),
    )

    // Legs of the same transaction that are not this request's: another amount or direction.
    if (r.chance(0.4))
      this.move({
        tx,
        block,
        units: String(BigInt(o.units) + 1n),
        ...leg(),
      })

    if (r.chance(0.3))
      this.move({ tx, block, units: o.units, sender: o.recipient, recipient: o.owner })

    const exact = legs.length > 0 && r.chance(o.kind === 'transfer' ? 0.7 : 0.2)
    const d: DeliveryRow = {
      op: o.id,
      tx,
      log: exact ? legs[0]!.log : this.log(block),
      block,
      hash: r.chance(0.05) ? hex32(r) : blockHash(block),
      eventType: held
        ? 'TransferBlocked'
        : { deposit: 'mint', transfer: 'transfer', redemption: 'burn' }[o.kind],
      emitter: held ? guard : token,
      requested: o.kind === 'redemption' ? controller : o.recipient,
      resolved: o.kind === 'redemption' ? controller : forwarded ? master : o.recipient,
      credited,
      units: o.units,
      disposition: o.kind === 'redemption' ? 'burned' : held ? 'held' : 'delivered',
    }
    ;(prove ? this.g.deliveries : this.g.pending).push(d)
    return d
  }
}

/** One case: the ledger a walk starts from. */
export function generate(r: Random): Generated {
  const gen = new LedgerGen(r)
  const { a, b, c } = owners

  // Requests of every owner, interleaved in creation order; deliveries for most finished ones.
  const n = r.int(45)

  for (let i = 0; i < n; i++) {
    // Sometimes a request like an earlier delivered one, proven by the same transaction: its own
    // leg, or none, so that both requests claim one leg.
    const reuse = gen.g.deliveries.length && r.chance(0.15) ? r.pick(gen.g.deliveries) : undefined
    const like = reuse && gen.g.ops.find((o) => o.id === reuse.op)
    const o = like
      ? gen.op(like.owner, { kind: like.kind, recipient: like.recipient, units: like.units })
      : gen.op(r.pick([a, a, a, b, c]))

    if (reuse) gen.deliver(o, true, { tx: reuse.tx, block: reuse.block, matching: r.pick([0, 1]) })
    else if (delivered.has(o.state) ? r.chance(0.85) : r.chance(0.08)) gen.deliver(o, true)
    else if (r.chance(0.25)) gen.deliver(o, false)
  }

  // A transfer from another wallet to A: A sees the credit, never the request.
  if (r.chance(0.7)) gen.deliver(gen.op(r.pick([b, c]), { kind: 'transfer', recipient: a }), true)

  // Incoming credits, some with several logs in one transaction, outgoing sends, a self transfer.
  for (let i = r.int(70); i > 0; i--) {
    const tx = hex32(r)
    const block = gen.block(r.chance(0.08))
    const from = r.pick([b, c, ...externals])

    for (let k = r.chance(0.3) ? 1 + r.int(4) : 1; k > 0; k--)
      gen.move({ tx, block, sender: from, recipient: a, units: String(r.pick([1, 1, 7, 10_000])) })
  }

  for (let i = r.int(6); i > 0; i--)
    gen.move({
      tx: hex32(r),
      block: gen.block(),
      sender: a,
      recipient: r.pick([b, ...externals]),
      units: '3',
    })

  if (r.chance(0.4))
    gen.move({ tx: hex32(r), block: gen.block(), sender: a, recipient: a, units: '5' })

  // Other wallets' movements and another token's: never A's history.
  for (let i = r.int(8); i > 0; i--)
    gen.move({ tx: hex32(r), block: gen.block(), sender: b, recipient: c, units: '9' })

  if (r.chance(0.4))
    gen.move({
      tx: hex32(r),
      block: gen.block(),
      sender: b,
      recipient: a,
      units: '11',
      token: otherToken,
    })

  // A is pinned in most cases, B sometimes, C never (a wallet before its first pinned read).
  if (r.chance(0.9)) gen.g.pins.set(a, gen.head)

  if (r.chance(0.5)) gen.g.pins.set(b, gen.head)

  return gen.g
}

/** Writes `g` (or the rows `g` adds to `since`) into the ledger inside `tx`. */
export async function insert(
  tx: Sql,
  g: Pick<Generated, 'ops' | 'deliveries' | 'activity' | 'pins'>,
) {
  if (g.ops.length)
    await tx.query(
      `INSERT INTO operations(id,owner,kind,request_key,chain_id,controller,token,reference,units,
      cents,alias,recipient,state,intent,expires_at,created_at,reviewed_route)
      SELECT x.id,x.owner,x.kind,x.key,$2,$3::text,$4::text,x.reference,x.units,x.cents,
        CASE WHEN x.kind='transfer' THEN NULL ELSE 'fake:checking' END,x.recipient,x.state,
        CASE WHEN x.kind='deposit' THEN NULL ELSE jsonb_build_object('reviewedRoute',v.route) END,
        CASE WHEN x.kind='deposit' THEN NULL ELSE
          'epoch'::timestamptz+(x.micros+60000000)*interval '1 microsecond' END,
        'epoch'::timestamptz+x.micros*interval '1 microsecond',v.route
      FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,owner text,kind text,key text,
        reference text,units bigint,cents int,recipient text,state text,micros bigint),
      LATERAL (SELECT jsonb_build_object('requestedAddress',
        CASE WHEN x.kind='redemption' THEN $3::text ELSE x.recipient END,'resolvedReceiver',
        CASE WHEN x.kind='redemption' THEN $3::text ELSE x.recipient END,'blockHash',$5::text,
        'expectedDisposition','delivered') AS route) v`,
      [
        JSON.stringify(g.ops.map((o) => ({ ...o, micros: Number(o.micros) }))),
        chainId,
        controller,
        token,
        blockHash(1n),
      ],
    )

  if (g.activity.length)
    await tx.query(
      `INSERT INTO token_activity(chain_id,token,tx_hash,log_index,block_number,block_hash,sender,
      recipient,units) SELECT $2,x.token,x.tx,x.log,x.block,x.hash,x.sender,x.recipient,x.units
      FROM jsonb_to_recordset($1::jsonb) AS x(token text,tx text,log int,block bigint,hash text,
        sender text,recipient text,units numeric)`,
      [JSON.stringify(g.activity.map((a) => ({ ...a, block: Number(a.block) }))), chainId],
    )

  if (g.deliveries.length) {
    const { rows } = await tx.query<{ id: string; op: string }>(
      `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,block_hash,
      event_type,fields,operation_id) SELECT $2,x.emitter,x.tx,x.log,x.block,x.hash,x.type,'{}',x.op
      FROM jsonb_to_recordset($1::jsonb) AS x(emitter text,tx text,log int,block bigint,hash text,
        type text,op uuid) RETURNING id::text,operation_id::text AS op`,
      [
        JSON.stringify(
          g.deliveries.map((d) => ({ ...d, block: Number(d.block), type: d.eventType })),
        ),
        chainId,
      ],
    )
    const event = new Map(rows.map((e) => [e.op, e.id]))
    await tx.query(
      `INSERT INTO finalized_deliveries(operation_id,event_id,requested_address,resolved_receiver,
      units,disposition,actual_credited_address,guard_witness,reason,recovery_authority)
      SELECT x.op,x.event,x.requested,x.resolved,x.units,x.disposition,x.credited,
        CASE WHEN x.disposition='held' THEN '0x1234' END,
        CASE WHEN x.disposition='held' THEN 'receivePolicy' END,
        CASE WHEN x.disposition='held' THEN $2 END
      FROM jsonb_to_recordset($1::jsonb) AS x(op uuid,event bigint,requested text,resolved text,
        units bigint,disposition text,credited text)`,
      [
        JSON.stringify(
          g.deliveries.map((d) => ({ ...d, block: undefined, event: event.get(d.op) })),
        ),
        addr(0x7e),
      ],
    )
  }

  for (const [owner, block] of g.pins)
    await tx.query(
      `INSERT INTO wallet_blocks VALUES ($1,$2,$3,$4,$5,0) ON CONFLICT(chain_id,token,owner)
      DO UPDATE SET block_number=excluded.block_number,block_hash=excluded.block_hash`,
      [chainId, token, owner, String(block), blockHash(block)],
    )
}

export type ChangeKind = 'open' | 'movements' | 'pin' | 'others' | 'resolve' | 'prove'

/**
 * A change between two page reads of A's walk. `open`, `movements`, `pin` and `others` never move
 * an existing entry; `resolve` (an open request ends) and `prove` (a pending leg's delivery is
 * recorded) may. Applies it to the ledger inside `tx` and returns what it did.
 */
export async function change(tx: Sql, r: Random, g: Generated, kinds: ChangeKind[]) {
  const gen = new LedgerGen(r, g)
  const add: Pick<Generated, 'ops' | 'deliveries' | 'activity' | 'pins'> = {
    ops: [],
    deliveries: [],
    activity: [],
    pins: new Map(),
  }
  const head = g.pins.get(owners.a) ?? 0n
  const done: string[] = []

  for (const kind of kinds) {
    if (kind === 'open') {
      // Newest: created after every request so far.
      const last = g.ops.reduce((m, o) => (o.micros > m ? o.micros : m), epochMicros)
      const o = gen.op(owners.a, { open: true, others: [...g.ops, ...add.ops] })
      o.micros = last + 1_000_000n
      add.ops.push(o)
      done.push(`open ${o.id}`)
    } else if (kind === 'movements' || kind === 'pin') {
      const above = head + 1n + BigInt(r.int(5))

      for (let i = 1 + r.int(4); i > 0; i--)
        add.activity.push(
          gen.move({
            tx: hex32(r),
            block: above,
            sender: r.pick(externals),
            recipient: owners.a,
            units: '2',
          }),
        )

      if (kind === 'pin') add.pins.set(owners.a, above)

      done.push(`${kind} at ${above}`)
    } else if (kind === 'others') {
      add.activity.push(
        gen.move({ tx: hex32(r), block: head, sender: owners.b, recipient: owners.c, units: '4' }),
      )
      done.push('others')
    } else if (kind === 'resolve') {
      const open = g.ops.filter(
        (o) =>
          o.owner === owners.a && !['finalized', 'settled', 'failed', 'expired'].includes(o.state),
      )

      if (!open.length) continue

      const o = r.pick(open)
      const state = o.kind === 'deposit' ? 'finalized' : r.pick(['failed', 'expired', 'finalized'])
      await tx.query('UPDATE operations SET state=$2 WHERE id=$1', [o.id, state])
      o.state = state
      done.push(`resolve ${o.id} ${state}`)
    } else if (kind === 'prove') {
      const waiting = g.pending.filter(
        (d) =>
          !g.deliveries.some((x) => x.op === d.op) && !add.deliveries.some((x) => x.op === d.op),
      )

      if (!waiting.length) continue

      const d = r.pick(waiting)
      add.deliveries.push(d)
      done.push(`prove ${d.op}`)
    }
  }

  await insert(tx, add)
  g.ops.push(...add.ops)
  g.activity.push(...add.activity)
  g.deliveries.push(...add.deliveries)

  for (const [o, b] of add.pins) g.pins.set(o, b)

  return done
}
