------------------- MODULE MintRedemptionAccountingTrace -------------------
(***************************************************************************)
(* Pure-TLC trace validation module for MintRedemptionAccounting.tla.      *)
(*                                                                         *)
(* Extends the exact MintRedemptionAccounting transition relation and      *)
(* binds it to a concrete Trace sequence generated in a temporary          *)
(* TraceData module by tla/trace_validate.py from a real seeded DST run    *)
(* (sim/trace/emit.ts).                                                    *)
(*                                                                         *)
(* Verification semantics (stock tla2tools.jar, WITHOUT -deadlock):        *)
(*   1. TraceInit checks Init and matches Trace[1].                        *)
(*   2. TraceStep advances l -> l + 1 ONLY when Trace[l + 1] is a valid    *)
(*      non-stuttering transition of MintRedemptionAccounting AND every    *)
(*      primed state variable equals the committed Postgres/chain state.   *)
(*   3. INVARIANT Safety checks TypeOK, ExactConservationHead,             *)
(*      ExactConservationAtPin, BalancesSumToSupply, CapsRespected,        *)
(*      NoDoubleMintOrPayout, and CashLedgerExact at every step.           *)
(*   4. TraceDone stutters ONLY once l = Len(Trace), so any invalid step,  *)
(*      violated precondition, or post-state mismatch deadlocks TLC at     *)
(*      the exact diverging trace index l (and violates TraceComplete).    *)
(***************************************************************************)
EXTENDS MintRedemptionAccounting, Sequences, TraceData

VARIABLE l

traceVars == <<vars, l>>

StateMatches(snap) ==
  /\ headBlock = snap.headBlock
  /\ pinBlock = snap.pinBlock
  /\ totalSupply = snap.totalSupply
  /\ feeManagerBal = snap.feeManagerBal
  /\ cash = snap.cash
  /\ totalDeposited = snap.totalDeposited
  /\ totalPaidOut = snap.totalPaidOut
  /\ \A w \in Wallets : bal[w] = snap.bal[w]
  /\ \A d \in DepIds : depState[d] = snap.depState[d]
  /\ \A r \in AppRedIds : appState[r] = snap.appState[r]
  /\ \A r \in DirRedIds : dirState[r] = snap.dirState[r]

NextStateMatches(snap) ==
  /\ headBlock' = snap.headBlock
  /\ pinBlock' = snap.pinBlock
  /\ totalSupply' = snap.totalSupply
  /\ feeManagerBal' = snap.feeManagerBal
  /\ cash' = snap.cash
  /\ totalDeposited' = snap.totalDeposited
  /\ totalPaidOut' = snap.totalPaidOut
  /\ \A w \in Wallets : bal'[w] = snap.bal[w]
  /\ \A d \in DepIds : depState'[d] = snap.depState[d]
  /\ \A r \in AppRedIds : appState'[r] = snap.appState[r]
  /\ \A r \in DirRedIds : dirState'[r] = snap.dirState[r]

StepAction(ev) ==
  CASE ev.action = "CreateDeposit" ->
         CreateDepositWith(ev.d, ev.w, ev.amt)
    [] ev.action = "MintOnChainSuccess" ->
         MintOnChainSuccess(ev.d)
    [] ev.action = "MintOnChainRevert" ->
         MintOnChainRevert(ev.d)
    [] ev.action = "PostMint" ->
         PostMint(ev.d)
    [] ev.action = "TransferBetweenWallets" ->
         TransferAmount(ev.from, ev.to, ev.amt)
    [] ev.action = "PayFeeToFeeManager" ->
         PayFeeAmount(ev.payer, ev.amt)
    [] ev.action = "AppRedeemOnChain" ->
         AppRedeemWith(ev.r, ev.w, ev.amt)
    [] ev.action = "SettleRedemption" ->
         SettleRedemption(ev.r)
    [] ev.action = "BankPayCommit" ->
         BankPayCommit(ev.r)
    [] ev.action = "LinkPayoutReceipt" ->
         LinkPayoutReceipt(ev.r)
    [] ev.action = "DirectRedeemOnChain" ->
         DirectRedeemWith(ev.r, ev.w, ev.amt)
    [] ev.action = "AdvancePin" ->
         AdvancePin
    [] OTHER ->
         FALSE

TraceInit ==
  /\ Init
  /\ l = 1
  /\ StateMatches(Trace[1])

TraceStep ==
  /\ l < Len(Trace)
  /\ LET ev == Trace[l + 1]
     IN /\ StepAction(ev)
        /\ NextStateMatches(ev)
        /\ l' = l + 1

TraceDone ==
  /\ l = Len(Trace)
  /\ UNCHANGED traceVars

TraceNext ==
  TraceStep \/ TraceDone

TraceSpec ==
  TraceInit /\ [][TraceNext]_traceVars /\ WF_traceVars(TraceStep)

TraceComplete == <>(l = Len(Trace))
=============================================================================
