import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Page, Route } from '@playwright/test'
import { Account } from 'viem/tempo'
import { reference } from '../../web/payments/review'
import { walletFiles } from '../../web/tests/bundle'
import { id, m, recipient } from '../../web/tests/samples'

export const origin = 'http://localhost:4173'
const pin = { ...m, decimals: 6, maxFeeUnits: String(m.maxFeeUnits) }
const publicKey = ('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296' +
  '4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5') as `0x${string}`
const { address } = Account.fromWebAuthnP256({ id: 'AA', publicKey }, { rpId: 'localhost' })
const envelope = { owner: address, chainId: m.chainId, token: m.token }
export const hash = '0x' + 'ab'.repeat(32)
const units = '1000000'
const movement = (direction: string, logIndex: string) => ({
  key: `log:${hash}:${logIndex}`,
  request: null,
  movement: { hash, logIndex, block: '8', direction, units, counterparty: recipient },
})
const detail = {
  ...envelope,
  id,
  state: 'finalized',
  terms: { kind: 'redemption', amount: '1.00', alias: 'fake:savings' },
  receipt: {
    reference: reference(m, id, 'redemption'),
    hash,
    units,
    block: '8',
    blockHash: hash,
    feeUnits: '1',
    payer: m.sponsor,
    feeToken: m.token,
    bankReceipt: 'fixture-bank-receipt',
  },
}

function snapshot(block: number) {
  return {
    ...envelope,
    finalized: { block: String(block), balanceUnits: '9000000' },
    pending: [],

    // One unified page: a resolved request without a proven movement, then two logs of one hash.
    history: {
      block: String(block),
      items: [
        {
          key: `op:${id}`,
          request: {
            id,
            kind: 'redemption',
            units,
            state: 'finalized',
            createdAt: '2026-03-01T00:00:00.000Z',
          },
          movement: null,
        },
        movement('incoming', '1'),
        movement('outgoing', '0'),
      ],
      next: null,
    },
  }
}

export async function bundle() {
  // Built once per content and shared (web/tests/bundle.ts).
  const files = await walletFiles({ pin, configFile: false, envDir: false, mode: 'production' })
  const digest = createHash('sha256')

  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path)!
    digest.update(`${path}\0${bytes.length}\0`).update(bytes)
  }

  return { files, sha256: digest.digest('hex') }
}

export async function fixture(page: Page, files: Map<string, Buffer>, receiptDelayMs: number) {
  let reads = 0,
    refused = 0,
    details = 0,
    indexLoads = 0
  let held: Route | undefined
  page.on('pageerror', () => refused++)
  await page.context().routeWebSocket('**/*', (socket) => {
    refused++
    socket.close()
  })
  await page.context().route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname

    if (url.origin === origin && req.method() === 'GET') {
      const body = files.get(path === '/' ? '/index.html' : path)

      if (body) {
        if (path === '/' || path === '/index.html') indexLoads++

        const contentType = path.endsWith('.js')
          ? 'text/javascript'
          : path.endsWith('.css')
            ? 'text/css'
            : 'text/html'
        return route.fulfill({ body, contentType })
      }

      if (path === '/favicon.ico') return route.fulfill({ status: 204 })

      if (path === '/api/deployment') return route.fulfill({ json: pin })

      if (path === '/api/identity/session') {
        return route.fulfill({ json: { credentialId: 'AA', publicKey, wallet: address } })
      }

      if (req.headers()['x-expected-wallet'] === address) {
        if (path === '/api/wallet') {
          if (++reads === 2) {
            held = route
            return
          }

          return route.fulfill({ json: snapshot(reads === 1 ? 10 : 11) })
        }

        if (path === `/api/operations/${id}`) {
          details++

          if (receiptDelayMs) await delay(receiptDelayMs)

          return route.fulfill({ json: detail })
        }
      }
    }

    refused++
    return route.abort()
  })
  return {
    polling: () => !!held,
    async release() {
      assert.ok(held)
      await held.fulfill({ json: snapshot(11) })
      held = undefined
    },
    verify() {
      assert.equal(refused, 0)
      assert.equal(indexLoads, 1)
      assert.equal(details, 1)
      assert.ok(reads >= 2)
    },
  }
}
