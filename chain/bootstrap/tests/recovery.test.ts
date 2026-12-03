import assert from 'node:assert/strict'
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import fc from 'fast-check'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  keccak256,
  toHex,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Abis, Addresses } from 'viem/tempo'
import { runs } from '../../../sim/budget.ts'
import { lpPlannerId } from '../../deploy/liquidity.ts'
import { liquidityMintCall } from '../../deploy/plans.ts'
import type { Client } from '../../deploy/network.ts'
import { dispatch } from '../cli.ts'
import { json, readPrivate } from '../files.ts'
import { Journal } from '../journal.ts'
import { base, envelope, rebuild, stages, type Review, type Stage } from '../policy.ts'
import { canonicalReceipt } from '../receipt.ts'
import {
  adminKey,
  cfg,
  compile,
  controller,
  head,
  key,
  lpCapability,
  network,
  receipt,
  token,
  treasuryKey,
} from './fixture.ts'

const c = base(cfg)
const signers = new Map<string, Hex>(
  [key, adminKey, treasuryKey].map((k) => [privateKeyToAccount(k).address, k]),
)
const contexts: Record<Stage, Review['context']> = {
  factory: {},
  controller: { token },
  roles: { token, controller, remove: [] },
  liquidity: { token, controller, lpPlannerId, lpCapability },
}

function scratch(prefix: string) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

function terms(s: Stage, context = contexts[s], plan = rebuild(s, c, context, compile)): Review {
  return {
    plan,
    context,
    nonce: s === 'controller' ? 1 : 0,
    nonceKey: 0,
    timestamp: Number(head.timestamp),
    validBefore: Number(head.timestamp) + 300,
    blockHash: head.hash,
    blockNumber: String(head.number),
    gas: '200000',
    maxPriorityFeePerGas: '1',
    maxFeePerGas: '1001',
  }
}

// Root-signed bytes of exactly the review's envelope, by the stage sender's key.
function signed(review: Review, tx = envelope(c, review.plan.step as Stage, review, compile)) {
  const privateKey = signers.get(review.plan.sender)!
  const signature = Secp256k1.sign({ privateKey, payload: TxEnvelopeTempo.getSignPayload(tx) })
  const bytes = TxEnvelopeTempo.serialize(tx, { signature: { type: 'secp256k1', signature } })
  return { bytes: bytes.toLowerCase() as Hex, hash: keccak256(bytes) }
}

// --------------------------------------------------------------------- receipt classification

type Shape =
  | { lookup: 'absent' }
  | { lookup: 'error'; secret: string }
  | {
      lookup: 'found'
      sameHash: boolean
      status: string
      height: number
      block: 'canonical' | 'fork' | 'error'
      secret: string
    }

const secret = fc.stringMatching(/^[0-9a-f]{8,16}$/).map((s) => `credentials-${s}`)
const shape: fc.Arbitrary<Shape> = fc.oneof(
  fc.constant({ lookup: 'absent' as const }),
  fc.record({
    lookup: fc.constant('error' as const),
    secret,
  }),
  fc.record({
    lookup: fc.constant('found' as const),
    sameHash: fc.boolean(),
    status: fc.constantFrom('success', 'reverted', '0x0', ''),
    height: fc.integer({ min: -3, max: 3 }),
    block: fc.constantFrom('canonical' as const, 'fork' as const, 'error' as const),
    secret,
  }),
)

// The documented classification, first failing check first: a receipt is usable only when it is
// found, names the hash, sits at or below the finalized height on the canonical block and
// succeeded. Absence never permits replacement and RPC failures never leak their detail.
function classify(s: Shape) {
  if (s.lookup === 'absent') return /^Error: Receipt not found: verify again/
  if (s.lookup === 'error') return /^Error: Receipt lookup failed:[^\n]+$/
  if (!s.sameHash) return /^Error: Unexpected receipt identity$/
  if (s.height > 0) return /^Error: Receipt pending finality: wait and verify$/
  if (s.block === 'error') return /^Error: Receipt block lookup failed: check RPC; do not send$/
  if (s.block === 'fork') return /^Error: Noncanonical receipt: reconcile$/
  if (s.status === 'reverted') return /^Error: Finalized transaction reverted/
  if (s.status !== 'success') return /^Error: Unknown receipt status$/
  return null
}

test('a receipt is usable only when found, finalized, canonical and successful', async () => {
  const hash = toHex(7, { size: 32 })
  await fc.assert(
    fc.asyncProperty(shape, async (s) => {
      const height = head.number
      const found = s.lookup === 'found' && {
        ...receipt(0, s.sameHash ? hash : head.hash),
        status: s.status,
        blockNumber: height + BigInt(s.height),
      }
      const client = {
        ...network(),
        getTransactionReceipt() {
          if (s.lookup === 'absent') throw new TransactionReceiptNotFoundError({ hash })
          if (s.lookup === 'error') throw Error(`private endpoint ${s.secret}`)
          return found
        },
        async getBlock({ blockNumber }: { blockNumber: bigint }) {
          if (s.lookup === 'found' && s.block === 'error') throw Error(`private ${s.secret}`)
          const fork = s.lookup === 'found' && s.block === 'fork'
          return { ...head, number: blockNumber, hash: fork ? hash : head.hash }
        },
      } as unknown as Client
      const expected = classify(s)
      const outcome = await canonicalReceipt(client, height, hash).then(
        (r) => ({ r }),
        (error: unknown) => ({ error: String(error) }),
      )

      if (expected === null) assert.deepEqual(outcome, { r: found })
      else {
        assert.ok('error' in outcome, 'refused')
        assert.match(outcome.error, expected)
        assert.ok('secret' in s ? !outcome.error.includes(s.secret) : true, 'no RPC detail')
      }
    }),
    { seed: 0x2ec1, numRuns: runs(60, 600) },
  )
})

// --------------------------------------------------------------------- legacy upgrade

const v1 = `CREATE TABLE deployment(id INTEGER PRIMARY KEY, config TEXT NOT NULL);
  CREATE TABLE review(op TEXT PRIMARY KEY,sender TEXT,lane INTEGER,nonce INTEGER,
    expiry INTEGER,terms TEXT, UNIQUE(sender,lane,nonce));
  CREATE TABLE attempt(op TEXT PRIMARY KEY REFERENCES review(op),bytes TEXT,hash TEXT UNIQUE);`

// Per stage: its legacy progress (0 none, 1 reviewed, 2 signed) when the backup is taken, and
// after later legacy writes that make that backup stale (at least one stage advances).
const progress = fc
  .tuple(
    ...stages.map(() =>
      fc.constantFrom([0, 0], [0, 1], [0, 2], [1, 1], [1, 2], [2, 2], [1, 1], [2, 2]),
    ),
  )
  .filter((rows) => rows.some(([before, after]) => before! < after!))

const orders = fc.shuffledSubarray([...stages], { minLength: 4 })

test('a legacy upgrade needs a backup of the current journal and keeps signed bytes', async () => {
  const reviews = Object.fromEntries(stages.map((s) => [s, terms(s)])) as Record<Stage, Review>
  const attempts = Object.fromEntries(stages.map((s) => [s, signed(reviews[s])]))

  await fc.assert(
    fc.asyncProperty(progress, orders, async (rows, order) => {
      const dir = scratch('demousd-legacy-')
      const vault = scratch('demousd-vault-')
      const path = join(dir, 'bootstrap.sqlite')
      const at = (phase: 0 | 1) =>
        new Map(order.map((s) => [s, rows[stages.indexOf(s)]![phase]!]))
      const write = (from: Map<Stage, number>, to: Map<Stage, number>) => {
        const legacy = new DatabaseSync(path)

        try {
          for (const s of order) {
            const r = reviews[s]

            if (from.get(s)! < 1 && to.get(s)! >= 1)
              legacy
                .prepare('INSERT INTO review VALUES(?,?,0,?,?,?)')
                .run(s, r.plan.sender, r.nonce, r.validBefore, json(r))

            if (from.get(s)! < 2 && to.get(s)! >= 2)
              legacy
                .prepare('INSERT INTO attempt VALUES(?,?,?)')
                .run(s, attempts[s]!.bytes, attempts[s]!.hash)
          }
        } finally {
          legacy.close()
        }
      }

      try {
        closeSync(openSync(path, 'wx', 0o600))
        const legacy = new DatabaseSync(path)
        legacy.exec(v1)
        legacy.prepare('INSERT INTO deployment VALUES(1,?)').run(json(cfg))
        legacy.close()
        const none = new Map(stages.map((s) => [s, 0]))
        write(none, at(0))
        await dispatch(['backup', join(vault, 'stale.sqlite')], dir)
        write(at(0), at(1))
        const before = readFileSync(path)

        // A backup that predates any legacy write is refused, and the journal is untouched.
        await assert.rejects(
          dispatch(['upgrade', join(vault, 'stale.sqlite')], dir),
          /Backup differs/,
        )
        assert.ok(readFileSync(path).equals(before), 'a refused upgrade changes nothing')
        assert.throws(() => new Journal(dir, undefined, compile), /Unsupported journal/)

        await dispatch(['backup', join(vault, 'current.sqlite')], dir)
        await dispatch(['upgrade', join(vault, 'current.sqlite')], dir)
        const db = new Journal(dir, undefined, compile)

        try {
          for (const [s, state] of at(1)) {
            assert.deepEqual(db.review(s), state ? reviews[s] : undefined, s)

            if (state === 2) {
              assert.equal(db.attempt(s).bytes, attempts[s]!.bytes)
              assert.equal(
                db.db.prepare('SELECT bytes FROM legacy_attempt WHERE op=?').get(s)?.bytes,
                attempts[s]!.bytes,
              )
            } else assert.throws(() => db.attempt(s), /Missing committed/)
          }
        } finally {
          db.db.close()
        }
      } finally {
        for (const d of [dir, vault]) rmSync(d, { recursive: true, force: true })
      }
    }),
    {
      seed: 0x1e6a,
      numRuns: runs(1, 25),
      // The reviewed-only factory journal whose attempt lands after the backup.
      examples: [[[[1, 2], [0, 0], [0, 0], [0, 0]], [...stages]]],
    },
  )
})

test('a failed journal lock surfaces its own cause and commits nothing', async () => {
  const dir = scratch('demousd-lock-')
  const db = new Journal(dir, cfg, compile)

  try {
    await fc.assert(
      fc.asyncProperty(
        fc.record({ reserve: fc.boolean(), rollback: fc.boolean(), failing: fc.boolean() }),
        fc.string({ minLength: 1 }),
        async (work, cause) => {
          await assert.rejects(
            db.lock(async () => {
              if (work.reserve) db.reserve('factory', terms('factory'))

              // A SQLite error may already have aborted the transaction.
              if (work.rollback) db.db.exec('ROLLBACK')

              if (work.failing)
                assert.throws(() => db.db.exec('DELETE FROM deployment'), /immutable/)

              throw Error(cause)
            }),
            (error: Error) => error.message === cause,
          )
          assert.equal(db.db.isTransaction, false)
          assert.equal(db.review('factory'), undefined)
        },
      ),
      { seed: 0x10c4, numRuns: runs(10, 200) },
    )
  } finally {
    db.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- legacy LP bytes

const approve = (units: bigint) => ({
  to: cfg.validatorToken,
  data: encodeFunctionData({
    abi: Abis.tip20,
    functionName: 'approve',
    args: [Addresses.feeManager, units],
  }),
})

// Reviews signed by an earlier planner: an approve-then-mint batch, or a context without the
// reviewed native LP capability (missing, another planner, or a capability that differs).
const legacyLp = fc.record({
  approve: fc.boolean(),
  context: fc.oneof(
    fc.constant<Review['context']>({ token, controller }),
    fc.constant<Review['context']>({ token, controller, lpPlannerId }),
    fc.constant<Review['context']>({ token, controller, lpPlannerId: 'v0', lpCapability }),
    fc
      .constantFrom(
        { implicitlyApproved: false },
        { controlApproved: true },
        { lpPlannerId: 'v0' },
        { token: controller },
        { validatorToken: controller },
        { feeManager: controller },
        { addressRegistry: controller },
        { chainId: 1 },
      )
      .map((patch) => ({
        token,
        controller,
        lpPlannerId,
        lpCapability: { ...lpCapability, ...patch } as typeof lpCapability,
      })),
  ),
})

test('legacy LP bytes can be retrieved but never replaced, expired or sent', async () => {
  await fc.assert(
    fc.asyncProperty(legacyLp, async ({ approve: withApprove, context }) => {
      const dir = scratch('demousd-legacy-lp-')
      const db = new Journal(dir, cfg)
      const sends: unknown[] = []

      try {
        const units = db.policy.liquidityUnits
        const calls = [
          ...(withApprove ? [approve(units)] : []),
          liquidityMintCall(db.policy, token, units),
        ]
        const review = terms('liquidity', context, {
          step: 'liquidity',
          chainId: 42431,
          atomic: true,
          sender: cfg.treasury as Address,
          feeToken: cfg.validatorToken,
          calls,
        })
        const tx = TxEnvelopeTempo.from({
          chainId: 42431,
          feeToken: cfg.validatorToken,
          calls,
          gas: 200000n,
          nonceKey: 0n,
          nonce: 0n,
          maxFeePerGas: 1001n,
          maxPriorityFeePerGas: 1n,
          validBefore: review.validBefore,
        })
        const { bytes, hash } = signed(review, tx)
        db.reserve('liquidity', review)
        db.db.prepare('INSERT INTO attempt VALUES(1,?,?)').run(bytes, hash)
        const client = {
          ...network(),
          sendRawTransaction: (q: unknown) => sends.push(q),
        } as unknown as Client
        const cli = (...args: string[]) => dispatch(args, dir, () => client)
        await assert.rejects(
          cli('submit', 'liquidity', join(dir, 'absent')),
          /Missing reviewed native LP capability/,
        )
        await assert.rejects(cli('expire', 'liquidity'), /Missing reviewed native LP capability/)
        assert.throws(() => db.reserve('liquidity', review), /unresolved reservation/)
        await cli('retrieve', 'liquidity', join(dir, 'original'))
        assert.equal(readPrivate(join(dir, 'original')).trim(), bytes)
        assert.deepEqual(db.stored('liquidity'), { bytes, hash, review })
        assert.equal(db.db.prepare('SELECT count(*) AS n FROM expired').get()?.n, 0)
        assert.deepEqual(sends, [])
      } finally {
        db.db.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }),
    {
      seed: 0x1b1d,
      numRuns: runs(1, 30),
      examples: [[{ approve: true, context: { token, controller } }]],
    },
  )
})
