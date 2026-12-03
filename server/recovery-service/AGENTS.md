# Wallet recovery service design

**Main has no lost-passkey reset.** The daily passkey controls the primitive Tempo wallet; the app
stores a public credential, not a private key it can restore. The design below upgrades that same
address before loss. It does not move balances, recover private keys or create a new wallet.

## Who controls the wallet?

The wallet is a Tempo configured account with a threshold of 2. A is the daily passkey, H the user's
separate hardware backup, C the Demo Issuer cosigner, and B a new passkey. The sponsor is a distinct
fee payer, not a fourth owner. Read “replace A with B” as a lifecycle, not as the configuration
installed by the first replacement transaction:

| Finalized state | Owners at threshold 2 | Who can act alone?                         |
| --------------- | --------------------- | ------------------------------------------ |
| Enrolled        | A:2, H:1, C:1         | A is a daily owner.                        |
| Replaced        | H:1, C:1              | B has a limited access key, not ownership. |
| Promoted        | B:2, H:1, C:1         | B is a daily owner. A stays retired.       |

**H+C have general owner authority in all three configurations.** The chain does not limit their
quorum to recovery calls. The delay, veto and C's refusal to sign other payloads are service policy,
not protection against H and C acting together outside that service. A can act alone until
replacement finalizes. C alone cannot take the wallet; neither an inbox, a login session, the
sponsor nor a recovery code is an owner. Loss of A before enrollment, or loss of both A and H, has
no supported recovery path. An unavailable C or inbox can prevent recovery.

## Ceremony and evidence

1. **Enroll before loss.** From a live original-A session, the wallet issues a one-use Ed25519
   bridge assertion for the exact enrollment audience, generation, wallet, credential, public key
   and counter, valid for at most 60 seconds. Verify the inbox by deliberate POST, register a
   distinct H, then prove H against the reviewed upgrade intent (the live A session and A's
   signature below prove A; setup asks for no separate A possession). A signs the actual
   native upgrade; H's possession assertion is not an owner signature on that transaction. Check the
   sponsored receipt, config and independent A/H/inbox association before marking enrolled. The
   person saves no code: H is a discoverable passkey whose user handle names the wallet, and the
   browser keeps the request's bearer to reopen it.
2. **Request replacement.** Start signed out with the backup key: the browser derives the start
   handle `sha256(backupStartDomain + H credential ID)` and sends it as `locator` (the private
   locator issued at enrollment still works). Unknown values return an indistinguishable bearer
   without a row or email. Prove enrolled H, register B, review the exact
   wallet, B, owners, configuration commitments, cap, token, fees, nonce and window. B proves
   possession against this purpose; it proves neither the person's identity nor authority over A. H
   signs the native configurable-account digest for the exact atomic change. Do not accept an
   arbitrary digest, address substitution or a generic login assertion in place of either proof.
3. **Notify and wait (veto only).** Send the reviewed terms once to the previously verified inbox.
   The notice has one link, the veto; nobody has to answer it. Fragment links require a deliberate
   same-origin POST; opening mail is neither consent nor a veto. SES acceptance does not start the
   clock: only authenticated delivery evidence does (an SES `Delivery` event from the pinned
   tracking-free configuration set for this notice's intent tag, read from a private queue and
   recorded in `recovery.notice_delivery`). Confirmation starts the full reviewed veto period;
   release is no earlier than both its end and `validAfter`. Silence after the full wait makes the
   request eligible; it never proves identity or authorizes anything, and release still needs H+C
   over the exact reviewed terms. The veto works in `delivering` and `waiting` until a claim
   commits; claim and veto take the same wallet lock, so exactly one wins. It cannot revoke released
   bytes. Mail cannot choose B, sign or shorten the wait.
4. **Release and settle.** Recheck enrollment epoch, independent generation fence, live sponsor
   policy, finalized config, nonce and remaining time. Consume the claim before calling KMS. C signs
   the same 32-byte digest as H (secp256k1, DIGEST mode); assemble H+C owner proofs. The sponsor
   signs the fee payload. Persist exact sponsored bytes and hash before submission. One envelope
   removes A and installs B's scoped key; never split it on error. Check successful canonical
   finalized inclusion on Moderato (42431), sender, payer, fee token, reviewed calls, commitments,
   A's retirement and B's actual grant. Only then activate limited B login for the original wallet.
   A and its old sessions must not authorize payments.
5. **Promote only on fresh request.** Expiry disables B; it does not increase its weight. Require
   both original grant expiry and the frozen recovery period after finalized inclusion. Bind a new
   intent to the original hash, epoch, fresh 32-byte nonce, fee token and new window. B signs a
   separate possession challenge; H and C give fresh owner approvals, not cached replacement
   signatures. In one sponsored envelope revoke the wrapped B key, then add B:2. Verify exact
   finalized bytes, revocation and new config before switching login and payments to
   configured-owner signatures. Promoted B is not an original-A enrollment session.

**WebAuthn boundary.** Registration accepts unattested (`none`) ES256/P-256 keys. H may live on any
authenticator, synced or not (a phone, a security key, a password manager); what keeps it apart from
A and B is the exclusion list at registration and the distinct-key check. Verify user verification,
pinned origin/RP ID, challenge, credential ID, public key and counter. Reject cross-origin frames.
Recovery possession challenges bind role, operation, generation/epoch/phase, wallet, config and
purpose to a 32-byte nonce. A step holds one pending challenge: asking again (a cancelled prompt, a
reload) replaces it while the step is current. Consume once, within 120,000 ms, with at most 32,768
bytes of proof. Preserve the signed assertion, previous counter, pending challenge and verification
time so the fee side can verify the evidence independently. A registration, browser success screen
or database `verified` flag is not enough.

## Bounds that affect a decision

- Setup lasts 15 minutes; intake admits at most 256 replacement attempts per enrollment.
  `RECOVERY_VETO_SECONDS` accepts whole seconds from 20 through 86400. Unset means 24 hours.
  Stockholm sets 60 in `deploy.sh`; existing reviews and journal deadlines are immutable. Missing
  duration in a legacy review means 24 hours. `validAfter` is review time plus the hold, floored to
  seconds. Day-long holds retain their 15-minute setup allowance; shorter holds have no added
  allowance. The journal deadline is the later of confirmation plus the hold and `validAfter`. The
  chain plan allows at most 300 seconds; the wallet policy quotes 120 seconds and requires at least
  10 seconds left for signing. Delivery evidence too late for a full wait, or stale terms, require a
  new request, not a shorter veto period or a silently extended signature.
- `RECOVERY_PERIOD_SECONDS` controls limited access and the post-inclusion promotion wait. It
  accepts whole seconds from 1 to 604800 and defaults to seven days. Stockholm sets 20 via
  `wallet_recovery.recovery_period_seconds`. Each replacement review freezes its period. Seven-day
  and legacy grants expire at `validAfter + 604800`. Shorter grants expire at `validBefore + period`
  capped by that same historical maximum. This protects against late inclusion consuming a short
  grant. The review shows the exact expiry. This can put promotion later than 20 seconds after
  inclusion; expiry never promotes B. The veto and recovery periods are independent: neither setting
  changes the other or any stored review.
- B's non-admin WebAuthn key allows only native `transfer` on the pinned six-decimal USD TIP-20,
  without a recipient allowlist. No approvals, redemption, arbitrary contract calls or key
  management. The release pins `RECOVERY_CAP_UNITS` from 1 to 100,000,000 base units (at most 100
  demoUSD). Period zero means **one cumulative budget**, not $100 per payment or a daily refill.
  Check the remaining units at finality.
- Sponsor fees are separate from B's transfer allowance. Gas is bounded by 5,000,000 and the plan
  requires `gas * maxFeePerGas <= 10^18` in 18-decimal gas-price units. Reserve the ceiling divided
  by `10^12`, rounded up, in six-decimal fee-token units. Enforce tighter live gas, price,
  per-operation, per-wallet UTC-day and available sponsor balance limits; settle the actual debit.
- An existing wallet can enroll with prior app approvals. Recovery checks finalized owner weights,
  primitive root retirement and whether A's known key ID still has valid native authority. It does
  not enumerate or revoke other signers or third-party token allowances. Promotion reconciles the
  original signed replacement and the recorded activation against canonical blocks by number; the
  activation may follow inclusion. Neither check needs a wallet inventory or backfill.

## State ownership and code navigation

- **Tempo** is authoritative for signers, scope, remaining budget and finality. In `chain/recovery/`
  start with `plan.ts`, `approvals.ts`, `review.ts`, `state.ts` and `promotion.ts`.
  `shared/protocol/recovery-{credential,service}.ts` defines browser messages, phases and units.
- **Recovery service** owns intake, immutable reviews and transitions: follow `intake.ts` →
  `steps.ts` → `review.ts` → `workflow.ts` in this directory. `server/recovery-credential/` verifies
  native proofs. `server/recovery-store/` owns the private Postgres enrollment and intent journal,
  scoped token hashes, claims, sealed bytes and outcomes. `server/recovery-promotion/` keeps a
  separate journal linked to the finalized replacement. Scheduling can advance a sealed promotion,
  never initiate one.
- **Private runtime** (`server/recovery-runtime/`) connects those operations to RDS, Tempo, role
  credentials, mail and the signing worker. `server/recovery-kms/` checks the pinned public key and
  KMS signature; KMS protects key material, not the meaning of calldata. `server/recovery-mail/` and
  runtime `mail.ts` deliver scoped actions, never login credentials.
- **Wallet-side bridge** (`server/recovery-bridge/`) exposes purpose-specific operations over pinned
  mTLS. `session.ts` attests original sessions; `purpose.ts` reconstructs reviews and verifies
  purpose-bound possession. Transport authentication is not transaction authorization. The ledger
  owns signer reservations, sponsor reservations, payment records and activation evidence.
  `server/identity/` and migrations 004/005 separate original, limited and promoted login; recheck
  live authority, not just a stored session or local clock.
  `server/relay/recovery-{update,payment}.ts` independently checks calls and signing mode:
  configured A, wrapped limited B or configured B. `server/submission/` journals fee sponsorship.
- **Browser** (`web/recovery/`) collects native ceremonies, reconstructs and displays terms, resumes
  status and handles mail fragments. Keep codes, proofs and signed packets out of URLs sent to
  servers, telemetry and receipts. Pending is not finalized; login is not a signature.
- **AWS** (`infra/hosted-staging/terraform/recovery.tf`, `Dockerfile.recovery`, `deploy/recovery/`):
  the Stockholm wallet edge forwards same-origin recovery requests over private mTLS to a separate
  EC2 host. Its dedicated image listens on a Unix socket, not a public TCP port; no app ledger or
  sponsor key belongs there. The return bridge uses separate peer identities. RDS uses IAM and
  verified TLS. DynamoDB pins the RDS resource ID and generation outside the restorable journal.
  `deploy.sh` orchestrates schema, role, KMS pin, SES sender, certificates, images and readiness
  before opening the edge. Do not hand-wire a fallback signer or deployment.

## Outgoing payments pause (outflow lane)

A can send alone until the replacement finalizes, so a thief holding A could empty the wallet during
the veto wait. While this generation's journal holds an active replacement intent for a wallet
(`notice` through `sealed`), C keeps it on Demo Issuer's TIP-403 blocklist. demoUSD is bound to
COMPOUND(sender = that blocklist, recipient = 1, mint recipient = 1): the wallet still receives, and
recovery's own packets are unaffected (the fee manager checks the fee payer, the sponsor).

- `outflow.ts` is the per-wallet state machine: `clear` or `sealed`, every phase change a
  `seq`-guarded UPDATE, desired state derived from the journal and never stored. It is checked as
  `OutflowLane.tla`. `chain/recovery/outflow.ts` owns the one
  transaction shape, the policy-structure check and the finalized reads. The production signer
  (`server/recovery-runtime/outflow.ts`) derives target, nonce, window and fee itself; a caller
  names only the wallet. C pays its own fee in the validator token (`RECOVERY_FEE_TOKEN`, required
  by the compose file; `./deploy.sh outflow` keeps the float funded).
- Settle only by the sealed bytes' own finalized receipt, or by proof they can never land (lane
  nonce consumed by something else, or window passed unused). Otherwise resend identical bytes.
- A new generation confirms a lane against a finalized read only one signing window (120 s) after
  it first ran, so a transaction a restored-over generation signed cannot land unseen. Earlier
  generations' intents are inert and release their wallets. Urgent lanes go before such
  re-confirmations.
- A finalized revert is a programmer error: the lane stays sealed and the worker reports failure.
  If the authority is down, paused wallets stay paused; unbinding demoUSD's policy (token admin)
  pauses nobody.
- The app refuses a paused sender before its sponsor signs (`server/relay/chain.ts`), with the
  `Outgoing payments paused:` refusal (`shared/protocol/fee-payment.ts`).

## Fail closed and resume

A wrong RP, cert, role, signer, stale policy, overlapping key or changed config means no release.
Unconfirmed notice delivery stays pending until expiry; never resend, never mint another veto
capability on a timeout. The veto-only migration in `operations.sql` expired every
acknowledgement-era `delivering` notice and kept acknowledged waits at their recorded not-before, so
no existing request becomes eligible earlier. Production refuses to start until the operator has
applied it. A refused or lost enroll reply strands that setup: its continue and start codes exist
only in the 200 reply and the journal keeps their hashes, so nothing can resume it. It and its
staged inbox witness expire after 15 and 16 minutes; another setup needs a new enroll request.
Enroll commits its row, then stages the witness, sends through SES and fences within one 3,000 ms
budget; any failure there, even after SES accepted, discards the codes. A staged but unaccepted
witness places the failure there. For a hosted campaign stranded in `email`, one owner-authorized
new request on the same wallets is the runner's `--continue-stranded-email` (see the header of
`tools/hosted-journey/recovery/run.ts`); it never clears a busy fence otherwise. A missing signing
reply leaves a consumed claim uncertain, not permission to sign again. For sealed work, reconcile by
the saved hash; only rebroadcast identical bytes in their window. Unknown, noncanonical and reverted
receipts do not activate a credential. Resume an interrupted identity commit from verified evidence,
not by submitting a second transaction. On restore, fence the old writer, advance the external
generation and re-establish the independent association and finalized authority. A restored row,
counter or old mail token cannot admit a new generation.

**Lapse is the only exit for work that missed its window.** A packet whose `validBefore` has passed
can never be included. When a finalized block at or after it still shows the sender's nonce for
that lane unconsumed, and the hash has no receipt (`chain/recovery/lapse.ts`), the packet has
lapsed: a sealed intent or promotion becomes `lapsed`, an `uncertain` or `sealed` upgrade setup
expires, and the ledger independently lapses its packet (`server/recovery-bridge/lapse.ts`),
releasing the fee reservation and the H or B signer and submission rows it reserved, with the
proof kept in `recovery_lapses`. A finalized revert releases the same rows. Anything short of that
proof (open window, unfinalized head, consumed nonce) stays locked. Without this, one lost reply
or missed inclusion window would pin the wallet's lane, freeze A and refuse every later attempt.
