import { zeroAddress, type Address, type Hex } from 'viem'
import { Addresses, ReceivePolicyReceipt, VirtualAddress } from 'viem/tempo'
import type { Deployment } from '../deployment'
import { address, choice, fields, hex, requireThat, uint } from '../values'

const guard = address(Addresses.receivePolicyGuard)

function resolvedMaster(raw: unknown, entered: Address) {
  const master = address(raw)
  const err = 'Invalid resolved master for the entered address.'
  requireThat(!VirtualAddress.isVirtual(master), err)
  requireThat(VirtualAddress.isVirtual(entered) || master === entered, err)
  return master
}

// The service resolves the registry and simulates the exact call. Never infer a direct route.
export function prediction(raw: unknown, recipient: Address) {
  const r = fields(raw, 'outcome entered master expectedAddress claimAuthority')
  const entered = address(r.entered)
  requireThat(entered === recipient, 'Route differs from the entered address.')
  const outcome = choice(r.outcome, ['credit', 'hold', 'unknown'])

  if (outcome === 'unknown') {
    const err = 'Ambiguous prediction.'
    requireThat(r.expectedAddress === null, err)
    requireThat(r.claimAuthority === null, err)
    const master = r.master === null ? null : resolvedMaster(r.master, entered)
    return { outcome, entered, master, expectedAddress: null, claimAuthority: null }
  }

  const master = resolvedMaster(r.master, entered)
  const expectedAddress = address(r.expectedAddress)

  if (outcome === 'hold') {
    requireThat(expectedAddress === guard, 'Expected a ReceivePolicyGuard hold.')
    return { outcome, entered, master, expectedAddress, claimAuthority: address(r.claimAuthority) }
  }

  const creditErr = 'Expected credit does not match the resolved recipient.'
  requireThat(expectedAddress === master, creditErr)
  requireThat(master !== guard, creditErr)
  requireThat(r.claimAuthority === null, creditErr)
  return { outcome, entered, master, expectedAddress, claimAuthority: null }
}

export type Route = ReturnType<typeof prediction>

export type DeliveryDTO = {
  entered: Address
  master: Address
  actualAddress: Address
  logIndex: string
} & ({ outcome: 'credited' } | { outcome: 'held'; blockedReceipt: Hex })

// Only a finalized operation may carry this event projection. Do not reuse quote predictions.
export function delivery(
  raw: unknown,
  entered: Address,
  originator: Address,
  kind: 'transfer' | 'mint',
  m: Deployment,
  ref: Hex,
) {
  const r = fields(raw, 'outcome entered master actualAddress logIndex blockedReceipt')
  requireThat(address(r.entered) === entered, 'Delivery is for another recipient.')
  const outcome = choice(r.outcome, ['credited', 'held'])
  const master = resolvedMaster(r.master, entered)
  const actualAddress = address(r.actualAddress)
  const logIndex = uint(r.logIndex)

  if (outcome === 'credited') {
    const err = 'Missing matching credit evidence.'
    requireThat(actualAddress === master, err)
    requireThat(master !== guard, err)
    requireThat(r.blockedReceipt === undefined, err)
    return {
      outcome,
      entered,
      master,
      actualAddress,
      logIndex,
      claimAuthority: null,
      receipt: null,
    }
  }

  requireThat(actualAddress === guard, 'Held delivery must be at the ReceivePolicyGuard.')
  const receipt = hex(r.blockedReceipt, 320) // Ten static ABI words in ClaimReceiptV1.
  const witness = ReceivePolicyReceipt.decode(receipt)
  const receiptMismatch = 'Guard receipt differs from the finalized operation.'
  requireThat(witness.version === 1, receiptMismatch)
  requireThat(witness.kind === kind, receiptMismatch)
  requireThat(witness.blockedReason !== 'none', receiptMismatch)
  requireThat(address(witness.originator) === originator, receiptMismatch)
  requireThat(address(witness.recipient) === entered, receiptMismatch)
  requireThat(address(witness.token) === m.token, receiptMismatch)
  requireThat(ReceivePolicyReceipt.encode(witness) === receipt, receiptMismatch)
  requireThat(kind !== 'mint' || witness.memo === ref, receiptMismatch)
  const claimAuthority =
    witness.recoveryAuthority === zeroAddress ? originator : address(witness.recoveryAuthority)
  return { outcome, entered, master, actualAddress, logIndex, claimAuthority, receipt }
}
