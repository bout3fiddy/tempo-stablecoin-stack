----------------------------- MODULE StartRetry -----------------------------
(* Signed-out "Start recovery" with a lost reply, then the retry the page asks for.
   Snapshot 127188a (beyond/):

     web/recovery/RecoveryPanel.tsx:146-153  start -> progress {operation, issued: true}
     web/recovery/RecoveryPanel.tsx:163-164  failure text: "try again with the same wallet
                                             address and start code"
     web/recovery/RecoveryPanel.tsx:509-540  SavedCodes: "Save your private code now"
     web/recovery/client.ts:29              15 s client timeout; reply dropped after abort
     web/recovery/useTask.ts:10-27          one task per panel; abort drops the reply
     server/recovery-service/intake.ts:95-128 start: fresh bearer every call (:96); inserts a
                                             'possess-H' row only for a known locator with no
                                             live sibling (:112-114); same reply either way
     server/recovery-service/intake.ts:11    setupMs = 15 min sibling lifetime
     server/recovery-service/index.ts:166-173 a post-commit fence failure also answers 400
     server/recovery-service/context.ts:94-104 status/read of an unknown bearer -> 400
     server/recovery-service/operations.sql:66-79 bearer is immutable; phase may change

   Mode "current": as coded. Mode "supersede" (proposed): inside start's advisory lock, first
   expire this locator's live siblings that are still 'possess-H' with review IS NULL (nothing
   proven yet), then insert. The reply is still only the fresh bearer, for known and unknown
   locators alike, so start stays indistinguishable. Valid = the locator is enrolled. *)
EXTENDS Naturals

CONSTANTS Mode, Valid, MaxAttempts

Bearers == 1..MaxAttempts

VARIABLES
  rows,     \* bearer -> none | fresh (possess-H, nothing proven) | advanced | expired
  minted,   \* bearers minted so far (server side, intake.ts:96)
  reqs,     \* start requests in flight, tagged with the attempt that sent them
  replies,  \* [attempt, bearer] replies in flight
  pc,       \* form | waiting | shown
  attempt,  \* current attempt number (useTask: one fetch per attempt)
  shown,    \* bearer on screen (0 = none)
  behind    \* history: the shown reply was served while a proven sibling existed

vars == <<rows, minted, reqs, replies, pc, attempt, shown, behind>>

Live(b) == rows[b] \in {"fresh", "advanced"}

TypeOK ==
  /\ rows \in [Bearers -> {"none", "fresh", "advanced", "expired"}]
  /\ minted \in 0..MaxAttempts /\ reqs \subseteq 1..MaxAttempts
  /\ replies \subseteq [a : 1..MaxAttempts, b : Bearers, proof : BOOLEAN]
  /\ pc \in {"form", "waiting", "shown"} /\ attempt \in 0..MaxAttempts
  /\ shown \in 0..MaxAttempts

Init ==
  /\ rows = [b \in Bearers |-> "none"] /\ minted = 0 /\ reqs = {} /\ replies = {}
  /\ pc = "form" /\ attempt = 0 /\ shown = 0 /\ behind = FALSE

Submit ==
  /\ pc = "form" /\ attempt < MaxAttempts
  /\ attempt' = attempt + 1 /\ pc' = "waiting" /\ reqs' = reqs \cup {attempt + 1}
  /\ UNCHANGED <<rows, minted, replies, shown, behind>>

\* intake.ts:95-128 (and the proposed supersede step).
Serve(a) ==
  /\ a \in reqs /\ minted < MaxAttempts
  /\ LET b == minted + 1
         cleared == IF Mode = "supersede" /\ Valid
                      THEN [x \in Bearers |-> IF rows[x] = "fresh" THEN "expired" ELSE rows[x]]
                      ELSE rows
     IN /\ minted' = b
        /\ rows' = IF Valid /\ \A x \in Bearers : ~(cleared[x] \in {"fresh", "advanced"})
                     THEN [cleared EXCEPT ![b] = "fresh"]
                     ELSE cleared
        /\ replies' = replies \cup
             {[a |-> a, b |-> b, proof |-> \E x \in Bearers : rows[x] = "advanced"]}
  /\ reqs' = reqs \ {a}
  /\ UNCHANGED <<pc, attempt, shown, behind>>

\* Only the reply to the current fetch reaches the page.
Deliver(r) ==
  /\ r \in replies /\ pc = "waiting" /\ r.a = attempt
  /\ pc' = "shown" /\ shown' = r.b /\ replies' = replies \ {r} /\ behind' = r.proof
  /\ UNCHANGED <<rows, minted, reqs, attempt>>

\* Timeout, lost reply or 400 after commit: the page offers the same start code again.
Fail ==
  /\ pc = "waiting" /\ pc' = "form"
  /\ UNCHANGED <<rows, minted, reqs, replies, attempt, shown, behind>>

\* Reload or close: the panel forgets everything (codes never enter storage).
Reload ==
  /\ pc' = "form" /\ shown' = 0
  /\ UNCHANGED <<rows, minted, reqs, replies, attempt, behind>>

\* The person proves H with the code on screen: the row is no longer superseded.
Advance ==
  /\ pc = "shown" /\ shown # 0 /\ rows[shown] = "fresh"
  /\ rows' = [rows EXCEPT ![shown] = "advanced"]
  /\ UNCHANGED <<minted, reqs, replies, pc, attempt, shown, behind>>

\* setupMs elapses.
Expire(b) ==
  /\ Live(b) /\ rows' = [rows EXCEPT ![b] = "expired"]
  /\ UNCHANGED <<minted, reqs, replies, pc, attempt, shown, behind>>

Next ==
  \/ Submit \/ Fail \/ Reload \/ Advance
  \/ \E a \in reqs : Serve(a)
  \/ \E r \in replies : Deliver(r)
  \/ \E b \in Bearers : Expire(b)

Spec == Init /\ [][Next]_vars

\* For an enrolled locator, a continue code on screen always names a server row.
DisplayedHasRow == Valid /\ pc = "shown" => rows[shown] # "none"

\* Scoped: a dead code may appear only while another request has already proven H, which start
\* protects on purpose (intake.ts:112-114). Lost replies and reloads before any proof are covered.
DeadOnlyBehindProof == Valid /\ pc = "shown" /\ rows[shown] = "none" => behind
=============================================================================
