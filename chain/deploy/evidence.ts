import { isAddressEqual, parseEventLogs, zeroAddress, type Address, type Hex } from 'viem'
import { Abis, Addresses } from 'viem/tempo'
import { callCap, chainId, controllerAbi, operationRef, supplyCap } from '../protocol.ts'
import { finalReceipt, requireThat, type Client } from './network.ts'
import { hash, issuerRole, liquidityMintCall, units, type Config } from './plans.ts'
import { poolPosition } from './preflight.ts'
import {
  tokenUnits,
  wholeCents,
  type FeeUnits,
  type TokenUnits,
} from '../../shared/units.ts'

type Receipt = Awaited<ReturnType<typeof finalReceipt>>

function from(r: Pick<Receipt, 'logs'>, emitter: Address) {
  return r.logs.filter((log) => isAddressEqual(log.address, emitter))
}

export function verifySeed(
  receipt: Pick<Receipt, 'transactionHash' | 'logs'>,
  token: Address,
  controller: Address,
  sponsor: Address,
  depositId: string,
  amount: TokenUnits,
) {
  requireThat(
    amount > 0n && amount <= callCap && wholeCents(amount),
    'invalid seed units',
  )
  const ref = operationRef(controller, 'deposit', depositId)
  const minted = parseEventLogs({
    abi: controllerAbi,
    eventName: 'Minted',
    logs: from(receipt, controller),
  })
  requireThat(
    minted.length === 1 &&
      minted[0]!.args.ref === ref &&
      isAddressEqual(minted[0]!.args.account, sponsor) &&
      minted[0]!.args.units === amount,
    'missing matching controller sponsor mint',
  )
  const logs = from(receipt, token)
  const native = parseEventLogs({ abi: Abis.tip20, eventName: 'Mint', logs })
  const memos = parseEventLogs({ abi: Abis.tip20, eventName: 'TransferWithMemo', logs })
  requireThat(
    native.length === 1 &&
      isAddressEqual(native[0]!.args.to, sponsor) &&
      native[0]!.args.amount === amount,
    'missing matching native mint',
  )
  requireThat(
    memos.some(
      ({ args }) =>
        args.memo === ref &&
        args.amount === amount &&
        isAddressEqual(args.from, zeroAddress) &&
        isAddressEqual(args.to, sponsor),
    ),
    'missing matching native mint memo',
  )
  return { depositId, ref, units: amount, mintHash: receipt.transactionHash }
}

export async function evidence(
  client: Client,
  n: bigint,
  c: Config,
  token: Address,
  controller: Address,
  raw: Record<string, unknown>,
) {
  const rolesHash = hash(raw.rolesHash, 'rolesHash')
  const [roles, mint] = await Promise.all([
    finalReceipt(client, n, rolesHash),
    finalReceipt(client, n, hash(raw.sponsorMintHash, 'sponsorMintHash')),
  ])
  requireThat(isAddressEqual(roles.from, c.admin), 'wrong setup receipt sender')
  const logs = from(roles, token)
  const cap = parseEventLogs({ abi: Abis.tip20, eventName: 'SupplyCapUpdate', logs })
  const grants = parseEventLogs({ abi: Abis.tip20, eventName: 'RoleMembershipUpdated', logs })
  requireThat(
    cap.some(
      ({ args }) => args.newSupplyCap === supplyCap && isAddressEqual(args.updater, c.admin),
    ),
    'missing native cap update',
  )
  requireThat(
    grants.some(
      ({ args }) =>
        args.role === issuerRole &&
        args.hasRole &&
        isAddressEqual(args.account, controller) &&
        isAddressEqual(args.sender, c.admin),
    ),
    'missing controller issuer role grant',
  )
  requireThat(typeof raw.depositId === 'string', 'expected corporate deposit UUID')
  const sponsorSeed = verifySeed(
    mint,
    token,
    controller,
    c.sponsor,
    raw.depositId,
    tokenUnits(units(raw.seedUnits, 'seedUnits')),
  )
  return { rolesHash, sponsorSeed }
}

async function verifyLiquidityCall(
  client: Client,
  liquidity: Receipt,
  c: Config,
  expected: ReturnType<typeof liquidityMintCall>,
) {
  const tx = await client.getTransaction({ hash: liquidity.transactionHash })
  requireThat(
    isAddressEqual(liquidity.from, c.treasury) &&
      tx.type === 'tempo' &&
      tx.chainId === chainId &&
      tx.hash === liquidity.transactionHash &&
      tx.transactionIndex === liquidity.transactionIndex &&
      tx.blockHash === liquidity.blockHash &&
      tx.blockNumber === liquidity.blockNumber &&
      isAddressEqual(tx.from, c.treasury) &&
      tx.feeToken &&
      isAddressEqual(tx.feeToken, c.validatorToken) &&
      (!liquidity.feeToken || isAddressEqual(liquidity.feeToken, c.validatorToken)) &&
      (!liquidity.feePayer || isAddressEqual(liquidity.feePayer, c.treasury)) &&
      !tx.feePayerSignature &&
      !tx.keyAuthorization &&
      !tx.authorizationList?.length &&
      tx.calls.length === 1,
    'unexpected LP transaction',
  )
  const [call] = tx.calls
  requireThat(
    call?.to &&
      isAddressEqual(call.to, expected.to) &&
      (call.value ?? 0n) === 0n &&
      call.data === expected.data,
    'unexpected LP call',
  )
}

function verifyLiquidityLogs(liquidity: Receipt, c: Config, token: Address, amount: FeeUnits) {
  requireThat(liquidity.logs.length <= 64, 'unexpected LP receipt log count')
  requireThat(
    liquidity.logs.every(
      (log) =>
        !log.removed &&
        log.blockHash === liquidity.blockHash &&
        log.blockNumber === liquidity.blockNumber &&
        log.transactionIndex === liquidity.transactionIndex &&
        log.transactionHash === liquidity.transactionHash,
    ),
    'mismatched LP receipt log',
  )
  const added = parseEventLogs({
    abi: Abis.feeAmm,
    eventName: 'Mint',
    logs: from(liquidity, Addresses.feeManager),
  })
  requireThat(added.length === 1, 'expected one Fee AMM mint')
  const lp = added[0]!.args
  requireThat(
    isAddressEqual(lp.userToken, token) &&
      isAddressEqual(lp.to, c.treasury) &&
      isAddressEqual(lp.sender, c.treasury) &&
      isAddressEqual(lp.validatorToken, c.validatorToken) &&
      lp.amountValidatorToken === amount &&
      lp.liquidity > 0n,
    'unexpected Fee AMM mint terms',
  )
  const logs = from(liquidity, c.validatorToken)
  const approvals = parseEventLogs({ abi: Abis.tip20, eventName: 'Approval', logs })
  requireThat(approvals.length === 0, 'unexpected approval in LP receipt')
  const transfers = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'Transfer',
    logs,
  }).filter(
    ({ args }) =>
      isAddressEqual(args.from, c.treasury) &&
      isAddressEqual(args.to, Addresses.feeManager) &&
      args.amount === amount,
  )
  requireThat(transfers.length === 1, 'missing matching validator token pull')
  return lp
}

export async function liquidityEvidence(
  client: Client,
  head: bigint,
  c: Config,
  token: Address,
  poolId: Hex,
  liquidityHash: Hex,
  amount: FeeUnits,
) {
  const expected = liquidityMintCall(c, token, amount)
  const liquidity = await finalReceipt(client, head, liquidityHash)
  await verifyLiquidityCall(client, liquidity, c, expected)
  const lp = verifyLiquidityLogs(liquidity, c, token, amount)
  const [position, ammAllowance] = await Promise.all([
    poolPosition(client, liquidity.blockNumber, c, token),
    client.readContract({
      abi: Abis.tip20,
      address: c.validatorToken,
      functionName: 'allowance',
      args: [c.treasury, expected.to],
      blockNumber: liquidity.blockNumber,
    }),
  ])
  requireThat(ammAllowance === 0n, 'residual allowance at LP receipt')
  requireThat(
    position.poolId === poolId &&
      position.lpShares >= lp.liquidity &&
      position.reserveValidatorToken > 0n,
    'missing finalized LP shares or reserve',
  )
  return {
    liquidityHash,
    liquidityMint: lp,
    liquidityAtReceipt: {
      blockNumber: liquidity.blockNumber,
      blockHash: liquidity.blockHash,
      ammAllowance,
      ...position,
    },
  }
}
