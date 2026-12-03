---------------------------- MODULE RecoveryCodes ----------------------------
(* Profile recovery setup: the two private codes live only in React state, and the
   wallet's signing mode flips from primitive to enrolled once the enrollment is final.
   Snapshot 127188a (beyond/):

   Browser
     web/recovery/RecoveryPanel.tsx:135-145  enroll reply -> progress {operation, locator,
                                             issued: true}; the only copy of both codes
     web/recovery/client.ts:11               codes never enter URLs or storage
     web/recovery/RecoveryPanel.tsx:509-546  SavedCodes: "Save ... before you leave this page"
     web/ui/Wallet.tsx:457-462               ProfileRecovery mounts inside Wallet on /settings
     web/payments/usePayments.ts:28-43       PaymentSession polls while Wallet is mounted
     web/live-status/liveStatus.ts:17-23     every 5 s visible, 30 s hidden, 2-30 s backoff
     web/payments/paymentSession.ts:145-148  snapshot signing differs -> expire()
     web/wallet/authority.ts:8-28            sameSigning(primitive, enrolled) = FALSE
     web/main.tsx:64-67,140                  expire = setWallet(null): Landing replaces Wallet
     web/wallet/sign-payment.ts:27-40        enrolled payments need signing.config, so the
                                             Identity itself must change (no "ignore" fix)
   Server
     server/recovery-service/intake.ts:44-92  enroll; refused once recovery.enrollment exists
     server/recovery-service/workflow.ts:62-93,96-170,172-234  approve, seal, settle->enrolled
     server/recovery-bridge/journal.ts:171    seal reserves H in recovery_signers
     server/main/payment-authority.ts:120-128 row.h present => phase 'enrolled'
     server/main/payment-authority.ts:97,105-118  enrolled requires the chain config: throws
                                              (RecoveryError) until the upgrade is final
     server/identity/payment-session.ts:67-70 only InvalidProof maps to 401; others -> 503
                                              (server/main/app.ts:74-80)

   Fix = TRUE: on a signing mismatch PaymentSession asks App to re-read GET
   /api/identity/session (web/wallet/session.ts:73-101) and, for the same credential id,
   setWallet(next). Wallet (key wallet.id, main.tsx:231) and ProfileRecovery (key wallet.id,
   Wallet.tsx:459) keep their React state. A different credential still expires. *)
EXTENDS Naturals

CONSTANT Fix

VARIABLES
  srv,        \* recovery operation: none setup approve signed sealed final
  sessMode,   \* signing mode in the browser Identity: primitive | enrolled
  mounted,    \* Wallet subtree mounted (signed in)
  onSettings, \* /settings shown, so RecoveryPanel is mounted
  codes,      \* none | held (React state) | gone
  saved,      \* the person copied the codes elsewhere
  userLeft    \* the person chose to leave while the codes were held unsaved

vars == <<srv, sessMode, mounted, onSettings, codes, saved, userLeft>>

\* What GET /api/wallet answers for this wallet.
WalletApi ==
  CASE srv \in {"none", "setup", "approve", "signed"} -> "primitive"
    [] srv = "sealed" -> "503"
    [] srv = "final" -> "enrolled"

TypeOK ==
  /\ srv \in {"none", "setup", "approve", "signed", "sealed", "final"}
  /\ sessMode \in {"primitive", "enrolled"}
  /\ mounted \in BOOLEAN /\ onSettings \in BOOLEAN
  /\ codes \in {"none", "held", "gone"}
  /\ saved \in BOOLEAN /\ userLeft \in BOOLEAN

Init ==
  /\ srv = "none" /\ sessMode = "primitive"
  /\ mounted = TRUE /\ onSettings = TRUE
  /\ codes = "none" /\ saved = FALSE /\ userLeft = FALSE

Drop(c) == IF c = "held" THEN "gone" ELSE c

\* RecoveryPanel.tsx:135-145. Enroll inserts its row only while no enrollment exists.
Enroll ==
  /\ srv = "none" /\ mounted /\ onSettings /\ codes = "none"
  /\ srv' = "setup" /\ codes' = "held"
  /\ UNCHANGED <<sessMode, mounted, onSettings, saved, userLeft>>

Save ==
  /\ codes = "held" /\ ~saved
  /\ saved' = TRUE
  /\ UNCHANGED <<srv, sessMode, mounted, onSettings, codes, userLeft>>

\* Inbox confirmation and the credential ceremony, abstracted.
Ceremony ==
  /\ srv = "setup" /\ srv' = "approve"
  /\ UNCHANGED <<sessMode, mounted, onSettings, codes, saved, userLeft>>

\* Operation.tsx:107-121 "Sign with daily passkey" -> approve (workflow.ts:62-93).
Sign ==
  /\ srv = "approve" /\ mounted /\ onSettings
  /\ srv' = "signed"
  /\ UNCHANGED <<sessMode, mounted, onSettings, codes, saved, userLeft>>

Seal ==
  /\ srv = "signed" /\ srv' = "sealed"
  /\ UNCHANGED <<sessMode, mounted, onSettings, codes, saved, userLeft>>

Finalize ==
  /\ srv = "sealed" /\ srv' = "final"
  /\ UNCHANGED <<sessMode, mounted, onSettings, codes, saved, userLeft>>

\* paymentSession.ts:139-149. A 503 changes nothing (handleExpiry acts on 401 only).
Poll ==
  /\ mounted
  /\ WalletApi \notin {"503", sessMode}
  /\ IF Fix
       THEN /\ sessMode' = WalletApi
            /\ UNCHANGED <<mounted, onSettings, codes>>
       ELSE /\ mounted' = FALSE /\ onSettings' = FALSE
            /\ codes' = Drop(codes)
            /\ UNCHANGED sessMode
  /\ UNCHANGED <<srv, saved, userLeft>>

\* The person navigates away themselves after the page told them to save first.
Leave ==
  /\ mounted /\ onSettings
  /\ onSettings' = FALSE /\ codes' = Drop(codes)
  /\ userLeft' = (userLeft \/ (codes = "held" /\ ~saved))
  /\ UNCHANGED <<srv, sessMode, mounted, saved>>

Visit ==
  /\ mounted /\ ~onSettings /\ onSettings' = TRUE
  /\ UNCHANGED <<srv, sessMode, mounted, codes, saved, userLeft>>

\* Sign in again; refused with 503 while the upgrade is sealed but not final.
SignIn ==
  /\ ~mounted /\ WalletApi # "503"
  /\ mounted' = TRUE /\ sessMode' = WalletApi
  /\ UNCHANGED <<srv, onSettings, codes, saved, userLeft>>

Next ==
  Enroll \/ Save \/ Ceremony \/ Sign \/ Seal \/ Finalize \/ Poll \/ Leave \/ Visit \/ SignIn

Spec == Init /\ [][Next]_vars

\* The page never discards codes the person has not saved, unless the person left.
NoSilentDiscard == codes = "gone" => (saved \/ userLeft)

\* With the fix the mounted Identity converges on the server mode (no stale config signs).
ModeNeverAhead == mounted /\ sessMode = "enrolled" => srv = "final"
=============================================================================
