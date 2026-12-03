import { BaseError, encodeFunctionData, isAddressEqual, numberToHex, type Hex } from 'viem'
import { Abis, Formatters } from 'viem/tempo'
import { chainSnapshot, requireThat, type Client } from '../../chain/deploy/network.ts'
import type { Clock } from '../../shared/runtime/index.ts'
import { chainChecks } from '../relay/chain.ts'
import type { Policy } from '../relay/prepare.ts'
import type { Deployment } from '../main/ports.ts'
import type { FeeUnits } from '../../shared/units.ts'

// A host assertion or method-not-found is not proof of ordered batch execution. Probe the
// configured endpoint, with this deployment and payer, without signing or changing state.
async function batchAdmission(client: Client, d: Deployment, clock: Pick<Clock, 'now'>) {
  const head = await chainSnapshot(client, clock)
  const tag = numberToHex(head.number)
  const call = {
    to: d.token,
    value: 0n,
    data: encodeFunctionData({
      abi: Abis.tip20,
      functionName: 'decimals',
    }),
  }
  const simulate = (method: 'eth_call' | 'eth_estimateGas', invalid: boolean) => {
    const fields = {
      type: 'tempo',
      account: d.issuer,
      from: d.issuer,
      feePayer: d.sponsor,
      feeToken: d.token,
      keyType: 'webAuthn',
      keyData: '0x0578',
      calls: [call, { ...call, data: invalid ? ('0xffffffff' as const) : call.data }],
    } as const
    const request = Formatters.formatTransactionRequest(fields)
    type Rpc = { Method: typeof method; Parameters: [typeof request, Hex]; ReturnType: Hex }
    return client.request<Rpc>({ method, params: [request, tag] })
  }

  for (const method of ['eth_call', 'eth_estimateGas'] as const) {
    const output = await simulate(method, false)
    requireThat(
      output &&
        (method === 'eth_call' ? output === numberToHex(6, { size: 32 }) : BigInt(output) > 0n),
      'Unsupported batch result',
    )
    let reverted = false

    try {
      await simulate(method, true)
    } catch (error) {
      reverted =
        error instanceof BaseError &&
        !!error.walk(
          (cause) =>
            (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 3) ||
            (cause instanceof BaseError && /execution reverted/i.test(cause.details ?? '')),
        )
    }

    requireThat(reverted, 'RPC did not verify failing second call')
  }

  return (await client.getBlock({ blockNumber: head.number })).hash === head.hash
}

export async function liveChecks(
  client: Client,
  d: Deployment,
  policy: Policy,
  treasury: { validators: readonly `0x${string}`[]; issuerMinimumUnits: FeeUnits },
  clock: Pick<Clock, 'now'>,
) {
  const checks = chainChecks(client, policy, {
    ...treasury,
    validatorToken: d.feeToken,
    issuer: d.issuer,
    batchSimulationVerified: await batchAdmission(client, d, clock),
  })
  return {
    quote: checks.quote,
    preflight: async (...args: Parameters<typeof checks.preflight>) => {
      const [review, payer] = args

      // Demo Issuer's sponsor, or the owner paying its own fee on an explicit wallet-paid review.
      requireThat(
        review.payment === 'sponsor'
          ? isAddressEqual(payer, d.sponsor)
          : isAddressEqual(payer, review.transaction.from),
        'Unexpected fee payer',
      )
      const original = await client.getBlock({ blockNumber: review.routing.blockNumber })
      requireThat(original.hash === review.routing.blockHash, 'Original route no longer canonical')
      return checks.preflight(...args)
    },
  }
}
