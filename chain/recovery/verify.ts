import { AccountConfig, SignatureEnvelope } from 'ox/tempo'
import {
  BaseError,
  ContractFunctionRevertedError,
  isAddressEqual,
  type Address,
  type Hex,
} from 'viem'
import { Actions } from 'viem/tempo'
import type { Client } from '../deploy/network.ts'
import { requireRecovery } from './plan.ts'

// An explicit verifier revert denotes an invalid signature. Missing code, bad return data,
// transport errors and unavailable historical state must not become a successful negative test.
async function verifierResult(read: () => Promise<boolean>) {
  try {
    return await read()
  } catch (error) {
    if (
      error instanceof BaseError &&
      error.walk((cause) => cause instanceof ContractFunctionRevertedError)
    ) {
      return false
    }

    throw error
  }
}

export function verifyOwners(
  client: Client,
  account: Address,
  hash: Hex,
  envelope: SignatureEnvelope.Configurable,
  blockNumber: bigint,
) {
  return verifierResult(() =>
    client.readContract({
      ...Actions.accounts.verifyHash.call({
        account,
        hash,
        signature: SignatureEnvelope.serialize(envelope),
      }),
      blockNumber,
    }),
  )
}

// Verify the specified B, not merely ANY active key for this account. A valid arbitrary-hash
// signature is not transfer authorization; only the native transaction path enforces spending.
export async function verifyLimitedSignature(
  client: Client,
  account: Address,
  b: Address,
  hash: Hex,
  signature: Hex,
  blockNumber: bigint,
) {
  requireRecovery(
    signature.length <= 2 + (21 + AccountConfig.maxOwnerSignatureBytes) * 2,
    'Oversized keychain signature',
  )
  const envelope = SignatureEnvelope.from(signature)
  requireRecovery(envelope.type === 'keychain', 'Signature does not belong to enrolled B')
  requireRecovery(envelope.version === 'v2', 'Signature does not belong to enrolled B')
  requireRecovery(
    isAddressEqual(envelope.userAddress, account),
    'Signature does not belong to enrolled B',
  )
  requireRecovery(envelope.inner.type === 'webAuthn', 'Signature does not belong to enrolled B')
  requireRecovery(
    isAddressEqual(
        SignatureEnvelope.extractAddress({ signature: envelope.inner, payload: hash }),
        b,
      ),
    'Signature does not belong to enrolled B',
  )
  const verify = (admin: boolean) =>
    verifierResult(() =>
      client.readContract({
        ...Actions.accessKey.verifyHash.call({ account, hash, signature, admin }),
        blockNumber,
      }),
    )
  requireRecovery(await verify(false), 'B signature is absent or privileged')
  requireRecovery(!(await verify(true)), 'B signature is absent or privileged')
}
