--------------------------- MODULE PaymentJournal ---------------------------
(* One wallet open in two tabs (or two PaymentSessions in one tab after expire and sign in):
   shared localStorage journal, Web Lock per journal, server operations and quotes.
   Snapshot 127188a (beyond/):

     web/payments/journal.ts:7-72           Entry {key, terms, id, handedOff}; begin, bind,
                                            handOff (:56-60), staleQuoteRejected (:63-67), close
     web/payments/paymentSession.ts:265-299 exclusive(): Web Lock {ifAvailable}, held until the
                                            task settles; the only path that writes the journal
     web/payments/paymentSession.ts:312-403 create, sign, close, cancel
     web/payments/orchestration.ts:20-62    signSaved: journal must be bound, not handed off,
                                            op prepared; handOff BEFORE POST; only 412 clears it
     web/payments/orchestration.ts:65-103   cancelSaved, closeResolved (op id match + terminal)
     web/payments/review.ts:199-249         checkCurrent, passkey, checkCurrent again, submit
     server/main/sponsored.ts:478-500       accept: prior handoff replays; quote mismatch is
                                            409 'Stale quote' (never 412 in this snapshot)
     web/preview/mock.ts:1556               the preview mock answers a stale quote with 412
     server/main/app.ts:208-213             cancel: expired, or 409 once anything was signed

   Each exclusive task that has no await between lock and journal write is one step here
   (create, close, cancel). Signing is split at every await. A crash drops the tab and its
   lock; a POST already sent still reaches the server. Reads may lag arbitrarily.
   StaleCode: "409" = this server, "412" = preview mock. *)
EXTENDS Naturals, FiniteSets

CONSTANTS Tabs, StaleCode, LostClears  \* LostClears: mutation check only (FALSE = code)

Ops == {1, 2}
Quotes == {1, 2}
Phases == {"none", "prepared", "submitted", "terminal"}
Free == "free"

VARIABLES
  jop, jho,     \* journal entry: bound op (0 = no entry) and handedOff
  nextOp,       \* next instruction the owner can create
  st, quote,    \* server operation state and current quote revision
  accepted,     \* signatures the server bound, per op
  posts,        \* signature POSTs: [op, q, st: inflight|accepted|stale|closed]
  lock,         \* Web Lock holder
  pc, top, tq,  \* per tab: signing step, op and quote it signed
  view,         \* per tab: last read [op, st] (may be stale)
  badClose, regress  \* history flags

vars == <<jop, jho, nextOp, st, quote, accepted, posts, lock, pc, top, tq, view,
          badClose, regress>>

Pcs == {"idle", "checked", "signed", "ready", "handed", "posting"}
Live(o) == {r \in posts : r.op = o /\ r.st \in {"inflight", "accepted"}}

TypeOK ==
  /\ jop \in 0..2 /\ jho \in BOOLEAN /\ nextOp \in 1..3
  /\ st \in [Ops -> Phases] /\ quote \in [Ops -> Quotes] /\ accepted \in [Ops -> 0..3]
  /\ posts \subseteq [op : Ops, q : Quotes, st : {"inflight", "accepted", "stale", "closed"}]
  /\ lock \in Tabs \cup {Free}
  /\ pc \in [Tabs -> Pcs] /\ top \in [Tabs -> 0..2] /\ tq \in [Tabs -> 0..2]
  /\ view \in [Tabs -> [op : 0..2, st : Phases]]

Init ==
  /\ jop = 0 /\ jho = FALSE /\ nextOp = 1
  /\ st = [o \in Ops |-> "none"] /\ quote = [o \in Ops |-> 1]
  /\ accepted = [o \in Ops |-> 0] /\ posts = {}
  /\ lock = Free
  /\ pc = [t \in Tabs |-> "idle"] /\ top = [t \in Tabs |-> 0] /\ tq = [t \in Tabs |-> 0]
  /\ view = [t \in Tabs |-> [op |-> 0, st |-> "none"]]
  /\ badClose = FALSE /\ regress = FALSE

Release(t) == /\ pc' = [pc EXCEPT ![t] = "idle"] /\ lock' = Free

\* ---------------------------------------------------------------- browser
\* paymentSession.ts:312-351 create: no entry, begin + bind under the lock.
Create(t) ==
  /\ pc[t] = "idle" /\ lock = Free /\ jop = 0 /\ nextOp <= 2
  /\ jop' = nextOp /\ jho' = FALSE /\ nextOp' = nextOp + 1
  /\ st' = [st EXCEPT ![nextOp] = "prepared"]
  /\ UNCHANGED <<quote, accepted, posts, lock, pc, top, tq, view, badClose, regress>>

\* orchestration.ts:96-103 closeResolved from this tab's (possibly stale) view.
Close(t) ==
  /\ pc[t] = "idle" /\ lock = Free /\ jop # 0
  /\ view[t].op = jop /\ view[t].st = "terminal"
  /\ jop' = 0 /\ jho' = FALSE
  /\ badClose' = (badClose \/ st[jop] # "terminal")
  /\ UNCHANGED <<nextOp, st, quote, accepted, posts, lock, pc, top, tq, view, regress>>

\* orchestration.ts:65-94 cancelSaved; the server refuses once anything was signed.
Cancel(t) ==
  /\ pc[t] = "idle" /\ lock = Free /\ jop # 0 /\ ~jho
  /\ view[t].op = jop /\ view[t].st = "prepared"
  /\ IF st[jop] = "prepared"
       THEN /\ st' = [st EXCEPT ![jop] = "terminal"] /\ jop' = 0
       ELSE UNCHANGED <<st, jop>>
  /\ UNCHANGED <<jho, nextOp, quote, accepted, posts, lock, pc, top, tq, view, badClose, regress>>

\* orchestration.ts:22-34 + review.ts:225: guard, lock, first checkCurrent.
Begin(t) ==
  /\ pc[t] = "idle" /\ lock = Free /\ jop # 0 /\ ~jho
  /\ view[t].op = jop /\ view[t].st = "prepared" /\ st[jop] = "prepared"
  /\ lock' = t /\ pc' = [pc EXCEPT ![t] = "checked"]
  /\ top' = [top EXCEPT ![t] = jop] /\ tq' = [tq EXCEPT ![t] = quote[jop]]
  /\ UNCHANGED <<jop, jho, nextOp, st, quote, accepted, posts, view, badClose, regress>>

\* review.ts:227-237 passkey prompt: signs, or is cancelled before any handoff.
Passkey(t) ==
  /\ pc[t] = "checked"
  /\ \/ pc' = [pc EXCEPT ![t] = "signed"] /\ UNCHANGED lock
     \/ Release(t)
  /\ UNCHANGED <<jop, jho, nextOp, st, quote, accepted, posts, top, tq, view, badClose, regress>>

\* review.ts:247 second checkCurrent.
Recheck(t) ==
  /\ pc[t] = "signed"
  /\ IF st[top[t]] = "prepared" /\ quote[top[t]] = tq[t]
       THEN pc' = [pc EXCEPT ![t] = "ready"] /\ UNCHANGED lock
       ELSE Release(t)
  /\ UNCHANGED <<jop, jho, nextOp, st, quote, accepted, posts, top, tq, view, badClose, regress>>

\* orchestration.ts:42-44, journal.ts:56-60.
HandOff(t) ==
  /\ pc[t] = "ready"
  /\ IF jop = top[t] /\ ~jho
       THEN jho' = TRUE /\ pc' = [pc EXCEPT ![t] = "handed"] /\ UNCHANGED lock
       ELSE Release(t) /\ UNCHANGED jho
  /\ UNCHANGED <<jop, nextOp, st, quote, accepted, posts, top, tq, view, badClose, regress>>

Post(t) ==
  /\ pc[t] = "handed"
  /\ posts' = posts \cup {[op |-> top[t], q |-> tq[t], st |-> "inflight"]}
  /\ pc' = [pc EXCEPT ![t] = "posting"]
  /\ UNCHANGED <<jop, jho, nextOp, st, quote, accepted, lock, top, tq, view, badClose, regress>>

\* orchestration.ts:46-57: only a 412 clears handedOff; anything else keeps it.
Reply(t) ==
  /\ pc[t] = "posting"
  /\ \E r \in posts :
       /\ r.op = top[t] /\ r.q = tq[t] /\ r.st # "inflight"
       /\ IF r.st = "stale" /\ StaleCode = "412" /\ jop = top[t] /\ jho
            THEN /\ jho' = FALSE
                 /\ regress' = (regress \/ Live(top[t]) # {})
            ELSE UNCHANGED <<jho, regress>>
  /\ Release(t)
  /\ UNCHANGED <<jop, nextOp, st, quote, accepted, posts, top, tq, view, badClose>>

\* A lost reply or timeout: fetch throws, the handoff stays.
Lost(t) ==
  /\ pc[t] = "posting" /\ Release(t)
  /\ IF LostClears /\ jop = top[t]
       THEN jho' = FALSE /\ regress' = (regress \/ Live(top[t]) # {})
       ELSE UNCHANGED <<jho, regress>>
  /\ UNCHANGED <<jop, nextOp, st, quote, accepted, posts, top, tq, view, badClose>>

Crash(t) ==
  /\ pc[t] # "idle" /\ lock = t /\ Release(t)
  /\ UNCHANGED <<jop, jho, nextOp, st, quote, accepted, posts, top, tq, view, badClose, regress>>

Read(t) ==
  /\ jop # 0 /\ view' = [view EXCEPT ![t] = [op |-> jop, st |-> st[jop]]]
  /\ UNCHANGED <<jop, jho, nextOp, st, quote, accepted, posts, lock, pc, top, tq, badClose, regress>>

\* ---------------------------------------------------------------- server
Requote(o) ==
  /\ st[o] = "prepared" /\ quote[o] = 1 /\ quote' = [quote EXCEPT ![o] = 2]
  /\ UNCHANGED <<jop, jho, nextOp, st, accepted, posts, lock, pc, top, tq, view, badClose, regress>>

Expire(o) ==
  /\ st[o] = "prepared" /\ st' = [st EXCEPT ![o] = "terminal"]
  /\ UNCHANGED <<jop, jho, nextOp, quote, accepted, posts, lock, pc, top, tq, view, badClose, regress>>

Settle(o) ==
  /\ st[o] = "submitted" /\ st' = [st EXCEPT ![o] = "terminal"]
  /\ UNCHANGED <<jop, jho, nextOp, quote, accepted, posts, lock, pc, top, tq, view, badClose, regress>>

\* sponsored.ts:478-500.
Accept(r) ==
  /\ r \in posts /\ r.st = "inflight"
  /\ LET ok == st[r.op] = "prepared" /\ quote[r.op] = r.q
         out == IF ok THEN "accepted"
                ELSE IF st[r.op] = "prepared" THEN "stale" ELSE "closed"
     IN /\ posts' = (posts \ {r}) \cup {[r EXCEPT !.st = out]}
        /\ st' = IF ok THEN [st EXCEPT ![r.op] = "submitted"] ELSE st
        /\ accepted' = IF ok THEN [accepted EXCEPT ![r.op] = @ + 1] ELSE accepted
  /\ UNCHANGED <<jop, jho, nextOp, quote, lock, pc, top, tq, view, badClose, regress>>

Next ==
  \/ \E t \in Tabs : Create(t) \/ Close(t) \/ Cancel(t) \/ Begin(t) \/ Passkey(t)
        \/ Recheck(t) \/ HandOff(t) \/ Post(t) \/ Reply(t) \/ Lost(t) \/ Crash(t) \/ Read(t)
  \/ \E o \in Ops : Requote(o) \/ Expire(o) \/ Settle(o)
  \/ \E r \in posts : Accept(r)

Spec == Init /\ [][Next]_vars

AtMostOneAccepted == \A o \in Ops : accepted[o] <= 1
OneLiveSignature == \A o \in Ops : Cardinality(Live(o)) <= 1
NoStaleClose == ~badClose
NoHandoffRegress == ~regress

\* Reachability witness, not a safety property: after a definitive stale-quote refusal the
\* owner can sign the new quote. Expected VIOLATED with 412 (re-sign reachable), HOLDS with 409.
NeverResignAfterStale ==
  ~(\E r \in posts : r.st = "stale" /\ r.op = jop /\ ~jho /\ st[jop] = "prepared")
=============================================================================
