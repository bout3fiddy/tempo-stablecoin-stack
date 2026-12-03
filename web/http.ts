import type { Address } from 'viem'
import { refusalKind, refusalStatus, type Refusal } from '../shared/protocol/fee-payment'
import { requireThat } from './values'

const messages: Partial<Record<number, string>> = {
  401: 'Session expired. Open your wallet again.',
  403: 'Session or origin mismatch. Sign out and return with the original passkey.',
  409: 'Conflicting request. Keep the original operation for reconciliation.',
  422: 'Request refused. Check amount, balance and demo limits.',
  503: 'Service or demoUSD sponsorship unavailable. Check the saved request later.',
}

export class HttpError extends Error {

  /** Only a refused preparation (422) classifies itself; it rolled back and holds nothing. */
  readonly refusal: Refusal | null

  constructor(
    readonly status: number,
    detail = '',
  ) {
    const refusal = status === refusalStatus && detail ? refusalKind(detail) : null
    super(
      refusal
        ? detail
        : (messages[status] ?? `Service unavailable (${status}). Check the original request.`),
    )
    this.refusal = refusal
  }
}

// The service's one-sentence refusal, bounded. Any unreadable body keeps the status message.
async function refusalDetail(response: Response) {
  if (
    response.status !== refusalStatus ||
    Number(response.headers.get('Content-Length') ?? '1025') > 1024
  )
    return ''

  try {
    const text = await response.text()

    if (text.length > 1024) return ''

    const error = (JSON.parse(text) as { error?: unknown }).error
    return typeof error === 'string' && error.length <= 200 ? error : ''
  } catch {
    return ''
  }
}

type Options = { body?: unknown; wallet?: Address | undefined; key?: string | undefined }

export async function request(path: `/api/${string}`, { body, wallet, key }: Options = {}) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(wallet && { 'X-Expected-Wallet': wallet }),
      ...(key && { 'Idempotency-Key': key }),
    },
    body: body === undefined ? null : JSON.stringify(body),
  })

  if (!response.ok) throw new HttpError(response.status, await refusalDetail(response))

  if (response.status === 204) return null

  requireThat(
    response.headers.get('Content-Type')?.split(';')[0] === 'application/json',
    'The wallet API is not available on this origin.',
  )
  const reader = response.body?.getReader()
  requireThat(reader, 'Empty API response.')
  const decoder = new TextDecoder()
  let bytes = 0,
    json = ''

  for (;;) {
    const chunk = await reader.read()

    if (chunk.done) break

    bytes += chunk.value.length

    if (bytes > 256_000) {
      await reader.cancel()
      throw new Error('Response exceeded wallet limits.')
    }

    json += decoder.decode(chunk.value, { stream: true })
  }

  return JSON.parse(json + decoder.decode()) as unknown
}
