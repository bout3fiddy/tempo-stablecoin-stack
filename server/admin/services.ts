import type { Address } from 'viem'
import { Abis } from 'viem/tempo'
import type { Client } from '../../chain/deploy/network.ts'
import type { ServiceBalance } from '../../web/admin/services.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'

export type ServiceWallets = {
  token: Address
  sponsor: Address
  issuer: Address
  feeToken: Address
  feeSymbol: string
  maxFeeUnits: FeeUnits
  treasury?: Address
}

/**
 * The deployment's own fee payers and float holders: the sponsor pays users' network fees in
 * demoUSD; the issuer signs mints and the treasury runs pool operations, both paying in the fee
 * token. One latest-block read each; a failed read reports the balance as unknown.
 */
export function serviceBalances(client: Client, w: ServiceWallets) {
  const balance = (token: Address, owner: Address) =>
    client
      .readContract({ address: token, abi: Abis.tip20, functionName: 'balanceOf', args: [owner] })
      .then((units) => feeUnits(units as bigint))
      .catch(() => null)

  return async (): Promise<ServiceBalance[]> => {
    const [sponsor, issuer, treasury] = await Promise.all([
      balance(w.token, w.sponsor),
      balance(w.feeToken, w.issuer),
      w.treasury ? balance(w.feeToken, w.treasury) : null,
    ])
    const services: ServiceBalance[] = [
      {
        key: 'sponsor',
        name: 'Sponsor',
        role: 'pays users’ network fees',
        token: 'demoUSD',
        units: sponsor,
        perTx: w.maxFeeUnits,
      },
      {
        key: 'issuer',
        name: 'Issuer',
        role: 'signs mints',
        token: w.feeSymbol,
        units: issuer,
        perTx: w.maxFeeUnits,
      },
    ]

    if (w.treasury)
      services.push({
        key: 'treasury',
        name: 'Treasury',
        role: 'funds pool top ups',
        token: w.feeSymbol,
        units: treasury,
        perTx: w.maxFeeUnits,
      })

    return services
  }
}
