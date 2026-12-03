import {
  isAddressEqual,
  parseEventLogs,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
} from 'viem'
import { Abis, Actions } from 'viem/tempo'
import { chainSnapshot, type Client } from '../../chain/deploy/network.ts'
import type { Database } from '../../db/index.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { Operation, Operations as PaymentOperations } from '../payments/operations.ts'
import type { PoolFundingPort } from '../pool-funding/capability.ts'
import { mintUnits } from '../pool-funding/terms.ts'
import { servingPins } from './amm-policy.ts'
import { isDemoDeployment, poolUnits } from './demo.ts'
import { topUpJournal } from './demo-journal.ts'
import {
  demoTopUps,
  type FaucetCapability,
  type FaucetReceipt,
  type SponsorCapability,
} from './demo-topups.ts'

/** The demo dashboard's public capabilities; adminRoutes mounts them only when present. */
export type DemoDashboard = { origin: string; topUps: ReturnType<typeof demoTopUps> }

// A corporate deposit the ledger reports is the sponsor's own, minted to the sponsor.
function sponsorDeposit(op: Operation, sponsor: Address) {
  if (
    op.kind !== 'corporate_deposit' ||
    !isAddressEqual(op.owner, sponsor) ||
    !isAddressEqual(op.recipient, sponsor)
  )
    throw new Error('Corporate deposit is not the sponsor top-up')

  return op
}

/**
 * The sponsor's corporate deposit, owned by and minted to `sponsor`, which must be the payment
 * operations' own sponsor wallet. Reported by its finalized mint.
 */
export function sponsorCapability(ops: PaymentOperations, sponsor: Address): SponsorCapability {
  return {
    async deposit(key, amount) {
      return sponsorDeposit(await ops.corporateDeposit(key, amount), sponsor)
    },
    async delivered(operationId) {
      const op = sponsorDeposit(await ops.status(sponsor, operationId), sponsor)
      return op.finalizedDelivery?.txHash ?? null
    },
  }
}

/**
 * Faucet grants to the two fixed fee-token wallets, observed to finality on the canonical chain.
 * A successful receipt reports only the TIP-20 assets it credited to `account`; the top-up
 * decides whether that is the grant it asked for (demo-topups.ts).
 */
export function faucetCapability(
  client: Pick<Client, 'getBlock' | 'getChainId' | 'getTransactionReceipt' | 'request'>,
  clock: Runtime['clock'],
  allowed: readonly Address[],
): FaucetCapability {
  return {
    async fund(account) {
      if (!allowed.some((a) => isAddressEqual(a, account)))
        throw new Error('Faucet account is not a demo service wallet')

      return Actions.faucet.fund(client as Client, { account })
    },
    async receipt(hash: Hex, account: Address): Promise<FaucetReceipt | null> {
      let receipt

      try {
        receipt = await client.getTransactionReceipt({ hash })
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null

        throw error
      }

      const finalized = await chainSnapshot(client as Client, clock)

      if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) return null

      if (receipt.blockNumber > finalized.number) return null

      // A receipt from a block the canonical chain no longer has is not final evidence.
      const block = await client.getBlock({ blockNumber: receipt.blockNumber })

      if (block.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) return null

      if (receipt.status !== 'success') return { status: 'reverted' }

      const credits = parseEventLogs({
        abi: Abis.tip20,
        eventName: ['Transfer', 'Mint'],
        logs: receipt.logs,
      }).filter((l) => isAddressEqual(l.args.to, account))
      return { status: 'success', credited: [...new Set(credits.map((l) => l.address))] }
    },
  }
}

/**
 * Builds the public top-ups for the hosted demo, or null on every other deployment. Inputs are
 * the serving release's verified manifest bytes and configured origin, never a request.
 * `sponsor` is the payment operations' sponsor wallet. The Fee AMM pool is listed from the
 * serving manifest; `pool` is the host's pinned broker (deploy/pool-broker/client.ts), offered
 * only while it is reachable, or null where this deployment has none.
 */
export function demoDashboard(config: {
  origin: string
  chainId: number
  db: Database
  client: Client
  runtime: Pick<Runtime, 'clock'>
  manifestBytes: Buffer
  explorerBase: string
  sponsor: Address
  issuer: Address
  treasury: Address
  feeSymbol: string
  ops: PaymentOperations
  pool: PoolFundingPort | null
}): DemoDashboard | null {
  if (!isDemoDeployment(config)) return null

  // The reviewed pool terms are the broker's one mint, unit for unit.
  if (poolUnits !== mintUnits) throw new Error('Pool top-up terms differ from the broker mint')

  const { runtime, client } = config
  const { pins } = servingPins(config.manifestBytes)

  if (!isAddressEqual(pins.treasury, config.treasury))
    throw new Error('Serving manifest treasury mismatch')

  if (
    isAddressEqual(config.sponsor, config.issuer) ||
    isAddressEqual(config.sponsor, pins.treasury)
  )
    throw new Error('Demo service wallets overlap')

  return {
    origin: config.origin,
    topUps: demoTopUps({
      journal: topUpJournal(config.db),
      recipients: {
        sponsor: config.sponsor,
        issuer: config.issuer,
        treasury: pins.treasury,
        poolId: pins.poolId,
        feeSymbol: config.feeSymbol,
        feeToken: pins.validatorToken,
      },
      explorerBase: config.explorerBase,
      now: () => new Date(runtime.clock.now()),
      sponsor: sponsorCapability(config.ops, config.sponsor),
      faucet: faucetCapability(client, runtime.clock, [config.issuer, pins.treasury]),
      pool: config.pool,
    }),
  }
}
