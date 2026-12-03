-------------------------- MODULE UserPaysFallback --------------------------
(***************************************************************************)
(* Formal model of the Sponsor-Declined Review & User-Pays-Fee Fallback    *)
(* flow across frontend PaymentSession, backend prepare/bind, Tempo chain, *)
(* and activity scanner at HEAD 4a42657.                                   *)
(*                                                                         *)
(* Models exact code at HEAD 4a42657:                                      *)
(*   - shared/protocol/fee-payment.ts:6-38                                 *)
(*       feePayments = ['sponsor', 'wallet'], refusalStatus = 422,         *)
(*       sponsorRefusal prefix                                             *)
(*   - server/relay/prepare.ts:191-260                                     *)
(*       review() refuses sponsor on maxFeePerGas > feePerGasLimit;        *)
(*       wallet-paid omits feePayer placeholder                            *)
(*   - server/relay/policy.ts:30-69                                        *)
(*       verifyHandoff (0x78, needs sponsor co-sign) vs                    *)
(*       verifyWalletPaid (0x76, ALREADY final & broadcastable!)           *)
(*   - server/main/sponsored.ts:226-291, 316-459, 544-745                  *)
(*       sponsorRefuses(), admitReview(), prepareSigning(), bind(),        *)
(*       sponsorBudget() (checks reserved + ceiling and wallet_budget!)    *)
(*   - web/payments/paymentSession.ts:314-368                              *)
(*       create(), declined state (only on 422 sponsor refusal!), payFee() *)
(*   - server/workers/reconcile.ts:16-23, 113-150                          *)
(*       walletPaidAttempt() classifies Transfer(owner->feeManager) as     *)
(*       'fee' ONLY if signed_attempts already exists; else 'transfer'!    *)
(*   - server/storage/sponsored-receipt.ts:111-120, 255-264                *)
(*       linkEvent() throws 'Conflicting finalized evidence' if existing   *)
(*       event_type = 'transfer' contradicts 'fee'!                        *)
(*   - server/payments/operations.ts:200-220                               *)
(*       expire() marks 'prepared' op 'expired' if no signed_attempts and  *)
(*       no finalized_events with operation_id = op.id!                    *)
(*                                                                         *)
(* Key bugs captured & checked against fixes:                              *)
(*   1. Reserve-contention livelock (sponsored.ts:234,283 vs 643):         *)
(*      admitReview() and sponsorRefuses() check on-chain sponsorUnits     *)
(*      WITHOUT subtracting sponsor_budget.reserved (and without checking  *)
(*      wallet_budget daily limit). When sponsorUnits >= ceiling but       *)
(*      sponsorUnits - reserved < ceiling, sponsored prepare SUCCEEDS,     *)
(*      bind() FAILS 409 (not 422), AND wallet-paid prepare is REFUSED     *)
(*      ("Sponsorship is available again") -> complete fallback livelock!  *)
(*   2. Wallet-paid early broadcast (policy.ts:45, reconcile.ts:116-143,   *)
(*      operations.ts:213-220, sponsored-receipt.ts:115):                  *)
(*      Because a wallet-paid 0x76 tx is already broadcastable once signed *)
(*      in the browser, broadcasting it before bind() commits causes:      *)
(*      (a) scanner indexes the fee Transfer as event_type='transfer' with *)
(*          operation_id=NULL;                                             *)
(*      (b) if early broadcast occurs before bind preflight, bind rejects  *)
(*          409 and expire() marks the MINED op 'expired' (stranding       *)
(*          redemption payouts!);                                          *)
(*      (c) if early broadcast + scan occur between bind preflight (:575)  *)
(*          and bind DB commit (:580), bind commits signed_attempts, then  *)
(*          postSponsored() throws 'Conflicting finalized evidence' (:120)!*)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
  ALLOW_RESERVE_CONTENTION, \* BOOLEAN: other ops reserve sponsor float
  ALLOW_EARLY_BROADCAST,    \* BOOLEAN: signed 0x76 wallet-paid tx broadcast pre-bind
  FIX_RESERVE_CHECK,        \* BOOLEAN: admitReview & sponsorRefuses check (bal - reserved)
  FIX_EARLY_BROADCAST       \* BOOLEAN: scanner/bind/expire reconcile pre-bind 0x76 tx safely

VARIABLES
  sponsorBal,         \* 0..1: sponsor on-chain demoUSD balance (ceiling = 1)
  sponsorReserved,    \* 0..1: sponsor_budget.reserved held by OTHER in-flight ops
  gasAboveCap,        \* BOOLEAN: network maxFeePerGas > p.feePerGasLimit
  isLimited,          \* BOOLEAN: recovery limited passkey B session
  opKind,             \* "transfer" | "redemption"
  thisOpReserved,     \* 0..1: reservation held by THIS operation (must be 0 for wallet-paid)

  uiState,            \* "idle" | "declined_offer" | "reviewing" | "handed_off" | "done"
  feeMode,            \* "none" | "sponsor" | "wallet"
  txSigned,           \* BOOLEAN: user signed tx in browser (0x78 if sponsor, 0x76 if wallet)

  opState,            \* "none" | "prepared" | "signed" | "finalized" | "expired" | "settled"
  attState,           \* "none" | "queued" | "finalized" | "conflicted"
  bindPreflighted,    \* BOOLEAN: bind() passed preflight(:575) before db.transaction(:580)

  onChain,            \* "none" | "mined"
  scannedFeeType,     \* "none" | "transfer" | "fee"
  scannedLinked,      \* BOOLEAN: finalized_events.operation_id IS NOT NULL
  redemptionPaid      \* BOOLEAN: bank payout completed (for redemption)

vars == <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
          uiState, feeMode, txSigned, opState, attState, bindPreflighted,
          onChain, scannedFeeType, scannedLinked, redemptionPaid>>

Ceiling == 1

SponsorRefusesAtPrepare ==
  \/ gasAboveCap
  \/ IF FIX_RESERVE_CHECK
     THEN (sponsorBal - sponsorReserved < Ceiling)
     ELSE (sponsorBal < Ceiling)

SponsorHasBindCapacity ==
  /\ ~gasAboveCap
  /\ sponsorBal >= sponsorReserved + Ceiling

Init ==
  /\ sponsorBal \in {0, 1}
  /\ sponsorReserved \in (IF ALLOW_RESERVE_CONTENTION THEN {0, 1} ELSE {0})
  /\ sponsorReserved <= sponsorBal
  /\ gasAboveCap \in {FALSE, TRUE}
  /\ isLimited \in {FALSE, TRUE}
  /\ opKind \in {"transfer", "redemption"}
  /\ ~(isLimited /\ opKind = "redemption")
  /\ thisOpReserved = 0
  /\ uiState = "idle"
  /\ feeMode = "none"
  /\ txSigned = FALSE
  /\ opState = "none"
  /\ attState = "none"
  /\ bindPreflighted = FALSE
  /\ onChain = "none"
  /\ scannedFeeType = "none"
  /\ scannedLinked = FALSE
  /\ redemptionPaid = FALSE

PrepareSponsoredOK ==
  /\ uiState = "idle" /\ opState = "none"
  /\ ~SponsorRefusesAtPrepare
  /\ uiState' = "reviewing"
  /\ feeMode' = "sponsor"
  /\ opState' = "prepared"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 txSigned, attState, bindPreflighted, onChain, scannedFeeType, scannedLinked,
                 redemptionPaid>>

PrepareSponsoredDeclined ==
  /\ uiState = "idle" /\ opState = "none"
  /\ SponsorRefusesAtPrepare
  /\ uiState' = IF isLimited THEN "done" ELSE "declined_offer"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 feeMode, txSigned, opState, attState, bindPreflighted, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

PrepareWalletPaidOK ==
  /\ uiState = "declined_offer" /\ opState = "none"
  /\ ~isLimited
  /\ SponsorRefusesAtPrepare
  /\ uiState' = "reviewing"
  /\ feeMode' = "wallet"
  /\ opState' = "prepared"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 txSigned, attState, bindPreflighted, onChain, scannedFeeType, scannedLinked,
                 redemptionPaid>>

UserDeclinesFallback ==
  /\ uiState = "declined_offer"
  /\ uiState' = "done"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 feeMode, txSigned, opState, attState, bindPreflighted, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

BrowserSign ==
  /\ uiState = "reviewing" /\ opState = "prepared" /\ ~txSigned
  /\ txSigned' = TRUE
  /\ uiState' = "handed_off"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 feeMode, opState, attState, bindPreflighted, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

BindSponsoredOK ==
  /\ uiState = "handed_off" /\ feeMode = "sponsor" /\ txSigned /\ opState = "prepared"
  /\ SponsorHasBindCapacity
  /\ opState' = "signed"
  /\ attState' = "queued"
  /\ thisOpReserved' = Ceiling
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind,
                 uiState, feeMode, txSigned, bindPreflighted, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

BindSponsoredFail409 ==
  /\ uiState = "handed_off" /\ feeMode = "sponsor" /\ txSigned /\ opState = "prepared"
  /\ ~SponsorHasBindCapacity
  /\ uiState' = "reviewing"
  /\ txSigned' = FALSE
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 feeMode, opState, attState, bindPreflighted, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

\* Split wallet-paid bind into preflight (:575) and DB commit (:580) to capture the
\* exact window where early broadcast + scanner run between preflight and DB commit!
BindWalletPaidPreflight ==
  /\ uiState = "handed_off" /\ feeMode = "wallet" /\ txSigned /\ opState = "prepared"
  /\ ~bindPreflighted
  /\ (onChain = "none" \/ FIX_EARLY_BROADCAST)
  /\ bindPreflighted' = TRUE
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 uiState, feeMode, txSigned, opState, attState, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

BindWalletPaidCommit ==
  /\ uiState = "handed_off" /\ feeMode = "wallet" /\ txSigned /\ opState = "prepared"
  /\ bindPreflighted
  /\ opState' = "signed"
  /\ attState' = "queued"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 uiState, feeMode, txSigned, bindPreflighted, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

BindWalletPaidStaleNonce409 ==
  /\ uiState = "handed_off" /\ feeMode = "wallet" /\ txSigned /\ opState = "prepared"
  /\ ~bindPreflighted /\ onChain = "mined" /\ ~FIX_EARLY_BROADCAST
  /\ uiState' = "reviewing"
  /\ txSigned' = FALSE
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 feeMode, opState, attState, bindPreflighted, onChain, scannedFeeType,
                 scannedLinked, redemptionPaid>>

ExpirePrepared ==
  /\ opState = "prepared" /\ attState = "none" /\ ~scannedLinked
  /\ ~(FIX_EARLY_BROADCAST /\ feeMode = "wallet" /\ onChain = "mined")
  /\ opState' = "expired"
  /\ uiState' = "done"
  /\ txSigned' = FALSE
  /\ bindPreflighted' = FALSE
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 feeMode, attState, onChain, scannedFeeType, scannedLinked, redemptionPaid>>

MineAfterBind ==
  /\ attState = "queued" /\ onChain = "none"
  /\ onChain' = "mined"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 uiState, feeMode, txSigned, opState, attState, bindPreflighted,
                 scannedFeeType, scannedLinked, redemptionPaid>>

EarlyBroadcastAndMine ==
  /\ ALLOW_EARLY_BROADCAST
  /\ feeMode = "wallet" /\ txSigned /\ onChain = "none" /\ attState = "none"
  /\ onChain' = "mined"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 uiState, feeMode, txSigned, opState, attState, bindPreflighted,
                 scannedFeeType, scannedLinked, redemptionPaid>>

ScannerIndex ==
  /\ onChain = "mined" /\ scannedFeeType = "none"
  /\ IF feeMode = "sponsor" \/ attState # "none" \/ FIX_EARLY_BROADCAST
     THEN /\ scannedFeeType' = "fee"
          /\ scannedLinked' = (attState # "none" \/ FIX_EARLY_BROADCAST)
     ELSE /\ scannedFeeType' = "transfer"
          /\ scannedLinked' = FALSE
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind, thisOpReserved,
                 uiState, feeMode, txSigned, opState, attState, bindPreflighted,
                 onChain, redemptionPaid>>

PostSponsored ==
  /\ attState = "queued" /\ onChain = "mined"
  /\ IF scannedFeeType = "transfer" /\ ~FIX_EARLY_BROADCAST
     THEN /\ attState' = "conflicted"
          /\ UNCHANGED <<thisOpReserved, opState, uiState, scannedFeeType, scannedLinked, redemptionPaid>>
     ELSE /\ attState' = "finalized"
          /\ thisOpReserved' = 0
          /\ scannedFeeType' = "fee"
          /\ scannedLinked' = TRUE
          /\ opState' = IF opKind = "redemption" THEN "settled" ELSE "finalized"
          /\ redemptionPaid' = (opKind = "redemption")
          /\ uiState' = "done"
  /\ UNCHANGED <<sponsorBal, sponsorReserved, gasAboveCap, isLimited, opKind,
                 feeMode, txSigned, bindPreflighted, onChain>>

Next ==
  \/ PrepareSponsoredOK
  \/ PrepareSponsoredDeclined
  \/ PrepareWalletPaidOK
  \/ UserDeclinesFallback
  \/ BrowserSign
  \/ BindSponsoredOK
  \/ BindSponsoredFail409
  \/ BindWalletPaidPreflight
  \/ BindWalletPaidCommit
  \/ BindWalletPaidStaleNonce409
  \/ ExpirePrepared
  \/ MineAfterBind
  \/ EarlyBroadcastAndMine
  \/ ScannerIndex
  \/ PostSponsored

Fairness ==
  /\ WF_vars(PrepareSponsoredOK)
  /\ WF_vars(PrepareSponsoredDeclined)
  /\ WF_vars(PrepareWalletPaidOK)
  /\ WF_vars(BrowserSign)
  /\ WF_vars(BindSponsoredOK)
  /\ WF_vars(BindSponsoredFail409)
  /\ WF_vars(BindWalletPaidPreflight)
  /\ WF_vars(BindWalletPaidCommit)
  /\ WF_vars(BindWalletPaidStaleNonce409)
  /\ WF_vars(MineAfterBind)
  /\ WF_vars(ScannerIndex)
  /\ WF_vars(PostSponsored)

Spec == Init /\ [][Next]_vars /\ Fairness

TypeOK ==
  /\ sponsorBal \in 0..1 /\ sponsorReserved \in 0..1 /\ thisOpReserved \in 0..1
  /\ uiState \in {"idle", "declined_offer", "reviewing", "handed_off", "done"}
  /\ feeMode \in {"none", "sponsor", "wallet"}
  /\ opState \in {"none", "prepared", "signed", "finalized", "expired", "settled"}
  /\ attState \in {"none", "queued", "finalized", "conflicted"}
  /\ bindPreflighted \in BOOLEAN
  /\ onChain \in {"none", "mined"}
  /\ scannedFeeType \in {"none", "transfer", "fee"}

LimitedNeverWalletPaid == isLimited => (feeMode # "wallet")
WalletPaidZeroSponsorReserve == (feeMode = "wallet") => (thisOpReserved = 0)
NoMinedMarkedExpired == ~(onChain = "mined" /\ opState = "expired")
NoConflictingFeeSettlement == attState # "conflicted"

Safety ==
  TypeOK /\ LimitedNeverWalletPaid /\ WalletPaidZeroSponsorReserve
  /\ NoMinedMarkedExpired /\ NoConflictingFeeSettlement

FallbackMakesProgress ==
  (~isLimited /\ [](uiState # "done" \/ opState \in {"finalized", "settled"}))
    => <>(opState \in {"finalized", "settled"})

NoBind409Trap ==
  []((opState = "prepared" /\ feeMode = "sponsor" /\ ~isLimited)
      => <>(opState \in {"finalized", "settled", "expired"}))
=============================================================================
