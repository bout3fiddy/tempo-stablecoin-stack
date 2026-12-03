---------------------------- MODULE PromotionLane ----------------------------
(***************************************************************************)
(* Promotion of a limited B to B:2 for ONE recovered wallet.               *)
(*                                                                         *)
(*  recovery.promotion.phase review->claimed->signing->sealed->            *)
(*     {recorded,reverted}; expired only from review/claimed/signing, and  *)
(*     only when the NEXT attempt is opened  recovery-promotion/journal.sql *)
(*                                           :17-53, journal.ts:171-174    *)
(*  promotion_active UNIQUE(source) WHERE phase NOT IN (expired,reverted)  *)
(*  claim/takeClaim/seal                     recovery-promotion/workflow.ts *)
(*  repair: signing -> sealed by ledger lookup, no window check            *)
(*                                           recovery-runtime/promotion-    *)
(*                                           repair.ts                     *)
(*  ledger sponsor refuses while ANY unsettled promotion packet exists for *)
(*  the wallet; packets settle only on inclusion                           *)
(*                                           bridge/promotion-ledger.ts:    *)
(*                                           126-186, promotion-delivery.ts *)
(*                                           :83-85                        *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Attempts,  \* e.g. 1..2
          Fixed      \* TRUE models fix/recovery-lapse

Phases == {"none","review","claimed","signing","sealed","recorded","reverted","expired","lapsed"}

VARIABLES phase, expired, packet, kms, tx, txOk, promoted, pc, cur

vars == <<phase, expired, packet, kms, tx, txOk, promoted, pc, cur>>

TypeOK == /\ phase \in [Attempts -> Phases] /\ expired \in [Attempts -> BOOLEAN]
          /\ packet \in [Attempts -> {"none","saved","settled","lapsed"}]
          /\ kms \in [Attempts -> 0..2]
          /\ tx \in [Attempts -> {"none","pool","included","final"}]
          /\ txOk \in [Attempts -> BOOLEAN] /\ promoted \in BOOLEAN
          /\ pc \in {"idle","kms","sponsor","seal"} /\ cur \in Attempts

Init == /\ phase = [a \in Attempts |-> "none"] /\ expired = [a \in Attempts |-> FALSE]
        /\ packet = [a \in Attempts |-> "none"] /\ kms = [a \in Attempts |-> 0]
        /\ tx = [a \in Attempts |-> "none"] /\ txOk = [a \in Attempts |-> FALSE]
        /\ promoted = FALSE /\ pc = "idle" /\ cur = CHOOSE a \in Attempts : TRUE

Open == {"review","claimed","signing","sealed","recorded"}   \* promotion_active members

\* journal.ts insert(): sweep live attempts whose window passed, then insert.
OpenAttempt(a) ==
  /\ phase[a] = "none" /\ \A q \in Attempts : q < a => phase[q] # "none"
  /\ ~promoted
  /\ LET swept == [q \in Attempts |->
                    IF phase[q] \in {"review","claimed","signing"} /\ expired[q]
                    THEN "expired" ELSE phase[q]]
     IN /\ \A q \in Attempts \ {a} : swept[q] \notin Open
        /\ phase' = [swept EXCEPT ![a] = "review"]
  /\ UNCHANGED <<expired, packet, kms, tx, txOk, promoted, pc, cur>>

Expire(a) == /\ phase[a] # "none" /\ ~expired[a]
             /\ expired' = [expired EXCEPT ![a] = TRUE]
             /\ UNCHANGED <<phase, packet, kms, tx, txOk, promoted, pc, cur>>

\* claim (B + H proofs) then takeClaim: review -> claimed -> signing, then KMS.
Claim(a) == /\ phase[a] = "review" /\ ~expired[a]
            /\ phase' = [phase EXCEPT ![a] = "claimed"]
            /\ UNCHANGED <<expired, packet, kms, tx, txOk, promoted, pc, cur>>
TakeClaim(a) == /\ pc = "idle" /\ phase[a] = "claimed" /\ ~expired[a]
                /\ phase' = [phase EXCEPT ![a] = "signing"]
                /\ pc' = "kms" /\ cur' = a
                /\ UNCHANGED <<expired, packet, kms, tx, txOk, promoted>>
WKms == /\ pc = "kms"
        /\ IF phase[cur] = "signing" /\ ~expired[cur]
           THEN kms' = [kms EXCEPT ![cur] = @ + 1] /\ pc' = "sponsor"
           ELSE pc' = "idle" /\ UNCHANGED kms
        /\ UNCHANGED <<phase, expired, packet, tx, txOk, promoted, cur>>
LedgerFree(a) == \A q \in Attempts \ {a} : packet[q] # "saved"
WSponsor ==
  /\ pc = "sponsor"
  /\ \/ /\ (packet[cur] = "saved" \/ (packet[cur] = "none" /\ LedgerFree(cur)))
        /\ ~expired[cur]                                   \* insert needs now < validBefore
        /\ packet' = [packet EXCEPT ![cur] = "saved"]
        /\ \/ pc' = "seal"
           \/ pc' = "idle"                                 \* reply lost after commit
     \/ /\ pc' = "idle" /\ UNCHANGED packet                \* refused
  /\ UNCHANGED <<phase, expired, kms, tx, txOk, promoted, cur>>
WSeal == /\ pc = "seal"
         /\ phase' = IF phase[cur] = "signing" /\ ~expired[cur]
                     THEN [phase EXCEPT ![cur] = "sealed"] ELSE phase
         /\ pc' = "idle"
         /\ UNCHANGED <<expired, packet, kms, tx, txOk, promoted, cur>>
Repair(a) == /\ phase[a] = "signing" /\ packet[a] = "saved"   \* no window check
             /\ phase' = [phase EXCEPT ![a] = "sealed"]
             /\ UNCHANGED <<expired, packet, kms, tx, txOk, promoted, pc, cur>>
Crash == /\ pc # "idle" /\ pc' = "idle"
         /\ UNCHANGED <<phase, expired, packet, kms, tx, txOk, promoted, cur>>

\* workflow.ts advance(): broadcast while pending (fresh() fails after the
\* window), record/revert on a finalized receipt.
Advance(a) ==
  /\ phase[a] = "sealed"
  /\ \/ /\ tx[a] = "final"
        /\ phase' = [phase EXCEPT ![a] = IF txOk[a] THEN "recorded" ELSE "reverted"]
        /\ promoted' = (promoted \/ txOk[a]) /\ UNCHANGED tx
     \/ /\ tx[a] = "none" /\ ~expired[a]
        /\ tx' = [tx EXCEPT ![a] = "pool"] /\ UNCHANGED <<phase, promoted>>
     \/ /\ Fixed /\ tx[a] \in {"none","pool"} /\ expired[a]   \* lapse proof (workflow.ts)
        /\ phase' = [phase EXCEPT ![a] = "lapsed"] /\ UNCHANGED <<tx, promoted>>
  /\ UNCHANGED <<expired, packet, kms, txOk, pc, cur>>
Include(a) == /\ tx[a] = "pool" /\ ~expired[a]
              /\ tx' = [tx EXCEPT ![a] = "included"]
              /\ \/ txOk' = [txOk EXCEPT ![a] = TRUE] \/ txOk' = [txOk EXCEPT ![a] = FALSE]
              /\ UNCHANGED <<phase, expired, packet, kms, promoted, pc, cur>>
Drop(a) == /\ tx[a] = "pool" /\ tx' = [tx EXCEPT ![a] = "none"]
           /\ UNCHANGED <<phase, expired, packet, kms, txOk, promoted, pc, cur>>
\* recovery-bridge/lapse.ts: the ledger's own absence proof resolves the packet.
LedgerLapse(a) == /\ Fixed /\ packet[a] = "saved" /\ expired[a] /\ tx[a] \in {"none","pool"}
                  /\ packet' = [packet EXCEPT ![a] = "lapsed"]
                  /\ UNCHANGED <<phase, expired, kms, tx, txOk, promoted, pc, cur>>
Finalize(a) == /\ tx[a] = "included" /\ tx' = [tx EXCEPT ![a] = "final"]
               /\ packet' = [packet EXCEPT ![a] = "settled"]
               /\ UNCHANGED <<phase, expired, kms, txOk, promoted, pc, cur>>

Next == \/ WKms \/ WSponsor \/ WSeal \/ Crash
        \/ \E a \in Attempts : \/ OpenAttempt(a) \/ Expire(a) \/ Claim(a) \/ TakeClaim(a)
                               \/ Repair(a) \/ Advance(a) \/ Include(a) \/ Drop(a)
                               \/ Finalize(a) \/ LedgerLapse(a)
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ SF_vars(WKms) /\ SF_vars(WSponsor) /\ SF_vars(WSeal)
            /\ \A a \in Attempts : /\ WF_vars(Expire(a)) /\ WF_vars(Advance(a))
                                   /\ WF_vars(Finalize(a)) /\ WF_vars(LedgerLapse(a))

-----------------------------------------------------------------------------
OneSignature == \A a \in Attempts : kms[a] <= 1
RecordedOnChain == \A a \in Attempts : phase[a] = "recorded" => tx[a] = "final" /\ txOk[a]

\* After every opened attempt is over (ended, or its window passed with
\* nothing included), the next explicit attempt must be able to reach the
\* ledger: no live index entry and no unsettled packet.
Dead(a) == expired[a] /\ tx[a] \in {"none","pool"}
Quiet == pc = "idle" /\ \A a \in Attempts : phase[a] \in {"none","expired","reverted"} \/ Dead(a)
NextAttemptCanSucceed ==
  (Quiet /\ ~promoted) =>
    \A a \in Attempts : packet[a] # "saved" /\ (phase[a] \in Open => phase[a] \in {"review","claimed","signing"} /\ expired[a])

\* After every attempt is over, the wallet eventually admits the next one.
Clear == \A a \in Attempts : packet[a] # "saved"
                           /\ (phase[a] \in Open => phase[a] \in {"review","claimed","signing"} /\ expired[a])
NextAttemptRecovers == [](Quiet /\ ~promoted => <>(Clear \/ promoted))
=============================================================================
