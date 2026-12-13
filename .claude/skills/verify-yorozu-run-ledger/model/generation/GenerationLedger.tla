------------------------- MODULE GenerationLedger -------------------------
EXTENDS Naturals

Convs == {"a", "b"}
Identities == [conv : Convs, gen : {1, 3}, turn : {0, 1, 2}]
CONSTANT None
VARIABLES epoch, binding, admitted, state, stamp, callback, retry, restarted,
          effect, report, scheduled, delivery

vars == <<epoch, binding, admitted, state, stamp, callback, retry, restarted,
          effect, report, scheduled, delivery>>

Init ==
  /\ epoch = 1
  /\ binding = None /\ admitted = None /\ state = "empty" /\ stamp = None
  /\ callback = None /\ retry = None /\ restarted = FALSE
  /\ effect = None /\ report = None /\ scheduled = None /\ delivery = None

Target(c) == IF c = "b" \/ epoch = 1 THEN 1 ELSE 3
Current(i) == i.gen = Target(i.conv)
CanBind(i) == Current(i) /\ (binding = None \/ binding = i)

Claim(i) ==
  /\ CanBind(i)
  /\ binding' = IF binding = None THEN i ELSE binding
  /\ admitted' = [identity |-> i, target |-> Target(i.conv)]
  /\ IF state = "empty"
        THEN /\ state' = "accepted" /\ stamp' = i /\ callback' = i
        ELSE UNCHANGED <<state, stamp, callback>>
  /\ UNCHANGED <<epoch, retry, restarted, effect, report, scheduled, delivery>>

AdvanceGeneration ==
  /\ epoch < 3 /\ epoch' = epoch + 1
  /\ UNCHANGED <<binding, admitted, state, stamp, callback, retry, restarted,
                 effect, report, scheduled, delivery>>

Start ==
  /\ callback # None /\ Current(callback) /\ state = "accepted"
  /\ state' = "started" /\ stamp' = stamp
  /\ UNCHANGED <<epoch, binding, admitted, callback, retry, restarted, effect,
                 report, scheduled, delivery>>

Park ==
  /\ callback # None /\ Current(callback) /\ state = "accepted"
  /\ retry' = callback /\ callback' = None /\ state' = "parked"
  /\ UNCHANGED <<epoch, binding, admitted, stamp, restarted, effect, report,
                 scheduled, delivery>>

RestartAndSweep ==
  /\ ~restarted /\ restarted' = TRUE /\ callback' = None
  /\ CASE state = "accepted" ->
          \/ /\ retry' = stamp /\ state' = "requeued"
          \/ /\ state' = "interrupted" /\ UNCHANGED retry
       [] state = "started" -> /\ state' = "interrupted" /\ UNCHANGED retry
       [] OTHER -> UNCHANGED <<state, retry>>
  /\ UNCHANGED <<epoch, binding, admitted, stamp, effect, report, scheduled, delivery>>

DrainRetry ==
  /\ retry # None /\ retry' = None
  /\ IF CanBind(retry)
        THEN /\ callback' = retry /\ effect' = [origin |-> retry, target |-> Target(retry.conv)]
        ELSE UNCHANGED <<callback, effect>>
  /\ UNCHANGED <<epoch, binding, admitted, state, stamp, restarted, report,
                 scheduled, delivery>>

EmitCallback ==
  /\ callback # None /\ Current(callback)
  /\ effect' = [origin |-> callback, target |-> Target(callback.conv)]
  /\ UNCHANGED <<epoch, binding, admitted, state, stamp, callback, retry,
                 restarted, report, scheduled, delivery>>

OfferInterrupted ==
  /\ state = "interrupted"
  /\ LET live == IF stamp.conv = "b" THEN 1 ELSE epoch
     IN IF stamp.gen = live
           THEN /\ report' = [identity |-> stamp, target |-> live] /\ UNCHANGED state
           ELSE /\ state' = "settled" /\ UNCHANGED report
  /\ UNCHANGED <<epoch, binding, admitted, stamp, callback, retry,
                 restarted, effect, scheduled, delivery>>

Schedule == /\ scheduled = None /\ epoch = 1 /\ scheduled' = epoch
            /\ UNCHANGED <<epoch, binding, admitted, state, stamp, callback,
                           retry, restarted, effect, report, delivery>>

OriginlessSendText ==
  /\ scheduled # None /\ epoch \in {1, 3} /\ delivery = None
  /\ delivery' = epoch
  /\ UNCHANGED <<epoch, binding, admitted, state, stamp, callback, retry,
                 restarted, effect, report, scheduled>>

Next == (\E i \in Identities : Claim(i)) \/ AdvanceGeneration \/ Start \/ Park
        \/ RestartAndSweep \/ DrainRetry \/ EmitCallback \/ OfferInterrupted
        \/ Schedule \/ OriginlessSendText \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

ClaimIdentity == admitted = None \/ (admitted.identity = binding /\ admitted.identity.gen = admitted.target)
LedgerIdentity == state = "empty" \/ stamp = binding
InterruptedIdentity == report = None \/ (report.identity = binding /\ report.target = binding.gen)
BoundEffectsCurrent == effect = None \/ effect.origin.gen = effect.target
OriginlessKeepsScheduleGeneration == delivery = None \/ delivery = scheduled
=============================================================================
