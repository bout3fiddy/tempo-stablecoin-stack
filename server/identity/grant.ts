import { HTTPException } from 'hono/http-exception'
import type { Address, Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import { verifyLimitedKey, verifyRetiredKey } from '../../chain/recovery/state.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import type { Sql } from '../../db/index.ts'
import { InvalidProof } from './login-key.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export interface GrantPolicy {
  client: Client
  token: Address
  capUnits: bigint
}

export type Activation = {
  wallet: Address
  signer: Address
  block_number: string
  block_hash: Hex
  config_commitment: Hex
  expires_at: Date
  token: Address
  cap_units: string
}

/** DB-only activation lookup so chain checks run outside `db.transaction` (F6). */
export async function loadActivation(
  tx: Sql,
  id: string,
  clock: Pick<Clock, 'now'>,
  policy: GrantPolicy | undefined,
): Promise<Activation> {
  if (!policy) throw new InvalidProof()

  check(id.length > 0, 'Missing activation credential ID')
  check(policy.capUnits > 0n, 'Grant cap must be positive')
  const {
    rows: [activation],
  } = await tx.query<Activation>(
    `SELECT r.wallet,r.signer,a.block_number,a.block_hash,a.config_commitment,a.expires_at,
            a.token,a.cap_units FROM recovery_activations a JOIN recovery_signers r USING(id)
      JOIN wallet_login_keys k ON k.id=r.id AND k.authority='limited'
      WHERE a.id=$1`,
    [id],
  )

  if (
    !activation ||
    clock.now() >= +activation.expires_at ||
    activation.token !== policy.token.toLowerCase() ||
    BigInt(activation.cap_units) !== policy.capUnits
  ) {
    throw new InvalidProof()
  }

  return activation
}

/** RPC-only verification of a loaded activation; runs with zero database connections held (F6). */
export async function verifyLiveGrant(
  activation: Activation,
  clock: Pick<Clock, 'now'>,
  policy: GrantPolicy,
) {
  check(policy.capUnits > 0n, 'Grant cap must be positive')
  check(BigInt(activation.block_number) >= 0n, 'Invalid activation block')

  try {
    const remaining = await checkGrant(activation, policy, clock)
    check(remaining >= 0n, 'Negative grant remaining limit')
    return { activation, remaining }
  } catch (error) {
    if (error instanceof InvalidProof) throw error

    throw new HTTPException(503, { message: 'Finalized recovery authority unavailable' })
  }
}

/** Authentication can confirm the currently enrolled signer, but cannot authorize a transfer.
 * The chain enforces the call and remaining budget at execution. Never cache an RPC failure. */
export async function requireLiveGrant(
  tx: Sql,
  id: string,
  clock: Pick<Clock, 'now'>,
  policy: GrantPolicy | undefined,
) {
  const activation = await loadActivation(tx, id, clock, policy)
  return verifyLiveGrant(activation, clock, policy!)
}

async function checkGrant(activation: Activation, policy: GrantPolicy, clock: Pick<Clock, 'now'>) {
  const { client } = policy
  const { wallet, signer } = activation
  const block = await chainSnapshot(client, clock)
  const anchor = BigInt(activation.block_number)
  const expiry = BigInt(+activation.expires_at / 1000)

  if (block.number < anchor || block.timestamp >= expiry) throw new InvalidProof()

  const grant = { b: signer, token: policy.token, capUnits: policy.capUnits }
  const blockNumber = block.number
  const keychain = {
    address: Addresses.accountKeychain,
    abi: Abis.accountKeychain,
    blockNumber,
  } as const
  const [recorded, commitment, root, [remaining]] = await Promise.all([
    client.getBlock({ blockNumber: anchor }),
    client.readContract({
      address: Addresses.configurableAccount,
      abi: Abis.configurableAccount,
      functionName: 'getConfigCommitment',
      args: [wallet],
      blockNumber,
    }),
    client.readContract({ ...keychain, functionName: 'isAdminKey', args: [wallet, wallet] }),
    client.readContract({
      ...keychain,
      functionName: 'getRemainingLimitWithPeriod',
      args: [wallet, signer, policy.token],
    }),
  ])

  if (
    recorded.hash !== activation.block_hash ||
    commitment !== activation.config_commitment ||
    root
  ) {
    throw new InvalidProof()
  }

  await Promise.all([
    verifyLimitedKey(client, wallet, grant, expiry, remaining, blockNumber),
    verifyRetiredKey(client, wallet, blockNumber),
  ])
  const head = await client.getBlock({ blockNumber })
  const now = BigInt(Math.floor(clock.now() / 1000))

  if (
    !block.hash ||
    head.number !== blockNumber ||
    head.hash !== block.hash ||
    now < block.timestamp - 10n ||
    now > block.timestamp + 120n ||
    now >= expiry
  ) {
    throw new InvalidProof()
  }

  return remaining
}
