--------------------------- MODULE OutageMemory ---------------------------
(* apps/ios/Sources/Client/OutageMemory.swift (absorbStop, from #741),
   fed by RacingConnection (packages/YorozuWire/Sources/YorozuWire/Direct.swift):
   set(_:) yields a state only when it differs from the current one, and stop()
   ends with set(.offline). Yields reach AppModel.apply -> outageMemory.apply on
   later main-actor turns (the listen task), modelled as the FIFO chan.
   AppModel: outageMemory.appStops() then `await connection.stop()` (suspend's
   delayed Task, backgroundWake); outageMemory.appRuns() then
   `Task { await connection.reconnect() }` (resume, prewarm, shareSent).
   backgroundWake awaits reconnect directly after appRuns(). *)
EXTENDS Naturals, Sequences

CONSTANTS MaxSteps

VARIABLES
  tstate,   \* RacingConnection.state (transport side)
  chan,     \* yielded states not yet applied by AppModel
  link,     \* OutageMemory.link
  absorb,   \* OutageMemory.absorbStop
  outage,   \* OutageMemory.outage
  pendingReconnect, \* a reconnect Task is scheduled but has not run
  failed,   \* ground truth: a network failure since the last ready
  steps

vars == <<tstate, chan, link, absorb, outage, pendingReconnect, failed, steps>>

Init == /\ tstate = "ready" /\ chan = <<>> /\ link = "running" /\ absorb = FALSE
        /\ outage = "none" /\ pendingReconnect = FALSE /\ failed = FALSE /\ steps = 0

Tick == steps < MaxSteps /\ steps' = steps + 1

\* RacingConnection.set
Set(s) == IF s = tstate THEN UNCHANGED <<tstate, chan>>
          ELSE tstate' = s /\ chan' = Append(chan, s)

\* outageMemory.appStops(); await connection.stop()
AppStops ==
  /\ Tick /\ link = "running"
  /\ link' = "stoppedByApp"
  /\ absorb' = TRUE
  /\ Set("offline")
  /\ UNCHANGED <<outage, pendingReconnect, failed>>

\* outageMemory.appRuns(); Task { await connection.reconnect() }
AppRuns ==
  /\ Tick /\ link = "stoppedByApp"
  /\ link' = "running" /\ pendingReconnect' = TRUE
  /\ UNCHANGED <<tstate, chan, absorb, outage, failed>>

\* the reconnect Task runs: a new race starts
Reconnect ==
  /\ Tick /\ pendingReconnect
  /\ pendingReconnect' = FALSE
  /\ Set("connecting")
  /\ UNCHANGED <<link, absorb, outage, failed>>

NetHandshakes ==
  /\ Tick /\ tstate = "connecting" /\ Set("handshaking")
  /\ UNCHANGED <<link, absorb, outage, pendingReconnect, failed>>

NetReady ==
  /\ Tick /\ tstate \in {"connecting", "handshaking"}
  /\ Set("ready") /\ failed' = FALSE
  /\ UNCHANGED <<link, absorb, outage, pendingReconnect>>

\* Losing a winner starts a new race. The relay leg can yield offline
\* while there is no winner in that race.
NetFails ==
  /\ Tick /\ tstate \in {"connecting", "handshaking", "ready"}
  /\ Set(IF tstate = "ready" THEN "connecting" ELSE "offline")
  /\ failed' = TRUE
  /\ UNCHANGED <<link, absorb, outage, pendingReconnect>>

\* AppModel's listen task applies one yielded state: OutageMemory.apply
Deliver ==
  /\ chan # <<>>
  /\ LET s == Head(chan) IN
     /\ chan' = Tail(chan)
     /\ CASE s = "offline" ->
               IF absorb THEN absorb' = FALSE /\ UNCHANGED outage
               ELSE /\ outage' = IF link = "running" THEN "offline" ELSE outage
                    /\ UNCHANGED absorb
          [] s \in {"connecting", "handshaking"} -> UNCHANGED <<outage, absorb>>
          [] OTHER -> outage' = "none" /\ absorb' = FALSE
  /\ UNCHANGED <<tstate, link, pendingReconnect, failed, steps>>

Done == steps = MaxSteps /\ chan = <<>> /\ UNCHANGED vars

Next == AppStops \/ AppRuns \/ Reconnect \/ NetHandshakes \/ NetReady \/ NetFails \/ Deliver \/ Done

Spec == Init /\ [][Next]_vars

Settled == chan = <<>>

\* While the app runs and the socket is offline after a network failure, the app
\* shows the offline banner (checked once every yielded state has been applied).
NoMissedOutage == (Settled /\ link = "running" /\ tstate = "offline" /\ failed) => outage = "offline"

\* The app never shows offline when no network failure happened since the last
\* ready session (the app's own stop is not an outage). #741's promise.
NoFalseOutage == (Settled /\ outage = "offline") => failed
=============================================================================
