--------------------------- MODULE StartRetryHead ---------------------------
(***************************************************************************)
(* HEAD 4a42657 fidelity check for tla/beyond/ui/StartRetry.tla:           *)
(* Extends DeadOnlyBehindProof to also catch rows[shown] = "expired"       *)
(* (not just "none") when a late in-flight Serve(1) supersedes the newly   *)
(* displayed bearer `shown` after Deliver(2) in Mode = "supersede"!        *)
(* See server/recovery-service/intake.ts:95-128 & RecoveryPanel.tsx.       *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Mode, Valid, MaxAttempts, FixOrder

Bearers == 1..MaxAttempts

VARIABLES rows, minted, reqs, replies, pc, attempt, shown, behind, latestAttempt

vars == <<rows, minted, reqs, replies, pc, attempt, shown, behind, latestAttempt>>

Live(b) == rows[b] \in {"fresh", "advanced"}

TypeOK ==
  /\ rows \in [Bearers -> {"none", "fresh", "advanced", "expired"}]
  /\ minted \in 0..MaxAttempts /\ reqs \subseteq 1..MaxAttempts
  /\ replies \subseteq [a : 1..MaxAttempts, b : Bearers, proof : BOOLEAN]
  /\ pc \in {"form", "waiting", "shown"} /\ attempt \in 0..MaxAttempts
  /\ shown \in 0..MaxAttempts /\ latestAttempt \in 0..MaxAttempts

Init ==
  /\ rows = [b \in Bearers |-> "none"] /\ minted = 0 /\ reqs = {} /\ replies = {}
  /\ pc = "form" /\ attempt = 0 /\ shown = 0 /\ behind = FALSE /\ latestAttempt = 0

Submit ==
  /\ pc = "form" /\ attempt < MaxAttempts
  /\ attempt' = attempt + 1 /\ pc' = "waiting" /\ reqs' = reqs \cup {attempt + 1}
  /\ UNCHANGED <<rows, minted, replies, shown, behind, latestAttempt>>

Serve(a) ==
  /\ a \in reqs /\ minted < MaxAttempts
  /\ IF FixOrder /\ a < latestAttempt
     THEN /\ reqs' = reqs \ {a}
          /\ UNCHANGED <<rows, minted, replies, latestAttempt>>
     ELSE /\ LET b == minted + 1
                 cleared == IF Mode = "supersede" /\ Valid
                              THEN [x \in Bearers |-> IF rows[x] = "fresh" THEN "expired" ELSE rows[x]]
                              ELSE rows
             IN /\ minted' = b
                /\ rows' = IF Valid /\ \A x \in Bearers : ~(cleared[x] \in {"fresh", "advanced"})
                             THEN [cleared EXCEPT ![b] = "fresh"]
                             ELSE cleared
                /\ replies' = replies \cup
                     {[a |-> a, b |-> b, proof |-> \E x \in Bearers : rows[x] = "advanced"]}
          /\ latestAttempt' = IF a > latestAttempt THEN a ELSE latestAttempt
          /\ reqs' = reqs \ {a}
  /\ UNCHANGED <<pc, attempt, shown, behind>>

Deliver(r) ==
  /\ r \in replies /\ pc = "waiting" /\ r.a = attempt
  /\ pc' = "shown" /\ shown' = r.b /\ replies' = replies \ {r} /\ behind' = r.proof
  /\ UNCHANGED <<rows, minted, reqs, attempt, latestAttempt>>

Fail ==
  /\ pc = "waiting" /\ pc' = "form"
  /\ UNCHANGED <<rows, minted, reqs, replies, attempt, shown, behind, latestAttempt>>

Reload ==
  /\ pc' = "form" /\ shown' = 0
  /\ UNCHANGED <<rows, minted, reqs, replies, attempt, behind, latestAttempt>>

Advance ==
  /\ pc = "shown" /\ shown # 0 /\ rows[shown] = "fresh"
  /\ rows' = [rows EXCEPT ![shown] = "advanced"]
  /\ UNCHANGED <<minted, reqs, replies, pc, attempt, shown, behind, latestAttempt>>

\* Omit wall-clock setupMs expiry so any rows[shown] = "expired" comes SOLELY
\* from a late in-flight Serve() superseding the newly displayed bearer!
Next ==
  \/ Submit \/ Fail \/ Reload \/ Advance
  \/ \E a \in reqs : Serve(a)
  \/ \E r \in replies : Deliver(r)

Spec == Init /\ [][Next]_vars

\* Strengthened invariant: a newly displayed code must STILL be live (not killed
\* by a late reordered Serve(1) superseding Serve(2)!), unless behind a proof.
ShownStaysLive == Valid /\ pc = "shown" /\ ~behind => rows[shown] \in {"fresh", "advanced"}
=============================================================================
