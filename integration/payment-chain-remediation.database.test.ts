// End-to-end integration tests against real PostgreSQL/PGlite and the fixture Tempo chain
// verifying the P0/P1 core remediation invariants:
// - F1: Held payment-link checkout with non-zero memo reconciles without halting the scanner.
// - F2 + TLA-8 + TLA-9: Sponsor balance pre-check before simulate, reserved+daily budget checks
//   for wallet-paid fallback, deferred wallet-paid review expiry until finalized cursor passes
//   validBefore, and pre-bind 0x76 fee reconciliation without conflicting finalized evidence.
// - TLA-02: Paginated strangers() past 32 debits and closed fenced unknown ops not locking out
//   per-wallet ownedLimit = 16.
// - F3: Underpaid/late payment-link transfers diverted to ReceivePolicyGuard stay payable.
// - F5: Unsigned prepared previews do not starve deposits; bounded registration rate limiting.
// - F6: External route/prepare RPCs run outside open database transactions.
// - TLA-4: Broadcast worker re-checks TIP-403 sender authorization before burning sponsor gas.
// - TS-03 & TS-04: Bounded holderTotal pagination, bounded routedHead polling, redacted failure
//   classification in lifecycle, Fee AMM startup, and changeFeed.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import fc from 'fast-check'
import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  keccak256,
  toHex,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { Addresses } from 'viem/tempo'
import { TxEnvelopeTempo } from 'ox/tempo'
import type { Client } from '../chain/deploy/network.ts'
import type { Database } from '../db/index.ts'
import { testDatabase } from '../db/test-database.ts'
import { runtimeOperations } from '../server/admin/amm-service.ts'
import { changeFeed } from '../server/admin/ledger.ts'
import { createReport } from '../server/admin/report.ts'
import { createIdentity } from '../server/identity/index.ts'
import { application } from '../server/main/app.ts'
import { payments } from '../server/main/composition.ts'
import { sponsorPolicy } from '../server/main/config.ts'
import { service as supervisedService } from '../server/main/lifecycle.ts'
import type { Deployment, Receipt } from '../server/main/ports.ts'
import { Diagnostics } from '../server/observability/diagnostics.ts'
import { createOperations } from '../server/payments/operations.ts'
import { chainChecks } from '../server/relay/chain.ts'
import { SponsorRefusal } from '../server/relay/prepare.ts'
import { migrateService } from '../server/storage/migration.ts'
import { retirementPage } from '../server/storage/retirement.ts'
import {
  broadcastDue,
  type Lease,
  type Network,
  type WorkerStore,
} from '../server/submission/broadcast.ts'
import { sponsorRefusal } from '../shared/protocol/fee-payment.ts'
import { system, type Runtime } from '../shared/runtime/index.ts'
import { feeUnits, tokenUnits } from '../shared/units.ts'
import { checkChain } from '../deploy/runtime/chain.ts'
import { deployment as webDeployment } from '../web/deployment.ts'
import { request } from '../web/http.ts'
import { payments as walletApi } from '../web/payments/api.ts'
import { checkoutTerms, linkApi, readPublicLink } from '../web/payments/links.ts'
import { review, signReviewed } from '../web/payments/review.ts'
import { payingFee } from '../web/payments/terms.ts'
import { openWallet } from '../web/wallet/session.ts'
import { installBrowser, type Browser } from './browser.test-support.ts'
import { paymentChain } from './payment-chain.test-support.ts'

const origin = 'http://localhost'
const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
const sha = (label: string) =>
  new Uint8Array(Buffer.from(toHex(label).slice(2).padEnd(64, '7'), 'hex'))

function makeDeployment(issuer: Hex, sponsor: Hex): Deployment {
  return {
    issuer: privateKeyToAccount(issuer).address,
    sponsor: privateKeyToAccount(sponsor).address,
    chainId: 42431,
    controller: addr(10),
    token: addr(11),
    feeToken: addr(12),
    feeSymbol: 'testUSD',
    startBlock: 7n,
    nonceKey: 2n,
    maxFeeUnits: feeUnits(100_000n),
  }
}

async function setupWorld(
  t: TestContext,
  options: { sponsorFloat?: bigint; perWalletDay?: bigint; clockNow?: () => number } = {},
) {
  const { db, close } = await testDatabase()
  t.after(close)
  await migrateService(db, system.files)
  const issuer = generatePrivateKey()
  const sponsor = generatePrivateKey()
  const p = makeDeployment(issuer, sponsor)
  const rpc = paymentChain(p)
  const sponsorBalance = options.sponsorFloat ?? 1_000_000_000n

  if (sponsorBalance > 0n) rpc.fund(p.sponsor, sponsorBalance)

  const runtime: Runtime = options.clockNow
    ? { ...system, clock: { ...system.clock, now: options.clockNow } }
    : system
  const policy = sponsorPolicy(p, origin, {
    gasLimit: 3_000_000n,
    feePerGasLimit: 100_000_000n,
    priorityLimit: 100n,
    perWalletDay: feeUnits(options.perWalletDay ?? 100_000n),
  })
  const svc = payments(db, p, rpc.client, { issuer, sponsor }, policy, rpc.checks, {
    runtime,
    source: rpc.source,
    network: rpc.network,
  })
  const app = application(
    db,
    p,
    svc.ops,
    async (owner) => rpc.balance(owner),
    { origin, rpId: 'localhost', credential: 'x'.repeat(32), runtime },
    svc.sponsored,
    undefined,
    undefined,
    new Diagnostics(() => {}, runtime),
  )
  const fetchApp = async (req: Request) => app.fetch(req)
  let active: Browser | undefined
  t.mock.method(globalThis, 'fetch', (path: string, init?: RequestInit) => {
    assert.ok(active, 'No active browser')
    return active.fetch(path, init)
  })
  t.after(() => active?.uninstall())

  async function wallet(label: string) {
    const browser = installBrowser(fetchApp, sha(label))
    active = browser
    const identity = await openWallet('register')
    return { browser, identity, use: () => void (active = browser) }
  }

  return { db, p, rpc, policy, svc, app, fetchApp, wallet, runtime }
}

test('F1: held payment-link checkout with non-zero memo reconciles without halting scanner', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 100, max: 500 }), async (cents) => {
      const w = await setupWorld(t)
      const owner = await w.wallet(`f1-owner-${cents}`)
      const manifest = webDeployment(await request('/api/deployment'))
      const link = await linkApi(owner.identity.address, manifest).create(
        (cents / 100).toFixed(2),
        '24h',
        crypto.randomUUID(),
      )
      assert.notEqual(link.memo, zeroHash)

      const payer = await w.wallet(`f1-payer-${cents}`)
      w.rpc.fund(payer.identity.address, 10_000_000n)
      w.rpc.control.outcome = 'held'

      const pub = await readPublicLink(link.id, manifest)
      const checkout = checkoutTerms(pub)
      const api = walletApi({ owner: payer.identity.address, deployment: manifest })
      const op = await api.create(checkout, crypto.randomUUID())
      const instruction = { id: op.id, owner: payer.identity.address, terms: checkout }
      const checked = review(op.quote, instruction, manifest)
      await signReviewed(
        checked.key,
        async () => (await api.get(op.id, checkout)).quote,
        instruction,
        manifest,
        payer.identity,
        (raw, quoteId) => api.signature(op.id, raw, quoteId),
      )

      await w.svc.tasks.broadcast()
      assert.equal(w.rpc.history.length, 1)
      assert.equal(await w.svc.scanOnce(), true)

      const { rows: deliveries } = await w.db.transaction((tx) =>
        tx.query<{ disposition: string }>(
          `SELECT disposition FROM delivery_receipts WHERE operation_id=$1`,
          [op.id],
        ),
      )
      assert.equal(deliveries[0]?.disposition, 'held')

      const { rows: linkDeliveries } = await w.db.transaction((tx) =>
        tx.query<{ outcome: string }>(`SELECT outcome FROM link_deliveries WHERE link_id=$1`, [
          link.id,
        ]),
      )
      assert.equal(linkDeliveries[0]?.outcome, 'held')

      const { rows: cursors } = await w.db.transaction((tx) =>
        tx.query<{ block_number: string }>(
          `SELECT block_number::text FROM scan_cursors WHERE stream='activity' AND emitter=$1`,
          [w.p.token.toLowerCase()],
        ),
      )
      assert.equal(BigInt(cursors[0]!.block_number), w.rpc.history[0]!.blockNumber)
    }),
    { seed: 0xf101, numRuns: 2 },
  )
})

test('F3: underpaid or late guard-held link deliveries classify as underpaid/late, leaving link open', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 10_000, max: 4_000_000 }), async (underpaidUnits) => {
      const w = await setupWorld(t)
      const owner = await w.wallet(`f3-owner-${underpaidUnits}`)
      const manifest = webDeployment(await request('/api/deployment'))
      const link = await linkApi(owner.identity.address, manifest).create(
        '5.00',
        '1h',
        crypto.randomUUID(),
      )
      const sender = addr(99)
      w.rpc.fund(sender, 20_000_000n)

      w.rpc.external(sender, [
        { to: owner.identity.address, amount: BigInt(underpaidUnits), memo: link.memo, held: true },
      ])
      w.rpc.control.skewSeconds = 7_200
      w.rpc.external(sender, [
        { to: owner.identity.address, amount: 5_000_000n, memo: link.memo, held: true },
      ])
      w.rpc.control.skewSeconds = 0

      assert.equal(await w.svc.scanOnce(), true)

      const { rows } = await w.db.transaction((tx) =>
        tx.query<{ outcome: string }>(
          `SELECT outcome FROM link_deliveries WHERE link_id=$1 ORDER BY block_number, log_index`,
          [link.id],
        ),
      )
      assert.deepEqual(
        rows.map((r) => r.outcome),
        ['underpaid', 'late'],
      )
      const publicView = await readPublicLink(link.id, manifest)
      assert.equal(publicView.status, 'open')
    }),
    { seed: 0xf301, numRuns: 2 },
  )
})

test('F2 + TLA-8 + TLA-9: balance check before simulate, budget-driven wallet fallback, early 0x76 reconcile', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (dollars) => {
      // Part A: chainChecks.quote checks sponsor balance BEFORE simulation so depleted sponsor
      // raises SponsorRefusal (422), never an untyped 503 from eth_call simulation.
      const issuer = generatePrivateKey()
      const sponsorKey = generatePrivateKey()
      const p = makeDeployment(issuer, sponsorKey)
      const policy = sponsorPolicy(p, origin, {
        gasLimit: 3_000_000n,
        feePerGasLimit: 100_000_000n,
        priorityLimit: 100n,
        perWalletDay: feeUnits(100_000n),
      })
      let simulateCalls = 0
      const fakeClient = createPublicClient({
        chain: tempoModerato,
        cacheTime: 0,
        transport: custom({
          async request({ method, params = [] }: { method: string; params?: unknown[] }) {
            if (method === 'eth_chainId') return toHex(p.chainId)

            if (method === 'eth_getBlockByNumber') {
              return {
                number: toHex(10n),
                hash: toHex(10n, { size: 32 }),
                timestamp: toHex(Math.floor(Date.now() / 1000)),
                baseFeePerGas: '0xa',
                transactions: [],
              }
            }

            if (method === 'eth_maxPriorityFeePerGas') return '0x1'

            if (method === 'eth_call') {
              const call = (params[0] as { to?: Address; calls?: unknown[]; data?: Hex }) ?? {}

              if (Array.isArray(call.calls)) {
                simulateCalls++
                throw new Error('Unexpected simulation call on depleted sponsor')
              }

              const to = call.to?.toLowerCase()

              if (to === p.token.toLowerCase()) {
                const data = call.data ?? '0x'

                if (data.startsWith('0x70a08231')) return toHex(0n, { size: 32 })

                return toHex(1n, { size: 32 })
              }

              if (to === Addresses.tip403Registry.toLowerCase()) {
                return encodeAbiParameters([{ type: 'bool' }, { type: 'uint8' }], [true, 0])
              }

              if (to === Addresses.nonceManager.toLowerCase()) return toHex(0n, { size: 32 })

              if (to === Addresses.receivePolicyGuard.toLowerCase()) {
                return encodeAbiParameters([{ type: 'bool' }, { type: 'uint8' }], [true, 0])
              }

              return toHex(0n, { size: 32 })
            }

            throw new Error(`Unexpected RPC ${method}`)
          },
        }),
      }) as unknown as Client
      const liveChecks = chainChecks(fakeClient, policy, {
        issuer: p.issuer,
        validatorToken: p.feeToken,
        issuerMinimumUnits: feeUnits(100_000n),
        validators: [addr(1)],
        batchSimulationVerified: true,
      })
      await assert.rejects(
        liveChecks.quote(
          {
            id: crypto.randomUUID(),
            generation: 1,
            kind: 'transfer',
            owner: addr(21),
            recipient: addr(22),
            units: tokenUnits(BigInt(dollars) * 1_000_000n),
          },
          [{ to: p.token, data: '0x', value: 0n }],
          p.sponsor,
        ),
        SponsorRefusal,
      )
      assert.equal(simulateCalls, 0, 'Depleted sponsor must fail before simulate()')

      // Part B: Wallet hits daily sponsor cap -> sponsored prep refused 422, explicit wallet-paid
      // admitted immediately; early broadcast of signed 0x76 tx reconciles cleanly without conflict
      // and expireUnsigned defers while finalized cursor <= validBefore.
      let clockOffsetMs = 0
      const w = await setupWorld(t, {
        perWalletDay: 5_000n,
        clockNow: () => Date.now() + clockOffsetMs,
      })
      const sender = await w.wallet(`f2-sender-${dollars}`)
      const recipient = addr(55)
      w.rpc.fund(sender.identity.address, 20_000_000n)
      const manifest = webDeployment(await request('/api/deployment'))

      const day = Math.floor((Date.now() + clockOffsetMs) / 86_400_000)
      await w.db.transaction((tx) =>
        tx.query(`INSERT INTO wallet_budget(owner,day,reserved,spent) VALUES ($1,$2,0,$3)`, [
          sender.identity.address.toLowerCase(),
          day,
          '5000',
        ]),
      )

      const refusedRes = await sender.browser.fetch('/api/transfers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': crypto.randomUUID(),
          'X-Expected-Wallet': sender.identity.address,
        },
        body: JSON.stringify({ amount: String(dollars), recipient }),
      })
      assert.equal(refusedRes.status, 422)
      const refusedBody = (await refusedRes.json()) as { error: string }
      assert.ok(refusedBody.error.startsWith(sponsorRefusal))

      const api = walletApi({ owner: sender.identity.address, deployment: manifest })
      const terms = payingFee({ kind: 'transfer', amount: String(dollars), recipient })
      const op = await api.create(terms, crypto.randomUUID())
      assert.equal(op.state, 'prepared')
      const instruction = { id: op.id, owner: sender.identity.address, terms }
      const checked = review(op.quote, instruction, manifest)
      let serializedSigned: Hex = '0x'
      let signedQuoteId = ''
      await signReviewed(
        checked.key,
        async () => (await api.get(op.id, terms)).quote,
        instruction,
        manifest,
        sender.identity,
        async (raw, quoteId) => {
          serializedSigned = raw
          signedQuoteId = quoteId
        },
      )

      await w.db.transaction((tx) =>
        tx.query(
          `INSERT INTO scan_cursors(chain_id,emitter,stream,block_number,block_hash)
           VALUES ($1,$2,'settlement',$3,$4) ON CONFLICT DO NOTHING`,
          [
            w.p.chainId,
            w.p.controller.toLowerCase(),
            String(w.p.startBlock),
            toHex(w.p.startBlock, { size: 32 }),
          ],
        ),
      )
      clockOffsetMs += 600_000
      await w.svc.tasks.expireUnsigned()
      const {
        rows: [storedRow],
      } = await w.db.transaction((tx) =>
        tx.query<{ state: string }>(`SELECT state FROM operations WHERE id=$1`, [op.id]),
      )
      assert.equal(storedRow?.state, 'prepared', 'Wallet-paid review must not expire early in DB')

      await w.rpc.network.send(serializedSigned, async () => false)
      assert.equal(w.rpc.history.length, 1)
      assert.equal(await w.svc.scanOnce(), true)

      await api.signature(op.id, serializedSigned, signedQuoteId)
      await w.db.transaction((tx) => w.svc.writer.reconcile(tx, w.rpc.history[0]!))
      const finalized = await api.get(op.id, terms)
      assert.equal(finalized.state, 'finalized')
    }),
    { seed: 0xf201, numRuns: 2 },
  )
})

test('TLA-02: strangers() paginates past 32 debits and closed fenced ops do not lock out ownedLimit', async (t) => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 34, max: 45 }),
      fc.integer({ min: 16, max: 18 }),
      async (strangerCount, fencedCount) => {
        const w = await setupWorld(t)
        w.rpc.control.advance(3n)
        const owner = addr(77)
        const opId = crypto.randomUUID()
        const attemptId = crypto.randomUUID()
        const txHash = toHex(999n, { size: 32 })
        const validAfter = 100
        const validBefore = 200
        const ceiling = feeUnits(5_000n)
        const day = 1

        await w.db.transaction(async (tx) => {
          await tx.query(
            `INSERT INTO scan_cursors(chain_id,emitter,stream,block_number,block_hash)
             VALUES ($1,$2,'settlement',10,$3)`,
            [w.p.chainId, w.p.controller.toLowerCase(), toHex(10n, { size: 32 })],
          )
          const route = {
            requestedAddress: addr(78).toLowerCase(),
            resolvedReceiver: addr(78).toLowerCase(),
            blockHash: toHex(8n, { size: 32 }),
            expectedDisposition: 'delivered',
          }
          await tx.query(
            `INSERT INTO operations(id,owner,kind,request_key,chain_id,token,controller,recipient,
               units,reference,state,intent,reviewed_route,expires_at,created_at)
             VALUES ($1,$2,'transfer',$3,$4,$5,$6,$7,1000000,$8,'unknown',$9,$10,
               to_timestamp($11),now())`,
            [
              opId,
              owner.toLowerCase(),
              crypto.randomUUID(),
              w.p.chainId,
              w.p.token.toLowerCase(),
              w.p.controller.toLowerCase(),
              addr(78).toLowerCase(),
              toHex(1n, { size: 32 }),
              JSON.stringify({
                validAfter,
                validBefore,
                feePayer: w.p.sponsor.toLowerCase(),
                reviewedRoute: route,
              }),
              JSON.stringify(route),
              validBefore,
            ],
          )
          await tx.query(
            `INSERT INTO sponsored_reviews(operation_id,quote_id,generation,format_version,digest,
               route_height,route_hash,receiver,authorized,blocked_reason)
             VALUES ($1,$2,1,1,$3,8,$4,$5,true,0)`,
            [
              opId,
              crypto.randomUUID(),
              toHex(2n, { size: 32 }),
              toHex(8n, { size: 32 }),
              addr(78).toLowerCase(),
            ],
          )
          await tx.query(
            `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,
               nonce,signed_bytes,network_hash,state,expires_at,next_run_at)
             VALUES ($1,$2,$3,$4,$5,0,decode('7600','hex'),$6,'stalled',to_timestamp($7),now())`,
            [
              attemptId,
              opId,
              w.p.chainId,
              owner.toLowerCase(),
              String(w.p.nonceKey),
              txHash,
              validBefore,
            ],
          )
          await tx.query(
            `INSERT INTO sponsored_attempts(attempt_id,operation_id,generation,payer,fee_token,
               ceiling,budget_day) VALUES ($1,$2,1,$3,$4,$5,$6)`,
            [
              attemptId,
              opId,
              w.p.sponsor.toLowerCase(),
              w.p.token.toLowerCase(),
              String(ceiling),
              day,
            ],
          )
          await tx.query(
            `INSERT INTO sponsor_budget(payer,token,reserved,settled_block) VALUES ($1,$2,$3,0)`,
            [w.p.sponsor.toLowerCase(), w.p.token.toLowerCase(), String(ceiling)],
          )
          await tx.query(
            `INSERT INTO wallet_budget(owner,day,reserved,spent) VALUES ($1,$2,$3,0)`,
            [owner.toLowerCase(), day, String(ceiling)],
          )

          for (let i = 0; i < strangerCount; i++) {
            const h = toHex(10_000n + BigInt(i), { size: 32 })
            await tx.query(
              `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,
                 block_hash,event_type,fields) VALUES ($1,$2,$3,0,9,$4,'fee',$5)`,
              [
                w.p.chainId,
                w.p.token.toLowerCase(),
                h,
                toHex(9n, { size: 32 }),
                JSON.stringify({
                  from: w.p.sponsor.toLowerCase(),
                  to: Addresses.feeManager.toLowerCase(),
                  amount: '10',
                }),
              ],
            )
          }
        })

        const strangerReceipt = (hash: Hex): Receipt =>
          ({
            transactionHash: hash,
            blockNumber: 9n,
            blockHash: toHex(9n, { size: 32 }),
            transactionIndex: 0,
            status: 'success',
            from: addr(88),
            feeToken: w.p.token,
            feePayer: w.p.sponsor,
            logs: [],
          }) as unknown as Receipt
        const source = {
          chainId: async () => w.p.chainId,
          head: async () => 10n,
          blockHash: async (n: bigint) => toHex(n, { size: 32 }),
          receipt: async (hash: Hex) => strangerReceipt(hash),
        }
        const history = {
          block: async (n: bigint) => ({
            number: n,
            hash: toHex(n, { size: 32 }),
            parentHash: n > 0n ? toHex(n - 1n, { size: 32 }) : zeroHash,
            timestamp:
              n < 8n
                ? BigInt(validAfter) - (8n - n)
                : n === 8n
                  ? BigInt(validAfter)
                  : n >= 10n
                    ? BigInt(validBefore + 10)
                    : BigInt(validAfter + 5),
            transactions: [] as Hex[],
          }),
          nonce: async (_sender: Address, _key: bigint, block: bigint) => (block <= 8n ? 0n : 1n),
          count: async () => 0,
          transaction: async () => zeroHash,
        }
        await retirementPage(w.db, w.p, source, history, {
          operationId: opId,
          generation: 1,
          kind: 'transfer',
          chainId: w.p.chainId,
          sender: owner,
          payer: w.p.sponsor,
          feeToken: w.p.token,
          nonceKey: w.p.nonceKey,
          nonce: 0,
          ceiling,
          validBefore,
          hash: txHash,
          bytes: '0x7600',
        })

        const {
          rows: [budget],
        } = await w.db.transaction((tx) =>
          tx.query<{ reserved: string }>(
            `SELECT reserved::text FROM sponsor_budget WHERE payer=$1 AND token=$2`,
            [w.p.sponsor.toLowerCase(), w.p.token.toLowerCase()],
          ),
        )
        assert.equal(budget?.reserved, '0')

        const lockedOwner = addr(81)
        await w.db.transaction(async (tx) => {
          for (let i = 0; i < fencedCount; i++) {
            const id = crypto.randomUUID()
            const aId = crypto.randomUUID()
            const lockRoute = {
              requestedAddress: addr(82).toLowerCase(),
              resolvedReceiver: addr(82).toLowerCase(),
              blockHash: toHex(8n, { size: 32 }),
              expectedDisposition: 'delivered',
            }
            await tx.query(
              `INSERT INTO operations(id,owner,kind,request_key,chain_id,token,controller,
                 recipient,units,reference,state,intent,reviewed_route,expires_at,created_at)
               VALUES ($1,$2,'transfer',$3,$4,$5,$6,$7,1000000,$8,'unknown',$9,$10,now(),now())`,
              [
                id,
                lockedOwner.toLowerCase(),
                crypto.randomUUID(),
                w.p.chainId,
                w.p.token.toLowerCase(),
                w.p.controller.toLowerCase(),
                addr(82).toLowerCase(),
                toHex(BigInt(100 + i), { size: 32 }),
                JSON.stringify({ reviewedRoute: lockRoute }),
                JSON.stringify(lockRoute),
              ],
            )
            await tx.query(
              `INSERT INTO sponsored_reviews(operation_id,quote_id,generation,format_version,
                 digest,route_height,route_hash,receiver,authorized,blocked_reason)
               VALUES ($1,$2,1,1,$3,8,$4,$5,true,0)`,
              [
                id,
                crypto.randomUUID(),
                toHex(BigInt(300 + i), { size: 32 }),
                toHex(8n, { size: 32 }),
                addr(82).toLowerCase(),
              ],
            )
            await tx.query(
              `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,
                 nonce,signed_bytes,network_hash,state,expires_at,closed_at,next_run_at)
               VALUES ($1,$2,$3,$4,$5,$6,decode('7600','hex'),$7,'expired',now(),now(),now())`,
              [
                aId,
                id,
                w.p.chainId,
                lockedOwner.toLowerCase(),
                String(w.p.nonceKey),
                i,
                toHex(BigInt(200 + i), { size: 32 }),
              ],
            )
            await tx.query(
              `INSERT INTO sponsored_attempts(attempt_id,operation_id,generation,payer,fee_token,
                 ceiling,budget_day) VALUES ($1,$2,1,$3,$4,$5,1)`,
              [aId, id, w.p.sponsor.toLowerCase(), w.p.token.toLowerCase(), String(ceiling)],
            )
            await tx.query(`INSERT INTO retirement_conflicts VALUES ($1,10,$2,'nonce')`, [
              aId,
              toHex(10n, { size: 32 }),
            ])
          }
        })

        const dep = await w.svc.ops.create(lockedOwner, 'deposit', crypto.randomUUID(), {
          amount: '1',
          alias: 'fake:checking',
        })
        assert.equal(dep.state, 'funded')
      },
    ),
    { seed: 0x71a2, numRuns: 2 },
  )
})

test('F5 + F6: prepared previews decoupled from pendingLimit, registration rate limit, no RPC in DB tx', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 2 }), async (regMax) => {
      const { db, close } = await testDatabase()
      t.after(close)
      const p = makeDeployment(generatePrivateKey(), generatePrivateKey())

      let txDepth = 0
      const trackedDb: Database = {
        async transaction<T>(fn: (tx: Parameters<Parameters<Database['transaction']>[0]>[0]) => Promise<T>) {
          txDepth++
          try {
            return await db.transaction(fn)
          } finally {
            txDepth--
          }
        },
      }

      let routeTxDepth = -1
      let prepareTxDepth = -1
      const ops = createOperations({
        ...p,
        db: trackedDb,
        sponsorWallet: p.sponsor,
        runtime: system,
        reviewRoute: async ({ requestedAddress }) => {
          routeTxDepth = txDepth
          return {
            requestedAddress,
            resolvedReceiver: requestedAddress,
            blockHash: zeroHash,
            expectedDisposition: 'delivered',
          }
        },
        relay: {
          prepare: async () => {
            prepareTxDepth = txDepth
            const nowSec = Math.floor(Date.now() / 1000)
            return {
              quoteId: crypto.randomUUID(),
              generation: 1,
              nonceKey: String(p.nonceKey),
              nonce: '0',
              gas: '100000',
              maxFeePerGas: '50000000',
              maxPriorityFeePerGas: '1',
              maxFeeUnits: '5',
              validAfter: nowSec,
              validBefore: nowSec + 120,
              feePayer: p.sponsor,
            }
          },
        },
      })

      const op = await ops.create(addr(60), 'transfer', crypto.randomUUID(), {
        amount: '1',
        recipient: addr(61),
      })
      assert.equal(op.state, 'prepared')
      assert.equal(routeTxDepth, 0, 'reviewRoute must run outside DB transaction')
      assert.equal(prepareTxDepth, 0, 'relay.prepare must run outside DB transaction')

      const previewRoute = {
        requestedAddress: addr(61).toLowerCase(),
        resolvedReceiver: addr(61).toLowerCase(),
        blockHash: zeroHash,
        expectedDisposition: 'delivered',
      }
      await db.transaction(async (tx) => {
        for (let i = 0; i < 255; i++) {
          await tx.query(
            `INSERT INTO operations(id,owner,kind,request_key,chain_id,token,controller,recipient,
               units,reference,state,intent,reviewed_route,expires_at,created_at)
             VALUES ($1,$2,'transfer',$3,$4,$5,$6,$7,1000000,$8,'prepared',$9,$10,
               now()+interval '5 min',now())`,
            [
              crypto.randomUUID(),
              addr(200 + i).toLowerCase(),
              crypto.randomUUID(),
              p.chainId,
              p.token.toLowerCase(),
              p.controller.toLowerCase(),
              addr(61).toLowerCase(),
              toHex(BigInt(500 + i), { size: 32 }),
              JSON.stringify({ reviewedRoute: previewRoute }),
              JSON.stringify(previewRoute),
            ],
          )
        }
      })

      await assert.rejects(
        ops.create(addr(900), 'transfer', crypto.randomUUID(), {
          amount: '1',
          recipient: addr(61),
        }),
        (e: unknown) =>
          e instanceof Error && 'status' in e && (e as { status: number }).status === 429,
      )
      const funded = await ops.create(addr(901), 'deposit', crypto.randomUUID(), {
        amount: '1',
        alias: 'fake:checking',
      })
      assert.equal(funded.state, 'funded', 'Unsigned previews must never starve deposits')

      const idAuth = createIdentity({
        db,
        origin,
        rpId: 'localhost',
        runtime: system,
        registrationLimit: { max: regMax, windowMs: 60_000 },
      })
      const fetchAuth = async (req: Request) => idAuth.routes.fetch(req)
      let activeAuth: Browser | undefined
      t.mock.method(globalThis, 'fetch', (path: string, init?: RequestInit) => {
        assert.ok(activeAuth, 'No active auth browser')
        return activeAuth.fetch(path, init)
      })
      t.after(() => activeAuth?.uninstall())

      let firstAddr = ''
      for (let i = 0; i < regMax; i++) {
        activeAuth = installBrowser(fetchAuth, sha(`rl-${regMax}-${i}`))
        const w = await openWallet('register')
        if (i === 0) firstAddr = w.address
      }

      activeAuth = installBrowser(fetchAuth, sha(`rl-${regMax}-over`))
      await assert.rejects(
        openWallet('register'),
        (e: unknown) =>
          e instanceof Error && 'status' in e && (e as { status: number }).status === 429,
      )

      activeAuth = installBrowser(fetchAuth, sha(`rl-${regMax}-0`))
      const reLogin = await openWallet('return')
      assert.equal(reLogin.address, firstAddr)
    }),
    { seed: 0xf506, numRuns: 2 },
  )
})

test('TLA-4: broadcastDue skips paused wallets without burning sponsor gas', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 100 }), async (nonce) => {
      const bytes = TxEnvelopeTempo.serialize(
        TxEnvelopeTempo.from({
          chainId: 42431,
          calls: [{ to: addr(11), value: 0n, data: '0x' }],
          feeToken: addr(11),
          nonce: BigInt(nonce),
          nonceKey: 2n,
          gas: 100_000n,
          maxFeePerGas: 50_000_000n,
          maxPriorityFeePerGas: 1n,
          validBefore: Math.floor(Date.now() / 1000) + 60,
        }),
      ) as Hex
      const attempt = {
        id: crypto.randomUUID(),
        operationId: crypto.randomUUID(),
        generation: 1,
        kind: 'transfer' as const,
        chainId: 42431,
        sender: addr(41),
        payer: addr(42),
        feeToken: addr(11),
        nonceKey: 2n,
        nonce,
        ceiling: feeUnits(5_000n),
        validBefore: Math.floor(Date.now() / 1000) + 60,
        hash: keccak256(bytes),
        bytes,
      }
      const lease: Lease = { token: 'lease-1', attempt, failures: 1 }
      let sendCalls = 0
      let finishedState = ''
      const store: WorkerStore = {
        due: async () => [attempt.id],
        claim: async () => lease,
        maySend: async () => true,
        finish: async (_l, outcome) => {
          finishedState = outcome.state
        },
      }
      const network: Network = {
        chainId: 42431,
        lookup: async () => 'absent',
        send: async () => {
          sendCalls++
          return attempt.hash
        },
      }

      await broadcastDue({
        store,
        network,
        finalized: async () => null,
        senderAuthorized: async () => false,
      })
      assert.equal(sendCalls, 0, 'Paused wallet must never be broadcast on sponsor gas')
      assert.equal(finishedState, 'unknown')
    }),
    { seed: 0x71a4, numRuns: 4 },
  )
})

test('TS-03 + TS-04: bounded holderTotal & routedHead, redacted error classes in lifecycle/AMM/feed', async (t) => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('ECONNREFUSED', 'ETIMEDOUT'), async (netCode) => {
      const { db, close } = await testDatabase()
      t.after(close)
      await migrateService(db, system.files)
      const p = makeDeployment(generatePrivateKey(), generatePrivateKey())
      const deployment = {
        ...p,
        treasury: addr(90),
        explorerBase: 'https://explorer.invalid',
        validatorToken: p.feeToken,
      }

      let mono = 0
      const advancingClock = { now: () => 1_700_000_000_000, monotonic: () => (mono += 40_000) }
      await db.transaction(async (tx) => {
        await tx.query(`INSERT INTO scan_cursors VALUES ($1,$2,'settlement',10,$3)`, [
          p.chainId,
          p.controller.toLowerCase(),
          toHex(10n, { size: 32 }),
        ])
        for (let i = 0; i < 120; i++) {
          await tx.query(
            `INSERT INTO finalized_events(chain_id,emitter,tx_hash,log_index,block_number,
               block_hash,event_type,fields) VALUES ($1,$2,$3,$4,10,$5,'transfer',$6)`,
            [
              p.chainId,
              p.token.toLowerCase(),
              toHex(BigInt(i + 1), { size: 32 }),
              i,
              toHex(10n, { size: 32 }),
              JSON.stringify({
                from: addr(1).toLowerCase(),
                to: addr(500 + i).toLowerCase(),
                amount: '1000000',
              }),
            ],
          )
        }
      })
      const report = createReport(
        db,
        deployment,
        async (_d, pin, wallets) => ({
          blockHash: pin.hash,
          head: BigInt(pin.number),
          supply: tokenUnits(120_000_000n),
          balances: new Map(wallets.map((w) => [w, tokenUnits(1_000_000n)])),
          poolId: zeroHash,
          lpShares: 0n,
          lpSupply: 0n,
        }),
        advancingClock,
      )
      const pin = { number: '10', hash: toHex(10n, { size: 32 }) }
      await assert.rejects(
        report.holderTotal(pin, { pagesMax: 1, clock: system.clock }),
        /page limit exceeded/i,
      )
      await assert.rejects(
        report.holderTotal(pin, { deadlineMs: 1, clock: advancingClock }),
        /deadline exceeded/i,
      )

      let routeCalls = 0
      const stalledRuntime = {
        ...system,
        clock: { now: () => 1_700_000_000_000, monotonic: () => 0 },
        scheduler: { ...system.scheduler, sleep: async () => {} },
        env: {},
      }
      const rotatingClient = {
        getChainId: async () => 42431,
        getBlock: async () => {
          routeCalls++
          return {
            number: 45_257_800n,
            hash: toHex(45_257_800n, { size: 32 }),
            timestamp: 1_700_000_000n,
            baseFeePerGas: 10n,
            miner: addr(0),
          }
        },
        readContract: async () => addr(0),
      } as unknown as Client
      await assert.rejects(
        checkChain(
          stalledRuntime,
          rotatingClient,
          {
            c: {
              chainId: 42431,
              deployer: addr(1),
              issuer: p.issuer,
              treasury: addr(90),
              sponsor: p.sponsor,
              feeToken: p.feeToken,
            },
            web: { token: p.token, controller: p.controller },
            block: 7n,
            start: 7n,
            blockHash: toHex(7n, { size: 32 }),
          } as unknown as Parameters<typeof checkChain>[2],
        ),
      )
      assert.equal(routeCalls, 360)

      const events: unknown[] = []
      const diag = new Diagnostics((e) => {
        events.push(e)
      }, system)
      const observedFailures: { errorClass: string; failures: number }[] = []
      const ctrl = new AbortController()
      const sup = supervisedService(
        async () => new Response('ok'),
        [
          async () => {
            ctrl.abort()
            const err = new Error(
              'postgres://user:topsecret@db.internal:5432/demousd',
            ) as NodeJS.ErrnoException
            err.code = netCode
            throw err
          },
        ],
        async () => {},
        ctrl.signal,
        {
          runtime: system,
          diagnostics: diag,
          stages: ['worker_scan'],
          onWorkerFailure: (e) =>
            observedFailures.push({ errorClass: e.errorClass, failures: e.failures }),
        },
      )
      await sup.run()
      assert.equal(observedFailures.length, 1)
      assert.equal(observedFailures[0]?.errorClass, 'timeout')
      assert.equal(sup.workerFailures()[0]?.lastError, 'timeout')
      assert.ok(!JSON.stringify(events).includes('topsecret'))

      const ammClient = { chain: { id: 42431, testnet: true } } as unknown as Client
      const amm = runtimeOperations(
        { clock: system.clock, files: system.files, env: { FEE_AMM_HOME: '/tmp/nonexistent-amm' } },
        ammClient,
        () => {
          const err = new Error('ENOENT secret-path') as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        },
        diag,
      )
      assert.ok(amm)
      assert.equal(amm.degradedCause, 'io')
      assert.equal(amm.latest(), null)

      let tickFn: (() => void) | undefined
      const feed = changeFeed(
        {
          every: (_ms, fn) => {
            tickFn = fn
            return { cancel: () => {} }
          },
        },
        async () => {
          const err = new Error('secret-token-xyz') as NodeJS.ErrnoException
          err.code = netCode
          throw err
        },
        100,
        { diagnostics: diag, listenersMax: 2 },
      )
      const unsub1 = feed.subscribe(() => {})
      const unsub2 = feed.subscribe(() => {})
      assert.throws(() => feed.subscribe(() => {}), /listener limit reached/i)
      tickFn?.()
      await new Promise((r) => setTimeout(r, 10))
      const st = feed.status()
      assert.equal(st.failures, 1)
      assert.equal(st.lastFailure, 'timeout')
      unsub1()
      unsub2()
      assert.ok(!JSON.stringify(events).includes('secret-token-xyz'))
    }),
    { seed: 0x7504, numRuns: 2 },
  )
})
