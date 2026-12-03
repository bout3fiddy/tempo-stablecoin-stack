// An operation retirement left unresolved (server/storage/retirement.ts): its attempt met a
// finalized inclusion, a nonce move or a linked effect. Bytes that can never land gave back their
// lane and reservation; the rest stay open, fenced. Either way the operation stays unknown until an
// operator reconciles it and never progresses on its own. SQL predicate over operation alias `op`.
export const fencedOperation = (op: string) => `(${op}.state='unknown' AND EXISTS (
  SELECT FROM signed_attempts fa WHERE fa.operation_id=${op}.id
  AND (EXISTS (SELECT FROM retirement_conflicts fx WHERE fx.attempt_id=fa.id)
    OR EXISTS (SELECT FROM retirement_effects fe WHERE fe.attempt_id=fa.id))))`

// A fenced operation whose every signed attempt is closed (its lane and sponsor reservation were
// already released). Decoupling it from per-wallet owned>=16 prevents permanent wallet lockout
// after 16 nonce-conflicted or effect-matched retirements (TLA-02).
export const closedFencedOperation = (op: string) => `(${fencedOperation(op)} AND NOT EXISTS (
  SELECT FROM signed_attempts fo WHERE fo.operation_id=${op}.id AND fo.closed_at IS NULL))`
