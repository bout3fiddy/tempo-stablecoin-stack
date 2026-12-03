import type { Address, Hex } from 'viem'
import { signingContext } from '../wallet/authority'
import type { Deployment } from '../deployment'
import { request } from '../http'
import { address, choice, hex, list, record, requireThat, text, uint, uuid } from '../values'
import { reference } from './review'
import { delivery } from './routing'
import { historyCursor, historyPage } from './history'
import { createPath, parseTerms, requestBody, sameTerms, units, type Terms } from './terms'
import { feeUnits, tokenUnits } from '../../shared/units'

const states = [
  'prepared',
  'funded',
  'queued',
  'submitted',
  'unknown',
  'burned',
  'finalized',
  'failed',
  'expired',
] as const
export type State = (typeof states)[number]
export const terminal = (s: State) => ['finalized', 'failed', 'expired'].includes(s)

type Context = { owner: Address; deployment: Deployment }

function envelope(raw: unknown, { owner, deployment: m }: Context) {
  const o = record(raw)
  const err = 'Response is for a different wallet or asset.'
  requireThat(address(o.owner) === owner, err)
  requireThat(o.chainId === m.chainId, err)
  requireThat(address(o.token) === m.token, err)
  return o
}

function summary(raw: unknown) {
  const o = record(raw)
  return {
    id: uuid(o.id),
    state: choice(o.state, states),
    kind: choice(o.kind, ['deposit', 'transfer', 'redemption']),
    units: tokenUnits(uint(o.units)),
  }
}

function receipt(raw: unknown, { deployment: m, owner }: Context, id: string, terms: Terms) {
  const r = record(raw)
  const ref = reference(m, id, terms.kind)
  requireThat(hex(r.reference, 32) === ref, 'Finalized evidence differs from the operation.')
  requireThat(
    uint(r.units) === units(terms.amount, terms.kind),
    'Finalized evidence differs from the operation.',
  )
  requireThat(
    terms.kind !== 'redemption' || r.delivery === undefined,
    'A delivery receipt is not redemption evidence.',
  )
  const payer = address(r.payer),
    feeToken = address(r.feeToken)

  // The receipt's actual payer: Demo Issuer's sponsor, or this wallet on an explicit wallet-paid fee.
  if (terms.kind !== 'deposit') {
    requireThat(
      payer === m.sponsor || payer === address(owner),
      'Unexpected finalized fee payer or token.',
    )
    requireThat(feeToken === m.token, 'Unexpected finalized fee payer or token.')
  }
  return {
    ref,
    units: tokenUnits(uint(r.units)),
    block: uint(r.block),
    blockHash: hex(r.blockHash, 32),
    hash: hex(r.hash, 32),
    feeUnits: feeUnits(uint(r.feeUnits)),
    feeToken,
    payer,
    feeSymbol: feeToken === m.token ? 'demoUSD' : text(r.feeSymbol, 24),
    delivery:
      terms.kind === 'transfer'
        ? delivery(r.delivery, terms.recipient, owner, 'transfer', m, ref)
        : terms.kind === 'deposit'
          ? delivery(r.delivery, owner, m.controller, 'mint', m, ref)
          : null,
    bankReceipt: terms.kind === 'transfer' ? null : text(r.bankReceipt),
  }
}

export function operation(
  raw: unknown,
  ctx: Context,
  expected?: { id?: string | undefined; terms?: Terms | undefined },
) {
  const o = envelope(raw, ctx)
  const id = uuid(o.id),
    state = choice(o.state, states),
    terms = parseTerms(o.terms)

  if (expected?.id) requireThat(id === expected.id, 'Operation ID changed.')

  // A checkout's link and memo are part of the instruction: a plain transfer never matches one.
  if (expected?.terms)
    requireThat(
      sameTerms(terms, expected.terms),
      'Returned operation differs from your original request.',
    )

  requireThat(state !== 'prepared' || terms.kind !== 'deposit', 'Deposits never require signing.')
  requireThat(state === 'finalized' || o.receipt == null, 'Not a finalized receipt.')
  return {
    id,
    state,
    terms: expected?.terms ?? terms,
    owner: ctx.owner,
    quote: state === 'prepared' ? record(o.quote) : null,
    receipt: state === 'finalized' ? receipt(o.receipt, ctx, id, terms) : null,
  }
}

export type Operation = ReturnType<typeof operation>

export function walletSnapshot(raw: unknown, ctx: Context) {
  const o = envelope(raw, ctx)
  const f = o.finalized === null ? null : record(o.finalized)
  const finalized = f && { block: uint(f.block), units: tokenUnits(uint(f.balanceUnits)) }
  const pending = list(o.pending, 50).map(summary)
  requireThat(
    pending.every((p) => !terminal(p.state)),
    'Expected open work only.',
  )
  requireThat(o.pendingMore === undefined || typeof o.pendingMore === 'boolean', 'Bad flag.')

  // A server without the unified feed shows history as unavailable, never as empty.
  const history = o.history === undefined ? null : historyPage(o.history, finalized?.block ?? null)
  const signing = o.signing === undefined ? undefined : signingContext(o.signing, ctx.owner)
  return {
    finalized,
    pending,
    pendingMore: o.pendingMore === true,
    history,
    ...(signing && { signing }),
  }
}

export type Snapshot = ReturnType<typeof walletSnapshot>

export function payments(ctx: Context) {
  const wallet = ctx.owner
  return {
    snapshot: async () => walletSnapshot(await request('/api/wallet', { wallet }), ctx),

    /** One older history page, pinned to the server's current finalized block. */
    history: async (before: string) => {
      const o = envelope(
        await request(`/api/wallet/history?before=${encodeURIComponent(historyCursor(before))}`, {
          wallet,
        }),
        ctx,
      )
      return historyPage(o, o.block === null ? null : uint(o.block))
    },
    create: async (terms: Terms, key: string) =>
      operation(
        await request(createPath(terms), { wallet, key: uuid(key), body: requestBody(terms) }),
        ctx,
        { terms },
      ),
    get: async (id: string, terms?: Terms) =>
      operation(await request(`/api/operations/${uuid(id)}`, { wallet }), ctx, { id, terms }),

    /** Cancel an unsigned review: the server expires it unless a signature already arrived. */
    cancel: async (id: string, terms: Terms) =>
      operation(await request(`/api/operations/${uuid(id)}/cancel`, { wallet, body: {} }), ctx, {
        id,
        terms,
      }),
    signature: async (id: string, signedTransaction: Hex, quoteId: string) => {
      await request(`/api/operations/${uuid(id)}/signature`, {
        wallet,
        body: { signedTransaction, quoteId: uuid(quoteId) },
      })
    },
  }
}
