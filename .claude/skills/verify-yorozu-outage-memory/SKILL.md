---
name: verify-yorozu-outage-memory
description: Model-check the app's offline banner memory with TLA+ across connection failures and app stops. Use when changing OutageMemory, its AppModel call sites, RacingConnection.set/stop/reconnect, or RelayConnection.State.
---

# verify-yorozu-outage-memory

## Promise and harm

- **NoFalseOutage.** Once every yielded state is applied, the banner shows offline only if the network failed since the last ready session. A false alert can appear after switching apps.
- **NoMissedOutage.** Once every yielded state is applied, the app shows the offline banner if it is running and the connection is offline after a network failure. Without the banner, the owner can wait while the connection is down.

## Coverage record

| Model step | Code |
|---|---|
| `Set` | `packages/YorozuWire/Sources/YorozuWire/Direct.swift` `RacingConnection.set` yields only when the `RelayConnection.State` changes. |
| `AppStops` | `apps/ios/Sources/Client/AppModel.swift` marks `outageMemory.appStops()` in the delayed `suspend` task and in `backgroundWake`, then awaits `RacingConnection.stop`, which finishes by setting offline. The model combines the call and completion. |
| `AppRuns`, `Reconnect` | `AppModel.resume`, `prewarm`, and `shareSent` mark the memory running and schedule reconnect. `backgroundWake` awaits reconnect directly after marking it running. After a stop, `RacingConnection.reconnect` starts a new race and yields connecting. |
| `NetHandshakes`, `NetReady`, `NetFails` | `RacingConnection` forwards relay state changes while there is no winner. A winning session yields ready. Losing the winner yields connecting and schedules a fresh race. A relay failure with no winner can yield offline. |
| `Deliver` | The `AppModel` listen task consumes yields in FIFO order. Its `.state` branch calls `OutageMemory.apply`. The transitions record the app's link state, the one-bit `absorbStop` flag, and whether the banner remembers offline. |

The model starts with an existing ready session. It abstracts first connect, reconnects that join a healthy race, delays inside a stop and race, direct and relay leg scheduling, and `disconnect` resetting the memory. The checks focus on `.offline`, `.connecting`, `.handshaking`, and `.ready`. The Swift enum also has `.hostOffline`, `.updateRequired`, `.pairingFailed`, and `.unpaired`.

Yielded states can wait before the listen task applies them. O1 and O2 require an app stop or resume to run during that window.

Last confirmed in sync at `56fbb266`.

## Run

From the repo root with Java 27 on PATH:

```sh
.claude/skills/verify-yorozu-outage-memory/bin/check
```

The check verifies tla2tools 1.7.4 and runs TLC with one worker. `MaxSteps` bounds app and transport steps. TLC can drain yielded states between those steps.

| Config | MaxSteps | Expected |
|---|---:|---|
| `NoFalseOutage.cfg` | 12 | Violation of `NoFalseOutage` (O1) |
| `NoMissedOutage.cfg` | 8 | Violation of `NoMissedOutage` (O2) |

Proof the check can fail on the bug #741 fixed: remove `absorbStop` from `OutageMemory.swift` in a scratch copy and mirror that change in the model by leaving `absorb` false in `AppStops`. `NoFalseOutage` fails in three transitions after the initial state. The app stops, resumes, and applies the stop's offline while running.

## Findings

- **O1 (NoFalseOutage).** The app stops, resumes and reconnects, then stops and resumes again before the first offline yield is applied. The first offline consumes `absorbStop`. The second offline shows the banner while the app is running. A queued ready yield can also clear the flag before the app applies a stop's offline.
- **O2 (NoMissedOutage).** A relay failure during a race yields offline. The app stops before applying that yield and arms `absorbStop`. The stop yields no state because the connection is already offline. The app resumes, then absorbs the queued network failure before the reconnect runs. The banner can stay hidden until another failure.

These are model findings. Replay them in `AppModelOutageTests` with the test transports before treating them as product bugs.

## Reading a result

Read the trace with `/statechart` and replay each step against the code. If the code cannot take a step, correct the model and preserve the invariant.

## Changing the code on purpose

Update the model from the code, rerun both configs, and reproduce the scratch failure above. Update the coverage record and the sync commit. Use `/maintain-formal-verification-skill` when drift has accumulated.

## Model alignment at `17abd6c2`

The draft jumped from ready to offline on a network failure. Losing a winning session in `RacingConnection` yields connecting and schedules another race. The model now allows offline during that race. A direct winner can also yield ready straight from connecting, so `NetReady` accepts that path. O2 starts with a failure while racing. Both invariants and bounds are unchanged.

## Model alignment at `29565c6c`

The pq1 pin changes do not alter what this model describes. `RacingConnection` now takes an optional `pinPQ` hook and forwards it into each `RelayConnection`. After authenticated `peer_info` lists `pq-kex-1`, `RelayConnection` may run `beginHandshake` again on the same socket before the session opens. That path stays in `.handshaking` (`set` yields only when the state changes) and still yields `.ready` only after the pq1 session opens. `RacingConnection` also stores `pairing.pq` on `.sessionOpen`, and `AppModel.race` persists the pin through the hook. None of those writes goes through `RacingConnection.set`, `stop`, or `reconnect`, and `AppModel`'s listen, stop, and resume path is unchanged. Both invariants and bounds are unchanged.

## Model alignment at `01f863fd`

Merging main into the push-preview branch added an optional `previewKeys` hook next to `pinPQ` on `RacingConnection` and `RelayConnection` inits. It is forwarded the same way and does not go through `set`, `stop`, or `reconnect`. `AppModel` still applies outage state as before; on iOS it also rotates the PQ preview key after a pq1 session opens, which is outside this model's coverage. The previous sync `29565c6c` is not an ancestor of main after #809's squash, so the record is re-anchored here. Both invariants and bounds are unchanged.

## Model alignment at `56fbb266`

`Direct.swift` gained `Direct.verifyRemoteHost`, the check of the plugin's proof on the Mac app's remote-host socket, and `verifyProbe` now shares its private signature helper. Both are pure functions outside `RacingConnection`. `set`, `stop`, `reconnect`, the race and the yielded states are unchanged, and so is `OutageMemory.swift`. In `AppModel` the order of every `outageMemory` call and its stop or reconnect is the same as at `d7b7567f`: `suspend` now returns its task, and `prewarm` and `disconnect` also clear unrelated turn, history and remote-control state. Both invariants and bounds are unchanged.
