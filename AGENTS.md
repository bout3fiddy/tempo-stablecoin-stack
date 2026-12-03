# Repository guidance

Read `README.md` and the design in `design/design.md`. `design/` holds only that file and the diagrams the README shows (`design/diagrams/`).

Call a change complete only from the running app, with its receipts reconciled against the ledger.
Preserve other workers' edits. Keep secrets, private keys, raw agent traces and raw audit reports
out of Git.

## Documentation

Write documentation only when needed, in `AGENTS.md` files, the root `README.md` or
`design/design.md`. Update an existing document instead of adding one. The root `README.md` is the
only README: no runbooks, handoffs or guides next to code, and delete any you find. Usage notes
belong in a script's header comment.

## Testing

Do not write or run smoke tests or unit tests, directly or through a combined suite. Verify with
property-based, integration or end-to-end tests that exercise the actual components. Hosted
acceptance is `./deploy.sh journey` (Playwright against the hosted origin, receipts reconciled with
the ledger); the same journey accepts a local stack with `JOURNEY_ORIGIN=http://localhost:PORT`.

There is no CI. `npm run check` must pass before every push; the pre-push hook runs it. Do not
bypass it with `--no-verify`. A changed file that no check reads fails the push as `UNTESTED`: add a
check that runs it or, when none can run locally, give the reason in `tools/ci/untested.json`.

## Deployment

`./deploy.sh` deploys the hosted wallet to the pinned origin (the placeholder
`https://demousd.example`); `./deploy.sh local` runs the same app at `http://localhost:3000`. The
whole stack also runs in Docker from `local/` (usage in `local/run.sh`), which shares nothing with
either. Do not assemble a deployment by hand: when a step fails, fix the script and rerun it; it
resumes. Contracts and the sponsor seed are created once per run and never redeployed.

Nothing may require a reviewed marker file, admission record, attestation or snapshot-approval value
before it starts. Keep checks of real state, such as chain identity, ledger contents, credential
isolation and settlement freshness. Run inputs, keys and credentials stay in private directories
outside the repository.

Follow [Tiger Style](TIGER_STYLE.md).
