---------------------------- MODULE SponsoredLane ----------------------------
(***************************************************************************)
(* Sponsored-attempt lifecycle, fee-budget conservation and the wallet     *)
(* signing lane. Snapshot 127188a (scratchpad/beyond). Lines cited below.  *)
(*                                                                         *)
(* Bind     server/main/sponsored.ts:570-693. One transaction: checkLane   *)
(*          (payments/operations.ts:245-258) + live_operation index        *)
(*          (db/migrations/001-payments.sql:156-158), capacity check       *)
(*          (:633), persistSponsored inserts signed_attempts 'queued' and  *)
(*          sets operations 'signed' (submission/persist.ts:87-117), then  *)
(*          sponsor_budget.reserved += ceiling and wallet_budget.reserved  *)
(*          += ceiling (:679-689).                                         *)
(* Include  the chain mines our exact hash (success or revert) before      *)
(*          validBefore. Not fair unless OUTAGE=FALSE (then the            *)
(*          broadcaster always lands it unless the nonce was taken).       *)
(* TakeNonce ("take" \in ATTACK) the owner's passkey signs a competing Tempo tx on    *)
(*          the same 2D lane (nonceKey 1, server/main/config.ts:59) with a *)
(*          fee bump; it replaces ours and consumes the nonce.             *)
(* Effect   ("effect" \in ATTACK) an indexed same-amount transfer from the sender (or   *)
(*          the controller ref) in the validity window: the fourth clause  *)
(*          of storage/retirement.ts:56-74.                                *)
(* Late     a finalized block at/after validBefore exists (monotone time). *)
(* Stall    outbox claim marks an expired / 10x-failed attempt 'stalled'   *)
(*          and the operation 'unknown' (storage/outbox.ts:127-131,196-206)*)
(* Post     postSponsored closes the attempt WHERE closed_at IS NULL and   *)
(*          releases both reservations once (storage/sponsored-receipt.ts  *)
(*          :282-305), reached from finish (outbox.ts:181-191) or from the *)
(*          stalled poll / scanner reconcile (outbox.ts:213-248).          *)
(* Retire   retirementPage (storage/retirement.ts:147-225) on a stalled,   *)
(*          unconflicted attempt once the settlement pin is past           *)
(*          validBefore (chain/absence.ts -> server/chain/absence.ts:123): *)
(*          included -> retirement_conflicts 'included' (absence.ts:80);   *)
(*          nonce moved -> retirement_conflicts 'nonce' (absence.ts:89);   *)
(*          absent+effect -> retirement_effects, no change (:195-206);     *)
(*          absent -> retire(): absent_attempts, release, attempt and      *)
(*          operation 'expired' (:93-145). A conflict row removes the      *)
(*          attempt from every later snapshot (:31).                       *)
(* FIX      the proposed change: a nonce conflict or an absent attempt     *)
(*          with an effect witness closes the attempt and releases both    *)
(*          reservations (the hash can never land: walked blocks never     *)
(*          held it and the lane nonce is consumed or validBefore passed). *)
(*          The operation is 'expired' when no effect was seen, otherwise  *)
(*          it stays 'unknown' for the operator and admit() stops counting *)
(*          it (operations.ts:267-273).                                    *)
(* Abstractions: queued/submitted/unknown attempt states are one 'queued'; *)
(* ceilings are the attempt index (1 or 2) so sums are not trivial; one    *)
(* sponsor float row; one budget day.                                      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Wallets, K, Cap, FIX, ATTACK, OUTAGE, OwnedCap, FixOwned, StrangersOverflow, FixStrangers

Attempts == Wallets \X (1..K)
Owner(a) == a[1]
Ceil(a) == a[2]

OpenStates   == {"queued", "stalled"}
ClosedStates == {"finalized", "reverted", "expired", "superseded"}
AttStates    == {"none"} \cup OpenStates \cup ClosedStates
OpStates     == {"none", "signed", "unknown", "finalized", "failed", "expired"}
Chain        == {"pending", "success", "revert", "taken"}

VARIABLES att, op, chain, late, effect, conflict, effrow, float, wres, releases

vars == <<att, op, chain, late, effect, conflict, effrow, float, wres, releases>>

Open(a) == att[a] \in OpenStates

RECURSIVE SumC(_)
SumC(S) == IF S = {} THEN 0 ELSE LET x == CHOOSE y \in S : TRUE IN Ceil(x) + SumC(S \ {x})

Init ==
  /\ att = [a \in Attempts |-> "none"]
  /\ op = [a \in Attempts |-> "none"]
  /\ chain = [a \in Attempts |-> "pending"]
  /\ late = [a \in Attempts |-> FALSE]
  /\ effect = [a \in Attempts |-> FALSE]
  /\ conflict = [a \in Attempts |-> "none"]
  /\ effrow = [a \in Attempts |-> FALSE]
  /\ float = 0
  /\ wres = [w \in Wallets |-> 0]
  /\ releases = [a \in Attempts |-> 0]

Release(a) ==
  /\ float' = float - Ceil(a)
  /\ wres' = [wres EXCEPT ![Owner(a)] = @ - Ceil(a)]
  /\ releases' = [releases EXCEPT ![a] = @ + 1]

OwnedCount(w) ==
  Cardinality({a \in Attempts :
    Owner(a) = w /\ op[a] \in {"signed", "unknown"} /\ ~(FixOwned /\ att[a] \in ClosedStates)})

Bind(a) ==
  /\ att[a] = "none"
  /\ \A j \in 1..(Ceil(a) - 1) : att[<<Owner(a), j>>] \in ClosedStates
  /\ ~\E b \in Attempts : Owner(b) = Owner(a) /\ Open(b)
  /\ OwnedCount(Owner(a)) < OwnedCap
  /\ float + Ceil(a) <= Cap
  /\ att' = [att EXCEPT ![a] = "queued"]
  /\ op' = [op EXCEPT ![a] = "signed"]
  /\ float' = float + Ceil(a)
  /\ wres' = [wres EXCEPT ![Owner(a)] = @ + Ceil(a)]
  /\ UNCHANGED <<chain, late, effect, conflict, effrow, releases>>

Include(a) ==
  /\ Open(a) /\ chain[a] = "pending" /\ ~late[a]
  /\ \E r \in {"success", "revert"} : chain' = [chain EXCEPT ![a] = r]
  /\ UNCHANGED <<att, op, late, effect, conflict, effrow, float, wres, releases>>

TakeNonce(a) ==
  /\ "take" \in ATTACK /\ Open(a) /\ chain[a] = "pending" /\ ~late[a]
  /\ chain' = [chain EXCEPT ![a] = "taken"]
  /\ UNCHANGED <<att, op, late, effect, conflict, effrow, float, wres, releases>>

Effect(a) ==
  /\ "effect" \in ATTACK /\ Open(a) /\ ~late[a] /\ ~effect[a]
  /\ effect' = [effect EXCEPT ![a] = TRUE]
  /\ UNCHANGED <<att, op, chain, late, conflict, effrow, float, wres, releases>>

Late(a) ==
  /\ att[a] # "none" /\ ~late[a]
  /\ OUTAGE \/ chain[a] # "pending"
  /\ late' = [late EXCEPT ![a] = TRUE]
  /\ UNCHANGED <<att, op, chain, effect, conflict, effrow, float, wres, releases>>

Stall(a) ==
  /\ att[a] = "queued"
  /\ att' = [att EXCEPT ![a] = "stalled"]
  /\ op' = [op EXCEPT ![a] = "unknown"]
  /\ UNCHANGED <<chain, late, effect, conflict, effrow, float, wres, releases>>

Post(a) ==
  /\ Open(a) /\ chain[a] \in {"success", "revert"}
  /\ att' = [att EXCEPT ![a] = IF chain[a] = "success" THEN "finalized" ELSE "reverted"]
  /\ op' = [op EXCEPT ![a] = IF chain[a] = "success" THEN "finalized" ELSE "failed"]
  /\ Release(a)
  /\ UNCHANGED <<chain, late, effect, conflict, effrow>>

Close(a, s, o) ==
  /\ att' = [att EXCEPT ![a] = s]
  /\ op' = [op EXCEPT ![a] = o]
  /\ Release(a)

Retire(a) ==
  /\ att[a] = "stalled" /\ op[a] = "unknown" /\ conflict[a] = "none" /\ late[a]
  /\ CASE chain[a] \in {"success", "revert"} ->
            /\ conflict' = [conflict EXCEPT ![a] = "included"]
            /\ UNCHANGED <<att, op, float, wres, releases, effrow>>
       [] chain[a] = "taken" ->
            /\ conflict' = [conflict EXCEPT ![a] = "nonce"]
            /\ IF FIX /\ (~StrangersOverflow \/ FixStrangers)
               THEN Close(
                      a,
                      "superseded",
                      IF effect[a] \/ (~FixOwned /\ OwnedCap < K) THEN "unknown" ELSE "expired"
                    )
               ELSE UNCHANGED <<att, op, float, wres, releases>>
            /\ UNCHANGED effrow
       [] chain[a] = "pending" /\ effect[a] ->
            /\ ~effrow[a]
            /\ effrow' = [effrow EXCEPT ![a] = TRUE]
            /\ IF FIX THEN Close(a, "expired", "unknown")
                      ELSE UNCHANGED <<att, op, float, wres, releases>>
            /\ UNCHANGED conflict
       [] OTHER ->
            /\ Close(a, "expired", "expired")
            /\ UNCHANGED <<conflict, effrow>>
  /\ UNCHANGED <<chain, late, effect>>

User(a) == Bind(a) \/ TakeNonce(a) \/ Effect(a)
System(a) == Include(a) \/ Late(a) \/ Stall(a) \/ Post(a) \/ Retire(a)

Next == \E a \in Attempts : User(a) \/ System(a)

Fairness ==
  \A a \in Attempts :
    /\ WF_vars(Late(a)) /\ WF_vars(Stall(a)) /\ WF_vars(Post(a)) /\ WF_vars(Retire(a))
    /\ (~OUTAGE => WF_vars(Include(a)))

Spec == Init /\ [][Next]_vars /\ Fairness

(* ---------------- safety ---------------- *)
TypeOK ==
  /\ att \in [Attempts -> AttStates] /\ op \in [Attempts -> OpStates]
  /\ chain \in [Attempts -> Chain] /\ late \in [Attempts -> BOOLEAN]
  /\ float \in 0..Cap /\ wres \in [Wallets -> Nat] /\ releases \in [Attempts -> 0..1]

\* sponsor_budget.reserved and wallet_budget.reserved equal the open ceilings.
Conservation ==
  /\ float = SumC({a \in Attempts : Open(a)})
  /\ \A w \in Wallets : wres[w] = SumC({a \in Attempts : Owner(a) = w /\ Open(a)})

\* Each attempt releases exactly once, exactly when it closes.
OnceRelease == \A a \in Attempts : (releases[a] = 1) <=> (att[a] \in ClosedStates)

\* One open attempt per wallet (live_operation + checkLane).
OneLane == \A w \in Wallets : Cardinality({a \in Attempts : Owner(a) = w /\ Open(a)}) <= 1

\* Retirement never frees a reservation that the chain could still charge.
NoEarlyRelease ==
  \A a \in Attempts : att[a] \in {"expired", "superseded"} =>
                        late[a] /\ chain[a] \in {"pending", "taken"}

\* A charged hash is always posted as charged, never as retired.
ChargedIsPosted ==
  \A a \in Attempts : (chain[a] \in {"success", "revert"} /\ ~Open(a)) =>
                        att[a] \in {"finalized", "reverted"}

Safety == TypeOK /\ Conservation /\ OnceRelease /\ OneLane /\ NoEarlyRelease /\ ChargedIsPosted

\* Allowed transitions for a DB trigger on signed_attempts.state / operations.state.
AttStep(s, t) ==
  \/ s = t
  \/ s = "none" /\ t = "queued"
  \/ s = "queued" /\ t \in {"stalled", "finalized", "reverted"}
  \/ s = "stalled" /\ t \in {"finalized", "reverted", "expired", "superseded"}
OpStep(s, t) ==
  \/ s = t
  \/ s = "none" /\ t = "signed"
  \/ s = "signed" /\ t \in {"unknown", "finalized", "failed"}
  \/ s = "unknown" /\ t \in {"finalized", "failed", "expired"}
Transitions == [][\A a \in Attempts : AttStep(att[a], att'[a]) /\ OpStep(op[a], op'[a])]_vars

(* ---------------- liveness ---------------- *)
\* Every bound attempt eventually leaves the lane (the wallet can sign again).
LaneFrees == \A a \in Attempts : Open(a) ~> ~Open(a)
\* The sponsor float eventually holds no reservation for a dead attempt.
FloatDrains == <>[](float = 0)
\* admit() eventually counts no operation of this run as open work.
Counted(a) == op[a] \in {"signed", "unknown"} /\ ~(FIX /\ att[a] \in ClosedStates)
WorkDrains == <>[](\A a \in Attempts : ~Counted(a))
\* Per-wallet owned cap: closed fenced unknown ops must never permanently lock out a wallet.
WalletNotLockedOut ==
  \A w \in Wallets : (\A a \in Attempts : Owner(a) = w => ~Open(a)) => OwnedCount(w) < OwnedCap
=============================================================================
