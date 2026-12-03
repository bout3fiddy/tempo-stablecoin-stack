----------------------------- MODULE IssuerLane -----------------------------
(***************************************************************************)
(* One funded deposit: mint_jobs.state, operations.state and the issuance  *)
(* signed_attempts.state under every writer, to check (a) H3: the unguarded*)
(* writes in postMint/afterRevert are safe because an open issuance attempt*)
(* always has a 'bound' job, (b) a proposed transition trigger admits every*)
(* existing write, (c) H8: a settlement gap has no exit. Snapshot 127188a.  *)
(*                                                                         *)
(* Bind     issuance.ts:133-189 + persist :29-67: job ready->bound, op     *)
(*          funded->queued, attempt inserted 'queued'. Requires every      *)
(*          earlier attempt reverted-closed or proven absent               *)
(*          (issuance.ts:141-145, migration.ts:57-66 require_issuer_absence)*)
(* Progress finish 'submitted' (storage/outbox.ts:196-206).                *)
(* Stall    claim stall / finish stalled -> attempt 'stalled', op 'unknown'*)
(*          (outbox.ts:127-131,196-206).                                   *)
(* Include  the chain mines the mint: success, revert, or a receipt whose  *)
(*          fee debit fails mintEvidence with UnverifiedIssuerFee          *)
(*          (server/chain/finality.ts:89-124) when BADFEE.                 *)
(* PostMint postMint (storage/receipts.ts:14-101): success -> attempt      *)
(*          finalized, op finalized, job settled (:77-85, unguarded);      *)
(*          revert -> afterRevert (:110-135, unguarded): <3 reverts ->     *)
(*          op funded, job ready; else op unknown, job stalled,            *)
(*          incompatible_funding. Deletes its own gap (:33-37).            *)
(* Gap      reconcile on UnverifiedIssuerFee (outbox.ts:254-283):          *)
(*          settlement_gaps row, attempt stalled, op unknown.              *)
(* Retire   retireIssuer (storage/retirement.ts:270-364): stalled, bound,  *)
(*          no gap, not quarantined, past validBefore, nonce unconsumed    *)
(*          -> issuer_absences, attempt expired, job ready (guarded on     *)
(*          'bound'), op funded.                                           *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS N, MaxReverts, BADFEE

Idx == 1..N
OpenA == {"queued", "stalled"}
Closed == {"finalized", "reverted", "expired"}

VARIABLES job, op, att, chain, late, gap, quarantined

vars == <<job, op, att, chain, late, gap, quarantined>>

Open(i) == att[i] \in OpenA
Reverts == Cardinality({i \in Idx : att[i] = "reverted"})

Init ==
  /\ job = "ready" /\ op = "funded" /\ quarantined = FALSE
  /\ att = [i \in Idx |-> "none"] /\ chain = [i \in Idx |-> "pending"]
  /\ late = [i \in Idx |-> FALSE] /\ gap = [i \in Idx |-> FALSE]

Bind(i) ==
  /\ job = "ready" /\ op = "funded" /\ ~quarantined /\ att[i] = "none"
  /\ \A j \in 1..(i - 1) : att[j] \in {"reverted", "expired"}
  /\ job' = "bound" /\ op' = "queued" /\ att' = [att EXCEPT ![i] = "queued"]
  /\ UNCHANGED <<chain, late, gap, quarantined>>

Progress(i) ==
  /\ att[i] = "queued" /\ op \in {"queued", "submitted"}
  /\ op' = "submitted"
  /\ UNCHANGED <<job, att, chain, late, gap, quarantined>>

Stall(i) ==
  /\ att[i] = "queued"
  /\ att' = [att EXCEPT ![i] = "stalled"] /\ op' = "unknown"
  /\ UNCHANGED <<job, chain, late, gap, quarantined>>

Include(i) ==
  /\ Open(i) /\ chain[i] = "pending" /\ ~late[i]
  /\ \E r \in IF BADFEE THEN {"success", "revert", "badfee"} ELSE {"success", "revert"} :
       chain' = [chain EXCEPT ![i] = r]
  /\ UNCHANGED <<job, op, att, late, gap, quarantined>>

Late(i) ==
  /\ att[i] # "none" /\ ~late[i]
  /\ late' = [late EXCEPT ![i] = TRUE]
  /\ UNCHANGED <<job, op, att, chain, gap, quarantined>>

PostMint(i) ==
  /\ Open(i) /\ chain[i] \in {"success", "revert"}
  /\ gap' = [gap EXCEPT ![i] = FALSE]
  /\ IF chain[i] = "success"
     THEN /\ att' = [att EXCEPT ![i] = "finalized"] /\ op' = "finalized" /\ job' = "settled"
          /\ UNCHANGED quarantined
     ELSE /\ att' = [att EXCEPT ![i] = "reverted"]
          /\ IF Reverts + 1 < MaxReverts
             THEN op' = "funded" /\ job' = "ready" /\ UNCHANGED quarantined
             ELSE op' = "unknown" /\ job' = "stalled" /\ quarantined' = TRUE
  /\ UNCHANGED <<chain, late>>

Gap(i) ==
  /\ Open(i) /\ chain[i] = "badfee"
  /\ gap' = [gap EXCEPT ![i] = TRUE]
  /\ att' = [att EXCEPT ![i] = "stalled"] /\ op' = "unknown"
  /\ UNCHANGED <<job, chain, late, quarantined>>

Retire(i) ==
  /\ att[i] = "stalled" /\ op = "unknown" /\ job = "bound" /\ ~gap[i] /\ ~quarantined
  /\ late[i] /\ chain[i] = "pending"
  /\ att' = [att EXCEPT ![i] = "expired"] /\ job' = "ready" /\ op' = "funded"
  /\ UNCHANGED <<chain, late, gap, quarantined>>

Next == \E i \in Idx :
  Bind(i) \/ Progress(i) \/ Stall(i) \/ Include(i) \/ Late(i) \/ PostMint(i) \/ Gap(i) \/ Retire(i)

Spec == Init /\ [][Next]_vars /\
  \A i \in Idx : WF_vars(Bind(i)) /\ WF_vars(Late(i)) /\ WF_vars(Stall(i)) /\
                 WF_vars(PostMint(i)) /\ WF_vars(Gap(i)) /\ WF_vars(Retire(i))

(* H3: the unguarded job/op writes run only while the job is bound. *)
OpenMeansBound == \A i \in Idx : Open(i) => job = "bound"
BoundMeansOpen == job = "bound" => \E i \in Idx : Open(i)
OneOpen == Cardinality({i \in Idx : Open(i)}) <= 1
Safety == OpenMeansBound /\ BoundMeansOpen /\ OneOpen

(* Proposed trigger relations (self-loops allowed: writers repeat states). *)
JobStep(s, t) == s = t \/ (s = "ready" /\ t = "bound") \/ (s = "bound" /\ t \in {"ready", "settled", "stalled"})
AttStep(s, t) == s = t \/ (s = "none" /\ t = "queued") \/ (s = "queued" /\ t \in {"stalled", "finalized", "reverted"})
                 \/ (s = "stalled" /\ t \in {"finalized", "reverted", "expired"})
OpStep(s, t) == s = t \/ (s = "funded" /\ t = "queued")
                \/ (s \in {"queued", "submitted", "unknown"} /\ t \in {"submitted", "unknown", "finalized", "funded"})
Transitions == [][JobStep(job, job') /\ OpStep(op, op') /\ \A i \in Idx : AttStep(att[i], att'[i])]_vars

(* Every issuer attempt eventually closes, so the issuer lane, issuer_health *)
(* and the settlement cursor move again.                                    *)
AttemptResolves == \A i \in Idx : Open(i) ~> ~Open(i)
=============================================================================
