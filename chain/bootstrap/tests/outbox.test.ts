import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import {
  getAddress,
  keccak256,
  toHex,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem'
import { TxEnvelopeTempo } from 'ox/tempo'
import { Secp256k1 } from 'ox'
import { generatePrivateKey } from 'viem/accounts'
import { runs } from '../../../sim/budget.ts'
import type { Client } from '../../deploy/network.ts'
import { factoryPlan } from '../../deploy/plans.ts'
import { base, envelope, verifyBlob, type Review } from '../policy.ts'
import { json, readPrivate, writePrivate } from '../files.ts'
import { prepare, submit, verified } from '../execute.ts'
import { Journal } from '../journal.ts'
import { backup, restore } from '../backup.ts'
import { dispatch } from '../cli.ts'
import { offline } from '../offline.ts'
import { cfg, compile, head, key, network, receipt } from './fixture.ts'

const asClient = (x: unknown) => x as Client
const scratch = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const address = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((b) => getAddress(toHex(b)) as Address)
const word = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => toHex(b))
const plan = factoryPlan(base(cfg))
const output = { plan, blockNumber: String(head.number), blockHash: head.hash }

// --------------------------------------------------------------------- generated inputs

// Planner output or an RPC that does not match the reviewed factory step at a finalized block.
type BadInput =
  | { kind: 'calls' | 'data' | 'chain' }
  | { kind: 'height'; above: number }
  | { kind: 'hash'; hash: Hex }
const badInput: fc.Arbitrary<BadInput> = fc.oneof(
  fc.constantFrom<BadInput>({ kind: 'calls' }, { kind: 'data' }, { kind: 'chain' }),
  fc.integer({ min: 1, max: 1000 }).map((above) => ({ kind: 'height' as const, above })),
  word.map((hash) => ({ kind: 'hash' as const, hash })),
)

// Offline signer requests it must refuse: an unapproved review digest, deployment pins that are
// not the review's, or the wrong number of arguments.
type BadSign =
  | { kind: 'digest'; digest: string }
  | { kind: 'pins'; token: Address }
  | { kind: 'args' }
const badSign: fc.Arbitrary<BadSign> = fc.oneof(
  fc.stringMatching(/^[0-9a-f]{64}$/).map((digest) => ({ kind: 'digest' as const, digest })),
  address.map((token) => ({ kind: 'pins' as const, token })),
  fc.constant({ kind: 'args' as const }),
)

// Signed bytes the journal must never import: another key, or any envelope field other than the
// reviewed one, signed by the stage's own key.
type Tx = TxEnvelopeTempo.TxEnvelopeTempo
type Forgery = { key: 'foreign' } | { key: 'stage'; edit: (tx: Tx, r: Review) => Tx; label: string }
const forgery: fc.Arbitrary<Forgery> = fc.oneof(
  fc.constant({ key: 'foreign' as const }),
  fc.constantFrom(
    { label: 'doubled calls', edit: (tx: Tx) => ({ ...tx, calls: [...tx.calls, ...tx.calls] }) },
    { label: 'validAfter', edit: (tx: Tx, r: Review) => ({ ...tx, validAfter: r.timestamp }) },
  ).map((f) => ({ key: 'stage' as const, ...f })),
  fc.integer({ min: 1, max: 10_000 }).map((d) => ({
    key: 'stage' as const,
    label: `validBefore+${d}`,
    edit: (tx: Tx, r: Review) => ({ ...tx, validBefore: r.validBefore + d }),
  })),
  address.map((feeToken) => ({
    key: 'stage' as const,
    label: 'feeToken',
    edit: (tx: Tx) => ({ ...tx, feeToken }),
  })),
  fc.bigInt({ min: 1n, max: 1000n }).map((nonceKey) => ({
    key: 'stage' as const,
    label: 'nonceKey',
    edit: (tx: Tx) => ({ ...tx, nonceKey }),
  })),
  fc
    .integer({ min: 1, max: 100_000 })
    .filter((n) => n !== cfg.chainId)
    .map((chainId) => ({
      key: 'stage' as const,
      label: 'chainId',
      edit: (tx: Tx) => ({ ...tx, chainId }),
    })),
  fc.bigInt({ min: 1n, max: 10n ** 9n }).map((n) => ({
    key: 'stage' as const,
    label: 'maxFeePerGas',
    edit: (tx: Tx) => ({ ...tx, maxFeePerGas: tx.maxFeePerGas! + n }),
  })),
  fc.bigInt({ min: 1n, max: 10n ** 6n }).map((n) => ({
    key: 'stage' as const,
    label: 'gas',
    edit: (tx: Tx) => ({ ...tx, gas: tx.gas! + n }),
  })),
)

// What happens after the attempt is committed: submissions whose reply is lost, or that land
// with the right or another hash in the reply (optionally against a node reporting the nonce
// already used), backups with restores, restarts, finality, verification, and receipts that are
// present but wrong.
const patches = [
  { status: 'reverted' },
  { transactionHash: head.hash },
  { blockHash: toHex(9, { size: 32 }) },
  { blockNumber: head.number + 1n },
  { logs: [] },
] as const
type Action =
  | { do: 'submit'; reply: 'lost' | 'land' | 'other'; busy: boolean }
  | { do: 'backup' | 'restart' | 'finalize' }
  | { do: 'verify'; where: 'live' | 'recovered' }
  | { do: 'bad'; patch: number }
const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    do: fc.constant('submit' as const),
    reply: fc.constantFrom('lost' as const, 'land' as const, 'other' as const),
    busy: fc.boolean(),
  }),
  fc.record({ do: fc.constantFrom('backup' as const, 'restart' as const, 'finalize' as const) }),
  fc.record({
    do: fc.constant('verify' as const),
    where: fc.constantFrom('live' as const, 'recovered' as const),
  }),
  fc.record({ do: fc.constant('bad' as const), patch: fc.integer({ min: 0, max: 4 }) }),
)

const misreported: Action = { do: 'submit', reply: 'other', busy: false }

// The original plan -> isolated signer -> durable import -> lost reply -> recovery journey.
const journey: [BadInput[], BadSign[], Forgery[], Action[]] = [
  [{ kind: 'calls' }, { kind: 'chain' }, { kind: 'height', above: 1 }],
  [{ kind: 'digest', digest: '0'.repeat(64) }, { kind: 'pins', token: cfg.issuer as Address }],
  [
    { key: 'foreign' },
    {
      key: 'stage',
      label: 'doubled',
      edit: (tx) => ({ ...tx, calls: [...tx.calls, ...tx.calls] }),
    },
    {
      key: 'stage',
      label: 'validBefore',
      edit: (tx, r) => ({ ...tx, validBefore: r.validBefore + 1 }),
    },
    { key: 'stage', label: 'feeToken', edit: (tx) => ({ ...tx, feeToken: cfg.admin as Address }) },
    { key: 'stage', label: 'nonceKey', edit: (tx) => ({ ...tx, nonceKey: 2n }) },
    { key: 'stage', label: 'chainId', edit: (tx) => ({ ...tx, chainId: 1 }) },
    { key: 'stage', label: 'validAfter', edit: (tx, r) => ({ ...tx, validAfter: r.timestamp }) },
    { key: 'stage', label: 'maxFeePerGas', edit: (tx) => ({ ...tx, maxFeePerGas: 1n }) },
  ],
  [
    { do: 'submit', reply: 'lost', busy: false },
    { do: 'backup' },
    { do: 'verify', where: 'recovered' },
    { do: 'restart' },
    { do: 'submit', reply: 'lost', busy: false },
    { do: 'restart' },
    { do: 'submit', reply: 'land', busy: true },
    { do: 'submit', reply: 'land', busy: false },
    { do: 'finalize' },
    { do: 'verify', where: 'recovered' },
    { do: 'submit', reply: 'land', busy: false },
    ...patches.map((_, patch) => ({ do: 'bad' as const, patch })),
  ],
]

// --------------------------------------------------------------------- the outbox property

// A stage is reserved once, from exactly the reviewed plan at a finalized block. Only bytes the
// offline signer produced from the approved review, signed by the stage's key, are committed,
// and then never changed. Every broadcast is exactly those committed bytes, already visible to
// another journal connection, and happens only with an independent backup of the journal, only
// before the transaction landed and only while the sender's nonce is unused. A backup restores
// the same bytes. Once the receipt is final every submission reports it and sends nothing.
test('a stage broadcasts only its committed bytes and recovers them exactly', async (t) => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(badInput, { maxLength: 4 }),
      fc.array(badSign, { maxLength: 3 }),
      fc.array(forgery, { maxLength: 4 }),
      fc.array(action, { maxLength: 12 }),
      async (inputs, signs, forgeries, actions) => {
        const dir = scratch('demousd-outbox-')
        const path = (name: string) => join(dir, name)
        const copies = scratch('demousd-backup-')
        const recovery = scratch('demousd-restore-')
        const snapshot = join(copies, 'before-send.sqlite')
        let db = new Journal(dir, cfg, compile)
        const net = {
          landed: false,
          visible: false,
          busy: false,
          reply: 'lost' as 'lost' | 'land' | 'other',
          patch: undefined as (typeof patches)[number] | undefined,
        }
        const sent: { bytes: Hex; committed: string }[] = []
        const live = {
          ...network(),
          async readContract(q: Parameters<ReturnType<typeof network>['readContract']>[0]) {
            if (q.functionName === 'isTIP20' && net.landed) return true

            return network(false).readContract(q)
          },
          getTransactionCount: async () => (net.landed || net.busy ? 1 : 0),
          async getTransactionReceipt({ hash }: { hash: Hex }) {
            if (net.patch) return { ...receipt(0, hash), ...net.patch }

            if (!net.visible) throw new TransactionReceiptNotFoundError({ hash })

            return receipt(0, hash)
          },
          async sendRawTransaction({ serializedTransaction }: { serializedTransaction: Hex }) {
            const observer = new Journal(dir)

            try {
              const committed = observer.attempt('factory').bytes
              sent.push({ bytes: serializedTransaction, committed })
            } finally {
              observer.db.close()
            }

            if (net.reply === 'lost') throw Error('RPC response lost')

            // It lands; a node may still answer with some other hash.
            net.landed = true
            return net.reply === 'other' ? head.hash : keccak256(serializedTransaction)
          },
        }
        const client = asClient(live)
        const send = () => submit(client, db, 'factory', snapshot)

        try {
          // Planner output that is not the reviewed step reserves nothing.
          for (const input of inputs) {
            const k = input.kind
            const call = plan.calls[0]!
            const changed =
              k === 'calls'
                ? { ...output, plan: { ...plan, calls: [] } }
                : k === 'data'
                  ? { ...output, plan: { ...plan, calls: [{ ...call, data: `${call.data}00` }] } }
                  : k === 'height'
                    ? { ...output, blockNumber: String(head.number + BigInt(input.above)) }
                    : k === 'hash'
                      ? { ...output, blockHash: input.hash }
                      : output
            const rpc = k === 'chain' ? asClient({ ...live, getChainId: () => 1 }) : client
            await assert.rejects(
              prepare(rpc, db, 'factory', changed),
              k === 'calls' || k === 'data' ? /plan mismatch/ : /./,
            )
            assert.equal(db.review('factory'), undefined)
          }

          // A second connection cannot reserve while the journal is locked.
          const other = new Journal(dir)

          try {
            await db.lock(async () => {
              await assert.rejects(prepare(client, other, 'factory', output), /locked/)
              assert.equal(other.review('factory'), undefined)
            })
          } finally {
            other.db.close()
          }

          const r = await prepare(client, db, 'factory', output)
          await assert.rejects(send(), /Missing committed/)
          await assert.rejects(prepare(client, db, 'factory', output), /already reserved/)
          assert.deepEqual(db.review('factory'), r)

          // The isolated signer signs only the approved review for its own deployment pins.
          writePrivate(path('cfg'), json(cfg))
          writePrivate(path('review'), json(r))
          writePrivate(path('pins'), '{}')
          writePrivate(path('key'), key)
          const digest = createHash('sha256')
            .update(json(r) + '\n')
            .digest('hex')
          const sign = (sha: string, pins = 'pins', out = path('signed')) => [
            'sign',
            'factory',
            path('cfg'),
            path(pins),
            path('review'),
            sha,
            path('key'),
            out,
          ]

          for (const [i, s] of signs.entries()) {
            if (s.kind === 'digest' && s.digest !== digest)
              assert.throws(() => offline(sign(s.digest)), /digest/)
            else if (s.kind === 'pins') {
              writePrivate(path(`pins-${i}`), json({ token: s.token }))
              assert.throws(() => offline(sign(digest, `pins-${i}`)), /mismatch/)
            } else if (s.kind === 'args')
              assert.throws(() => offline(sign(digest).slice(0, -1)), /Expected sign/)

            assert.ok(!existsSync(path('signed')))
          }

          const printed = t.mock.method(console, 'log', () => {})

          try {
            offline(sign(digest))
          } finally {
            printed.mock.restore()
          }

          const raw = readPrivate(path('signed')).trim() as Hex
          assert.deepEqual(printed.mock.calls.map((c) => c.arguments), [[keccak256(raw)]])

          // Only those bytes are committed, once, and the committed attempt never changes.
          const tx = envelope(base(cfg), 'factory', r)

          for (const f of forgeries) {
            const altered = f.key === 'foreign' ? tx : f.edit(tx, r)
            const signature = Secp256k1.sign({
              privateKey: f.key === 'foreign' ? generatePrivateKey() : key,
              payload: TxEnvelopeTempo.getSignPayload(altered),
            })
            const bytes = TxEnvelopeTempo.serialize(altered, {
              signature: { type: 'secp256k1', signature },
            })
            assert.throws(() => db.import('factory', bytes, keccak256(bytes)))
          }

          assert.throws(() => db.import('factory', raw, head.hash), /approved signer hash/)
          assert.throws(() => db.attempt('factory'), /Missing committed/)
          const storedHash = db.import('factory', raw, keccak256(raw))
          assert.equal(db.import('factory', raw, storedHash), storedHash)
          assert.throws(() => db.db.exec('DELETE FROM attempt'), /immutable/)
          assert.throws(() => db.db.exec('REPLACE INTO attempt SELECT * FROM attempt'), /immutable/)
          assert.throws(() => db.db.exec('UPDATE review SET expiry=1'), /immutable/)
          await assert.rejects(verified(client, db, 1), /Receipt not found/)

          let backedUp = false
          let restored = false
          let sends = 0
          const reopen = () => {
            db.db.close()
            db = new Journal(dir, undefined, compile)
          }

          for (const a of actions) {
            if (a.do === 'restart') reopen()
            else if (a.do === 'finalize') net.visible = net.landed
            else if (a.do === 'backup' && !backedUp) {
              db.db.close()
              const snapshotDigest = backup(dir, snapshot)
              assert.throws(() => restore(recovery, snapshot, 'wrong digest'), /digest/)
              restore(recovery, snapshot, snapshotDigest)
              assert.throws(() => restore(recovery, snapshot, snapshotDigest), /empty/)
              const recovered = new Journal(recovery, undefined, compile)
              assert.equal(recovered.attempt('factory').bytes, raw)
              recovered.db.close()
              db = new Journal(dir, undefined, compile)
              backedUp = restored = true
            } else if (a.do === 'verify') {
              if (a.where === 'recovered' && !restored) continue

              const check =
                a.where === 'live'
                  ? verified(client, db, 1)
                  : dispatch(['verify', 'factory'], recovery, () => client)

              if (net.visible) await check
              else await assert.rejects(check, /Receipt not found/)
            } else if (a.do === 'bad') {
              net.patch = patches[a.patch]

              try {
                await assert.rejects(send())
              } finally {
                net.patch = undefined
              }
            } else if (a.do === 'submit') {
              net.reply = a.reply
              net.busy = a.busy

              try {
                if (net.visible) {
                  assert.equal((await send()).finalized?.hash, storedHash)
                } else if (!backedUp) {
                  await assert.rejects(send()) // No independent snapshot, no send.
                } else if (net.landed) {
                  await assert.rejects(send(), /already exists/)
                } else if (a.busy) {
                  await assert.rejects(send(), /Nonce conflict/)
                } else if (a.reply === 'lost') {
                  sends++
                  await assert.rejects(send(), /outcome unknown/)
                } else if (a.reply === 'other') {
                  sends++
                  await assert.rejects(send(), /Unexpected RPC hash/)
                } else {
                  sends++
                  assert.deepEqual(await send(), { submitted: storedHash })
                }
              } finally {
                net.busy = false
              }
            }

            assert.equal(sent.length, sends)
            assert.equal(db.stored('factory').bytes, raw)
          }

          // Heal: back up, land and finalize; then every submission reports the receipt.
          if (!backedUp) {
            db.db.close()
            backup(dir, snapshot)
            db = new Journal(dir, undefined, compile)
          }

          if (!net.landed) {
            net.reply = 'land'
            await send()
            sends++
          }

          net.visible = true
          assert.equal((await send()).finalized?.hash, storedHash)
          assert.equal((await verified(client, db, 1)).receipts.factory?.hash, storedHash)
          await assert.rejects(prepare(client, db, 'factory', output), /already reserved/)
          assert.equal(sent.length, sends)
          assert.ok(sent.filter((s) => s.bytes === raw).length === sends, 'only committed bytes')

          for (const s of sent) assert.equal(s.committed, s.bytes, 'committed before the RPC')
        } finally {
          db.db.close()

          for (const d of [dir, recovery, copies]) rmSync(d, { recursive: true, force: true })
        }
      },
    ),
    {
      seed: 0x0b0c,
      numRuns: runs(1, 30),
      // The journey, then a node that lands the bytes but answers with another hash.
      examples: [journey, [[], [], [], [{ do: 'backup' }, misreported]]],
    },
  )
})

// --------------------------------------------------------------------- the signer CLI

// The real entry point, in its own process: it prints only the signed hash, only for the approved
// review with its own pins, writes the blob only then, and never echoes the key or the blob.
test('the isolated signer process signs only the approved review, printing its hash', () => {
  const dir = scratch('demousd-signer-')
  const path = (name: string) => join(dir, name)
  const r: Review = {
    context: {},
    plan,
    blockNumber: String(head.number),
    blockHash: head.hash,
    timestamp: Number(head.timestamp),
    nonce: 0,
    nonceKey: 0,
    validBefore: Number(head.timestamp) + 300,
    gas: '65000',
    maxFeePerGas: '2010',
    maxPriorityFeePerGas: '1',
  }

  try {
    writePrivate(path('cfg'), json(cfg))
    writePrivate(path('review'), json(r))
    writePrivate(path('pins'), '{}')
    writePrivate(path('key'), key)
    writePrivate(path('wrong-pins'), json({ token: cfg.issuer }))
    const approved = createHash('sha256')
      .update(json(r) + '\n')
      .digest('hex')

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 1_000_000 }),
        (digestOk, pinsOk, n) => {
          const out = path(`signed-${n}`)

          if (existsSync(out)) return

          const run = spawnSync(
            process.execPath,
            [
              '--import',
              'tsx',
              'chain/bootstrap/offline.ts',
              'sign',
              'factory',
              path('cfg'),
              path(pinsOk ? 'pins' : 'wrong-pins'),
              path('review'),
              digestOk ? approved : createHash('sha256').update(String(n)).digest('hex'),
              path('key'),
              out,
            ],
            { encoding: 'utf8' },
          )
          const ok = digestOk && pinsOk
          assert.equal(run.status, ok ? 0 : 1, run.stderr)
          assert.equal(existsSync(out), ok)

          for (const text of [run.stdout, run.stderr]) assert.ok(!text.includes(key.slice(2)))

          if (!ok) return void assert.equal(run.stdout, '')

          const raw = readPrivate(out).trim() as Hex
          assert.equal(run.stdout.trim(), keccak256(raw))
          assert.ok(!run.stderr.includes(raw.slice(2)))
          assert.deepEqual(verifyBlob(base(cfg), 'factory', r, raw), {
            bytes: raw,
            hash: keccak256(raw),
          })
        },
      ),
      { seed: 0x519e, numRuns: runs(1, 6), examples: [[true, true, 0]] },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
