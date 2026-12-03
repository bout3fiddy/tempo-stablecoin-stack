import type { Database } from '../../db/index.ts'
import type { Client } from '../../chain/deploy/network.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { PaymentAuthority } from '../relay/recovery-payment.ts'
import type { PurposeJournal } from './journal.ts'
import { account, requireBridge, type PublicPins } from './protocol.ts'

export function paymentAuthority(
  db: Database,
  client: Client,
  clock: Runtime['clock'],
  pins: PublicPins,
  journal: PurposeJournal,
): PaymentAuthority {
  return {
    client,
    clock,
    async load(wallet) {
      return db.transaction(async (tx) => {
        const { rows } = await tx.query(
          `SELECT c.wallet,h.signer AS holder,b.signer AS replacement,
        s.operation_id,a.transaction_hash,a.token,a.cap_units FROM credentials c
        LEFT JOIN recovery_signers h ON h.wallet=c.wallet AND h.role='H'
        LEFT JOIN recovery_signers b ON b.wallet=c.wallet AND b.role='B'
        LEFT JOIN recovery_submissions s ON s.wallet=c.wallet
        LEFT JOIN recovery_activations a ON a.operation_id=s.operation_id AND a.id=b.id
        WHERE c.wallet=$1`,
          [account(wallet)],
        )
        const row = rows[0]
        requireBridge(row)
        requireBridge(rows.length === 1)

        if (!row.holder) {
          requireBridge(!row.replacement)
          requireBridge(!row.operation_id)
          return { phase: 'primitive' } as const
        }

        const owners = { a: account(row.wallet), h: account(row.holder), c: pins.cosigner }

        if (!row.operation_id) return { phase: 'enrolled', owners } as const

        requireBridge(row.transaction_hash)
        requireBridge(row.token === pins.token)
        requireBridge(row.cap_units === pins.capUnits)
        const attempt = await journal.attempt(tx, row.operation_id)
        requireBridge(attempt)
        requireBridge(attempt.saved.hash === row.transaction_hash)
        const { update } = attempt.saved
        requireBridge(update.id === row.operation_id)
        requireBridge(update.purpose.kind === 'replace')
        const grant = {
          b: account(row.replacement),
          token: pins.token,
          capUnits: BigInt(pins.capUnits),
        }
        return { phase: 'limited', owners, grant, replacementWindow: update.window } as const
      })
    },
  }
}
