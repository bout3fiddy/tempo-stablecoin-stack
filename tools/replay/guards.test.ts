// Guards of the live recovery runner (tools/replay, npm run recovery:live), as properties. They
// replace the example checks of tests/recovery/guards.test.ts and the delta check of
// tests/recovery/live-evidence.test.ts; the payment behaviour those runs observe is simulated
// (sim/faulted.ts process deaths, sim/outbox.ts). The runner works on real files, so these use a
// private temporary directory.
//   - admission (evidence.ts settings): a run starts only on the pinned local deployment, with
//     consent, loopback service and database, a manifest of the stated digest and seven distinct
//     wallets and contracts; any single deviation is refused;
//   - the browser permit (local-journey/browser.ts PaymentPermit): each path is armed once, a
//     write must be armed, its wallet header and exact create terms must match; a run journal is
//     never reopened (live.ts newRun);
//   - evidence files (evidence.ts save/load): a projection is written once, exclusively, and reads
//     back unchanged; an oversized one is refused;
//   - deltas (evidence.ts verifyDelta): a step's totals move by exactly its kind's deltas, and any
//     other movement is refused, naming the total.
// Mutations (documented one-off patches, each reverted): dropping the HOST check from
// launchSettings fails admission; not recording a used path in PaymentPermit.arm fails the
// permit; opening with 'w' instead of 'wx' in save fails evidence files; skipping the sponsor
// total in verifyDelta fails deltas.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import fc from 'fast-check'
import { toHex, type Address } from 'viem'
import { PaymentPermit } from '../local-journey/browser.ts'
import { createJournal } from '../local-journey/safety.ts'
import { amount, load, save, settings, verifyDelta, type Kind, type Totals } from './evidence.ts'
import { newRun } from './live.ts'

const kinds: Kind[] = ['deposit', 'redemption', 'transfer']
const runs = { numRuns: 40 }

function scratch(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'replay-guards-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let n = 0
  return () => {
    const sub = join(dir, String(n++))
    mkdirSync(sub, { mode: 0o700 })
    return sub
  }
}

// Seven distinct wallets: owner, recipient, token, controller, sponsor, issuer, fee token.
const wallets = fc
  .uniqueArray(fc.integer({ min: 1, max: 2 ** 31 }), { minLength: 7, maxLength: 7 })
  .map((ns) => ns.map((n) => toHex(n, { size: 20 }) as Address))

function admission(dir: string, w: Address[]) {
  const [owner, recipient, token, controller, sponsor, issuer, feeToken] = w as [
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
  ]
  const manifest = JSON.stringify({
    ready: true,
    schemaVersion: 1,
    chainId: 42431,
    decimals: 6,
    explorerBase: 'https://explore.testnet.tempo.xyz',
    token,
    controller,
    sponsor,
    state: { issuer },
    feeRoute: { validatorToken: feeToken },
    blockNumber: '1',
    blockHash: toHex(1, { size: 32 }),
  })
  const path = join(dir, 'manifest')
  writeFileSync(path, manifest)
  const env: Record<string, string> = {
    MANIFEST_PATH: path,
    RECOVERY_RUN_DIR: dir,
    RECOVERY_OWNER: owner,
    RECOVERY_RECIPIENT: recipient,
    RECOVERY_LIVE: 'moderato-42431-deposit2-redeem1-send1',
    RECOVERY_MANIFEST_SHA256: createHash('sha256').update(manifest).digest('hex'),
    JOURNEY_BUILD: 'a'.repeat(40),
    DATABASE_URL: 'postgresql://127.0.0.1/app',
    APP_ORIGIN: 'http://localhost:3000',
    HOST: '127.0.0.1',
  }
  return { env, owner, pinned: [token, controller, sponsor, issuer, feeToken] }
}

/** Single deviations from an admitted environment, each of which must be refused. */
const deviations: Record<string, string>[] = [
  { RECOVERY_LIVE: '' },
  { RECOVERY_LIVE: 'moderato-42431-deposit2-redeem1' },
  { APP_ORIGIN: 'http://example.test:3000' },
  { APP_ORIGIN: 'http://localhost:3001' },
  { APP_ORIGIN: 'http://127.0.0.1:3000' },
  { HOST: '0.0.0.0' },
  { HOST: 'localhost' },
  { DATABASE_URL: 'postgresql://127.0.0.1/app?host=db' },
  { DATABASE_URL: 'postgresql://db.example.test/app' },
  { DATABASE_URL: 'postgres://127.0.0.1/demousd_recovery' },
  { DATABASE_URL: 'mysql://127.0.0.1/app' },
  { RECOVERY_DATABASE_URL: 'postgresql://127.0.0.1/demousd_recovery' },
  { PGOPTIONS: '-c search_path=x' },
  { NODE_OPTIONS: '--inspect' },
  { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
  { JOURNEY_BUILD: 'a'.repeat(39) },
  { RECOVERY_RUN_DIR: 'relative/run' },
  { RECOVERY_MANIFEST_SHA256: '0'.repeat(64) },
]

test('a live run is admitted only on its pinned local deployment, consent and wallets', (t) => {
  const fresh = scratch(t)
  fc.assert(
    fc.property(wallets, fc.nat(4), (w, pick) => {
      const { env, owner, pinned } = admission(fresh(), w)
      assert.equal(settings(env).owner, owner)
      const wallet = [
        { RECOVERY_RECIPIENT: owner },
        { RECOVERY_RECIPIENT: pinned[pick]! },
        { RECOVERY_OWNER: pinned[pick]! },
      ]

      for (const change of [...deviations, ...wallet])
        assert.throws(() => settings({ ...env, ...change }), Error, JSON.stringify(change))
    }),
    { seed: 0x9a1, ...runs },
  )
})

const terms = (kind: Kind, recipient: Address): Record<string, string> =>
  kind === 'transfer'
    ? { amount: amount[kind], recipient }
    : { amount: amount[kind], alias: 'fake:checking' }
const wrongTerms = fc.constantFrom(
  'amount',
  'alias',
  'recipient',
  'extra',
  'wallet',
  'path',
  'none',
)

test('the browser permit allows each armed write once, with its exact terms', (t) => {
  const fresh = scratch(t)
  fc.assert(
    fc.property(
      wallets,
      fc.array(fc.record({ kind: fc.constantFrom(...kinds), wrong: wrongTerms }), {
        minLength: 1,
        maxLength: 4,
      }),
      (w, steps) => {
        const [owner, recipient] = w as [Address, Address]
        const journal = createJournal(fresh())

        try {
          for (const step of steps) {
            const permit = new PaymentPermit(journal, amount)
            const path = `/api/${step.kind}s`
            permit.arm(step.kind, owner, recipient)
            assert.throws(() => permit.arm(step.kind, owner, recipient), /Duplicate/)
            let body: Record<string, string> = terms(step.kind, recipient)
            const headers = {
              'x-expected-wallet': step.wrong === 'wallet' ? recipient : owner,
              'idempotency-key': '00000000-0000-4000-8000-000000000001',
            }

            if (step.wrong === 'amount') body = { ...body, amount: '20' }
            else if (step.wrong === 'alias' && step.kind !== 'transfer')
              body = { ...body, alias: 'fake:savings' }
            else if (step.wrong === 'recipient' && step.kind === 'transfer')
              body = { ...body, recipient: owner }
            else if (step.wrong === 'extra') body = { ...body, memo: 'x' }

            const altered =
              JSON.stringify(body) !== JSON.stringify(terms(step.kind, recipient)) ||
              step.wrong === 'wallet' ||
              step.wrong === 'path'
            const target = step.wrong === 'path' ? '/api/other' : path
            const consume = () => permit.consume(target, headers, JSON.stringify(body))

            if (altered) assert.throws(consume)
            else consume()

            // Consumed or refused, the write is spent: it is never allowed again.
            assert.throws(() => permit.consume(path, headers, JSON.stringify(body)), /Unarmed/)
            assert.throws(() => permit.arm(step.kind, owner, recipient), /Duplicate/)
          }
        } finally {
          journal.close()
        }
      },
    ),
    { seed: 0x9a2, ...runs },
  )

  // A run directory with a journal is never reopened.
  fc.assert(
    fc.property(fc.boolean(), (used) => {
      const dir = fresh()

      if (used) newRun(dir).close()

      if (used) assert.throws(() => newRun(dir))
      else newRun(dir).close()
    }),
    { seed: 0x9a3, numRuns: 10 },
  )
})

test('evidence is written once, exclusively, and reads back unchanged', (t) => {
  const fresh = scratch(t)
  const value = fc.dictionary(fc.string({ maxLength: 12 }), fc.jsonValue({ maxDepth: 2 }))
  fc.assert(
    fc.property(value, fc.stringMatching(/^[a-z][a-z-]{0,15}$/), (v, name) => {
      const dir = fresh()
      const data = JSON.stringify(v)

      if (data.length > 4096) return void assert.throws(() => save(dir, name, v))

      save(dir, name, v)
      assert.deepEqual(load(dir, name), JSON.parse(data))
      assert.throws(() => save(dir, name, v), /EEXIST/)
      assert.deepEqual(load(dir, name), JSON.parse(data))
    }),
    { seed: 0x9a4, ...runs },
  )
})

const totals = fc.record({
  cash: fc.bigInt({ min: 0n, max: 10n ** 9n }),
  supply: fc.bigInt({ min: 0n, max: 10n ** 13n }),
  owner: fc.bigInt({ min: 10n ** 7n, max: 10n ** 12n }),
  recipient: fc.bigInt({ min: 0n, max: 10n ** 12n }),
  fees: fc.bigInt({ min: 0n, max: 10n ** 9n }),
  sponsor: fc.bigInt({ min: 10n ** 7n, max: 10n ** 12n }),
  sources: fc.bigInt({ min: 0n, max: 1000n }),
})

test('a step moves the totals by exactly its kind, and any other movement is named', () => {
  const keys = ['cash', 'supply', 'owner', 'recipient', 'fees', 'sponsor', 'sources'] as const
  fc.assert(
    fc.property(
      totals,
      fc.constantFrom(...kinds),
      fc.bigInt({ min: 1n, max: 100_000n }),
      fc.option(
        fc.record({ key: fc.constantFrom(...keys), by: fc.bigInt({ min: -9n, max: 9n }) }),
      ),
      (before, kind, fee, off) => {
        const cash = { deposit: 200n, redemption: -100n, transfer: 0n }[kind]
        const sponsored = kind === 'deposit' ? 0n : fee
        const after = {
          cash: before.cash + cash,
          supply: before.supply + cash * 10_000n,
          owner: before.owner + (kind === 'deposit' ? 2_000_000n : -1_000_000n),
          recipient: before.recipient + (kind === 'transfer' ? 1_000_000n : 0n),
          fees: before.fees + sponsored,
          sponsor: before.sponsor - sponsored,
          sources: before.sources + (kind === 'transfer' ? 0n : 1n),
        }
        const text = (x: typeof after) =>
          Object.fromEntries(Object.entries(x).map(([k, v]) => [k, String(v)])) as unknown as Totals

        if (!off || off.by === 0n) return verifyDelta(kind, text(before), text(after), fee)

        const moved = { ...after, [off.key]: after[off.key] + off.by }
        assert.throws(
          () => verifyDelta(kind, text(before), text(moved), fee),
          new RegExp(`Wrong ${off.key} delta`),
        )
      },
    ),
    { seed: 0x9a5, numRuns: 200 },
  )
})
