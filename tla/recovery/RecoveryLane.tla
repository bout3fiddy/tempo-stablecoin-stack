---------------------------- MODULE RecoveryLane ----------------------------
(***************************************************************************)
(* Lost-passkey replacement for ONE enrolled wallet, across the stores     *)
(* that together hold its real state :                                    *)
(*                                                                         *)
(*   recovery.operation.phase   server/recovery-service/workflow.ts        *)
(*   recovery.intent.state      server/recovery-store/{notice,signing,     *)
(*                              enrollment}.ts + 001-journal.sql trigger   *)
(*   recovery_bridge.packet     server/recovery-bridge/journal.ts:98-215   *)
(*                              unique packet_lane(wallet,nonce_key,nonce) *)
(*                              deploy/recovery/ledger.sql:60              *)
(*   KMS claim loader           server/recovery-runtime/claim.ts:24-85     *)
(*   repair loop                server/recovery-runtime/repair.ts:23-82    *)
(*   chain nonce / inclusion    chain/recovery/review.ts:61 (nonce =       *)
(*                              finalized getTransactionCount(A))          *)
(*                                                                         *)
(* Wall-clock time is abstracted per request into monotone flags:          *)
(*   late[r]    : too little time left for a full veto wait (approve/open  *)
(*                /confirm refuse)                                         *)
(*   expired[r] : now >= validBefore (= intent.expires_ms)                 *)
(*   waitOver[r]: now >= not_before_ms                                     *)
(* Requests are started in order 1, 2, ... (one user, one wallet).         *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS Workers, Requests,  \* e.g. {w1,w2}, 1..2
          Fixed,              \* TRUE models fix/recovery-lapse
          AllowExternalNonce, \* TRUE allows A to burn lane-0 nonce externally (TLA-01)
          FixExternalNonce    \* TRUE lapses absent tx past validBefore even when nonce advanced

Ops      == {"idle","setup","opening","notice","activate","limited","refused","expired"}
States   == {"none","notice","delivering","waiting","signing","sealed",
             "vetoed","expired","superseded","finalized","reverted","lapsed"}
Expirable == {"notice","delivering","waiting","signing"}   \* recovery-store/context.ts:54
Active    == Expirable \cup {"sealed"}                     \* one_active_intent index
Txs      == {"none","pool","included","final"}
PCs      == {"idle","mail","kms","sponsor","seal","act"}

VARIABLES
  op, intent,                 \* service journal
  late, expired, waitOver,    \* time
  vetoLive, mailed, evidence, vetoed, claimed,
  kms,                        \* number of C signatures issued per request
  packet,                     \* ledger sponsor packet: "none" | "saved" | "settled"
  nonceOf, chainNonce,
  tx, txOk, recovered,
  verified, src, activated,
  pc, tgt

vars == <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
          claimed, kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified,
          src, activated, pc, tgt>>

MaxNonce == Cardinality(Requests) + 1

TypeOK ==
  /\ op \in [Requests -> Ops]
  /\ intent \in [Requests -> States]
  /\ late \in [Requests -> BOOLEAN] /\ expired \in [Requests -> BOOLEAN]
  /\ waitOver \in [Requests -> BOOLEAN]
  /\ vetoLive \in [Requests -> BOOLEAN] /\ mailed \in [Requests -> BOOLEAN]
  /\ evidence \in [Requests -> BOOLEAN] /\ vetoed \in [Requests -> BOOLEAN]
  /\ claimed \in [Requests -> BOOLEAN]
  /\ kms \in [Requests -> 0..3]
  /\ packet \in [Requests -> {"none","saved","settled","lapsed","released"}]
  /\ nonceOf \in [Requests -> 0..MaxNonce] /\ chainNonce \in 0..MaxNonce
  /\ tx \in [Requests -> Txs] /\ txOk \in [Requests -> BOOLEAN]
  /\ recovered \in BOOLEAN /\ verified \in BOOLEAN
  /\ src \in {"enrolled","used"}
  /\ activated \in SUBSET Requests
  /\ pc \in [Workers -> PCs] /\ tgt \in [Workers -> Requests]

Init ==
  /\ op = [r \in Requests |-> "idle"]
  /\ intent = [r \in Requests |-> "none"]
  /\ late = [r \in Requests |-> FALSE] /\ expired = [r \in Requests |-> FALSE]
  /\ waitOver = [r \in Requests |-> FALSE]
  /\ vetoLive = [r \in Requests |-> FALSE] /\ mailed = [r \in Requests |-> FALSE]
  /\ evidence = [r \in Requests |-> FALSE] /\ vetoed = [r \in Requests |-> FALSE]
  /\ claimed = [r \in Requests |-> FALSE]
  /\ kms = [r \in Requests |-> 0]
  /\ packet = [r \in Requests |-> "none"]
  /\ nonceOf = [r \in Requests |-> 0] /\ chainNonce = 0
  /\ tx = [r \in Requests |-> "none"] /\ txOk = [r \in Requests |-> FALSE]
  /\ recovered = FALSE /\ verified = TRUE /\ src = "enrolled"
  /\ activated = {}
  /\ pc = [w \in Workers |-> "idle"] /\ tgt = [w \in Workers |-> CHOOSE r \in Requests : TRUE]

-----------------------------------------------------------------------------
(* Time *)
BecomeLate(r) == /\ op[r] # "idle" /\ ~late[r]
                 /\ late' = [late EXCEPT ![r] = TRUE]
                 /\ UNCHANGED <<op, intent, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                                claimed, kms, packet, nonceOf, chainNonce, tx, txOk, recovered,
                                verified, src, activated, pc, tgt>>
Expire(r) == /\ late[r] /\ ~expired[r]
             /\ expired' = [expired EXCEPT ![r] = TRUE]
             /\ UNCHANGED <<op, intent, late, waitOver, vetoLive, mailed, evidence, vetoed,
                            claimed, kms, packet, nonceOf, chainNonce, tx, txOk, recovered,
                            verified, src, activated, pc, tgt>>
WaitElapses(r) == /\ intent[r] = "waiting" /\ ~waitOver[r]
                  /\ waitOver' = [waitOver EXCEPT ![r] = TRUE]
                  /\ UNCHANGED <<op, intent, late, expired, vetoLive, mailed, evidence, vetoed,
                                 claimed, kms, packet, nonceOf, chainNonce, tx, txOk, recovered,
                                 verified, src, activated, pc, tgt>>

-----------------------------------------------------------------------------
(* User / browser *)

\* intake.ts:100-126: a running child blocks a new one until it expires or ends;
\* 'activate' blocks regardless of expiry.
Blocks(q) == \/ (op[q] \notin {"idle","refused","expired"} /\ ~expired[q])
             \/ op[q] = "activate"

Start(r) ==
  /\ op[r] = "idle"
  /\ \A q \in Requests : q < r => op[q] # "idle"
  /\ src = "enrolled" /\ verified
  /\ \A q \in Requests \ {r} : ~Blocks(q)
  /\ op' = [op EXCEPT ![r] = "setup"]
  /\ nonceOf' = [nonceOf EXCEPT ![r] = chainNonce]     \* review nonce = finalized nonce of A
  /\ UNCHANGED <<intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed,
                 kms, packet, chainNonce, tx, txOk, recovered, verified, src, activated, pc, tgt>>

\* workflow.ts:61-93 (H approval). Requires a full wait plus signing time.
Approve(r) ==
  /\ op[r] = "setup" /\ ~late[r]
  /\ op' = [op EXCEPT ![r] = "opening"]
  /\ UNCHANGED <<intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed,
                 kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, pc, tgt>>

\* journal.ts:115-146 veto, under the wallet lock shared with claim.
Veto(r) ==
  /\ mailed[r] /\ vetoLive[r] /\ intent[r] \in {"delivering","waiting"}
  /\ op[r] = "notice" /\ ~expired[r] /\ verified
  /\ intent' = [intent EXCEPT ![r] = "vetoed"]
  /\ vetoLive' = [vetoLive EXCEPT ![r] = FALSE]
  /\ vetoed' = [vetoed EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<op, late, expired, waitOver, mailed, evidence, claimed, kms, packet, nonceOf,
                 chainNonce, tx, txOk, recovered, verified, src, activated, pc, tgt>>

\* SES Delivery event recorded in recovery.notice_delivery.
Evidence(r) ==
  /\ mailed[r] /\ ~evidence[r]
  /\ evidence' = [evidence EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, vetoed, claimed, kms,
                 packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated,
                 pc, tgt>>

-----------------------------------------------------------------------------
(* Worker tick on a request operation: workflow.ts grant() (lines 219-317).  *)
(* Leases can lapse while a worker is mid-procedure, so any idle worker may *)
(* pick any due operation at any time.                                      *)

Idle(w) == pc[w] = "idle"
Fresh(r) == ~expired[r] /\ ~recovered          \* store fresh(): config unchanged and live

GOutcome(w, r) ==
  /\ Idle(w) /\ op[r] \in {"opening","notice"}
  /\ intent[r] \in {"finalized","reverted"}
  /\ op' = [op EXCEPT ![r] = IF intent[r] = "finalized" THEN "activate" ELSE "refused"]
  /\ UNCHANGED <<intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed,
                 kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, pc, tgt>>

\* workflow.ts:254-270 + recovery-store/enrollment.ts:76-115 open().
GOpen(w, r) ==
  /\ Idle(w) /\ op[r] = "opening" /\ intent[r] = "none"
  /\ IF late[r]
     THEN /\ op' = [op EXCEPT ![r] = "expired"]
          /\ UNCHANGED intent
     ELSE LET cleared == [q \in Requests |->
                           IF intent[q] \in Expirable /\ expired[q] THEN "expired" ELSE intent[q]]
          IN /\ verified
             /\ \A q \in Requests \ {r} : cleared[q] \notin Active   \* one_active_intent
             /\ intent' = [cleared EXCEPT ![r] = "notice"]
             /\ op' = [op EXCEPT ![r] = "notice"]
  /\ UNCHANGED <<late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed, kms,
                 packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated,
                 pc, tgt>>

GOpenedBefore(w, r) ==
  /\ Idle(w) /\ op[r] = "opening" /\ intent[r] # "none"
  /\ op' = [op EXCEPT ![r] = "notice"]
  /\ UNCHANGED <<intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed,
                 kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, pc, tgt>>

\* workflow.ts:274-285 + signing.ts:110-157 reconcile() / 63-75 send().
GReconcile(w, r) ==
  /\ Idle(w) /\ op[r] = "notice" /\ intent[r] = "sealed"
  /\ \/ /\ tx[r] = "final" /\ txOk[r]
        /\ intent' = [intent EXCEPT ![r] = "finalized"]
        /\ verified' = FALSE
        /\ op' = [op EXCEPT ![r] = "activate"]
        /\ UNCHANGED tx
     \/ /\ tx[r] = "final" /\ ~txOk[r]
        /\ intent' = [intent EXCEPT ![r] = "reverted"]
        /\ UNCHANGED <<verified, op, tx>>
     \/ /\ tx[r] \in {"none","pool"} /\ Fresh(r)       \* pending and live: (re)broadcast
        /\ tx' = [tx EXCEPT ![r] = "pool"]
        /\ UNCHANGED <<intent, verified, op>>
     \/ /\ Fixed /\ tx[r] \in {"none","pool"} /\ expired[r]  \* signing.ts lapsing(): proof
        /\ (FixExternalNonce \/ ~AllowExternalNonce \/ chainNonce = nonceOf[r])
        /\ intent' = [intent EXCEPT ![r] = "lapsed"]
        /\ UNCHANGED <<verified, op, tx>>
     \/ /\ tx[r] \in {"none","pool","included"}        \* pending, nothing else to do
        /\ ~(tx[r] \in {"none","pool"} /\ Fresh(r))
        /\ ~(Fixed /\ tx[r] \in {"none","pool"} /\ expired[r]
             /\ (FixExternalNonce \/ ~AllowExternalNonce \/ chainNonce = nonceOf[r]))
        /\ UNCHANGED <<intent, verified, op, tx>>
  /\ UNCHANGED <<late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed, kms,
                 packet, nonceOf, chainNonce, txOk, recovered, src, activated, pc, tgt>>

GClosed(w, r) ==
  /\ Idle(w) /\ op[r] = "notice" /\ intent[r] \in {"vetoed","superseded","expired","lapsed"}
  /\ op' = [op EXCEPT ![r] = IF intent[r] \in {"expired","lapsed"} THEN "expired" ELSE "refused"]
  /\ UNCHANGED <<intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed,
                 kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, pc, tgt>>

\* workflow.ts:291-294 + enrollment.ts:146-157 expire() (requires verified enrollment).
GExpire(w, r) ==
  /\ Idle(w) /\ op[r] = "notice" /\ intent[r] \in Expirable /\ expired[r] /\ verified
  /\ intent' = [intent EXCEPT ![r] = "expired"]
  /\ vetoLive' = [vetoLive EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<op, late, expired, waitOver, mailed, evidence, vetoed, claimed, kms, packet,
                 nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated, pc, tgt>>

\* notice.ts:11-27: commit 'delivering' + veto hash, then one send.
GDeliver(w, r) ==
  /\ Idle(w) /\ op[r] = "notice" /\ intent[r] = "notice" /\ ~expired[r] /\ verified
  /\ intent' = [intent EXCEPT ![r] = "delivering"]
  /\ vetoLive' = [vetoLive EXCEPT ![r] = TRUE]
  /\ pc' = [pc EXCEPT ![w] = "mail"] /\ tgt' = [tgt EXCEPT ![w] = r]
  /\ UNCHANGED <<op, late, expired, waitOver, mailed, evidence, vetoed, claimed, kms, packet,
                 nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated>>

WMail(w) ==
  /\ pc[w] = "mail"
  /\ \/ mailed' = [mailed EXCEPT ![tgt[w]] = TRUE]
     \/ UNCHANGED mailed                                  \* lost / bounced
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, evidence, vetoed, claimed, kms,
                 packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated, tgt>>

\* notice.ts:32-61 confirm(): evidence that leaves no full wait is refused.
GConfirm(w, r) ==
  /\ Idle(w) /\ op[r] = "notice" /\ intent[r] = "delivering" /\ ~expired[r] /\ verified
  /\ evidence[r] /\ ~late[r]
  /\ intent' = [intent EXCEPT ![r] = "waiting"]
  /\ UNCHANGED <<op, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed, kms,
                 packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated,
                 pc, tgt>>

\* workflow.ts:95-118 seal() -> signing.ts:17-40 claim().
GClaim(w, r) ==
  /\ Idle(w) /\ op[r] = "notice" /\ intent[r] = "waiting" /\ waitOver[r]
  /\ Fresh(r) /\ verified
  /\ intent' = [intent EXCEPT ![r] = "signing"]
  /\ vetoLive' = [vetoLive EXCEPT ![r] = FALSE]
  /\ claimed' = [claimed EXCEPT ![r] = TRUE]
  /\ pc' = [pc EXCEPT ![w] = "kms"] /\ tgt' = [tgt EXCEPT ![w] = r]
  /\ UNCHANGED <<op, late, expired, waitOver, mailed, evidence, vetoed, kms, packet, nonceOf,
                 chainNonce, tx, txOk, recovered, verified, src, activated>>

\* recovery-runtime/claim.ts:24-85 + signing.ts:168-216 (nonce must equal chain nonce).
WKms(w) ==
  LET r == tgt[w] IN
  /\ pc[w] = "kms"
  /\ IF intent[r] = "signing" /\ op[r] = "notice" /\ Fresh(r) /\ verified
        /\ chainNonce = nonceOf[r]
     THEN /\ kms' = [kms EXCEPT ![r] = @ + 1]
          /\ pc' = [pc EXCEPT ![w] = "sponsor"]
     ELSE /\ pc' = [pc EXCEPT ![w] = "idle"] /\ UNCHANGED kms
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, tgt>>

\* recovery-bridge/journal.ts:98-215: an existing packet for this id is returned;
\* otherwise the ledger refuses when another packet holds (wallet, 0, nonce)
\* (lines 155-162, packet_lane), and reserveRecoverySigner/arm refuse once any
\* B signer or submission exists for the wallet (identity/reserve.ts:36-39,
\* 004-wallet-recovery.sql:3-28: UNIQUE(wallet,role), UNIQUE(wallet), pinned
\* against UPDATE/DELETE). Net effect: one ledger attempt per wallet, ever.
Released == {"none","lapsed","released"}
LaneFreeFor(r) == \A q \in Requests \ {r} : packet[q] \in Released

WSponsor(w) ==
  LET r == tgt[w] IN
  /\ pc[w] = "sponsor"
  /\ \/ /\ packet[r] # "none" \/ LaneFreeFor(r)
        /\ packet' = [packet EXCEPT ![r] = IF @ = "none" THEN "saved" ELSE @]
        /\ \/ pc' = [pc EXCEPT ![w] = "seal"]
           \/ pc' = [pc EXCEPT ![w] = "idle"]               \* reply lost after commit
     \/ /\ pc' = [pc EXCEPT ![w] = "idle"]                  \* refused: lane, budget, policy
        /\ UNCHANGED packet
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, tgt>>

\* signing.ts:42-61 seal()
SealOK(r) == intent[r] = "signing" /\ Fresh(r) /\ verified /\ packet[r] = "saved"

WSeal(w) ==
  LET r == tgt[w] IN
  /\ pc[w] = "seal"
  /\ intent' = IF SealOK(r) THEN [intent EXCEPT ![r] = "sealed"] ELSE intent
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<op, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed, kms,
                 packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated, tgt>>

\* recovery-runtime/repair.ts:23-61 (only while o.expires_ms > now).
Repair(r) ==
  /\ op[r] = "notice" /\ SealOK(r)
  /\ intent' = [intent EXCEPT ![r] = "sealed"]
  /\ UNCHANGED <<op, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed, kms,
                 packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src, activated,
                 pc, tgt>>

\* workflow.ts:319-364 activate(): ledger activation (idempotent per hash,
\* identity/rotation.ts:70-81), then one tx: op activate->limited, source enrolled->used.
GActivate(w, r) ==
  /\ Idle(w) /\ op[r] = "activate" /\ intent[r] = "finalized"
  /\ activated' = activated \cup {r}
  /\ pc' = [pc EXCEPT ![w] = "act"] /\ tgt' = [tgt EXCEPT ![w] = r]
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src>>

WActivate(w) ==
  LET r == tgt[w] IN
  /\ pc[w] = "act"
  /\ IF op[r] = "activate" /\ src = "enrolled"
     THEN /\ op' = [op EXCEPT ![r] = "limited"] /\ src' = "used"
     ELSE UNCHANGED <<op, src>>
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed, claimed,
                 kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, activated, tgt>>

Crash(w) ==
  /\ pc[w] # "idle"
  /\ pc' = [pc EXCEPT ![w] = "idle"]
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, packet, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, tgt>>

-----------------------------------------------------------------------------
(* Chain: validBefore is enforced at inclusion; the nonce must match.       *)
Include(r) ==
  /\ tx[r] = "pool" /\ ~expired[r] /\ chainNonce = nonceOf[r]
  /\ tx' = [tx EXCEPT ![r] = "included"]
  /\ \/ txOk' = [txOk EXCEPT ![r] = ~recovered]   \* succeeds unless config already changed
     \/ txOk' = [txOk EXCEPT ![r] = FALSE]        \* native revert
  /\ chainNonce' = chainNonce + 1
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, packet, nonceOf, recovered, verified, src, activated, pc, tgt>>

Drop(r) ==
  /\ tx[r] = "pool"
  /\ tx' = [tx EXCEPT ![r] = "none"]
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, packet, nonceOf, chainNonce, txOk, recovered, verified, src,
                 activated, pc, tgt>>

Finalize(r) ==
  /\ tx[r] = "included"
  /\ tx' = [tx EXCEPT ![r] = "final"]
  /\ recovered' = (recovered \/ txOk[r])
  /\ packet' = [packet EXCEPT ![r] = IF Fixed /\ ~txOk[r] THEN "released" ELSE "settled"]
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, nonceOf, chainNonce, txOk, verified, src, activated, pc, tgt>>

\* server/recovery-bridge/lapse.ts: the ledger's own finalized absence proof.
LedgerLapse(r) ==
  /\ Fixed /\ packet[r] = "saved" /\ expired[r] /\ tx[r] \in {"none","pool"}
  /\ (FixExternalNonce \/ ~AllowExternalNonce \/ chainNonce = nonceOf[r])
  /\ packet' = [packet EXCEPT ![r] = "lapsed"]
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, nonceOf, chainNonce, tx, txOk, recovered, verified, src,
                 activated, pc, tgt>>

\* Adversarial external lane-0 tx by passkey A advancing chainNonce (TLA-01).
ExternalNonceAdvance ==
  /\ AllowExternalNonce /\ chainNonce < Cardinality(Requests)
  /\ chainNonce' = chainNonce + 1
  /\ UNCHANGED <<op, intent, late, expired, waitOver, vetoLive, mailed, evidence, vetoed,
                 claimed, kms, packet, nonceOf, tx, txOk, recovered, verified, src,
                 activated, pc, tgt>>

-----------------------------------------------------------------------------
WorkerStep(w) ==
  \/ \E r \in Requests :
       \/ GOutcome(w, r) \/ GOpen(w, r) \/ GOpenedBefore(w, r) \/ GReconcile(w, r)
       \/ GClosed(w, r) \/ GExpire(w, r) \/ GDeliver(w, r) \/ GConfirm(w, r)
       \/ GClaim(w, r) \/ GActivate(w, r)
  \/ WMail(w) \/ WKms(w) \/ WSponsor(w) \/ WSeal(w) \/ WActivate(w)

Env ==
  \/ ExternalNonceAdvance
  \/ \E r \in Requests :
       \/ BecomeLate(r) \/ Expire(r) \/ WaitElapses(r)
       \/ Start(r) \/ Approve(r) \/ Veto(r) \/ Evidence(r)
       \/ Repair(r) \/ Include(r) \/ Drop(r) \/ Finalize(r) \/ LedgerLapse(r)

Next == \/ \E w \in Workers : WorkerStep(w) \/ Crash(w)
        \/ Env

Spec == Init /\ [][Next]_vars

\* Fairness for the liveness check: workers (strongly: a worker that keeps being
\* scheduled is not crashed forever), time, repair, finality and the ledger make
\* progress; mail loss, sponsor refusal, crashes, drops, the user and
\* inclusion are adversarial.
Fairness ==
  /\ \A w \in Workers : /\ WF_vars(WorkerStep(w))
                       \* Crashes happen, but a step a worker keeps reaching completes.
                       /\ SF_vars(WMail(w)) /\ SF_vars(WKms(w)) /\ SF_vars(WSponsor(w))
                       /\ SF_vars(WSeal(w)) /\ SF_vars(WActivate(w))
  /\ \A r \in Requests : /\ WF_vars(BecomeLate(r)) /\ WF_vars(Expire(r))
                         /\ WF_vars(WaitElapses(r)) /\ WF_vars(Repair(r))
                         /\ WF_vars(Finalize(r)) /\ WF_vars(LedgerLapse(r))
FairSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
(* Safety *)
VetoWins       == \A r \in Requests : vetoed[r] => ~claimed[r] /\ kms[r] = 0 /\ tx[r] = "none"
OneSignature   == \A r \in Requests : kms[r] <= 1
SignAfterWait  == \A r \in Requests : kms[r] > 0 => evidence[r] /\ waitOver[r]
ActivateFinal  == \A r \in activated : tx[r] = "final" /\ txOk[r]
OneRecovery    == Cardinality({r \in Requests : tx[r] = "final" /\ txOk[r]}) <= 1
LimitedUsesSrc == \A r \in Requests : op[r] = "limited" => src = "used"

(* Recoverability: once nothing is in flight and the wallet is not yet     *)
(* recovered, a fresh request must be able to get a sponsor packet at the   *)
(* wallet's current nonce and open an intent.                               *)
\* An expired setup is over too: intake ignores it (intake.ts:112-114), status reports it expired.
Ended(r) == op[r] \in {"limited","refused","expired"} \/ (op[r] = "setup" /\ expired[r])
Quiet == \A r \in Requests : op[r] = "idle" \/ (Ended(r) /\ op[r] # "limited")
NextRequestCanSucceed ==
  (Quiet /\ ~recovered) =>
     /\ \A q \in Requests : packet[q] \in Released
     /\ \A q \in Requests : intent[q] \notin Active

(* A sealed intent whose validBefore passed without inclusion can never land *)
(* and has no way out of the one_active_intent lane.                         *)
NoDeadSealed == \A r \in Requests :
                  ~(intent[r] = "sealed" /\ expired[r] /\ tx[r] \in {"none","pool"})

(* Liveness: every started request ends, and once nothing can still land a   *)
(* new request can always eventually reach the ledger and open an intent.     *)
Unblocked == /\ \A q \in Requests : packet[q] \in Released \/ (tx[q] = "final" /\ txOk[q])
             /\ \A q \in Requests : intent[q] \notin Active
LaneRecovers == [](Quiet /\ ~recovered => <>(Unblocked \/ recovered))
Terminal == {"limited","refused","expired"}
RequestsEnd == \A r \in Requests : (op[r] # "idle") ~> Ended(r)
=============================================================================
