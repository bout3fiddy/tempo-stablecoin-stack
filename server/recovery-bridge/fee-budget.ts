import type { Address } from 'viem'
import type { Sql } from '../../db/index.ts'
import type { Policy } from '../relay/prepare.ts'
import { feeCeiling } from '../submission/fees.ts'
import { requireBridge } from './protocol.ts'

type Charge = {
  fee: { feeToken: Address; gas: bigint; maxFeePerGas: bigint }
  sponsor: Address
  wallet: { owners: { a: Address } }
  window: { validAfter: number; validBefore: number }
}

export async function reserve(tx: Sql, u: Charge, policy: Policy, balance: bigint, block: bigint) {
  const { fee, sponsor, wallet, window } = u
  const { rows } = await tx.query(`SELECT floor(extract(epoch FROM clock_timestamp())) AS seconds`)
  const seconds = Number(rows[0]?.seconds)
  requireBridge(seconds >= window.validAfter)
  requireBridge(seconds + policy.minSigningSeconds <= window.validBefore)
  const day = Math.floor(seconds / 86400)
  const ceiling = feeCeiling(fee.gas, fee.maxFeePerGas)
  requireBridge(ceiling > 0n)
  requireBridge(ceiling <= policy.perOperation)
  const budget = [sponsor, fee.feeToken]
  await tx.query(
    `INSERT INTO sponsor_budget(payer,token) VALUES($1,$2) ON CONFLICT DO NOTHING`,
    budget,
  )
  const float = await tx.query(
    `UPDATE sponsor_budget SET reserved=reserved+$3 WHERE payer=$1
     AND token=$2 AND settled_block<=$4 AND reserved+$3<=$5 RETURNING reserved`,
    [...budget, String(ceiling), String(block), String(balance)],
  )
  requireBridge(float.rows.length === 1)
  await tx.query(`INSERT INTO wallet_budget(owner,day) VALUES($1,$2) ON CONFLICT DO NOTHING`, [
    wallet.owners.a,
    day,
  ])
  const reserved = await tx.query(
    `UPDATE wallet_budget SET reserved=reserved+$3 WHERE owner=$1
     AND day=$2 AND spent+reserved+$3<=$4 RETURNING reserved`,
    [wallet.owners.a, day, String(ceiling), String(policy.perWalletDay)],
  )
  requireBridge(reserved.rows.length === 1)
  return day
}

export async function settle(
  tx: Sql,
  u: Charge,
  day: number,
  proof: { blockNumber: bigint; debitUnits: bigint },
) {
  const ceiling = String(feeCeiling(u.fee.gas, u.fee.maxFeePerGas))
  const float = await tx.query(
    `UPDATE sponsor_budget SET reserved=reserved-$3,
     settled_block=greatest(settled_block,$4) WHERE payer=$1 AND token=$2 RETURNING reserved`,
    [u.sponsor, u.fee.feeToken, ceiling, String(proof.blockNumber)],
  )
  const wallet = await tx.query(
    `UPDATE wallet_budget SET reserved=reserved-$3,spent=spent+$4
     WHERE owner=$1 AND day=$2 RETURNING spent`,
    [u.wallet.owners.a, day, ceiling, String(proof.debitUnits)],
  )
  requireBridge(float.rows.length === 1)
  requireBridge(wallet.rows.length === 1)
}

// A lapsed packet was never included, so nothing was charged: return its whole reservation to
// both budgets and record no spend (server/recovery-bridge/lapse.ts).
export async function release(tx: Sql, u: Charge, day: number) {
  const ceiling = String(feeCeiling(u.fee.gas, u.fee.maxFeePerGas))
  const float = await tx.query(
    `UPDATE sponsor_budget SET reserved=reserved-$3
     WHERE payer=$1 AND token=$2 AND reserved>=$3 RETURNING reserved`,
    [u.sponsor, u.fee.feeToken, ceiling],
  )
  const wallet = await tx.query(
    `UPDATE wallet_budget SET reserved=reserved-$3
     WHERE owner=$1 AND day=$2 AND reserved>=$3 RETURNING reserved`,
    [u.wallet.owners.a, day, ceiling],
  )
  requireBridge(float.rows.length === 1)
  requireBridge(wallet.rows.length === 1)
}
