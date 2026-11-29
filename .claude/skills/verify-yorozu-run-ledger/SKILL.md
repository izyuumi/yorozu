---
name: verify-yorozu-run-ledger
description: Model-check the Yorozu plugin's run ledger with TLA+ across duplicate sends, slow or failed writes, and Gateway restarts. Use when changing ledger.ts, runs.ts, the message branch of hub.ts, or ledger calls in conversation.ts.
---

# verify-yorozu-run-ledger

## Promise and harm

- **RunsAtMostOnce.** Resending the same message ID must start the agent at most once. A second run can send another reply or repeat a tool action.
- **OfficialF2.** After the start-up sweep, a delivered turn can run or be recovered as an owed Interrupted report. The owner needs a way to recover if the host restarts before replying.

## Coverage record

Paths starting with `src/` are in `plugins/openclaw-yorozu/`.

| Model step | Code |
|---|---|
| `HostClaims`, `OfferDelivered` | `src/ledger.ts` `claim` checks the transcript for a missing record or earlier-boot accepted record. `decide` settles a found no-record claim as a duplicate and can owe Interrupted for an earlier accepted record. A fresh claim waits for its accepted write or the 2 s deadline. The message branch of `src/hub.ts` awaits the claim, broadcasts `delivered`, and dispatches a fresh claim. |
| `Write`, `WriteLands`, `WriteFails` | `src/ledger.ts` `write` updates the in-memory record before `persist` queues the store write in per-message order. A rejected write is logged and fulfills the wait. |
| `StartHanding`, `PrepareRun`, `AgentRunStart` | `src/conversation.ts` awaits `ledger.handing` before dispatch. `src/ledger.ts` bounds the handed write at 2 s. OpenClaw appends the user message before the run. Its prepared/start callbacks share an `onRunStart` guard that calls `ledger.runStarted` once per dispatch and advances a handed record to started. |
| `DispatchReturned`, `TurnEnds` | `src/conversation.ts` tracks whether the callback came after dispatch returned and whether an unstarted follow-up was queued. `src/ledger.ts` persists `afterReturn` with the started record when applicable. `turnEnded` parks or settles a finished turn and leaves a queued follow-up without a terminal write. |
| `GatewayRestarts`, `StartUpSweep` | `src/runs.ts` `openLedger` supplies the process boot ID, loads the keyed store, and awaits the sweep once per process. `src/ledger.ts` `load` restores stored records. `sweep` can requeue a recent accepted or handed message with a body, a missing transcript, and no requeue marker. A found transcript, a persisted requeue marker, or an earlier start can leave Interrupted owed. The sweep settles started follow-ups. |
| Owed Interrupted | `src/ledger.ts` `report` checks whether the turn is still open. `src/hub.ts` offers the report to the originating device on capable sessions and calls `reported` after handing it off. TLC models the debt as recovery. |
| `ClientSends`, `SessionDrops` | `AppModel.pumpOutbox(resend:)` retries messages awaiting delivery on a new session. The relay contract allows copies of the same message ID. [Relay contract](../../../docs/ios-relay-contract.md) |

The model bounds one message to three sends and two or three boots. It abstracts the retry store, transcript lookup timeouts, retention, device eligibility, report delivery, parked retries, and the external backend path. See [coverage and residuals](COVERAGE.md).

Last confirmed in sync at `17abd6c2`.

## Run

From the repo root with Java 27 and Node 26 on PATH:

```sh
.claude/skills/verify-yorozu-run-ledger/bin/check
```

The check downloads tla2tools 1.8.0 into `.cache/`, checks its SHA-256, runs TLC with one worker, then runs the replay with `node --test`. Every verdict must match the table. State counts may vary.

| Config or replay | Checks | Expected |
|---|---|---|
| `f1.cfg`, `f1b3.cfg` | `TypeOK`, `RunsAtMostOnce` with slow or failed writes allowed | Pass |
| `f2.cfg`, `f2b3.cfg` | `TypeOK`, `OfficialF2` with durable writes and no accept deadline | Pass |
| `silently-lost-witness.cfg` | `TypeOK`, `NoSilentSettle`, `NotSilentlyLost` with durable writes | Pass |
| `not-lost-after-delivered.cfg` | Original-strength `NotLostAfterDelivered` | Violation of `NotLostAfterDelivered` |
| `replay/double-run-after-restart.test.ts` | Slow store, restart, resend, transcript always missing | Assertion fails with two runs where one was expected |

## Findings

- **F1.** In the official model, `PrepareRun` writes the transcript before the agent starts. After a restart with no ledger record, a resend finds the transcript and settles as a duplicate. The replay uses the real `createLedger` with a store that never finishes a write and an always-missing transcript. The second boot can claim the resend fresh and start a second run under those conditions.
- **F2.** The start-up sweep and an owed Interrupted report close the official F2 gate for the durable case. The stronger `NotLostAfterDelivered` still fails between load and sweep. A slow or failed accepted write can let `delivered` go out before the record lands, so a restart can leave the sweep with no record. The existing slow-store test pins that residual. [Hub ledger test](../../../plugins/openclaw-yorozu/test/hub-ledger.test.ts)

## Reading a result

Read the TLC trace with `/statechart` and replay its steps against the code before reporting a product bug. Correct a model step if the code cannot take it. Preserve the invariant. An unexpected pass, a different invariant violation, or a test error fails the check.

## Changing the code on purpose

Update the matching model step from the code. To show that F1 catches a regression, remove the no-record, transcript-found branch of `HostClaims` in a scratch copy of the model and run `f1.cfg`. This simulates a ledger that skips the transcript evidence and should violate `RunsAtMostOnce`. Rerun the checks on the intended code and model, update the coverage record, and advance the sync commit after checking the mapped paths. Use `/maintain-formal-verification-skill` when drift has accumulated.
