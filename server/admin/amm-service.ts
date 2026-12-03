import { createHash } from 'node:crypto'
import type { Hex } from 'viem'
import type { Client } from '../../chain/deploy/network.ts'
import type { Runtime } from '../../shared/runtime/index.ts'
import type { Diagnostics } from '../observability/diagnostics.ts'
import { classifyError, serverCauseOf, type ErrorClass } from '../observability/error-class.ts'
import { rawNetwork, type Network } from '../submission/broadcast.ts'
import { planner } from './amm-chain.ts'
import { finality } from './amm-finality.ts'
import type { Journal, SignedProof } from './amm-journal.ts'
import {
  amountOf,
  amountUnits,
  instruction,
  need,
  pins,
  verifySigned,
  type Intent,
  type Pins,
} from './amm-policy.ts'

type Chain = ReturnType<typeof planner> & {
  final(terms: Intent, hash: Hex): Promise<SignedProof | null>
  network: Pick<Network, 'lookup' | 'send'>
}

export function feeOperations(
  p: Pins,
  journal: Journal | null,
  chain: Chain,
  now: () => number,
  degradedCause: ErrorClass | null = null,
) {
  function storage() {
    need(
      journal,
      'Operations disabled: initialize or restore the private Fee AMM journal and restart',
    )
    return journal
  }

  const byId = (id: string) => {
    const op = storage().find(id)
    need(op, 'Unknown Fee AMM operation')
    return op
  }

  async function poll(id: string) {
    const op = byId(id)

    if (op.hash && op.state === 'pending') {

      // Even after expiry a previously included transaction might finalize. Never release an
      // ambiguous signed nonce. A poll can record evidence but never broadcast or re-sign.
      try {
        const signed = verifySigned(p, op.intent, storage().bound(id, op.hash))
        need(signed.hash === op.hash, 'Stored hash mismatch')
        const proof = await chain.final(op.intent, op.hash)

        if (proof) storage().settle(id, op.hash, proof)
      } catch {
        return { ...op, notice: 'Unresolved: finalized evidence unavailable or inconsistent' }
      }
    }

    return byId(id)
  }

  async function preview(id: string, kind: unknown, amount: unknown) {
    need(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id), 'Invalid request ID')
    need(kind === 'mint' || kind === 'rebalance', 'Unknown operation')
    const units = amountOf(kind, amountUnits(amount)),
      existing = storage().find(id)

    if (existing) {
      need(
        existing.intent.amountUnits === String(units) && existing.intent.kind === kind,
        'Conflicting request ID',
      )
      return existing
    }

    const r = await chain.quote(id, kind, units)
    need(now() < r.validBefore, 'Preview expired')
    return storage().reserve(r)
  }

  async function submit(id: string, input?: unknown) {
    const op = byId(id),
      r = op.intent

    if (op.hash && op.state !== 'pending') {
      if (input !== undefined)
        need(verifySigned(p, r, input).hash === op.hash, 'Conflicting signed attempt')

      return op
    }

    need(op.state === 'preview' || op.state === 'pending', 'No live treasury instruction')
    need(input !== undefined || op.hash, 'A separate treasury signature is required')
    const signed = verifySigned(p, r, input ?? storage().bound(id, op.hash!))
    need(!op.hash || op.hash === signed.hash, 'Conflicting signed attempt')

    if (op.hash) {
      const observed = await poll(id)

      if (observed.state !== 'pending' || 'notice' in observed) return observed
    }

    need(now() < r.validBefore, 'Expired: reconcile; do not replace a signed attempt')

    if ((await chain.network.lookup(signed.hash)) === 'known') {

      // Includes a separately submitted exact signature. Bind before tracking its outcome.
      storage().bind(r, signed)
      return poll(id)
    }

    await chain.quote(id, r.kind, amountOf(r.kind, BigInt(r.amountUnits)), r)
    need(now() < r.validBefore, 'Preview expired during preflight')
    const bytes = storage().bind(r, signed)
    need(bytes === signed.bytes, 'Stored attempt mismatch')
    const live = async () => now() < r.validBefore && byId(id).state === 'pending'

    try {
      const reply = await chain.network.send(bytes, live)
      const hash = typeof reply === 'string' ? reply : reply?.transactionHash

      if (hash !== signed.hash) return { ...byId(id), notice: 'Unresolved submission response' }
    } catch {
      return { ...byId(id), notice: 'Submission uncertain. Poll this hash; do not replace.' }
    }

    return poll(id)
  }

  return {
    explorerBase: p.explorerBase,
    degradedCause,
    preview,
    poll,
    submit,
    latest: () => journal?.find() ?? null,
    reviewDigest: (r: Intent) =>
      createHash('sha256')
        .update(JSON.stringify(instruction(p, r)) + '\n')
        .digest('hex'),
    handoff(id: string) {
      const op = byId(id)
      need(op.state === 'preview' && now() < op.intent.validBefore, 'No live unsigned instruction')
      return instruction(p, op.intent)
    },
    async pool() {
      const at = await chain.snapshot()
      return {
        at,
        token: p.token,
        validatorToken: p.validatorToken,
        treasury: p.treasury,
        poolId: p.poolId,
        chainId: p.chainId,
        writable: Boolean(journal),
      }
    },
  }
}

export type Operations = ReturnType<typeof feeOperations>

// The entry point constructs `client` and supplies `open` (the on-disk journal adapter).
export function runtimeOperations(
  runtime: Pick<Runtime, 'clock' | 'env' | 'files'>,
  client: Client,
  open: (dir: string) => Journal,
  diagnostics?: Diagnostics,
): Operations | null {
  try {
    const p = pins(
      runtime.files,
      runtime.env.MANIFEST_PATH ?? new URL('../../chain/manifests/moderato.json', import.meta.url),
    )
    let journal: Journal | null = null
    let degradedCause: ErrorClass | null = null

    try {
      if (runtime.env.FEE_AMM_HOME) journal = open(runtime.env.FEE_AMM_HOME)
    } catch (error) {
      // Read-only until storage is safely restored and the service restarted; record safe class.
      degradedCause = classifyError(error)
      diagnostics?.emit({
        event: 'service',
        stage: 'worker',
        outcome: 'failed',
        cause: serverCauseOf(error),
      })
    }

    const network = rawNetwork(client, p.chainId)
    return feeOperations(
      p,
      journal,
      {
        ...planner(client, p, runtime.clock),
        network,
        final: (terms, hash) => finality(client, p, terms, hash, network.lookup, runtime.clock),
      },
      () => runtime.clock.now() / 1000,
      degradedCause,
    )
  } catch (error) {
    diagnostics?.emit({
      event: 'service',
      stage: 'worker',
      outcome: 'failed',
      cause: serverCauseOf(error),
    })
    return null
  }
}
