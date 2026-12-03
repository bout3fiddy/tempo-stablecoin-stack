import { type AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData, isAddressEqual, parseEventLogs, type Hex } from 'viem'
import { Abis, Actions } from 'viem/tempo'
import { requireRecovery, type LimitedKey } from '../../chain/recovery/plan.ts'
import { verifyLimitedKey } from '../../chain/recovery/state.ts'
import { balance, broadcast, client, envelope, head, token } from './network.ts'
import { AdmissionError } from './admission.ts'
import { verifyLimitedSignature } from '../../chain/recovery/verify.ts'
import type { Keys } from './quorum.ts'

export async function checkSpending(
  keys: Keys,
  grant: LimitedKey,
  plan: { expiry: bigint; nextConfig: AccountConfig.Config },
  challenge: Hex,
  approvalCall: { to: Hex; data: Hex },
) {
  const { expiry, nextConfig } = plan
  const { address: account } = keys.a
  const recipient = keys.h.address
  const start = (await head()).number
  const [senderBefore, recipientBefore] = await Promise.all([
    balance(account, start),
    balance(recipient, start),
  ])
  requireRecovery(senderBefore > grant.capUnits, 'Over-cap control requires sufficient balance')
  const signature = await keys.b.sign({ hash: challenge })
  await verifyLimitedSignature(client, account, grant.b, challenge, signature, start)

  const transfer = (amount: bigint) => ({
    to: token,
    data: encodeFunctionData({
      abi: Abis.tip20,
      functionName: 'transfer',
      args: [recipient, amount],
    }),
  })
  const attempt = async (call: { to: Hex; data: Hex }, negative?: 'scope' | 'cap') => {
    const tx = await envelope(account, [call])
    const signed = SignatureEnvelope.from(
      await keys.b.sign({ hash: TxEnvelopeTempo.getSignPayload(tx) }),
    )
    let receipt

    try {
      receipt = await broadcast(account, tx, signed, keys.sponsor)
    } catch (error) {

      // Only a policy rejection is evidence. Transport, fee and nonce failures are not.
      if (negative && error instanceof AdmissionError && error.denial === negative) return

      throw error
    }

    if (negative) {
      requireRecovery(
        receipt.status === 'reverted' && receipt.gasUsed < tx.gas,
        'Forbidden B call succeeded or exhausted gas',
      )
      return
    }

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
            isAddressEqual(args.to, recipient) &&
            transfer(args.amount).data === call.data,
        ),
      'Missing exact B transfer',
    )
  }

  // The preceding positive control settled this exact zero approval with H+C, not B.
  await attempt(approvalCall, 'scope')

  // Attempt a version-only update. Even unexpected success grants nobody new authority.
  const { to, data } = Actions.accounts.updateConfig.call({ currentConfig: nextConfig, nextConfig })
  await attempt({ to, data }, 'scope')
  await attempt(transfer(6n))
  await verifyLimitedKey(client, account, grant, expiry, 4n, (await head()).number)
  await attempt(transfer(5n), 'cap')
  await verifyLimitedKey(client, account, grant, expiry, 4n, (await head()).number)
  await attempt(transfer(4n))
  await attempt(transfer(1n), 'cap')
  const end = (await head()).number
  await verifyLimitedKey(client, account, grant, expiry, 0n, end)
  requireRecovery(
    senderBefore - (await balance(account, end)) === grant.capUnits &&
      (await balance(recipient, end)) - recipientBefore === grant.capUnits,
    'Unexpected net test-token movement',
  )
}
