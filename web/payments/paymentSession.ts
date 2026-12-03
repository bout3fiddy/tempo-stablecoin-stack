import type { Deployment } from '../deployment'
import { HttpError } from '../http'
import { requireThat } from '../values'
import { sameSigning } from '../wallet/authority'
import type { Identity } from '../wallet/passkey'
import { terminal, type Operation, type payments, type Snapshot } from './api'
import { recover, type Entry, type Journal } from './journal'
import { cancelSaved, closeResolved, signSaved } from './orchestration'
import { ReadLane } from './readLane'
import {
  historyChanged,
  initialHistory,
  newerCursor,
  olderCursor,
  openedOlder,
  type HistoryView,
} from './history'
import { payingFee, units, walletPaid, type Terms } from './terms'

export type DisplaySnapshot = Snapshot & { stale?: 'wallet' | 'finalized' | undefined }

/** A preparation the sponsor deliberately declined. Nothing was reserved or signed. */
export type SponsorDeclined = { terms: Terms; reason: string }

type View = {
  entry: Entry | null
  op: Operation | null
  declined: SponsorDeclined | null
  snapshot: DisplaySnapshot | null
  history: HistoryView
  detail: Operation | null
  ready: boolean
  busy: boolean
  note: string
  operationNotice: string
  detailNotice: string
  snapshotNotice: string
  cycle: number
}

const initial: View = {
  entry: null,
  op: null,
  declined: null,
  snapshot: null,
  history: initialHistory,
  detail: null,
  ready: false,
  busy: false,
  note: '',
  operationNotice: '',
  detailNotice: '',
  snapshotNotice: '',
  cycle: 0,
}

function message(error: unknown) {
  return error instanceof HttpError || (error instanceof Error && error.name === 'Error')
    ? error.message
    : 'Could not verify the result. Check the saved request; do not pay again.'
}

/** Why a read failed, for the status line. A read never risks a payment, so it never says so. */
function readFailure(error: unknown) {
  return error instanceof HttpError ? error.message : 'Check your connection.'
}

// A single mounted wallet owns these channels. Only the exclusive path can write the journal.
export class PaymentSession {
  private state = initial
  private notify = () => {}
  private lifetime = AbortSignal.abort()
  private snapshots = new ReadLane()
  private operations = new ReadLane()
  private details = new ReadLane()
  private pages = new ReadLane()

  constructor(
    private wallet: Identity,
    private deployment: Deployment,
    private journal: Journal,
    private api: ReturnType<typeof payments>,
    // 'signing': the server now reports another signing mode for this session (e.g. recovery
    // setup finalized). The owner re-reads the session rather than discarding the wallet view.
    private expire: (reason?: 'signing') => void,
    private locks: LockManager,
  ) {}

  subscribe = (notify: () => void) => {
    this.notify = notify
    return () => {
      this.notify = () => {}
    }
  }
  view = () => this.state

  private update(change: Partial<View>) {
    this.state = { ...this.state, ...change }
    this.notify()
  }

  mount() {
    const controller = new AbortController()
    this.lifetime = controller.signal
    this.update(initial)
    return () => controller.abort()
  }

  private alive(scope: AbortSignal) {
    return scope === this.lifetime && !scope.aborted
  }

  private handleExpiry(scope: AbortSignal, error: unknown) {
    if (!this.alive(scope)) return true

    if (error instanceof HttpError && error.status === 401) {
      this.lifetime = AbortSignal.abort()
      this.expire()
      return true
    }

    return false
  }

  private syncEntry() {
    try {
      const entry = this.journal.read()
      this.update({
        entry,
        ready: true,
        op: entry?.id === this.state.op?.id ? this.state.op : null,
        operationNotice: entry?.id ? this.state.operationNotice : '',
      })
      return entry
    } catch (error) {
      this.update({ ready: false })
      throw error
    }
  }

  private readSnapshot(scope: AbortSignal) {
    return this.snapshots.read(
      this.api.snapshot,
      (next) => {
        if (!this.alive(scope)) return

        if (!sameSigning(this.wallet.signing, next.signing)) {
          // Do not abort this.lifetime: if /api/identity/session hits a transient 503 or network
          // failure, the mounted wallet stays alive and retries on the next poll.
          this.expire('signing')
          return
        }

        const last = this.state.snapshot
        const block = last?.finalized?.block
        const confirmed = next.finalized && (block === undefined || next.finalized.block >= block)
        const history = this.state.history

        // The first page the user saw is the baseline that later arrivals are announced against.
        const baseline = history.baseline ?? next.history?.items.map((i) => i.key) ?? null
        this.update({
          snapshot: {
            ...next,
            finalized: confirmed ? next.finalized : (last?.finalized ?? null),
            history: confirmed ? next.history : (last?.history ?? next.history),
            stale: confirmed ? undefined : 'finalized',
          },
          history: baseline === history.baseline ? history : { ...history, baseline },
          snapshotNotice: confirmed ? '' : 'Finalized wallet update unavailable.',
        })
      },
      (error, latest) => {
        if (this.handleExpiry(scope, error) || !latest) return

        const last = this.state.snapshot
        const status = last ? ' Showing last known wallet data.' : ''
        this.update({
          snapshot: last && { ...last, stale: 'wallet' },
          snapshotNotice: `Wallet update unavailable.${status} ${readFailure(error)}`,
        })
      },
      (snapshotNotice) => this.update({ snapshotNotice }),
    )
  }

  private async readOperation(scope: AbortSignal) {
    if (this.state.busy) return

    try {
      const saved = this.syncEntry()

      // An unbound key requires a POST. Only the explicit Check status action may retry it.
      if (!saved?.id) return

      // A finished operation never changes again: stop asking about it.
      const known = this.state.op

      if (known?.id === saved.id && terminal(known.state)) return

      const id = saved.id
      await this.operations.read(
        () => this.api.get(id, saved.terms),
        (op) => {
          if (!this.alive(scope)) return

          const current = this.syncEntry()

          if (
            current?.key === saved.key &&
            current.id === id &&
            current.handedOff === saved.handedOff
          ) {

            // Only a payment seen in flight that has now finished moved the balance just now.
            const finished = terminal(op.state) && known?.id === op.id && !terminal(known.state)
            this.update({
              op,
              operationNotice: '',

              // A message about the previous state (e.g. "Review remains open") is stale now.
              ...(this.state.op?.id === op.id && this.state.op.state !== op.state && { note: '' }),
            })

            // The balance a finished payment changed is read now, not a poll later.
            if (finished) void this.readSnapshot(scope)
          }
        },
        (error, latest) => {
          if (!this.handleExpiry(scope, error) && latest)
            this.update({
              operationNotice: `Latest status unavailable. ${readFailure(error)}`,
            })
        },
        (operationNotice) => this.update({ operationNotice }),
      )
    } catch (error) {
      if (!this.handleExpiry(scope, error)) this.update({ note: message(error) })
    }
  }

  async poll() {
    const scope = this.lifetime

    if (this.alive(scope))
      await Promise.all([
        this.readSnapshot(scope),
        this.readOperation(scope),
        this.readDetail(scope),
      ])
  }

  /** Open details of work still in flight follow it; finished details never change again. */
  private readDetail(scope: AbortSignal) {
    const shown = this.state.detail

    if (!shown || terminal(shown.state)) return

    return this.details.read(
      () => this.api.get(shown.id),
      (detail) => {
        if (this.alive(scope) && this.state.detail?.id === detail.id) this.update({ detail })
      },
      () => {},
      () => {},
    )
  }

  private async exclusive(
    task: (assertActive: () => void) => Promise<void>,

    /** Ask the live loop for a check afterwards (an action that changed something remote). */
    check = true,
  ) {
    const scope = this.lifetime
    const assertActive = () => requireThat(this.alive(scope), 'Wallet closed during review.')

    if (!this.alive(scope)) return

    if (this.state.busy) {
      this.update({ note: 'Another payment action is in progress. Review and try again.' })
      return
    }

    this.operations.invalidate()
    this.update({ busy: true, note: '', operationNotice: '' })

    try {
      requireThat(this.locks, 'A secure browser with Web Locks is required for payments.')
      await this.locks.request(this.journal.name, { ifAvailable: true }, async (lock) => {
        assertActive()
        requireThat(lock, 'This wallet is busy in another tab. Review and try again.')
        await task(assertActive)
      })

      if (this.alive(scope) && this.state.note) this.update({ note: '' })
    } catch (error) {
      if (!this.handleExpiry(scope, error)) this.update({ note: message(error) })
    } finally {
      if (this.alive(scope))
        this.update({ busy: false, ...(check && { cycle: this.state.cycle + 1 }) })
    }
  }

  private async recoverSaved(assertActive: () => void) {
    try {
      const op = await recover(this.journal, this.api, assertActive)
      assertActive()
      this.update({ op })
    } finally {
      assertActive()
      this.syncEntry()
    }
  }

  create = (terms: Terms) =>
    this.exclusive(async (assertActive) => {
      requireThat(!this.syncEntry(), 'Resolve the original request before starting another.')
      const grant = this.state.snapshot?.signing ?? this.wallet.signing

      if (grant?.phase === 'limited') {
        const limitedMsg =
          'Only sponsored transfers within your remaining recovery allowance are available.'
        requireThat(terms.kind === 'transfer', limitedMsg)
        requireThat(terms.link === undefined, limitedMsg)
        requireThat(!walletPaid(terms), limitedMsg)
        requireThat(grant.token === this.deployment.token, limitedMsg)
        requireThat(grant.expires > Math.floor(Date.now() / 1000), limitedMsg)
        requireThat(units(terms.amount, terms.kind) <= BigInt(grant.remainingUnits), limitedMsg)
      }

      this.update({ declined: null })
      this.journal.begin(terms)
      this.syncEntry()
      this.dismiss()

      try {
        await this.recoverSaved(assertActive)
      } catch (error) {

        // Only a confirmed sponsor refusal of a sponsored instruction offers the wallet-paid
        // fee. The 422 closed the journal entry: this key holds no operation or signature.
        if (
          error instanceof HttpError &&
          error.refusal === 'sponsor' &&
          this.wallet.signing?.phase !== 'limited' &&
          !walletPaid(terms) &&
          !this.syncEntry()
        )
          this.update({ declined: { terms, reason: error.message } })

        throw error
      }
    })

  /** The owner's explicit choice, after a sponsor refusal, to pay the network fee in demoUSD.
   * A new instruction with a new key; its review still needs a fresh passkey approval. */
  payFee = () => {
    const declined = this.state.declined

    if (!declined) return

    return this.create(payingFee(declined.terms))
  }

  /** Keep the sponsored-only choice: nothing was prepared, so there is nothing to resolve. */
  decline = () => {
    if (this.alive(this.lifetime)) this.update({ declined: null, note: '' })
  }

  sign = (reviewedKey: string) =>
    this.exclusive(async (assertActive) => {
      await signSaved(this.state.op, reviewedKey, {
        journal: this.journal,
        api: this.api,
        deployment: this.deployment,
        wallet: this.wallet,
        assertActive,
        showOperation: (op) => this.update({ op }),
        handoffChanged: () => this.syncEntry(),
      })
    })

  // Closing a finished payment is local: nothing remote changed, so no extra check.
  close = () =>
    this.exclusive(async () => {
      closeResolved(this.journal, this.state.op)
      this.syncEntry()
    }, false)

  /** Cancel the unsigned review the owner is looking at; resolves with its terms when done. */
  cancel = async () => {
    const terms = this.state.entry?.terms ?? null
    let done = false
    await this.exclusive(async (assertActive) => {
      await cancelSaved(this.state.op, {
        journal: this.journal,
        api: this.api,
        assertActive,
        showOperation: (op) => this.update({ op }),
        handoffChanged: () => this.syncEntry(),
      })
      done = true
    })
    return done ? terms : null
  }

  refresh = async () => {
    const saved = this.state.entry
    this.refreshPage()

    if (saved && !saved.id) {
      await this.exclusive(async (assertActive) => {
        const current = this.syncEntry()
        requireThat(
          current?.key === saved.key,
          'Saved request changed. Check the original request.',
        )
        await this.recoverSaved(assertActive)
      })
    } else if (this.alive(this.lifetime)) this.update({ cycle: this.state.cycle + 1 })
  }

  open = (id: string) => {
    const scope = this.lifetime

    if (!this.alive(scope)) return

    this.update({ detailNotice: 'Checking operation details…' })
    return this.details.read(
      () => this.api.get(id),
      (detail) => {
        if (this.alive(scope)) this.update({ detail, detailNotice: 'Operation details open.' })
      },
      (error, latest) => {
        if (!this.handleExpiry(scope, error) && latest)
          this.update({ detailNotice: message(error) })
      },
      (detailNotice) => this.update({ detailNotice }),
    )
  }

  dismiss = () => {
    if (!this.alive(this.lifetime)) return

    this.details.invalidate()
    this.update({ detail: null, detailNotice: '' })
  }

  private firstKeys() {
    return this.state.snapshot?.history?.items.map((i) => i.key) ?? null
  }

  /** Read one older page; the page on screen stays until it arrives (no blank list). */
  private readPage(
    cursor: string,
    apply: (page: Awaited<ReturnType<Api['history']>>) => Partial<HistoryView>,
  ) {
    const scope = this.lifetime

    if (!this.alive(scope)) return

    const patch = (change: Partial<HistoryView>) =>
      this.update({ history: { ...this.state.history, ...change } })
    patch({ loading: true, error: '' })
    return this.pages.read(
      () => this.api.history(cursor),
      (page) => {
        if (this.alive(scope)) patch({ ...apply(page), loading: false, error: '' })
      },
      (error, latest) => {
        if (!this.handleExpiry(scope, error) && latest)
          patch({
            loading: false,
            error:
              error instanceof HttpError && error.status === 409
                ? historyChanged
                : `Older entries unavailable. ${message(error)}`,
          })
      },
      (error) => patch({ loading: false, error }),
    )
  }

  /** Open the next older page. Each page is fixed by its cursor while new records arrive. */
  older = () => {
    const view = this.state.history
    const cursor = olderCursor(view, this.state.snapshot?.history ?? null)

    if (!cursor || view.loading) return

    return this.readPage(cursor, (page) => ({
      ...openedOlder(view, cursor, page),

      // Leaving the first page: what it showed is what later arrivals are counted against.
      baseline: view.page === 0 ? this.firstKeys() : view.baseline,
    }))
  }

  /** Back one page. Page 0 is the live first page, so it needs no request. */
  newer = () => {
    const view = this.state.history

    if (view.loading) return

    if (view.page <= 1) return this.newest()

    // Beyond the remembered window only Newest can go back; the button is disabled there.
    const cursor = newerCursor(view)

    if (!cursor) return

    return this.readPage(cursor, (page) => ({
      page: view.page - 1,
      cursors: view.cursors.slice(0, -1),
      older: page,
    }))
  }

  newest = () => {
    if (!this.alive(this.lifetime)) return

    this.pages.invalidate()
    this.update({ history: { ...initialHistory, baseline: this.firstKeys() } })
  }

  /** Recheck the older page on screen (manual Check status only; polls refresh page 0). */
  private refreshPage() {
    const view = this.state.history

    if (view.page > 0 && !view.loading)
      void this.readPage(view.cursors.at(-1)!, (page) => ({ older: page }))
  }
}

type Api = ReturnType<typeof payments>
