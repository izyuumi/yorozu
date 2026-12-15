# Turn-liveness cross-implementation conformance

This document maps the shared turn-liveness conformance fixtures under `apps/windows/core/tests/fixtures/liveness/` to the design rules, the formal run-ledger model (`docs/formal/run-ledger/RunLedger.tla`), the Rust desktop runners, and the existing Swift tests under `apps/ios/Tests/` and `packages/YorozuWire/Tests/`.

Nothing under `apps/ios/`, `packages/`, or `scripts/` is edited here (those paths trigger releases). Scenarios that Swift does not yet cover are listed in [Scenarios not yet covered in Swift](#scenarios-not-yet-covered-in-swift) so they can be tracked as a follow-up issue.

## Runners and fixtures

- **Shared scenario fixtures (18 cases):** `apps/windows/core/tests/fixtures/liveness/restart-scenarios.json`
- **Formal F1/F2 regression traces (10 cases):** `apps/windows/core/tests/fixtures/liveness/formal-f1-f2.json`
- **Rust core runner:** `apps/windows/core/tests/liveness_conformance.rs` — replays every fixture scenario against `yorozu_core::liveness::Machine`, `yorozu_core::outbox::Machine`, `yorozu_core::sync::Machine`, and `yorozu_core::events::Envelope::decode`.
- **Host tests:** `apps/windows/conformance/host/liveness.test.ts` (run by `apps/windows/ci/conformance.sh`) drives the compiled `yorozu-probe` Rust core against the real Node relay (`apps/relay`) and the real plugin `Hub` + `createLedger` (`plugins/openclaw-yorozu/src/hub.ts`, `ledger.ts`) across host restarts and app relaunches.

The host tests specify their own frame order and assertions. The “Host test mapping” columns identify related tests by scenario ID. The mapping check compares the IDs marked `overTheWire` with the IDs registered by those tests. Only the Rust runner replays the fixture steps.

Capability note: `yorozu_core::events::PeerInfo::client` advertises `failure-reasons` and `session-report`, and `liveness::Machine` preserves `text`, non-failed `attachments`, and `replyTo` on Resend (proven in `liveness_conformance.rs`). Because the desktop client does not yet advertise `replies` until its reply UI ships, `Hub.downgrade` strips `replyTo` from `history` frames on the wire; `liveness.test.ts` therefore proves `text` and `attachments` preservation over the wire and `liveness_conformance.rs` proves full `text` + `attachments` + `replyTo` preservation in the Rust core.

## Restart, liveness, failed-turn, and duplicate-frame scenarios (`restart-scenarios.json`)

| Scenario ID | Category | Design rules | Host test mapping | Swift test coverage |
|---|---|---|---|---|
| `host-restart-running-interrupted-and-resend` | `host-restart` | `restart-interrupted-turns.md#solution`, `#app-the-interrupted-row`, `failed-turn-messages.md#app-shared-resend-resendusermessage` | Yes | `FailedTurnTests.anInterruptedTurnShowsTheRestartRowWithResendAndStopsAwaiting`, `FailedTurnTests.resendSendsOneDerivedCopyAndCollapsesTheRow`, `AppModelTurnLivenessTests.typingLapsesThirtySecondsAfterTheLastHostFrameWhileNotReady`, `WireEventTolerantTests.resendIdMatchesItsVector` |
| `typing-survives-offline-gap-and-lapses-when-silent` | `typing-liveness` | `sync-restart.md#problem`, `restart-interrupted-turns.md#solution` | Core runner | `AppModelTurnLivenessTests.typingLapsesThirtySecondsAfterTheLastHostFrameWhileNotReady`, `AppModelTurnLivenessTests.typingLapsesAfterAReadySessionStaysSilent` |
| `keepalive-after-reconnect-long-turn-and-reply-chunks` | `typing-liveness` | `sync-restart.md#how-a-message-flows-context`, `restart-interrupted-turns.md#solution` | Core runner | `AppModelTurnLivenessTests.aKeepaliveAfterReconnectKeepsTheSameRow`, `AppModelTurnLivenessTests.aLongTurnSurvivesAShortGap`, `AppModelTurnLivenessTests.replyChunksKeepOneTurn` |
| `held-typing-stall-banner-and-awaiting-window-expiry` | `typing-liveness` | `sync-restart.md#problem`, `restart-interrupted-turns.md#solution` | Core runner | `AppModelTurnLivenessTests.heldTypingEndsAfterTheAwaitingWindow`, `AppModelTurnLivenessTests.aStallBannerStillShowsWhileTypingIsHeld` |
| `unstarted-turn-expires-after-awaiting-window` | `typing-liveness` | `sync-restart.md#problem`, `restart-interrupted-turns.md#start-up-sweep` | Core runner | `AppModelTurnLivenessTests.aTurnThatNeverStartedStillLeavesAfterTheWindow` |
| `app-restart-during-awaiting-window-restores-from-history` | `app-restart` | `sync-restart.md#problem`, `restart-interrupted-turns.md#start-up-sweep` | Yes | **Not covered in Swift yet** (related: `AppModelTurnLivenessTests.aTurnThatNeverStartedStillLeavesAfterTheWindow`) |
| `app-restart-during-awaiting-window-then-interrupted-before-history` | `app-restart` | `restart-interrupted-turns.md#report-at-session-open`, `#app-the-interrupted-row` | Yes | **Not covered in Swift yet** (related: `FailedTurnTests.anInterruptedTurnShowsTheRestartRowWithResendAndStopsAwaiting`) |
| `app-restart-preserves-resent-and-cross-device-resend-collapses` | `app-restart` | `failed-turn-messages.md#app-the-failed-row`, `#app-shared-resend-resendusermessage` | Core runner | `FailedTurnTests.aResentRowSkipsAttentionAndSurvivesAReload`, `FailedTurnTests.seeingTheDerivedIdCollapsesTheRowAndStopsAResend` |
| `old-host-without-session-report-leaves-ui-as-today` | `old-host` | `restart-interrupted-turns.md#solution`, `#app-the-interrupted-row`, `failed-turn-messages.md#wire` | Yes | **Not covered in Swift yet** (related: `FailedTurnTests.noRecognisedReasonKeepsTodaysTextAndResendOnlyOnRunFailed`, `AppModelTurnLivenessTests.typingLapsesAfterAReadySessionStaysSilent`) |
| `downgraded-interrupted-without-failure-reasons` | `old-host` | `restart-interrupted-turns.md#report-at-session-open` | Core runner | **Not covered in Swift yet** (plugin-side tested in `restart-sweep.test.ts`; related: `FailedTurnTests.noRecognisedReasonKeepsTodaysTextAndResendOnlyOnRunFailed`) |
| `failed-turns-all-reasons-fallback-and-upsert-rules` | `failed-turn` | `failed-turn-messages.md#implementation-decisions`, `#app-the-failed-row`, `restart-interrupted-turns.md#app-the-interrupted-row` | Core runner | `FailedTurnTests.eachRecognisedReasonShowsItsSentenceAndOnlySafeCommands`, `FailedTurnTests.noRecognisedReasonKeepsTodaysTextAndResendOnlyOnRunFailed`, `FailedTurnTests.aLaterRunFailedUpdatesTheRowInPlaceButNotOnceResent`, `FailedTurnTests.rowsSavedBeforeThisChangeDecodeWithoutTheNewFields`, `WireEventTolerantTests.failureReasonsAndUnknownErrorKeysDecode` |
| `failed-turn-resend-guards-and-read-cursor-attention` | `failed-turn` | `failed-turn-messages.md#app-shared-resend-resendusermessage`, `restart-interrupted-turns.md#user-stories` | Core runner | `FailedTurnTests.resendIsDisabledWithoutASession`, `FailedTurnTests.resendIsDisabledWithoutTheOriginal`, `FailedTurnTests.resendDropsFailedAttachmentsAndSaysSo` |
| `duplicate-late-sent-and-delivered-after-interrupted` | `duplicate-late-frames` | `sync-restart.md#claim-and-dedupe`, `restart-interrupted-turns.md#app-the-interrupted-row` | Yes | **Not covered in Swift yet** |
| `duplicate-delivered-for-older-message-after-newer-turn` | `duplicate-late-frames` | `sync-restart.md#claim-and-dedupe` | Core runner | **Not covered in Swift yet** |
| `duplicate-interrupted-error-after-resend-spares-active-turn` | `duplicate-late-frames` | `failed-turn-messages.md#app-the-failed-row`, `restart-interrupted-turns.md#user-stories` | Yes | **Not covered in Swift yet** (related: `FailedTurnTests.aLaterRunFailedUpdatesTheRowInPlaceButNotOnceResent`) |
| `stale-history-and-late-frames-after-restart` | `duplicate-late-frames` | `restart-interrupted-turns.md#risks`, `sync-restart.md#problem` | Core runner | **Not covered in Swift yet** (related: `AppModelSyncTests.aLateHistoryAnswerIsAppliedWithoutAdvancingTheNextRequest`) |
| `legacy-error-row-without-message-id-blocks-history-awaiting` | `app-restart` | `failed-turn-messages.md#app-the-failed-row` | Core runner | `FailedTurnTests.rowsSavedBeforeThisChangeDecodeWithoutTheNewFields` |
| `clear-on-unpair-or-new-pairing-resets-turns` | `typing-liveness` | `sync-restart.md#goals` | Core runner | `AppModelTurnLivenessTests.unpairClearsTyping`, `AppModelTurnLivenessTests.demoClearsTyping`, `AppModelTurnLivenessTests.aNewPairingClearsTyping` |

Note on iOS-only Swift tests: `AppModelTurnLivenessTests.aRebuiltTurnRowKeepsItsStart` exercises `YorozuJob.turnStart` for iOS Live Activities, which do not exist on desktop and therefore has no desktop fixture scenario.

## Formal F1/F2 regression traces (`formal-f1-f2.json`)

Each trace maps a config, invariant, counterexample, or documented residual from `docs/formal/run-ledger/RunLedger.tla` and `docs/formal/run-ledger/COVERAGE.md` to client-side assertions on the Rust core.

| Scenario ID | Formal config(s) | Invariant / witness | Host test mapping | Swift test coverage |
|---|---|---|---|---|
| `f1-lost-handed-interrupted-then-late-delivered` | `f1.cfg`, `f1b3.cfg` | `RunsAtMostOnce` | Yes | **Not covered in Swift yet** (host-side in `plugins/openclaw-yorozu/test/restart-sweep.test.ts`) |
| `f1-lost-handed-delivered-then-interrupted` | `f1.cfg`, `f1b3.cfg` | `RunsAtMostOnce` | Core runner | **Not covered in Swift yet** (host-side in `restart-sweep.test.ts`) |
| `f1b3-requeue-once-second-restart-interrupted` | `f1b3.cfg`, `f2b3.cfg` | `RunsAtMostOnce`, `OfficialF2` | Yes | **Not covered in Swift yet** (host-side in `restart-sweep.test.ts`) |
| `f1b3-all-writes-failed-residual-transcript-duplicate` | `f1.cfg`, `f1b3.cfg` | `RunsAtMostOnce` (every-write-fails residual) | Core runner | **Not covered in Swift yet** (host-side in `restart-sweep.test.ts`) |
| `f2-never-held-requeued-runs-after-restart` | `f2.cfg`, `f2b3.cfg` | `OfficialF2` | Yes | **Not covered in Swift yet** (host-side in `restart-sweep.test.ts`) |
| `f2-started-or-found-owed-interrupted-recovery` | `f2.cfg`, `f2b3.cfg` | `OfficialF2` | Yes | `FailedTurnTests.anInterruptedTurnShowsTheRestartRowWithResendAndStopsAwaiting` |
| `f2-transcript-found-reply-already-arrived` | `f2.cfg`, `f2b3.cfg` | `OfficialF2` | Core runner | **Not covered in Swift yet** (host-side in `restart-sweep.test.ts`) |
| `f2b3-owed-interrupted-survives-second-host-restart` | `f2b3.cfg` | `OfficialF2` | Yes | **Not covered in Swift yet** (host-side in `restart-sweep.test.ts`) |
| `not-lost-after-delivered-counterexample-and-post-sweep-recovery` | `not-lost-after-delivered.cfg`, `f2.cfg` | `NotLostAfterDelivered` 7-state counterexample (`not-lost-after-delivered.log`) -> `OfficialF2` recovery | Core runner | **Not covered in Swift yet** |
| `silently-lost-witness-followup-and-slow-accept-residual` | `silently-lost-witness.cfg` | `NoSilentSettle`, `NotSilentlyLost` (slow-accept residual) | Core runner | **Not covered in Swift yet** (host-side in `plugins/openclaw-yorozu/test/hub-ledger.test.ts`) |

## Scenarios not yet covered in Swift

For follow-up tracking in `apps/ios/Tests/` (and optionally wiring `apps/windows/core/tests/fixtures/liveness/*.json` into a Swift fixture runner in `YorozuTests`):

1. **App relaunch during the awaiting window** (`app-restart-during-awaiting-window-restores-from-history`, `app-restart-during-awaiting-window-then-interrupted-before-history`): verify that a newly constructed `AppModel` restores awaiting state from history within 10 minutes, and when a `session-report` Interrupted error arrives before history loads, history hydration enables Resend without reviving `awaitingReply`.
2. **Old host lacking `session-report` / `failure-reasons`** (`old-host-without-session-report-leaves-ui-as-today`, `downgraded-interrupted-without-failure-reasons`): verify `AppModel` against a `PeerInfo` without `session-report` leaves the awaiting window and plain `run_failed` wording unchanged, and handles a downgraded `run_failed` (`interrupted by a host restart` without `reason`) as plain fallback with Resend.
3. **Duplicate / late frames after restart** (`duplicate-late-sent-and-delivered-after-interrupted`, `duplicate-delivered-for-older-message-after-newer-turn`, `duplicate-interrupted-error-after-resend-spares-active-turn`, `stale-history-and-late-frames-after-restart`):
   - Late `accepted`/`delivered` arriving after `error(run_failed, interrupted)` must not revive `awaitingReply`.
   - Duplicate `delivered` for an older message must not revive `awaitingReply` after a newer turn replied.
   - Duplicate `error(run_failed, interrupted)` for an already-resent (or earlier) message must not cancel `typing` / `awaitingReply` of the active resent or newer turn. (Note: `AppModel.receive(.error)` currently calls `setTyping(convId, false)` unconditionally after `upsertFailure`, so adding this test in Swift will also check whether Swift should guard `setTyping` on stale/already-resent error rows.)
   - Stale `history` omitting a live reply or an in-flight resend must not revive or prematurely clear `awaitingReply`.
4. **Client-side F1/F2 formal regression traces** (`f1-lost-handed-interrupted-then-late-delivered`, `f1-lost-handed-delivered-then-interrupted`, `f1b3-requeue-once-second-restart-interrupted`, `f1b3-all-writes-failed-residual-transcript-duplicate`, `f2-never-held-requeued-runs-after-restart`, `f2-transcript-found-reply-already-arrived`, `f2b3-owed-interrupted-survives-second-host-restart`, `not-lost-after-delivered-counterexample-and-post-sweep-recovery`, `silently-lost-witness-followup-and-slow-accept-residual`): host-side ledger/sweep behavior is covered in `plugins/openclaw-yorozu/test/restart-sweep.test.ts` and `hub-ledger.test.ts`, while the Swift `AppModel` client-side trace assertions across 2-boot and 3-boot restarts are not yet tested.

## Rust core bugs exposed and fixed by conformance

Replaying the shared fixtures against `apps/windows/core/src/liveness.rs` exposed three state-machine bugs, each fixed minimally and covered by a failing-then-passing fixture trace:

1. **Late `sent` / `delivered` reviving `Awaiting` after an error or newer turn** (`f1-lost-handed-interrupted-then-late-delivered`, `duplicate-late-sent-and-delivered-after-interrupted`, `duplicate-delivered-for-older-message-after-newer-turn`): `on_sent` and `on_delivered` previously flipped `last_non_tools_is_user = true` and `TurnState::Awaiting` even when an error row already existed for that message, when the message was older than the latest turn, or when the turn had already replied.
2. **Duplicate or late `error` clobbering a newer or resent active turn** (`duplicate-interrupted-error-after-resend-spares-active-turn`): `on_error` previously cleared `typing`, cleared `last_non_tools_is_user`, and overwrote `TurnState` before checking whether the error row was already `resent`, had a derived resend, or targeted an older message.
3. **Stale history and legacy error rows in `on_history`** (`stale-history-and-late-frames-after-restart`, `legacy-error-row-without-message-id-blocks-history-awaiting`): `on_history` previously matched errors by raw `row.message_id` instead of `failed_message_id()` (missing legacy persisted rows without `messageId`), revived `last_non_tools_is_user` on a stale history snapshot after a live reply, overwrote an unseen newer awaiting turn with an older snapshot, and left `TurnState` unchanged when a newer user message arrived from history after `Replied` or `Interrupted`.
