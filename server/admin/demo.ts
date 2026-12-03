import type { Address, Hex } from 'viem'

/**
 * The one deployment where the admin dashboard is a credential-free demo: the Stockholm service
 * at https://demousd.example on Tempo Moderato (chain 42431). Both inputs come from trusted service
 * configuration (the serving release's configured origin and the verified deployment's chain),
 * never from a request's Host, forwarded header, cookie or query. Every other deployment keeps
 * the guarded operator console.
 */
export const demoOrigin = 'https://demousd.example'
export const demoChainId = 42431

export function isDemoDeployment(config: { origin: string; chainId: number }) {
  return config.origin === demoOrigin && config.chainId === demoChainId
}

export type Target = 'sponsor' | 'issuer' | 'treasury' | 'pool'
export const targets: readonly Target[] = ['sponsor', 'issuer', 'treasury', 'pool']

/** The deployment's fixed demo service wallets and pool, from the serving release only. */
export type DemoRecipients = {
  sponsor: Address
  issuer: Address
  treasury: Address
  poolId: Hex
  feeSymbol: string

  /** The fee token both faucet-funded wallets spend; a grant must credit it. */
  feeToken: Address
}

/**
 * What one public top-up does. Amounts are fixed server-side; a visitor chooses only the target.
 * `units` is null for a faucet grant, whose amount the testnet faucet decides.
 */
export type TopUpTerms = {
  target: Target
  label: string
  method: 'corporate deposit' | 'testnet faucet' | 'fee amm mint'
  recipient: Address | Hex
  token: string
  units: bigint | null
}

/** Per-target caps: one top-up per cooldown, and at most `perDay` in any 24 hours. */
export type TopUpLimit = { cooldownSeconds: number; perDay: number }

export const limits: Record<Target, TopUpLimit> = {
  sponsor: { cooldownSeconds: 60, perDay: 10 },
  issuer: { cooldownSeconds: 600, perDay: 3 },
  treasury: { cooldownSeconds: 600, perDay: 3 },
  pool: { cooldownSeconds: 60, perDay: 10 },
}

/** All targets together, in any 24 hours. */
export const globalPerDay = 24

/** Unconfirmed proposals any visitor may open in an hour; each lives for `proposalSeconds`. */
export const proposalsPerHour = 120
export const proposalSeconds = 300

/** 1.00 demoUSD to the sponsor; 0.10 validator token into the Fee AMM pool. */
export const sponsorUnits = 1_000_000n
export const poolUnits = 100_000n

export function topUpTerms(target: Target, r: DemoRecipients): TopUpTerms {
  switch (target) {
    case 'sponsor':
      return {
        target,
        label: 'Sponsor float',
        method: 'corporate deposit',
        recipient: r.sponsor,
        token: 'demoUSD',
        units: sponsorUnits,
      }
    case 'issuer':
      return {
        target,
        label: 'Issuer gas',
        method: 'testnet faucet',
        recipient: r.issuer,
        token: r.feeSymbol,
        units: null,
      }
    case 'treasury':
      return {
        target,
        label: 'Treasury',
        method: 'testnet faucet',
        recipient: r.treasury,
        token: r.feeSymbol,
        units: null,
      }
    case 'pool':
      return {
        target,
        label: 'Fee AMM pool',
        method: 'fee amm mint',
        recipient: r.poolId,
        token: r.feeSymbol,
        units: poolUnits,
      }
  }
}

export function isTarget(value: unknown): value is Target {
  return typeof value === 'string' && (targets as readonly string[]).includes(value)
}
