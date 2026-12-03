----------------------- MODULE MintRedemptionAccounting -----------------------
(***************************************************************************)
(* End-to-end financial accounting, conservation, cap enforcement, crash / *)
(* retry idempotency, lagged-checkpoint report reconciliation, and         *)
(* direct-to-controller redemption model for demoUSD at HEAD 4a42657.      *)
(*                                                                         *)
(* Models exact code at HEAD 4a42657:                                      *)
(*   - contracts/MintController.vy:43-52, 96-147                           *)
(*       CALL_CAP, SUPPLY_CAP, minted[ref], redeemed[holder][ref],         *)
(*       exact allowance check, mint(), redeem()                           *)
(*   - db/migrations/001-payments.sql:94-178                               *)
(*       bank_movements, cash_movements, cash_position (0..MAX_CASH_CENTS),*)
(*       funded_obligations, burn_payables                                 *)
(*   - server/payments/operations.ts:77, 324-326, 473-488                  *)
(*       MAX_CASH_CENTS admission gate, atomic credit+obligation+job       *)
(*   - server/storage/receipts.ts:43-135                                   *)
(*       postMint, afterRevert, maxMintReverts = 3 quarantine              *)
(*   - server/redemption/settle.ts:134-192                                 *)
(*       settleRedemption (creates burn_payables, idempotent replay)       *)
(*   - server/redemption/payout.ts:11-52 & server/payments/bank.ts:51-103  *)
(*       payRedemption (lookup -> bank.pay -> crash window -> link receipt)*)
(*   - server/admin/snapshot.ts:62-82, 172-181 & server/admin/report.ts:81-88 *)
(*       checkpointed conservation equation:                               *)
(*       cash + laterDebits == supplyAtPin + fundedAtPin + unpaidAtPin     *)
(*                             + unclaimedAtPin                            *)
(*                                                                         *)
(* All monetary amounts are in whole cents (1 cent = 10,000 base units).   *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  Wallets,              \* e.g. {"w1", "w2"}
  CALL_CAP,             \* per-tx cap in cents (scaled, e.g. 2)
  SUPPLY_CAP,           \* global supply & cash cap in cents (scaled, e.g. 3)
  MaxDeposits,          \* max deposit operations (e.g. 2)
  MaxAppRedeems,        \* max app redemption operations (e.g. 2)
  MaxDirectRedeems,     \* max direct-to-controller redemptions (e.g. 1)
  MaxReverts,           \* maxMintReverts before quarantine (e.g. 2)
  ALLOW_MINT_REVERT,    \* BOOLEAN: allow mint tx to revert on-chain
  ALLOW_DIRECT_REDEEM,  \* BOOLEAN: allow direct MintController.redeem()
  FIX_DIRECT_PAYOUT,    \* BOOLEAN: automated claim/payout for direct redeems
  FIX_QUARANTINE_REFUND \* BOOLEAN: refund cash on quarantined mint

DepIds == 1..MaxDeposits
AppRedIds == 1..MaxAppRedeems
DirRedIds == 1..MaxDirectRedeems

VARIABLES
  \* --- On-chain state (at current finalized head) ---
  headBlock,            \* Nat: current finalized block height (monotone)
  pinBlock,             \* Nat: settlement cursor checkpoint <= headBlock
  bal,                  \* [Wallets -> Nat]: token balances at headBlock
  feeManagerBal,        \* Nat: TIP-20 fees held by FeeManager (still in supply!)
  totalSupply,          \* Nat: on-chain TIP-20 totalSupply at headBlock
  supplyHistory,        \* [1..MaxBlocks -> Nat]: supply recorded at each block

  \* --- Off-chain Bank / Cash ledger ---
  cash,                 \* Nat: cash_position.cents
  totalDeposited,       \* ghost: sum of all bank deposit credits
  totalPaidOut,         \* ghost: sum of all bank redemption debits + refunds

  \* --- Deposit & MintController.mint lifecycle ---
  depState,             \* [DepIds -> {"none", "funded", "minted_unposted", "settled", "quarantined", "refunded"}]
  depWallet,            \* [DepIds -> Wallets]
  depAmt,               \* [DepIds -> 0..CALL_CAP]
  depReverts,           \* [DepIds -> 0..MaxReverts]
  depMintBlock,         \* [DepIds -> Nat] (0 if not yet minted on-chain)
  depMintCount,         \* ghost [DepIds -> 0..1]: MintController.minted[ref] count

  \* --- App Redemption & Bank Payout lifecycle ---
  appState,             \* [AppRedIds -> {"none", "burned_unsettled", "payable", "paid_unlinked", "settled"}]
  appWallet,            \* [AppRedIds -> Wallets]
  appAmt,               \* [AppRedIds -> 0..CALL_CAP]
  appBurnBlock,         \* [AppRedIds -> Nat] (0 if not yet burned on-chain)
  appPayoutCount,       \* ghost [AppRedIds -> 0..1]: bank_movements debit count

  \* --- Direct-to-Controller Redemption lifecycle ---
  dirState,             \* [DirRedIds -> {"none", "burned", "paid"}]
  dirWallet,            \* [DirRedIds -> Wallets]
  dirAmt,               \* [DirRedIds -> 0..CALL_CAP]
  dirBurnBlock          \* [DirRedIds -> Nat] (0 if not yet burned)

vars == <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
          cash, totalDeposited, totalPaidOut,
          depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
          appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
          dirState, dirWallet, dirAmt, dirBurnBlock>>

MaxBlocks == MaxDeposits + MaxAppRedeems + MaxDirectRedeems + 1
AnyWallet == CHOOSE w \in Wallets : TRUE

RECURSIVE SumSet(_, _)
SumSet(S, f) ==
  IF S = {} THEN 0
  ELSE LET x == CHOOSE y \in S : TRUE
       IN f[x] + SumSet(S \ {x}, f)

Init ==
  /\ headBlock = 1
  /\ pinBlock = 1
  /\ bal = [w \in Wallets |-> 0]
  /\ feeManagerBal = 0
  /\ totalSupply = 0
  /\ supplyHistory = [b \in 1..MaxBlocks |-> 0]
  /\ cash = 0
  /\ totalDeposited = 0
  /\ totalPaidOut = 0
  /\ depState = [d \in DepIds |-> "none"]
  /\ depWallet = [d \in DepIds |-> AnyWallet]
  /\ depAmt = [d \in DepIds |-> 0]
  /\ depReverts = [d \in DepIds |-> 0]
  /\ depMintBlock = [d \in DepIds |-> 0]
  /\ depMintCount = [d \in DepIds |-> 0]
  /\ appState = [r \in AppRedIds |-> "none"]
  /\ appWallet = [r \in AppRedIds |-> AnyWallet]
  /\ appAmt = [r \in AppRedIds |-> 0]
  /\ appBurnBlock = [r \in AppRedIds |-> 0]
  /\ appPayoutCount = [r \in AppRedIds |-> 0]
  /\ dirState = [r \in DirRedIds |-> "none"]
  /\ dirWallet = [r \in DirRedIds |-> AnyWallet]
  /\ dirAmt = [r \in DirRedIds |-> 0]
  /\ dirBurnBlock = [r \in DirRedIds |-> 0]

\* ---------------- 1. Deposit & Issuance ----------------

\* operations.ts:324, 473-488: atomic bank credit + cash_position + funded_obligations + mint_jobs
CreateDepositWith(d, w, amt) ==
  /\ d \in DepIds
  /\ w \in Wallets
  /\ amt \in 1..CALL_CAP
  /\ depState[d] = "none"
  /\ \A j \in 1..(d - 1) : depState[j] # "none"   \* symmetry breaking on deposit IDs
  /\ cash + amt <= SUPPLY_CAP
  /\ cash' = cash + amt
  /\ totalDeposited' = totalDeposited + amt
  /\ depState' = [depState EXCEPT ![d] = "funded"]
  /\ depWallet' = [depWallet EXCEPT ![d] = w]
  /\ depAmt' = [depAmt EXCEPT ![d] = amt]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 totalPaidOut, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

CreateDeposit(d) ==
  \E w \in Wallets, amt \in 1..CALL_CAP : CreateDepositWith(d, w, amt)

\* MintController.vy:104-123: issuer mints for funded deposit in a new finalized block
MintOnChainSuccess(d) ==
  /\ depState[d] = "funded"
  /\ depMintCount[d] = 0                          \* MintController.minted[ref] == false
  /\ headBlock < MaxBlocks
  /\ totalSupply + depAmt[d] <= SUPPLY_CAP        \* MintController.SUPPLY_CAP check
  /\ LET b == headBlock + 1
         newSup == totalSupply + depAmt[d]
     IN
       /\ headBlock' = b
       /\ bal' = [bal EXCEPT ![depWallet[d]] = @ + depAmt[d]]
       /\ totalSupply' = newSup
       /\ supplyHistory' = [supplyHistory EXCEPT ![b] = newSup]
       /\ depState' = [depState EXCEPT ![d] = "minted_unposted"]
       /\ depMintBlock' = [depMintBlock EXCEPT ![d] = b]
       /\ depMintCount' = [depMintCount EXCEPT ![d] = @ + 1]
  /\ UNCHANGED <<pinBlock, feeManagerBal, cash, totalDeposited, totalPaidOut,
                 depWallet, depAmt, depReverts,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

\* server/storage/receipts.ts:110-135: mint reverts; after MaxReverts, quarantined!
MintOnChainRevert(d) ==
  /\ ALLOW_MINT_REVERT
  /\ depState[d] = "funded"
  /\ depMintCount[d] = 0
  /\ IF depReverts[d] + 1 < MaxReverts
     THEN /\ depReverts' = [depReverts EXCEPT ![d] = @ + 1]
          /\ UNCHANGED depState
     ELSE /\ depReverts' = [depReverts EXCEPT ![d] = @ + 1]
          /\ depState' = [depState EXCEPT ![d] = "quarantined"]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 cash, totalDeposited, totalPaidOut,
                 depWallet, depAmt, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

\* Proposed fix: refund bank cash for quarantined deposit (absent in HEAD 4a42657)
RefundQuarantinedDeposit(d) ==
  /\ FIX_QUARANTINE_REFUND
  /\ depState[d] = "quarantined"
  /\ cash >= depAmt[d]
  /\ cash' = cash - depAmt[d]
  /\ totalPaidOut' = totalPaidOut + depAmt[d]
  /\ depState' = [depState EXCEPT ![d] = "refunded"]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 totalDeposited, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

\* server/storage/receipts.ts:69-85: postMint links funded_obligations.minted_event_id
PostMint(d) ==
  /\ depState[d] = "minted_unposted"
  /\ depState' = [depState EXCEPT ![d] = "settled"]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 cash, totalDeposited, totalPaidOut,
                 depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

\* ---------------- 2. Transfers & Fee Payments (Supply-Preserving) ----------------

TransferAmount(w1, w2, amt) ==
  /\ w1 \in Wallets
  /\ w2 \in Wallets
  /\ w1 # w2
  /\ amt >= 1
  /\ bal[w1] >= amt
  /\ bal' = [bal EXCEPT ![w1] = @ - amt, ![w2] = @ + amt]
  /\ UNCHANGED <<headBlock, pinBlock, feeManagerBal, totalSupply, supplyHistory,
                 cash, totalDeposited, totalPaidOut,
                 depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

TransferBetweenWallets(w1, w2) ==
  TransferAmount(w1, w2, 1)

\* Fee payment transfers demoUSD to FeeManager (never burns; supply unchanged)
PayFeeAmount(w, amt) ==
  /\ w \in Wallets
  /\ amt >= 1
  /\ bal[w] >= amt
  /\ bal' = [bal EXCEPT ![w] = @ - amt]
  /\ feeManagerBal' = feeManagerBal + amt
  /\ UNCHANGED <<headBlock, pinBlock, totalSupply, supplyHistory,
                 cash, totalDeposited, totalPaidOut,
                 depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

PayFeeToFeeManager(w) ==
  PayFeeAmount(w, 1)

\* ---------------- 3. App Redemption & Bank Payout (with Crash/Retry) ----------------

\* MintController.vy:128-147: approve + redeem burns holder's tokens atomically
AppRedeemWith(r, w, amt) ==
  /\ r \in AppRedIds
  /\ w \in Wallets
  /\ amt \in 1..CALL_CAP
  /\ appState[r] = "none"
  /\ \A j \in 1..(r - 1) : appState[j] # "none"
  /\ headBlock < MaxBlocks
  /\ bal[w] >= amt
  /\ LET b == headBlock + 1
         newSup == totalSupply - amt
     IN
       /\ headBlock' = b
       /\ bal' = [bal EXCEPT ![w] = @ - amt]
       /\ totalSupply' = newSup
       /\ supplyHistory' = [supplyHistory EXCEPT ![b] = newSup]
       /\ appState' = [appState EXCEPT ![r] = "burned_unsettled"]
       /\ appWallet' = [appWallet EXCEPT ![r] = w]
       /\ appAmt' = [appAmt EXCEPT ![r] = amt]
       /\ appBurnBlock' = [appBurnBlock EXCEPT ![r] = b]
  /\ UNCHANGED <<pinBlock, feeManagerBal, cash, totalDeposited, totalPaidOut,
                 depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appPayoutCount, dirState, dirWallet, dirAmt, dirBurnBlock>>

AppRedeemOnChain(r) ==
  \E w \in Wallets, amt \in 1..CALL_CAP : AppRedeemWith(r, w, amt)

\* server/redemption/settle.ts:134-192: creates burn_payables row (receipt_id = NULL)
SettleRedemption(r) ==
  /\ appState[r] = "burned_unsettled"
  /\ appState' = [appState EXCEPT ![r] = "payable"]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 cash, totalDeposited, totalPaidOut,
                 depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

\* server/payments/bank.ts:60-95: bank.pay commits bank_movements & decrements cash_position,
\* then may crash BEFORE payRedemption links burn_payables.receipt_id (state = "paid_unlinked")!
BankPayCommit(r) ==
  /\ appState[r] = "payable"
  /\ appPayoutCount[r] = 0                        \* UNIQUE(operation_id, kind) + FOR UPDATE
  /\ cash >= appAmt[r]
  /\ cash' = cash - appAmt[r]
  /\ totalPaidOut' = totalPaidOut + appAmt[r]
  /\ appPayoutCount' = [appPayoutCount EXCEPT ![r] = @ + 1]
  /\ appState' = [appState EXCEPT ![r] = "paid_unlinked"]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 totalDeposited, depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appWallet, appAmt, appBurnBlock,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

\* server/redemption/payout.ts:29-50: retry finds committed receipt via bank.lookup,
\* links burn_payables.receipt_id, sets operations.state = 'settled' (NO second bank debit!)
LinkPayoutReceipt(r) ==
  /\ appState[r] = "paid_unlinked"
  /\ appState' = [appState EXCEPT ![r] = "settled"]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 cash, totalDeposited, totalPaidOut,
                 depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

\* ---------------- 4. Direct-to-Controller Redemption (Bypassing App) ----------------

DirectRedeemWith(r, w, amt) ==
  /\ ALLOW_DIRECT_REDEEM
  /\ r \in DirRedIds
  /\ w \in Wallets
  /\ amt \in 1..CALL_CAP
  /\ dirState[r] = "none"
  /\ \A j \in 1..(r - 1) : dirState[j] # "none"
  /\ headBlock < MaxBlocks
  /\ bal[w] >= amt
  /\ LET b == headBlock + 1
         newSup == totalSupply - amt
     IN
       /\ headBlock' = b
       /\ bal' = [bal EXCEPT ![w] = @ - amt]
       /\ totalSupply' = newSup
       /\ supplyHistory' = [supplyHistory EXCEPT ![b] = newSup]
       /\ dirState' = [dirState EXCEPT ![r] = "burned"]
       /\ dirWallet' = [dirWallet EXCEPT ![r] = w]
       /\ dirAmt' = [dirAmt EXCEPT ![r] = amt]
       /\ dirBurnBlock' = [dirBurnBlock EXCEPT ![r] = b]
  /\ UNCHANGED <<pinBlock, feeManagerBal, cash, totalDeposited, totalPaidOut,
                 depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount>>

DirectRedeemOnChain(r) ==
  \E w \in Wallets, amt \in 1..CALL_CAP : DirectRedeemWith(r, w, amt)

\* Proposed fix: automated claim/payout for direct-to-controller redemptions (absent in HEAD 4a42657)
PayDirectRedemption(r) ==
  /\ FIX_DIRECT_PAYOUT
  /\ dirState[r] = "burned"
  /\ dirBurnBlock[r] <= pinBlock                  \* finalized & indexed before payout
  /\ cash >= dirAmt[r]
  /\ cash' = cash - dirAmt[r]
  /\ totalPaidOut' = totalPaidOut + dirAmt[r]
  /\ dirState' = [dirState EXCEPT ![r] = "paid"]
  /\ UNCHANGED <<headBlock, pinBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 totalDeposited, depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirWallet, dirAmt, dirBurnBlock>>

\* ---------------- 5. Scanner Settlement Cursor Advance ----------------
\* server/workers/reconcile.ts:316-380: scanner settles every app mint & redemption in block b
\* before advancing settlement cursor pinBlock to b!

AdvancePin ==
  /\ pinBlock < headBlock
  /\ LET nextPin == pinBlock + 1
     IN
       \* Scanner invokes settle() on all app mints and app redemptions in nextPin atomically
       /\ \A d \in DepIds : depMintBlock[d] = nextPin => depState[d] = "settled"
       /\ \A r \in AppRedIds : appBurnBlock[r] = nextPin => appState[r] # "burned_unsettled"
       /\ pinBlock' = nextPin
  /\ UNCHANGED <<headBlock, bal, feeManagerBal, totalSupply, supplyHistory,
                 cash, totalDeposited, totalPaidOut,
                 depState, depWallet, depAmt, depReverts, depMintBlock, depMintCount,
                 appState, appWallet, appAmt, appBurnBlock, appPayoutCount,
                 dirState, dirWallet, dirAmt, dirBurnBlock>>

Next ==
  \/ \E d \in DepIds :
       CreateDeposit(d) \/ MintOnChainSuccess(d) \/ MintOnChainRevert(d)
       \/ RefundQuarantinedDeposit(d) \/ PostMint(d)
  \/ \E w1, w2 \in Wallets : TransferBetweenWallets(w1, w2)
  \/ \E w \in Wallets : PayFeeToFeeManager(w)
  \/ \E r \in AppRedIds :
       AppRedeemOnChain(r) \/ SettleRedemption(r) \/ BankPayCommit(r) \/ LinkPayoutReceipt(r)
  \/ \E r \in DirRedIds : DirectRedeemOnChain(r) \/ PayDirectRedemption(r)
  \/ AdvancePin

Fairness ==
  /\ \A d \in DepIds :
       WF_vars(MintOnChainSuccess(d)) /\ WF_vars(PostMint(d)) /\ WF_vars(RefundQuarantinedDeposit(d))
  /\ \A r \in AppRedIds :
       WF_vars(SettleRedemption(r)) /\ WF_vars(BankPayCommit(r)) /\ WF_vars(LinkPayoutReceipt(r))
  /\ \A r \in DirRedIds : WF_vars(PayDirectRedemption(r))
  /\ WF_vars(AdvancePin)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ======================== ACCOUNTING QUANTITIES ========================

\* At current finalized head:
PendingMintsHead ==
  SumSet({d \in DepIds : depState[d] \in {"funded", "quarantined"}}, depAmt)

PendingAppPayoutsHead ==
  SumSet({r \in AppRedIds : appState[r] \in {"burned_unsettled", "payable"}}, appAmt)

UnclaimedDirectHead ==
  SumSet({r \in DirRedIds : dirState[r] = "burned"}, dirAmt)

\* At lagged settlement checkpoint pinBlock (exact server/admin/report.ts:81-88 formula!):
SupplyAtPin == supplyHistory[pinBlock]

\* snapshot.ts:62: fundedPending = f.operation_id IS NOT NULL AND (m.id IS NULL OR m.block_number > pin)
FundedAtPin ==
  SumSet({d \in DepIds :
    depState[d] \in {"funded", "minted_unposted", "quarantined"}
    \/ (depState[d] = "settled" /\ depMintBlock[d] > pinBlock)}, depAmt)

\* snapshot.ts:63: unpaidBurn = e.block_number <= pin AND b.id IS NULL
UnpaidAppAtPin ==
  SumSet({r \in AppRedIds :
    appState[r] = "payable" /\ appBurnBlock[r] <= pinBlock}, appAmt)

\* snapshot.ts:172-181: unclaimed direct burns at or before pinBlock
UnclaimedDirectAtPin ==
  SumSet({r \in DirRedIds :
    dirState[r] = "burned" /\ dirBurnBlock[r] <= pinBlock}, dirAmt)

\* snapshot.ts:80: laterDebits = -sum(delta_cents) FILTER (WHERE e.block_number > pin)
LaterDebitsAtPin ==
  SumSet({r \in AppRedIds :
    appState[r] \in {"paid_unlinked", "settled"} /\ appBurnBlock[r] > pinBlock}, appAmt)

\* ======================== SAFETY INVARIANTS ========================

TypeOK ==
  /\ headBlock \in 1..MaxBlocks
  /\ pinBlock \in 1..headBlock
  /\ totalSupply \in 0..SUPPLY_CAP
  /\ cash \in 0..SUPPLY_CAP
  /\ feeManagerBal \in 0..SUPPLY_CAP
  /\ \A w \in Wallets : bal[w] \in 0..SUPPLY_CAP

\* 1. Exact real-time conservation at chain head
ExactConservationHead ==
  cash = totalSupply + PendingMintsHead + PendingAppPayoutsHead + UnclaimedDirectHead

\* 2. Exact report conservation at ANY lagged checkpoint pinBlock <= headBlock
\*    Matches server/admin/report.ts:81-88 (`difference == 0`)!
ExactConservationAtPin ==
  cash + LaterDebitsAtPin =
    SupplyAtPin + FundedAtPin + UnpaidAppAtPin + UnclaimedDirectAtPin

\* 3. Sum of all wallet balances + FeeManager equals TIP-20 totalSupply
BalancesSumToSupply ==
  SumSet(Wallets, bal) + feeManagerBal = totalSupply

\* 4. Caps never exceeded
CapsRespected ==
  /\ totalSupply <= SUPPLY_CAP
  /\ cash <= SUPPLY_CAP
  /\ \A d \in DepIds : depAmt[d] <= CALL_CAP
  /\ \A r \in AppRedIds : appAmt[r] <= CALL_CAP
  /\ \A r \in DirRedIds : dirAmt[r] <= CALL_CAP

\* 5. At-most-once mint & at-most-once payout (across crashes & retries)
NoDoubleMintOrPayout ==
  /\ \A d \in DepIds : depMintCount[d] <= 1
  /\ \A r \in AppRedIds : appPayoutCount[r] <= 1

\* 6. Bank cash equals net inflows minus outflows
CashLedgerExact ==
  cash = totalDeposited - totalPaidOut

Safety ==
  TypeOK /\ ExactConservationHead /\ ExactConservationAtPin
  /\ BalancesSumToSupply /\ CapsRespected /\ NoDoubleMintOrPayout /\ CashLedgerExact

\* ======================== LIVENESS PROPERTIES ========================

\* Every app redemption eventually settles and receives its bank payout
AppRedemptionsEventuallyPaid ==
  \A r \in AppRedIds :
    []((appState[r] = "burned_unsettled") => <>(appState[r] = "settled"))

\* Every funded deposit eventually either mints & settles OR gets refunded
DepositsEventuallyResolve ==
  \A d \in DepIds :
    []((depState[d] = "funded") => <>(depState[d] \in {"settled", "refunded"}))

\* Every direct-to-controller redemption eventually gets paid out
DirectRedemptionsEventuallyPaid ==
  \A r \in DirRedIds :
    []((dirState[r] = "burned") => <>(dirState[r] = "paid"))
=============================================================================
