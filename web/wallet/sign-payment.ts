import * as PublicKey from 'ox/PublicKey'
import { Account, Transaction } from 'viem/tempo'
import type { Review } from '../payments/review'
import { address, requireThat } from '../values'
import type { Identity } from './passkey'
import { askBrowser } from './prompt'

// Called only after rebuilding every field of the reviewed transaction. Never export a digest
// signing callback or expose the account through a browser API.
export function signPayment(tx: Review['tx'], wallet: Identity) {
  const { signing, rpId } = wallet
  const options: Account.fromWebAuthnP256.Options = { rpId }

  if (signing) {
    options.getFn = async (request) => {
      const credential = await askBrowser(
        (credentials) => credentials.get(request as CredentialRequestOptions),
        undefined,
        wallet.id,
      )
      requireThat(credential?.id === wallet.id, 'Payment credential changed.')
      return credential
    }
  }

  const local = Account.fromWebAuthnP256(wallet, options)
  requireThat(tx.from === wallet.address, 'Local payment credential mismatch.')
  requireThat(
    address(local.address) === (signing?.signer ?? tx.from),
    'Local payment credential mismatch.',
  )

  if (!signing || signing.phase === 'primitive') return local.signTransaction(tx)

  if (signing.phase === 'limited') {
    const { x, y, prefix } = PublicKey.fromHex(wallet.publicKey)
    return Account.from({
      access: wallet.address,
      keyType: 'webAuthn',
      publicKey: { x: BigInt(x), y: BigInt(y), prefix },
      sign: local.sign,
    }).signTransaction(tx)
  }

  const account = Account.deserialize(
    { address: wallet.address, config: signing.config },
    { credentials: [wallet], getFn: options.getFn },
  )
  return account.signTransaction(tx, { serializer: Transaction.serialize })
}
