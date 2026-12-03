import { address, fields, requireThat, uint } from './values'
import { feeUnits } from '../shared/units'

// Public, build-time projection of 03's reviewed manifest. Never accept policy from a quote.
export function deployment(input: unknown) {
  const m = fields(input, 'chainId decimals token controller sponsor explorer maxFeeUnits')
  requireThat(m.chainId === 42431, 'Expected the Moderato deployment.')
  requireThat(m.decimals === 6, 'Expected the Moderato deployment.')
  requireThat(m.explorer === 'https://explore.testnet.tempo.xyz', 'Unexpected testnet explorer.')
  const token = address(m.token),
    controller = address(m.controller),
    sponsor = address(m.sponsor)
  requireThat(new Set([token, controller, sponsor]).size === 3, 'Invalid deployment addresses.')
  const maxFeeUnits = feeUnits(uint(m.maxFeeUnits))
  requireThat(maxFeeUnits > 0n, 'No sponsor fee budget configured.')
  return { token, controller, sponsor, chainId: m.chainId, explorer: m.explorer, maxFeeUnits }
}

export type Deployment = ReturnType<typeof deployment>

export function loadDeployment() {
  const raw = import.meta.env.VITE_DEMOUSD_DEPLOYMENT
  requireThat(raw, 'Payments are unavailable until the testnet deployment is configured.')
  return deployment(JSON.parse(raw))
}
