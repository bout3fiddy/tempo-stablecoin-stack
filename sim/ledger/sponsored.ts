// Sponsored outcomes on the whole simulated service (S8a-1: the sponsored behaviours of
// integration/composition.database.test.ts). A journey on the S2 world (sim/service.ts): the
// production service with its six worker tasks, the simulated Tempo chain, real PostgreSQL, and a
// browser running the real wallet code. The browser registers its passkey, signs out and returns,
// deposits, then runs four sponsored cases in a seeded order, each with seeded amounts and a fresh
// recipient, while the seed decides whether the node answers sends by hash only (no
// eth_sendRawTransactionSync):
//   - bind fault: the ledger refuses the commit of the transfer's binding (a deferred constraint
//     trigger, so PostgreSQL fails the COMMIT itself); then the same signed bytes are posted two or
//     three times at once;
//   - tamper: the node's receipts and logs show the transfer moving another amount than the
//     wallet signed, for a seeded while after the chain includes it; then the true answers return;
//   - held: once the transfer is bound, the chain's receive policy holds its recipient;
//   - reverted: once a redemption is bound, the chain holds the controller, so its pull is not
//     delivered and the redemption reverts;
//   - paused: once a transfer is bound, demoUSD's transfer policy blocks its sender (recovery's
//     outflow lane), so the sponsored transfer reverts after its fee is paid.
// After each case, while every RPC fails, the browser re-posts the bound review by its quote id
// alone. At the end the browser re-reconciles every settled receipt through the outbox
// (server/storage/outbox.ts reconcile), as a rescan would, and offers each one with another
// sender and with no logs.
// Properties (`sponsoredProperties`), each a list of violations:
//   - session: a signed-out wallet is refused (401) and returns as the same wallet;
//   - bind: a binding whose commit failed is refused, leaves the operation prepared with no
//     attempt and no reservation, and reaches no chain; the same bytes, re-posted at once, bind
//     exactly once and every answer names that binding's hash;
//   - known: a bound review re-posted by its quote id alone answers its hash without any RPC;
//   - tamper: while the chain's answers show another amount, the transfer never settles, its
//     reservation stays and no delivery is recorded; with the true answers it settles once;
//   - outcome: each operation settles as the chain decided it: delivered, held (credited to the
//     guard) or reverted (failed, with no payable; a paused sender's transfer always reverts), and
//     the wallet's finalized balance catches up with the chain's;
//   - replay: re-reconciling a settled receipt changes nothing, and one with another sender or no
//     logs is refused;
//   - budget: every reservation is released and the wallet's day budget has spent exactly the fee
//     debits the chain shows, once each.
// Mutants (simulator-switched):
//   - blind-binding (SQL rewrite): the known-binding lookup never finds the binding ("known",
//     "bind");
//   - settle-twice (SQL rewrite): settling a closed attempt charges its budget again ("replay");
//   - ack-before-commit (the S5 storage mutant): a transaction's value returns before its COMMIT
//     ("bind").
import {
  encodeEventTopics,
  formatTransactionReceipt,
  toHex,
  type Address,
  type Hex,
  type RpcTransactionReceipt,
} from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { Abis, Addresses } from 'viem/tempo'
import type { Receipt } from '../../server/main/ports.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { deployment as webDeployment } from '../../web/deployment.ts'
import { HttpError, request } from '../../web/http.ts'
import { payments as walletApi } from '../../web/payments/api.ts'
import { review, signReviewed } from '../../web/payments/review.ts'
import type { Terms } from '../../web/payments/terms.ts'
import { openWallet, signOut } from '../../web/wallet/session.ts'
import { demousd, controller } from '../chain/workload.ts'
import { EventLog } from '../log.ts'
import type { Random } from '../random.ts'
import { dollars, p, runService, uuid, type JourneyWorld } from '../service.ts'
import type { Cluster, StorageMutant } from '../storage.ts'

export const sponsoredProperties = {
  session: 'a signed-out wallet is refused and returns as itself',
  bind: 'a refused binding leaves nothing; the same bytes bind once',
  known: 'a bound review re-posted by its quote id answers without any RPC',
  tamper: 'a transfer the chain misreports never settles until the truth returns',
  outcome: 'each operation settles as the chain decided',
  replay: 'a settled receipt reconciles again to no effect; a forged one is refused',
  budget: 'the day budget spends exactly the chain fee debits',
} as const

const historical = 'AND a.chain_id=o.chain_id WHERE o.owner=$1 AND o.id=$2 ORDER BY a.id LIMIT 2'
const close = 'WHERE operation_id=$1 AND network_hash=$2 AND closed_at IS NULL RETURNING id'

export const sponsoredMutants = {
  'blind-binding': historical.replace('WHERE', 'WHERE false AND'),
  'settle-twice': close.replace(' AND closed_at IS NULL', ''),
} as const
export type SponsoredMutant = keyof typeof sponsoredMutants | StorageMutant

export const cases = ['bind-fault', 'tamper', 'held', 'reverted', 'paused'] as const
export type Case = (typeof cases)[number]

export interface SponsoredRun {
  seed: bigint
  hash: string
  statements: number
  violations: string[]
  broken: string[]
  /** What the seed reached: each case's outcome on the chain, hash-only sends, re-posts. */
  notes: Record<string, string | number | boolean>
}

const transfer = encodeEventTopics({ abi: Abis.tip20, eventName: 'Transfer' })[0]
const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`

const commitFault = `CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'simulated commit fault'; END $$;
  CREATE CONSTRAINT TRIGGER commit_fault AFTER INSERT ON sponsored_attempts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()`
const commitHealed =
  'DROP TRIGGER commit_fault ON sponsored_attempts; DROP FUNCTION refuse_commit()'

export async function runSponsored(
  cluster: Cluster,
  seed: bigint,
  options: {
    mutant?: SponsoredMutant
    /** Runs this case first (a mutant's test aims at it before anything else can break). */
    first?: Case
    log?: EventLog
  } = {},
): Promise<SponsoredRun> {
  const violations: string[] = []
  const notes: SponsoredRun['notes'] = {}
  const fail = (property: keyof typeof sponsoredProperties, detail: string) =>
    violations.push(`${sponsoredProperties[property]}: ${detail}`)
  const { mutant } = options
  const target = mutant === 'blind-binding' ? historical : close
  const rewrite =
    mutant === 'blind-binding' || mutant === 'settle-twice'
      ? (s: string) => s.replace(target, sponsoredMutants[mutant])
      : undefined

  async function journey(world: JourneyWorld) {
    const { until, chain, db, key, sleep } = world
    const rng = world.sim.random.workload.fork('sponsored')
    const rows = async (text: string, args: unknown[] = []) =>
      (await db.transaction((tx) => tx.query(text, args))).rows as Record<string, any>[]
    const fresh = () =>
      privateKeyToAddress(`0x${Buffer.from(rng.bytes(32)).toString('hex')}`) as Address
    const hashOnly = rng.chance(0.5)
    const base = hashOnly ? { syncUnsupported: true } : {}
    notes.hashOnly = hashOnly
    chain.harm(base)

    await until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )

    // ------------------------------------------------------------ session
    let wallet = await openWallet('register')
    const owner = wallet.address
    await signOut(wallet)
    const signedOut = await request('/api/wallet', { wallet: owner }).then(
      () => 200,
      (error: unknown) => (error instanceof HttpError ? error.status : 0),
    )

    if (signedOut !== 401) fail('session', `a signed-out wallet read answered ${signedOut}`)

    wallet = await openWallet('return')

    if (wallet.address !== owner) fail('session', `returned as ${wallet.address}, not ${owner}`)

    const manifest = webDeployment(await request('/api/deployment'))
    const api = walletApi({ owner, deployment: manifest })
    const depositCents = 2_000 + rng.int(3_001)
    const deposit = await api.create(
      { kind: 'deposit', amount: dollars(depositCents), alias: 'fake:checking' },
      key(),
    )
    await until('deposit', async () => ((await api.get(deposit.id)).receipt ? true : undefined))
    await until('balance', async () =>
      (await api.snapshot()).finalized?.units === BigInt(depositCents) * 10_000n ? true : undefined,
    )

    const fromWallet = () =>
      [
        ...chain.inspect.blocks().flatMap((b) => b.txs.map((t) => t.env)),
        ...chain.inspect.mempool().map((e) => e.env),
      ].filter((e) => e.from.toLowerCase() === owner.toLowerCase()).length
    const budget = async () =>
      (await rows('SELECT coalesce(sum(reserved),0)::text AS r FROM wallet_budget'))[0]!.r as string
    const terminal = new Set(['finalized', 'failed', 'settled', 'burned'])
    const settledHashes: Hex[] = []

    /** Creates and signs `terms`; `post` binds the signed bytes (by default, once). */
    async function signed(
      terms: Terms,
      post?: (raw: Hex, quoteId: string, id: string) => Promise<void>,
    ) {
      const op = await api.create(terms, key())
      const instruction = { id: op.id, owner, terms }
      let revision = ''
      await signReviewed(
        review(op.quote, instruction, manifest).key,
        async () => (await api.get(op.id)).quote,
        instruction,
        manifest,
        wallet,
        async (raw, quoteId) => {
          revision = quoteId
          await (post ? post(raw, quoteId, op.id) : api.signature(op.id, raw, quoteId))
        },
      )
      const bound = (
        await rows('SELECT network_hash FROM signed_attempts WHERE operation_id=$1', [op.id])
      ).map((r) => r.network_hash as Hex)
      return { id: op.id, revision, bound }
    }

    /** Re-posts a bound review by its quote id alone while every RPC fails. */
    async function known(op: { id: string; revision: string; bound: Hex[] }) {
      chain.harm({ ...base, rpcError: 1 })
      const answer = await request(`/api/operations/${op.id}/signature`, {
        wallet: owner,
        body: { quoteId: op.revision },
      }).then(
        (body) => body as { hash?: string },
        (error: unknown) => ({ error: error instanceof HttpError ? error.status : String(error) }),
      )
      chain.harm(base)

      if (op.bound.length !== 1 || (answer as { hash?: string }).hash !== op.bound[0])
        fail('known', `${JSON.stringify(answer)} for ${op.bound.join(',')}`)
    }

    const settle = (id: string) =>
      until(`settle ${id}`, async () => {
        const op = await api.get(id)
        return terminal.has(op.state) ? op : undefined
      })

    async function bindFault() {
      const recipient = fresh()
      const amount = dollars(1 + rng.int(100))
      const reserved = await budget()
      const sent = fromWallet()
      const copies = 2 + rng.int(2)
      notes.copies = copies
      const op = await signed({ kind: 'transfer', amount, recipient }, async (raw, quoteId, id) => {
        await db.transaction((tx) => tx.exec(commitFault))
        const refused = await api.signature(id, raw, quoteId).then(
          () => false,
          () => true,
        )

        if (!refused) fail('bind', 'a binding whose commit failed was acknowledged')

        const left = await rows(
          `SELECT o.state,(SELECT count(*)::int FROM signed_attempts a WHERE a.operation_id=o.id)
          AS attempts FROM operations o WHERE o.id=$1`,
          [id],
        )

        const now = await budget()

        if (left[0]?.state !== 'prepared' || left[0]?.attempts !== 0 || now !== reserved)
          fail('bind', `after the refused commit: ${JSON.stringify(left)}, reserved ${now}`)

        // Several broadcast passes: nothing of the wallet's may reach the chain.
        await sleep(2_000 + rng.int(4_000))

        if (fromWallet() !== sent) fail('bind', 'a refused binding reached the chain')

        await db.transaction((tx) => tx.exec(commitHealed))
        const answers = await Promise.allSettled(
          Array.from({ length: copies }, () =>
            request(`/api/operations/${id}/signature`, {
              wallet: owner,
              body: { signedTransaction: raw, quoteId },
            }),
          ),
        )
        const hashes = new Set(
          answers.map((a) =>
            a.status === 'fulfilled' ? (a.value as { hash?: string }).hash : 'refused',
          ),
        )
        const bound = await rows(
          'SELECT network_hash FROM signed_attempts WHERE operation_id=$1',
          [id],
        )

        if (bound.length !== 1 || hashes.size !== 1 || !hashes.has(bound[0]!.network_hash))
          fail('bind', `${bound.length} bindings; answers ${[...hashes].join(',')}`)
      })
      await known(op)
      const done = await settle(op.id)

      if (done.state !== 'finalized') fail('outcome', `the transfer ended ${done.state}`)

      settledHashes.push(...op.bound)
    }

    async function tamper() {
      const recipient = fresh()
      const amount = dollars(1 + rng.int(100))
      const delta = BigInt(1 + rng.int(1_000_000))
      let lying = true
      const real = chain.provider.request
      const forge = (logs: Record<string, any>[]) =>
        logs.map((l) =>
          lying &&
          l.address?.toLowerCase() === demousd &&
          l.topics?.[0] === transfer &&
          l.topics?.[1]?.toLowerCase() === word(owner) &&
          l.topics?.[2]?.toLowerCase() === word(recipient)
            ? { ...l, data: toHex(BigInt(l.data) + delta, { size: 32 }) }
            : l,
        )
      chain.provider.request = async (args) => {
        const answer = (await real(args)) as any

        if (args.method === 'eth_getLogs' && Array.isArray(answer)) return forge(answer)

        if (answer && Array.isArray(answer.logs)) return { ...answer, logs: forge(answer.logs) }

        return answer
      }
      const reserved = BigInt(await budget())
      const op = await signed({ kind: 'transfer', amount, recipient })
      await known(op)
      const hash = op.bound[0]!
      await until('tampered transfer final', async () => {
        const included = chain.inspect.included(hash)
        return included && chain.inspect.finalized() >= included.block.number ? true : undefined
      })
      await sleep(5_000 + rng.int(25_000))
      const seen = await api.get(op.id)
      notes.tampered = seen.state
      const delivered = await rows('SELECT FROM delivery_receipts WHERE operation_id=$1', [op.id])

      if (terminal.has(seen.state) || delivered.length || BigInt(await budget()) <= reserved)
        fail('tamper', `${seen.state}, ${delivered.length} deliveries, reserved ${await budget()}`)

      lying = false
      chain.provider.request = real
      const done = await settle(op.id)

      if (done.state !== 'finalized' || done.receipt?.hash !== hash)
        fail('tamper', `with the truth: ${done.state} ${done.receipt?.hash}`)

      settledHashes.push(hash)
    }

    /** Binds `terms`, then holds `receiver` on the chain until the operation settles. */
    async function held(terms: Terms, receiver: Address, expect: 'held' | 'reverted') {
      const op = await signed(terms, async (raw, quoteId, id) => {
        await api.signature(id, raw, quoteId)
        chain.hold(receiver, true)
      })
      await known(op)
      const done = await settle(op.id)
      chain.hold(receiver, false)
      const included = chain.inspect.included(op.bound[0]!)
      const guarded = !!included?.logs.some(
        (l) => l.address.toLowerCase() === Addresses.receivePolicyGuard.toLowerCase(),
      )
      const truth = included?.status === 'reverted' ? 'reverted' : guarded ? 'held' : 'delivered'
      notes[expect] = truth
      const shown =
        done.state === 'failed'
          ? 'reverted'
          : done.receipt?.delivery?.outcome === 'held'
            ? 'held'
            : 'delivered'

      if (shown !== truth) fail('outcome', `the chain ${truth} it, the service shows ${shown}`)

      if (terms.kind === 'redemption' && truth === 'reverted') {
        const payable = await rows('SELECT FROM burn_payables WHERE operation_id=$1', [op.id])

        if (payable.length) fail('outcome', 'a reverted redemption opened a payable')
      }

      settledHashes.push(...op.bound)
    }

    /** Binds `terms`, then pauses the wallet as a sender until the operation settles. */
    async function paused(terms: Terms) {
      const op = await signed(terms, async (raw, quoteId, id) => {
        await api.signature(id, raw, quoteId)
        chain.block(owner, true)
      })
      await known(op)
      const done = await settle(op.id)
      chain.block(owner, false)

      // The release applies from the next block; the next case must not start paused.
      for (let t = 0; t < 60 && chain.inspect.world().blocked.size > 0; t++) await sleep(1_000)

      if (chain.inspect.world().blocked.size > 0) fail('outcome', 'the sender stayed paused')

      const status = chain.inspect.included(op.bound[0]!)?.status
      const truth = status === 'reverted' ? 'reverted' : 'delivered'
      notes.paused = truth

      if (truth !== 'reverted') fail('outcome', "a paused sender's transfer was delivered")

      if (done.state !== 'failed') fail('outcome', `reverted on chain, shown as ${done.state}`)

      settledHashes.push(...op.bound)
    }

    const drawn = shuffle(cases, rng)
    const { first } = options
    const order = first ? [first, ...drawn.filter((c) => c !== first)] : drawn
    notes.order = order.join(',')

    for (const step of order) {
      if (step === 'bind-fault') await bindFault()
      else if (step === 'tamper') await tamper()
      else if (step === 'held') {
        const recipient = fresh()
        const amount = dollars(1 + rng.int(100))
        await held({ kind: 'transfer', amount, recipient }, recipient, 'held')
      } else if (step === 'paused') {
        await paused({ kind: 'transfer', amount: dollars(1 + rng.int(100)), recipient: fresh() })
      }
      else
        await held(
          { kind: 'redemption', amount: dollars(1 + rng.int(100)), alias: 'fake:savings' },
          controller,
          'reverted',
        )
    }

    // The wallet's finalized balance catches up with the chain's, whatever each case did.
    const onChain = chain.inspect.world().balance(demousd, owner)
    let shown: bigint | undefined

    for (let t = 0; t < 60 && shown !== onChain; t++) {
      shown = (await api.snapshot()).finalized?.units
      await sleep(1_000)
    }

    if (shown !== onChain) fail('outcome', `the wallet shows ${shown}, the chain holds ${onChain}`)

    // ------------------------------------------------------------ replay and budget
    const snapshot = async () =>
      JSON.stringify(
        await rows(`SELECT
          (SELECT json_agg(o.state ORDER BY o.id) FROM operations o) AS ops,
          (SELECT json_agg(a.state ORDER BY a.id) FROM signed_attempts a) AS attempts,
          (SELECT json_agg(b ORDER BY b.owner,b.day) FROM wallet_budget b) AS wallets,
          (SELECT json_agg(s ORDER BY s.payer) FROM sponsor_budget s) AS float,
          (SELECT count(*) FROM finalized_events) AS events,
          (SELECT count(*) FROM burn_payables) AS payables,
          (SELECT count(*) FROM delivery_receipts) AS deliveries`),
      )
    const writer = outbox(db, p, unread, {}, () => uuid(rng))
    const before = await snapshot()

    for (const hash of settledHashes) {
      const r = formatTransactionReceipt(
        chain.answer('eth_getTransactionReceipt', [hash]) as RpcTransactionReceipt,
      ) as unknown as Receipt

      for (const forged of [
        { ...r, from: fresh() },
        { ...r, logs: [] },
      ])
        if (!(await refusedBy(() => db.transaction((tx) => writer.reconcile(tx, forged)))))
          fail('replay', `a forged receipt of ${hash} was reconciled`)

      const again = await refusedBy(() => db.transaction((tx) => writer.reconcile(tx, r)))

      if (again) fail('replay', `the true receipt of ${hash} was refused: ${again}`)
    }

    const after = await snapshot()

    if (after !== before) fail('replay', `the ledger changed: ${before} -> ${after}`)

    let fees = 0n

    for (const hash of settledHashes)
      for (const l of chain.inspect.included(hash)?.logs ?? [])
        if (
          l.address.toLowerCase() === demousd &&
          l.topics[0] === transfer &&
          l.topics[2]?.toLowerCase() === word(Addresses.feeManager)
        )
          fees += BigInt(l.data)

    const spent = await rows(
      `SELECT coalesce(sum(spent),0)::text AS spent,coalesce(sum(reserved),0)::text AS r
      FROM wallet_budget`,
    )

    if (spent[0]!.r !== '0' || BigInt(spent[0]!.spent) !== fees)
      fail('budget', `spent ${spent[0]!.spent}, reserved ${spent[0]!.r}, fees on chain ${fees}`)
  }

  const run = await runService(cluster, seed, {
    journey,
    rewrite,
    storageMutant: mutant === 'ack-before-commit' ? mutant : undefined,
    log: options.log ?? new EventLog(),
    limitMs: 1_200_000,
  })

  for (const error of run.errors) violations.push(`the journey completes: ${error}`)

  for (const trip of run.trips) violations.push(`the C2 guard never trips: ${trip.what}`)

  return {
    seed,
    hash: run.hash,
    statements: run.statements,
    violations,
    broken: [...new Set(violations.map((v) => v.slice(0, v.indexOf(': '))))].sort(),
    notes,
  }
}

/** A receipt source the replay never reads (reconcile takes the receipt it is given). */
const unread = {
  chainId: () => Promise.reject(new Error('unread')),
  head: () => Promise.reject(new Error('unread')),
  blockHash: () => Promise.reject(new Error('unread')),
  receipt: () => Promise.reject(new Error('unread')),
}

async function refusedBy(work: () => Promise<unknown>) {
  try {
    await work()
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function shuffle<T>(items: readonly T[], r: Random): T[] {
  const out = [...items]

  for (let i = out.length - 1; i > 0; i--) {
    const j = r.int(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }

  return out
}
