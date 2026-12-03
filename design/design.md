# demoUSD design

demoUSD lets Demo Issuer issue its own dollar stablecoin on Tempo testnet. A person creates a wallet
with a passkey, deposits fake dollars to receive demoUSD, sends it without paying a network fee
themselves, and redeems it back to fake dollars. Demo Issuer's operators see a live balance sheet of
what they owe. The hosted deployment is pinned to one site; this repository carries the placeholder
`demousd.example`.

## What it tries to achieve

A bank deposit can clear while its mint is still pending. A redemption can burn tokens before the
bank pays the user. To keep track of what Demo Issuer owes during those gaps, the design
prioritizes:

1. **Never lose or double-count money.** Each deposit funds one mint for the deposited amount. Each
   completed redemption produces one bank payout for the amount burned.
2. **Stay simple.** Few moving parts, so the system is easy to reason about and to run.
3. **Be honest with the user.** The wallet shows a payment as pending until it can confirm the
   outcome.

## How it fits together

```mermaid
flowchart LR
  subgraph Browser
    W["Wallet<br/>(passkey signs on the device)"]
    O[Issuer dashboard]
  end
  subgraph AWS["One AWS server, Docker"]
    P[HTTPS proxy]
    A["App service<br/>(website, API, background workers)"]
    D[("Postgres<br/>(payments, fake bank, work to do)")]
  end
  subgraph Tempo["Tempo testnet"]
    C[Mint controller contract]
    T[demoUSD token]
  end
  W --> P
  O --> P
  P --> A
  A <--> D
  A -- "mint and redeem" --> C
  C --> T
  A -- "sponsored sends" --> T
  A -- "pool request via host relay" --> B[Private AWS Lambda broker]
  B -- "fixed mint" --> F[Tempo Fee AMM]
```

- **Wallet:** The user's passkey signs payments on their device. Demo Issuer stores only the public
  key and wallet address.
- **App service:** One TypeScript program serves the website and API and runs the workers that mint,
  send, watch the chain and pay out.
- **Postgres:** Users, payments, the fake bank and unfinished work share one database. There is no
  separate message queue.
- **Fake bank:** Its tables record each simulated movement once, without edits.
- **demoUSD token:** A six-decimal dollar token created with Tempo's standard token factory.
- **Mint controller:** Only this Vyper contract can mint demoUSD. It also handles wallet redemptions
  and caps each mint or redemption at $100 and total supply at $10,000.
- **Fee sponsor:** A Demo Issuer account pays network fees in demoUSD so users don't have to.
- **Issuer dashboard:** The hosted reports are public. Visitors can also confirm specific service
  top-ups, but cannot use private operator APIs.

## How money moves

**Deposit.** The user asks to deposit $10. In one database step the app records the cash received,
Demo Issuer's debt of $10 in tokens, and a job to mint them; either all three are saved or none are.
A worker asks the mint controller to create 10 demoUSD, tagged with that deposit's reference. Once
the mint is final on the chain, the debt is settled and the wallet shows the balance.

**Send.** The user enters a recipient and amount. The app checks the payment in advance and shows
exactly what the passkey will sign, including the most Demo Issuer will pay in fees. The passkey
signs on the device, Demo Issuer's sponsor adds its signature to cover the fee, and the app saves
the signed transaction before sending it. The recipient is credited once the transfer is final.
Until the passkey signs, the user can cancel the review: Demo Issuer expires it, and nothing was
signed or sent.

**Request.** The user creates a payment link for an exact amount. Demo Issuer stores the amount,
recipient, memo and expiry; the shared URL and its QR code carry only the link's ID. Another wallet
reviews and signs a transfer of exactly the stored terms with that memo. The app marks the link paid
when the matching transfer is final. It flags late, partial, extra or held payments for review. It
does not issue automatic refunds. A link is a request, not an escrow: a partial payment or a stray
memo leaves it payable, and if two wallets pay at once, both payments land and the second is flagged
as a duplicate for the recipient to return.

**Redeem.** The user signs one transaction with two steps: allow the controller to take exactly 3
demoUSD, then redeem it. Both steps happen or neither does. When the burn is final and matches the
request, Demo Issuer owes a $3 payout, and the fake bank pays it exactly once. A holder who redeems
straight at the controller, without the app, is still owed: the books count that burn as awaiting
payout to the holder's address, but there is no app flow to claim it.

## Key decisions and trade-offs

- **One service and one database.** Workers pick up unfinished payments from a worklist in Postgres.
  Keeping that work alongside the payment records lets the app record a deposit and queue its mint
  in one transaction. A single host limits how much traffic the demo can handle.
- **One ID per payment.** Reloads, double clicks and retries return the same payment. The browser
  must keep its request key until the payment resolves.
- **Persist before sending.** After a timeout the app checks the original transaction hash rather
  than asking for a new signature. The payment stays pending until its outcome is known.
- **Settle only final, matched events.** Before updating balances, the app waits for finality and
  checks that the on-chain event matches the payment terms.
- **No custody of user keys.** Passkeys avoid seed phrases, and Demo Issuer can't move a user's
  funds. A user who enrolled a hardware backup key can replace a lost passkey after an email veto
  period (server/recovery-service/AGENTS.md).
- **Pause outgoing payments while a recovery request is pending.** Until a replacement finalizes,
  whoever holds the old passkey can still send alone. demoUSD's transfer policy (TIP-403) checks
  every sender against a blocklist. Demo Issuer's recovery cosigner puts the wallet on it when the
  request opens and takes it off when the request is vetoed, expires or finalizes. The wallet still
  receives payments and deposits. A paused send is refused before anything is signed, so the sponsor
  never pays for a payment that would fail. Demo Issuer can pause a wallet's outgoing payments but
  still cannot move them. Recipients and mints are never checked, because a mistake there would stop
  deposits, payment links or fees for everyone.
- **Demo Issuer pays fees in demoUSD.** Users need no second token and spend exactly what they send.
  Demo Issuer must cover fees and maintain fee liquidity. If the sponsor can't pay, nothing is
  charged unless the user reviews and approves paying that fee in demoUSD.
- **Fund the sponsor with a corporate deposit.** Every token, including Demo Issuer's own, has cash
  behind it. This ties up some corporate cash in the fee float.
- **Mint once per deposit through a capped contract.** The contract prevents duplicate mints and
  bounds losses from a bug or a stolen key. Demo Issuer checks the cash backing separately against
  the bank ledger.
- **Approve and redeem together.** One signature grants no open-ended permission. Tokens merely sent
  to Demo Issuer don't trigger payouts. The combined transaction takes more work to build and check.
- **One AWS server.** A single host keeps costs down and makes the deployment easy to reproduce. If
  the host fails, the wallet stays offline while Demo Issuer restores service and reconciles the
  ledger.

## When things go wrong

- **The chain is down after a deposit.** The deposit stays "mint pending" and the worker retries the
  same mint later. The user is never asked to pay again.
- **A send times out.** The app looks up the saved transaction. If it landed, it is settled. If it
  is still valid, the identical transaction is re-sent. Only once it has definitely expired can the
  user start a new send.
- **The app crashes during a payout.** On restart it asks the fake bank whether that redemption was
  already paid before paying anything.
- **The chain can't be reached.** The wallet keeps the last confirmed balance on screen and shows
  the block it came from.
- **The sponsor runs low.** Sponsored signing stops with an explanation. The user can wait for Demo
  Issuer to top it up, or review and approve paying the fee in demoUSD.

## The issuer dashboard

On the hosted wallet, **Operator sign in** opens `/admin` without creating a session. Holder
addresses, simulated bank aliases, amounts and receipt links in the report are public. Do not enter
real bank details. The live feed refreshes the report without calling private operator APIs. **Sign
out** returns to the landing page. The hosted demo has no `/operator` sign-in page.

Only the configured Stockholm origin on Moderato (chain `42431`) offers public top-ups. A visitor
can confirm a 1.00 demoUSD corporate deposit to the sponsor, a BetaUSD faucet grant to the issuer or
treasury, or 0.10 BetaUSD of liquidity for the Fee AMM pool. The service fixes the recipients and
amounts (the faucet sets its grant), applies cooldowns and rolling limits, and tracks the original
request to finality. Visitors cannot supply an address, amount or signing payload.

The console puts bank cash on one side and everything Demo Issuer owes on the other: tokens in
circulation, deposits waiting to be minted and redemptions waiting to be paid. Cash minus what is
owed should be zero, and any surplus or shortfall is shown. Every figure is read at one finalized
block and links back to the payments behind it. User balances are listed apart from Demo Issuer's
own accounts. The dashboard lists fees and fee-exchange liquidity separately from the cash that
backs demoUSD. The pool view reads the serving release's ordered token pair at the finalized block
shown in the Fee AMM tab. It needs neither the treasury instruction manifest nor a journal. If that
read fails, the dashboard reports the pool as unavailable rather than substituting another
deployment.

For example, Demo Issuer seeds its sponsor with a $20 corporate deposit and a user deposits $10:
cash and supply are both 30. A send of 1 changes neither total. Redeeming 3 leaves supply at 27,
cash at 30 and $3 owed. After the payout, cash and supply are both 27 and no bank payout remains
due.

## Keys and access

AWS KMS holds the Stockholm token-admin key. To approve a token role change, an authorized operator
assumes the admin signing role and asks KMS to sign. The key stays inside KMS. The wallet, dashboard
and EC2 app cannot sign with it. Deployment and treasury use separate keys, so routine payments and
public top-ups never need the admin key. The deploy used it once more, to bind demoUSD to the
outgoing-payment pause policy; it can also unbind it, which pauses nobody.

- **Recovery cosigner.** A separate KMS key, usable only from the recovery host, cosigns approved
  passkey replacements. It is also the only key that can add a wallet to the pause list or take it
  off, and it does so only while that wallet's recovery request is pending. It pays those changes'
  network fees from its own small testnet balance.

- **Wallet payments.** The user's passkey stays on their device. For the demo, the app reads the
  issuer and sponsor keys from AWS Secrets Manager. Someone who takes over the server could copy
  those keys and keep using them to mint tokens or spend the sponsor's funds even after a restart.
- **Pool funding:** The host relay can invoke only the pinned version of the pool broker Lambda.
  Signing permission belongs to the broker, which uses its own KMS key and a limited testnet float
  to fund one configured pool. Treasury receives the liquidity shares without signing. After an
  unclear submission, the broker watches the original hash; it never sends the mint again.
- **Access:** Viewing reports, confirming a demo top-up or signing in to a wallet grants no operator
  rights. Other deployments retain credential-protected operator access. Only HTTPS is public on the
  Stockholm host; the database and workers are not exposed.

## Hosting

Terraform sets up one EC2 server in AWS Stockholm. Docker Compose runs three containers: a Caddy
HTTPS proxy, the app, and Postgres 18.7 on an encrypted disk that survives restarts and upgrades.
The pool relay runs as a restricted host service; the Lambda broker keeps its request journal in
DynamoDB. The app refuses to start with the wrong chain or website address, or a missing secret.

The same app also runs entirely in Docker on any machine (`local/compose.yaml`). On first
start it makes its own throwaway testnet keys, creates and seeds a new demoUSD token with them, and
serves the wallet at `http://localhost:3000`. Only that port is published, on the loopback address.

## Testing

There are no unit tests. Most checks are deterministic simulations: the real service code runs
against a real Postgres and a simulated Tempo chain, with time, scheduling and randomness all driven
by one seed. A simulation crashes the service and injects database, chain and clock faults at risky
moments, such as right after a mint or a bank payout, while several wallets use it at once, then
checks that every dollar is accounted for and nothing is credited or paid twice. Any failure replays
exactly from its seed, and every push also tries new seeds under faults. Property-based tests check
the money rules, the tooling and that the wallet and server read payment terms alike. Playwright
drives the real wallet in a browser, including against the hosted deployment, where the receipts are
reconciled with the ledger. Most browser tests run against a stand-in API, and a contract test holds
its answers to the real app's. There is no CI. A pre-push check runs lint, type checks and whichever
tests a change can affect, the browser suites on desktop and phone Chromium among them.

## Limits and next steps

- One server means no high availability.
- For production, we'd create fresh issuer and sponsor keys inside AWS KMS and retire the demo keys.
  Only a separate signing service could use them. Before signing, it would check that a mint matches
  a confirmed deposit or that a fee is for an approved payment and within budget.
- A lost passkey can be replaced only if the user enrolled a backup key before losing it. If the
  recovery host is down, a paused wallet stays paused until it returns; the token admin can unbind
  the pause policy meanwhile.
- The bank is simulated, and everything runs on testnet.
