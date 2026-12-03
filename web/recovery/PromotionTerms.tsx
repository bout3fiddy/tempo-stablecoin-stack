import { formatUnits } from 'viem'
import { Fact, Hex } from '../design'
import { instant } from './ReviewCard'
import type { CheckedPromotion } from './promotion'

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="facts">
      {rows.map(([label, value]) => (
        <Fact key={label} label={label} mono>
          {value.startsWith('0x') ? <Hex value={value} /> : value}
        </Fact>
      ))}
    </dl>
  )
}

export function PromotionTerms({ review: r }: { review: CheckedPromotion }) {
  const summary: [string, string][] = [
    ['Wallet', r.owners.a],
    ['Replacement signer', r.b.signer],
    ['Backup signer', r.h.signer],
    ['Recovery cosigner', r.owners.c],
    ['Sponsor', r.sponsor],
    ['Fee token', r.grant.token],
    ['Maximum sponsored fee', `${r.fee.gas * r.fee.maxFeePerGas} base units`],
    ['Executable before', instant(r.validBefore * 1000)],
  ]
  const details: [string, string][] = [
    ['Gas limit', String(r.fee.gas)],
    ['Fee per gas ceiling', String(r.fee.maxFeePerGas)],
    ['Priority fee per gas ceiling', String(r.fee.maxPriorityFeePerGas)],
    ['Original limit', `${formatUnits(r.grant.capUnits, 6)} demoUSD total`],
    ['Replacement finalized', instant(Number(r.original.finalizedAt) * 1000)],
    ['Limited access expired', instant(Number(r.original.expiry) * 1000)],
    ['Executable from', instant(r.validAfter * 1000)],
    ['Replacement transaction', r.original.transactionHash],
    ['Enrollment epoch', String(r.original.epoch)],
    ['Promotion ID', r.id],
    ['Intent nonce', r.intentNonce],
    ['Current configuration', r.current],
    ['New configuration', r.next],
    ['Possession challenge', r.possession],
    ['Signing digest', r.digest],
  ]
  return (
    <section className="review" aria-label="Full access review">
      <h3>Give your replacement passkey full access</h3>
      <ul className="flow-list">
        <li>Your replacement passkey can sign anything for this wallet, with no spending limit.</li>
        <li>The passkey you lost stays retired.</li>
        <li>
          Your backup key and the recovery cosigner can still replace a lost passkey
          together.
        </li>
        <li>The network fee is sponsored. No funds move.</li>
      </ul>
      <Facts rows={summary} />
      <details>
        <summary>Transaction details</summary>
        <Facts rows={details} />
      </details>
    </section>
  )
}
