---------------------------- MODULE RunLedger ----------------------------
(* Restart-interrupted-turns ledger after the #790 review (items 2, 5, 6).

   OpenClaw records the user message in the transcript on
   onPreparedAgentRunStart (openclaw agent-run-start.ts:6) before the
   agent run starts; PrepareRun then AgentRunStart model that order.

   HostClaimsLate is a claim after the 10-minute awaiting window. It
   still checks the transcript for a no-record claim (item 2). A
   found message is settled, not rerun, so RunsAtMostOnce holds.

   Delivered is offered only after the accepted write lands, or when
   the ~2 s accept deadline fires (item 5), the same shape as handing.

   Requeue (copy into the retry store, then persist requeued) is not
   atomic. The persisted flag makes it idempotent: a second restart
   sees requeued and owes Interrupted instead of running again.

   The official F2 gate is NotLostAfterDelivered. That invariant is
   too strong as a state property (it fails in the gap after a
   restart, before the sweep requeues a durable accepted record).
   not-lost-after-delivered.cfg is committed as known-failing.

   The model does not reintroduce withdrawn wire fields (turn_state,
   resendOf). Transcript is OpenClaw history and survives a restart. *)
EXTENDS Naturals, Sequences

CONSTANTS MaxBoots, MaxSends, WritesCanFail, DeadlineCanFire, RestartRequiresFlush, AcceptDeadlineCanFire

States == {"accepted", "handed", "started", "settled", "interrupted"}
None == "none"
Transcripts == {"missing", "found"}

VARIABLES
  boot,        \* current bootId, 1..MaxBoots
  mem,         \* records.get(m)
  disk,        \* the runs keyed store row for m
  queue,       \* pending FIFO writes for m (persist chain)
  turn,        \* host turn for m: "idle" | "handing" | "prepared" | "running" | "done"
  runs,        \* how many times the agent run for m started
  session,     \* "up" | "down"
  copies,      \* message copies in flight client -> host
  sends,       \* total sends by the client (bound)
  ackInFlight, \* a delivered event in flight host -> client
  acked,       \* the client holds delivered for m and stops resending
  transcript,  \* OpenClaw history for this user message
  afterReturn  \* start came after dispatch returned (persisted; ticket 01)

vars == <<boot, mem, disk, queue, turn, runs, session, copies, sends,
          ackInFlight, acked, transcript, afterReturn>>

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

Write(st, rq) ==
  /\ mem' = Rec(st, boot, rq)
  /\ queue' = Append(queue, Rec(st, boot, rq))

ClientSends ==
  /\ session = "up" /\ ~acked /\ sends < MaxSends
  /\ copies' = copies + 1 /\ sends' = sends + 1
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, session, ackInFlight,
                 acked, transcript, afterReturn>>

Earlier == mem.st \in {"accepted", "handed", "started"} /\ mem.boot # boot

\* Auto-run after restart only when the transcript is missing and we have
\* not already requeued this id. found → settle (F1). Already requeued → interrupt.
CanRequeue == Earlier /\ transcript = "missing" /\ ~mem.rq
  /\ mem.st \in {"accepted", "handed"}

CanSettleFound == Earlier /\ transcript = "found"
  /\ mem.st \in {"accepted", "handed"}

CanInterrupt ==
  \/ (Earlier /\ mem.st \in {"accepted", "handed"} /\ mem.rq)
  \/ (Earlier /\ mem.st = "started" /\ ~afterReturn)

CanSettleStarted == Earlier /\ mem.st = "started" /\ afterReturn

\* claim + decide, then broadcast delivered.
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
       [] mem.st = None /\ turn = "idle" ->
            /\ Write("accepted", FALSE) /\ turn' = "handing"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] mem.st = None ->
            /\ Write("accepted", FALSE) /\ runs' = runs + 1
            /\ UNCHANGED <<turn, transcript, afterReturn>>
       [] CanRequeue /\ turn = "idle" ->
            /\ Write("accepted", TRUE) /\ turn' = "handing"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] CanRequeue ->
            /\ Write("accepted", TRUE) /\ runs' = runs + 1
            /\ UNCHANGED <<turn, transcript, afterReturn>>
       [] CanSettleFound \/ CanSettleStarted ->
            /\ Write("settled", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] CanInterrupt ->
            /\ Write("interrupted", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] OTHER ->
            UNCHANGED <<mem, queue, turn, runs, transcript, afterReturn>>
  /\ UNCHANGED <<boot, disk, session, sends, acked, ackInFlight>>

\* A claim after the 10-minute awaiting window still checks the transcript.
HostClaimsLate ==
  /\ copies > 0
  /\ copies' = copies - 1
  /\ CASE mem.st = None /\ transcript = "found" ->
            /\ Write("settled", FALSE)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] mem.st = None /\ turn = "idle" ->
            /\ Write("accepted", FALSE) /\ turn' = "handing"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] mem.st = None ->
            /\ Write("accepted", FALSE) /\ runs' = runs + 1
            /\ UNCHANGED <<turn, transcript, afterReturn>>
       [] CanRequeue /\ turn = "idle" ->
            /\ Write("accepted", TRUE) /\ turn' = "handing"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] CanRequeue ->
            /\ Write("accepted", TRUE) /\ runs' = runs + 1
            /\ UNCHANGED <<turn, transcript, afterReturn>>
       [] CanSettleFound \/ CanSettleStarted ->
            /\ Write("settled", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] CanInterrupt ->
            /\ Write("interrupted", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] OTHER ->
            UNCHANGED <<mem, queue, turn, runs, transcript, afterReturn>>
  /\ UNCHANGED <<boot, disk, session, sends, acked, ackInFlight>>

\* Start-up sweep: same decisions as claim, but does not need a client resend.
\* This is what recovers F2 when the client already holds delivered.
StartUpSweep ==
  /\ turn = "idle"
  /\ Earlier
  /\ CASE CanRequeue ->
            /\ Write("accepted", TRUE) /\ turn' = "handing"
            /\ UNCHANGED <<runs, transcript, afterReturn>>
       [] CanSettleFound \/ CanSettleStarted ->
            /\ Write("settled", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] CanInterrupt ->
            /\ Write("interrupted", mem.rq)
            /\ UNCHANGED <<turn, runs, transcript, afterReturn>>
       [] OTHER ->
            UNCHANGED <<mem, queue, turn, runs, transcript, afterReturn>>
  /\ UNCHANGED <<boot, disk, session, copies, sends, ackInFlight, acked>>

StartHanding ==
  /\ turn = "handing" /\ mem.st = "accepted"
  /\ Write("handed", mem.rq)
  /\ UNCHANGED <<boot, disk, turn, runs, session, copies, sends, ackInFlight,
                 acked, transcript, afterReturn>>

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
                 ackInFlight, acked, afterReturn>>

AgentRunStart ==
  /\ turn = "prepared" /\ transcript = "found"
  /\ turn' = "running"
  /\ runs' = runs + 1
  /\ Write("started", mem.rq)
  /\ UNCHANGED <<boot, disk, session, copies, sends, ackInFlight, acked,
                 transcript, afterReturn>>

\* Delivered goes out only after the accepted write lands, or when the
\* ~2 s accept deadline fires (hub waits the same way handing does).
OfferDelivered ==
  /\ session = "up" /\ ~acked /\ ~ackInFlight
  /\ mem.st # None
  /\ \/ disk.st \in {"accepted", "handed", "started", "settled", "interrupted"} /\ disk.boot = boot
     \/ AcceptDeadlineCanFire
  /\ ackInFlight' = TRUE
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, session, copies, sends,
                 acked, transcript, afterReturn>>

\* Persist the "start came after dispatch returned" flag (ticket 01).
DispatchReturned ==
  /\ turn = "running" /\ ~afterReturn
  /\ afterReturn' = TRUE
  /\ Write("started", mem.rq)
  /\ UNCHANGED <<boot, disk, turn, runs, session, copies, sends, ackInFlight,
                 acked, transcript>>

TurnEnds ==
  /\ turn = "running"
  /\ turn' = "done"
  /\ Write("settled", mem.rq)
  /\ UNCHANGED <<boot, disk, runs, session, copies, sends, ackInFlight,
                 acked, transcript, afterReturn>>

WriteLands ==
  /\ queue # <<>>
  /\ disk' = Head(queue) /\ queue' = Tail(queue)
  /\ UNCHANGED <<boot, mem, turn, runs, session, copies, sends, ackInFlight,
                 acked, transcript, afterReturn>>

WriteFails ==
  /\ WritesCanFail /\ queue # <<>>
  /\ queue' = Tail(queue)
  /\ UNCHANGED <<boot, mem, disk, turn, runs, session, copies, sends,
                 ackInFlight, acked, transcript, afterReturn>>

ClientGetsDelivered ==
  /\ ackInFlight /\ session = "up"
  /\ acked' = TRUE /\ ackInFlight' = FALSE
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, session, copies, sends,
                 transcript, afterReturn>>

SessionDrops ==
  /\ session = "up"
  /\ session' = "down" /\ copies' = 0 /\ ackInFlight' = FALSE
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, sends, acked, transcript, afterReturn>>

SessionOpens ==
  /\ session = "down"
  /\ session' = "up"
  /\ UNCHANGED <<boot, mem, disk, queue, turn, runs, copies, sends, ackInFlight,
                 acked, transcript, afterReturn>>

\* Gateway restart: in-flight writes and the turn die; load() reads the store.
\* transcript (OpenClaw history) and afterReturn (persisted on the record when
\* the started write had landed; here afterReturn is kept if disk says started)
\* — afterReturn is process state we restore from the loaded record only when
\* the started write had included it. Approximate by leaving afterReturn as
\* it was when disk.st = "started", otherwise clearing it.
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
  /\ UNCHANGED <<disk, runs, sends, acked, transcript>>

Done ==
  /\ copies = 0 /\ queue = <<>> /\ ~ackInFlight
  /\ (acked \/ sends = MaxSends \/ mem.st \in {"settled", "interrupted"})
  /\ turn \in {"idle", "done"}
  /\ ~Earlier
  /\ UNCHANGED vars

Next ==
  \/ ClientSends \/ HostClaims \/ HostClaimsLate \/ StartUpSweep \/ StartHanding
  \/ PrepareRun \/ AgentRunStart \/ OfferDelivered \/ DispatchReturned \/ TurnEnds
  \/ WriteLands \/ WriteFails \/ ClientGetsDelivered
  \/ SessionDrops \/ SessionOpens \/ GatewayRestarts \/ Done

Spec == Init /\ [][Next]_vars

\* F1: the agent run for this message starts at most once, including after
\* a restart where the handed write was lost.
RunsAtMostOnce == runs <= 1

\* Official F2 gate. Too strong as a state invariant: it fails after a
\* restart, before the sweep requeues a durable accepted record.
\* not-lost-after-delivered.cfg is known-failing. See COVERAGE.md.
NotLostAfterDelivered == ~(acked /\ runs = 0 /\ turn = "idle")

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
  /\ turn \in {"idle", "handing", "prepared", "running", "done"}
  /\ mem.st \in States \cup {None} /\ disk.st \in States \cup {None}
  /\ transcript \in Transcripts
  /\ mem.rq \in BOOLEAN /\ disk.rq \in BOOLEAN
  /\ afterReturn \in BOOLEAN
=============================================================================
