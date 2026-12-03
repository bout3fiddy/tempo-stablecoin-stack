// The wallet history through HTTP, on the whole simulated service (sim/service.ts; S8).
// The browser is the real wallet code (web/): Alice registers a passkey,
// deposits, sends to Bob and deposits again, and reads her history as the app does
// (GET /api/wallet, then /api/wallet/history page by page). Bob is a second wallet whose client
// speaks the API directly (a software passkey, raw requests with his own cookie). Alice's ledger
// also carries a long run of earlier credits, as the indexer records them, so her history spans
// several pages. A seeded plan decides the amounts, how much earlier history there is and which
// malformed requests an adversary sends. Properties, against the model (model.ts) read from the
// ledger through the statement scheduler:
//   - every page any wallet reads is the model's: its first page from GET /api/wallet, every page
//     an issued cursor opens (once its entries changed status, a 409 with the reason instead),
//     and the whole walk once everything settled; the wallet snapshot's open work is the model's;
//   - owner scoping: Bob never sees Alice's requests, and Alice's send reaches Bob's history as an
//     incoming movement from Alice; before Bob's first pinned read his history shows requests
//     only, even after his deposit is minted;
//   - the route needs the wallet session (401) and the session's wallet (X-Expected-Wallet: 400 when
//     malformed, 401 when another wallet's), takes only one `before` (anything else 400), refuses every cursor the codec refuses
//     and every cursor pinned above the wallet's block (400).
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { P256, PublicKey } from 'ox'
import { getAddress, type Address } from 'viem'
import { Account } from 'viem/tempo'
import { parseHistoryCursor } from '../../../server/payments/history.ts'
import { deployment as webDeployment } from '../../../web/deployment.ts'
import { request } from '../../../web/http.ts'
import { payments as walletApi } from '../../../web/payments/api.ts'
import { review, signReviewed } from '../../../web/payments/review.ts'
import { openWallet } from '../../../web/wallet/session.ts'
import { demousd } from '../../chain/workload.ts'
import { EventLog } from '../../log.ts'
import type { Random } from '../../random.ts'
import { origin, p, p256Order, runService, type JourneyWorld } from '../../service.ts'
import type { Cluster } from '../../storage.ts'
import {
  cursorOrder,
  fingerprint,
  pageAfter,
  pages,
  readLedger,
  type Item,
  type Ledger,
} from './model.ts'
import { historyMutant, type HistoryMutant } from './mutants.ts'

const scope = { chainId: p.chainId, token: demousd }
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest()
const dollars = (cents: number) =>
  `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
const json = (body: unknown) => JSON.parse(JSON.stringify(body)) as unknown

/** ASN.1 DER ECDSA-Sig-Value, as an authenticator returns it. */
function der(r: bigint, s: bigint) {
  const integer = (n: bigint) => {
    let bytes = Buffer.from(n.toString(16).padStart(64, '0'), 'hex')

    while (bytes.length > 1 && bytes[0] === 0 && !(bytes[1]! & 0x80)) bytes = bytes.subarray(1)

    if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes])

    return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes])
  }
  const body = Buffer.concat([integer(r), integer(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

/** A wallet whose client speaks the API directly: a software passkey and its own cookie. */
async function rawWallet(world: JourneyWorld, random: Random) {
  let scalar: bigint

  do scalar = BigInt(`0x${Buffer.from(random.bytes(32)).toString('hex')}`)
  while (scalar === 0n || scalar >= p256Order)

  const privateKey = `0x${scalar.toString(16).padStart(64, '0')}` as const
  const publicKey = PublicKey.toHex(P256.getPublicKey({ privateKey }), { includePrefix: false })
  const id = Buffer.from(random.bytes(32)).toString('base64url')
  const wallet = Account.fromWebAuthnP256({
    id,
    publicKey: publicKey as `0x${string}`,
  }).address.toLowerCase() as Address
  let cookie = ''
  const send = (path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) =>
    world.send(
      new Request(new URL(path, origin), {
        method: init.body === undefined ? 'GET' : 'POST',
        headers: {
          origin,
          cookie,
          ...(init.body !== undefined && { 'Content-Type': 'application/json' }),
          ...init.headers,
        },
        ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      }),
    )
  const { challenge } = (await world.until('challenge', async () => {
    const res = await send('/api/identity/challenge', { body: {} })
    return res.ok ? ((await res.json()) as { challenge: string }) : undefined
  })) as { challenge: string }
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
  )
  const authenticatorData = Buffer.concat([sha('localhost'), Buffer.from([5, 0, 0, 0, 0])])
  const { r, s } = P256.sign({
    payload: Buffer.concat([authenticatorData, sha(clientDataJSON)]),
    privateKey,
    hash: true,
  })
  const session = await send('/api/identity/session', {
    body: {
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
          signature: der(BigInt(r), BigInt(s)).toString('base64url'),
        },
      },
    },
  })

  if (!session.ok) throw new Error(`Bob's passkey session: HTTP ${session.status}`)

  cookie = session.headers.get('set-cookie')!.split(';')[0]!
  return { wallet, send, cookie: () => cookie }
}

export interface HistoryRun {
  seed: bigint
  hash: string
  events: number
  statements: number
  virtualMs: number
  /** Pages compared with the model, cursors refused with 409, adversarial requests sent. */
  counts: { pages: number; refused: number; adversarial: number }
  /** Statements the mutant changed (0: not exercised). */
  applied: number
  violations: string[]
}

export interface HistoryOptions {
  mutant?: HistoryMutant
  log?: EventLog
  /** A database already cloned from the cluster template; created (and dropped) otherwise. */
  database?: string
  /** End the journey at the first violation (a witness run needs only one). */
  failFast?: boolean
}

export async function runHistory(
  cluster: Cluster,
  seed: bigint,
  options: HistoryOptions = {},
): Promise<HistoryRun> {
  const violations: string[] = []
  const counts = { pages: 0, refused: 0, adversarial: 0 }
  const fail = (what: string) => {
    violations.push(what)

    if (options.failFast) throw new Error(what)
  }
  const rewrite = historyMutant(options.mutant)

  async function journey(world: JourneyWorld) {
    const { sim } = world
    const plan = sim.random.workload.fork('history')
    const ledger = (owner: Address) => world.db.transaction((tx) => readLedger(tx, scope, owner))
    const at = (l: Ledger, head: bigint | null): Ledger => ({ ...l, head })

    await world.until('readiness', async () =>
      (await fetch('/health/ready')).status === 204 ? true : undefined,
    )
    const wallet = await openWallet('register')
    const alice = wallet.address.toLowerCase() as Address
    const manifest = webDeployment(await request('/api/deployment'))
    const api = walletApi({ owner: wallet.address, deployment: manifest })
    const bob = await rawWallet(world, plan.fork('bob'))
    const bobHistory = (query = '') =>
      bob.send(`/api/wallet/history${query}`, { headers: { 'X-Expected-Wallet': bob.wallet } })

    // Bob deposits before any pinned read: his history shows the request only, minted or not.
    const bobDeposit = await world.until('bob deposit', async () => {
      const res = await bob.send('/api/deposits', {
        body: { amount: dollars(100 + plan.int(900)), alias: 'fake:checking' },
        headers: { 'X-Expected-Wallet': bob.wallet, 'Idempotency-Key': world.key() },
      })
      return res.ok ? ((await res.json()) as { id: string }) : undefined
    })
    const requestsOnly = async (when: string) => {
      const res = await bobHistory()
      const body = (await res.json()) as { block: unknown; items: { movement: unknown }[] }

      if (res.status !== 200 || body.block !== null || body.items.some((i) => i.movement))
        fail(`Bob before a pinned read (${when}): ${res.status} ${JSON.stringify(body)}`)
    }
    await requestsOnly('funded')

    // Alice: a deposit, then a send to Bob, each to its end.
    const finalized = (id: string) =>
      world.until(`finality of ${id}`, async () => ((await api.get(id)).receipt ? true : undefined))
    const deposit = await api.create(
      { kind: 'deposit', amount: dollars(500 + plan.int(4_500)), alias: 'fake:checking' },
      world.key(),
    )
    await finalized(deposit.id)
    const sendTerms = {
      kind: 'transfer' as const,
      amount: dollars(1 + plan.int(200)),
      recipient: getAddress(bob.wallet),
    }
    const sent = await api.create(sendTerms, world.key())
    const instruction = { id: sent.id, owner: wallet.address, terms: sendTerms }
    await signReviewed(
      review(sent.quote, instruction, manifest).key,
      async () => (await api.get(sent.id)).quote,
      instruction,
      manifest,
      wallet,
      (raw, quoteId) => api.signature(sent.id, raw, quoteId),
    )
    await finalized(sent.id)
    await world.until('bob deposit minted', async () => {
      const res = await bob.send(`/api/operations/${bobDeposit.id}`, {
        headers: { 'X-Expected-Wallet': bob.wallet },
      })
      return res.ok && ((await res.json()) as { state: string }).state === 'finalized'
        ? true
        : undefined
    })
    await requestsOnly('finalized')

    // More history, as the indexer records it: credits from other wallets in the last blocks
    // (several per block and per transaction; high log positions keep each (block, log) its own,
    // as on the chain), and sometimes a second credit leg equal to Alice's deposit leg in its
    // transaction, which makes that deposit's proof ambiguous: it must never be merged then.
    const credits = 30 + plan.int(60)
    const ambiguous = plan.chance(0.5)
    await world.db.transaction(async (tx) => {
      const { rows } = await tx.query<{ block: string }>(
        `SELECT block_number::text AS block FROM scan_cursors
        WHERE chain_id=$1 AND emitter=$2 AND stream='activity'`,
        [scope.chainId, scope.token.toLowerCase()],
      )
      const top = BigInt(rows[0]!.block)
      const random = (bytes: number) => `0x${Buffer.from(plan.bytes(bytes)).toString('hex')}`
      let tx_hash = random(32)

      for (let i = 0; i < credits; i++) {
        if (plan.chance(0.7)) tx_hash = random(32)

        const block = top - BigInt(plan.int(12))
        await tx.query(
          `INSERT INTO token_activity(chain_id,token,tx_hash,log_index,block_number,block_hash,
          sender,recipient,units) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            scope.chainId,
            scope.token.toLowerCase(),
            tx_hash,
            1000 + i,
            String(block),
            random(32),
            random(20),
            alice,
            String(1 + plan.int(1_000_000)),
          ],
        )
      }

      if (ambiguous)
        await tx.query(
          `INSERT INTO token_activity(chain_id,token,tx_hash,log_index,block_number,block_hash,
          sender,recipient,units) SELECT t.chain_id,t.token,t.tx_hash,2000,t.block_number,
          t.block_hash,t.sender,t.recipient,t.units FROM token_activity t
          JOIN delivery_receipts d ON d.tx_hash=t.tx_hash AND d.block_hash=t.block_hash
          WHERE d.operation_id=$1 AND t.recipient=$2 AND t.sender=$3`,
          [deposit.id, alice, '0x0000000000000000000000000000000000000000'],
        )
    })

    // A second deposit stays open while Alice starts a walk: its finality is a status change.
    await api.create(
      { kind: 'deposit', amount: dollars(100 + plan.int(900)), alias: 'fake:checking' },
      world.key(),
    )
    // Workers run meanwhile: the model is read before and after each request, and the answer
    // must be the model's at one of them (they differ only when something changed in between).
    const ahead = await ledger(alice)
    const snapshot = (await request('/api/wallet', { wallet: wallet.address })) as {
      history: { block: string | null; items: unknown[]; next: string | null }
      pending: { id: string }[]
      pendingMore: boolean
      finalized: { activity: { id: string | null; hash: string }[] } | null
    }
    const behind = await ledger(alice)
    await api.snapshot() // The real client's checks of a snapshot.
    const head = BigInt(snapshot.history.block!)
    counts.pages++

    if (
      ![ahead, behind].some((l) => isDeepStrictEqual(json(snapshot.history), pages(at(l, head))[0]))
    )
      fail(`Alice's snapshot history is not the model's first page`)

    const open = (l: Ledger) =>
      l.ops
        .filter((o) => !['finalized', 'settled', 'failed', 'expired'].includes(o.state))
        .map((o) => o.id)
        .sort()
    const pending = snapshot.pending.map((o) => o.id).sort()

    if (
      ![ahead, behind].some((l) => isDeepStrictEqual(pending, open(l))) ||
      snapshot.pendingMore !== pending.length > 50
    )
      fail(`Alice's snapshot open work is not the model's: ${JSON.stringify(snapshot.pending)}`)

    // The compatibility activity is exactly the movements of the snapshot's own first page.
    const shown = json(snapshot.history) as { items: Item[] }
    const activity = shown.items.flatMap((i) =>
      i.movement ? [{ id: i.request?.id ?? null, hash: i.movement.hash }] : [],
    )

    if (
      !isDeepStrictEqual(
        snapshot.finalized?.activity.map((a) => ({ id: a.id, hash: a.hash })),
        activity,
      )
    )
      fail(`Alice's snapshot activity is not the movements of her first page`)

    // Every cursor Alice is issued opens the model's next page, or a 409 once an entry moved.
    const issued = [] as string[]
    const follow = async (cursor: string) => {
      const before = at(await ledger(alice), head)
      const res = await fetch(`/api/wallet/history?before=${encodeURIComponent(cursor)}`, {
        headers: { 'X-Expected-Wallet': wallet.address },
      })
      const after = at(await ledger(alice), head)
      const body = (await res.json()) as { error?: string; next?: string | null }
      const unmoved = [before, after].filter((l) => fingerprint(l) === cursorOrder(cursor))

      if (res.status === 409) {
        if (unmoved.length === 2 || !/History changed while paging/.test(body.error ?? ''))
          fail(`cursor ${cursor} refused though nothing moved: ${JSON.stringify(body)}`)
        else counts.refused++

        return null
      }

      const { owner: _o, chainId: _c, token: _t, ...page } = body as Record<string, unknown>
      counts.pages++

      if (!unmoved.length) fail(`cursor ${cursor} after a status change: HTTP ${res.status}`)
      else if (
        res.status !== 200 ||
        !unmoved.some((l) => isDeepStrictEqual(json(page), pageAfter(l, cursor)))
      )
        fail(`cursor ${cursor}: HTTP ${res.status}, not the model's page`)

      return body.next ?? null
    }

    for (let cursor = snapshot.history.next, n = 0; cursor && n < 3; n++) {
      issued.push(cursor)
      cursor = await follow(cursor)
    }

    // The adversary: no session, another wallet's session, malformed headers and queries,
    // cursors the codec refuses, a cursor pinned above Alice's block.
    const adversarial = async (what: string, res: Response, ...expected: number[]) => {
      counts.adversarial++

      if (!expected.includes(res.status)) fail(`${what}: HTTP ${res.status}, want ${expected}`)
    }
    const history = (query: string, headers: Record<string, string>) =>
      fetch(`/api/wallet/history${query}`, { headers })
    const mine = { 'X-Expected-Wallet': wallet.address }
    await adversarial(
      'no session',
      await world.send(new Request(new URL('/api/wallet/history', origin), { headers: mine })),
      401,
    )
    await adversarial('Bob as Alice', await bob.send('/api/wallet/history', { headers: mine }), 401)
    await adversarial('no wallet header', await history('', {}), 400)
    await adversarial(
      'short wallet header',
      await history('', { 'X-Expected-Wallet': '0x12' }),
      400,
    )
    const extra = plan.pick(['limit=500', 'after=1', 'before=', 'page=2', 'x=y'])
    await adversarial(`query ${extra}`, await history(`?${extra}`, mine), 400)

    const issuedFirst = snapshot.history.next

    if (issuedFirst) {
      const c = encodeURIComponent(issuedFirst)
      await adversarial('two cursors', await history(`?before=${c}&before=${c}`, mine), 400)
      await adversarial('a cursor and more', await history(`?before=${c}&${extra}`, mine), 400)

      for (let i = 0; i < 4; i++) {
        const raw = issuedFirst
        const k = plan.int(raw.length)
        const edit = plan.pick([
          raw.slice(0, k) + raw.slice(k + 1),
          raw.slice(0, k) + plan.pick(['A', 'g', '-', '.', '0', ' ']) + raw.slice(k + 1),
          `0${raw}`,
          raw.toUpperCase(),
          `${raw}0`,
        ])
        let codec = true

        try {
          parseHistoryCursor(edit)
        } catch {
          codec = false
        }

        const res = await history(`?before=${encodeURIComponent(edit)}`, mine)

        if (!codec) await adversarial(`cursor ${edit}`, res, 400)
        else if (res.status >= 500) fail(`cursor ${edit}: HTTP ${res.status}`)
      }

      const parts = issuedFirst.split('.')
      const pin = (await ledger(alice)).head!
      parts[6] = String(pin + 1n + BigInt(plan.int(1000)))
      parts[7] = fingerprint(at(await ledger(alice), BigInt(parts[6])))
      await adversarial(
        'a cursor pinned above the wallet',
        await history(`?before=${encodeURIComponent(parts.join('.'))}`, mine),
        400,
      )
    }

    // The second deposit finishes: every cursor issued before is refused.
    const later = (await api.snapshot()).pending

    for (const o of later) await finalized(o.id)

    for (const cursor of issued) await follow(cursor)

    // Settled: every page of both walks is the model's, through the real client too.
    const walk = async (
      name: string,
      read: (before: string | null) => Promise<{ status: number; body: unknown }>,
      owner: Address,
    ) => {
      const pinned = (await read(null)).body as { block: string | null }
      const model = at(await ledger(owner), pinned.block === null ? null : BigInt(pinned.block))
      const want = pages(model)
      let before: string | null = null

      for (const [i, page] of want.entries()) {
        const { status, body } = await read(before)
        const { owner: _o, chainId: _c, token: _t, ...got } = body as Record<string, unknown>
        counts.pages++

        if (status !== 200 || !isDeepStrictEqual(json(got), page)) {
          fail(`${name} page ${i + 1} of ${want.length}: ${status}, not the model's page`)
          return model
        }

        before = page.next
      }

      return model
    }
    await request('/api/wallet', { wallet: wallet.address })
    await walk(
      'Alice',
      async (before) => {
        const res = await fetch(
          `/api/wallet/history${before ? `?before=${encodeURIComponent(before)}` : ''}`,
          { headers: mine },
        )
        return { status: res.status, body: await res.json() }
      },
      alice,
    )

    for (let page = (await api.snapshot()).history, n = 0; page?.next && n < 10; n++)
      page = await api.history(page.next).catch((error: unknown) => {
        fail(`the wallet client refused a history page: ${(error as Error).message}`)
        return null
      })

    await bob.send('/api/wallet', { headers: { 'X-Expected-Wallet': bob.wallet } })
    const bobModel = await walk(
      'Bob',
      async (before) => {
        const res = await bobHistory(before ? `?before=${encodeURIComponent(before)}` : '')
        return { status: res.status, body: await res.json() }
      },
      bob.wallet,
    )
    const theirs = pages(bobModel).flatMap((pg) => pg.items)

    if (theirs.some((i) => i.request && !bobModel.ops.some((o) => o.id === i.request!.id)))
      fail(`Bob's history shows a request that is not his`)

    if (theirs.some((i) => i.request?.id === sent.id))
      fail(`Bob's history shows Alice's send as a request`)

    if (
      !theirs.some(
        (i) =>
          i.movement?.direction === 'incoming' &&
          i.movement.counterparty === alice &&
          !i.request &&
          BigInt(i.movement.units) > 0n,
      )
    )
      fail(`Alice's send never reached Bob's history as an incoming movement from her`)
  }

  const run = await runService(cluster, seed, {
    log: options.log ?? new EventLog(),
    ...(options.database && { database: options.database }),
    limitMs: 1_200_000,
    journey,
    ...(options.mutant && { rewrite }),
  })
  violations.push(...run.trips.map((t) => `the C2 guard tripped: ${t.what}`), ...run.errors)
  return {
    seed,
    hash: run.hash,
    events: run.events,
    statements: run.statements,
    virtualMs: run.virtualMs,
    counts,
    applied: rewrite.applied,
    violations,
  }
}

/** The exact command that replays a run. */
export const historyRunReplay = (seed: bigint | string, mutant?: HistoryMutant) =>
  `npm run sim -- --scenario history --seed ${seed}${mutant ? ` --mutant ${mutant}` : ''}`
