import {
  erc20Abi,
  isAddressEqual,
  numberToHex,
  toFunctionSelector,
  type Address,
  type Client,
  type Hex,
} from 'viem'
import { getBlock, getChainId, readContract } from 'viem/actions'
import { VirtualAddress } from 'ox/tempo'
import { dailyOwner, type WalletAuthority } from './recovery-payment.ts'
import { Abis, Actions, Addresses, Formatters } from 'viem/tempo'
import { outgoingPausedReason } from '../../shared/protocol/fee-payment.ts'
import { feeCeiling } from '../submission/fees.ts'
import {
  BlockedSender,
  requirePolicy,
  requireRoute,
  SponsorRefusal,
  type Policy,
  type Review,
  type Routing,
} from './prepare.ts'
import type { RelayPorts } from './sponsor.ts'
import { feeUnits, type FeeUnits } from '../../shared/units.ts'

/** Deployment checks, not request parameters. Never enable an unverified endpoint. */
export interface Treasury {
  batchSimulationVerified: boolean
  validatorToken: Address
  validators: readonly Address[]
  issuer: Address
  issuerMinimumUnits: FeeUnits
}

type Tx = Review['transaction']
const transferSelector = toFunctionSelector('transfer(address,uint256)')
type Block = { number: bigint; hash: Hex; at: number; baseFee: bigint }

// Use one formatted Tempo envelope for both methods. The SDK's estimateGas action strips
// fee caps and its sender-only (feePayer: true) formatter strips the fee token. A wallet-paid
// envelope has no fee payer: the sender pays in the fee token it signs.
type WalletLookup = (account: Address) => Promise<WalletAuthority>

function simulationRequest(tx: Tx, payer: Address, walletPaid: boolean, wallet?: WalletAuthority) {
  const { feePayer: placeholder, ...fields } = tx
  requirePolicy(walletPaid === (placeholder === undefined), 'Fee payer mode mismatch')

  if (wallet && wallet.phase !== 'primitive') {
    requirePolicy(isAddressEqual(wallet.owners.a, tx.from), 'Simulation wallet mismatch')
  }

  if (wallet?.phase === 'limited') {
    const [call] = tx.calls
    requirePolicy(!walletPaid, 'Limited wallet requires one sponsored transfer')
    requirePolicy(tx.calls.length === 1, 'Limited wallet requires one sponsored transfer')
    requirePolicy(call, 'Limited wallet requires one sponsored transfer')
    requirePolicy(
      isAddressEqual(call.to, wallet.grant.token),
      'Limited wallet requires one sponsored transfer',
    )
    requirePolicy(
      call.data.startsWith(transferSelector),
      'Limited wallet requires one sponsored transfer',
    )
  }

  const owner =
    wallet?.phase === 'enrolled' || wallet?.phase === 'promoted' ? dailyOwner(wallet) : null
  return {
    ...fields,
    ...(!walletPaid && { feePayer: payer }),
    account: tx.from,
    ...(owner
      ? {
          keyType: 'configurable' as const,
          accountSimulation: {
            config: owner.config,
            approvals: [
              { owner: owner.key, keyType: 'webAuthn' as const, keyData: '0x0578' as const },
            ],
          },
        }
      : {
          keyType: 'webAuthn' as const,
          keyData: '0x0578' as const,
          ...(wallet?.phase === 'limited' && { keyId: wallet.grant.b }),
        }),
  } as const
}

async function simulate(
  client: Client,
  tx: Tx,
  payer: Address,
  block: Block,
  wallet?: WalletAuthority,
) {
  const walletPaid = isAddressEqual(payer, tx.from)
  const formatted = Formatters.formatTransactionRequest(
    simulationRequest(tx, payer, walletPaid, wallet),
  )
  const params: [typeof formatted, Hex] = [formatted, numberToHex(block.number)]
  type Rpc = {
    Method: 'eth_call' | 'eth_estimateGas'
    Parameters: typeof params
    ReturnType: Hex
  }
  const [output, estimate] = await Promise.all([
    client.request<Rpc>({ method: 'eth_call', params }),
    client.request<Rpc>({ method: 'eth_estimateGas', params }),
  ])

  // A plain transfer returns bool. transferWithMemo and the last redemption call return nothing.
  const transfer = tx.calls.length === 1 && tx.calls[0]!.data?.startsWith(transferSelector)
  const expected = transfer ? numberToHex(1, { size: 32 }) : '0x'
  requirePolicy(output === expected, 'Uncertain batch simulation')
  requirePolicy(/^0x[\da-f]+$/i.test(estimate), 'Invalid gas estimate')
  const gas = BigInt(estimate)
  requirePolicy(gas > 0n, 'Invalid gas estimate')

  // Estimate models the selected nonce and token storage *in this block*. Never cache by kind.
  // Add viem's payer signature/cold access allowance, then 10% headroom (round upward).
  return ((gas + 5_000n) * 110n + 99n) / 100n
}

export function chainChecks(
  client: Client,
  p: Policy,
  treasury: Treasury,
  load?: WalletLookup,
): Pick<RelayPorts<unknown>, 'quote' | 'preflight'> & {
  senderAuthorized(owner: Address): Promise<boolean>
} {
  requirePolicy(client.chain?.id === p.chainId, 'Testnet client required')
  requirePolicy(client.chain?.testnet, 'Testnet client required')
  requirePolicy(treasury.batchSimulationVerified === true, 'Unverified Tempo RPC')
  requirePolicy(treasury.validators.length > 0, 'Invalid treasury settings')
  requirePolicy(treasury.validators.length <= 32, 'Invalid treasury settings')
  requirePolicy(treasury.issuerMinimumUnits > 0n, 'Invalid treasury settings')

  async function head(pinned?: Routing): Promise<Block> {
    requirePolicy((await getChainId(client)) === p.chainId, 'RPC chain mismatch')
    const block = await getBlock(
      client,
      pinned ? { blockNumber: pinned.blockNumber } : { blockTag: 'latest' },
    )
    requirePolicy(block.number !== null, 'Missing block data')
    requirePolicy(block.baseFeePerGas != null, 'Missing block data')
    requirePolicy(block.hash, 'Missing block data')
    requirePolicy(/^0x[\da-f]{64}$/i.test(block.hash), 'Missing block data')

    if (pinned) {
      requirePolicy(
        pinned.blockHash.toLowerCase() === block.hash.toLowerCase(),
        'Snapshot reorg',
      )
      requirePolicy(pinned.blockNumber === block.number, 'Snapshot reorg')
    }

    return {
      number: block.number,
      hash: block.hash,
      at: Number(block.timestamp),
      baseFee: block.baseFeePerGas,
    }
  }

  async function route(sender: Address, receiver: Address, block: Block): Promise<Routing> {
    // The reviewed recipient must receive directly. Do not promise delivery to a virtual alias.
    requireRoute(!VirtualAddress.isVirtual(receiver), 'indirect delivery is unsupported')
    const [authorized, blockedReason] = await readContract(client, {
      ...Actions.receivePolicy.validate.call({ token: p.token, sender, receiver }),
      blockNumber: block.number,
    })
    requireRoute(authorized, 'delivery would be held or is uncertain')
    requireRoute(blockedReason === 0, 'delivery would be held or is uncertain')
    return { receiver, authorized, blockedReason, blockNumber: block.number, blockHash: block.hash }
  }

  async function isAuthorizedSenderAt(owner: Address, block: Block) {
    const policy = await readContract(client, {
      address: p.token,
      abi: Abis.tip20,
      functionName: 'transferPolicyId',
      blockNumber: block.number,
    })
    return readContract(client, {
      address: Addresses.tip403Registry,
      abi: Abis.tip403Registry,
      functionName: 'isAuthorizedSender',
      args: [policy, owner],
      blockNumber: block.number,
    })
  }

  // demoUSD's TIP-403 policy decides who may send, whatever the policy is (policy 1 allows all).
  // A refused sender's transfer reverts only after the fee payer paid, so refuse it here, before
  // the simulation, whose revert would otherwise surface as an untyped failure.
  async function sender(owner: Address, block: Block) {
    if (!(await isAuthorizedSenderAt(owner, block))) throw new BlockedSender(outgoingPausedReason)
  }

  const balance = (token: Address, owner: Address, blockNumber: bigint) =>
    readContract(client, {
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [owner],
      blockNumber,
    })
  const lane = (account: Address, blockNumber: bigint) =>
    Actions.nonce.getNonce(client, { account, nonceKey: p.nonceKey, blockNumber })

  return {
    async senderAuthorized(owner: Address) {
      const block = await head()
      return isAuthorizedSenderAt(owner, block)
    },
    async quote(op, calls, payer, state) {
      const block = await head()
      await sender(op.owner, block)
      const walletPaid = isAddressEqual(payer, op.owner)
      const receiver = op.kind === 'transfer' ? op.recipient : p.controller
      const [routing, nonce, tip, sponsorBalance] = await Promise.all([
        route(op.owner, receiver, block),
        lane(op.owner, block.number),
        client.request({ method: 'eth_maxPriorityFeePerGas' }),
        walletPaid ? Promise.resolve(0n) : balance(p.token, payer, block.number),
      ])
      const maxPriorityFeePerGas = BigInt(tip)
      const maxFeePerGas = block.baseFee * 2n + maxPriorityFeePerGas

      // Check sponsor balance BEFORE simulating with feePayer: sponsor. A depleted sponsor
      // otherwise fails eth_call/eth_estimateGas with a raw RPC error (HTTP 503) instead of
      // raising SponsorRefusal (HTTP 422) to trigger wallet-paid fallback (F2).
      if (!walletPaid) {
        const requiredForSim = feeCeiling(p.gasLimit, maxFeePerGas)

        if (sponsorBalance === 0n || sponsorBalance < requiredForSim) {
          throw new SponsorRefusal('the sponsor balance cannot cover the network fee')
        }
      }

      // The market quote: 2 × base fee + tip (relay/prepare.ts `sponsorQuote` relies on it).
      // An owner paying its own fee signs no fee-payer placeholder.
      const tx: Tx = {
        type: 'tempo',
        chainId: p.chainId,
        from: op.owner,
        calls,
        feeToken: p.token,
        ...(!walletPaid && { feePayer: true as const }),
        nonceKey: p.nonceKey,
        nonce: Number(nonce),
        maxFeePerGas,
        maxPriorityFeePerGas,
        gas: p.gasLimit,
        validAfter: block.at,
        validBefore: block.at + p.quoteSeconds,
      }
      const gas = await simulate(client, tx, payer, block, state ?? (await load?.(tx.from)))
      requirePolicy(gas <= p.gasLimit, 'Estimated batch exceeds gas cap')
      await head(routing)
      return {
        gas,
        nonce: tx.nonce,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas,
        observedAt: block.at,
        routing,
      }
    },
    async preflight(r, payer, pinned, state) {
      const block = await head(pinned)
      const blockNumber = block.number
      const tx = r.transaction
      const walletPaid = isAddressEqual(payer, tx.from)
      const { validatorToken, validators, issuer } = treasury

      if (pinned) {
        requirePolicy(isAddressEqual(pinned.receiver, r.receiver), 'Invalid pinned route')
        requirePolicy(pinned.authorized === true, 'Invalid pinned route')
        requirePolicy(pinned.blockedReason === 0, 'Invalid pinned route')
      }

      await sender(tx.from, block)
      const sponsorUnits = await balance(p.token, payer, blockNumber)

      // Avoid simulating a doomed sponsored envelope when sponsor balance is already short.
      if (!walletPaid && sponsorUnits < r.ceiling) {
        throw new SponsorRefusal('the sponsor balance cannot cover the network fee')
      }

      const [gas, routing, nonce, token, quoteToken, pool, issuerUnits, routes] = await Promise.all(
        [
          simulate(client, tx, payer, block, state ?? (await load?.(tx.from))),
        pinned ?? route(tx.from, r.receiver, block),
        lane(tx.from, blockNumber),
        Actions.fee.validateToken(client, { token: p.token, blockNumber }),
        Actions.fee.validateToken(client, { token: validatorToken, blockNumber }),
        Actions.amm.getPool(client, { userToken: p.token, validatorToken, blockNumber }),
        balance(validatorToken, issuer, blockNumber),
          Promise.all(
            validators.map((validator) =>
              Actions.fee.getValidatorToken(client, { validator, blockNumber }),
            ),
          ),
        ],
      )
      await head(routing)
      requirePolicy(token.metadata.decimals === 6, 'Unexpected fee token scale')
      requirePolicy(quoteToken.metadata.decimals === 6, 'Unexpected fee token scale')
      requirePolicy(
        routes.every((v) => v && isAddressEqual(v.address, validatorToken)),
        'Validator route changed',
      )
      return {
        simulationPassed:
          gas <= tx.gas &&
          BigInt(tx.nonce) === nonce &&
          block.baseFee + tx.maxPriorityFeePerGas <= tx.maxFeePerGas,
        observedAt: block.at,
        blockNumber,
        blockHash: block.hash,
        sponsorUnits: feeUnits(sponsorUnits),
        issuerGasReady: feeUnits(issuerUnits) >= treasury.issuerMinimumUnits,
        routeCapacityUnits: feeUnits(pool.totalSupply > 0n ? pool.reserveValidatorToken : 0n),
      }
    },
  }
}
