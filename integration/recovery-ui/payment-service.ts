import assert from 'node:assert/strict'
import { TxEnvelopeTempo } from 'ox/tempo'
import { isAddressEqual, keccak256, toHex, type Address, type Hex } from 'viem'
import type { Database } from '../../db/index.ts'
import { canonical } from '../../server/chain/finality.ts'
import { application } from '../../server/main/app.ts'
import { httpIntake } from '../../server/main/listener.ts'
import { walletPaymentAuthority } from '../../server/main/payment-authority.ts'
import { publicPin } from '../../server/main/pin.ts'
import { sponsoredService } from '../../server/main/sponsored.ts'
import { Diagnostics } from '../../server/observability/diagnostics.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { broadcastOne } from '../../server/submission/broadcast.ts'
import { system } from '../../shared/runtime/index.ts'
import { feeUnits } from '../../shared/units.ts'
import { deployment, recipient, ScriptedChain } from '../../sim/sponsored/world.ts'
import type { Fixture } from '../recovery-promotion-service/fixture.ts'
import { History } from '../recovery-relay/world.ts'

// The promotion journey crosses a whole week. Keep DB deadlines, browser time and finalized RPC
// on its clock in the private testDatabase schema. No sleep, service DB or clock on the host.
async function paymentLedger(ledger: Database, seconds: () => bigint): Promise<Database> {
  await migrateService(ledger, system.files)
  const schema = await ledger.transaction(async (tx) => {
    const r = await tx.query('SELECT current_schema() AS name')
    const name: string = r.rows[0]!.name
    assert.match(name, /^test_[0-9a-f]{32}$/)
    await tx.exec(`CREATE FUNCTION clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
      AS $$ SELECT to_timestamp(current_setting('journey.seconds')::bigint) $$`)

    // The migration bound this DEFAULT to pg_catalog.now before our virtual clock existed.
    await tx.exec(
      `ALTER TABLE signed_attempts ALTER next_run_at SET DEFAULT ${name}.clock_timestamp()`,
    )
    return name
  })
  return {
    transaction: (work) =>
      ledger.transaction(async (tx) => {
        await tx.exec(`SET LOCAL search_path TO ${schema},pg_catalog;
      SET LOCAL journey.seconds='${seconds()}'`)
        return work(tx)
      }),
  }
}

export async function paymentService(ledger: Database, f: Fixture) {
  const { chain, settings } = f
  const seconds = () => chain.state.time
  const db = await paymentLedger(ledger, seconds)
  const runtime = { ...system, clock: { ...system.clock, ...chain.clock } }
  const d = { ...deployment, sponsor: settings.sponsor }
  const pin = publicPin(d)
  const settlement = new ScriptedChain(Number(f.intent.original.finalizedAt))
  settlement.interval = 1n
  const verifier = new History()
  let nonce = 0
  let spent = 0n

  // Only node I/O is scripted. Use the recovery service's chain for state and anchors, with
  // the signature precompiles from the relay fixture and a non-renewing execution debit.
  const client: typeof chain.client = {
    ...chain.client,
    readContract: async (args) => {
      if (args.functionName === 'getRemainingLimitWithPeriod') {
        const result = await chain.client.readContract(args)
        assert.ok(Array.isArray(result) && typeof result[0] === 'bigint' && result[1] === 0n)
        return [result[0] - spent, 0n] as typeof result
      }

      if (
        ['verifyKeychainAdmin', 'verifyKeychain', 'verifyConfigurableAccount'].includes(
          String(args.functionName),
        )
      ) {
        verifier.config = chain.state.hash ? f.plan.nextConfig : f.plan.currentConfig
        return verifier.client.readContract(args)
      }

      return chain.client.readContract(args)
    },
  }
  const authority = walletPaymentAuthority(
    db,
    client,
    runtime.clock,
    settings,
    async (tx, id, hash) => {
      const r = await tx.query(`SELECT bytes FROM updates WHERE id=$1 AND hash=$2`, [id, hash])
      const bytes = toHex(r.rows[0]!.bytes as Buffer)
      assert.equal(keccak256(bytes), hash)
      const { validAfter, validBefore } = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)
      assert.ok(validAfter && validBefore)
      return { validAfter, validBefore }
    },
  )
  const { ops, sponsored } = sponsoredService(
    db,
    d,
    f.pins.policy,
    f.payer,
    {
      authority,
      quote: async (op, _calls, _payer, state) => {
        assert.equal(state?.phase, chain.state.hash ? 'promoted' : 'limited')
        assert.equal(op.owner, f.op.wallet)
        const elapsed = seconds() - BigInt(settlement.start)
        settlement.height = settlement.route + elapsed
        assert.equal(settlement.time(settlement.height), seconds())
        return {
          ...f.fee,
          nonce,
          observedAt: Number(seconds()),
          routing: {
            receiver: recipient,
            blockNumber: settlement.height,
            blockHash: settlement.hash(settlement.height),
            authorized: true,
            blockedReason: 0,
          },
        }
      },
      preflight: async (r, _payer, _pinned, state) => {
        assert.equal(state?.phase, chain.state.hash ? 'promoted' : 'limited')
        return {
          ...r.routing,
          observedAt: Number(seconds()),
          simulationPassed: true,
          routeCapacityUnits: feeUnits(100n),
          sponsorUnits: feeUnits(100n),
          issuerGasReady: true,
        }
      },
    },
    async () => assert.fail('Unexpected mint'),
    runtime,
  )
  const app = application(
    db,
    d,
    ops,
    async () => 10_000_000n,
    {
      paymentAuthority: authority,
      runtime,
      origin: settings.origin,
      rpId: 'localhost',
      credential: system.entropy.uuid(),
    },
    sponsored,
    undefined,
    undefined,
    new Diagnostics(() => {}, runtime),
  )
  await db.transaction((tx) =>
    tx.query(`INSERT INTO scan_cursors VALUES($1,$2,'activity',$3,$4)`, [
      d.chainId,
      d.token,
      String(settlement.height),
      settlement.hash(settlement.height),
    ]),
  )
  const writer = outbox(db, d, settlement, {}, () => system.entropy.uuid())

  async function reconcile(id: string, phase: 'limited' | 'promoted') {
    const r = await db.transaction((tx) =>
      tx.query(
        `SELECT id,network_hash,encode(signed_bytes,'hex') AS bytes
      FROM signed_attempts WHERE operation_id=$1 AND sender=$2`,
        [id, f.op.wallet],
      ),
    )
    assert.equal(r.rows.length, 1)
    const row = r.rows[0]!
    const raw = `0x${row.bytes}` as Hex
    const hash = keccak256(raw)
    assert.equal(hash, row.network_hash)
    const envelope = TxEnvelopeTempo.deserialize(raw as `0x76${string}`)
    assert.ok(envelope.from && isAddressEqual(envelope.from, f.op.wallet))
    assert.equal(envelope.signature?.type, phase === 'limited' ? 'keychain' : 'configurable')
    let sent = 0
    await broadcastOne(
      {
        ...writer,
        network: {
          chainId: d.chainId,
          lookup: async () => 'absent',
          send: async (bytes) => {
            assert.equal(bytes, raw)
            sent++
            return hash
          },
        },
      },
      row.id,
    )
    assert.equal(sent, 1)
    settlement.delivered(
      hash,
      ++settlement.height,
      f.op.wallet,
      recipient,
      1n,
      settings.sponsor,
    ).logs[0]!.data = toHex(1n, { size: 32 })
    const receipt = await canonical(settlement, d.chainId, hash)
    assert.ok(receipt)
    await db.transaction((tx) => writer.reconcile(tx, receipt))
    assert.equal((await ops.status(f.op.wallet, id)).state, 'finalized')
    nonce++

    if (phase === 'limited') spent++

    return { hash, block: String(receipt.blockNumber), blockHash: receipt.blockHash }
  }

  let port = 0
  const intake = httpIntake(
    { hostname: '127.0.0.1', port: 0 },
    async (request) => app.fetch(request),
    (n) => {
      port = n
    },
  )
  await intake.open()
  intake.listening!()
  assert.ok(port > 0)
  return { port, pin, recipient: recipient as Address, reconcile, close: () => intake.close() }
}
