import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  BaseError,
  RpcRequestError,
  encodeErrorResult,
  isAddressEqual,
  parseEventLogs,
  type Hex,
} from 'viem'
import { sendRawTransactionSync } from 'viem/actions'
import { Abis, Actions } from 'viem/tempo'
import { requireRecovery } from '../../chain/recovery/plan.ts'
import { verifyOwners } from '../../chain/recovery/verify.ts'
import { AdmissionError, admissionError } from '../recovery-protocol/admission.ts'
import { balance, broadcast, client, envelope, head, token } from '../recovery-protocol/network.ts'
import { approvals, sponsored, type Envelope, type Wallet } from './fixture.ts'

export async function transfer(keys: Wallet) {
  const { to, data } = Actions.token.transfer.call({ token, to: keys.h.address, amount: 1n })
  return envelope(keys.a.address, [{ to, data }])
}

const revokedSelector = encodeErrorResult({
  abi: Abis.accountKeychain,
  errorName: 'KeyAlreadyRevoked',
})

function isRevokedKeyDenial(error: unknown) {
  const rpc = error instanceof BaseError && error.walk((cause) => cause instanceof RpcRequestError)

  if (!(rpc instanceof RpcRequestError) || rpc.status !== undefined || rpc.code !== -32000) {
    return false
  }

  const extra = rpc.data
  const raw = typeof extra === 'object' && extra && 'data' in extra ? extra.data : extra

  if (typeof raw === 'string' && raw.startsWith('0x')) return raw === revokedSelector

  // Tempo also emits zero-argument errors as Name(Name), without ABI data. Do not accept
  // expired, not found, generic signer errors, or a mere mention of a key being revoked.
  const message = typeof extra === 'object' && extra && 'message' in extra ? extra.message : raw
  const debug = /\bKeyAlreadyRevoked\(KeyAlreadyRevoked\)\)*\s*$/u
  return [rpc.details, message].some(
    (text) => typeof text === 'string' && text.length <= 512 && debug.test(text),
  )
}

// A submission timeout or arbitrary revert does not demonstrate that authorization failed.
async function requireDenied(keys: Wallet, tx: Envelope, path: 'primitive A' | 'wrapped B') {
  const signer = path === 'primitive A' ? keys.a : keys.wrapped
  const signature = await signer.sign({ hash: TxEnvelopeTempo.getSignPayload(tx) })
  const { bytes } = sponsored(keys, tx, SignatureEnvelope.from(signature))

  try {
    await sendRawTransactionSync(client, {
      serializedTransaction: bytes,
      timeout: 8000,
      throwOnReceiptRevert: false,
    })
  } catch (error) {
    const classified = admissionError(error)

    if (isRevokedKeyDenial(error)) {
      if (path !== 'wrapped B') throw classified

      console.log('Wrapped B rejected: RPC -32000, KeyAlreadyRevoked', revokedSelector)
      return
    }

    if (path === 'primitive A' && classified instanceof AdmissionError) {
      if (classified.denial === 'signer') return
    }

    throw classified
  }

  throw new Error('Forbidden signature reached inclusion')
}

export async function proveAuthority(
  keys: Wallet,
  config: AccountConfig.Config,
  setStage: (stage: string) => void,
) {
  const tx = await transfer(keys)
  const payload = TxEnvelopeTempo.getSignPayload(tx)
  const account = keys.a.address
  const digest = AccountConfig.getSignPayload({ account, config, payload })
  const signers = await approvals(keys, config, payload)
  const start = (await head()).number
  const proof = (signature: Hex) => {
    const primitive = SignatureEnvelope.from(signature)
    requireRecovery(
      primitive.type === 'webAuthn' || primitive.type === 'secp256k1',
      'Expected owner',
    )
    return SignatureEnvelope.from({
      type: 'configurable',
      account,
      config,
      signatures: [primitive],
    })
  }
  const owner = proof(await keys.b.sign({ hash: digest }))
  const verify = (signature: SignatureEnvelope.Configurable) =>
    verifyOwners(client, account, payload, signature, start)
  requireRecovery(await verify(owner), 'Daily B not accepted alone')
  const signatures = SignatureEnvelope.sortApprovals({
    account,
    config,
    payload,
    signatures: [...proof(signers.h).signatures, ...proof(signers.c).signatures],
  })
  requireRecovery(await verify({ ...owner, signatures }), 'Retained H+C not accepted together')

  for (const signature of [signers.h, signers.c, await keys.a.sign({ hash: digest })]) {
    requireRecovery(!(await verify(proof(signature))), 'Unexpected single owner authority')
  }

  // Same call, nonce, gas, sponsor and native bounds as the positive owner transfer. The exact
  // wrapped signer also succeeded in the limited phase. Neither forbidden sender may be included.

  setStage('retired primitive A transfer submission')
  await requireDenied(keys, tx, 'primitive A')
  setStage('revoked wrapped B transfer submission')
  await requireDenied(keys, tx, 'wrapped B')
  setStage('daily B owner transfer and finalized balance reconciliation')
  const senderBefore = await balance(account, start)
  const recipientBefore = await balance(keys.h.address, start)
  const receipt = await broadcast(account, tx, owner, keys.sponsor)
  const logs = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'Transfer',
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, token)),
  })
  requireRecovery(
    receipt.status === 'success' &&
      logs.some(
        ({ args }) =>
          isAddressEqual(args.from, account) &&
          isAddressEqual(args.to, keys.h.address) &&
          args.amount === 1n,
      ) &&
      senderBefore - (await balance(account, receipt.blockNumber)) === 1n &&
      (await balance(keys.h.address, receipt.blockNumber)) - recipientBefore === 1n,
    'Daily owner transfer not reconciled',
  )
}
