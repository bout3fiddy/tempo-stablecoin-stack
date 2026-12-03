// A legacy ledger upgraded through migration 008, on real PostgreSQL (S8a-1; replaces
// integration/upgrade.database.test.ts). The seed's database starts empty (Cluster.createEmpty):
// the scenario migrates it to 005 itself, funds a corporate and a user deposit through the real
// payments code, and writes what a 005 settlement left (immutable finalized events, deliveries,
// closed attempts, token activity) plus two unmatched events (a Minted without a Mint and a
// Burn) in a later receipt of the user's block. Two variants:
//   - 'base mint': a 007 writer already applied 006 and 007 (frozen checksums) and certified the
//     block (activity and settlement cursors); 008 must move both aside (pre-008-*);
//   - 'exceptions': 006 to 009 apply to the 005 ledger.
// Then the real scanner replays from token birth, one or two scanners racing each pass, with the
// outbox's reconcile settling. Properties of every seed:
//   - 008 withholds the settlement cursor until canonical replay observes every legacy event:
//     none after the migration, and none after a replay whose provider omits receipts that hold
//     legacy events (the variant's receipt and seeded others), with exactly those unverified;
//   - a conflicting historical field refuses the scan ("Conflicting historical event fields")
//     without an activity cursor;
//   - while any legacy event is unverified the backing report answers `not indexed`;
//   - after the full replay, three rescans from scratch keep the original evidence rows
//     byte-identical and the obligations unchanged, add only the two zero-address transfers, keep
//     two deliveries and two token activity rows, and the report is available at the last block
//     with full backing: the user's holding, the bank's cash, no difference, nothing
//     unattributed, and the verified Minted and burn as its observations.
import { getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from 'viem'
import { Addresses } from 'viem/tempo'
import type { Sql } from '../../db/index.ts'
import { createReport } from '../../server/admin/report.ts'
import type { Receipt } from '../../server/main/ports.ts'
import { recordVerifiedDelivery } from '../../server/payments/delivery.ts'
import type { Operation } from '../../server/payments/operations.ts'
import { compositionSchema } from '../../server/storage/composition-schema.ts'
import { migrateIssuance, migrateService } from '../../server/storage/migration.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { reportDatabase } from '../../server/storage/report-database.ts'
import { verifiedSchema } from '../../server/storage/verified-schema.ts'
import { scanner } from '../../server/workers/reconcile.ts'
import type { Cluster } from '../storage.ts'
import { owner, payments } from './settle.ts'
import {
  blockHash,
  events,
  p,
  racing,
  receipt,
  rows,
  ScanChain,
  simulate,
  treasury,
  word,
  type Outcome,
  type WorldOptions,
} from './world.ts'
import { tokenUnits } from '../../shared/units.ts'

export const variants = ['base mint', 'exceptions'] as const
export type Missing = (typeof variants)[number]

export const upgradeProperties = {
  withheld: '008 withholds settlement until replay observes every legacy event',
  conflict: 'a conflicting historical field refuses the scan',
  report: 'the report is not indexed while a legacy event is unverified',
  replay: 'replay keeps legacy evidence and backs the report',
} as const

// The checksums 006 and 007 were recorded with: frozen, not hashed from the code under test.
const frozen = `INSERT INTO schema_migrations(name,sha256) VALUES
  ('006-composition','fdd40a00befe400ec9e1099bcfbe74593029e78c76324a130d247287735ffc9a'),
  ('007-verified-replay','833df6989779b6b8db3cc30ea0c080a39ff8cd5cee2ee860837484bedf31f9c5')`

/** What a 005 settlement of `op` left, from its finalized receipt `r`. */
async function settled(tx: Sql, op: Operation, r: Receipt, bytes: Hex, id: string) {
  const fields = { ref: op.reference, recipient: op.owner, units: op.units }
  const event = async (index: number, emitter: Address, kind: string, facts: object) =>
    (
      await tx.query(
        `INSERT INTO finalized_events (operation_id,chain_id,emitter,tx_hash,
        log_index,block_number,block_hash,event_type,fields) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
        RETURNING id`,
        [
          op.id,
          p.chainId,
          emitter,
          r.transactionHash,
          index,
          String(r.blockNumber),
          r.blockHash,
          kind,
          JSON.stringify(facts),
        ],
      )
    ).rows[0]!.id
  const ctl = await event(3, p.controller, 'Minted', fields)
  await event(1, p.token, 'mint', fields)
  await event(2, p.token, 'TransferWithMemo', fields)
  await event(4, p.feeToken, 'fee', { payer: p.issuer.toLowerCase(), units: '1' })
  await recordVerifiedDelivery(tx, {
    operationId: op.id,
    chainId: p.chainId,
    txHash: r.transactionHash,
    blockNumber: String(r.blockNumber),
    blockHash: r.blockHash,
    logIndex: 1,
    emitter: p.token,
    disposition: 'delivered',
    evmStatus: 'success',
    requestedAddress: op.owner,
    resolvedReceiver: op.owner,
    actualCreditedAddress: op.owner,
    units: op.units,
    guardWitness: null,
    reason: null,
    recoveryAuthority: null,
  })
  await tx.query(
    `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,signed_bytes,
    network_hash,expires_at,state,closed_at) VALUES($1,$2,$3,$4,2,$5,decode($6,'hex'),$7,
    now()+interval '240 seconds','finalized',now())`,
    [id, op.id, p.chainId, p.issuer, String(r.blockNumber - 8n), bytes.slice(2), r.transactionHash],
  )
  await tx.query('INSERT INTO issuance_attempts VALUES($1,$2,$3,$4,$5)', [
    id,
    op.id,
    p.issuer,
    p.feeToken,
    '1000',
  ])
  await tx.query(`UPDATE mint_jobs SET state='settled' WHERE operation_id=$1`, [op.id])
  await tx.query(`UPDATE operations SET state='finalized' WHERE id=$1`, [op.id])
  await tx.query('UPDATE funded_obligations SET minted_event_id=$2 WHERE operation_id=$1', [
    op.id,
    ctl,
  ])
  await tx.query('INSERT INTO token_activity VALUES($1,$2,$3,0,$4,$5,$6,$7,$8,true)', [
    p.chainId,
    p.token,
    r.transactionHash,
    String(r.blockNumber),
    r.blockHash,
    zeroAddress,
    op.owner,
    op.units,
  ])
  await tx.query('INSERT INTO scan_cursors VALUES($1,$2,$3,$4,$5)', [
    p.chainId,
    p.controller,
    'receipt:' + op.id,
    String(r.blockNumber),
    r.blockHash,
  ])
}

/** A 005 mint receipt: zero-address transfer, Mint, memo, Minted and the issuer's fee. */
function mintReceipt(op: Operation, block: bigint, hash: Hex) {
  const units = BigInt(op.units)
  const to = op.owner as Address
  return receipt(
    block,
    0,
    hash,
    [
      events.transfer(zeroAddress, to, units),
      events.mint(to, units),
      events.memo(to, op.reference as Hex, units),
      events.minted(op.reference as Hex, to, units),
      events.transfer(p.issuer, Addresses.feeManager, 1n, p.feeToken),
    ],
    0,
    { feePayer: p.issuer, feeToken: p.feeToken },
  )
}

export interface UpgradeOptions extends WorldOptions {
  missing: Missing
}

export async function runUpgrade(
  cluster: Cluster,
  seed: bigint,
  options: UpgradeOptions,
): Promise<Outcome> {
  return simulate(cluster, seed, { ...options, empty: true }, async (w) => {
    const rng = w.sim.random.workload.fork('upgrade')
    const { db } = w
    await migrateIssuance(db, w.runtime.files)

    if (w.mutant?.schema) await db.transaction((tx) => tx.exec(w.mutant!.schema!))

    const ops = payments(w)
    await rows(db, 'INSERT INTO credentials VALUES($1,$2,$3,$4,0)', [
      owner,
      '0x' + 'aa'.repeat(64),
      'example.test',
      owner,
    ])
    const corpUsd = 1 + rng.int(50)
    const userUsd = 1 + rng.int(50)
    const corp = (await ops.corporateDeposit('original-corporate', String(corpUsd))) as Operation
    const user = (await ops.create(owner, 'deposit', 'original-deposit', {
      amount: String(userUsd),
      alias: 'fake:checking',
    })) as Operation
    const chain = new ScanChain(w.sim, 9n)
    const mints: Receipt[] = []

    for (const [op, block] of [
      [corp, 8n],
      [user, 9n],
    ] as const) {
      const bytes = toHex(w.runtime.entropy.bytes(97))
      const r = mintReceipt(op, block, keccak256(bytes))
      mints.push(r)
      const id = w.runtime.entropy.uuid()
      await db.transaction((tx) => settled(tx, op, r, bytes, id))
    }

    // A later receipt of the user's block: a Minted without a Mint, and a Burn.
    const hash = word(4, 101)
    const burnUnits = BigInt(1 + rng.int(5))
    const unmatched = (burn: bigint) =>
      receipt(
        9n,
        1,
        hash,
        [
          events.minted(user.reference as Hex, owner, BigInt(user.units)),
          events.burn(owner, burn),
        ],
        5,
        { feePayer: p.issuer, feeToken: p.feeToken },
      )
    chain.put(...mints, unmatched(burnUnits))

    for (const [index, emitter, kind, fields] of [
      [
        5,
        p.controller,
        'unmatchedMint',
        { ref: user.reference, recipient: getAddress(owner), units: user.units },
      ],
      [6, p.token, 'unmatchedBurn', { from: getAddress(owner), units: String(burnUnits) }],
    ] as const)
      await rows(
        db,
        `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,
        block_hash,event_type,fields) VALUES($1,$2,$3,$4,9,$5,$6,$7)`,
        [p.chainId, emitter, hash, index, blockHash(9n), kind, JSON.stringify(fields)],
      )

    await rows(db, `INSERT INTO scan_cursors VALUES ($1,$2,'activity',9,$3)`, [
      p.chainId,
      p.token,
      blockHash(9n),
    ])
    const original = await rows(db, 'SELECT * FROM finalized_events ORDER BY id')
    const obligations = await rows(db, 'SELECT * FROM funded_obligations ORDER BY operation_id')

    if (options.missing === 'base mint') {
      // Resume from a deployed 007 whose scanner certified this block.
      await db.transaction(async (tx) => {
        await tx.exec(compositionSchema)
        await tx.exec(verifiedSchema)
        await tx.query(frozen)
        await tx.query(
          `INSERT INTO scan_cursors VALUES ($1,$2,'activity',9,$4),($1,$3,'settlement',9,$4)`,
          [p.chainId, p.token, p.controller, blockHash(9n)],
        )
      })
    }

    await migrateService(db, w.runtime.files)
    const settlement = async () =>
      (await rows(db, `SELECT FROM scan_cursors WHERE stream='settlement'`)).length
    const aside = (await rows(db, `SELECT FROM scan_cursors WHERE stream LIKE 'pre-008-%'`))
      .length

    if ((await settlement()) || aside !== (options.missing === 'base mint' ? 2 : 0))
      w.violate(upgradeProperties.withheld, `after 008: settlement, ${aside} set aside`)

    const writer = outbox(db, p, chain.source(), {}, () => w.runtime.entropy.uuid())
    const pass = () =>
      racing(w, rng, () =>
        scanner(w.mutant?.port?.(db) ?? db, p, chain.source(), writer.reconcile),
      )

    chain.put(unmatched(burnUnits + 1n))

    for (const error of await pass())
      if (!error || !/Conflicting historical event fields/.test(error))
        w.violate(upgradeProperties.conflict, `refused with ${error}`)

    if ((await rows(db, `SELECT FROM scan_cursors WHERE stream='activity'`)).length)
      w.violate(upgradeProperties.conflict, 'the activity cursor advanced')

    chain.put(unmatched(burnUnits))
    const report = createReport(
      await reportDatabase(db),
      { ...p, treasury, validatorToken: p.feeToken, explorerBase: 'https://example.test' },
      async (_, pin, owners) => {
        const held = (a: Address) =>
          tokenUnits(
            a.toLowerCase() === owner
              ? BigInt(user.units)
              : a.toLowerCase() === p.sponsor
                ? BigInt(corp.units)
                : 0n,
          )
        return {
          blockHash: pin.hash,
          head: 9n,
          supply: tokenUnits(BigInt(user.units) + BigInt(corp.units)),
          balances: new Map(owners.map((a) => [a, held(a)])),
          poolId: word(0, 0),
          lpSupply: 0n,
          lpShares: 0n,
        }
      },
    )

    // Even a range query that reports no exceptions cannot erase original evidence. The
    // variant's receipt is omitted, and seeded others with it.
    const legacy = new Map<Hex, number>([
      [mints[0]!.transactionHash, 1],
      [mints[1]!.transactionHash, 1],
      [hash, 2],
    ])
    const must = options.missing === 'base mint' ? rng.pick(mints).transactionHash : hash

    for (const h of legacy.keys()) if (h === must || rng.chance(0.3)) chain.hidden.add(h)

    const expected = [...chain.hidden].reduce((n, h) => n + legacy.get(h)!, 0)
    w.notes.hidden = chain.hidden.size

    for (const error of await pass()) if (error) w.violate(upgradeProperties.withheld, error)

    const unverified = (await rows(db, 'SELECT FROM unverified_legacy_events')).length
    const [cursor] = await rows(
      db,
      `SELECT block_number::text AS b FROM scan_cursors WHERE stream='activity'`,
    )

    if (unverified !== expected || cursor?.b !== '9' || (await settlement()))
      w.violate(
        upgradeProperties.withheld,
        `${unverified} of ${expected} unverified, activity at ${cursor?.b}, ` +
          `${await settlement()} settlement`,
      )

    const withheld = await report()

    if (withheld.state !== 'not indexed' || withheld.pin !== null)
      w.violate(upgradeProperties.report, `${withheld.state} at ${withheld.pin?.number}`)

    chain.hidden.clear()

    for (let i = 0; i < 3; i++) {
      await rows(db, `DELETE FROM scan_cursors WHERE stream='activity'`)

      for (const error of await pass())
        if (error) w.violate(upgradeProperties.replay, `rescan ${i}: ${error}`)

      const cut = await report()

      if (cut.state !== 'available') {
        w.violate(upgradeProperties.replay, `rescan ${i}: report ${cut.state}`)
        return
      }

      const holding = cut.holdings.find((h) => h.wallet === owner)
      const observed = cut.observations.map((o) => `${o.hash}:${o.type}`).sort()
      const all = await rows(db, 'SELECT * FROM finalized_events ORDER BY id')
      const added = all.slice(original.length).map((e) => `${e.event_type}:${e.fields.from}`)
      const facts = {
        pin: cut.pin.hash === blockHash(9n),
        holding: holding?.role === 'user' && holding.units === user.units,
        cash: cut.cashCents === String((corpUsd + userUsd) * 100),
        difference: cut.differenceUnits,
        unattributed: cut.unattributedUnits,
        observed: observed.join(','),
        original: JSON.stringify(all.slice(0, original.length)) === JSON.stringify(original),
        added: added.join(','),
        obligations:
          JSON.stringify(
            await rows(db, 'SELECT * FROM funded_obligations ORDER BY operation_id'),
          ) === JSON.stringify(obligations),
        deliveries: (await rows(db, 'SELECT FROM finalized_deliveries')).length,
        activity: (await rows(db, 'SELECT FROM token_activity')).length,
      }
      const want = {
        pin: true,
        holding: true,
        cash: true,
        difference: '0',
        unattributed: '0',
        observed: [`${hash}:Minted`, `${hash}:burn`].join(','),
        original: true,
        added: `transfer:${zeroAddress},transfer:${zeroAddress}`,
        obligations: true,
        deliveries: 2,
        activity: 2,
      }

      if (JSON.stringify(facts) !== JSON.stringify(want))
        w.violate(upgradeProperties.replay, `rescan ${i}: ${JSON.stringify(facts)}`)
    }

  })
}
