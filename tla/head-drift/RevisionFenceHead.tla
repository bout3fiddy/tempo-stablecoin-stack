------------------------- MODULE RevisionFenceHead -------------------------
(***************************************************************************)
(* HEAD 4a42657 fidelity check for tla/beyond/ops/RevisionFence.tla:       *)
(* Models a physical volume / RDS snapshot taken AFTER SendCAS updated     *)
(* DynamoDB (dyn = n+1, dynXid = X) and BEFORE PostgreSQL flushed the      *)
(* COMMIT WAL record for X. When the physical snapshot is later restored,  *)
(* PG crash recovery marks pg_xact_status(X) = 'aborted' (unlike logical   *)
(* Rewind in RevisionFence.tla:190-197 which kept xact[lastX]='committed').*)
(* Then reconcile() in Mode="xid" sees dyn=sqlRev+1 and xact[dynXid]=      *)
(* 'aborted', advances sqlRev := dyn, and ADMITS the rewound DB ->         *)
(* VIOLATING NoStaleAdmit!                                                 *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Writers, MaxRev, MaxXid, MaxFaults

NONE == "none"
Xids == 1..MaxXid

VARIABLES
  sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res,
  phase, faults, commits, present, lastX, lastPrev,
  snapTaken, snapSqlRev, snapPresent, snapXid

vars == <<sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res,
          phase, faults, commits, present, lastX, lastPrev,
          snapTaken, snapSqlRev, snapPresent, snapXid>>

ghosts == <<commits, present, lastX, lastPrev>>
snaps  == <<snapTaken, snapSqlRev, snapPresent, snapXid>>

Init ==
  /\ sqlRev = 0 /\ dyn = 0 /\ dynXid = 0
  /\ xact = [x \in Xids |-> "unused"]
  /\ lock = NONE
  /\ pc = [w \in Writers |-> "idle"]
  /\ prev = [w \in Writers |-> 0]
  /\ xid = [w \in Writers |-> 0]
  /\ nextXid = 1 /\ net = {} /\ res = [x \in Xids |-> "none"]
  /\ phase = "up" /\ faults = 0
  /\ commits = {} /\ present = {} /\ lastX = 0 /\ lastPrev = 0
  /\ snapTaken = FALSE /\ snapSqlRev = 0 /\ snapPresent = {} /\ snapXid = 0

Begin(w) ==
  /\ phase = "up" /\ pc[w] = "idle" /\ lock = NONE
  /\ dyn < MaxRev /\ nextXid <= MaxXid
  /\ lock' = w /\ pc' = [pc EXCEPT ![w] = "locked"]
  /\ prev' = [prev EXCEPT ![w] = sqlRev] /\ xid' = [xid EXCEPT ![w] = nextXid]
  /\ xact' = [xact EXCEPT ![nextXid] = "inprogress"] /\ nextXid' = nextXid + 1
  /\ UNCHANGED <<sqlRev, dyn, dynXid, net, res, phase, faults>> /\ UNCHANGED ghosts /\ UNCHANGED snaps

SendCAS(w) ==
  /\ pc[w] = "locked"
  /\ pc' = [pc EXCEPT ![w] = "sent"]
  /\ net' = net \cup {[prev |-> prev[w], x |-> xid[w]]}
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, prev, xid, nextXid, res, phase, faults>>
  /\ UNCHANGED ghosts /\ UNCHANGED snaps

Deliver(m) ==
  /\ net' = net \ {m}
  /\ IF dyn = m.prev
     THEN /\ dyn' = dyn + 1 /\ dynXid' = m.x /\ res' = [res EXCEPT ![m.x] = "ok"]
     ELSE /\ res' = [res EXCEPT ![m.x] = "fail"] /\ UNCHANGED <<dyn, dynXid>>
  /\ UNCHANGED <<sqlRev, xact, lock, pc, prev, xid, nextXid, phase, faults>>
  /\ UNCHANGED ghosts /\ UNCHANGED snaps

ReplyOk(w) ==
  /\ pc[w] = "sent" /\ res[xid[w]] = "ok"
  /\ pc' = [pc EXCEPT ![w] = "sealed"]
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, prev, xid, nextXid, net, res, phase, faults>>
  /\ UNCHANGED ghosts /\ UNCHANGED snaps

\* Physical EBS/RDS volume snapshot taken while writer w is in "sent" or "sealed"
\* (after Begin allocated xid[w], BEFORE Commit wrote the commit WAL record).
TakePhysicalSnapshot(w) ==
  /\ ~snapTaken /\ pc[w] \in {"sent", "sealed"}
  /\ snapTaken' = TRUE
  /\ snapSqlRev' = sqlRev
  /\ snapPresent' = present
  /\ snapXid' = xid[w]
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res, phase, faults>>
  /\ UNCHANGED ghosts

Commit(w) ==
  /\ pc[w] = "sealed"
  /\ sqlRev' = prev[w] + 1 /\ lock' = NONE /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ xact' = [xact EXCEPT ![xid[w]] = "committed"]
  /\ commits' = commits \cup {xid[w]} /\ present' = present \cup {xid[w]}
  /\ lastX' = xid[w] /\ lastPrev' = prev[w]
  /\ UNCHANGED <<dyn, dynXid, prev, xid, nextXid, net, res, phase, faults>> /\ UNCHANGED snaps

Crash ==
  /\ phase = "up" /\ faults < MaxFaults
  /\ pc' = [w \in Writers |-> "idle"] /\ lock' = NONE
  /\ xact' = [x \in Xids |-> IF xact[x] = "inprogress" THEN "aborted" ELSE xact[x]]
  /\ phase' = "down" /\ faults' = faults + 1
  /\ UNCHANGED <<sqlRev, dyn, dynXid, prev, xid, nextXid, net, res>> /\ UNCHANGED ghosts /\ UNCHANGED snaps

\* Restore physical snapshot while authority is down: PG crash recovery marks
\* the uncommitted in-progress xid `snapXid` as "aborted" in pg_xact!
RestorePhysicalSnapshot ==
  /\ snapTaken /\ phase = "down" /\ lock = NONE /\ faults < MaxFaults
  /\ snapXid \in commits
  /\ sqlRev' = snapSqlRev
  /\ present' = snapPresent
  /\ xact' = [xact EXCEPT ![snapXid] = "aborted"]
  /\ faults' = faults + 1
  /\ UNCHANGED <<dyn, dynXid, lock, pc, prev, xid, nextXid, net, res, phase>>
  /\ UNCHANGED <<commits, lastX, lastPrev>> /\ UNCHANGED snaps

\* HEAD 4a42657 reconcile() (Mode = "xid"): advances sqlRev when dyn = sqlRev + 1
\* and pg_xact_status(dynXid) = 'aborted'!
ReconcileXid ==
  /\ phase = "down" /\ lock = NONE /\ dyn = sqlRev + 1
  /\ dynXid \in Xids /\ xact[dynXid] = "aborted"
  /\ sqlRev' = dyn
  /\ UNCHANGED <<dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res, phase, faults>>
  /\ UNCHANGED ghosts /\ UNCHANGED snaps

Start ==
  /\ phase = "down" /\ lock = NONE /\ sqlRev = dyn
  /\ phase' = "up"
  /\ UNCHANGED <<sqlRev, dyn, dynXid, xact, lock, pc, prev, xid, nextXid, net, res, faults>>
  /\ UNCHANGED ghosts /\ UNCHANGED snaps

Next ==
  \/ \E w \in Writers : Begin(w) \/ SendCAS(w) \/ ReplyOk(w) \/ TakePhysicalSnapshot(w) \/ Commit(w)
  \/ \E m \in net : Deliver(m)
  \/ Crash \/ RestorePhysicalSnapshot \/ ReconcileXid \/ Start

Spec == Init /\ [][Next]_vars

TypeOK == sqlRev \in 0..MaxRev /\ dyn \in 0..MaxRev /\ phase \in {"up", "down"}

\* The fence's core safety invariant: an admitted authority NEVER serves a DB missing a commit!
NoStaleAdmit == phase = "up" => present = commits
=============================================================================
