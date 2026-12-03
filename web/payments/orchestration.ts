import type { Deployment } from '../deployment'
import { HttpError } from '../http'
import { requireThat } from '../values'
import type { Identity } from '../wallet/passkey'
import { terminal, type Operation, type payments } from './api'
import type { Journal } from './journal'
import { signReviewed } from './review'

type ReviewPorts = {
  journal: Journal
  api: Pick<ReturnType<typeof payments>, 'get' | 'signature'>
  wallet: Identity
  deployment: Deployment
  showOperation: (op: Operation) => void
  assertActive: () => void
  handoffChanged: () => void
  sign?: Parameters<typeof signReviewed>[6]
}

export async function signSaved(op: Operation | null, reviewedKey: string, ports: ReviewPorts) {
  const { journal, api, wallet, deployment } = ports
  const saved = journal.read()
  const openErr = 'Not an open signing instruction. Check status.'
  requireThat(op !== null, openErr)
  requireThat(saved !== null, openErr)
  requireThat(saved.id === op.id, openErr)
  requireThat(!saved.handedOff, openErr)
  requireThat(op.state === 'prepared', openErr)
  const currentQuote = async () => {
    ports.assertActive()
    const current = await api.get(op.id, saved.terms)
    ports.assertActive()
    ports.showOperation(current)
    requireThat(current.state === 'prepared', 'Operation is no longer awaiting signature.')
    return current.quote
  }
  await signReviewed(
    reviewedKey,
    currentQuote,
    { ...op, terms: saved.terms },
    deployment,
    wallet,
    async (bytes, quoteId) => {
      ports.assertActive()
      journal.handOff(op.id)
      ports.handoffChanged()

      try {
        await api.signature(op.id, bytes, quoteId)
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 412)) throw error

        // The lock still covers this wallet's journal even if its view has closed.
        journal.staleQuoteRejected(op.id)
        ports.assertActive()
        ports.handoffChanged()
        await currentQuote()
        throw new Error('Quote changed. No signature accepted. Review the new quote.')
      }
    },
    ports.sign,
    ports.assertActive,
  )
}

/** Cancel the saved, still unsigned review. A handed-off signature is never cancelled here. */
export async function cancelSaved(
  op: Operation | null,
  ports: Pick<ReviewPorts, 'journal' | 'showOperation' | 'assertActive' | 'handoffChanged'> & {
    api: Pick<ReturnType<typeof payments>, 'cancel'>
  },
) {
  const saved = ports.journal.read()
  const cancelErr = 'Only an unsigned review can be cancelled. Check status.'
  requireThat(op !== null, cancelErr)
  requireThat(saved !== null, cancelErr)
  requireThat(saved.id === op.id, cancelErr)
  requireThat(!saved.handedOff, cancelErr)
  requireThat(op.state === 'prepared', cancelErr)
  let cancelled: Operation

  try {
    cancelled = await ports.api.cancel(op.id, saved.terms)
  } catch (error) {

    // The review was signed (here or in another tab) before the cancel arrived.
    if (error instanceof HttpError && error.status === 409)
      throw new Error('This payment was already signed, so it can’t be cancelled. Check status.')

    throw error
  }

  ports.assertActive()
  ports.showOperation(cancelled)
  requireThat(terminal(cancelled.state), 'This payment was already signed. Check status.')
  closeResolved(ports.journal, cancelled)
  ports.handoffChanged()
}

export function closeResolved(journal: Journal, op: Operation | null) {
  const saved = journal.read()
  const waitErr = 'Still awaiting a definitive result.'
  requireThat(op !== null, waitErr)
  requireThat(saved !== null, waitErr)
  requireThat(saved.id === op.id, waitErr)
  requireThat(terminal(op.state), waitErr)
  journal.close(saved.key)
}
