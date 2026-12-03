// The sponsored signing handoff through the whole simulated service (sim/service.ts), migrated from
// server/relay/browser.database.test.ts and server/relay/history.database.test.ts
// (S8). The browser runs the real wallet code: it registers a passkey, deposits
// and waits for its mint, then reviews and signs a transfer and a redemption with the browser SDK.
// Before handing over the honest bytes, an adversary in the same browser hands over validly signed
// changes of the reviewed transaction and a stale quote revision; then the persistence tail of the
// relay (persistSponsored) is judged on the live ledger with generated attempts and clocks, each
// case in a transaction it rolls back. Last, a legacy signed operation (an unversioned intent with
// an incompatible reference, as an earlier release stored it) is resolved by its stored hash,
// owner-scoped, without another signature. Every choice is drawn from the seed.
//
// Properties (`violations`):
//   - a changed handoff (409) or a stale revision (412) is refused and leaves the operation prepared,
//     with no attempt, no budget reservation and its intent unchanged;
//   - persistSponsored stores an attempt only for exactly the locked intent's co-signed bytes,
//     only inside [validAfter, validBefore) of the database clock it is given, and only once;
//   - the honest handoff binds once: the same binding for every retry, whatever bytes it carries;
//     the stored attempt holds the co-signed bytes, their hash and the quote's lane and nonce, and
//     the operation's intent is unchanged and no longer quotable;
//   - a legacy binding answers with its stored hash and revision for its owner only, for every
//     retry, refuses a stale revision, and changes nothing.
import { isDeepStrictEqual as same } from 'node:util'
import { Hash, P256, Secp256k1 } from 'ox'
import { SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Account } from 'viem/tempo'
import type { Sql } from '../../../db/index.ts'
import { sponsorLimits, sponsorPolicy } from '../../../server/main/config.ts'
import { lockPrepared } from '../../../server/payments/operations.ts'
import type { Intent } from '../../../server/payments/prepare.ts'
import { redemptionIntent } from '../../../server/redemption/intent.ts'
import { coSign, verifyHandoff } from '../../../server/relay/policy.ts'
import { review as relayReview, type Operation as Action } from '../../../server/relay/prepare.ts'
import { signedAttempt, type Attempt } from '../../../server/submission/outbox.ts'
import { persistSponsored } from '../../../server/submission/persist.ts'
import { deployment as webDeployment } from '../../../web/deployment.ts'
import { HttpError, request } from '../../../web/http.ts'
import { payments as walletApi } from '../../../web/payments/api.ts'
import { review, signReviewed, type Review } from '../../../web/payments/review.ts'
import type { Terms } from '../../../web/payments/terms.ts'
import { openWallet } from '../../../web/wallet/session.ts'
import { keys } from '../../chain/workload.ts'
import { EventLog } from '../../log.ts'
import type { Random } from '../../random.ts'
import { dollars, env, origin, p, runService, uuid, type JourneyWorld } from '../../service.ts'
import type { Cluster } from '../../storage.ts'
import { feeUnits, tokenUnits } from '../../../shared/units.ts'

// MUTANTS of the handoff's storage, for showing that the properties fail. Nothing here reaches
// the app: each rewrites the service's own SQL as the simulated storage sends it, as
// sim/workload/mutants.ts does, so the service code runs unmodified.
const persistWindow = 'AND $5::timestamptz >= $6 AND $5::timestamptz < expires_at'
const persistState = "AND state='prepared' AND intent=$3::jsonb"
const ownerRead = 'WHERE o.owner=$1 AND o.id=$2'
const attemptValues = `nonce,
    signed_bytes,network_hash,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`

export const handoffMutants = {
  /** persistSponsored stores an attempt whatever the clock it is given. */
  'persist-any-time': (sql: string) =>
    sql.replace(persistWindow, 'AND $5::timestamptz IS NOT NULL AND $6::timestamptz IS NOT NULL'),
  /** persistSponsored stores an attempt for an operation that is no longer prepared. */
  'persist-any-state': (sql: string) => sql.replace(persistState, 'AND intent=$3::jsonb'),
  /** Owner-scoped reads of one operation (status and historical bindings) ignore the owner. */
  'any-owner': (sql: string) => sql.replace(ownerRead, 'WHERE (o.owner=$1 OR true) AND o.id=$2'),
  /** The stored attempt records the nonce after the one its bytes carry. */
  'attempt-nonce-shifted': (sql: string) =>
    sql.replace(attemptValues, attemptValues.replace('$6,$7', '$6::numeric+1,$7')),
} as const
export type HandoffMutant = keyof typeof handoffMutants
export const handoffMutantNames = Object.keys(handoffMutants) as HandoffMutant[]

export interface HandoffRun {
  seed: bigint
  hash: string
  statements: number
  virtualMs: number
  /** Handoffs and persist cases judged, and how many the service refused. */
  counts: { changed: number; persisted: number; accepted: number; legacy: number }
  violations: string[]
}

export interface HandoffOptions {
  log?: EventLog
  database?: string
  mutant?: HandoffMutant
}

const redeemAbi = parseAbi(['function redeem(bytes32,uint256)'])
const policy = sponsorPolicy(p, origin, sponsorLimits(env))
const pins = {
  chainId: p.chainId,
  token: p.token,
  controller: p.controller,
  sponsorWallet: p.sponsor,
}
const sponsor = privateKeyToAccount(keys.sponsor)

/** Thrown to roll back a transaction the journey only judged. */
class Judged extends Error {}

type Tx = Review['tx']

/** A validly re-signed change to one reviewed field, drawn from `r`. */
function changed(tx: Tx, r: Random, kind: 'transfer' | 'redemption'): [string, Tx] {
  const big = (bits: number) => BigInt(toHex(r.bytes(bits / 8)))
  const address = () => toHex(r.bytes(20)) as Address
  const calls = tx.calls!
  const choices: [string, () => Partial<Tx>][] = [
    ['nonce', () => ({ nonce: (tx.nonce ?? 0) + 1 + r.int(1000) })],
    ['nonceKey', () => ({ nonceKey: (tx.nonceKey as bigint) + 1n + big(32) })],
    ['validBefore', () => ({ validBefore: tx.validBefore! - 1 - r.int(60) })],
    ['validAfter', () => ({ validAfter: tx.validAfter! - 1 - r.int(60) })],
    ['gas', () => ({ gas: tx.gas! - 1n - BigInt(r.int(1000)) })],
    ['maxFeePerGas', () => ({ maxFeePerGas: tx.maxFeePerGas! + 1n + big(16) })],
    ['dropped call', () => ({ calls: calls.slice(0, -1) })],
    ['repeated call', () => ({ calls: [...calls, calls.at(-1)!] })],
    ['call target', () => ({ calls: [{ ...calls[0]!, to: address() }, ...calls.slice(1)] })],
  ]

  if (kind === 'transfer')
    choices.push([
      'transfer recipient',
      () => ({
        calls: [
          {
            ...calls[0]!,
            data: encodeFunctionData({
              abi: erc20Abi,
              functionName: 'transfer',
              args: [address(), 1n + big(32)],
            }),
          },
        ],
      }),
    ])
  else
    choices.push(
      ['swapped calls', () => ({ calls: [calls[1]!, calls[0]!] })],
      [
        'unlimited approval',
        () => ({
          calls: [
            {
              ...calls[0]!,
              data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'approve',
                args: [p.controller, (1n << 256n) - 1n],
              }),
            },
            calls[1]!,
          ],
        }),
      ],
      [
        'redeemed reference',
        () => ({
          calls: [
            calls[0]!,
            {
              ...calls[1]!,
              data: encodeFunctionData({
                abi: redeemAbi,
                functionName: 'redeem',
                args: [toHex(r.bytes(32)), 1n + big(32)],
              }),
            },
          ],
        }),
      ],
    )

  const [name, patch] = r.pick(choices)
  return [name, { ...tx, ...patch() } as Tx]
}

/** DER ECDSA-Sig-Value, as an authenticator returns it. */
function der(rs: { r: bigint; s: bigint }) {
  const integer = (n: bigint) => {
    let bytes = Buffer.from(n.toString(16).padStart(64, '0'), 'hex')

    while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) bytes = bytes.subarray(1)

    if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes])

    return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
  }
  const body = Buffer.concat([integer(rs.r), integer(rs.s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

/** SHA-256 through ox (pure, no WebCrypto): the authenticator's own digest. */
const sha = (b: Uint8Array) => Buffer.from(Hash.sha256(b, { as: 'Bytes' }))

/**
 * A second wallet's session from a software passkey (an RFC 6979 key drawn from the seed), as a
 * raw client: what an adversary with an account of its own sends.
 */
async function intruder(world: JourneyWorld, r: Random) {
  let d: bigint
  const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

  do d = BigInt(toHex(r.bytes(32)))
  while (d === 0n || d >= order)

  const privateKey = toHex(d, { size: 32 })
  const point = P256.getPublicKey({ privateKey })
  const coordinate = (v: unknown) =>
    BigInt(v as Hex)
      .toString(16)
      .padStart(64, '0')
  const publicKey = `0x${coordinate(point.x)}${coordinate(point.y)}`
  const id = Buffer.from(r.bytes(32)).toString('base64url')
  const post = (path: string, body: unknown) =>
    world.send(
      new Request(new URL(path, origin), {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
  const { challenge } = (await (await post('/api/identity/challenge', {})).json()) as {
    challenge: string
  }
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
  )
  const authenticatorData = Buffer.concat([
    sha(Buffer.from('localhost')),
    Buffer.from([5, 0, 0, 0, 0]),
  ])
  const signature = P256.sign({
    payload: Buffer.concat([authenticatorData, sha(clientDataJSON)]),
    privateKey,
    hash: true,
  })
  const res = await post('/api/identity/session', {
    challenge,
    publicKey,
    assertion: {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: der({ r: BigInt(signature.r), s: BigInt(signature.s) }).toString('base64url'),
      },
    },
  })

  if (res.status !== 200) throw new Error(`intruder sign-in answered ${res.status}`)

  const { wallet } = (await res.json()) as { wallet: Address }
  const cookie = res.headers.getSetCookie()[0]!.split(';')[0]!
  return {
    wallet,
    send: (path: string, body?: unknown) =>
      world.send(
        new Request(new URL(path, origin), {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            origin,
            cookie,
            'x-expected-wallet': wallet,
            ...(body !== undefined && { 'content-type': 'application/json' }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      ),
  }
}

export async function runHandoff(
  cluster: Cluster,
  seed: bigint,
  options: HandoffOptions = {},
): Promise<HandoffRun> {
  const violations: string[] = []
  const counts = { changed: 0, persisted: 0, accepted: 0, legacy: 0 }
  const fail = (what: string) => violations.push(what)
  const rewrite = options.mutant && handoffMutants[options.mutant]

  async function journey(world: JourneyWorld) {
    const { sim, db } = world
    const r = sim.random.workload.fork('handoff')
    const now = () => new Date(Date.now())
    await world.until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )
    const wallet = await openWallet('register')
    const owner = wallet.address.toLowerCase() as Address
    const manifest = webDeployment(await request('/api/deployment'))
    const api = walletApi({ owner: wallet.address, deployment: manifest })
    const signer = Account.fromWebAuthnP256(wallet, { rpId: wallet.rpId })
    const depositCents = 2_000 + r.int(8_001)
    const deposit = await api.create(
      { kind: 'deposit', amount: dollars(depositCents), alias: 'fake:checking' },
      world.key(),
    )
    await world.until('deposit finality', async () =>
      (await api.get(deposit.id)).receipt ? true : undefined,
    )
    await world.until('wallet balance', async () =>
      (await api.snapshot()).finalized?.units === BigInt(depositCents) * 10_000n ? true : undefined,
    )
    world.mark('funded')

    /** What a refused handoff must leave as it was. */
    const ledger = async (id: string) =>
      (
        await db.transaction((tx) =>
          tx.query(
            `SELECT o.state,o.intent::text,o.reference,
            (SELECT count(*)::int FROM signed_attempts a WHERE a.operation_id=o.id) AS attempts,
            (SELECT coalesce(sum(reserved),0)::text FROM wallet_budget) AS wallets,
            (SELECT coalesce(sum(reserved),0)::text FROM sponsor_budget) AS sponsor
            FROM operations o WHERE o.id=$1`,
            [id],
          ),
        )
      ).rows[0]

    for (const kind of ['transfer', 'redemption'] as const) {
      const cents = 1 + r.int(Math.floor(depositCents / 4))
      const terms: Terms =
        kind === 'transfer'
          ? { kind, amount: dollars(cents), recipient: getAddress(toHex(r.bytes(20))) }
          : { kind, amount: dollars(cents), alias: 'fake:savings' }
      const op = await api.create(terms, world.key())
      const instruction = { id: op.id, owner: wallet.address, terms }
      const before = await ledger(op.id)
      let reviewed: Tx | undefined

      async function submit(raw: Hex, quoteId: string) {
        const path = `/api/operations/${op.id}/signature` as const
        const refused = async (what: string, body: Record<string, unknown>, code = 409) => {
          try {
            await request(path, { wallet: wallet.address, body })
            fail(`${kind}: ${what} was accepted`)
          } catch (error) {
            if (!(error instanceof HttpError) || error.status !== code)
              fail(`${kind}: ${what} answered ${String(error)}`)
          }

          if (!same(await ledger(op.id), before)) fail(`${kind}: ${what} changed the ledger`)
        }

        // Validly signed changes of the reviewed transaction, then a stale quote revision.
        const tries = 3 + r.int(4)

        for (let i = 0; i < tries; i++) {
          const [name, tx] = changed(reviewed!, r, kind)
          counts.changed++
          await refused(`a changed ${name}`, {
            signedTransaction: await signer.signTransaction(tx),
            quoteId,
          })
        }

        await refused(
          'a stale quote revision',
          {
            signedTransaction: raw,
            quoteId: uuid(r),
          },
          412,
        )

        // The relay's persistence tail on the live ledger, each case rolled back.
        await persistence(op.id, raw, quoteId)

        const bound = await request(path, {
          wallet: wallet.address,
          body: { signedTransaction: raw, quoteId },
        })
        const retries = [raw, await signer.signTransaction(changed(reviewed!, r, kind)[1])]

        for (const signedTransaction of retries) {
          const again = await request(path, {
            wallet: wallet.address,
            body: { signedTransaction, quoteId },
          })

          if (!same(again, bound)) fail(`${kind}: a retry answered ${JSON.stringify(again)}`)
        }

        const stored = (
          await db.transaction((tx) =>
            tx.query(
              `SELECT encode(a.signed_bytes,'hex') AS bytes,a.network_hash AS hash,
              a.nonce_key::text,a.nonce::text,o.intent FROM signed_attempts a
              JOIN operations o ON o.id=a.operation_id WHERE a.operation_id=$1`,
              [op.id],
            ),
          )
        ).rows

        if (stored.length !== 1) {
          fail(`${kind}: ${stored.length} attempts stored`)
          return
        }

        const a = stored[0]!
        const bytes = `0x${a.bytes}` as Hex
        const intent = a.intent as Intent
        const final = TxEnvelopeTempo.deserialize(bytes as `0x76${string}`)
        const binding = bound as { hash: string; operationId: string }

        if (keccak256(bytes) !== a.hash || a.hash !== binding.hash || binding.operationId !== op.id)
          fail(`${kind}: the binding does not name the stored bytes`)

        if (a.nonce_key !== intent.nonceKey || a.nonce !== intent.nonce)
          fail(
            `${kind}: stored lane ${a.nonce_key}/${a.nonce}, quoted ${intent.nonceKey}/${intent.nonce}`,
          )

        if (
          !same(
            final.calls.map((c) => [c.to?.toLowerCase(), c.data]),
            intent.calls.map((c) => [c.to.toLowerCase(), c.data]),
          ) ||
          final.feeToken?.toLowerCase() !== p.token.toLowerCase() ||
          final.from?.toLowerCase() !== owner ||
          !SignatureEnvelope.verify(
            { type: 'secp256k1', signature: final.feePayerSignature! },
            {
              address: sponsor.address,
              payload: TxEnvelopeTempo.getFeePayerSignPayload(final, { sender: owner }),
            },
          )
        )
          fail(`${kind}: the stored bytes are not the co-signed reviewed action`)
      }

      /** persistSponsored's refusals and window, judged on the live ledger and rolled back. */
      async function persistence(id: string, raw: Hex, quoteId: string) {
        const locked = (tx: Sql) => lockPrepared(tx, owner, id, now, pins, quoteId)
        let honest: { intent: Intent; attempt: Attempt } | undefined
        await db
          .transaction(async (tx) => {
            const intent = await locked(tx)
            const route = (
              await tx.query(
                `SELECT route_hash,route_height::text,receiver,authorized,blocked_reason
                FROM sponsored_reviews WHERE operation_id=$1 AND quote_id=$2`,
                [id, quoteId],
              )
            ).rows[0]!
            const action: Action =
              intent.kind === 'redemption'
                ? redemptionIntent(intent, intent.generation, policy)
                : {
                    id,
                    kind: 'transfer',
                    generation: intent.generation,
                    recipient: intent.recipient,
                    owner,
                    units: tokenUnits(BigInt(intent.units)),
                  }
            const rv = relayReview(
              policy,
              action,
              {
                routing: {
                  blockHash: route.route_hash,
                  blockNumber: BigInt(route.route_height),
                  receiver: route.receiver,
                  authorized: route.authorized,
                  blockedReason: route.blocked_reason,
                },
                observedAt: intent.validAfter,
                nonce: Number(intent.nonce),
                gas: BigInt(intent.gas),
                maxFeePerGas: BigInt(intent.maxFeePerGas),
                maxPriorityFeePerGas: BigInt(intent.maxPriorityFeePerGas),
              },
              Math.floor(Date.now() / 1000),
            )
            const bytes = await coSign(sponsor, rv, await verifyHandoff(raw, rv, policy), policy)
            // Another quote revision never locks the operation.
            await tx.query('SAVEPOINT stale')
            await lockPrepared(tx, owner, id, now, pins, uuid(r)).then(
              () => fail(`${kind}: a stale quote revision locked the operation`),
              (error: unknown) => {
                if (!/Stale quote revision/.test((error as Error).message))
                  fail(`${kind}: a stale revision refused with ${(error as Error).message}`)
              },
            )
            await tx.query('ROLLBACK TO SAVEPOINT stale')
            honest = {
              intent,
              attempt: signedAttempt({
                operationId: id,
                generation: intent.generation,
                kind: intent.kind as 'transfer' | 'redemption',
                chainId: p.chainId,
                nonce: Number(intent.nonce),
                nonceKey: BigInt(intent.nonceKey),
                validBefore: intent.validBefore,
                sender: owner,
                payer: sponsor.address,
                feeToken: p.token,
                ceiling: rv.ceiling,
                bytes,
              }),
            }
            throw new Judged()
          })
          .catch((error: unknown) => {
            if (!(error instanceof Judged)) throw error
          })
        const { intent, attempt } = honest!
        const assertion = SignatureEnvelope.serialize(
          TxEnvelopeTempo.deserialize(attempt.bytes as `0x76${string}`).signature!,
        ).slice(2)
        const start = attempt.bytes.slice(2).indexOf(assertion) / 2
        const sender = { from: start, to: start + assertion.length / 2 }
        const opens = intent.validAfter * 1000
        const closes = intent.validBefore * 1000
        // Every round judges each kind of changed attempt once, at a drawn clock, and the honest
        // attempt at each edge of its window and at drawn clocks near or inside it.
        const edges = [opens - 1, opens, closes - 1, closes]
        const cases = [
          ...Array.from({ length: 10 }, (_, change) => ({ change, edge: undefined })),
          ...edges.map((edge) => ({ change: -1, edge })),
          ...Array.from({ length: 1 + r.int(3) }, () => ({ change: -1, edge: undefined })),
        ]

        for (const { change, edge: exact } of cases) {
          // One flipped byte anywhere but the sender's assertion: persistSponsored takes that
          // assertion as verified by its caller (verifyHandoff, coSign) and never checks it again.
          const flipped = (() => {
            const b = Buffer.from(attempt.bytes.slice(2), 'hex')
            let at: number

            do at = r.int(b.length)
            while (at >= sender.from && at < sender.to)

            b[at]! ^= 1 + r.int(255)
            return toHex(b)
          })()
          const variant: Attempt =
            change === 0
              ? { ...attempt, generation: attempt.generation + 1 + r.int(5) }
              : change === 1
                ? { ...attempt, bytes: raw, hash: keccak256(raw) }
                : change === 2
                  ? { ...attempt, hash: toHex(r.bytes(32)) }
                  : change === 3
                    ? { ...attempt, bytes: flipped, hash: keccak256(flipped) }
                    : change === 4
                      ? { ...attempt, nonce: attempt.nonce + 1 + r.int(9) }
                      : change === 5
                        ? { ...attempt, ceiling: feeUnits(attempt.ceiling + 1n) }
                        : change === 6
                          ? { ...attempt, validBefore: attempt.validBefore + 1 + r.int(60) }
                          : change === 7
                            ? { ...attempt, payer: toHex(r.bytes(20)) as Address }
                            : change === 8
                              ? { ...attempt, nonceKey: attempt.nonceKey + 1n }
                              : change === 9
                                ? recosigned()
                                : attempt
          // The sponsor's signature over a transaction that differs from the locked intent in
          // one field: only rebuilding the envelope from the intent tells it apart.
          function recosigned(): Attempt {
            const final = TxEnvelopeTempo.deserialize(attempt.bytes as `0x76${string}`)
            const fields: Partial<typeof final>[] = [
              { gas: final.gas! + 1n + BigInt(r.int(1000)) },
              { maxPriorityFeePerGas: final.maxPriorityFeePerGas === 0n ? 1n : 0n },
              { validBefore: final.validBefore! + 1 + r.int(60) },
              { nonce: (final.nonce ?? 0n) + 1n + BigInt(r.int(9)) },
              // Every change is a real one: a repeated call, never a slice that keeps them all.
              { calls: [...final.calls, final.calls[0]!] },
            ]
            const tx = { ...final, ...r.pick(fields) }
            const feePayerSignature = Secp256k1.sign({
              payload: TxEnvelopeTempo.getFeePayerSignPayload(tx, { sender: owner }),
              privateKey: keys.sponsor,
            })
            const bytes = TxEnvelopeTempo.serialize({ ...tx, feePayerSignature })
            return { ...attempt, bytes, hash: keccak256(bytes) }
          }
          const at =
            exact ??
            (r.chance(0.5)
              ? r.pick(edges) + r.int(3) - 1
              : opens - 5_000 + r.int(closes - opens + 10_000))
          const inside = at >= opens && at < closes
          counts.persisted++
          await db
            .transaction(async (tx) => {
              const locked2 = await locked(tx)
              const attemptId = uuid(r)

              try {
                await persistSponsored(tx, locked2, variant, () => new Date(at), attemptId)
              } catch (error) {
                const message = (error as Error).message

                if (variant !== attempt && !/differs/.test(message))
                  fail(`${kind}: a changed attempt (${change}) refused with ${message}`)
                else if (variant === attempt && (inside || !/no longer signable/.test(message)))
                  fail(`${kind}: the honest attempt at ${at - opens} ms refused with ${message}`)

                throw new Judged()
              }

              if (variant !== attempt) fail(`${kind}: a changed attempt (${change}) was stored`)
              else if (!inside) fail(`${kind}: stored at ${at - opens} ms outside its window`)

              counts.accepted++
              const row = (
                await tx.query(
                  `SELECT encode(signed_bytes,'hex') AS bytes,network_hash AS hash,
                  nonce_key::text,nonce::text FROM signed_attempts WHERE id=$1`,
                  [attemptId],
                )
              ).rows[0]

              if (
                `0x${row?.bytes}` !== attempt.bytes ||
                row?.hash !== attempt.hash ||
                row?.nonce_key !== intent.nonceKey ||
                row?.nonce !== intent.nonce
              )
                fail(`${kind}: the persisted row is not the attempt`)

              // Only once.
              await persistSponsored(tx, locked2, attempt, () => new Date(at), uuid(r)).then(
                () => fail(`${kind}: the attempt was stored twice`),
                (error: unknown) => {
                  if (!/no longer signable/.test((error as Error).message))
                    fail(`${kind}: a second store refused with ${(error as Error).message}`)
                },
              )
              throw new Judged()
            })
            .catch((error: unknown) => {
              if (!(error instanceof Judged)) fail(`${kind}: persist case failed: ${String(error)}`)
            })
        }
      }

      await signReviewed(
        review(op.quote, instruction, manifest).key,
        async () => (await api.get(op.id)).quote,
        instruction,
        manifest,
        wallet,
        submit,
        async (tx) => {
          reviewed = tx
          return signer.signTransaction(tx)
        },
      )
      const after = await ledger(op.id)

      if (after?.intent !== before?.intent || after?.reference !== before?.reference)
        fail(`${kind}: signing changed the stored intent`)

      const seen = (await request(`/api/operations/${op.id}`, { wallet: wallet.address })) as {
        quote?: unknown
        state: string
      }

      if (seen.quote !== undefined || seen.state === 'prepared')
        fail(`${kind}: a signed operation is still quotable (${seen.state})`)

      world.mark(`${kind}-signed`)

      if (kind === 'transfer')
        await world.until('transfer finality', async () =>
          (await api.get(op.id)).receipt ? true : undefined,
        )
    }

    await legacy(world, wallet.address, r, fail, counts)
  }

  const database = options.database ?? (await cluster.create())

  try {
    const run = await runService(cluster, seed, {
      log: options.log ?? new EventLog(),
      database,
      limitMs: 1_200_000,
      journey,
      ...(rewrite && { rewrite }),
    })
    return {
      seed,
      hash: run.hash,
      statements: run.statements,
      virtualMs: run.virtualMs,
      counts,
      violations: [
        ...run.trips.map((t) => `the C2 guard tripped: ${t.what}`),
        ...run.errors,
        ...violations,
      ],
    }
  } finally {
    if (!options.database) await cluster.drop(database)
  }
}

/**
 * A legacy signed transfer of `owner`, stored as an earlier release did (an unversioned intent and
 * a reference in no current format), resolved through the signature route by its stored hash.
 */
async function legacy(
  world: JourneyWorld,
  owner: Address,
  r: Random,
  fail: (what: string) => void,
  counts: HandoffRun['counts'],
) {
  const { db } = world
  const id = uuid(r)
  const wallet = owner.toLowerCase()
  const recipient = toHex(r.bytes(20)) as Address
  const quoteId = uuid(r)
  const generation = 1 + r.int(9)
  const bytes = toHex(r.bytes(64 + r.int(64)))
  const hash = keccak256(bytes)
  const reviewedRoute = {
    requestedAddress: recipient,
    resolvedReceiver: recipient,
    blockHash: toHex(r.bytes(32)),
    expectedDisposition: 'delivered',
  }
  const intent = { quoteId, generation, nonce: String(r.int(1000)), reviewedRoute }
  const reference = keccak256(toHex(id))
  const created = Date.now() - 600_000
  await db.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO operations(id,owner,kind,request_key,chain_id,controller,token,reference,
      units,recipient,state,intent,expires_at,created_at,reviewed_route)
      VALUES ($1,$2,'transfer','prior',$3,$4,$5,$6,1000000,$7,'signed',$8,$9,$10,$11)`,
      [
        id,
        wallet,
        p.chainId,
        p.controller,
        p.token,
        reference,
        recipient.toLowerCase(),
        JSON.stringify(intent),
        new Date(created + 120_000),
        new Date(created),
        JSON.stringify(reviewedRoute),
      ],
    )
    await tx.query(
      `INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,
      signed_bytes,network_hash,expires_at) VALUES ($1,$2,$3,$4,9,$5,$6,$7,$8)`,
      [
        uuid(r),
        id,
        p.chainId,
        wallet,
        intent.nonce,
        Buffer.from(bytes.slice(2), 'hex'),
        hash,
        new Date(created + 120_000),
      ],
    )
  })
  const row = async () =>
    (
      await db.transaction((tx) =>
        tx.query(
          `SELECT o.state,o.intent::text,o.reference,
          (SELECT json_agg(json_build_object('bytes',encode(a.signed_bytes,'hex'),
            'hash',a.network_hash,'closed',a.closed_at) ORDER BY a.id) FROM signed_attempts a
            WHERE a.operation_id=o.id) AS attempts,
          (SELECT count(*)::int FROM sponsored_attempts s JOIN signed_attempts a
            ON a.id=s.attempt_id WHERE a.operation_id=o.id) AS sponsored
          FROM operations o WHERE o.id=$1`,
          [id],
        ),
      )
    ).rows[0]
  const before = await row()
  const path = `/api/operations/${id}/signature` as const
  const status = (error: unknown) => (error instanceof HttpError ? error.status : String(error))

  // It reads as it is, and a create under its key and terms names it.
  const read = await request(`/api/operations/${id}`, { wallet: owner })

  if ((read as { quote?: unknown }).quote !== undefined) fail('legacy: a legacy intent is quotable')

  const replay = await request('/api/transfers', {
    wallet: owner,
    key: 'prior',
    body: { amount: '1', recipient },
  }).catch((error: unknown) => fail(`legacy: a same-key create answered ${status(error)}`))

  if (replay && !same(replay, read)) fail(`legacy: a same-key create answered another operation`)

  // It is not open for signing, whatever revision is asked for.
  for (const revision of [quoteId, uuid(r)])
    await db
      .transaction(async (tx) => {
        await lockPrepared(tx, owner, id, () => new Date(Date.now()), pins, revision).then(
          () => fail('legacy: a legacy operation locked for signing'),
          (error: unknown) => {
            if (!/not open/.test((error as Error).message))
              fail(`legacy: locking refused with ${(error as Error).message}`)
          },
        )
        throw new Judged()
      })
      .catch((error: unknown) => {
        if (!(error instanceof Judged)) throw error
      })

  // Its binding answers by hash, for any bytes, every time; nothing is signed again.
  const expected = { operationId: id, generation, hash, status: 'queued' }

  for (let i = 0; i < 2 + r.int(3); i++) {
    counts.legacy++
    const signedTransaction = r.chance(0.5) ? '0x' : toHex(r.bytes(1 + r.int(200)))
    const bound = await request(path, {
      wallet: owner,
      body: { signedTransaction, quoteId },
    }).catch((error: unknown) => fail(`legacy: the binding answered ${status(error)}`))

    if (bound && !same(bound, expected))
      fail(`legacy: the binding answered ${JSON.stringify(bound)}`)
  }

  await request(path, { wallet: owner, body: { signedTransaction: '0x', quoteId: uuid(r) } }).then(
    () => fail('legacy: a stale revision was answered'),
    (error: unknown) => {
      if (status(error) !== 409) fail(`legacy: a stale revision answered ${status(error)}`)
    },
  )

  // Another wallet never learns of it.
  const other = await intruder(world, r)

  for (const [what, res] of [
    ['read', await other.send(`/api/operations/${id}`)],
    ['binding', await other.send(path, { signedTransaction: '0x', quoteId })],
  ] as const) {
    const text = await res.text()

    if (res.status !== 404 || text.includes(hash.slice(2)))
      fail(`legacy: another wallet's ${what} answered ${res.status}`)
  }

  if (!same(await row(), before)) fail('legacy: the ledger changed')
}
