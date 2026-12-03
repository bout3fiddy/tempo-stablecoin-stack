import type { ReactNode } from 'react'
import type { Address } from 'viem'
import { Fact } from '../design'
import { followLink, navigate } from '../navigation/router'
import { ExplorerLink } from './ExplorerLink'

/** Enrollment belongs to the authenticated address, never to browser-local protection flags. */
export function Profile({ address, enrollment }: { address: Address; enrollment?: ReactNode }) {
  return (
    <div className="dashboard">
      <section className="stack" aria-labelledby="account-heading">
        <h2 className="card-title" id="account-heading">
          Account
        </h2>
        <dl className="facts">
          <Fact label="Wallet address" mono>
            <ExplorerLink value={address} />
          </Fact>
          <Fact label="Sign-in method">Passkey</Fact>
        </dl>
        {!enrollment && (
          <>
            <h2 className="card-title">Wallet recovery</h2>
            <p className="muted">Recovery enrollment is not available yet.</p>
          </>
        )}
      </section>
      {enrollment}
    </div>
  )
}

/** Public journey outlet. Without a service it takes no input and cannot change a wallet. */
export function Recovery({ children, signedIn }: { children?: ReactNode; signedIn: boolean }) {
  const destination = signedIn ? '/settings' : '/'

  return (
    <>
      {children ?? (
        <p className="lede">
          Recovery is not available yet. If you still have your passkey on another device, use it to
          sign in.
        </p>
      )}
      <a
        className="btn btn-secondary"
        href={destination}
        onClick={(event) => followLink(event, () => navigate(destination))}
      >
        {signedIn ? 'Return to profile' : 'Return to sign in'}
      </a>
    </>
  )
}
