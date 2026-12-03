// Ledger rules the simulated service cannot reach through its API, as properties over the payments
// module on real PostgreSQL (a clone of the simulation's migrated template), with generated
// inputs. Each case gets its own clone and its own clock; the relay and route review are the
// module's ports, given generated answers.
//   - Legacy rows: no current code path writes them (the format moved on), so they are written
//     here, generated from a real prepared transfer or deposit with one legacy difference each.
//     A legacy row stays readable and unchanged, is never quoted, locked or signed, and
//     quarantines its owner's lane; only a provably expired, unsigned row is released, and only
//     past its validity. Legacy funding replays as itself and never reaches the mint signer.
//   - Delivery evidence: a held delivery is recorded once (replays idempotent), conflicting or
//     invalid evidence is refused, and it never becomes a user credit, a payable or a payout;
//     a delivery to another receiver than reviewed is recorded as such, leaves the review as it
//     was, and closes the operation for signing.
//   - Refusals before any write: the sponsor's wallet cannot open a public operation; a relay
//     quote outside its validity, or a route review of a zero receiver, refuses the create.
// MUTANT: the one-off patches in the plan's S8 note (a lane check that ignores quarantine, an
// expiry that releases any legacy row, an issuer that signs legacy references, an idempotent
// replay that ignores a changed guard witness) each fail a property here.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fc from 'fast-check'
import pg from 'pg'
import { encodeAbiParameters, keccak256, parseAbiParameters, zeroAddress, type Address } from 'viem'
import { postgres, type Database, type Sql } from '../../../db/index.ts'
import { system } from '../../../shared/runtime/index.ts'
import { browserQuote } from '../../../server/payments/quotes.ts'
import {
  createBank,
  createOperations,
  lockPrepared,
  PaymentError,
  recordVerifiedDelivery,
  type Operation,
  type PaymentsConfig,
  type VerifiedDelivery,
} from '../../../server/payments/index.ts'
import { issuerEntry, type FundedMint } from '../../../server/submission/outbox.ts'
import { runs } from '../../budget.ts'
import { Cluster } from '../../storage.ts'
import { cents as bankCents, feeUnits, tokenUnits } from '../../../shared/units.ts'

const url = process.env.SIM_DATABASE_URL ?? process.env.DATABASE_URL
let cluster: Cluster

before(async () => {
  assert.ok(url, 'set DATABASE_URL to a PostgreSQL 18 server (npm run check provides one)')
  cluster = await Cluster.open(url)
})

after(() => cluster?.close())

const addr = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`
const hash = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`
const status = (code: number) => (e: unknown) => e instanceof PaymentError && e.status === code
const refusedWith = async (code: number, run: () => Promise<unknown>) => {
  try {
    await run()
  } catch (error) {
    return status(code)(error)
  }

  return false
}

/** A ledger of its own: a template clone, a pool whose transactions read the case's clock. */
async function ledger(start: number) {
  const name = await cluster.create()
  const pool = new pg.Pool({
    connectionString: cluster.connectionString(name),
    max: 4,
    options: '-c search_path=public,pg_catalog -c TimeZone=UTC',
  })
  // Dropping the clone ends its idle connections; that is the end of the case, not a failure.
  pool.on('error', () => {})
  let clock = start
  const base = postgres(pool)
  const db: Database = {
    transaction: (work) =>
      base.transaction(async (tx) => {
        await tx.query("SELECT set_config('sim.now',$1,true),set_config('sim.clock',$1,true)", [
          String(clock),
        ])
        return work(tx)
      }),
  }
  let seq = 0
  const config: PaymentsConfig = {
    db,
    runtime: system,
    now: () => new Date(clock),
    id: () => `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, '0')}`,
    chainId: 42431,
    token: addr(10),
    controller: addr(11),
    sponsorWallet: addr(12),
    reviewRoute: async ({ requestedAddress }) => ({
      requestedAddress,
      resolvedReceiver: requestedAddress,
      blockHash: hash(1),
      expectedDisposition: 'delivered',
    }),
    relay: {
      prepare: async () => ({
        nonce: '42',
        nonceKey: '3',
        generation: 1,
        quoteId: `00000000-0000-4000-9000-${(++seq).toString(16).padStart(12, '0')}`,
        validAfter: Math.floor(clock / 1000),
        gas: '210000',
        maxFeePerGas: '10',
        maxPriorityFeePerGas: '1',
        maxFeeUnits: '1',
        validBefore: Math.floor(clock / 1000) + 60,
      }),
    },
  }
  const sql = async (text: string, args: unknown[] = []) =>
    (await db.transaction((tx) => tx.query(text, args))).rows
  return {
    db,
    config,
    ops: createOperations(config),
    sql,
    advance: (ms: number) => {
      clock += ms
    },
    async close() {
      await pool.end()
      await cluster.drop(name)
    },
  }
}
type Ledger = Awaited<ReturnType<typeof ledger>>

const totals = (l: Ledger) =>
  l.sql(`SELECT (SELECT count(*)::int FROM operations) AS ops,
    (SELECT count(*)::int FROM bank_movements) AS bank,
    (SELECT cents::int FROM cash_position WHERE singleton) AS cash,
    (SELECT count(*)::int FROM funded_obligations) AS obligations,
    (SELECT count(*)::int FROM mint_jobs) AS jobs,
    (SELECT count(*)::int FROM signed_attempts) AS attempts`)

// The reference before the reviewed format: the literal kind and a string UUID.
function legacyRef(config: PaymentsConfig, kind: string, id: string) {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('string,uint256,address,string,string'), [
      'demousd:v1',
      BigInt(config.chainId),
      config.controller,
      kind,
      id.toLowerCase(),
    ]),
  )
}

// ---------------------------------------------------------------------------- legacy lanes

/** Rows of an older intent format, and what the release rule must do with each past expiry. */
const legacyRows = {
  // Unversioned, no start, consistent deadline, unsigned: the only one provably expired.
  unsigned: { releases: true },
  'closed attempt': { releases: false },
  'finalized log': { releases: false },
  'mismatched deadline': { releases: false },
  'string deadline': { releases: false },
  'fractional deadline': { releases: false },
  'missing deadline': { releases: false },
  'created at expiry': { releases: false },
  'start past deadline': { releases: false },
  'future version': { releases: false },
  'string version': { releases: false },
} as const
type LegacyRow = keyof typeof legacyRows

async function writeLegacy(l: Ledger, seed: Operation, owner: Address, kind: LegacyRow) {
  const base = seed.intent!
  const id = l.config.id!()
  const versioned = kind === 'future version' || kind === 'string version'
  const intent = {
    ...base,
    operationId: id,
    reference: legacyRef(l.config, 'transfer', id),
    wallet: owner,
    nonceKey: '0',
    formatVersion: kind === 'future version' ? 2 : kind === 'string version' ? '1' : undefined,
    validAfter: versioned ? base.validAfter : kind === 'start past deadline' ? base.validBefore + 1 : undefined,
    generation: undefined,
    quoteId: undefined,
    ...(kind === 'mismatched deadline' && { validBefore: base.validBefore + 1 }),
    ...(kind === 'string deadline' && { validBefore: String(base.validBefore) }),
    ...(kind === 'fractional deadline' && { validBefore: base.validBefore + 0.5 }),
    ...(kind === 'missing deadline' && { validBefore: undefined }),
  }
  const expiry = new Date((base.validBefore + (kind === 'fractional deadline' ? 0.5 : 0)) * 1000)
  await l.db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO operations(id,owner,kind,request_key,chain_id,controller,token,
      reference,units,recipient,state,intent,expires_at,created_at,reviewed_route)
      SELECT $1,$2,kind,'old',chain_id,controller,token,$3,units,recipient,state,$4,$5,$6,
      reviewed_route FROM operations WHERE id=$7`,
      [id, owner, intent.reference, JSON.stringify(intent), expiry,
        kind === 'created at expiry' ? expiry : seed.createdAt, seed.id],
    )

    if (kind === 'closed attempt')
      await tx.query(
        `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,signed_bytes,
        network_hash,expires_at,closed_at) SELECT id,id,chain_id,owner,0,(intent->>'nonce')::numeric,
        '\\x760102'::bytea,$2,expires_at,expires_at FROM operations WHERE id=$1`,
        [id, keccak256('0x760102')],
      )

    if (kind === 'finalized log')
      await tx.query(
        `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,block_hash,
        event_type,fields,operation_id) SELECT chain_id,token,$2,0,1,$3,'transfer','{}',id
        FROM operations WHERE id=$1`,
        [id, hash(2), hash(1)],
      )
  })
  return id
}

test('a legacy lane is never quoted or signed, and only a provably expired one is released', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.constantFrom(...(Object.keys(legacyRows) as LegacyRow[])), {
        minLength: 1,
        maxLength: 6,
      }),
      fc.integer({ min: 61_000, max: 600_000 }),
      fc.integer({ min: 1, max: 99 }),
      async (kinds, past, units) => {
        const l = await ledger(Date.UTC(2026, 0, 1) + units * 1000)

        try {
          const send = { amount: String(units), recipient: addr(2) }
          const seed = await l.ops.create(addr(1), 'transfer', 'seed', send)
          const rows = new Map<LegacyRow, Operation>()

          for (const [n, kind] of kinds.entries()) {
            const owner = addr(100 + n)
            const id = await writeLegacy(l, seed, owner, kind)
            const op = await l.ops.status(owner, id)
            assert.equal(op.state, 'prepared')
            assert.throws(() => browserQuote(op, l.config, l.config.now!()), status(409), kind)
            assert.ok(await refusedWith(409, () => l.ops.create(owner, 'transfer', 'old', send)), kind)
            assert.ok(await refusedWith(409, () => l.ops.create(owner, 'transfer', 'new', send)), kind)
            assert.ok(
              await refusedWith(409, () =>
                l.db.transaction((tx) => lockPrepared(tx, owner, id, l.config.now!, l.config, 'x')),
              ),
              kind,
            )
            assert.deepEqual(await l.ops.status(owner, id), op, `${kind} changed when read`)
            rows.set(kind, op)
          }

          const before = await totals(l)
          l.advance(past)

          for (const [kind, op] of rows) {
            if (legacyRows[kind].releases) {
              assert.equal((await l.ops.create(op.owner, 'transfer', 'new', send)).state, 'prepared')
              assert.deepEqual(await l.ops.create(op.owner, 'transfer', 'old', send), {
                ...op,
                state: 'expired',
              })
              continue
            }

            assert.ok(await refusedWith(409, () => l.ops.create(op.owner, 'transfer', 'new', send)), kind)
            assert.deepEqual(await l.ops.status(op.owner, op.id), op, `${kind} changed past expiry`)
          }

          const released = kinds.filter((k) => legacyRows[k].releases).length
          assert.deepEqual(await totals(l), [{ ...before[0], ops: before[0]!.ops + released }])
          assert.deepEqual(
            await l.sql(`SELECT count(*)::int AS n FROM signed_attempts WHERE closed_at IS NULL`),
            [{ n: 0 }],
          )
        } finally {
          await l.close()
        }
      },
    ),
    { seed: 0x1e9a, numRuns: runs(3, 60), endOnFailure: true },
  )
})

test('legacy funding replays as itself and never reaches the mint signer', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('deposit', 'corporate_deposit' as const),
      fc.integer({ min: 1, max: 10_000 }),
      fc.integer({ min: 1, max: 3 }),
      async (kind, cents, retries) => {
        const l = await ledger(Date.UTC(2026, 0, 1))

        try {
          const corporate = kind === 'corporate_deposit'
          const wallet = corporate ? l.config.sponsorWallet : addr(1)
          const alias = corporate ? 'fake:treasury' : 'fake:checking'
          const id = l.config.id!()
          const credit = l.config.id!()
          const ref = legacyRef(l.config, kind, id)
          const route = { requestedAddress: wallet, resolvedReceiver: wallet, expectedDisposition: 'delivered', blockHash: hash(1) }
          await l.db.transaction(async (tx: Sql) => {
            await tx.query(
              `INSERT INTO operations(id,owner,kind,request_key,chain_id,controller,token,reference,
              units,cents,alias,recipient,state,created_at,reviewed_route)
              VALUES ($1,$2,$3,'old',$4,$5,$6,$7,$8,$9,$10,$2,'funded',$11,$12)`,
              [id, wallet, kind, l.config.chainId, l.config.controller, l.config.token, ref,
                cents * 10_000, cents, alias, l.config.now!(), JSON.stringify(route)],
            )
            await tx.query(
              `INSERT INTO bank_movements(id,operation_id,kind,cents,alias) VALUES ($1,$2,$3,$4,$5)`,
              [credit, id, kind, cents, alias],
            )
            await tx.query('INSERT INTO funded_obligations(operation_id,credit_id) VALUES ($1,$2)', [id, credit])
            await tx.query('INSERT INTO mint_jobs(operation_id) VALUES ($1)', [id])
          })
          const snapshot = () =>
            l.sql(
              `SELECT to_jsonb(o) AS op,to_jsonb(b) AS credit,to_jsonb(f) AS obligation,
              to_jsonb(j) AS job FROM operations o JOIN funded_obligations f ON f.operation_id=o.id
              JOIN bank_movements b ON b.id=f.credit_id JOIN mint_jobs j ON j.operation_id=o.id
              WHERE o.id=$1`,
              [id],
            )
          const before = await snapshot()
          const amount = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

          for (let i = 0; i < retries; i++) {
            const op = corporate
              ? await l.ops.corporateDeposit('old', amount)
              : await l.ops.create(wallet, 'deposit', 'old', { amount, alias })
            assert.deepEqual([op.id, op.bankReceiptId, op.reference, op.state], [id, credit, ref, 'funded'])
          }

          // The issuer's own entry: binds work only for the reference the deposit derives.
          const signer = issuerEntry(
            {
              bindMint: (depositId, generation, build) =>
                l.db.transaction(async (tx) => {
                  const { rows } = await tx.query<Pick<FundedMint, 'ref' | 'recipient'> & { units: string }>(
                    `SELECT o.reference AS ref,o.recipient,o.units::text FROM operations o
                    WHERE o.id=$1`,
                    [depositId],
                  )
                  const row = rows[0]!
                  const units = tokenUnits(BigInt(row.units))
                  await build({ depositId, generation, nonce: 1, ...row, units })
                  return assert.fail('legacy funding reached binding')
                }),
            },
            {
              chainId: l.config.chainId,
              controller: l.config.controller,
              issuer: addr(9),
              feeToken: l.config.token,
              nonceKey: 2n,
              maxFeeUnits: feeUnits(100n),
            },
            () => +l.config.now!() / 1000,
            async () => assert.fail('legacy funding reached the signer'),
          )
          await assert.rejects(signer(id, 1), /Not funded work/)
          assert.deepEqual(await snapshot(), before)
          assert.deepEqual(await l.sql('SELECT count(*)::int AS n FROM signed_attempts'), [{ n: 0 }])
        } finally {
          await l.close()
        }
      },
    ),
    { seed: 0x1e9b, numRuns: runs(2, 40), endOnFailure: true },
  )
})

// ---------------------------------------------------------------------------- delivery evidence

const fieldChanges = fc.constantFrom(
  'guardWitness',
  'recoveryAuthority',
  'blockHash',
  'txHash',
  'logIndex',
  'reason',
  'disposition',
)

test('a held delivery is recorded once and never becomes a credit, payable or payout', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 10_000 }),
      fc.uint8Array({ minLength: 1, maxLength: 16 }),
      fieldChanges,
      fc.integer({ min: 1, max: 3 }),
      async (cents, witness, change, replays) => {
        const l = await ledger(Date.UTC(2026, 0, 1))

        try {
          const amount = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
          const op = await l.ops.create(addr(1), 'redemption', 'key', { amount, alias: 'fake:checking' })
          const guard = addr(22)
          // Even the credited address registered: exclusion depends on disposition, not on it.
          await l.sql(`INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
            VALUES ('guard','0x${'a'.repeat(128)}','test','${guard}',0)`)
          const f: VerifiedDelivery = {
            evmStatus: 'success',
            operationId: op.id,
            chainId: op.chainId,
            txHash: hash(4),
            logIndex: 2,
            emitter: guard,
            blockNumber: '91',
            blockHash: hash(91),
            disposition: 'held',
            requestedAddress: op.controller,
            resolvedReceiver: op.controller,
            actualCreditedAddress: guard,
            units: op.units,
            guardWitness: `0x${Buffer.from(witness).toString('hex')}`,
            reason: 'receivePolicy',
            recoveryAuthority: addr(0),
          }
          const record = (v: VerifiedDelivery) => l.db.transaction((tx) => recordVerifiedDelivery(tx, v))
          // No evidence on the ledger yet: refused.
          assert.ok(await refusedWith(409, () => record(f)))
          const events = await l.sql(
            `INSERT INTO finalized_events
            (chain_id,tx_hash,block_hash,block_number,operation_id,log_index,emitter,event_type,fields)
            VALUES ($1,$2,$3,91,$4,0,$5,'burn','{}'), ($1,$2,$3,91,$4,1,$6,'redeem','{}'),
            ($1,$2,$3,91,$4,2,$7,'TransferBlocked','{}') RETURNING id,log_index`,
            [op.chainId, f.txHash, f.blockHash, op.id, op.token, op.controller, guard],
          )
          const payable = () =>
            l.sql(
              `INSERT INTO burn_payables(operation_id,cents,alias,burn_event_id,redeem_event_id)
              VALUES ($1,$2,$3,$4,$5)`,
              [op.id, op.cents, op.alias, events.find((e) => e.log_index === 0)!.id,
                events.find((e) => e.log_index === 1)!.id],
            )
          await assert.rejects(payable(), /foreign key/i)
          assert.ok(await refusedWith(400, () => record({ ...f, guardWitness: '0xa' as `0x${string}` })))
          await assert.rejects(record({ ...f, units: '1' }), /does not match/)

          for (let i = 0; i < replays; i++) await record(f)

          // Any change to the recorded evidence is refused.
          const changed: VerifiedDelivery = {
            ...f,
            ...(change === 'guardWitness' && { guardWitness: `${f.guardWitness}ee` as `0x${string}` }),
            ...(change === 'recoveryAuthority' && { recoveryAuthority: addr(33) }),
            ...(change === 'blockHash' && { blockHash: hash(92) }),
            ...(change === 'txHash' && { txHash: hash(5) }),
            ...(change === 'logIndex' && { logIndex: 1 }),
            ...(change === 'reason' && { reason: 'tokenFilter' as const }),
            ...(change === 'disposition' && {
              disposition: 'burned' as const,
              actualCreditedAddress: null,
              emitter: op.token,
              logIndex: 0,
              reason: null,
              recoveryAuthority: null,
              guardWitness: null,
            }),
          } as VerifiedDelivery
          await assert.rejects(record(changed), (e) => status(409)(e) || status(400)(e), change)
          const persisted = await l.ops.status(op.owner, op.id)
          assert.equal(persisted.reviewedRoute?.expectedDisposition, 'delivered')
          assert.deepEqual(persisted.finalizedDelivery, f)
          assert.ok(await refusedWith(404, () => l.ops.status(guard, op.id)))
          await assert.rejects(payable(), /foreign key/i)
          const bank = createBank(l.db, { id: () => l.config.id!() })
          const owed = bankCents(BigInt(op.cents!))
          assert.ok(await refusedWith(409, () => bank.pay(op.id, owed, 'fake:checking')))
          await assert.rejects(
            l.sql(`INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
              VALUES ($1,$1,'redemption',$2,$3)`, [op.id, op.cents, op.alias]),
            /foreign key/i,
          )
          assert.deepEqual(
            await l.sql(`SELECT (SELECT count(*)::int FROM held_deliveries) AS held,
              (SELECT count(*)::int FROM delivered_user_credits) AS credits,
              (SELECT count(*)::int FROM burn_payables) AS payables,
              (SELECT count(*)::int FROM bank_movements WHERE kind='redemption') AS payouts`),
            [{ held: 1, credits: 0, payables: 0, payouts: 0 }],
          )
        } finally {
          await l.close()
        }
      },
    ),
    { seed: 0x1e9c, numRuns: runs(3, 60), endOnFailure: true },
  )
})

test('a delivery to another receiver than reviewed is recorded as it happened', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 3, max: 1_000 }), fc.integer({ min: 1, max: 1_000_000 }), async (other, units) => {
      const l = await ledger(Date.UTC(2026, 0, 1))

      try {
        let receiver = addr(2)
        let reviews = 0
        const ops = createOperations({
          ...l.config,
          reviewRoute: async ({ requestedAddress }) => {
            reviews++
            return { requestedAddress, resolvedReceiver: receiver, blockHash: hash(123), expectedDisposition: 'delivered' }
          },
        })
        const body = { amount: String(units / 1_000_000), recipient: addr(3) }
        const op = await ops.create(addr(1), 'transfer', 'key', body)
        assert.deepEqual(op.reviewedRoute, op.intent?.reviewedRoute)
        // The route changes; a replay is answered from the ledger, never reviewed again.
        receiver = addr(1000 + other)
        assert.deepEqual(await ops.create(addr(1), 'transfer', 'key', body), op)
        assert.equal(reviews, 1)
        const fact: VerifiedDelivery = {
          evmStatus: 'success',
          operationId: op.id,
          chainId: op.chainId,
          txHash: hash(6),
          logIndex: 0,
          blockNumber: '130',
          blockHash: hash(130),
          emitter: op.token,
          requestedAddress: body.recipient,
          resolvedReceiver: receiver,
          actualCreditedAddress: receiver,
          units: op.units,
          disposition: 'delivered',
          guardWitness: null,
          reason: null,
          recoveryAuthority: null,
        }
        await l.db.transaction(async (tx) => {
          await tx.query(`INSERT INTO credentials(id,public_key,rp_id,wallet,counter)
            VALUES ('recipient','0x${'a'.repeat(128)}','test',$1,0)`, [receiver])
          await tx.query(
            `INSERT INTO finalized_events(chain_id,tx_hash,log_index,emitter,operation_id,
            block_number,block_hash,event_type,fields) VALUES ($1,$2,0,$3,$4,130,$5,'transfer','{}')`,
            [op.chainId, fact.txHash, op.token, op.id, fact.blockHash],
          )
          await recordVerifiedDelivery(tx, fact)
        })
        const replayed = await ops.create(addr(1), 'transfer', 'key', body)
        assert.deepEqual(replayed.reviewedRoute, op.reviewedRoute, 'the review was relabelled')
        assert.deepEqual(replayed.finalizedDelivery, fact)
        assert.deepEqual(await l.sql('SELECT actual_credited_address AS a FROM delivered_user_credits'), [{ a: receiver }])
        assert.ok(
          await refusedWith(409, () =>
            l.db.transaction((tx) => lockPrepared(tx, op.owner, op.id, l.config.now!, l.config, op.intent!.quoteId)),
          ),
        )
      } finally {
        await l.close()
      }
    }),
    { seed: 0x1e9d, numRuns: runs(2, 40), endOnFailure: true },
  )
})

// ---------------------------------------------------------------------------- refusals before writes

test('the sponsor, a quote outside its validity and a zero receiver write nothing', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom('deposit', 'transfer', 'redemption' as const),
      fc.constantFrom('sponsor', 'expired quote', 'future quote', 'zero receiver'),
      fc.integer({ min: 1, max: 600 }),
      async (kind, problem, seconds) => {
        const l = await ledger(Date.UTC(2026, 0, 1))

        try {
          const ops = createOperations({
            ...l.config,
            relay: {
              prepare: async (terms, signal) => {
                const q = await l.config.relay.prepare(terms, signal)
                return problem === 'expired quote'
                  ? { ...q, validBefore: q.validAfter - seconds }
                  : problem === 'future quote'
                    ? { ...q, validAfter: q.validAfter + seconds, validBefore: q.validBefore + seconds }
                    : q
              },
            },
            reviewRoute: async ({ requestedAddress }) => ({
              requestedAddress,
              resolvedReceiver: problem === 'zero receiver' ? zeroAddress : requestedAddress,
              blockHash: hash(1),
              expectedDisposition: 'delivered',
            }),
          })
          const before = await totals(l)
          const body =
            kind === 'transfer'
              ? { amount: '1', recipient: addr(2) }
              : { amount: '1.00', alias: 'fake:checking' }
          const owner = problem === 'sponsor' ? l.config.sponsorWallet : addr(1)
          const expected = problem === 'sponsor' ? 400 : 503
          // A deposit takes no quote: only the sponsor and the zero receiver refuse it.
          const refuses = kind !== 'deposit' || problem === 'sponsor' || problem === 'zero receiver'
          const result = await ops.create(owner, kind, 'k', body).then(
            () => 200,
            (e: unknown) => (e instanceof PaymentError ? e.status : 500),
          )

          if (refuses) {
            assert.equal(result, expected, `${problem} ${kind}`)
            assert.deepEqual(await totals(l), before)
          } else assert.equal(result, 200)
        } finally {
          await l.close()
        }
      },
    ),
    { seed: 0x1e9e, numRuns: runs(4, 80), endOnFailure: true },
  )
})
