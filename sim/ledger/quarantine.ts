// The funding cutover (S8a-1: integration/quarantine.database.test.ts), a targeted seeded scenario
// on the ledger world (world.ts). The seed's database starts empty: the scenario applies the base
// migrations (001 to 003) and writes a legacy backlog as an older service left it: funded deposits
// with their credits, obligations and mint jobs, some under references the current issuer cannot
// sign (incompatible), each job ready, failed a few times, or stalled at ten failures. Then the
// service's migrations (005 to 009) and the cutover (server/storage/quarantine.ts
// quarantineFunding) run, two or three times, sometimes two at once; wallets re-send their legacy
// keys and make new deposits through the payments service; the real issuer prices whatever it
// may claim; and an incompatible deposit's queued issuer binding is restored from a backup and
// polled by the outbox's stalled poll against a seeded receipt source, as the service's tasks do.
// Properties (`quarantineProperties`), each a list of violations:
//   - paused: before the cutover, issuer health is false exactly when a legacy job is stalled or
//     has failed;
//   - quarantined: every cutover succeeds, however many and however concurrent; afterwards
//     exactly the incompatible obligations are quarantined, and issuer health is restored;
//   - kept: a legacy key still answers its operation, with its original reference and credit;
//     the cash, the open obligations and the legacy jobs' failures are unchanged;
//   - priced: the issuer prices exactly the compatible work (new deposits and compatible legacy
//     ones), never a quarantined deposit, and binds nothing;
//   - fenced: the restored binding of a quarantined deposit is never due nor claimable; the
//     stalled poll reads it by its stored hash alone (its receipt carries no token log) and closes
//     it as reverted, with no delivery and the reference unchanged.
// Mutants (`quarantineMutants`, SQL rewrites at the simulated storage):
//   - quarantine-blind: nothing is ever quarantined ("quarantined");
//   - quarantine-twice: a second cutover inserts the same quarantine again ("quarantined");
//   - quarantine-unfenced: the outbox's due and claim forget the quarantine ("fenced").
import { keccak256, type Address, type Hex } from 'viem'
import { Addresses } from 'viem/tempo'
import { migrate } from '../../db/index.ts'
import { migrateService } from '../../server/storage/migration.ts'
import { outbox } from '../../server/storage/outbox.ts'
import { quarantineFunding } from '../../server/storage/quarantine.ts'
import { issuance } from '../../server/workers/issuance.ts'
import { operationRef } from '../../shared/protocol/reference.ts'
import type { EventLog } from '../log.ts'
import { events, receipt, refused, ScanChain } from '../scanner/world.ts'
import { uuid } from '../service.ts'
import type { Cluster } from '../storage.ts'
import {
  count,
  hexOf,
  p,
  payments,
  replacing,
  rows,
  simulate,
  type Mutant,
  type Outcome,
} from './world.ts'

export const quarantineProperties = {
  paused: 'the legacy backlog pauses issuance exactly when a legacy job failed',
  quarantined: 'the cutover quarantines exactly the incompatible obligations',
  kept: 'legacy work keeps its reference, credit, cash and failures',
  priced: 'the issuer prices exactly the compatible work',
  fenced: 'a restored binding of quarantined work is only ever polled by its hash',
} as const

const quarantine =
  'INSERT INTO incompatible_funding(operation_id) VALUES($1) ON CONFLICT DO NOTHING'
const notQuarantined = `NOT EXISTS(SELECT FROM incompatible_funding q
  WHERE q.operation_id=a.operation_id)`

export const quarantineMutants = {
  'quarantine-blind': () => replacing([[quarantine, 'SELECT $1::uuid']]),
  'quarantine-twice': () =>
    replacing([[quarantine, quarantine.replace(' ON CONFLICT DO NOTHING', '')]]),
  'quarantine-unfenced': () => replacing([[notQuarantined, 'true']]),
} satisfies Record<string, () => Mutant>
export type QuarantineMutant = keyof typeof quarantineMutants

interface Legacy {
  id: string
  owner: Address
  key: string
  cents: number
  reference: Hex
  credit: string
  compatible: boolean
  job: { state: 'ready' | 'stalled'; failures: number }
}

const alias = 'fake:checking'
const dollars = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`

export async function runQuarantine(
  cluster: Cluster,
  seed: bigint,
  options: { mutant?: QuarantineMutant; log?: EventLog } = {},
): Promise<Outcome> {
  const mutant = options.mutant && quarantineMutants[options.mutant]()
  return simulate(cluster, seed, { mutant, log: options.log, empty: true }, async (w) => {
    const rng = w.sim.random.workload.fork('quarantine')
    const fail = (property: keyof typeof quarantineProperties, detail: string) =>
      w.violate(quarantineProperties[property], detail)
    const id = () => w.runtime.entropy.uuid()
    const wallet = () =>
      hexOf(BigInt(`0x${Buffer.from(rng.bytes(20)).toString('hex')}`) | 1n, 20) as Address
    const health = async () => (await rows(w.db, 'SELECT healthy FROM issuer_health'))[0]!.healthy

    // ------------------------------------------------------------ the legacy backlog
    await migrate(w.db, w.runtime.files)
    const backlog: Legacy[] = []
    const incompatible = 1 + rng.int(3)
    const compatible = rng.int(3)

    for (let i = 0; i < incompatible + compatible; i++) {
      const op = id()
      // The first legacy job has always failed, so the backlog always pauses issuance.
      const failed = rng.pick(i ? (['stalled', 'failed', 'fresh'] as const) : ['stalled', 'failed'])
      backlog.push({
        id: op,
        owner: wallet(),
        key: `legacy-${i}`,
        cents: 1 + rng.int(10_000),
        reference:
          i < incompatible
            ? (`0x${Buffer.from(rng.bytes(32)).toString('hex')}` as Hex)
            : operationRef(p.chainId, p.controller, 'deposit', op),
        credit: id(),
        compatible: i >= incompatible,
        // A compatible legacy job is still ready to sign; an incompatible one is anything.
        job:
          i >= incompatible || failed === 'fresh'
            ? { state: 'ready', failures: 0 }
            : failed === 'stalled'
              ? { state: 'stalled', failures: 10 }
              : { state: 'ready', failures: 1 + rng.int(9) },
      })
    }

    await w.db.transaction(async (tx) => {
      for (const l of backlog) {
        const route = {
          requestedAddress: l.owner,
          resolvedReceiver: l.owner,
          blockHash: hexOf(7, 32),
          expectedDisposition: 'delivered',
        }
        await tx.query(
          `INSERT INTO operations(id,owner,kind,request_key,chain_id,token,controller,
          reference,units,cents,alias,recipient,state,created_at,reviewed_route)
          VALUES($1,$2,'deposit',$3,$4,$5,$6,$7,$8,$9,$10,$2,'funded',now(),$11)`,
          [
            l.id,
            l.owner,
            l.key,
            p.chainId,
            p.token,
            p.controller,
            l.reference,
            String(BigInt(l.cents) * 10_000n),
            l.cents,
            alias,
            JSON.stringify(route),
          ],
        )
        await tx.query(
          `INSERT INTO bank_movements(id,operation_id,kind,cents,alias)
          VALUES($1,$2,'deposit',$3,$4)`,
          [l.credit, l.id, l.cents, alias],
        )
        await tx.query('INSERT INTO funded_obligations(operation_id,credit_id) VALUES($1,$2)', [
          l.id,
          l.credit,
        ])
        await tx.query('INSERT INTO mint_jobs(operation_id,state,failures) VALUES($1,$2,$3)', [
          l.id,
          l.job.state,
          l.job.failures,
        ])
      }
    })
    await migrateService(w.db, w.runtime.files)
    const failedJob = backlog.some((l) => l.job.failures > 0)
    w.notes.incompatible = incompatible
    w.notes.compatible = compatible
    w.notes.failed = failedJob

    if ((await health()) !== !failedJob)
      fail('paused', `health ${await health()} with a failed legacy job: ${failedJob}`)

    const cash = async () =>
      (await rows(w.db, 'SELECT coalesce(sum(delta_cents),0)::int AS c FROM cash_movements'))[0]!.c
    const before = await cash()

    // ------------------------------------------------------------ the cutover
    const calls = 2 + rng.int(2)
    const cutover = (n: number) =>
      w.sim.spawn(`cutover${n}`, () => refused(() => quarantineFunding(w.db, p)))
    const results: (string | undefined)[] = []

    for (let n = 0; n < calls; n++)
      if (n === 0 && rng.chance(0.5))
        results.push(...(await Promise.all([cutover(n), cutover(++n)])))
      else results.push(await cutover(n))

    if (results.some(Boolean)) fail('quarantined', `a cutover failed: ${results.join(', ')}`)

    const fenced = await rows(w.db, 'SELECT operation_id AS id FROM incompatible_funding')
    const expected = backlog
      .filter((l) => !l.compatible)
      .map((l) => l.id)
      .sort()

    if (JSON.stringify(fenced.map((r) => r.id).sort()) !== JSON.stringify(expected))
      fail('quarantined', `quarantined ${fenced.length} of ${expected.length}`)

    if ((await health()) !== true) fail('quarantined', 'issuer health stays false')

    // ------------------------------------------------------------ legacy keys and new work
    const ops = payments(w)

    for (const l of backlog) {
      const again = await ops.create(l.owner, 'deposit', l.key, {
        amount: dollars(l.cents),
        alias,
      })

      if (again.id !== l.id || again.reference !== l.reference || again.bankReceiptId !== l.credit)
        fail('kept', `${l.key}: ${again.id} ${again.reference} ${again.bankReceiptId}`)
    }

    const fresh = []

    for (let i = 0; i < 1 + rng.int(2); i++)
      fresh.push(
        await ops.create(wallet(), 'deposit', uuid(rng), {
          amount: dollars(1 + rng.int(10_000)),
          alias,
        }),
      )

    const priced = new Set<string>()
    const issue = issuance(
      w.db,
      p,
      async (work) => {
        priced.add(work.ref)
        throw new Error('stop after pricing')
      },
      () => Math.floor(w.runtime.clock.now() / 1000),
      {},
      id,
    )
    const eligible = [
      ...fresh.map((o) => o.reference),
      ...backlog.filter((l) => l.compatible).map((l) => l.reference),
    ].sort()

    // The jobs back off on the database clock after each failed quote: about a minute covers all.
    for (let t = 0; t < 90; t++) {
      await issue()
      await w.runtime.scheduler.sleep(1_000)
    }

    if (JSON.stringify([...priced].sort()) !== JSON.stringify(eligible))
      fail('priced', `priced ${priced.size}, eligible ${eligible.length}`)

    if (await count(w.db, 'SELECT FROM signed_attempts')) fail('priced', 'an attempt was bound')

    const added = fresh.reduce((n, o) => n + Number(o.cents), 0)
    const credits = backlog.reduce((n, l) => n + l.cents, 0) + added
    const legacyJobs = await rows(
      w.db,
      `SELECT j.failures FROM mint_jobs j JOIN incompatible_funding q USING(operation_id)
      ORDER BY j.operation_id`,
    )
    const legacyFailures = backlog
      .filter((l) => !l.compatible)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((l) => l.job.failures)
    const owed = await count(w.db, 'SELECT FROM funded_obligations WHERE minted_event_id IS NULL')

    if (
      (await cash()) !== credits ||
      before !== credits - added ||
      owed !== backlog.length + fresh.length ||
      JSON.stringify(legacyJobs.map((j) => j.failures)) !== JSON.stringify(legacyFailures)
    )
      fail('kept', `cash ${await cash()} of ${credits}, owed ${owed}, jobs ${legacyJobs.length}`)

    // ------------------------------------------------------------ a restored binding
    const target = rng.pick(backlog.filter((l) => !l.compatible))
    const attempt = id()
    const bytes = `0x76${Buffer.from(rng.bytes(1 + rng.int(40))).toString('hex')}` as Hex
    const hash = keccak256(bytes)
    await w.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,
        signed_bytes,network_hash,expires_at) VALUES($1,$2,$3,$4,$5,0,decode($6,'hex'),$7,
        now()+interval '1 hour')`,
        [attempt, target.id, p.chainId, p.issuer, String(p.nonceKey), bytes.slice(2), hash],
      )
      await tx.query('INSERT INTO issuance_attempts VALUES($1,$2,$3,$4,10)', [
        attempt,
        target.id,
        p.issuer,
        p.feeToken,
      ])
    })
    const chain = new ScanChain(w.sim, 7n)
    const fee = events.transfer(p.issuer, Addresses.feeManager, 1n, p.feeToken)
    chain.put(receipt(7n, 0, hash, [fee], 0, { from: p.issuer, status: 'reverted' }))
    const worker = outbox(w.db, p, chain.source(), {}, id)

    if ((await worker.store.due(20)).includes(attempt)) fail('fenced', 'the binding is due')

    if (await worker.store.claim(attempt, 10)) fail('fenced', 'the binding was claimed')

    const polled = await refused(() => worker.pollStalled())
    const end = (await rows(
      w.db,
      `SELECT a.state,a.closed_at IS NOT NULL AS closed,o.reference,
      (SELECT count(*)::int FROM finalized_events e WHERE e.operation_id=o.id) AS events
      FROM signed_attempts a JOIN operations o ON o.id=a.operation_id`,
    ))[0]!
    const delivery = (await ops.status(target.owner, target.id)).finalizedDelivery

    if (
      polled ||
      end.state !== 'reverted' ||
      !end.closed ||
      end.reference !== target.reference ||
      end.events !== 1 ||
      delivery
    )
      fail('fenced', `poll ${polled ?? 'ok'}: ${JSON.stringify(end)}, delivery ${!!delivery}`)

    if (chain.receiptReads < 1) fail('fenced', 'the stored hash was never read')
  })
}
