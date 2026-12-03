import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { Secp256k1 } from 'ox'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  keccak256,
  toHex,
  zeroHash,
  type Hex,
} from 'viem'
import { runs } from '../../../sim/budget.ts'
import type { Client } from '../../deploy/network.ts'
import { Journal } from '../journal.ts'
import { prepare, expire } from '../execute.ts'
import { envelope, rebuild, type Review } from '../policy.ts'
import { cfg, compile, head, key, network, receipt } from './fixture.ts'

// What the finalized chain shows when the operator asks to release an unresolved reservation.
type View = {
  early: number // seconds the finalized head still lies before the review's expiry
  anchor: 'same' | 'hash' | 'timestamp' // the review's own block, as the node now reports it
  receipt: 'absent' | 'present' | 'error' // the stored hash's receipt lookup
  known: boolean // the node still knows the stored transaction
  finalized: number // the sender's finalized nonce
  pending: number // the sender's pending nonce
}

const clean: View = {
  early: 0,
  anchor: 'same',
  receipt: 'absent',
  known: false,
  finalized: 0,
  pending: 0,
}
const view: fc.Arbitrary<View> = fc.record({
  early: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 100 })),
  anchor: fc.constantFrom('same' as const, 'hash' as const, 'timestamp' as const),
  receipt: fc.constantFrom('absent' as const, 'present' as const, 'error' as const),
  known: fc.boolean(),
  finalized: fc.constantFrom(0, 0, 1, 2),
  pending: fc.constantFrom(0, 0, 1, 2),
})

// Each condition the release needs, violated alone.
const singles: View[] = [
  { ...clean, early: 1 },
  { ...clean, anchor: 'hash' },
  { ...clean, anchor: 'timestamp' },
  { ...clean, receipt: 'present' },
  { ...clean, receipt: 'error' },
  { ...clean, known: true },
  { ...clean, finalized: 1 },
  { ...clean, pending: 1 },
]

// The first unmet condition, in the order a release checks them. A reservation that was never
// signed has no hash to look up, so receipts and node knowledge cannot hold it back.
function refusal(v: View, signed: boolean) {
  if (v.early) return /Not expired at finalized head/
  if (v.anchor !== 'same') return /Approved review snapshot changed/
  if (signed && v.receipt === 'present') return /Stored hash has a receipt/
  if (signed && v.receipt === 'error') return /Receipt lookup failed/
  if (signed && v.known) return /Stored hash still known to node/
  if (v.finalized || v.pending) return /Nonce conflict/
  return null
}

// A later planner run, seen from a finalized head that either predates the recorded proof or
// replaced the proof block on a fork: neither may reuse the released nonce.
const stale = fc.oneof(
  fc.record({ kind: fc.constant('older' as const), depth: fc.integer({ min: 1, max: 5 }) }),
  fc.record({
    kind: fc.constant('fork' as const),
    hash: fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => toHex(b)),
  }),
)

test('a reservation is released only with a finalized proof that it can never land', async () => {
  const old = {
    ...head,
    number: head.number - 1n,
    hash: zeroHash,
    timestamp: head.timestamp - 300n,
  }

  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.array(view, { maxLength: 6 }),
      fc.array(stale, { maxLength: 3 }),
      async (signed, views, forks) => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'demousd-expiry-')))
        const db = new Journal(dir, cfg, compile)
        const plan = rebuild('factory', db.policy, {})
        const review: Review = {
          context: {},
          plan,
          nonceKey: 0,
          nonce: 0,
          gas: '65000',
          timestamp: Number(old.timestamp),
          validBefore: Number(head.timestamp),
          blockHash: old.hash,
          blockNumber: String(old.number),
          maxFeePerGas: '2010',
          maxPriorityFeePerGas: '1',
        }
        const output = { plan, blockNumber: String(head.number), blockHash: head.hash }
        const tx = envelope(db.policy, 'factory', review)
        const signature = Secp256k1.sign({
          privateKey: key,
          payload: TxEnvelopeTempo.getSignPayload(tx),
        })
        const bytes = TxEnvelopeTempo.serialize(tx, { signature: { type: 'secp256k1', signature } })
        const hash = keccak256(bytes)
        const client = (v: View) =>
          ({
            ...network(false),
            getBlock: ({ blockNumber }: { blockNumber?: bigint }) => {
              if (blockNumber === old.number) {
                if (v.anchor === 'hash') return { ...old, hash: head.hash }
                if (v.anchor === 'timestamp') return { ...old, timestamp: old.timestamp + 1n }
                return old
              }

              return { ...head, timestamp: head.timestamp - BigInt(v.early) }
            },
            getTransactionCount: ({ blockTag }: { blockTag?: string }) =>
              blockTag ? v.pending : v.finalized,
            getTransactionReceipt({ hash }: { hash: Hex }) {
              if (v.receipt === 'present') return receipt(0, hash)
              if (v.receipt === 'error') throw Error('secret')
              throw new TransactionReceiptNotFoundError({ hash })
            },
            getTransaction({ hash }: { hash: Hex }) {
              if (v.known) return { hash }
              throw new TransactionNotFoundError({ hash })
            },
          }) as unknown as Client
        const count = (table: string) =>
          db.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n

        try {
          db.reserve('factory', review)

          if (signed) db.import('factory', bytes, hash)
          else assert.throws(() => db.attempt('factory'), /Missing committed/)

          // One unresolved reservation holds its stage and its sender's lane.
          assert.throws(() => db.reserve('factory', review), /unresolved reservation/)
          assert.throws(
            () => db.reserve('controller', { ...review, nonce: 1 }),
            /unresolved reservation/,
          )

          for (const v of views) {
            const reason = refusal(v, signed)

            if (reason) {
              await assert.rejects(expire(client(v), db, 'factory'), reason)
              assert.equal(count('expired'), 0)
              assert.deepEqual(db.review('factory'), review)
            }
          }

          await expire(client(clean), db, 'factory')
          assert.equal(db.review('factory'), undefined)
          assert.equal(
            db.db.prepare('SELECT absentHash FROM expired').get()?.absentHash,
            signed ? hash : null,
          )
          assert.throws(() => db.db.exec('DELETE FROM expired'), /immutable/)
          assert.throws(() => db.import('factory', bytes, hash), /No review/)

          const send = (): never => assert.fail('a refused plan never sends')

          for (const fork of forks) {
            const candidate =
              fork.kind === 'older'
                ? { ...head, number: head.number - BigInt(fork.depth), hash }
                : { ...head, hash: fork.hash as Hex }
            const forked = {
              ...client(clean),
              getBlock: ({ blockNumber }: { blockNumber?: bigint }) =>
                blockNumber === undefined || blockNumber === candidate.number ? candidate : head,
              sendRawTransaction: send,
            } as unknown as Client
            await assert.rejects(
              prepare(forked, db, 'factory', {
                ...output,
                blockNumber: String(candidate.number),
                blockHash: candidate.hash,
              }),
              { message: 'Expiry proof no longer finalized and canonical' },
            )
            assert.equal(db.review('factory'), undefined)
            assert.equal(count('review'), 1)
          }

          // A canonical head after the proof gets a new generation on the same nonce.
          const fresh = await prepare(client(clean), db, 'factory', output)
          assert.equal(fresh.nonce, review.nonce)
          assert.ok(fresh.validBefore > review.validBefore)
          assert.throws(() => db.import('factory', bytes, hash), /mismatch/)
          const row = db.db.prepare('SELECT bytes FROM attempt').get()
          assert.equal(row?.bytes, signed ? bytes.toLowerCase() : undefined)
          assert.equal(count('review'), 2)
          assert.throws(() => db.attempt('factory'), /Missing committed/)
        } finally {
          db.db.close()
          rmSync(dir, { recursive: true, force: true })
        }
      },
    ),
    {
      seed: 0x6e7a,
      numRuns: runs(2, 40),
      examples: [
        [false, singles, [{ kind: 'older', depth: 1 }, { kind: 'fork', hash: keccak256('0x01') }]],
        [true, singles, [{ kind: 'older', depth: 1 }, { kind: 'fork', hash: keccak256('0x01') }]],
      ],
    },
  )
})
