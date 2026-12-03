import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { canonical } from '../../server/chain/finality.ts'
import { standalone, type StandaloneContext } from '../../server/main/index.ts'
import { operationDTO } from '../../server/main/projections.ts'
import { createBank } from '../../server/payments/bank.ts'
import { payRedemption } from '../../server/redemption/payout.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { broadcastOne, rawNetwork } from '../../server/submission/broadcast.ts'
import { hex, uuid } from '../../web/values.ts'
import { instruction, terms } from './instruction.ts'
import { ledger } from './ledger.ts'
import { park } from './supervisor.ts'
import {
  load,
  save,
  settings,
  sheet,
  verifyDelta,
  type Config,
  type Kind,
  type Original,
  type Totals,
} from './evidence.ts'
import { system } from '../../shared/runtime/index.ts'

export interface Step {
  kind: Kind
  phase: 'submit' | 'recover' | 'recheck'
  effect: string | null
  browser: boolean
}

async function receipt(c: StandaloneContext, o: Original, signal: AbortSignal) {
  for (let i = 0; i < 30; i++) {
    signal.throwIfAborted()
    const r = await canonical(c.service.source, c.p.chainId, o.hash)

    if (r) {
      assert.equal(r.status, 'success')
      return r
    }

    await sleep(2000, undefined, { signal })
  }

  throw Error('Unresolved original hash')
}

async function submit(
  c: StandaloneContext,
  config: Config,
  kind: Kind,
  signal: AbortSignal,
  browser: boolean,
) {
  const pending = await c.db.transaction((tx) =>
    tx.query(`SELECT 1 FROM operations WHERE
    state NOT IN ('expired','finalized','failed','settled') LIMIT 1`),
  )
  assert.equal(pending.rows.length, 0)
  const cut = await sheet(c, config, await c.service.source.head())
  const previous = { deposit: null, redemption: 'deposit-recover', transfer: 'redemption-recheck' }[
    kind
  ]

  if (previous) assert.deepEqual(cut.totals, load<{ totals: Totals }>(config.dir, previous).totals)

  save(config.dir, kind + '-baseline', { pin: cut.pin, totals: cut.totals })
  const { key, id } = await instruction(c, config, kind, signal, browser)
  signal.throwIfAborted()
  const op = await c.service.ops.status(config.owner, id)

  if (kind === 'deposit') await c.service.issue(id)

  const attempt = await c.db.transaction((tx) =>
    tx.query(
      `SELECT id,network_hash FROM signed_attempts
    WHERE operation_id=$1`,
      [id],
    ),
  )
  assert.equal(attempt.rows.length, 1)
  const hash = hex(attempt.rows[0]!.network_hash, 32)
  const original = { key, id, hash, ref: op.reference, credit: op.bankReceiptId }
  save(config.dir, kind + '-original', original)

  async function barrier(boundary: 'mint' | 'payout', effect: string) {
    const r = await receipt(c, original, signal)
    const sql = await ledger(c.db, config, kind, original, 'cut', effect)
    save(config.dir, kind + '-cut', {
      sql,
      boundary,
      effect,
      block: String(r.blockNumber),
      blockHash: r.blockHash,
    })
    signal.throwIfAborted()
    await Promise.race([
      park(boundary, id, effect),
      new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('Cancelled')), { once: true }),
      ),
    ])
  }

  const writer = outbox(
    c.db,
    c.p,
    c.service.source,
    kind === 'deposit'
      ? {
          afterFinalityBeforeSettlement: async (target) => {
            assert.equal(target, id)

            // postMint also handles reverts. Never interrupt a reverted or noncanonical attempt.
            await barrier('mint', hash)
          },
        }
      : {},
    () => system.entropy.uuid(),
  )
  signal.throwIfAborted()
  const network = rawNetwork(c.client, c.p.chainId)
  await broadcastOne(
    {
      ...writer,
      network: {
        ...network,
        send: (bytes, mayFallback) => {
          signal.throwIfAborted()
          return network.send(bytes, async () => (await mayFallback()) && !signal.aborted)
        },
      },
    },
    attempt.rows[0]!.id,
  )
  const r = await receipt(c, original, signal)
  signal.throwIfAborted()
  await c.db.transaction((tx) => writer.reconcile(tx, r))

  if (kind === 'redemption') {
    const bank = createBank(c.db, {
      id: () => system.entropy.uuid(),
      afterPayoutCommit: async (paid) => {
        assert.equal(paid.operationId, id)
        assert.equal(paid.cents, '100')
        await barrier('payout', paid.id)
      },
    })
    signal.throwIfAborted()
    await payRedemption(c.db, bank, id)
  }

  assert.equal(kind, 'transfer', 'Missed interrupt')
}

async function verifyBeforeReplay(
  c: StandaloneContext,
  config: Config,
  kind: Step['kind'],
  phase: Step['phase'],
  effect: Step['effect'],
  original: Original,
  r: Awaited<ReturnType<typeof receipt>>,
  signal: AbortSignal,
) {
  await ledger(c.db, config, kind, original, phase === 'recover' ? 'cut' : 'done', effect)
  const cut = load<{ block: string; blockHash: string }>(config.dir, kind + '-cut')
  assert.equal(cut.block, String(r.blockNumber))
  assert.equal(cut.blockHash, r.blockHash)
  signal.throwIfAborted()
  const duplicate = await c.service.ops.create(
    config.owner,
    kind,
    original.key,
    terms(kind, config),
  )
  assert.equal(duplicate.id, original.id)
  assert.equal(duplicate.reference, original.ref)
}

async function finish(c: StandaloneContext, config: Config, step: Step, signal: AbortSignal) {
  const { kind, phase, effect } = step
  const original = load<Original>(config.dir, kind + '-original')
  const r = await receipt(c, original, signal)

  if (phase !== 'submit')
    await verifyBeforeReplay(c, config, kind, phase, effect, original, r, signal)

  signal.throwIfAborted()
  await c.db.transaction((tx) => c.service.writer.reconcile(tx, r))

  if (kind === 'redemption') {
    const bank = createBank(c.db, { id: () => system.entropy.uuid() })
    assert.equal((await bank.lookup(original.id))?.id, effect)
    signal.throwIfAborted()
    assert.equal(await payRedemption(c.db, bank, original.id), effect)
  }

  const cut = await sheet(c, config, r.blockNumber)
  const op = await c.service.ops.status(config.owner, original.id)
  const dto = await operationDTO(c.db, c.p, op, new Date())
  assert.ok('receipt' in dto && dto.receipt)
  assert.equal(dto.state, 'finalized')
  assert.equal(dto.receipt.hash, original.hash)
  assert.equal(dto.receipt.blockHash, r.blockHash)
  assert.equal(dto.receipt.reference, original.ref)
  const sql = await ledger(c.db, config, kind, original, 'done', effect)
  assert.equal(dto.receipt.bankReceipt, sql.bank)
  const source = cut.sources.filter((s) => s.id === original.id)
  assert.equal(source.length, kind === 'transfer' ? 0 : 1)

  if (kind !== 'transfer') {
    assert.equal(source[0]!.bankId, sql.bank)
    assert.equal(source[0]!.mintHash ?? source[0]!.burnHash, original.hash)
  }

  const payer = kind === 'deposit' ? c.p.issuer : c.p.sponsor
  const feeToken = kind === 'deposit' ? c.p.feeToken : c.p.token
  assert.equal(dto.receipt.payer, payer.toLowerCase())
  assert.equal(dto.receipt.feeToken, feeToken.toLowerCase())
  const before = load<{ totals: Totals }>(config.dir, kind + '-baseline')
  verifyDelta(kind, before.totals, cut.totals, BigInt(dto.receipt.feeUnits))
  const quote = op.intent && {
    nonce: op.intent.nonce,
    gas: op.intent.gas,
    maxFeePerGas: op.intent.maxFeePerGas,
    maxPriorityFeePerGas: op.intent.maxPriorityFeePerGas,
    maxFeeUnits: op.intent.maxFeeUnits,
  }
  save(config.dir, `${kind}-${phase}`, {
    sql,
    quote,
    pin: cut.pin,
    totals: cut.totals,
    hash: original.hash,
    block: dto.receipt.block,
    blockHash: r.blockHash,
    feeUnits: dto.receipt.feeUnits,
    payer,
    feeToken,
  })
}

async function tick(step: Step, signal: AbortSignal) {
  const config = settings(process.env)
  await standalone(signal, async (c) => {
    signal.throwIfAborted()
    assert.equal(c.p.token.toLowerCase(), config.pins.token.toLowerCase())
    assert.equal(c.p.controller.toLowerCase(), config.pins.controller.toLowerCase())
    assert.equal(c.p.sponsor.toLowerCase(), config.pins.sponsor.toLowerCase())
    assert.equal(c.p.issuer.toLowerCase(), config.pins.issuer.toLowerCase())
    assert.equal(c.p.feeToken.toLowerCase(), config.pins.feeToken.toLowerCase())
    assert.ok(
      ![config.owner, config.recipient].includes(
        c.operator.treasury.toLowerCase() as typeof config.owner,
      ),
    )

    if (step.phase === 'submit') await submit(c, config, step.kind, signal, step.browser)
    else if (step.kind === 'deposit') hex(step.effect, 32)
    else uuid(step.effect)

    signal.throwIfAborted()
    await finish(c, config, step, signal)
  })
}

if (import.meta.main) {
  if (!process.send) throw Error('Private IPC worker required')

  const stop = new AbortController()
  process.once('disconnect', () => stop.abort())
  process.once('message', (step: Step) => {
    process.on('message', (m) => {
      if (m === 'cancel') stop.abort()
    })
    void tick(step, stop.signal).then(
      () => process.exit(0),
      () => process.exit(1),
    )
  })
}
