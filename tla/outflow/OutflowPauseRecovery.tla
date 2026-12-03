------------------------- MODULE OutflowPauseRecovery -------------------------
(***************************************************************************)
(* Joint formal model of the TIP-403 Outflow Pause Lane, Recovery Intent   *)
(* lifecycle, Generation Restore (with wall-clock vs chain-time skew),     *)
(* and Sponsored Payment / Redemption interaction at HEAD 4a42657.         *)
(*                                                                         *)
(* Models exact code at HEAD 4a42657:                                      *)
(*   - chain/recovery/outflow.ts:34-35, 115-187, 247-273                   *)
(*       outflowWindowSeconds = 90, outflowClockSkewSeconds = 30,          *)
(*       outflowView, outflowTransaction, outflowGone                      *)
(*   - server/recovery-service/outflow.ts:27-31, 71-120, 138-295           *)
(*       activeIntentStates, trustDelayMs = 120s, decideClear,             *)
(*       settleSealed, started, pick, decide, seal, settle, settleApply    *)
(*   - server/recovery-service/outflow-lane.sql:5-47                       *)
(*       recovery.outflow_lane, guard_outflow_lane, outflow_generation     *)
(*   - server/recovery-runtime/outflow.ts:54, 58-86, 101-120               *)
(*       float check, signLane (validBefore = wallClock + 90s), receipt    *)
(*   - server/relay/chain.ts:179-195                                       *)
(*       sender() checks on-chain TIP-403 isAuthorizedSender               *)
(*   - server/main/sponsored.ts:574-699                                    *)
(*       bind() calls preflight -> sender() before persisting attempt      *)
(*   - server/submission/broadcast.ts:171-202                              *)
(*       broadcastOne() sends queued attempt without re-checking TIP-403   *)
(*                                                                         *)
(* Scaled discrete time: 1 tick = 30s                                      *)
(*   WIN   = 3  (90s  = outflowWindowSeconds)                              *)
(*   SKEW  = 1  (30s  = outflowClockSkewSeconds)                           *)
(*   TRUST = 4  (120s = WIN + SKEW = trustDelayMs)                         *)
(*                                                                         *)
(* Configurable modes:                                                     *)
(*   ALLOW_RESTORE : TRUE to model recovery DB restore (gen 1 -> gen 2)    *)
(*   MAX_HOST_SKEW : max |hostClock - chainTime| in ticks (0 = synced,     *)
(*                   1 = +-30s per host -> up to 60s cross-gen skew)       *)
(*   FIX_CHAIN_TIME: TRUE anchors validBefore & started_ms to chainTime    *)
(*   ALLOW_FLOAT_DRY: TRUE allows C's fee float to run dry / host down     *)
(*   ALLOW_TX_REVERT: TRUE allows a sealed blocklist tx to revert on-chain *)
(*   MODEL_PAYMENT : TRUE enables concurrent sponsored payment/redemption  *)
(*   FIX_BROADCAST_CHECK: TRUE re-checks TIP-403 before broadcasting tx    *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  MaxTime,            \* upper bound on chainTime (keeps state space finite)
  MaxTxs,             \* upper bound on signed outflow transactions
  WIN,                \* signing window in ticks (3 = 90s)
  TRUST,              \* trustDelay in ticks (4 = 120s)
  ALLOW_RESTORE,      \* BOOLEAN: allow DB snapshot restore gen 1 -> gen 2
  MAX_HOST_SKEW,      \* Nat: host clock offset bound in ticks (0 or 1)
  FIX_CHAIN_TIME,     \* BOOLEAN: fix clock-skew bug by using chainTime
  ALLOW_FLOAT_DRY,    \* BOOLEAN: allow C fee float exhaustion / host down
  ALLOW_TX_REVERT,    \* BOOLEAN: allow sealed outflow tx to revert
  ALLOW_TX_DROP,       \* BOOLEAN: allow mempool outflow tx to expire unmined
  MODEL_PAYMENT,       \* BOOLEAN: model concurrent sponsored payment lane
  FIX_BROADCAST_CHECK, \* BOOLEAN: check TIP-403 before broadcast
  FIX_FLOAT_GATE,      \* BOOLEAN: gate recovery on float + operator top-up recovery
  FIX_TX_REVERT,       \* BOOLEAN: clear sealed phase on finalized reverted outflow tx
  FIX_SYNC_PAUSE       \* BOOLEAN: block outgoing payment while recovery intent is active

VARIABLES
  \* --- On-chain finalized state ---
  chainTime,          \* 0..MaxTime (monotone finalized block timestamp)
  chainBlocked,       \* BOOLEAN: TIP-403 blocklist membership of wallet W
  chainNonce,         \* 0..MaxNonce: C's 2D outflow nonce for wallet W

  \* --- In-flight signed outflow transactions on the network / mempool ---
  \* Each tx is a record [gen, nonce, target, validBefore, status]
  \* status \in {"mempool", "mined_ok", "mined_rev"}
  txs,                \* SUBSET of created txs (bounded small set)
  nextTxId,           \* 1..MaxTxs+1

  \* --- Recovery journal & outflow_lane DB state ---
  gen,                \* 1..2 (current generation)
  startedAt,          \* recorded outflow_generation.started_ms (in ticks)
  intent,             \* "none" | "active" | "vetoed" | "expired" | "finalized"
  phase,              \* "clear" | "sealed"
  seq,                \* Nat: outflow_lane.seq
  laneBlocked,        \* BOOLEAN: outflow_lane.blocked
  confirmed,          \* 0..2: outflow_lane.confirmed (0 = NULL)
  sealedId,           \* 0..MaxTxs: tx id currently sealed in outflow_lane (0 = NULL)
  nextDue,            \* 0..MaxTime+TRUST: outflow_lane.next_ms (simplified)
  floatFunded,        \* BOOLEAN: whether C holds >= outflowFeeUnits(maxFee)

  \* --- Concurrent sponsored payment / redemption lane (wallet W) ---
  payState,           \* "none" | "prepared" | "bound" | "finalized" | "reverted"
  payOpenedAfterRec,  \* BOOLEAN: TRUE if payment finalized while recovery intent was active
  sponsorFeeLost      \* BOOLEAN: TRUE if sponsor paid gas for a TIP-403-reverted payment

vars == <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
          gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
          sealedId, nextDue, floatFunded,
          payState, payOpenedAfterRec, sponsorFeeLost>>

NoTx == 0

Desired == (intent = "active")

\* Does pick() consider this wallet due for work? (outflow.ts:176-180)
LaneNeedsWork ==
  \/ phase = "sealed"
  \/ confirmed # gen
  \/ laneBlocked # Desired

\* All txs indexed by id \in DOMAIN txs
TxIds == DOMAIN txs

Init ==
  /\ chainTime = 2
  /\ chainBlocked = FALSE
  /\ chainNonce = 0
  /\ txs = [i \in {} |-> 0]
  /\ nextTxId = 1
  /\ gen = 1
  /\ startedAt = 2
  /\ intent = "none"
  /\ phase = "clear"
  /\ seq = 0
  /\ laneBlocked = FALSE
  /\ confirmed = 0
  /\ sealedId = NoTx
  /\ nextDue = 0
  /\ floatFunded = TRUE
  /\ payState = "none"
  /\ payOpenedAfterRec = FALSE
  /\ sponsorFeeLost = FALSE

\* ---------------- Time & Environment ----------------

\* When ALLOW_TX_DROP = FALSE (liveness configs), time cannot expire an unexpired
\* current-gen mempool tx at the current nonce without mining it; earlier-gen txs
\* or ALLOW_TX_DROP = TRUE (safety configs) may freely expire unmined.
HasCurrentPendingTx ==
  \E id \in TxIds :
    /\ txs[id].status = "mempool"
    /\ txs[id].gen = gen
    /\ txs[id].nonce = chainNonce
    /\ chainTime + 1 >= txs[id].validBefore

Tick ==
  /\ chainTime < MaxTime
  /\ (ALLOW_TX_DROP \/ ~HasCurrentPendingTx)
  /\ chainTime' = chainTime + 1
  /\ UNCHANGED <<chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* ---------------- Recovery Intent Lifecycle ----------------

OpenRecovery ==
  /\ intent = "none"
  /\ (~FIX_FLOAT_GATE \/ floatFunded)
  /\ nextTxId + 1 <= MaxTxs
  /\ intent' = "active"
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

CloseRecovery ==
  /\ intent = "active"
  /\ nextTxId <= MaxTxs
  /\ \E outcome \in {"vetoed", "expired", "finalized"} :
       intent' = outcome
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* ---------------- Outflow Lane (server/recovery-service/outflow.ts) ----------------

\* decideClear: chain matches desired, and finalized timestamp >= startedAt + TRUST -> confirm
DecideConfirm ==
  /\ phase = "clear"
  /\ LaneNeedsWork
  /\ chainTime >= nextDue
  /\ chainBlocked = Desired
  /\ chainTime >= startedAt + TRUST
  /\ laneBlocked' = chainBlocked
  /\ confirmed' = gen
  /\ nextDue' = 0
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, sealedId, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* decideClear: chain matches desired, but chainTime < startedAt + TRUST -> set trust-at
DecideTrustAt ==
  /\ phase = "clear"
  /\ LaneNeedsWork
  /\ chainTime >= nextDue
  /\ chainBlocked = Desired
  /\ chainTime < startedAt + TRUST
  /\ nextDue' = startedAt + TRUST
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* decideClear -> signLane -> seal -> broadcast
\* In current code (FIX_CHAIN_TIME = FALSE):
\*   validBefore = hostClock + WIN, where hostClock \in (chainTime - MAX_HOST_SKEW)..(chainTime + MAX_HOST_SKEW)
\*   constrained by server/recovery-runtime/outflow.ts:67: validBefore > chainTime
\* In fixed code (FIX_CHAIN_TIME = TRUE):
\*   validBefore = chainTime + WIN (anchored to finalized chain view.timestamp)
DecideSignAndSeal ==
  /\ phase = "clear"
  /\ LaneNeedsWork
  /\ chainTime >= nextDue
  /\ chainBlocked # Desired
  /\ floatFunded
  /\ nextTxId <= MaxTxs
  /\ \E skew \in (-MAX_HOST_SKEW)..MAX_HOST_SKEW :
       LET vb == IF FIX_CHAIN_TIME THEN chainTime + WIN ELSE chainTime + skew + WIN
           id == nextTxId
           rec == [gen |-> gen, nonce |-> chainNonce, target |-> Desired,
                   validBefore |-> vb, status |-> "mempool"]
       IN
         /\ vb > chainTime
         /\ txs' = [i \in TxIds \cup {id} |-> IF i = id THEN rec ELSE txs[i]]
         /\ nextTxId' = id + 1
         /\ phase' = "sealed"
         /\ seq' = seq + 1
         /\ sealedId' = id
         /\ nextDue' = 0
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce,
                 gen, startedAt, intent, laneBlocked, confirmed, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* On-chain mining of any mempool outflow tx whose nonce matches and validBefore > chainTime
MineOutflowTx(id) ==
  /\ id \in TxIds
  /\ txs[id].status = "mempool"
  /\ txs[id].nonce = chainNonce
  /\ chainTime < txs[id].validBefore
  /\ \E res \in (IF ALLOW_TX_REVERT THEN {"mined_ok", "mined_rev"} ELSE {"mined_ok"}) :
       /\ txs' = [txs EXCEPT ![id].status = res]
       /\ chainNonce' = chainNonce + 1
       /\ chainBlocked' = IF res = "mined_ok" THEN txs[id].target ELSE chainBlocked
  /\ UNCHANGED <<chainTime, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* settleSealed: finalized successful receipt -> phase='clear', blocked=target
SettleSuccess ==
  /\ phase = "sealed"
  /\ sealedId \in TxIds
  /\ txs[sealedId].status = "mined_ok"
  /\ phase' = "clear"
  /\ seq' = seq + 1
  /\ laneBlocked' = txs[sealedId].target
  /\ sealedId' = NoTx
  /\ nextDue' = 0
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, confirmed, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* settleSealed: outflowGone = TRUE (no receipt, AND either nonce > tx.nonce OR chainTime >= validBefore)
\* Note: if status = "mined_rev", settleSealed throws check(receipt.status === 'success') and stays sealed!
SettleGone ==
  /\ phase = "sealed"
  /\ sealedId \in TxIds
  /\ txs[sealedId].status = "mempool"
  /\ (chainNonce > txs[sealedId].nonce \/ chainTime >= txs[sealedId].validBefore)
  /\ phase' = "clear"
  /\ seq' = seq + 1
  /\ sealedId' = NoTx
  /\ nextDue' = 0
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, laneBlocked, confirmed, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* settleSealed (fixed): finalized reverted outflow tx clears sealed phase for retry.
SettleReverted ==
  /\ FIX_TX_REVERT
  /\ phase = "sealed"
  /\ sealedId \in TxIds
  /\ txs[sealedId].status = "mined_rev"
  /\ phase' = "clear"
  /\ seq' = seq + 1
  /\ sealedId' = NoTx
  /\ nextDue' = 0
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, laneBlocked, confirmed, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* ---------------- Generation Restore (Snapshot Rollback gen 1 -> gen 2) ----------------
\* Models restoring the recovery DB to a prior snapshot (e.g., before seal or before intent open)
\* and starting generation 2.
\* In current code (FIX_CHAIN_TIME = FALSE):
\*   outflow_generation.started_ms = hostClock_gen2 \in (chainTime - MAX_HOST_SKEW)..(chainTime + MAX_HOST_SKEW)
\* In fixed code (FIX_CHAIN_TIME = TRUE):
\*   started_ms = chainTime (finalized chain timestamp at generation start)
RestoreGen2 ==
  /\ ALLOW_RESTORE
  /\ gen = 1
  /\ chainTime <= MaxTime - TRUST - MAX_HOST_SKEW
  /\ \E skew \in (-MAX_HOST_SKEW)..MAX_HOST_SKEW,
        snapIntent \in {"none", "active", "vetoed"} :
       LET startT == IF FIX_CHAIN_TIME THEN chainTime ELSE chainTime + skew
       IN
         /\ startT >= 1
         /\ gen' = 2
         /\ startedAt' = startT
         /\ intent' = snapIntent
         /\ phase' = "clear"
         /\ seq' = 0
         /\ laneBlocked' = FALSE
         /\ confirmed' = 0
         /\ sealedId' = NoTx
         /\ nextDue' = 0
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId, floatFunded,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* ---------------- Float Exhaustion / Host Outage ----------------

DrainFloat ==
  /\ ALLOW_FLOAT_DRY
  /\ floatFunded
  /\ floatFunded' = FALSE
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* Automated/operator float refill when FIX_FLOAT_GATE is enabled so blocked wallets unblock.
TopUpFloat ==
  /\ FIX_FLOAT_GATE
  /\ ~floatFunded
  /\ floatFunded' = TRUE
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue,
                 payState, payOpenedAfterRec, sponsorFeeLost>>

\* ---------------- Concurrent Sponsored Payment / Redemption ----------------
\* Models server/relay/chain.ts:179-195, server/main/sponsored.ts:574-699,
\* and server/submission/broadcast.ts:171-202.

\* Prepare: checks on-chain isAuthorizedSender (~chainBlocked)
PayPrepare ==
  /\ MODEL_PAYMENT
  /\ payState = "none"
  /\ ~chainBlocked
  /\ (~FIX_SYNC_PAUSE \/ intent # "active")
  /\ payState' = "prepared"
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue, floatFunded,
                 payOpenedAfterRec, sponsorFeeLost>>

\* Bind: preflight re-checks on-chain isAuthorizedSender (~chainBlocked), co-signs & queues
PayBind ==
  /\ MODEL_PAYMENT
  /\ payState = "prepared"
  /\ ~chainBlocked
  /\ (~FIX_SYNC_PAUSE \/ intent # "active")
  /\ payState' = "bound"
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue, floatFunded,
                 payOpenedAfterRec, sponsorFeeLost>>

\* Broadcast & Mine:
\* In current code (FIX_BROADCAST_CHECK = FALSE), outbox broadcasts queued tx without
\* re-checking TIP-403. If wallet is now chainBlocked, Tempo charges the sponsor gas fee
\* and reverts the TIP-20 transfer/redeem!
PayBroadcastAndMine ==
  /\ MODEL_PAYMENT
  /\ payState = "bound"
  /\ (~FIX_BROADCAST_CHECK \/ ~chainBlocked)
  /\ (~FIX_SYNC_PAUSE \/ intent # "active")
  /\ IF chainBlocked
     THEN /\ payState' = "reverted"
          /\ sponsorFeeLost' = TRUE
          /\ UNCHANGED payOpenedAfterRec
     ELSE /\ payState' = "finalized"
          /\ payOpenedAfterRec' = (payOpenedAfterRec \/ (intent = "active"))
          /\ UNCHANGED sponsorFeeLost
  /\ UNCHANGED <<chainTime, chainBlocked, chainNonce, txs, nextTxId,
                 gen, startedAt, intent, phase, seq, laneBlocked, confirmed,
                 sealedId, nextDue, floatFunded>>

Next ==
  \/ Tick
  \/ OpenRecovery
  \/ CloseRecovery
  \/ DecideConfirm
  \/ DecideTrustAt
  \/ DecideSignAndSeal
  \/ \E id \in TxIds : MineOutflowTx(id)
  \/ SettleSuccess
  \/ SettleGone
  \/ SettleReverted
  \/ RestoreGen2
  \/ DrainFloat
  \/ TopUpFloat
  \/ PayPrepare
  \/ PayBind
  \/ PayBroadcastAndMine

Fairness ==
  /\ WF_vars(Tick)
  /\ WF_vars(DecideConfirm)
  /\ WF_vars(DecideTrustAt)
  /\ SF_vars(DecideSignAndSeal)
  /\ WF_vars(SettleSuccess)
  /\ WF_vars(SettleGone)
  /\ WF_vars(SettleReverted)
  /\ WF_vars(TopUpFloat)
  /\ \A id \in 1..MaxTxs : WF_vars(MineOutflowTx(id))

Spec == Init /\ [][Next]_vars /\ Fairness

\* ======================== INVARIANTS (SAFETY) ========================

TypeOK ==
  /\ chainTime \in 1..MaxTime
  /\ chainBlocked \in BOOLEAN
  /\ chainNonce \in 0..MaxTxs
  /\ gen \in 1..2
  /\ intent \in {"none", "active", "vetoed", "expired", "finalized"}
  /\ phase \in {"clear", "sealed"}
  /\ laneBlocked \in BOOLEAN
  /\ confirmed \in 0..2
  /\ floatFunded \in BOOLEAN
  /\ payState \in {"none", "prepared", "bound", "finalized", "reverted"}

\* Core DB trigger invariant: sealed iff sealedId # NoTx
SealedConsistent ==
  (phase = "sealed") <=> (sealedId # NoTx /\ sealedId \in TxIds)

\* CRITICAL SAFETY INVARIANT (SafeConfirmation):
\* Whenever the current generation has marked the lane `confirmed = gen` and
\* `phase = "clear"` and `laneBlocked = Desired`, then:
\*   (a) the finalized chain state actually matches `laneBlocked`, AND
\*   (b) NO earlier-generation mempool transaction can still land on-chain and flip it!
SafeConfirmation ==
  (phase = "clear" /\ confirmed = gen /\ laneBlocked = Desired) =>
    /\ chainBlocked = laneBlocked
    /\ ~\E id \in TxIds :
         /\ txs[id].status = "mempool"
         /\ txs[id].nonce = chainNonce
         /\ chainTime < txs[id].validBefore

\* Once confirmed and idle (LaneNeedsWork = FALSE), chainBlocked MUST equal Desired!
\* Violation proves PERMANENT DESYNC (lane thinks it's done and never polls again!).
NoPermanentDesync ==
  (~LaneNeedsWork) => (chainBlocked = Desired)

\* No outgoing payment/redemption may finalize on-chain after a recovery intent is active.
NoOutflowAfterRecoveryOpen == ~payOpenedAfterRec

\* Sponsor never pays gas for a TIP-403-reverted payment caused by concurrent outflow pause.
NoSponsorFeeLossOnPause == ~sponsorFeeLost

\* ======================== PROPERTIES (LIVENESS) ========================

\* Whenever recovery stops changing (eventually stable intent), chainBlocked eventually
\* converges to Desired (bounded by MaxTime > enough ticks for converge).
\* Checked as terminal-state invariant at chainTime = MaxTime when no more changes occur,
\* AND as temporal property under fairness (with Tick stopping at MaxTime):
ConvergesByHorizon ==
  (chainTime = MaxTime /\ ~LaneNeedsWork) => (chainBlocked = Desired)

\* Temporal liveness: if recovery stays closed (vetoed/expired/finalized) permanently,
\* a blocked wallet MUST eventually be unblocked on-chain.
EventuallyUnblocksOnClose ==
  []((chainBlocked /\ [](intent \in {"vetoed", "expired", "finalized"})) => <>(~chainBlocked))

\* Temporal liveness: if recovery stays active permanently, wallet MUST eventually be blocked.
EventuallyBlocksWhileActive ==
  ([](intent = "active") => <>(chainBlocked))

\* Lane never gets stuck in sealed forever (once no new seals occur).
SealedEventuallyClears ==
  []((phase = "sealed") => <>(phase = "clear"))
=============================================================================
