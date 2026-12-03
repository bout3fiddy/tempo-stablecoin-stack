import { AccountConfig } from 'ox/tempo'
import { isAddressEqual, type Address, type Hex } from 'viem'
import { chainSnapshot, requireThat, type Client } from '../../chain/deploy/network.ts'
import { replacement, type Window } from '../../chain/recovery/plan.ts'
import { verifyConfig } from '../../chain/recovery/state.ts'
import type { Database, Sql } from '../../db/index.ts'
import type { PaymentSigning } from '../../shared/protocol/payment-authority.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { loadActivation, verifyLiveGrant, type Activation } from '../identity/grant.ts'
import { requireDailyOwner } from '../recovery-promotion/identity.ts'
import { dailyOwner, type WalletAuthority } from '../relay/recovery-payment.ts'

type Resolution = {
  state: WalletAuthority
  signing: PaymentSigning
  credentialId: string
  cutover: bigint
}

type ReadWindow = (tx: Sql, id: string, hash: Hex) => Promise<Window>
type Keys = {
  a: string
  h: Address | null
  b: string | null
  signer: Address | null
  cutover: string | null
  operation: string | null
  hash: Hex | null
}
type Loaded = {
  row: Keys
  state: WalletAuthority
  activation: Activation | null
}

const keysSql = `SELECT c.id AS a,h.signer AS h,b.id AS b,b.signer,p.cutover_order AS cutover,
       s.operation_id AS operation,a.transaction_hash AS hash FROM credentials c
       LEFT JOIN recovery_signers h ON h.wallet=c.wallet AND h.role='H'
       LEFT JOIN recovery_submissions s ON s.wallet=c.wallet
       LEFT JOIN recovery_signers b ON b.wallet=c.wallet AND b.role='B'
       LEFT JOIN recovery_activations a ON a.id=b.id AND a.operation_id=s.operation_id
       LEFT JOIN recovery_promotions p ON p.id=a.id WHERE c.wallet=$1`

// Use the caller's transaction during signup and payment preparation. When no `tx` is supplied,
// DB reads complete in a short transaction before any chain RPC runs (F6).
export function walletPaymentAuthority(
  db: Database,
  client: Client,
  clock: Pick<Clock, 'now'>,
  pins: { token: Address; cosigner: Address; capUnits: bigint },
  readWindow: ReadWindow,
) {
  async function loadDb(tx: Sql, wallet: Address): Promise<Loaded> {
    const result = await tx.query<Keys>(keysSql, [wallet.toLowerCase()])
    const row = result.rows[0]
    requireThat(row, 'Missing wallet credential')
    requireThat(result.rows.length === 1, 'Missing wallet credential')

    if (!row.h) {
      requireThat(!row.b, 'Incomplete wallet registry')
      requireThat(!row.operation, 'Incomplete wallet registry')
      return { row, state: { phase: 'primitive' }, activation: null }
    }

    const owners = { a: wallet, h: row.h, c: pins.cosigner }

    if (!row.operation) return { row, state: { phase: 'enrolled', owners }, activation: null }

    requireThat(row.b, 'Recovery is not finalized')
    requireThat(row.signer, 'Recovery is not finalized')
    requireThat(row.hash, 'Recovery is not finalized')

    if (row.cutover) {
      const state = await requireDailyOwner(tx, { client, clock }, pins, row.b)
      return { row, state, activation: null }
    }

    const grant = { b: row.signer, token: pins.token, capUnits: pins.capUnits }
    const replacementWindow = await readWindow(tx, row.operation, row.hash)
    const activation = await loadActivation(tx, row.b, clock, { client, ...pins })
    return { row, state: { phase: 'limited', owners, grant, replacementWindow }, activation }
  }

  async function finalizeResolution(wallet: Address, loaded: Loaded): Promise<Resolution> {
    const { row, state, activation } = loaded
    const base = { version: 1, wallet } as const
    const phase = state.phase
    const cutover = BigInt(row.cutover ?? 0)
    const promoted = cutover > 0n
    requireThat((phase === 'promoted') === promoted, 'Promotion registry mismatch')
    if (phase !== 'primitive') requireThat(isAddressEqual(state.owners.a, wallet), 'Wrong wallet')

    if (phase === 'limited') {
      requireThat(row.b, 'Missing activated credential')
      requireThat(activation, 'Missing activated credential')
      const { remaining } = await verifyLiveGrant(activation, clock, { client, ...pins })
      const { nextConfig, expiry } = replacement(state.owners, state.grant, state.replacementWindow)
      requireThat(
        isAddressEqual(activation.signer, state.grant.b),
        'Activation no longer matches the reviewed grant',
      )
      requireThat(
        activation.config_commitment === AccountConfig.getCommitment(nextConfig),
        'Activation no longer matches the reviewed grant',
      )
      requireThat(
        +activation.expires_at === Number(expiry) * 1000,
        'Activation no longer matches the reviewed grant',
      )
      requireThat(
        isAddressEqual(state.grant.token, pins.token),
        'Activation no longer matches the reviewed grant',
      )
      requireThat(
        state.grant.capUnits === pins.capUnits,
        'Activation no longer matches the reviewed grant',
      )
      const signing = {
        ...base,
        phase,
        signer: state.grant.b,
        token: pins.token,
        expires: Number(expiry),
        capUnits: String(pins.capUnits),
        remainingUnits: String(remaining),
      }
      return { state, signing, credentialId: row.b, cutover }
    }

    if (phase === 'primitive') {
      await currentConfig(wallet, null)
      return { state, signing: { ...base, phase, signer: wallet }, credentialId: row.a, cutover }
    }

    const owner = dailyOwner(state)

    // requireDailyOwner already checks the current commitment, revocation and canonical anchor.
    if (phase === 'enrolled') await currentConfig(wallet, owner.config)

    const signing = { ...base, phase, signer: owner.key, config: AccountConfig.toRpc(owner.config) }
    const credentialId = phase === 'promoted' ? row.b : row.a
    requireThat(credentialId, 'Missing daily credential')
    return { state, signing, credentialId, cutover }
  }

  async function currentConfig(wallet: Address, config: AccountConfig.Config | null) {
    const head = await chainSnapshot(client, clock)
    await verifyConfig(client, wallet, head.number, config)
    const block = await client.getBlock({ blockNumber: head.number })
    const age = BigInt(Math.floor(clock.now() / 1000)) - head.timestamp
    requireThat(head.hash, 'Uncertain finalized payment authority')
    requireThat(block.number === head.number, 'Uncertain finalized payment authority')
    requireThat(head.hash === block.hash, 'Uncertain finalized payment authority')
    requireThat(age >= -10n, 'Uncertain finalized payment authority')
    requireThat(age <= 120n, 'Uncertain finalized payment authority')
  }

  async function resolve(wallet: Address, tx?: Sql): Promise<Resolution> {
    const loaded = tx ? await loadDb(tx, wallet) : await db.transaction((t) => loadDb(t, wallet))
    return finalizeResolution(wallet, loaded)
  }

  return { client, clock, resolve, load: async (wallet: Address) => (await resolve(wallet)).state }
}

export type WalletPayments = ReturnType<typeof walletPaymentAuthority>
