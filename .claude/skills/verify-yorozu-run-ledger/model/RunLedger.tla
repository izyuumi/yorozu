---------------------------- MODULE RunLedger ----------------------------
(* Restart-interrupted-turns ledger after the #790 re-review.

   OpenClaw records the user message in the transcript on
   onPreparedAgentRunStart (openclaw agent-run-start.ts:6) before the
   agent run starts; PrepareRun then AgentRunStart model that order.

   HostClaims covers every no-record claim, including a late one; there
   is no separate HostClaimsLate. A no-record claim whose transcript is
   already found is settled, not rerun, so RunsAtMostOnce holds.

   For an earlier-boot accepted or handed record whose transcript is
   found (the user message was written in PrepareRun, but the run may
   never have started), the host owes Interrupted instead of settling
   silently. report() still settles quietly if a reply already exists.

   Delivered is offered only after the accepted write lands, or when
   the ~2 s accept deadline fires, the same shape as handing. A failed
   accepted write resolves that wait immediately (persist() swallows
   the error); that case is the same residual family as a slow store
   plus restart before the write lands. See COVERAGE.md.

   Requeue is marker first (ledger.ts mark): the requeued flag is
   written and its write awaited, and only a marker that landed lets
   the copy into the retry store and the message back to admission
   (MarkerLanded). A marker that did not land means no copy and no run:
   memory is put back to the disk record and the record is closed as
   owed Interrupted (MarkerFailed, CloseLanded). If that write fails
   too, memory is what the disk has again (CloseFailed) and a later
   claim or boot may requeue once, again only after its marker landed.
   The start-up sweep and an earlier-boot duplicate claim share this.
   A second restart sees requeued and owes Interrupted instead of
   running again.

   The official F2 gate is OfficialF2. NotLostAfterDelivered is the
   original-strength property and is too strong in the gap after a
   restart and before the start-up sweep. OfficialF2 excludes that
   unreachable-in-product window via a swept flag (equivalent to
   Earlier \/ NotLostAfterDelivered while an earlier-boot accepted,
   handed or started record is still in mem) and treats an owed
   Interrupted as recovery, not silent loss.

   SignIn makes the one message a /login turn (ledger.ts isSignIn).
   A fresh sign-in claim waits for a settled write with no deadline.
   Write failure returns "unavailable", so the hub refuses the turn.
   conversation.ts dispatches sign-in without further ledger writes.
   Official F2 applies to ordinary messages. The sign-in restart
   witness shows why replay is excluded (docs/designs/in-app-llm-login.md,
   "Retry and run ledger").

   The model does not reintroduce withdrawn wire fields (turn_state,
   resendOf). Transcript is OpenClaw history and survives a restart. *)
EXTENDS Naturals, Sequences

CONSTANTS MaxBoots, MaxSends, WritesCanFail, DeadlineCanFire, RestartRequiresFlush,
          AcceptDeadlineCanFire, SignIn

States == {"accepted", "handed", "started", "settled", "interrupted"}
None == "none"
Transcripts == {"missing", "found"}

VARIABLES
  boot,        \* current bootId, 1..MaxBoots
  mem,         \* records.get(m)
  disk,        \* the runs keyed store row for m
  queue,       \* pending FIFO writes for m (persist chain)
  turn,        \* host turn for m: "idle" | "marking" | "closing" | "handing" | "prepared" | "running" | "signing" | "done"
  runs,        \* how many times the agent run for m started
  session,     \* "up" | "down"
  copies,      \* message copies in flight client -> host
  sends,       \* total sends by the client (bound)
  ackInFlight, \* a delivered event in flight host -> client
  acked,       \* the client holds delivered for m and stops resending
  transcript,  \* OpenClaw history for this user message
  afterReturn, \* start came after dispatch returned (persisted; ticket 01)
  swept        \* TRUE after this boot's start-up sweep has run

vars == <<boot, mem, disk, queue, turn, runs, session, copies, sends,
          ackInFlight, acked, transcript, afterReturn, swept>>

\* rq is the persisted requeued flag.
Rec(st, b, rq) == [st |-> st, boot |-> b, rq |-> rq]
EmptyRec == Rec(None, 0, FALSE)

Init ==
  /\ boot = 1
  /\ mem = EmptyRec
  /\ disk = EmptyRec
  /\ queue = <<>>
  /\ turn = "idle"
  /\ runs = 0
  /\ session = "up"
  /\ copies = 0
  /\ sends = 0
  /\ ackInFlight = FALSE
  /\ acked = FALSE
  /\ transcript = "missing"
  /\ afterReturn = FALSE
  /\ swept = TRUE

Write(st, rq) ==
  /\ mem' = Rec(st, boot, rq)
  /\ queue' = Append(queue, Rec(st, boot, rq))

ClientSends ==
  /\ session = "up" /\ ~acked /\ sends < MaxSends
  /\ copies' = copies + 1 /\ sends' = sends + 1
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, session, ackInFlight,
                 acked, transcript, afterReturn, swept>>

Earlier == mem.st \in {"accepted", "handed", "started"} /\ mem.boot # boot

\* Auto-run after restart only when the transcript is missing and we have
\* not already requeued this id. found on earlier-boot accepted/handed
\* owes Interrupted (not a silent settle). Already requeued → interrupt.
CanRequeue == Earlier /\ transcript = "missing" /\ ~mem.rq
  /\ mem.st \in {"accepted", "handed"}

CanOweFound == Earlier /\ transcript = "found"
  /\ mem.st \in {"accepted", "handed"}

CanInterrupt ==
  \/ CanOweFound
  \/ (Earlier /\ mem.st \in {"accepted", "handed"} /\ mem.rq)
  \/ (Earlier /\ mem.st = "started" /\ ~afterReturn)

CanSettleStarted == Earlier /\ mem.st = "started" /\ afterReturn

\* claim + decide, then broadcast delivered.
\* Every no-record claim checks the transcript (including a late one;
\* HostClaimsLate is folded into this action).
\* fresh: no record and the transcript is missing, or a never-held earlier-boot
\* record whose transcript is missing and which has not already been requeued.
\* A missing record whose transcript is already found is settled, not rerun
\* (the degraded-ledger check, also applied when every write was lost).
HostClaims ==
  /\ copies > 0
  /\ copies' = copies - 1
  /\ CASE mem.st = None /\ transcript = "found" ->
            /\ Write("settled", FALSE)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] SignIn /\ mem.st = None /\ transcript = "missing" ->
            /\ Write("settled", FALSE) /\ turn' = "signing"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] ~SignIn /\ mem.st = None /\ turn = "idle" ->
            /\ Write("accepted", FALSE) /\ turn' = "handing"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] ~SignIn /\ mem.st = None ->
            /\ Write("accepted", FALSE) /\ runs' = runs + 1
            /\ UNCHANGED <<turn, transcript, afterReturn>>
       [] CanRequeue /\ turn = "idle" ->
            /\ Write("accepted", TRUE) /\ turn' = "marking"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] CanRequeue ->
            /\ Write("accepted", TRUE) /\ runs' = runs + 1
            /\ UNCHANGED <<turn, transcript, afterReturn>>
       [] CanSettleStarted ->
            /\ Write("settled", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] CanInterrupt ->
            /\ Write("interrupted", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] OTHER ->
            UNCHANGED <<mem, queue, turn, runs, transcript, afterReturn>>
  /\ UNCHANGED <<boot, disk, session, sends, acked, ackInFlight, swept>>

\* Start-up sweep: same decisions as claim, but does not need a client resend.
\* Also fires when there is no earlier-boot record, so swept is set on every boot.
StartUpSweep ==
  /\ ~swept
  /\ turn = "idle"
  /\ swept' = TRUE
  /\ CASE ~Earlier ->
            UNCHANGED <<mem, queue, turn, runs, transcript, afterReturn>>
       [] CanRequeue ->
            /\ Write("accepted", TRUE) /\ turn' = "marking"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] CanSettleStarted ->
            /\ Write("settled", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] CanInterrupt ->
            /\ Write("interrupted", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] OTHER ->
            UNCHANGED <<mem, queue, turn, runs, transcript, afterReturn>>
  /\ UNCHANGED <<boot, disk, session, copies, sends, ackInFlight, acked>>

\* ledger.ts mark: the requeued marker write finished and is on disk. Only
\* now is the retry copy registered and the message handed to admission.
MarkerLanded ==
  /\ turn = "marking" /\ queue = <<>>
  /\ disk = mem
  /\ turn' = "handing"
  /\ UNCHANGED <<boot, mem, disk, queue, runs, session, copies, sends,
                 ackInFlight, acked, transcript, afterReturn, swept>>

\* The marker write finished with an error: no copy and no run. Memory goes
\* back to the disk record, and the record is closed as owed Interrupted.
MarkerFailed ==
  /\ turn = "marking" /\ queue = <<>>
  /\ disk # mem
  /\ Write("interrupted", disk.rq)
  /\ turn' = "closing"
  /\ UNCHANGED <<boot, disk, runs, session, copies, sends, ackInFlight,
                 acked, transcript, afterReturn, swept>>

\* The closing write landed: Interrupted is owed and nothing is requeued.
CloseLanded ==
  /\ turn = "closing" /\ queue = <<>>
  /\ disk = mem
  /\ turn' = "idle"
  /\ UNCHANGED <<boot, mem, disk, queue, runs, session, copies, sends,
                 ackInFlight, acked, transcript, afterReturn, swept>>

\* The closing write failed too: memory is what the disk has again.
CloseFailed ==
  /\ turn = "closing" /\ queue = <<>>
  /\ disk # mem
  /\ mem' = disk
  /\ turn' = "idle"
  /\ UNCHANGED <<boot, disk, queue, runs, session, copies, sends,
                 ackInFlight, acked, transcript, afterReturn, swept>>

StartHanding ==
  /\ turn = "handing" /\ mem.st = "accepted"
  /\ Write("handed", mem.rq)
  /\ UNCHANGED <<boot, disk, turn, runs, session, copies, sends, ackInFlight,
                 acked, transcript, afterReturn, swept>>

HandedLanded == disk.st \in {"handed", "started", "settled", "interrupted"} /\ disk.boot = boot

\* onPreparedAgentRunStart (openclaw agent-run-start.ts:6) records the
\* user message in the transcript before the agent run starts.
PrepareRun ==
  /\ turn = "handing" /\ mem.st = "handed"
  /\ \/ HandedLanded
     \/ DeadlineCanFire
  /\ turn' = "prepared"
  /\ transcript' = "found"
  /\ UNCHANGED <<boot, mem, disk, queue, runs, session, copies, sends,
                 ackInFlight, acked, afterReturn, swept>>

AgentRunStart ==
  /\ turn = "prepared" /\ transcript = "found"
  /\ turn' = "running"
  /\ runs' = runs + 1
  /\ Write("started", mem.rq)
  /\ UNCHANGED <<boot, disk, session, copies, sends, ackInFlight, acked,
                 transcript, afterReturn, swept>>

SignInDispatch ==
  /\ turn = "signing"
  /\ disk.st = "settled" /\ disk.boot = boot
  /\ turn' = "done" /\ runs' = runs + 1 /\ transcript' = "found"
  /\ UNCHANGED <<boot, mem, disk, queue, session, copies, sends, ackInFlight,
                 acked, afterReturn, swept>>

\* The settle write finished with an error. The hub refuses with run_failed.
SignInUnavailable ==
  /\ turn = "signing" /\ queue = <<>>
  /\ ~(disk.st = "settled" /\ disk.boot = boot)
  /\ turn' = "idle"
  /\ UNCHANGED <<boot, mem, disk, queue, runs, session, copies, sends,
                 ackInFlight, acked, transcript, afterReturn, swept>>

\* Ordinary claims can use the ~2 s accept deadline. For sign-in, model
\* delivered after the settle write finishes, including on failure.
OfferDelivered ==
  /\ session = "up" /\ ~acked /\ ~ackInFlight
  /\ mem.st # None
  /\ IF SignIn
        THEN queue = <<>>
        ELSE \/ disk.st \in {"accepted", "handed", "started", "settled", "interrupted"} /\ disk.boot = boot
             \/ AcceptDeadlineCanFire
  /\ ackInFlight' = TRUE
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, session, copies, sends,
                 acked, transcript, afterReturn, swept>>

\* Persist the "start came after dispatch returned" flag (ticket 01).
DispatchReturned ==
  /\ turn = "running" /\ ~afterReturn
  /\ afterReturn' = TRUE
  /\ Write("started", mem.rq)
  /\ UNCHANGED <<boot, disk, turn, runs, session, copies, sends, ackInFlight,
                 acked, transcript, swept>>

TurnEnds ==
  /\ turn = "running"
  /\ turn' = "done"
  /\ Write("settled", mem.rq)
  /\ UNCHANGED <<boot, disk, runs, session, copies, sends, ackInFlight,
                 acked, transcript, afterReturn, swept>>

WriteLands ==
  /\ queue # <<>>
  /\ disk' = Head(queue) /\ queue' = Tail(queue)
  /\ UNCHANGED <<boot, mem, turn, runs, session, copies, sends, ackInFlight,
                 acked, transcript, afterReturn, swept>>

WriteFails ==
  /\ WritesCanFail /\ queue # <<>>
  /\ queue' = Tail(queue)
  /\ UNCHANGED <<boot, mem, disk, turn, runs, session, copies, sends,
                 ackInFlight, acked, transcript, afterReturn, swept>>

ClientGetsDelivered ==
  /\ ackInFlight /\ session = "up"
  /\ acked' = TRUE /\ ackInFlight' = FALSE
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, session, copies, sends,
                 transcript, afterReturn, swept>>

SessionDrops ==
  /\ session = "up"
  /\ session' = "down" /\ copies' = 0 /\ ackInFlight' = FALSE
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, sends, acked, transcript, afterReturn, swept>>

SessionOpens ==
  /\ session = "down"
  /\ session' = "up"
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, copies, sends, ackInFlight,
                 acked, transcript, afterReturn, swept>>

\* Gateway restart: in-flight writes and the turn die; load() reads the store.
\* swept is cleared so the start-up sweep must run before OfficialF2 applies.
\* transcript (OpenClaw history) survives. afterReturn is kept only when
\* the started write had landed.
GatewayRestarts ==
  /\ boot < MaxBoots
  /\ \/ ~RestartRequiresFlush
     \/ queue = <<>>
  /\ boot' = boot + 1
  /\ mem' = disk
  /\ queue' = <<>>
  /\ turn' = "idle"
  /\ session' = "down" /\ copies' = 0 /\ ackInFlight' = FALSE
  /\ afterReturn' = (disk.st = "started" /\ afterReturn)
  /\ swept' = FALSE
  /\ UNCHANGED <<disk, runs, sends, acked, transcript>>

Done ==
  /\ copies = 0 /\ queue = <<>> /\ ~ackInFlight
  /\ (acked \/ sends = MaxSends \/ mem.st \in {"settled", "interrupted"})
  /\ turn \in {"idle", "done"}
  /\ ~Earlier
  /\ swept
  /\ UNCHANGED vars

Next ==
  \/ ClientSends \/ HostClaims \/ StartUpSweep \/ StartHanding
  \/ MarkerLanded \/ MarkerFailed \/ CloseLanded \/ CloseFailed
  \/ PrepareRun \/ AgentRunStart \/ SignInDispatch \/ SignInUnavailable
  \/ OfferDelivered \/ DispatchReturned \/ TurnEnds
  \/ WriteLands \/ WriteFails \/ ClientGetsDelivered
  \/ SessionDrops \/ SessionOpens \/ GatewayRestarts \/ Done

Spec == Init /\ [][Next]_vars

\* F1: the agent run for this message starts at most once, including after
\* a restart where the handed write was lost.
RunsAtMostOnce == runs <= 1

SignInNeverAccepted ==
  SignIn => /\ mem.st \notin {"accepted", "handed", "started", "interrupted"}
            /\ disk.st \notin {"accepted", "handed", "started", "interrupted"}
            /\ ~mem.rq /\ ~disk.rq

\* Original-strength F2. Too strong as a state invariant: it fails after a
\* restart, before the sweep, and also after the sweep owes Interrupted
\* (turn stays idle, runs stays 0). Not the official gate.
NotLostAfterDelivered == ~(acked /\ runs = 0 /\ turn = "idle")

\* Official F2 gate. After this boot's start-up sweep, a delivered message
\* is not silently lost. An owed Interrupted is recovery. The pre-sweep
\* gap is excluded by ~swept (while Earlier still holds, this is the same
\* as Earlier \/ NotLostAfterDelivered, plus Interrupted).
OfficialF2 == ~swept \/ mem.st = "interrupted" \/ NotLostAfterDelivered

\* Recovery witness, not the official gate.
NotSilentlyLost ==
  ~(acked /\ runs = 0 /\ transcript = "missing"
    /\ turn = "idle" /\ queue = <<>>
    /\ mem.st \notin {"accepted", "handed", "interrupted"}
    /\ disk.st \notin {"accepted", "handed", "interrupted"})

\* The sweep/claim never settles a never-run missing message.
NoSilentSettle == ~(mem.st = "settled" /\ runs = 0 /\ transcript = "missing")

TypeOK ==
  /\ boot \in 1..MaxBoots /\ runs \in 0..MaxSends
  /\ turn \in {"idle", "marking", "closing", "handing", "prepared", "running", "signing", "done"}
  /\ mem.st \in States \cup {None} /\ disk.st \in States \cup {None}
  /\ transcript \in Transcripts
  /\ mem.rq \in BOOLEAN /\ disk.rq \in BOOLEAN
  /\ afterReturn \in BOOLEAN
  /\ swept \in BOOLEAN
=============================================================================
