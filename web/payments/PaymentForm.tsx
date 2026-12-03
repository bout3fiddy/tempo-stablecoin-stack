import { useId, useState, type FormEvent } from 'react'
import { Button, Icon, cn, type IconName } from '../design'
import { requireThat } from '../values'
import {
  accountLabel,
  bankAliases,
  displayUnits,
  normalizeAmount,
  parseTerms,
  units,
  type Kind,
  type Terms,
} from './terms'
import type { Address } from 'viem'
import type { TokenUnits } from '../../shared/units'

// Public token-admin address for the Stockholm demo; this is only an editable suggestion.
const demoRecipient = '0xBeC9242F1D275f69f6aD019e3d60618c84f55f94'

const copy: Record<Kind, { title: string; icon: IconName; unit: string }> = {
  deposit: { title: 'Deposit USD', icon: 'deposit', unit: 'USD' },
  transfer: { title: 'Send demoUSD', icon: 'send', unit: 'demoUSD' },
  redemption: { title: 'Redeem to USD', icon: 'redeem', unit: 'demoUSD' },
}

/** Unsubmitted text the user typed, kept by the caller while they visit other views. */
export type Draft = { amount: string; target: string }

function buildTerms(
  kind: Kind,
  amount: string,
  target: string,
  own: Address | undefined,
  available: TokenUnits | undefined,
) {
  const bank = kind !== 'transfer'
  const entered = normalizeAmount(amount)
  const typed = target.trim()

  // An all-capitals address is valid hex without a checksum; compare it as typed.
  const recipient = /^0x[\dA-F]{40}$/.test(typed) ? typed.toLowerCase() : typed
  const terms = parseTerms({
    kind,
    amount: entered,
    [bank ? 'alias' : 'recipient']: recipient,
  })

  if (terms.kind === 'transfer' && own) {
    requireThat(
      terms.recipient.toLowerCase() !== own.toLowerCase(),
      'That is your own address. Enter the address you are paying.',
    )
  }

  if (kind !== 'deposit' && available !== undefined) {
    requireThat(
      units(terms.amount, kind) <= available,
      `That is more than your finalized balance of ${displayUnits(available)} demoUSD.`,
    )
  }

  return terms
}

function amountHint(kind: Kind, available: TokenUnits | undefined) {
  if (kind === 'deposit') return 'Up to $100.'

  if (available === undefined) return 'Up to six decimals.'

  const suffix = kind === 'redemption' ? '. Up to 100 demoUSD.' : ''
  return `Balance ${displayUnits(available)} demoUSD${suffix}`
}

function renderAmountField(
  kind: Kind,
  unit: string,
  ids: string,
  amount: string,
  available: TokenUnits | undefined,
  invalid: boolean,
  error: string,
  onChange: (value: string) => void,
) {
  const describedBy = [`${ids}-amount`, invalid && `${ids}-error`].filter(Boolean).join(' ')
  return (
    <div className="field">
      <label htmlFor="amount">
        Amount in {kind === 'deposit' ? 'USD' : <span className="brand-case">demoUSD</span>}
      </label>
      <div className="control control-amount">
        <input
          id="amount"
          required
          type="text"
          inputMode="decimal"
          autoComplete="off"
          maxLength={79}
          placeholder={kind === 'transfer' ? '0' : '0.00'}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          value={amount}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="control-affix" aria-hidden="true">
          {unit}
        </span>
      </div>
      {invalid && (
        <p role="alert" className="form-error" id={`${ids}-error`}>
          {error}
        </p>
      )}
      <p className="field-hint" id={`${ids}-amount`}>
        {amountHint(kind, available)}
      </p>
    </div>
  )
}

function renderTargetField(
  bank: boolean,
  ids: string,
  target: string,
  invalid: boolean,
  error: string,
  onChange: (value: string) => void,
) {
  const describedBy = [`${ids}-target`, invalid && `${ids}-error`].filter(Boolean).join(' ')
  return (
    <div className="field">
      <label htmlFor="target">{bank ? 'Bank account' : 'Recipient address'}</label>
      <div className={cn('control', !bank && 'control-mono')}>
        {bank ? (
          <select
            id="target"
            value={target}
            aria-describedby={`${ids}-target`}
            onChange={(e) => onChange(e.target.value)}
          >
            {bankAliases.map((alias) => (
              <option key={alias} value={alias}>
                {accountLabel(alias)}
              </option>
            ))}
          </select>
        ) : (
          <input
            id="target"
            required
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            // Never truncate: a cut-down paste could be a different valid address.
            maxLength={128}
            placeholder="0x…"
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            value={target}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </div>
      {!bank && /^0x[\dA-Fa-f]{40}$/.test(target.trim()) && (
        <p className="field-echo mono" aria-hidden="true">
          0x {target.trim().slice(2).match(/.{1,4}/g)!.join(' ')}
        </p>
      )}
      {invalid && (
        <p role="alert" className="form-error" id={`${ids}-error`}>
          {error}
        </p>
      )}
      <p className="field-hint" id={`${ids}-target`}>
        {bank
          ? 'Demo accounts only.'
          : 'Defaults to the demo admin wallet. Transfers can’t be reversed.'}
      </p>
    </div>
  )
}

type PaymentFormProps = {
  kind: Kind
  busy: boolean

  /** Why the submit is disabled, shown beside it ('' when nothing blocks it). */
  blocked?: string

  /** The owner's own address: a transfer to it is refused. */
  own?: Address | undefined

  /** Opens the payment that blocks this one, when there is one to open. */
  openBlocking?: (() => void) | undefined
  commit: (terms: Terms) => void
  back: () => void

  /** Finalized balance in token units, shown as a hint for spends. */
  available?: TokenUnits | undefined
  draft?: Draft | undefined
  onDraft?: ((draft: Draft) => void) | undefined
}

function renderFormActions(
  kind: Kind,
  ids: string,
  busy: boolean,
  blocked: string,
  openBlocking: (() => void) | undefined,
  back: () => void,
) {
  return (
    <>
      <div className="form-actions">
        <Button
          type="submit"
          variant="primary"
          size="lg"
          disabled={busy}
          aria-describedby={blocked ? `${ids}-blocked` : undefined}
        >
          {kind === 'deposit' ? 'Confirm deposit' : 'Prepare for review'}
        </Button>
        <Button variant="ghost" size="lg" icon="back" onClick={back}>
          Back
        </Button>
      </div>
      {blocked && (
        <p className="form-blocked" id={`${ids}-blocked`}>
          <Icon name="clock" className="icon-sm" />
          <span>{blocked}</span>
          {openBlocking && (
            <Button variant="link" size="sm" onClick={openBlocking}>
              Open it
            </Button>
          )}
        </p>
      )}
    </>
  )
}

export function PaymentForm(props: PaymentFormProps) {
  const { kind, busy, blocked = '', own, openBlocking, commit, back, available, draft, onDraft } =
    props
  const bank = kind !== 'transfer'
  const [amount, setAmountText] = useState(draft?.amount ?? '')
  const [target, setTargetText] = useState<string>(
    draft?.target ?? (bank ? bankAliases[0] : demoRecipient),
  )
  const [error, setError] = useState('')
  const ids = useId()
  const text = copy[kind]
  const invalid = error ? (/address/i.test(error) ? 'target' : 'amount') : null
  const updateAmount = (value: string) => {
    setAmountText(value)
    setError('')
    onDraft?.({ amount: value, target })
  }
  const updateTarget = (value: string) => {
    setTargetText(value)
    setError('')
    onDraft?.({ amount, target: value })
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()

    if (busy) return

    try {
      const terms = buildTerms(kind, amount, target, own, available)
      setError('')
      commit(terms)
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Invalid input.'
      setError(message)
      const field = /address/i.test(message) && !bank ? 'target' : 'amount'
      document.getElementById(field)?.focus()
    }
  }
  return (
    <section className="card composer" aria-labelledby={`${ids}-title`}>
      <div className="composer-head">
        <span className="avatar avatar-accent">
          <Icon name={text.icon} />
        </span>
        <h2 id={`${ids}-title`} tabIndex={-1}>
          {text.title}
        </h2>
      </div>
      <form noValidate onSubmit={submit}>
        {renderAmountField(
          kind,
          text.unit,
          ids,
          amount,
          available,
          invalid === 'amount',
          error,
          updateAmount,
        )}
        {renderTargetField(bank, ids, target, invalid === 'target', error, updateTarget)}
        {renderFormActions(kind, ids, busy, blocked, openBlocking, back)}
      </form>
    </section>
  )
}
