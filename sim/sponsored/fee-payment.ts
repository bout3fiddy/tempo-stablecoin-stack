// The fee-payment world: sponsor-first Send and Redeem with the explicit demoUSD fee fallback.
// The service code runs unmodified: the real HTTP app (server/main/app.ts) with sponsoredService,
// a database migrated like the service (PGlite, or the PostgreSQL of DATABASE_URL), the real
// outbox, broadcast worker and scanner over the scripted Tempo history of world.ts. Only the
// chain's quote and preflight answers are scripted: each observes a new block with the
// scripted base fee, route and balances. The API journeys (fee-payment.database.test.ts) and the
// browser journeys (fee-payment.chromium.ts) both run on it.
import { Address as Ox, P256, PublicKey } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import { getAddress, isAddressEqual, keccak256, toHex, type Address, type Hex } from 'viem'
import type { Database } from '../../db/index.ts'
import { testDatabase } from '../../db/test-database.ts'
import { issueSession } from '../../server/identity/http.ts'
import { application } from '../../server/main/app.ts'
import type { Deployment } from '../../server/main/ports.ts'
import { sponsoredService } from '../../server/main/sponsored.ts'
import { createBank } from '../../server/payments/bank.ts'
import type { Operations } from '../../server/payments/operations.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { BlockedSender, UnsafeRoute, type Policy } from '../../server/relay/prepare.ts'
import { outgoingPausedReason } from '../../shared/protocol/fee-payment.ts'
import { publicPin } from '../../server/main/pin.ts'
import { deployment } from '../../web/deployment.ts'
import { review, type Review as WebReview } from '../../web/payments/review.ts'
import type { Terms } from '../../web/payments/terms.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { broadcastDue } from '../../server/submission/broadcast.ts'
import { payouts } from '../../server/workers/payout.ts'
import { scanner } from '../../server/workers/reconcile.ts'
import { system } from '../../shared/runtime/index.ts'
import { feeUnits } from '../../shared/units.ts'
import { assertion, deployment as worldDeployment, policy as worldPolicy } from './world.ts'
import { recipient, ScriptedChain, sponsorKey } from './world.ts'

export { recipient }

type Checks = Parameters<typeof sponsoredService>[4]

export const gas = 100_000n
export const tip = 1n
export const finalizedBalance = 10_000_000n // 10 demoUSD.
export const d: Deployment = { ...worldDeployment, maxFeeUnits: feeUnits(100n) }

/** The sponsor's per-gas cap. A base fee of half of it plus a little is clamped to it. */
export const cap = worldPolicy.feePerGasLimit
const scale = 1_000_000_000_000n
export const ceilingOf = (maxFeePerGas: bigint) => (gas * maxFeePerGas + scale - 1n) / scale
const seconds = () => Math.floor(Date.now() / 1000)

/** A JSON answer of the app. */
export interface Answer {
  status: number
  body: Record<string, any>
}

export class FeeWorld {
  readonly chain = new ScriptedChain(seconds())

  /** What the next quote and preflight observe; each observation is a new block, timed now. */
  readonly script = {
    baseFee: cap / 4n,
    authorized: true,
    paused: false,
    issuerGas: true,
    block: 100n,
  }
  readonly #at = new Map<bigint, number>()
  readonly sends: Hex[] = []
  readonly app: ReturnType<typeof application>
  readonly #ops: Operations
  readonly #writer: ReturnType<typeof outbox>
  readonly #scanPage: ReturnType<typeof scanner>
  readonly #payoutPass: ReturnType<typeof payouts>

  /** The wallet whose finalized balance is `finalizedBalance`; every other balance is zero. */
  owner: Address | null = null

  constructor(
    readonly db: Database,
    readonly origin: string,
  ) {
    const policy: Policy = {
      ...worldPolicy,
      origin,
      rpId: new URL(origin).hostname,
      quoteSeconds: 120,
      perOperation: d.maxFeeUnits,
      perWalletDay: feeUnits(1_000n),
    }
    const { ops, sponsored } = sponsoredService(
      db,
      d,
      policy,
      sponsorKey,
      this.#checks(),

      // Only the sponsor's corporate deposit (`back`) is reviewed for a mint here: it backs the
      // bank cash a redemption payout spends. No journey makes a wallet deposit.
      async (terms) => {
        if (terms.kind !== 'corporate_deposit') throw new Error('unexpected deposit')

        return {
          requestedAddress: terms.requestedAddress,
          resolvedReceiver: terms.requestedAddress,
          expectedDisposition: 'delivered' as const,
          blockHash: this.chain.hash(this.script.block),
        }
      },
      system,
    )
    this.#ops = ops
    const balanceAt = async (owner: Address) =>
      this.owner && isAddressEqual(owner, this.owner) ? finalizedBalance : 0n
    this.app = application(
      db,
      d,
      ops,
      balanceAt,
      { origin, rpId: policy.rpId, credential: 'x'.repeat(32), runtime: system },
      sponsored,
      undefined,
      undefined,
      new Diagnostics(() => {}, system),
    )
    this.#writer = outbox(db, d, this.chain, {}, () => crypto.randomUUID())
    this.#scanPage = scanner(db, d, this.chain, this.#writer.reconcile)
    this.#payoutPass = payouts(db, createBank(db, { id: () => crypto.randomUUID() }))
  }

  #observe() {
    const n = ++this.script.block
    this.#at.set(n, seconds())
    return n
  }

  #checks(): Checks {
    const { chain, script } = this
    return {
      quote: async (op) => {

        // The adapter's sender read (server/relay/chain.ts) refuses a paused sender first.
        if (script.paused) throw new BlockedSender(outgoingPausedReason)

        // The adapter's route read (server/relay/chain.ts) refuses an unconfirmed receiver.
        if (!script.authorized) throw new UnsafeRoute('delivery would be held or is uncertain')

        const n = this.#observe()
        return {
          gas,
          maxFeePerGas: script.baseFee * 2n + tip, // The adapter's market quote.
          maxPriorityFeePerGas: tip,
          nonce: Number(chain.nonce(op.owner, chain.height)),
          observedAt: this.#at.get(n)!,
          routing: {
            blockNumber: n,
            blockHash: chain.hash(n),
            receiver: op.kind === 'transfer' ? op.recipient : d.controller,
            authorized: true,
            blockedReason: 0,
          },
        }
      },
      preflight: async (r, payer, pin) => {
        if (script.paused) throw new BlockedSender(outgoingPausedReason)

        const n = pin ? pin.blockNumber : this.#observe()
        const tx = r.transaction
        return {
          blockNumber: n,
          blockHash: chain.hash(n),
          observedAt: this.#at.get(n)!,
          sponsorUnits: feeUnits(isAddressEqual(payer, d.sponsor) ? 1_000n : finalizedBalance),
          routeCapacityUnits: feeUnits(1_000n),
          issuerGasReady: script.issuerGas,
          simulationPassed: script.baseFee + tx.maxPriorityFeePerGas <= tx.maxFeePerGas,
        }
      },
    }
  }

  async query<R = Record<string, any>>(sql: string, args: unknown[] = []): Promise<R[]> {
    return (await this.db.transaction((tx) => tx.query(sql, args))).rows as R[]
  }

  /** The sponsor float, the sponsored day budgets and the operation count, in one read. */
  async budgets() {
    const [row] = await this.query<Record<string, string>>(
      `SELECT (SELECT coalesce(sum(reserved),0)::text FROM sponsor_budget) AS float,
      (SELECT coalesce(sum(reserved),0)::text FROM wallet_budget) AS reserved,
      (SELECT coalesce(sum(spent),0)::text FROM wallet_budget) AS spent,
      (SELECT count(*)::text FROM operations WHERE kind IN ('transfer','redemption')) AS operations,
      (SELECT count(*)::text FROM signed_attempts) AS attempts`,
    )
    return row!
  }

  /** One pass of the broadcast worker: every send is recorded, nothing is mined. */
  async broadcast() {
    await broadcastDue({
      ...this.#writer,
      network: {
        chainId: d.chainId,
        lookup: async () => 'absent',
        send: async (bytes) => {
          this.sends.push(bytes)
          return null
        },
      },
    })
  }

  async scan() {
    while (await this.#scanPage());
  }

  /** Mines the last sent transfer at a new finalized height, debiting `fee` from `payer`. */
  async mine(owner: Address, payer: Address, fee: bigint) {
    const n = this.chain.height + 1n
    this.chain.delivered(this.#lastHash(), n, owner, recipient, fee, payer)
    await this.#finalize(owner, n)
  }

  /**
   * Mines the last sent redemption at a new finalized height: the owner's pull, the controller's
   * Burn and Redeemed under the reference the ledger bound to that signed hash, and `payer`'s
   * `fee` debit. The scanner settles it into the burn payable.
   */
  async mineRedemption(owner: Address, payer: Address, fee: bigint) {
    const hash = this.#lastHash()
    const [op] = await this.query<{ reference: Hex }>(
      `SELECT o.reference FROM operations o JOIN signed_attempts a ON a.operation_id=o.id
      WHERE a.network_hash=$1 AND o.kind='redemption'`,
      [hash],
    )

    if (!op) throw new Error('The last send is not a signed redemption')

    const n = this.chain.height + 1n
    this.chain.redeemed(hash, n, owner, op.reference, fee, payer)
    await this.#finalize(owner, n)
  }

  /** Settles the last send's finalized receipt again, as a restarted or second worker would. */
  async replay() {
    const receipt = await this.chain.receipt(this.#lastHash())

    if (!receipt) throw new Error('No mined receipt to replay')

    await this.db.transaction((tx) => this.#writer.reconcile(tx, receipt))
  }

  /** One pass of the payout worker over the unpaid burn payables. */
  payout() {
    return this.#payoutPass()
  }

  /** The sponsor's simulated corporate deposit: bank cash that backs redemption payouts. */
  back(amount: string) {
    return this.#ops.corporateDeposit(crypto.randomUUID(), amount)
  }

  async cash() {
    const [row] = await this.query<{ cents: string }>(
      'SELECT cents::text FROM cash_position WHERE singleton',
    )
    return Number(row!.cents)
  }

  /** A redemption's settlement in one read: its attempts, burn, fee, payable and bank payout. */
  async redemption(id: string) {
    const [row] = await this.query<Record<string, string | null>>(
      `SELECT o.state,o.reference,o.cents::text,
      (SELECT count(*)::text FROM signed_attempts WHERE operation_id=o.id) AS attempts,
      (SELECT count(*)::text FROM finalized_events
        WHERE operation_id=o.id AND event_type='burn') AS burns,
      (SELECT string_agg(fields->>'from',',') FROM finalized_events
        WHERE operation_id=o.id AND event_type='fee') AS fee_payers,
      (SELECT count(*)::text FROM burn_payables WHERE operation_id=o.id) AS payables,
      (SELECT string_agg(id::text,',') FROM bank_movements
        WHERE operation_id=o.id AND kind='redemption') AS payouts
      FROM operations o WHERE o.id=$1 AND o.kind='redemption'`,
      [id],
    )

    if (!row) throw new Error('No such redemption')

    return row
  }

  #lastHash() {
    const bytes = this.sends.at(-1)

    if (!bytes) throw new Error('Nothing was sent')

    return keccak256(bytes)
  }

  async #finalize(owner: Address, n: bigint) {
    this.chain.lane(owner).moves.push(n)
    this.chain.height = n
    await this.scan()
  }
}

/** A world on a fresh database migrated like the service. */
export async function feeWorld(origin: string) {
  const { db, close } = await testDatabase()
  await migrateService(db, system.files)
  return { world: new FeeWorld(db, origin), close }
}

/** A wallet with a registered P-256 passkey and a session, talking to the app over HTTP. */
export class ApiWallet {
  cookie = ''

  constructor(
    readonly world: FeeWorld,
    readonly owner: Address,
    readonly key: Hex,
  ) {}

  static async register(world: FeeWorld, scalar: bigint) {
    const key = toHex(scalar, { size: 32 })
    const pub = P256.getPublicKey({ privateKey: key })
    const owner = Ox.fromPublicKey(pub).toLowerCase() as Address
    const rpId = new URL(world.origin).hostname
    await world.query('INSERT INTO credentials VALUES($1,$2,$3,$4,0)', [
      owner,
      PublicKey.toHex(pub, { includePrefix: false }),
      rpId,
      owner,
    ])
    const w = new ApiWallet(world, owner, key)
    w.cookie = await world.db.transaction(
      async (tx) => (await issueSession(tx, system.entropy, new Date(), owner)).value,
    )
    world.owner = owner
    return w
  }

  #headers(): Record<string, string> {
    return {
      Origin: this.world.origin,
      Cookie: '__Host-demousd-wallet=' + this.cookie,
      'X-Expected-Wallet': this.owner,
    }
  }

  async post(path: string, body: object, key: string = crypto.randomUUID()): Promise<Answer> {
    const res = await this.world.app.request(path, {
      method: 'POST',
      headers: { ...this.#headers(), 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : {} }
  }

  async get(path: string): Promise<Answer> {
    const res = await this.world.app.request(path, { headers: this.#headers() })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : {} }
  }

  request(kind: 'transfer' | 'redemption', fee?: 'wallet') {
    const terms =
      kind === 'transfer' ? { amount: '1', recipient } : { amount: '1.00', alias: 'fake:checking' }
    return this.post(`/api/${kind}s`, { ...terms, ...(fee && { feePayment: fee }) })
  }

  /**
   * The browser's own review of a projected operation (web/payments/review.ts), and the
   * passkey's signature over it: a 0x78 handoff for a sponsored quote, a final 0x76
   * transaction for a wallet-paid one.
   */
  review(op: Record<string, any>, terms: Terms) {
    const m = deployment(publicPin(d))
    return review(op.quote, { id: op.id, owner: getAddress(this.owner), terms }, m)
  }

  sign(reviewed: WebReview, signer: Hex = this.key): Hex {
    const { feePayer, ...fields } = reviewed.tx
    const tx: TxEnvelopeTempo.TxEnvelopeTempo = {
      ...fields,
      nonce: BigInt(fields.nonce),
      ...(feePayer ? { feePayerSignature: null, feeToken: undefined } : {}),
    }
    const signature = assertion(tx, signer, this.world.origin)
    return feePayer
      ? TxEnvelopeTempo.serialize(tx, { format: 'feePayer', sender: this.owner, signature })
      : TxEnvelopeTempo.serialize(tx, { signature })
  }

  bind(op: Record<string, any>, signed: Hex) {
    return this.post(`/api/operations/${op.id}/signature`, {
      signedTransaction: signed,
      quoteId: op.quote.quoteId,
    })
  }
}
