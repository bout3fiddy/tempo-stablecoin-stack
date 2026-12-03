// The live recovery runner's ledger evidence (tools/replay/ledger.ts), judged on the simulated
// service (S8: tests/recovery/live-evidence.test.ts). The live runner kills the
// real service at its cut points and reads the ledger with `ledger()` to tell a cut state from a
// recovered one. Here the S2 world (sim/service.ts) serves the runner's own journey (a $2 deposit,
// a $1 transfer to another wallet and a $1 redemption) with the real wallet code, and the checker
// reads the real ledger the service left, at the deposit's cut and after each operation settles:
//   - cut: while finality is held back (the chain's finality stalls), the deposit's mint is bound
//     and included but not settled, and only the cut check accepts it;
//   - done: once settled, each operation's done check accepts its original key, reference, hash
//     and bank leg, and the cut check refuses it;
//   - mismatch: the done check refuses any other effect, hash, key or reference.
// Each property is a list of violations; the scenario replays from its seed.
import type { Hex } from 'viem'
import { privateKeyToAddress } from 'viem/accounts'
import { alias, type Kind, type Original } from '../tools/replay/evidence.ts'
import { ledger } from '../tools/replay/ledger.ts'
import { deployment as webDeployment } from '../web/deployment.ts'
import { request } from '../web/http.ts'
import { payments as walletApi } from '../web/payments/api.ts'
import { review, signReviewed } from '../web/payments/review.ts'
import type { Terms } from '../web/payments/terms.ts'
import { openWallet } from '../web/wallet/session.ts'
import { EventLog } from './log.ts'
import { runService, type JourneyWorld } from './service.ts'
import type { Cluster } from './storage.ts'

export interface EvidenceRun {
  seed: bigint
  hash: string
  statements: number
  /** The checks made, by kind and phase, and whether each accepted. */
  checks: string[]
  violations: string[]
}

const other = (hex: string) => `${hex.slice(0, -1)}${hex.endsWith('0') ? '1' : '0'}` as Hex

export async function runEvidence(
  cluster: Cluster,
  seed: bigint,
  options: { log?: EventLog } = {},
): Promise<EvidenceRun> {
  const checks: string[] = []
  const violations: string[] = []

  async function journey(world: JourneyWorld) {
    const { until, chain, db, key } = world
    const payee = privateKeyToAddress(
      `0x${Buffer.from(world.sim.random.workload.fork('recipient').bytes(32)).toString('hex')}`,
    )
    // The wallet speaks checksummed addresses; the ledger stores them in lower case.
    const recipient = payee.toLowerCase() as Hex

    await until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )
    const wallet = await openWallet('register')
    const config = { owner: wallet.address.toLowerCase() as Hex, recipient }
    const manifest = webDeployment(await request('/api/deployment'))
    const api = walletApi({ owner: wallet.address, deployment: manifest })
    const row = async (sql: string, args: unknown[]) =>
      (await db.transaction((tx) => tx.query(sql, args))).rows[0]
    const original = async (kind: Kind, id: string, requestKey: string): Promise<Original> => {
      const op = await row(
        `SELECT o.reference,a.network_hash,b.id::text AS credit FROM operations o
        JOIN signed_attempts a ON a.operation_id=o.id
        LEFT JOIN bank_movements b ON b.operation_id=o.id AND b.kind='deposit'
        WHERE o.id=$1`,
        [id],
      )
      return {
        id,
        key: requestKey,
        ref: op!.reference,
        hash: op!.network_hash,
        credit: kind === 'deposit' ? op!.credit : null,
      }
    }

    /** Expects the checker to accept (`true`) or refuse the evidence. */
    async function judge(
      label: string,
      kind: Kind,
      evidence: Original,
      phase: 'cut' | 'done',
      effect: string | null,
      accept: boolean,
    ) {
      let accepted = true

      try {
        await ledger(db, config, kind, evidence, phase, effect)
      } catch (error) {
        if ((error as Error).name !== 'AssertionError') throw error

        accepted = false
      }

      checks.push(`${label}:${accepted ? 'accepted' : 'refused'}`)

      if (accepted !== accept)
        violations.push(`${label}: the ${phase} check ${accepted ? 'accepted' : 'refused'} it`)
    }

    async function mismatches(kind: Kind, evidence: Original, effect: string | null) {
      const refuse = (label: string, changed: Original) =>
        judge(`${kind} other ${label}`, kind, changed, 'done', effect, false)
      await refuse('hash', { ...evidence, hash: other(evidence.hash) })
      await refuse('key', { ...evidence, key: `${evidence.key}-x` })
      await refuse('ref', { ...evidence, ref: other(evidence.ref) })

      if (effect) await judge(`${kind} other effect`, kind, evidence, 'done', other(effect), false)
    }

    // The deposit, held at its cut: bound and included, never final while finality stalls.
    chain.harm({ finalityStall: 1 })
    const depositKey = key()
    const deposit = await api.create({ kind: 'deposit', amount: '2.00', alias }, depositKey)
    const cut = await until('deposit included', async () => {
      const r = await row(`SELECT network_hash FROM signed_attempts WHERE operation_id=$1`, [
        deposit.id,
      ])
      return r && chain.inspect.included(r.network_hash)
        ? original('deposit', deposit.id, depositKey)
        : undefined
    })
    await judge('deposit at its cut', 'deposit', cut, 'cut', cut.hash, true)
    await judge('deposit at its cut, as done', 'deposit', cut, 'done', cut.hash, false)
    chain.harm({})
    await until('deposit settled', async () =>
      (await api.get(deposit.id)).receipt ? true : undefined,
    )
    await judge('deposit settled', 'deposit', cut, 'done', cut.hash, true)
    await judge('deposit settled, as cut', 'deposit', cut, 'cut', cut.hash, false)
    await mismatches('deposit', cut, cut.hash)

    async function signed(terms: Terms) {
      const k = key()
      const op = await api.create(terms, k)
      const instruction = { id: op.id, owner: wallet.address, terms }
      await signReviewed(
        review(op.quote, instruction, manifest).key,
        async () => (await api.get(op.id)).quote,
        instruction,
        manifest,
        wallet,
        (raw, quoteId) => api.signature(op.id, raw, quoteId),
      )
      return { id: op.id, key: k }
    }

    const transfer = await signed({ kind: 'transfer', amount: '1.00', recipient: payee })
    await until('transfer settled', async () =>
      (await api.get(transfer.id)).receipt ? true : undefined,
    )
    const sent = await original('transfer', transfer.id, transfer.key)
    await judge('transfer settled', 'transfer', sent, 'done', null, true)
    await mismatches('transfer', sent, null)

    const redemption = await signed({ kind: 'redemption', amount: '1.00', alias })
    const paid = await until('payout acknowledged', async () => {
      const r = await row(
        `SELECT receipt_id::text AS id FROM burn_payables WHERE operation_id=$1`,
        [redemption.id],
      )
      return r?.id ?? undefined
    })
    const burned = await original('redemption', redemption.id, redemption.key)
    await judge('redemption paid', 'redemption', burned, 'done', paid, true)
    await judge('redemption paid, as cut', 'redemption', burned, 'cut', paid, false)
    await mismatches('redemption', burned, paid)
  }

  const run = await runService(cluster, seed, { journey, log: options.log ?? new EventLog() })
  violations.push(...run.errors, ...run.trips.map((t) => `trip ${t.what}`))
  return { seed, hash: run.hash, statements: run.statements, checks, violations }
}
