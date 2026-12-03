---------------------------- MODULE LoginCutover ----------------------------
(***************************************************************************)
(* Login challenge issue/spend, WebAuthn counter, wallet sessions and the  *)
(* login_order cutover. Snapshot 127188a.                                  *)
(*                                                                         *)
(*  Issue  server/identity/index.ts:150-157  lock login:challenge-capacity,*)
(*         INSERT login_challenges (issued_order DEFAULT nextval) , commit *)
(*         db/migrations/004-wallet-recovery.sql:31-32                     *)
(*  Spend  server/identity/index.ts:210-215  DELETE ... RETURNING          *)
(*         issued_order, its own transaction, before verification          *)
(*  Verify server/identity/webauthn.ts:51 lock credential:<id>;            *)
(*         login-key.ts:20 SELECT ... FOR UPDATE; :23-27 frozen A refused; *)
(*         :43-49 B needs issued_order > cutover_order;                    *)
(*         webauthn.ts:90-107 library counter check (new > stored);       *)
(*         :126-129 UPDATE counter; http.ts:81-88 INSERT wallet_sessions   *)
(*  Arm    server/identity/rotation.ts:57-66 (lock credential:A, INSERT    *)
(*         recovery_submissions)                                           *)
(*  Activate rotation.ts:70-111: lock credential:A (:45), lock            *)
(*         login:challenge-capacity (:91), INSERT recovery_activations     *)
(*         (cutover_order DEFAULT nextval, 004:35), DELETE A sessions      *)
(*         (:109), commit.                                                 *)
(*                                                                         *)
(* CapLock = FALSE / CredLock = FALSE are mutants that drop the shared     *)
(* advisory locks, to show which lock each invariant rests on.            *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Chals,      \* challenge ids (each spent at most once)
          CapLock,    \* issuance and activation share login:challenge-capacity
          CredLock    \* A's verify takes credential:A (and FOR UPDATE)

VARIABLES seq,        \* next login_order value
          chal,       \* c -> [st, ord]
          cap,        \* holder of login:challenge-capacity ("free", a chal, "act")
          credA,      \* holder of credential:A ("free", a chal, "act", "arm")
          login,      \* c -> [pc, role, n]  (n: A's assertion counter)
          auth,       \* authenticator A's signature counter
          ctr,        \* credentials.counter (committed)
          frozen,     \* recovery_submissions row committed
          act,        \* activation process [pc, ord]
          cutover,    \* committed cutover_order, 0 = none
          sessions,   \* set of [role, chal, afterArm]
          before      \* ghost: challenges committed while no activation was committed

vars == <<seq, chal, cap, credA, login, auth, ctr, frozen, act, cutover, sessions, before>>

Init ==
  /\ seq = 1
  /\ chal = [c \in Chals |-> [st |-> "none", ord |-> 0]]
  /\ cap = "free" /\ credA = "free"
  /\ login = [c \in Chals |-> [pc |-> "idle", role |-> "none", n |-> 0]]
  /\ auth = 0 /\ ctr = 0
  /\ frozen = FALSE
  /\ act = [pc |-> "idle", ord |-> 0]
  /\ cutover = 0
  /\ sessions = {}
  /\ before = {}

FreeCap(who) == IF CapLock THEN cap = "free" ELSE TRUE
TakeCap(who) == IF CapLock THEN cap' = who ELSE UNCHANGED cap
DropCap == IF CapLock THEN cap' = "free" ELSE UNCHANGED cap

(* index.ts:151-157: nextval happens inside the INSERT, under the lock. *)
IssueBegin(c) ==
  /\ chal[c].st = "none" /\ FreeCap(c)
  /\ TakeCap(c)
  /\ chal' = [chal EXCEPT ![c] = [st |-> "pending", ord |-> seq]]
  /\ seq' = seq + 1
  /\ UNCHANGED <<credA, login, auth, ctr, frozen, act, cutover, sessions, before>>

IssueCommit(c) ==
  /\ chal[c].st = "pending"
  /\ chal' = [chal EXCEPT ![c].st = "live"]
  /\ DropCap
  /\ before' = IF cutover = 0 THEN before \cup {c} ELSE before
  /\ UNCHANGED <<seq, credA, login, auth, ctr, frozen, act, cutover, sessions>>

(* index.ts:210-215, atomic DELETE ... RETURNING; the client chose a role. *)
Spend(c) ==
  /\ chal[c].st = "live" /\ login[c].pc = "idle"
  /\ \E r \in {"A", "B"}:
       login' = [login EXCEPT ![c] = [pc |-> IF r = "A" THEN "spent" ELSE "spentB",
                                      role |-> r, n |-> 0]]
  /\ chal' = [chal EXCEPT ![c].st = "spent"]
  /\ UNCHANGED <<seq, cap, credA, auth, ctr, frozen, act, cutover, sessions, before>>

(* A's authenticator signs; its counter advances once per assertion. *)
Sign(c) ==
  /\ login[c].pc = "spent"
  /\ auth' = auth + 1
  /\ login' = [login EXCEPT ![c].pc = "signed", ![c].n = auth + 1]
  /\ UNCHANGED <<seq, chal, cap, credA, ctr, frozen, act, cutover, sessions, before>>

(* webauthn.ts:51 lock, login-key.ts:20-27 read + frozen check, library check. *)
VerifyA(c) ==
  /\ login[c].pc = "signed"
  /\ CredLock => credA = "free"
  /\ LET ok == ~frozen /\ login[c].n > ctr IN
       /\ login' = [login EXCEPT ![c].pc = IF ok THEN "verified" ELSE "refused"]
       /\ credA' = IF ok /\ CredLock THEN c ELSE credA
  /\ UNCHANGED <<seq, chal, cap, auth, ctr, frozen, act, cutover, sessions, before>>

(* webauthn.ts:129 UPDATE counter, http.ts:85 INSERT session, commit, unlock. *)
CommitA(c) ==
  /\ login[c].pc = "verified"
  /\ ctr' = login[c].n
  /\ sessions' = sessions \cup {[role |-> "A", chal |-> c, afterArm |-> frozen]}
  /\ login' = [login EXCEPT ![c].pc = "done"]
  /\ IF CredLock THEN credA' = "free" ELSE UNCHANGED credA
  /\ UNCHANGED <<seq, chal, cap, auth, frozen, act, cutover, before>>

(* B: login-key.ts:32-49 reads the committed activation; one transaction. *)
LoginB(c) ==
  /\ login[c].pc = "spentB"
  /\ IF cutover # 0 /\ chal[c].ord > cutover
       THEN /\ sessions' = sessions \cup {[role |-> "B", chal |-> c, afterArm |-> frozen]}
            /\ login' = [login EXCEPT ![c].pc = "done"]
       ELSE /\ login' = [login EXCEPT ![c].pc = "refused"]
            /\ UNCHANGED sessions
  /\ UNCHANGED <<seq, chal, cap, credA, auth, ctr, frozen, act, cutover, before>>

(* rotation.ts:57-66 under credential:A. *)
Arm ==
  /\ ~frozen /\ credA = "free"
  /\ frozen' = TRUE
  /\ UNCHANGED <<seq, chal, cap, credA, login, auth, ctr, act, cutover, sessions, before>>

ActLockA ==
  /\ frozen /\ act.pc = "idle" /\ credA = "free"
  /\ credA' = "act" /\ act' = [act EXCEPT !.pc = "lockedA"]
  /\ UNCHANGED <<seq, chal, cap, login, auth, ctr, frozen, cutover, sessions, before>>

(* rotation.ts:91-108: lock capacity, INSERT activation (nextval). *)
ActInsert ==
  /\ act.pc = "lockedA" /\ FreeCap("act")
  /\ TakeCap("act")
  /\ act' = [pc |-> "inserted", ord |-> seq]
  /\ seq' = seq + 1
  /\ UNCHANGED <<chal, credA, login, auth, ctr, frozen, cutover, sessions, before>>

(* rotation.ts:109 DELETE A sessions, commit, release both locks. *)
ActCommit ==
  /\ act.pc = "inserted"
  /\ cutover' = act.ord
  /\ sessions' = {s \in sessions : s.role # "A"}
  /\ act' = [act EXCEPT !.pc = "done"]
  /\ credA' = "free"
  /\ DropCap
  /\ UNCHANGED <<seq, chal, login, auth, ctr, frozen, before>>

Next ==
  \/ \E c \in Chals: IssueBegin(c) \/ IssueCommit(c) \/ Spend(c) \/ Sign(c)
                     \/ VerifyA(c) \/ CommitA(c) \/ LoginB(c)
  \/ Arm \/ ActLockA \/ ActInsert \/ ActCommit

Spec == Init /\ [][Next]_vars

TypeOK == seq \in 1..(Cardinality(Chals) + 2)

(* A challenge issued before the cutover committed never authenticates B.  *)
NoEarlyB == \A s \in sessions: s.role = "B" => s.chal \notin before
(* After activation no session of the retired original credential remains. *)
NoStaleA == cutover # 0 => \A s \in sessions: s.role # "A"
(* Once armed, A obtains no new session. *)
NoAAfterArm == \A s \in sessions: s.role = "A" => ~s.afterArm
(* One session per spent challenge (spend is a single DELETE ... RETURNING). *)
OneSessionPerChallenge ==
  \A s, t \in sessions: s.chal = t.chal => s = t
(* credentials.counter never moves backwards. *)
CounterMonotone == [][ctr' >= ctr]_ctr
=============================================================================
