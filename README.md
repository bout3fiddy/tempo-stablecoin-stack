# tempo-stablecoin-stack

A Tempo-native stablecoin stack: the issuer's infrastructure and the wallet people use, end to end.
It issues a dollar token (`demoUSD`) on **Tempo's Moderato testnet** against a **simulated bank**,
and ships the passkey wallet, the mint controller contract, the ledger, the issuer dashboard, and
the deployment that runs them.

A payment can reach the blockchain even if the wallet never receives its receipt. The app tracks the
bank entry, transaction and receipt under one operation ID so it can check what happened without
paying twice. Most of this repository is the machinery that proves that claim.

## Product features

**Wallet**

- **Passkey wallet, no seed phrase.** A passkey on the user's device is the wallet's key on Tempo.
  The service stores only the public key and address and cannot move a user's funds.
- **Deposit.** Pay in simulated USD and receive demoUSD. The cash entry, the issuer's debt and the
  mint job are saved in one database transaction; each deposit mints exactly once.
- **Send with sponsored fees.** The user reviews exactly what the passkey will sign. The issuer's
  sponsor co-signs and pays the network fee in demoUSD, so the user spends exactly what they send
  and holds no second token. If the sponsor declines, the user can approve paying the fee
  themselves.
- **Payment requests.** A link and QR code for an exact amount, memo and expiry. The link is marked
  paid when the matching transfer is final; late, partial and duplicate payments are flagged.
- **Redeem.** One signature approves and redeems an exact amount in a single transaction. When the
  burn is final, the simulated bank pays out exactly once.
- **Honest status.** A payment is shown as pending until its outcome is confirmed at finality. After
  a timeout the app checks the saved transaction instead of asking for a second signature.
- **Lost-passkey recovery.** A user who enrolled a hardware backup key can replace a lost passkey
  after an emailed veto period. Outgoing payments from that wallet are paused on-chain (TIP-403)
  while the request is open; the wallet still receives.

**Issuer**

- **Mint controller.** A Vyper contract is the only minter. It refuses duplicate mints and caps each
  mint, each redemption and total supply.
- **Dashboard.** Bank cash against everything owed (tokens in circulation, deposits waiting to mint,
  redemptions waiting to pay), read at one finalized block, with holders, fees and fee-pool
  liquidity listed separately.
- **Fee sponsorship.** A sponsor account funded by a corporate deposit, so every token in
  circulation, including the issuer's own float, has cash behind it.
- **Operations.** Everything runs in Docker. Terraform and `deploy.sh` stand up a single-host AWS
  deployment with keys in KMS, and a backup and restore path that is rehearsed by the checks.

## System design

One host runs the wallet API, the workers and the simulated bank ledger; Tempo finalizes every token
movement.

![Architecture: browser wallet, wallet API, Postgres and workers on one host, and Tempo](design/diagrams/architecture.png)

**Deposit.** The bank credit, the issuer's debt and the mint job commit together. A worker signs one
mint, and the matching final event closes the debt.

![Deposit: from a bank credit to minted supply](design/diagrams/deposit.png)

**Send.** The passkey signs the reviewed terms, the sponsor co-signs, and the signed bytes are saved
before they are broadcast, so a timeout is resolved by looking up the saved hash.

![Send: holder signature, fee sponsor and crash-safe broadcast](design/diagrams/transfer.png)

**Redeem.** A final burn books a payable, and the bank pays it once, keyed by the redemption ID.

![Redeem: from a final burn to a bank payment](design/diagrams/redemption.png)

**Books.** Bank cash equals token supply plus deposits waiting to mint plus redemptions waiting to
pay, at every checkpoint.

![Balance sheet at each checkpoint of a deposit, send and redemption](design/diagrams/balance-sheet.png)

[design/design.md](design/design.md) explains how it fits together, the key decisions and their
trade-offs.

## Testing strategy

There are no unit tests. Every check exercises real components, and a failure is expected to replay
exactly.

- **Deterministic simulation (`sim/`).** The real service code runs against a real PostgreSQL and a
  simulated Tempo chain. Time, scheduling, network and randomness all come from one seed. Runs
  crash the service and inject database, chain and clock faults at risky moments, such as right
  after a mint or a bank payout, while several wallets use it at once. History checkers then
  confirm that every dollar is accounted for and nothing was credited or paid twice.
- **Mutants and witnesses.** Each property is paired with deliberately broken variants of the
  service, and the suite must catch them. Seeds that once exposed a bug are kept in
  `sim/regressions.json` and replayed on every push.
- **Schedule exploration.** Beyond random seeds, the simulator enumerates bounded interleavings of
  database statements exhaustively and runs coverage-guided search for rare schedules.
- **Formal specifications (`tla/`).** TLA+ models of accounting, payments, recovery and the
  outgoing-payment pause are model-checked with TLC. Configurations that describe a known bug must
  produce their counterexample, and traces from the simulator are validated against the models.
- **Property-based tests.** fast-check covers the money rules, the protocol encoders shared by the
  server and the wallet, and the tooling itself. Hypothesis drives the mint controller as a state
  machine on Titanoboa.
- **Integration tests (`integration/`).** Recovery, the relay, storage and restore run against real
  Postgres, real browsers and, where it matters, the production container images.
- **Browser tests.** Playwright drives the real wallet on desktop and phone Chromium, with
  screenshot baselines and axe accessibility checks. Most run against a stand-in API, and a contract
  test holds its answers to the real app's.
- **End-to-end journey.** A scripted journey deposits, sends, requests and redeems through the
  browser against a running stack, then reconciles every receipt with the ledger.
- **Infrastructure.** Terraform tests, offline checks of the deploy scripts, builds of the shipped
  images, and a backup and restore rehearsal with the real `pg_dump` and `pg_restore`.

There is no CI. `npm run check` is the gate and the pre-push hook runs it. It follows imports from
every test entry point and runs only what a change can affect; a changed file that no check reads
fails the push.

```sh
npm run check                 # the checks this change can affect
npm run check -- --all        # everything
npm run sim:sweep             # every property suite at sweep counts, with new seeds
npm run sim -- --seed 42      # replay one simulated run
python3 -I -B tla/run.py      # model-check the fast tier of the TLA+ specifications
```

## Run it on your machine

You need Docker with Compose (Docker Desktop includes both) and internet access to Tempo's Moderato
testnet. Everything else, including Postgres, runs in the containers:

```sh
git clone https://github.com/bout3fiddy/tempo-stablecoin-stack.git
cd tempo-stablecoin-stack
docker compose -f local/compose.yaml up --build
```

The first start takes about five minutes. It makes throwaway testnet keys, funds them from the
Moderato faucet, creates a new demoUSD token with them, and seeds the sponsor with a $20 corporate
deposit. When the log prints the wallet address, open <http://localhost:3000>. Use `localhost`, not
`127.0.0.1`, because the passkey is registered to that hostname.

To sign in to the local operator console, print its credential from a second terminal in the same
folder:

```sh
docker compose -f local/compose.yaml exec app cat /state/operator
```

Ctrl-C or `docker compose -f local/compose.yaml down` stops the stack and keeps the keys and ledger
for the next `up`. `docker compose -f local/compose.yaml down -v` deletes them; the next start
creates a new token, and the old one stays on Moderato. If port 3000 is taken, put another port in
front of every command and open that port instead:

```sh
DEMOUSD_PORT=3001 docker compose -f local/compose.yaml up --build
```

Details are in [local/run.sh](local/run.sh).

The hosted deployment (`deploy.sh`, `infra/`) pins one exact site as its passkey origin. The
repository carries the placeholder `demousd.example`; hosting it means replacing that with a domain
you control.

## What's coming

1. **Redeeming for holders who did not mint.** Today the app pays out only to users it onboarded.
   Anyone holding demoUSD should be able to redeem it.
2. **Scaling mints and sends.** Harden the system so that many requests can settle in a single
   block and still fail safe.
3. **Removing the dependency on the controller contract.**
4. **Key management.** Security features around how issuer, sponsor and admin keys are held and
   used.
5. **A better dashboard for accounting.**
6. **Fraud detection,** potentially.
7. **Rework fee sponsorship.** The sponsor refuses any quote above fixed gas-price and priority-fee
   ceilings set in configuration. When testnet fees rose past the priority ceiling, every sponsored
   send was refused until the number was raised by hand, and that has happened more than once. The
   sponsor should track network fees within a spending budget, and say which limit refused a
   payment, so a fee change never needs a redeploy.

## License

[MIT](LICENSE). `TIGER_STYLE.md` is from TigerBeetle and is licensed under Apache-2.0
([TIGER_STYLE_LICENSE](TIGER_STYLE_LICENSE)).
