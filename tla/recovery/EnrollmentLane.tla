--------------------------- MODULE EnrollmentLane ---------------------------
(***************************************************************************)
(* Enrollment (native upgrade A -> A:2,H:1,C:1) for ONE wallet, with the   *)
(* stores that hold its real state :                                      *)
(*                                                                         *)
(*  recovery.operation.phase (source NULL)  recovery-service/workflow.ts   *)
(*     sign-upgrade -> uncertain (:116) -> sealed (:153-163, repair.ts:63)  *)
(*     -> enrolled (:205-216); expired only from sign-upgrade (:390)       *)
(*  onboarding unique index (wallet,generation) WHERE phase NOT IN         *)
(*     (refused,expired,used)                operations.sql:34-35          *)
(*  intake.enroll expires only setup phases  intake.ts:58-63               *)
(*  ledger recovery_signers H row, UNIQUE(wallet,role), pinned, inserted   *)
(*     with the sponsor packet               bridge/journal.ts:163,        *)
(*                                           004-wallet-recovery.sql:3-17  *)
(*  wallet authority resolver: H row present -> phase 'enrolled' ->        *)
(*     currentConfig must match on chain     main/payment-authority.ts:    *)
(*                                           86-97,125-129; used by login  *)
(*                                           identity/index.ts:257 and     *)
(*                                           every session read            *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Workers, Attempts,  \* e.g. {w1,w2}, 1..2
          Fixed               \* TRUE models fix/recovery-lapse

Phases == {"idle","setup","sign-upgrade","uncertain","sealed","enrolled","expired","refused"}
Txs    == {"none","pool","included","final"}

VARIABLES ph, expired, packet, hRow, tx, txOk, chainCfg, journal, pc, tgt

vars == <<ph, expired, packet, hRow, tx, txOk, chainCfg, journal, pc, tgt>>

TypeOK ==
  /\ ph \in [Attempts -> Phases] /\ expired \in [Attempts -> BOOLEAN]
  /\ packet \in [Attempts -> {"none","saved","settled","lapsed"}] /\ hRow \in BOOLEAN
  /\ tx \in [Attempts -> Txs] /\ txOk \in [Attempts -> BOOLEAN]
  /\ chainCfg \in {"primitive","enrolled"} /\ journal \in {"none","verified"}
  /\ pc \in [Workers -> {"idle","sponsor","seal"}] /\ tgt \in [Workers -> Attempts]

Init ==
  /\ ph = [e \in Attempts |-> "idle"] /\ expired = [e \in Attempts |-> FALSE]
  /\ packet = [e \in Attempts |-> "none"] /\ hRow = FALSE
  /\ tx = [e \in Attempts |-> "none"] /\ txOk = [e \in Attempts |-> FALSE]
  /\ chainCfg = "primitive" /\ journal = "none"
  /\ pc = [w \in Workers |-> "idle"] /\ tgt = [w \in Workers |-> CHOOSE e \in Attempts : TRUE]

\* payment-authority.ts loadState/read: the wallet resolves (A can log in and
\* use its sessions) unless an H row exists while the chain is still primitive.
ALoginOK == ~hRow \/ chainCfg = "enrolled"

Setup == {"setup","sign-upgrade","uncertain","sealed","enrolled"}   \* onboarding-index members

\* intake.ts:44-93 enroll(): needs a live original-A session, no journal
\* enrollment row; expires stale SETUP phases only, then inserts.
NewEnroll(e) ==
  /\ ph[e] = "idle" /\ \A q \in Attempts : q < e => ph[q] # "idle"
  /\ ALoginOK /\ journal = "none" /\ chainCfg = "primitive"
  /\ LET swept == [q \in Attempts |-> IF ph[q] = "setup" /\ expired[q] THEN "expired" ELSE ph[q]]
     IN /\ \A q \in Attempts \ {e} : swept[q] \notin Setup
        /\ ph' = [swept EXCEPT ![e] = "setup"]
  /\ UNCHANGED <<expired, packet, hRow, tx, txOk, chainCfg, journal, pc, tgt>>

Approve(e) ==                                  \* A signs the native upgrade
  /\ ph[e] = "setup" /\ ~expired[e]
  /\ ph' = [ph EXCEPT ![e] = "sign-upgrade"]
  /\ UNCHANGED <<expired, packet, hRow, tx, txOk, chainCfg, journal, pc, tgt>>

Expire(e) ==                                   \* now >= validBefore
  /\ ph[e] # "idle" /\ ~expired[e]
  /\ expired' = [expired EXCEPT ![e] = TRUE]
  /\ UNCHANGED <<ph, packet, hRow, tx, txOk, chainCfg, journal, pc, tgt>>

\* workflow.ts tick(): sign-upgrade -> expired, or seal(): commit 'uncertain'
\* BEFORE asking the ledger for the sponsor signature.
TickSignUpgrade(w, e) ==
  /\ pc[w] = "idle" /\ ph[e] = "sign-upgrade"
  /\ IF expired[e]
     THEN ph' = [ph EXCEPT ![e] = "expired"] /\ UNCHANGED <<pc, tgt>>
     ELSE /\ ph' = [ph EXCEPT ![e] = "uncertain"]
          /\ pc' = [pc EXCEPT ![w] = "sponsor"] /\ tgt' = [tgt EXCEPT ![w] = e]
  /\ UNCHANGED <<expired, packet, hRow, tx, txOk, chainCfg, journal>>

\* bridge/journal.ts:98-215: an existing packet for this id is returned;
\* otherwise reserveRecoverySigner inserts the H row (unique per wallet) with
\* the packet and fee reservation, or the ledger refuses (budget, policy,
\* lane, existing H).
WSponsor(w) ==
  LET e == tgt[w] IN
  /\ pc[w] = "sponsor"
  /\ \/ /\ packet[e] # "none" \/ ~hRow
        /\ packet' = [packet EXCEPT ![e] = IF @ = "none" THEN "saved" ELSE @]
        /\ hRow' = TRUE
        /\ \/ pc' = [pc EXCEPT ![w] = "seal"]
           \/ pc' = [pc EXCEPT ![w] = "idle"]         \* reply lost after commit
     \/ /\ pc' = [pc EXCEPT ![w] = "idle"]            \* refused
        /\ UNCHANGED <<packet, hRow>>
  /\ UNCHANGED <<ph, expired, tx, txOk, chainCfg, journal, tgt>>

WSeal(w) ==
  LET e == tgt[w] IN
  /\ pc[w] = "seal"
  /\ ph' = IF ph[e] = "uncertain" THEN [ph EXCEPT ![e] = "sealed"] ELSE ph
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<expired, packet, hRow, tx, txOk, chainCfg, journal, tgt>>

\* recovery-runtime/repair.ts:23-82: only while o.expires_ms > now.
Repair(e) ==
  /\ ph[e] = "uncertain" /\ ~expired[e] /\ packet[e] = "saved"
  /\ ph' = [ph EXCEPT ![e] = "sealed"]
  /\ UNCHANGED <<expired, packet, hRow, tx, txOk, chainCfg, journal, pc, tgt>>

\* workflow.ts:168-217 settleUpgrade()
Settle(w, e) ==
  /\ pc[w] = "idle" /\ ph[e] = "sealed"
  /\ \/ /\ tx[e] = "final" /\ txOk[e]
        /\ journal' = "verified" /\ ph' = [ph EXCEPT ![e] = "enrolled"] /\ UNCHANGED tx
     \/ /\ tx[e] = "final" /\ ~txOk[e]
        /\ ph' = [ph EXCEPT ![e] = "refused"] /\ UNCHANGED <<journal, tx>>
     \/ /\ tx[e] \in {"none","pool"} /\ ~expired[e]    \* rebroadcast in window
        /\ tx' = [tx EXCEPT ![e] = "pool"] /\ UNCHANGED <<journal, ph>>
     \/ /\ Fixed /\ tx[e] \in {"none","pool"} /\ expired[e]   \* lapse proof (workflow.ts)
        /\ ph' = [ph EXCEPT ![e] = "expired"] /\ UNCHANGED <<journal, tx>>
     \/ /\ tx[e] \in {"none","pool","included"}         \* receipt missing or not final
        /\ ~(tx[e] \in {"none","pool"} /\ ~expired[e])
        /\ ~(Fixed /\ tx[e] \in {"none","pool"} /\ expired[e])
        /\ UNCHANGED <<journal, ph, tx>>
  /\ UNCHANGED <<expired, packet, hRow, txOk, chainCfg, pc, tgt>>

\* workflow.ts settleUncertain(): past the window, A's nonce unconsumed expires the setup.
TickUncertain(w, e) ==
  /\ Fixed /\ pc[w] = "idle" /\ ph[e] = "uncertain" /\ expired[e] /\ tx[e] \in {"none","pool"}
  /\ ph' = [ph EXCEPT ![e] = "expired"]
  /\ UNCHANGED <<expired, packet, hRow, tx, txOk, chainCfg, journal, pc, tgt>>

\* recovery-bridge/lapse.ts: the ledger lapses the packet and deletes its H row.
LedgerLapse(e) ==
  /\ Fixed /\ packet[e] = "saved" /\ expired[e] /\ tx[e] \in {"none","pool"}
  /\ packet' = [packet EXCEPT ![e] = "lapsed"] /\ hRow' = FALSE
  /\ UNCHANGED <<ph, expired, tx, txOk, chainCfg, journal, pc, tgt>>

Include(e) ==
  /\ tx[e] = "pool" /\ ~expired[e]
  /\ tx' = [tx EXCEPT ![e] = "included"]
  /\ \/ txOk' = [txOk EXCEPT ![e] = (chainCfg = "primitive")]
     \/ txOk' = [txOk EXCEPT ![e] = FALSE]
  /\ UNCHANGED <<ph, expired, packet, hRow, chainCfg, journal, pc, tgt>>

Drop(e) ==
  /\ tx[e] = "pool" /\ tx' = [tx EXCEPT ![e] = "none"]
  /\ UNCHANGED <<ph, expired, packet, hRow, txOk, chainCfg, journal, pc, tgt>>

Finalize(e) ==
  /\ tx[e] = "included" /\ tx' = [tx EXCEPT ![e] = "final"]
  /\ chainCfg' = IF txOk[e] THEN "enrolled" ELSE chainCfg
  /\ packet' = [packet EXCEPT ![e] = "settled"]
  /\ hRow' = IF Fixed /\ ~txOk[e] THEN FALSE ELSE hRow   \* a finalized revert releases H
  /\ UNCHANGED <<ph, expired, txOk, journal, pc, tgt>>

Crash(w) == /\ pc[w] # "idle" /\ pc' = [pc EXCEPT ![w] = "idle"]
            /\ UNCHANGED <<ph, expired, packet, hRow, tx, txOk, chainCfg, journal, tgt>>

WorkerStep(w) == \/ \E e \in Attempts : TickSignUpgrade(w, e) \/ Settle(w, e) \/ TickUncertain(w, e)
                 \/ WSponsor(w) \/ WSeal(w)

Next == \/ \E w \in Workers : WorkerStep(w) \/ Crash(w)
        \/ \E e \in Attempts : \/ NewEnroll(e) \/ Approve(e) \/ Expire(e) \/ Repair(e)
                               \/ Include(e) \/ Drop(e) \/ Finalize(e) \/ LedgerLapse(e)

Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ \A w \in Workers : WF_vars(WorkerStep(w)) /\ SF_vars(WSeal(w))
                 /\ \A e \in Attempts : WF_vars(Expire(e)) /\ WF_vars(Repair(e))
                                        /\ WF_vars(Finalize(e)) /\ WF_vars(LedgerLapse(e))

-----------------------------------------------------------------------------
EnrolledOnChain == journal = "verified" => chainCfg = "enrolled"

\* An attempt whose window passed with nothing included can never land.
Dead(e) == expired[e] /\ tx[e] \in {"none","pool"}
Settled(e) == ph[e] \in {"idle","expired","refused","enrolled"} \/ Dead(e)
Quiet == \A e \in Attempts : Settled(e)

\* Once nothing can still land, A must be able to log in (it is still the
\* only owner on chain).
ALoginAfterFailedEnroll == (Quiet /\ chainCfg = "primitive") => ALoginOK

\* A failed attempt must not hold the onboarding index forever.
NoStrandedEnrollment == (\A w \in Workers : pc[w] = "idle") =>
                          \A e \in Attempts : ~(ph[e] \in {"uncertain","sealed"} /\ Dead(e))

\* An expired setup phase counts as ended: intake.ts:58-63 sweeps it on the next enroll.
\* Once nothing can still land, A eventually signs in again and a new enrollment can start.
LoginRecovers == [](Quiet /\ chainCfg = "primitive"
                     => <>(ALoginOK /\ \A e \in Attempts : ph[e] \notin {"uncertain","sealed"}))

AttemptsEnd == \A e \in Attempts :
                 (ph[e] # "idle") ~> (ph[e] \in {"enrolled","expired","refused"}
                                      \/ (ph[e] = "setup" /\ expired[e]))
=============================================================================
