------------------------- MODULE RecoveryCodesHead -------------------------
(***************************************************************************)
(* HEAD 4a42657 fidelity check for tla/beyond/ui/RecoveryCodes.tla:        *)
(* Models web/main.tsx:74-86 where PaymentSession's signing-mode refresh   *)
(* calls currentSession(), and a transient network/503 error falls into    *)
(* `.catch(lose)` -> `setWallet(null)`, unmounting ProfileRecovery and     *)
(* silently destroying unsaved recovery codes even with Fix = TRUE!        *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS Fix, AllowRefreshError, FixRefresh

VARIABLES srv, sessMode, mounted, onSettings, codes, saved, userLeft

vars == <<srv, sessMode, mounted, onSettings, codes, saved, userLeft>>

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

Enroll ==
  /\ srv = "none" /\ mounted /\ onSettings /\ codes = "none"
  /\ srv' = "setup" /\ codes' = "held"
  /\ UNCHANGED <<sessMode, mounted, onSettings, saved, userLeft>>

Save ==
  /\ codes = "held" /\ ~saved
  /\ saved' = TRUE
  /\ UNCHANGED <<srv, sessMode, mounted, onSettings, codes, userLeft>>

Ceremony ==
  /\ srv = "setup" /\ srv' = "approve"
  /\ UNCHANGED <<sessMode, mounted, onSettings, codes, saved, userLeft>>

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

\* web/main.tsx:74-86: on signing mismatch, calls currentSession().
\* If currentSession() succeeds -> keeps Wallet mounted and updates sessMode.
\* If currentSession() fails transiently (network/503) -> `.catch(lose)` -> setWallet(null)!
Poll ==
  /\ mounted
  /\ WalletApi \notin {"503", sessMode}
  /\ IF Fix
     THEN \/ /\ sessMode' = WalletApi
             /\ UNCHANGED <<mounted, onSettings, codes>>
          \/ /\ AllowRefreshError
             /\ IF FixRefresh
                THEN UNCHANGED <<sessMode, mounted, onSettings, codes>>
                ELSE /\ mounted' = FALSE /\ onSettings' = FALSE
                     /\ codes' = Drop(codes)
                     /\ UNCHANGED sessMode
     ELSE /\ mounted' = FALSE /\ onSettings' = FALSE
          /\ codes' = Drop(codes)
          /\ UNCHANGED sessMode
  /\ UNCHANGED <<srv, saved, userLeft>>

Leave ==
  /\ mounted /\ onSettings
  /\ onSettings' = FALSE /\ codes' = Drop(codes)
  /\ userLeft' = (userLeft \/ (codes = "held" /\ ~saved))
  /\ UNCHANGED <<srv, sessMode, mounted, saved>>

Visit ==
  /\ mounted /\ ~onSettings /\ onSettings' = TRUE
  /\ UNCHANGED <<srv, sessMode, mounted, codes, saved, userLeft>>

SignIn ==
  /\ ~mounted /\ WalletApi # "503"
  /\ mounted' = TRUE /\ sessMode' = WalletApi
  /\ UNCHANGED <<srv, onSettings, codes, saved, userLeft>>

Next == Enroll \/ Save \/ Ceremony \/ Sign \/ Seal \/ Finalize \/ Poll \/ Leave \/ Visit \/ SignIn
Spec == Init /\ [][Next]_vars

NoSilentDiscard == codes = "gone" => (saved \/ userLeft)
=============================================================================
