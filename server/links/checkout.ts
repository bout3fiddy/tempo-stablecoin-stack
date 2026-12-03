import type { Address, Hex } from 'viem'
import { lock, type Sql } from '../../db/index.ts'
import { PaymentError, type Terms } from '../payments/terms.ts'

/** Stored link IDs: 16 random bytes, base64url without padding. */
export const linkIdPattern = /^[A-Za-z0-9_-]{22}$/

/**
 * A checkout must be able to land before the link expires: the longest signing quote (300 s)
 * plus slack for the handoff. The database also refuses a binding whose quote outlives the link.
 */
export const checkoutMarginSeconds = 330

/**
 * Delivery outcomes that pay a link: its fill, more than it asked, or funds the recipient's
 * receive policy holds. Paying again after one would pay twice. A partial payment, a memo without
 * a transfer or a late arrival leaves the link payable; each still waits for the owner's review.
 */
export const paidOutcomes = `('filled','overpaid','held')`

export type CheckoutLink = { id: string; memo: Hex; terms: Terms }

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

export async function lockLink(tx: Sql, id: string) {
  check(linkIdPattern.test(id), 'Invalid payment link ID')
  await lock(tx, `payment-link:${id}`)
}

/**
 * Load and revalidate stored link terms for a new checkout inside the caller's transaction.
 * Terms come only from the database row, never from the URL or request body. Serializes every
 * checkout of the same link, so two payers cannot both open a payment for one fill.
 */
export async function checkoutLink(
  tx: Sql,
  id: string,
  payer: Address,
  pins: { chainId: number; token: Address },
  now: Date,
): Promise<CheckoutLink> {
  if (!linkIdPattern.test(id)) throw new PaymentError(404, 'Payment link not found')

  await lockLink(tx, id)
  const {
    rows: [link],
  } = await tx.query<{
    owner: Address
    chain_id: string
    token: Address
    recipient: Address
    units: string
    memo: Hex
    expires_at: Date
  }>(
    `SELECT owner,chain_id::text,token,recipient,units::text,memo,expires_at
    FROM payment_links WHERE id=$1`,
    [id],
  )

  if (!link) throw new PaymentError(404, 'Payment link not found')

  if (Number(link.chain_id) !== pins.chainId || link.token !== pins.token.toLowerCase())
    throw new PaymentError(409, 'Payment link is for a different network or token')

  if (link.owner === payer.toLowerCase())
    throw new PaymentError(409, 'This is your own payment link')

  if (+link.expires_at - +now < checkoutMarginSeconds * 1000)
    throw new PaymentError(409, 'Payment link expired or expires too soon to pay')

  const {
    rows: [blocked],
  } = await tx.query<{ delivered: boolean; open: boolean }>(
    `SELECT EXISTS (SELECT FROM link_deliveries WHERE link_id=$1
        AND outcome IN ${paidOutcomes}) AS delivered,
      EXISTS (SELECT FROM operation_links ol JOIN operations o ON o.id=ol.operation_id
        WHERE ol.link_id=$1 AND o.state NOT IN ('expired','failed')
        AND NOT (o.state='prepared' AND o.expires_at<=$2)) AS open`,
    [id, now],
  )

  check(blocked, 'Missing payment link lock status')
  if (blocked.delivered) {
    throw new PaymentError(409, 'Payment link already received a payment; do not pay again')
  }

  if (blocked.open) throw new PaymentError(409, 'A payment for this link is already in progress')

  check(link.recipient === link.owner, 'Stored link recipient is not its owner')
  check(/^0x[\da-f]{64}$/.test(link.memo), 'Stored link memo is invalid')

  return {
    id,
    memo: link.memo,
    terms: { units: link.units, cents: null, alias: null, recipient: link.recipient },
  }
}
