import { formatUnits, type Address } from 'viem'
import type { Deployment } from '../deployment'
import { request } from '../http'
import { address, choice, hex, list, record, requireThat, text, uint } from '../values'
import { linkIdPattern, type Terms } from './terms'
import { tokenUnits, type TokenUnits } from '../../shared/units'

export const expiryOptions = [
  { value: '1h', label: '1 hour' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
] as const
export type Expiry = (typeof expiryOptions)[number]['value']

const ownerStates = ['open', 'pending', 'filled', 'expired', 'review'] as const
const publicStates = ['open', 'pending', 'paid', 'expired', 'review'] as const
const outcomes = [
  'filled',
  'duplicate',
  'underpaid',
  'overpaid',
  'late',
  'held',
  'unmatched',
] as const
export type LinkState = (typeof ownerStates)[number]
export type PublicState = (typeof publicStates)[number]
export type Outcome = (typeof outcomes)[number]

/** Upper bound on a server page; the server sends at most 20 and a next cursor. */
const pageLimit = 20

function linkId(value: unknown) {
  const id = text(value, 22)
  requireThat(linkIdPattern.test(id), 'Invalid payment link.')
  return id
}

function time(value: unknown) {
  const s = text(value, 32)
  const at = new Date(s)
  requireThat(!Number.isNaN(+at), 'Invalid time.')
  requireThat(at.toISOString() === s, 'Invalid time.')
  return at
}

/** Every link names this deployment's chain and token; anything else is refused. */
function pinned(o: Record<string, unknown>, m: Deployment) {
  const err = 'Payment link is for a different network or token.'
  requireThat(o.chainId === m.chainId, err)
  requireThat(address(o.token) === m.token, err)
}

function amount(value: unknown): TokenUnits {
  const n = tokenUnits(uint(value, 10_000_000_000n))
  requireThat(n > 0n, 'Invalid link amount.')
  return n
}

export function ownerLink(raw: unknown, m: Deployment, owner: Address) {
  const o = record(raw)
  pinned(o, m)
  const id = linkId(o.id)
  requireThat(o.path === `/pay/${id}`, 'Unexpected payment link path.')
  const recipient = address(o.recipient)
  requireThat(recipient === owner, 'Payment link pays a different wallet.')
  const review = Number(uint(o.reviewCount, 1000n))
  return {
    id,
    path: `/pay/${id}`,
    recipient,
    units: amount(o.units),
    memo: hex(o.memo, 32),
    createdAt: time(o.createdAt),
    expiresAt: time(o.expiresAt),
    status: choice(o.status, ownerStates),
    reviewCount: review,
  }
}

export type OwnerLink = ReturnType<typeof ownerLink>

function delivery(raw: unknown) {
  const d = record(raw)
  return {
    hash: hex(d.hash, 32),
    logIndex: Number(uint(d.logIndex, 2n ** 31n)),
    block: uint(d.block),
    sender: address(d.sender),
    credited: address(d.credited),
    units: tokenUnits(uint(d.units)),
    outcome: choice(d.outcome, outcomes),
  }
}

export type LinkDelivery = ReturnType<typeof delivery>

function received(raw: unknown) {
  const r = record(raw)
  const attributed = r.linkId !== null && r.linkId !== undefined
  return {
    key: `${hex(r.hash, 32)}:${String(r.logIndex)}`,
    hash: hex(r.hash, 32),
    logIndex: Number(uint(r.logIndex, 2n ** 31n)),
    block: uint(r.block),
    sender: address(r.sender),
    units: tokenUnits(uint(r.units)),
    link: attributed ? { id: linkId(r.linkId), outcome: choice(r.outcome, outcomes) } : null,
  }
}

export type Received = ReturnType<typeof received>

function page<T>(raw: unknown, m: Deployment, owner: Address, item: (raw: unknown) => T) {
  const o = record(raw)
  pinned(o, m)
  requireThat(address(o.owner) === owner, 'Response is for a different wallet.')
  const next = o.next === null ? null : text(o.next, 48)
  return { items: list(o.items, pageLimit).map(item), next }
}

/** The signed-in owner's links and incoming payments. Every read names the expected wallet. */
export function linkApi(owner: Address, m: Deployment) {
  const wallet = owner
  const query = (before: string | null) =>
    before === null ? '' : `?before=${encodeURIComponent(text(before, 48))}`
  return {
    create: async (units: string, expiresIn: Expiry, key: string) =>
      ownerLink(
        await request('/api/links', { wallet, key, body: { amount: units, expiresIn } }),
        m,
        owner,
      ),
    list: async (before: string | null) =>
      page(await request(`/api/wallet/links${query(before)}`, { wallet }), m, owner, (raw) =>
        ownerLink(raw, m, owner),
      ),
    detail: async (id: string) => {
      const raw = record(await request(`/api/wallet/links/${linkId(id)}`, { wallet }))
      requireThat(address(raw.owner) === owner, 'Response is for a different wallet.')
      return { ...ownerLink(raw, m, owner), deliveries: list(raw.deliveries, 20).map(delivery) }
    },
    received: async (before: string | null) =>
      page(await request(`/api/wallet/received${query(before)}`, { wallet }), m, owner, received),
  }
}

/** A link as any visitor sees it: payable terms and status only. */
export function publicLink(raw: unknown, m: Deployment, id: string) {
  const o = record(raw)
  pinned(o, m)
  requireThat(linkId(o.id) === id, 'Payment link changed.')
  return {
    id,
    recipient: address(o.recipient),
    units: amount(o.units),
    memo: hex(o.memo, 32),
    expiresAt: time(o.expiresAt),
    status: choice(o.status, publicStates),
  }
}

export type PublicLink = ReturnType<typeof publicLink>

export async function readPublicLink(id: string, m: Deployment) {
  return publicLink(await request(`/api/links/${linkId(id)}`), m, id)
}

/** The instruction a payer approves: the link's stored terms, never values from the URL. */
export function checkoutTerms(link: PublicLink): Terms {
  return {
    kind: 'transfer',
    amount: formatUnits(link.units, 6),
    recipient: link.recipient,
    link: link.id,
    memo: link.memo,
  }
}

/** The URL a payer opens; the QR encodes exactly this string. */
export function shareUrl(origin: string, id: string) {
  const url = new URL(`/pay/${linkId(id)}`, origin)
  requireThat(url.origin === origin, 'Payment links stay on this origin.')
  return url.href
}
