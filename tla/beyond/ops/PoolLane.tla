------------------------------- MODULE PoolLane -------------------------------
(***************************************************************************)
(* Pool-funding broker lane and the operator's manual un-halt (127188a).   *)
(*                                                                         *)
(* Store: one lane record {version, body}; every broker write is a Put     *)
(* conditioned on version = expected, storing expected + 1                 *)
(* (server/pool-funding/aws.ts:286-321, journal.ts:202-223). Each broker   *)
(* step reads the lane, decides, then writes a whole body copied from what *)
(* it read (`{ ...lane.value, ... }`):                                     *)
(*   accept   broker.ts:254-279  (writes even while halted)                *)
(*   reserve  broker.ts:293 (halted -> refuse), 328-329 (journal nonce !=  *)
(*            chain nonce -> halt), 346-352 (inFlight, nonce := chain)     *)
(*   resolve  release final nonce+1 / expired nonce (broker.ts:648-669);   *)
(*            halt 'uncertain' keeps the nonce (537, 582-583, 619, 676-687)*)
(* Operator (deploy/pool-broker/apply:41-44): "compares the journal's lane *)
(* ... with the float's finalized nonce ..., then clears `halted` in the   *)
(* lane record". No tool; the natural act is a console edit of `body`.     *)
(*                                                                         *)
(* Unconditional: the edit keeps the version it read and applies anyway    *)
(*                (console PutItem); FALSE: a CAS that bumps the version.  *)
(* FixNonce:      the edit also sets nonce to the finalized float nonce.   *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Brokers, Unconditional, FixNonce, MaxVer, MaxHalts, MaxUnhalts

ASSUME Unconditional \in BOOLEAN /\ FixNonce \in BOOLEAN

NULL == -1   \* lane.nonce null: before the first reservation (journal.ts:64-65)

VARIABLES lane, chainNonce, included, bpc, snap, op, osnap, ochain,
          nextHalt, issued, cleared, nonceHalts, unhalts

vars == <<lane, chainNonce, included, bpc, snap, op, osnap, ochain,
          nextHalt, issued, cleared, nonceHalts, unhalts>>

Lane0 == [ver |-> 1, halted |-> 0, nonce |-> NULL, inFlight |-> FALSE]

Init ==
  /\ lane = Lane0 /\ chainNonce = 0 /\ included = FALSE
  /\ bpc = [b \in Brokers |-> "idle"] /\ snap = [b \in Brokers |-> Lane0]
  /\ op = "idle" /\ osnap = Lane0 /\ ochain = 0
  /\ nextHalt = 1 /\ issued = {} /\ cleared = {} /\ nonceHalts = 0 /\ unhalts = 0

opVars == <<op, osnap, ochain, cleared, unhalts>>

\* journal.read: a strongly consistent TransactGetItems (aws.ts:259-283)
Read(b) ==
  /\ bpc[b] = "idle"
  /\ bpc' = [bpc EXCEPT ![b] = "read"] /\ snap' = [snap EXCEPT ![b] = lane]
  /\ UNCHANGED <<lane, chainNonce, included, nextHalt, issued, nonceHalts>> /\ UNCHANGED opVars

\* Conditional Put of `body`; a lost race returns false and the loop reads again.
Write(b, body) ==
  /\ IF lane.ver = snap[b].ver
       THEN lane' = [body EXCEPT !.ver = snap[b].ver + 1]
       ELSE UNCHANGED lane
  /\ bpc' = [bpc EXCEPT ![b] = "idle"]

Applied(b) == lane.ver = snap[b].ver

Accept(b) ==
  /\ bpc[b] = "read"
  /\ Write(b, snap[b])
  /\ UNCHANGED <<chainNonce, included, snap, nextHalt, issued, nonceHalts>> /\ UNCHANGED opVars

HaltBody(b, keepNonce) ==
  [snap[b] EXCEPT !.halted = nextHalt, !.inFlight = FALSE]

Reserve(b) ==
  /\ bpc[b] = "read" /\ snap[b].halted = 0 /\ ~snap[b].inFlight
  /\ IF snap[b].nonce # NULL /\ snap[b].nonce # chainNonce
       THEN /\ Write(b, HaltBody(b, TRUE))
            /\ IF Applied(b)
                 THEN /\ nextHalt' = nextHalt + 1 /\ issued' = issued \cup {nextHalt}
                      /\ nonceHalts' = nonceHalts + 1
                 ELSE UNCHANGED <<nextHalt, issued, nonceHalts>>
       ELSE /\ Write(b, [snap[b] EXCEPT !.inFlight = TRUE, !.nonce = chainNonce])
            /\ UNCHANGED <<nextHalt, issued, nonceHalts>>
  /\ UNCHANGED <<chainNonce, included, snap>> /\ UNCHANGED opVars

\* The one signed transaction lands (consumes the reserved nonce).
Include ==
  /\ lane.inFlight /\ ~included /\ lane.nonce = chainNonce
  /\ chainNonce' = chainNonce + 1 /\ included' = TRUE
  /\ UNCHANGED <<lane, bpc, snap, nextHalt, issued, nonceHalts>> /\ UNCHANGED opVars

ResolveFinal(b) ==
  /\ bpc[b] = "read" /\ snap[b].inFlight /\ included
  /\ Write(b, [snap[b] EXCEPT !.inFlight = FALSE, !.nonce = snap[b].nonce + 1])
  /\ included' = IF Applied(b) THEN FALSE ELSE included
  /\ UNCHANGED <<chainNonce, snap, nextHalt, issued, nonceHalts>> /\ UNCHANGED opVars

ResolveExpired(b) ==
  /\ bpc[b] = "read" /\ snap[b].inFlight /\ ~included
  /\ Write(b, [snap[b] EXCEPT !.inFlight = FALSE])
  /\ UNCHANGED <<chainNonce, included, snap, nextHalt, issued, nonceHalts>> /\ UNCHANGED opVars

\* Finalized effects differ, or the nonce moved without a readable receipt: halt, nonce kept.
ResolveUncertain(b) ==
  /\ bpc[b] = "read" /\ snap[b].inFlight /\ included
  /\ Write(b, HaltBody(b, TRUE))
  /\ IF Applied(b)
       THEN /\ nextHalt' = nextHalt + 1 /\ issued' = issued \cup {nextHalt}
            /\ included' = FALSE
       ELSE UNCHANGED <<nextHalt, issued, included>>
  /\ UNCHANGED <<chainNonce, snap, nonceHalts>> /\ UNCHANGED opVars

OpRead ==
  /\ op = "idle" /\ lane.halted # 0 /\ unhalts < MaxUnhalts
  /\ op' = "read" /\ osnap' = lane /\ ochain' = chainNonce
  /\ UNCHANGED <<lane, chainNonce, included, bpc, snap, nextHalt, issued, nonceHalts,
                 cleared, unhalts>>

OpWrite ==
  /\ op = "read"
  /\ LET body == [osnap EXCEPT !.halted = 0,
                               !.nonce = IF FixNonce THEN ochain ELSE osnap.nonce]
     IN IF Unconditional
          THEN /\ lane' = body
               /\ cleared' = cleared \cup {osnap.halted}
          ELSE IF lane.ver = osnap.ver
                 THEN /\ lane' = [body EXCEPT !.ver = osnap.ver + 1]
                      /\ cleared' = cleared \cup {osnap.halted}
                 ELSE UNCHANGED <<lane, cleared>>
  /\ op' = "idle" /\ unhalts' = unhalts + 1
  /\ UNCHANGED <<chainNonce, included, bpc, snap, nextHalt, issued, nonceHalts, osnap, ochain>>

Next ==
  \/ \E b \in Brokers : Read(b) \/ Accept(b) \/ Reserve(b) \/ ResolveFinal(b)
                        \/ ResolveExpired(b) \/ ResolveUncertain(b)
  \/ Include \/ OpRead \/ OpWrite

Spec == Init /\ [][Next]_vars

Bound == lane.ver <= MaxVer /\ nextHalt <= MaxHalts + 1

------------------------------------------------------------------------------
\* A halt the operator cleared never comes back (no stale write-back re-installs it).
NoResurrect == lane.halted \notin cleared

\* Nothing but the operator clears a halt.
NoSilentClear == lane.halted = 0 => issued \subseteq cleared

\* The float key signs only through this lane, so a "journal nonce differs" halt can only
\* come from an un-halt that left the stale nonce in place.
NoStaleNonceHalt == nonceHalts = 0
==============================================================================
