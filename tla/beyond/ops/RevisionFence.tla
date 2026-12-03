---------------------------- MODULE RevisionFence ----------------------------
(***************************************************************************)
(* Wallet recovery revision fence (snapshot 127188a).                      *)
(*                                                                         *)
(* SQL cursor recovery.fence.revision and the DynamoDB item revision.      *)
(*  - Writer: BEGIN, protected writes, SELECT .. FOR UPDATE, UPDATE n->n+1 *)
(*    (server/recovery-runtime/revision.ts:92-100), then the external CAS  *)
(*    #rev = n -> n+1 (revision.ts:101-111), then sealed (113) and COMMIT  *)
(*    (server/recovery-store/database.ts:257-261).                         *)
(*  - Any DynamoDB failure, including an ambiguous 2 s timeout, sets       *)
(*    stopped (revision.ts:27,45-49): the process serves nothing more.     *)
(*  - A failed or killed COMMIT after a successful CAS rolls SQL back but  *)
(*    not DynamoDB (revision.ts:85-86; database.ts:274-276).               *)
(*  - Startup and every current() read compare SQL and DynamoDB under      *)
(*    FOR SHARE (revision.ts:62-83; production.ts:125-131) and refuse on   *)
(*    any difference. No tool repairs the cursor (deploy/recovery/init.sql *)
(*    line 1 and 28-31; deploy/recovery/operator recovery_fence 206-215).  *)
(*  - Kill points: compose has no stop_grace_period (Docker's 10 s) while  *)
(*    the drain waits 15 s (run.ts:77-85); OOM (mem_limit 768m); reboot.   *)
(*                                                                         *)
(* Mode = "none" : the code as it is.                                      *)
(* Mode = "gap"  : proposed startup reconciliation, under FOR UPDATE with  *)
(*                 the same pin: if DynamoDB = SQL + 1, set SQL := DynamoDB.*)
(* Mode = "xid"  : as "gap", and the CAS also stores the writer's          *)
(*                 pg_current_xact_id(); reconcile only when               *)
(*                 pg_xact_status(that xid) = 'aborted'.                   *)
(* AllowRewind   : sensitivity check, an in-place logical restore that     *)
(*                 drops the latest committed transaction while the        *)
(*                 authority is down (same db_id, so the pin cannot see it;*)
(*                 pg_xact still says 'committed').                        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Writers, MaxRev, MaxXid, MaxFaults, Mode, AllowRewind

ASSUME Mode \in {"none", "gap", "xid"} /\ AllowRewind \in BOOLEAN

NONE == "none"
Xids == 1..MaxXid

VARIABLES
  sqlRev,   \* committed recovery.fence.revision
  dyn,      \* DynamoDB item revision
  dynXid,   \* xid stored by the last successful CAS (only read in "xid" mode)
  xact,     \* pg_xact status per xid
  lock,     \* holder of the fence row FOR UPDATE lock
  pc, prev, xid, nextXid,
  net,      \* UpdateItem requests sent but not yet applied or refused
  res,      \* per xid: what DynamoDB answered ("none", "ok", "fail")
  phase,    \* "up": authority admitted and serving; "down": stopped or refusing
  faults,
  commits,  \* ghost: xids ever committed
  present,  \* ghost: committed xids whose rows are in the database now
  lastX, lastPrev  \* ghost: latest commit and the cursor before it

vars == <<sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res,
          phase, faults, commits, present, lastX, lastPrev>>

Init ==
  /\ sqlRev = 0 /\ dyn = 0 /\ dynXid = 0
  /\ xact = [x \in Xids |-> "unused"]
  /\ lock = NONE
  /\ pc = [w \in Writers |-> "idle"]
  /\ prev = [w \in Writers |-> 0]
  /\ xid = [w \in Writers |-> 0]
  /\ nextXid = 1
  /\ net = {}
  /\ res = [x \in Xids |-> "none"]
  /\ phase = "up"
  /\ faults = 0
  /\ commits = {} /\ present = {} /\ lastX = 0 /\ lastPrev = 0

ghosts == <<commits, present, lastX, lastPrev>>

\* revision.ts:92-100 inside a recovery transaction (database.ts:249-255)
Begin(w) ==
  /\ phase = "up" /\ pc[w] = "idle" /\ lock = NONE
  /\ dyn < MaxRev /\ nextXid <= MaxXid
  /\ lock' = w
  /\ pc' = [pc EXCEPT ![w] = "locked"]
  /\ prev' = [prev EXCEPT ![w] = sqlRev]
  /\ xid' = [xid EXCEPT ![w] = nextXid]
  /\ xact' = [xact EXCEPT ![nextXid] = "inprogress"]
  /\ nextXid' = nextXid + 1
  /\ UNCHANGED <<sqlRev, dyn, dynXid, net, res, phase, faults>> /\ UNCHANGED ghosts

\* revision.ts:101-111
SendCAS(w) ==
  /\ pc[w] = "locked"
  /\ pc' = [pc EXCEPT ![w] = "sent"]
  /\ net' = net \cup {[prev |-> prev[w], x |-> xid[w]]}
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, prev, xid, nextXid, res, phase, faults>>
  /\ UNCHANGED ghosts

\* DynamoDB applies the conditional update when the request arrives, maybe late.
Deliver(m) ==
  /\ net' = net \ {m}
  /\ IF dyn = m.prev
       THEN /\ dyn' = dyn + 1 /\ dynXid' = m.x
            /\ res' = [res EXCEPT ![m.x] = "ok"]
       ELSE /\ res' = [res EXCEPT ![m.x] = "fail"]
            /\ UNCHANGED <<dyn, dynXid>>
  /\ UNCHANGED <<sqlRev, xact, lock, pc, prev, xid, nextXid, phase, faults>>
  /\ UNCHANGED ghosts

\* A request whose sender is gone may never arrive.
Drop(m) ==
  /\ xact[m.x] # "inprogress"
  /\ net' = net \ {m}
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, res, phase, faults>>
  /\ UNCHANGED ghosts

Abort(w) ==
  /\ lock' = NONE
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ xact' = [xact EXCEPT ![xid[w]] = "aborted"]

ReplyOk(w) ==
  /\ pc[w] = "sent" /\ res[xid[w]] = "ok"
  /\ pc' = [pc EXCEPT ![w] = "sealed"]
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, prev, xid, nextXid, net, res, phase, faults>>
  /\ UNCHANGED ghosts

\* ConditionalCheckFailed: awsJson throws, stopped = true (revision.ts:45-49)
ReplyFail(w) ==
  /\ pc[w] = "sent" /\ res[xid[w]] = "fail"
  /\ Abort(w) /\ phase' = "down"
  /\ UNCHANGED <<sqlRev, dyn, dynXid, prev, xid, nextXid, net, res, faults>>
  /\ UNCHANGED ghosts

\* The 2 s signal fires (revision.ts:27): applied-with-lost-reply or not yet applied.
Timeout(w) ==
  /\ pc[w] = "sent" /\ res[xid[w]] # "fail" /\ faults < MaxFaults
  /\ Abort(w) /\ phase' = "down" /\ faults' = faults + 1
  /\ UNCHANGED <<sqlRev, dyn, dynXid, prev, xid, nextXid, net, res>>
  /\ UNCHANGED ghosts

\* database.ts:259-261
Commit(w) ==
  /\ pc[w] = "sealed"
  /\ sqlRev' = prev[w] + 1
  /\ lock' = NONE
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ xact' = [xact EXCEPT ![xid[w]] = "committed"]
  /\ commits' = commits \cup {xid[w]}
  /\ present' = present \cup {xid[w]}
  /\ lastX' = xid[w] /\ lastPrev' = prev[w]
  /\ UNCHANGED <<dyn, dynXid, prev, xid, nextXid, net, res, phase, faults>>

\* After the CAS: seal() sees a disconnect (database.ts:225-227), COMMIT fails,
\* transaction_timeout, or the session dies. The process itself keeps running.
CommitFail(w) ==
  /\ pc[w] = "sealed" /\ faults < MaxFaults
  /\ Abort(w) /\ faults' = faults + 1
  /\ UNCHANGED <<sqlRev, dyn, dynXid, prev, xid, nextXid, net, res, phase>>
  /\ UNCHANGED ghosts

\* SIGKILL after Docker's 10 s, OOM, reboot: open transactions abort, sent requests stay sent.
Crash ==
  /\ phase = "up" /\ faults < MaxFaults
  /\ pc' = [w \in Writers |-> "idle"]
  /\ lock' = NONE
  /\ xact' = [x \in Xids |-> IF xact[x] = "inprogress" THEN "aborted" ELSE xact[x]]
  /\ phase' = "down" /\ faults' = faults + 1
  /\ UNCHANGED <<sqlRev, dyn, dynXid, prev, xid, nextXid, net, res>> /\ UNCHANGED ghosts

\* current() on a running authority (revision.ts:62-83): a difference stops it.
Check ==
  /\ phase = "up" /\ lock = NONE /\ sqlRev # dyn
  /\ phase' = "down"
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res, faults>>
  /\ UNCHANGED ghosts

\* restart: unless-stopped, then production.ts:125-131
Start ==
  /\ phase = "down" /\ lock = NONE /\ sqlRev = dyn
  /\ phase' = "up"
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res, faults>>
  /\ UNCHANGED ghosts

\* Proposed: startup, same pin, SELECT .. FOR UPDATE (so no writer is in flight).
Reconcile ==
  /\ Mode # "none"
  /\ phase = "down" /\ lock = NONE /\ dyn = sqlRev + 1
  /\ Mode = "xid" => (dynXid \in Xids /\ xact[dynXid] = "aborted")
  /\ sqlRev' = dyn
  /\ UNCHANGED <<dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res, phase, faults>>
  /\ UNCHANGED ghosts

Rewind ==
  /\ AllowRewind /\ phase = "down" /\ lock = NONE
  /\ lastX \in present /\ faults < MaxFaults
  /\ sqlRev' = lastPrev
  /\ present' = present \ {lastX}
  /\ faults' = faults + 1
  /\ UNCHANGED <<dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res, phase>>
  /\ UNCHANGED <<commits, lastX, lastPrev>>

Next ==
  \/ \E w \in Writers : Begin(w) \/ SendCAS(w) \/ ReplyOk(w) \/ ReplyFail(w)
                        \/ Timeout(w) \/ Commit(w) \/ CommitFail(w)
  \/ \E m \in net : Deliver(m) \/ Drop(m)
  \/ Crash \/ Check \/ Start \/ Reconcile \/ Rewind

Fairness ==
  /\ \A w \in Writers : WF_vars(SendCAS(w)) /\ WF_vars(ReplyOk(w))
                        /\ WF_vars(ReplyFail(w)) /\ WF_vars(Commit(w))
  /\ WF_vars(\E m \in net : Deliver(m))
  /\ WF_vars(Check) /\ WF_vars(Start) /\ WF_vars(Reconcile)

Spec == Init /\ [][Next]_vars /\ Fairness

------------------------------------------------------------------------------
TypeOK ==
  /\ sqlRev \in 0..MaxRev /\ dyn \in 0..MaxRev
  /\ lock \in Writers \cup {NONE}
  /\ phase \in {"up", "down"}

\* Without a rewind the external cursor is never behind and at most one ahead.
GapBound == ~AllowRewind => (sqlRev <= dyn /\ dyn <= sqlRev + 1)

\* The fence's purpose: an admitted authority never serves a database that lost a commit.
NoStaleAdmit == phase = "up" => present = commits

\* Without a rewind, a gap with no writer in flight always comes from an aborted transaction.
GapIsAborted == (~AllowRewind /\ lock = NONE /\ dyn = sqlRev + 1)
                  => (dynXid \in Xids /\ xact[dynXid] = "aborted")

\* Reachability witness: a stopped authority whose cursors disagree with no writer in flight.
NotStranded == ~(phase = "down" /\ lock = NONE /\ net = {} /\ dyn = sqlRev + 1)

\* Liveness: once faults stop, the authority ends up admitted with agreeing cursors.
Recovers == <>[](phase = "up" /\ sqlRev = dyn)
==============================================================================
