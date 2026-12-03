// The production chain readers and submitters run unmodified against the simulated chain
// (S4): issuer pricing and signing (server/chain/live.ts,
// server/submission/outbox.ts), sponsored relay quotes, preflight and co-signing
// (server/relay/chain.ts, server/chain/sponsorship.ts, server/relay/sponsor.ts), broadcast through
// rawNetwork (server/submission/broadcast.ts), finality evidence (server/chain/finality.ts,
// server/storage/sponsored-receipt.ts), the scanner's log reads (liveSource) and absence proofs
// (server/chain/absence.ts). Only storage is an in-memory stand-in here; S3 puts PostgreSQL back.
import assert from 'node:assert/strict'
import test from 'node:test'
import fc from 'fast-check'
import { Address as Ox, P256 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { encodeEventTopics, keccak256, stringToHex, type Abi, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { controllerAbi } from '../../chain/protocol.ts'
import type { Client } from '../../chain/deploy/network.ts'
import { operationRef } from '../../shared/protocol/reference.ts'
import { absencePage, type Anchor } from '../../server/chain/absence.ts'
import { canonical, mintEvidence } from '../../server/chain/finality.ts'
import { liveSource, mintPricing } from '../../server/chain/live.ts'
import { liveChecks } from '../../server/chain/sponsorship.ts'
import type { Deployment, MintTerms } from '../../server/main/ports.ts'
import { assertion, unsigned } from '../../server/relay/fixture.test-support.ts'
import type { Operation, Policy } from '../../server/relay/prepare.ts'
import { relayHandlers, type Prepared, type RelayStore } from '../../server/relay/sponsor.ts'
import { sponsoredEvidence } from '../../server/storage/sponsored-receipt.ts'
import {
  broadcastDue,
  rawNetwork,
  type FinalizedEvidence,
  type Outcome,
  type WorkerPorts,
  type WorkerStore,
} from '../../server/submission/broadcast.ts'
import { issuerEntry, type Attempt, type Bound } from '../../server/submission/outbox.ts'
import { simulatedChain } from './chain.ts'
import { advance, manualClock, seeded, settle, type ManualClock } from './harness.ts'
import { Oracle } from './oracle.ts'
import {
  demousd,
  accounts,
  alloc,
  controller,
  faults,
  genesis,
  issuerLane,
  keys,
  network,
  pathUsd,
  pools,
  start,
  timing,
  userLane,
  validators,
} from './workload.ts'
import { feeUnits, tokenUnits } from '../../shared/units.ts'

const p: Deployment = {
  chainId: network.chainId,
  issuer: accounts.issuer,
  controller,
  feeToken: pathUsd,
  nonceKey: issuerLane,
  maxFeeUnits: feeUnits(100_000n),
  token: demousd,
  sponsor: accounts.sponsor,
  startBlock: genesis,
  feeSymbol: 'pathUSD',
}
const policy: Policy = {
  chainId: network.chainId,
  token: demousd,
  controller,
  nonceKey: userLane,
  minSigningSeconds: 10,
  quoteSeconds: 120,
  gasLimit: 3_000_000n,
  feePerGasLimit: 2_000_000_000n,
  priorityLimit: 100n,
  perOperation: feeUnits(100_000n),
  perWalletDay: feeUnits(1_000_000n),
  rpId: 'example.test',
  origin: 'https://example.test',
}
const passkeys = [1, 2].map((i) => {
  const privateKey = keccak256(stringToHex(`sim/chain passkey ${i}`))
  return {
    privateKey,
    owner: Ox.fromPublicKey(P256.getPublicKey({ privateKey })).toLowerCase() as Address,
  }
})
const recipient = '0x000000000000000000000000000000000000c0de' as Address
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

interface Row {
  attempt: Attempt
  terms?: MintTerms | undefined
  state: 'queued' | 'unknown' | 'submitted' | 'stalled' | 'finalized' | 'reverted'
  reason?: string | undefined
  failures: number
  nextRunAt: number
  lease?: { token: string; until: number } | undefined
  evidence?: FinalizedEvidence
}

/** The outbox semantics of server/storage/outbox.ts, held in memory. */
function memoryOutbox(now: () => number) {
  const rows = new Map<string, Row>()
  let leases = 0
  const open = (r: Row) => !r.evidence && ['queued', 'unknown', 'submitted'].includes(r.state)
  const due = (r: Row) => open(r) && r.nextRunAt <= now() && (!r.lease || r.lease.until <= now())
  const store: WorkerStore = {
    async due() {
      return [...rows]
        .filter(([, r]) => due(r))
        .sort(([a, x], [b, y]) => x.nextRunAt - y.nextRunAt || a.localeCompare(b))
        .slice(0, 20)
        .map(([id]) => id)
    },
    async claim(id, maxFailures) {
      const r = rows.get(id)

      if (!r || !due(r)) return null

      if (r.failures >= maxFailures || r.attempt.validBefore <= now()) {
        r.state = 'stalled'
        r.reason = 'Expired or exhausted at claim'
        return null
      }

      r.failures++
      r.lease = { token: `lease-${++leases}`, until: now() + 90 }
      return { token: r.lease.token, attempt: r.attempt, failures: r.failures }
    },
    async maySend(l) {
      const r = rows.get(l.attempt.hash)
      return (
        !!r &&
        open(r) &&
        r.lease?.token === l.token &&
        r.lease.until > now() &&
        r.attempt.validBefore > now()
      )
    },
    async finish(l, result: Outcome) {
      const r = rows.get(l.attempt.hash)

      if (!r || !open(r) || r.lease?.token !== l.token || r.lease.until <= now()) return

      r.lease = undefined

      if (result.state === 'terminal') {
        r.evidence = result.evidence
        r.state = result.evidence.result === 'success' ? 'finalized' : 'reverted'
        return
      }

      r.state = result.state
      r.reason = result.state === 'stalled' ? result.reason : undefined
      r.nextRunAt = now() + (result.state === 'stalled' ? 0 : result.retryDelaySeconds)

      if (result.state === 'submitted') r.failures = 0
    },
  }
  const add = (attempt: Attempt, terms?: MintTerms) =>
    rows.set(attempt.hash, { attempt, terms, state: 'queued', failures: 0, nextRunAt: now() })
  return { rows, store, add }
}

/** Relay storage with the RelayStore contract (first review wins, one binding per operation). */
function memoryRelay(onBind: (a: Attempt) => void) {
  const ops = new Map<string, Operation>()
  const intents = new Map<string, Prepared>()
  const bound = new Map<string, Bound>()
  const store: RelayStore = {
    expireUnsigned: async () => 0,
    async load(_owner, id) {
      const prepared = intents.get(id)
      const binding = bound.get(id)
      return {
        operation: ops.get(id)!,
        ...(prepared && { prepared }),
        ...(binding && { bound: binding }),
      }
    },
    async prepare(op, prep) {
      const first = intents.get(op.id)

      if (first) return first

      intents.set(op.id, structuredClone(prep))
      return prep
    },
    async bind(op, _prep, day, build) {
      const prior = bound.get(op.id)

      if (prior) return prior

      const a = await build({
        day,
        walletUsed: feeUnits(0n),
        sponsorReserved: feeUnits(0n),
        settledThrough: 0n,
      })
      onBind(a)
      const b = {
        operationId: op.id,
        generation: a.generation,
        hash: a.hash,
        status: 'queued' as const,
      }
      bound.set(op.id, b)
      return b
    },
  }
  // An unsigned review that can no longer be signed is retired, as expireUnsigned does.
  const retire = (id: string) => {
    const op = ops.get(id)!

    if (bound.has(id) || !intents.has(id)) return

    intents.delete(id)
    ops.set(id, { ...op, generation: op.generation + 1 })
  }
  return { ops, store, retire }
}

interface Inputs {
  seed: number
  faults: Parameters<typeof simulatedChain>[0]['faults']
  timing: Parameters<typeof simulatedChain>[0]['timing']
  /** Virtual seconds of broadcasting before the faults stop. */
  healAfter: number
}

async function scenario(s: Inputs, clock: ManualClock) {
  const chain = simulatedChain({
    network,
    clock,
    random: seeded(s.seed),
    genesis,
    alloc: [
      ...alloc,
      ...passkeys.map(({ owner }) => ({ token: demousd, owner, units: 20_000_000n })),
    ],
    pools,
    nonces: [{ account: accounts.issuer, nonceKey: issuerLane, nonce: 5n }],
    timing: s.timing,
    faults: s.faults,
  })
  const client = chain.client() as unknown as Client
  const now = () => Math.floor(clock.now() / 1000)
  const source = liveSource(client, p)
  const outbox = memoryOutbox(now)
  let healed = false

  // Production retries a failed sweep on the next tick; after healing, any failure is a bug.
  async function retry<T>(work: () => Promise<T>, onFailure?: () => void): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await settle(chain, clock, work())
      } catch (error) {
        if (healed) throw error

        if (i === 30) {
          chain.heal()
          healed = true
        }

        onFailure?.()
        await advance(chain, clock, 1_000)
      }
    }
  }

  // Issuer lane: mintPricing quotes and signs, issuerEntry validates and binds the attempt.
  const depositId = uuid(1)
  const terms: MintTerms = {
    ref: operationRef(p.chainId, p.controller, 'deposit', depositId),
    recipient: passkeys[0]!.owner,
    units: tokenUnits(2_000_000n),
  }
  const price = mintPricing(client, p, keys.issuer, clock)
  await retry(async () => {
    const quote = await price(terms)
    const bind = issuerEntry(
      {
        async bindMint(id, generation, build) {
          const a = await build({ generation, depositId: id, nonce: quote.nonce, ...terms })
          outbox.add(a, terms)
          return { operationId: id, generation, hash: a.hash, status: 'queued' }
        },
      },
      p,
      now,
      quote.sign,
    )
    return bind(depositId, 1)
  })

  // Sponsored lane: a transfer and a redemption, each prepared, passkey-signed and co-signed.
  const relay = memoryRelay((a) => outbox.add(a))
  relay.ops.set(uuid(2), {
    id: uuid(2),
    generation: 1,
    owner: passkeys[0]!.owner,
    units: tokenUnits(1_000_000n),
    kind: 'transfer',
    recipient,
  })
  relay.ops.set(uuid(3), {
    id: uuid(3),
    generation: 1,
    owner: passkeys[1]!.owner,
    units: tokenUnits(1_000_000n),
    kind: 'redemption',
    ref: operationRef(p.chainId, p.controller, 'redemption', uuid(3)),
  })
  const treasury = { validators, issuerMinimumUnits: feeUnits(1n) }
  const checks = await retry(() => liveChecks(client, p, policy, treasury, clock))
  const handlers = relayHandlers(policy, keys.sponsor, {
    sessionOwner: async (owner: Address) => owner,
    store: relay.store,
    now,
    ...checks,
  })

  for (const [i, id] of [uuid(2), uuid(3)].entries()) {
    const key = passkeys[i]!
    await retry(
      async () => {
        const op = relay.ops.get(id)!
        const review = await handlers.prepare(key.owner, id, op.generation)
        const tx = unsigned(review)
        const raw = TxEnvelopeTempo.serialize(tx, {
          format: 'feePayer',
          sender: key.owner,
          signature: assertion(tx, { key: key.privateKey }),
        })
        return handlers.signature(key.owner, id, op.generation, raw)
      },
      () => relay.retire(id),
    )
  }

  // The broadcast worker: one production sweep per virtual second, faults first, then healed.
  const finalized: WorkerPorts['finalized'] = async (k, hint) => {
    const row = outbox.rows.get(k.hash)!
    const a = row.attempt
    const r = await canonical(source, p.chainId, a.hash, hint)
    return r && (a.kind === 'mint' ? mintEvidence(p, a, row.terms!, r) : sponsoredEvidence(p, a, r))
  }
  const sender = rawNetwork(client, p.chainId)
  const ports: WorkerPorts = { store: outbox.store, network: sender, finalized }
  const open = () => [...outbox.rows.values()].some((r) => !r.evidence && r.state !== 'stalled')

  for (let second = 0; open() && second < 900; second++) {
    if (second === s.healAfter && !healed) {
      chain.heal()
      healed = true
    }

    await settle(chain, clock, broadcastDue(ports))
    await advance(chain, clock, 1_000)
  }

  if (!healed) chain.heal()

  // Let finality catch up with the last inclusion before reading history.
  await advance(chain, clock, 10_000)
  return { chain, client, source, outbox, relay }
}

type Result = Awaited<ReturnType<typeof scenario>>

/** Every attempt ends settled with evidence the chain agrees with, or provably absent. */
async function verify({ chain, client, source, outbox }: Result, clock: ManualClock) {
  assert.ok(outbox.rows.size === 3, 'every operation bound one attempt')

  for (const r of outbox.rows.values()) {
    const a = r.attempt
    const inc = chain.inspect.included(a.hash)

    if (r.evidence) {
      const e = r.evidence
      assert.ok(inc, `${a.kind} settled but the chain never included it`)
      assert.ok(e.blockNumber <= chain.inspect.finalized(), `${a.kind} settled before finality`)
      assert.equal(e.blockHash, inc.block.hash)
      assert.equal(e.result, inc.status)
      assert.equal(e.debit.units, inc.fee, `${a.kind} debit differs from the chain fee`)
      assert.equal(e.debit.logIndex, inc.logs.at(-1)!.logIndex)
      continue
    }

    assert.equal(r.state, 'stalled', `${a.kind} is still ${r.state} after healing`)
    assert.ok(
      [
        'Expired; reconcile history',
        'Expired or exhausted at claim',
        'Reconciliation required',
      ].includes(r.reason ?? ''),
      `${a.kind} stalled: ${r.reason}`,
    )
    const late = await settle(chain, clock, canonical(source, p.chainId, a.hash))

    if (inc) {
      // A receipt the broadcaster missed; the scanner's reconciliation would settle it.
      assert.equal(late?.blockHash, inc.block.hash, 'a late receipt must be found by its hash')
      continue
    }

    assert.equal(late, null, 'no receipt for a transaction the chain never included')
    assert.ok(a.validBefore <= Math.floor(clock.now() / 1000), 'unsettled attempts have expired')
    await proveAbsent(chain, client, source, a, clock)
  }

  // Chain-level invariants hold for what the service did.
  const lanes = [
    { account: accounts.issuer, nonceKey: issuerLane },
    ...passkeys.map(({ owner }) => ({ account: owner, nonceKey: userLane })),
  ]
  const checks = new Set(['conservation', 'exactly-once', 'nonces', 'receipts', 'logs'] as const)
  new Oracle(chain, checks, lanes, [
    ...alloc,
    ...passkeys.map(({ owner }) => ({ token: demousd, owner, units: 20_000_000n })),
  ]).final([...outbox.rows.values()].map((r) => r.attempt.bytes))

  // The scanner's reads agree with the chain's own history.
  const last = chain.inspect.finalized()
  const logs = await settle(chain, clock, source.logs(genesis, last))
  // liveSource concatenates its three queries: token events, controller events, guard events.
  const history = chain.inspect
    .blocks()
    .filter((b) => b.number <= last)
    .flatMap((b) => b.txs.flatMap((t) => t.logs.map((l) => ({ l, t }))))
  const named = (abi: Abi, names: string[]) =>
    names.map((eventName) => encodeEventTopics({ abi, eventName } as never)[0]!)
  const query = (address: Address, topics: Hex[]) =>
    history.filter(
      ({ l }) => l.address.toLowerCase() === address.toLowerCase() && topics.includes(l.topics[0]!),
    )
  const expected = [
    ...query(demousd, named(Abis.tip20, ['Transfer', 'TransferWithMemo', 'Mint', 'Burn'])),
    ...query(controller, named(controllerAbi, ['Minted', 'Redeemed'])),
    ...query(
      Addresses.receivePolicyGuard,
      named(Abis.receivePolicyGuard, ['TransferBlocked', 'ReceiptClaimed']),
    ),
  ]
  assert.deepEqual(
    logs.map((l) => [l.transactionHash, l.logIndex]),
    expected.map(({ l, t }) => [t.env.hash, l.logIndex]),
    'scanner logs differ from the chain',
  )

  for (const b of chain.inspect.blocks().filter((b) => b.txs.length && b.number <= last)) {
    assert.equal(await settle(chain, clock, source.count(b.hash)), b.txs.length)

    for (const t of b.txs)
      assert.equal(await settle(chain, clock, source.transaction(b.hash, t.index)), t.env.hash)
  }
}

/** Walks server/chain/absence.ts to a verdict for an attempt the chain never included. */
async function proveAbsent(
  chain: Result['chain'],
  client: Client,
  source: Result['source'],
  a: Attempt,
  clock: ManualClock,
) {
  const tx = TxEnvelopeTempo.deserialize(a.bytes as TxEnvelopeTempo.Serialized)
  // The quote block: the latest block whose timestamp is the envelope's validity start.
  const startAt = a.kind === 'mint' ? a.validBefore - 180 : Number(tx.validAfter)
  const quote = chain.inspect
    .blocks()
    .filter((b) => Math.floor(b.timestampMs / 1000) === startAt)
    .at(a.kind === 'mint' ? -1 : 0)
  assert.ok(quote, 'the quote block is in the simulated history')
  const pin = await settle(chain, clock, client.getBlock({ blockTag: 'finalized' }))
  let at: Anchor = {
    start: startAt,
    route_height: String(quote.number),
    route_hash: quote.hash,
    pin: String(pin.number),
    pin_hash: pin.hash,
    first_block: null,
    next_block: null,
    parent_hash: null,
  }

  for (let page = 0; page < 1_000; page++) {
    const result = await settle(chain, clock, absencePage(source, source.history!, a, at))
    assert.ok(result, 'the finalized pin is past the attempt expiry')

    if (result.state === 'more') {
      at = {
        ...at,
        first_block: String(result.first),
        next_block: String(result.next),
        parent_hash: result.hash,
      }
      continue
    }

    const nonce = chain.inspect.world(BigInt(result.next - 1n)).nonce(a.sender, a.nonceKey)
    assert.equal(result.state, nonce === BigInt(a.nonce) ? 'absent' : 'conflict')
    return
  }

  assert.fail('absence walk did not finish')
}

// Long outages and heavy loss are included so attempts also expire and need an absence proof.
const inputs: fc.Arbitrary<Inputs> = fc.record({
  seed: fc.integer(),
  faults: fc.tuple(faults, fc.constantFrom(undefined, 0.9, 1)).map(([f, drop]) => ({
    ...f,
    ...(drop !== undefined && { drop }),
  })),
  timing,
  healAfter: fc.integer({ min: 0, max: 400 }),
})

test('production readers and submitters reach finality through the simulated chain', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  await fc.assert(
    fc.asyncProperty(inputs, async (s) => {
      t.mock.timers.setTime(start)
      const clock = manualClock(start, (ms) => t.mock.timers.setTime(ms))
      const result = await scenario(s, clock)
      const digest = result.chain.digest()
      await verify(result, clock)
      // The whole run, service included, replays from its inputs.
      t.mock.timers.setTime(start)
      const again = await scenario(s, manualClock(start, (ms) => t.mock.timers.setTime(ms)))
      assert.equal(again.chain.digest(), digest, 'the service run replays from its inputs')
    }),
    { seed: 0x5e4, numRuns: 60 },
  )
})

