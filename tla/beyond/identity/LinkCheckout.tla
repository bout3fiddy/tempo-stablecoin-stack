---------------------------- MODULE LinkCheckout ----------------------------
(***************************************************************************)
(* One payment link, racing app payers, checkout operations that can stall *)
(* as 'unknown', the finalized scanner and the derived link status.        *)
(* Snapshot 127188a.                                                       *)
(*                                                                         *)
(*  Gate      server/links/checkout.ts:41-83 under lock payment-link:<id>; *)
(*            margin :66, paid delivery :72-73, live op :74-76 (a prepared *)
(*            op whose expires_at <= now is ignored). laneTime is the gate *)
(*            process's app clock (server/payments/operations.ts:324,348). *)
(*  Binding   operations.ts:436, db: check_operation_link                  *)
(*            server/links/schema.ts:33-43 (o.expires_at <= l.expires_at). *)
(*  Sign      server/main/sponsored.ts:581-600 (link lock, paid delivery,   *)
(*            link expiry; no check of sibling operations) and freshWindow *)
(*            :626-635 / :95 (validBefore - now >= minSigningSeconds).     *)
(*  Stall     server/storage/outbox.ts:127-131, :203-206 -> 'unknown'.     *)
(*  Retire    server/storage/retirement.ts:158-219: absence -> 'expired'   *)
(*            (:138); a conflict (:176-182, immutable, snapshot skips it :31*)
(*            verified-schema.ts:16-22) or an effect (:194-206) leaves the  *)
(*            op 'unknown' with no further path.                           *)
(*  Settle    server/storage/sponsored-receipt.ts:308-313 finalized/failed.*)
(*  Scan      server/links/match.ts:161-211, link_single_fill              *)
(*            server/links/schema.ts:66.                                   *)
(*  Status    server/links/store.ts:41-49 (filled, review, pending,        *)
(*            expired, open, in that order).                               *)
(*                                                                         *)
(* FixSign:   sign also refuses while another op of the link is signed,    *)
(*            unknown or finalized (proposed sponsored.ts change).         *)
(* FixStatus: once the link has expired, an op whose retirement recorded a *)
(*            conflict shows the link as 'review', not 'pending'.         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Payers, T, LE, Q, MinSign, Margin, Skew, Conflict, FixSign, FixStatus,
          AllowHeld, FixGuardMemo

VARIABLES t, op, chain, rec, scannerHalted

vars == <<t, op, chain, rec, scannerHalted>>

Dead == {"none", "expired", "failed"}

Init ==
  /\ t = 0
  /\ op = [p \in Payers |-> [st |-> "none", exp |-> 0, stuck |-> FALSE]]
  /\ chain = [p \in Payers |-> "none"]            \* "none" | "landed" | "held" | "reverted"
  /\ rec = [p \in Payers |-> "none"]              \* "none" | "filled" | "held" | "duplicate"
  /\ scannerHalted = FALSE

Tick == t < T /\ t' = t + 1 /\ UNCHANGED <<op, chain, rec, scannerHalted>>

Paid == \E p \in Payers: rec[p] = "filled"

(* checkout.ts:74-76 at clock g *)
Live(q, g) == op[q].st \notin Dead /\ ~(op[q].st = "prepared" /\ op[q].exp <= g)

Checkout(p) ==
  LET g == t + Skew IN
  /\ op[p].st = "none"
  /\ LE - g >= Margin
  /\ ~Paid
  /\ ~\E q \in Payers: Live(q, g)
  /\ t + Q <= LE                                  \* check_operation_link
  /\ op' = [op EXCEPT ![p] = [st |-> "prepared", exp |-> t + Q, stuck |-> FALSE]]
  /\ UNCHANGED <<t, chain, rec, scannerHalted>>

Sign(p) ==
  /\ op[p].st = "prepared"
  /\ t + MinSign <= op[p].exp
  /\ ~Paid /\ t < LE
  /\ FixSign => ~\E q \in Payers \ {p}: op[q].st \in {"signed", "unknown", "finalized"}
  /\ op' = [op EXCEPT ![p].st = "signed"]
  /\ UNCHANGED <<t, chain, rec, scannerHalted>>

Stall(p) ==
  /\ op[p].st = "signed"
  /\ op' = [op EXCEPT ![p].st = "unknown"]
  /\ UNCHANGED <<t, chain, rec, scannerHalted>>

Land(p) ==
  /\ op[p].st \in {"signed", "unknown"} /\ chain[p] = "none" /\ t < op[p].exp
  /\ chain' = [chain EXCEPT ![p] = "landed"]
  /\ UNCHANGED <<t, op, rec, scannerHalted>>

LandHeld(p) ==
  /\ AllowHeld /\ op[p].st \in {"signed", "unknown"} /\ chain[p] = "none" /\ t < op[p].exp
  /\ chain' = [chain EXCEPT ![p] = "held"]
  /\ UNCHANGED <<t, op, rec, scannerHalted>>

Revert(p) ==
  /\ op[p].st \in {"signed", "unknown"} /\ chain[p] = "none" /\ t < op[p].exp
  /\ chain' = [chain EXCEPT ![p] = "reverted"]
  /\ UNCHANGED <<t, op, rec, scannerHalted>>

Settle(p) ==
  /\ ~scannerHalted
  /\ op[p].st \in {"signed", "unknown"} /\ chain[p] \in {"landed", "held", "reverted"}
  /\ op' = [op EXCEPT ![p].st = IF chain[p] = "reverted" THEN "failed" ELSE "finalized"]
  /\ UNCHANGED <<t, chain, rec, scannerHalted>>

Retire(p) ==
  /\ op[p].st = "unknown" /\ ~op[p].stuck /\ chain[p] = "none" /\ t >= op[p].exp
  /\ \/ op' = [op EXCEPT ![p].st = "expired"]
     \/ Conflict /\ op' = [op EXCEPT ![p].stuck = TRUE]
  /\ UNCHANGED <<t, chain, rec, scannerHalted>>

ExpirePrepared(p) ==
  /\ op[p].st = "prepared" /\ t >= op[p].exp
  /\ op' = [op EXCEPT ![p].st = "expired"]
  /\ UNCHANGED <<t, chain, rec, scannerHalted>>

Scan(p) ==
  /\ ~scannerHalted
  /\ chain[p] \in {"landed", "held"} /\ rec[p] = "none"
  /\ IF chain[p] = "held"
     THEN IF FixGuardMemo
          THEN /\ rec' = [rec EXCEPT ![p] = "held"]
               /\ UNCHANGED scannerHalted
          ELSE \* server/storage/sponsored-receipt.ts:197 checked w.memo = zeroHash on link memo
               /\ scannerHalted' = TRUE
               /\ UNCHANGED rec
     ELSE /\ rec' = [rec EXCEPT ![p] = IF Paid THEN "duplicate" ELSE "filled"]
          /\ UNCHANGED scannerHalted
  /\ UNCHANGED <<t, op, chain>>

Next ==
  \/ Tick
  \/ \E p \in Payers: Checkout(p) \/ Sign(p) \/ Stall(p) \/ Land(p) \/ LandHeld(p)
                      \/ Revert(p) \/ Settle(p) \/ Retire(p) \/ ExpirePrepared(p) \/ Scan(p)

Spec == Init /\ [][Next]_vars

(* store.ts:41-49 at the owner's clock t *)
StuckAfterExpiry(q) == FixStatus /\ LE <= t /\ op[q].stuck
Status ==
  IF Paid THEN "filled"
  ELSE IF \E p \in Payers: rec[p] # "none" THEN "review"
  ELSE IF \E q \in Payers: StuckAfterExpiry(q) THEN "review"
  ELSE IF \E q \in Payers: Live(q, t) THEN "pending"
  ELSE IF LE <= t THEN "expired"
  ELSE "open"

TypeOK == t \in 0..T /\ scannerHalted \in BOOLEAN

(* Held payment-link checkout with non-zero memo must never halt the global scanner. *)
ScannerNeverHalts == ~scannerHalted

(* At most one app checkout of a link lands on chain. *)
NoDoublePay == Cardinality({p \in Payers : chain[p] = "landed"}) <= 1
(* link_single_fill *)
OneFill == Cardinality({p \in Payers : rec[p] = "filled"}) <= 1
(* The link is past expiry, every landed payment is scanned and every op is *)
(* resolved or permanently stuck, yet the link still reads 'pending'.       *)
NotStuckPending ==
  ~( /\ LE <= t
     /\ \A p \in Payers: chain[p] \in {"landed", "held"} => rec[p] # "none"
     /\ \A p \in Payers: op[p].st \in Dead \cup {"finalized"} \/ op[p].stuck
     /\ Status = "pending" )
=============================================================================
