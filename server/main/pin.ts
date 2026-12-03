import type { Deployment } from './ports.ts'

// The deployment facts the browser may see. Kept out of app.ts so configuration and tooling can
// use it without loading the HTTP application.
export function publicPin(p: Deployment) {
  return {
    chainId: p.chainId,
    decimals: 6,
    token: p.token,
    controller: p.controller,
    sponsor: p.sponsor,
    explorer: 'https://explore.testnet.tempo.xyz',
    maxFeeUnits: String(p.maxFeeUnits),
  }
}
