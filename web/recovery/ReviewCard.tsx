import { formatUnits } from 'viem'
import { limitedExpiry, recoveryPeriod } from '../../chain/recovery/plan'
import { Button, Fact } from '../design'
import type { CheckedReview } from './review'

// The exact UTC instant. The hosted journey parses this format back from review facts.
export function instant(ms: number) {
  return new Date(ms).toISOString().replace('T', ' ').replace('.000Z', ' UTC')
}

// Built once at load. ECMA-402 rejects dateStyle/timeStyle combined with timeZoneName (a
// TypeError on every render), so name each component explicitly.
const returnTime = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  timeZoneName: 'short',
})

// When to return, in the reader's own time zone. The machine-readable instant stays in dateTime.
export function When({ ms }: { ms: number }) {
  const date = new Date(ms)
  return <time dateTime={date.toISOString()}>{returnTime.format(date)}</time>
}

function reviewChanges(r: CheckedReview, limit: string) {
  if (r.action === 'replace') {
    return [
      'The passkey you lost stops working for this wallet.',
      `The replacement passkey allows only sponsored sends, up to ${limit} total before expiry.`,
      'We email a notice to your recovery inbox. Nobody needs to reply. Confirmed delivery ' +
        'starts the veto period; the change also needs an open signing window.',
      `You can request full access after expiry and at least ` +
        `${recoveryPeriod(r.recoveryPeriodSeconds)} seconds after the replacement finalizes.`,
      'Full access is never automatic.',
    ]
  }

  return [
    'The passkey you sign in with keeps working as before.',
    'Your backup key and the recovery cosigner together can replace a lost ' +
      'passkey. Neither can move money alone.',
    'No funds move. The network fee is sponsored.',
  ]
}

function ReviewFacts({ r, replace, limit }: { r: CheckedReview; replace: boolean; limit: string }) {
  return (
    <dl className="facts">
      <Fact label="Network">Tempo Moderato (42431), sponsored</Fact>
      <Fact label="Wallet" mono>
        {r.wallet}
      </Fact>
      <Fact label="Backup signer" mono>
        {r.backup}
      </Fact>
      <Fact label="Recovery cosigner" mono>
        {r.cosigner}
      </Fact>
      <Fact label="Token" mono>
        {r.token}
      </Fact>
      {r.b && (
        <Fact label="Replacement signer" mono>
          {r.b}
        </Fact>
      )}
      {replace && <Fact label="Veto period">{r.vetoSeconds} seconds</Fact>}
      {replace && <Fact label="Limited transfer budget">{limit} total</Fact>}
      {replace && <Fact label="Access expires">{instant(limitedExpiry(r) * 1000)}</Fact>}
      <Fact label="Executable from">{instant(r.validAfter * 1000)}</Fact>
      <Fact label="Executable before">{instant(r.validBefore * 1000)}</Fact>
      <Fact label="Operation ID" mono>
        {r.operationId}
      </Fact>
      <Fact label="Sponsor" mono>
        {r.sponsor}
      </Fact>
      <Fact label="Possession intent" mono>
        {r.intent}
      </Fact>
      <Fact label="Signing digest" mono>
        {r.digest}
      </Fact>
    </dl>
  )
}

export function ReviewCard({
  review: r,
  sign,
  decline,
  busy,
}: {
  review: CheckedReview
  sign?: () => void
  decline?: () => void
  busy?: boolean
}) {
  const replace = r.action === 'replace'
  const limit = `${formatUnits(r.cap, 6)} demoUSD`
  const changes = reviewChanges(r, limit)
  return (
    <section className="review" aria-label="Recovery transaction review">
      <h3>{replace ? 'Replace the passkey you lost' : 'Add recovery to this wallet'}</h3>
      <ul className="flow-list">
        {changes.map((change) => (
          <li key={change}>{change}</li>
        ))}
      </ul>
      <ReviewFacts r={r} replace={replace} limit={limit} />
      {sign && decline && (
        <>
          <p className="field-hint">
            {replace
              ? 'Signing sends this change. You cannot take it back yourself; only the recovery ' +
                'email can stop it during the veto period.'
              : 'Signing sends this change to the network. This review lasts at most two minutes.'}
          </p>
          <div className="form-actions">
            <Button className="btn-wrap" variant="primary" onClick={sign} pending={busy}>
              {replace ? 'Sign with backup key' : 'Sign with daily passkey'}
            </Button>
            <Button onClick={decline} disabled={busy}>
              Decline
            </Button>
          </div>
        </>
      )}
    </section>
  )
}
