import type { AccountConfig } from 'ox/tempo'
import type { Address } from 'viem'

// Public evidence for one signing mode, never a capability accepted by the service.
export type PaymentSigning = Readonly<{
  version: 1
  wallet: Address
  signer: Address
}> &
  (
    | { readonly phase: 'primitive' }
    | { readonly phase: 'enrolled' | 'promoted'; readonly config: AccountConfig.Rpc }
    | {
        readonly phase: 'limited'
        readonly token: Address
        readonly expires: number
        readonly capUnits: string
        readonly remainingUnits: string
      }
  )
