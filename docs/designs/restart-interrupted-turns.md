# Restart-interrupted turns

- **Status:** draft
- **Brief:** handoff `20261129-1248-yorozu-yorozu-restart-interrupted-turns.md` (2026-11-29).
- **Builds on:** ticket 01, the durable run ledger and its start-up counts (PR 751, [sync-restart.md](sync-restart.md)), and the failed-turn reasons and Resend (PR 788, [failed-turn-messages.md](failed-turn-messages.md)), which this work is stacked on.
- **Supersedes:** the "Deferred (later spec)" section of [sync-restart.md](sync-restart.md), the source spec's v4 tickets 02 to 04, and the withdrawn `turn_state` / `resendOf` design.
- **Roles:** the *owner* uses the app. *Yorozu* is the product, or "Yorozu (the agent)" for the agent that holds its delegated decisions and wrote the brief. *Coder* wrote this spec. *The product owner* reviews the PR and its wording.

## Problem

A Gateway restart can cut off a turn the OpenClaw agent had already started. The device that sent the message is not told. Its message sits under "working…" until the app's 10-minute awaiting window runs out, and the owner has to notice and retype it.

A message the host accepted but OpenClaw never held is worse: OpenClaw's follow-up queue lives in process memory, and the device already shows ✓✓, so nothing ever sends it again.

Evidence, read-only, taken from the brief and from Gateway log copies already on disk (not a live `~/.openclaw` read this run):

- On 2026-11-27 at 21:31 JST the ledger logged `restart ledger …: not handed 0, handed not started 0, started 1, parked 0`. One started run was cut off. The device was never told.
- The Gateway logged 19 lifecycle start, restart and stop events from 2026-11-23 to 2026-11-28.
- **Retention gap.** The Gateway's logs on the mini keep about four days. The two-week window A-6 asked for cannot be read in full, so this spec does not wait for it. No other counts are claimed here.

## Solution

- **Never-held messages are sent again by themselves, after a transcript check.** A message the host claimed but never handed to OpenClaw (ledger `accepted`), or handed but never started (including a follow-up OpenClaw queued and never started), is never-held. At start-up, and again if `claim` sees an earlier-boot `accepted` record, the host first checks the OpenClaw transcript the same way the degraded ledger already does (`inTranscript` / `findUserMessage`: `found`, `missing`, or `unreadable`). A never-held message is put back into the existing retry store and sent once the Gateway is back only when the transcript is `missing` and the entry is still within the app's 10-minute awaiting window. No row appears for that requeue. This happens once per message. If the transcript is `found`, the message is not run again and the entry is `settled`. If the transcript is `unreadable`, or the entry is older than the awaiting window, it is not auto-run; it gets the Interrupted row with Resend instead.
- **Started turns end with an Interrupted row.** A turn OpenClaw had started when the restart cut it off ends, on the device that sent it, with an Interrupted row: "The host restarted during this reply." and a Resend button. A started turn is not replayed automatically. That guarantee is best effort for residual cases named in Risks (the 2-second `handed`-write deadline, a lost `started` write). The F1 transcript check covers earlier-boot messages that still have no `handed` record.
- **Requeue once, then report.** If a later restart again finds a message that was already requeued and still never started, it is not requeued a second time. It gets the Interrupted row with Resend instead, so a crash loop cannot replay a message forever.
- **Parked messages are unchanged.** Messages waiting in the retry store under the owner's about-4-minute auto-retry rule stay there and are never reported.
- **Resend is the one from failed-turn messages.** A user tap, never automatic, through the existing shared action.
- **Older apps, Windows and browsers see nothing new.** The report goes only to sessions that list the new capability `session-report`. iOS/Mac lists it. Windows and browser peers do not get it.

## User stories

1. As the owner, when the Gateway restarts after it accepted my message but before OpenClaw held it, and the transcript confirms OpenClaw never received it, I want the message sent by itself once the Gateway is back, so that it isn't lost behind a ✓✓. If the transcript already contains it, I want it not run twice, and an Interrupted row with Resend unless a reply arrived. If the transcript cannot be read, or the message is older than the 10-minute awaiting window, I want an Interrupted row with Resend instead of a silent second run.
2. As the owner, when OpenClaw queued my message as a follow-up and the Gateway restarted before it started, I want it sent by itself too, so that a queued message is not silently dropped.
3. As the owner, when a restart cuts off a reply OpenClaw had started, I want an Interrupted row saying "The host restarted during this reply." with Resend on the device I sent it from, as soon as that device reconnects, so that I don't wait 10 minutes for a stuck "working…".
4. As the owner, I want a started turn not to run again unless I tap Resend, so that tools the agent already used are not repeated behind my back. This is best effort: a `handed` write can land after a 2-second deadline (A-12 in [sync-restart.md](sync-restart.md)), and a lost `started` write can make a started turn look only `handed`. Those residual cases are in Risks.
5. As the owner, when I tap Resend on an Interrupted row, I want one new message with the original's text, attachments and reply target at the bottom, and the Interrupted row collapsed to Resent, so that I can retry with one tap.
6. As the owner, I want Resend disabled while the app has no session with the host, and disabled when the original message is no longer in the conversation, so that a tap never queues a surprise send.
7. As the owner with several devices, I want the Interrupted row only on the device that sent the message, so that my other devices are not cluttered (A-2).
8. As the owner, when the Gateway keeps crashing while it retries a requeued message, I want the second restart to show an Interrupted row with Resend instead of trying again, so that a crash loop cannot replay my message forever.
9. As the owner, I want messages already parked by the about-4-minute auto-retry to keep retrying as today, with no Interrupted row, so that the auto-retry rule is unchanged.
10. As the owner, when the conversation's OpenClaw session is gone (reset or deleted) by the time my device reconnects, I want no Interrupted row, so that I am not offered a Resend into a session that no longer exists.
11. As the owner using an older iOS app, the Windows app or a browser, I want everything to behave as today, so that a newer host is safe to ship first.
12. As the owner using a newer app with an older host (no `session-report` in its `peer_info`), I want everything to behave as today, so that the app is safe to ship first.
13. As the owner, I want each Interrupted report shown once, not again at every reconnect, so that a dismissed or resent row doesn't come back.
14. As Yorozu (the agent), I want one log line per requeue and per report, so that after release every `turn interrupted` line can be matched to a restart in the logs the Gateway still retains (about four days today).

## Implementation decisions

### Given decisions

| Label | Source | What it says |
|---|---|---|
| CA-6 / A-9 | Yorozu (the agent), carried in sync-restart.md | Never-held messages (never handed, or handed and never started) go back into the retry store and are sent when the Gateway is back. Parked messages are never reported. |
| 2026-11-29 split | Yorozu (the agent), this brief; supersedes A-9's "no Resend" | A started turn a restart cut off gets an Interrupted row plus Resend. No automatic replay of anything started. |
| A-2 | Yorozu (the agent), accepted | The Interrupted row is on the sending device only; other devices never get the report. The app has no `unavailable` row state today, so nothing is removed. |
| CA-7 | Yorozu (the agent) | Capability `session-report`; report only at session open, only to a session that lists it, never for a conversation whose OpenClaw session is gone. iOS lists it; Windows does not. |
| Source spec §9 decision 5 | Owner | Resend is a user tap, never automatic, with a fresh message id and the original's text, attachments and reply target. |
| Auto-retry | [OWNER_DECISIONS.md](../../OWNER_DECISIONS.md), 2026-10-23 | The about-4-minute retry for plugin reload and temporary model failures is unchanged. |
| A-8 | Yorozu (the agent) | `run_started` at session open stays deferred. |

### Terms

| Term | Meaning |
|---|---|
| Restart, boot id, earlier entry, run ledger | As in [sync-restart.md](sync-restart.md). |
| Never-handed | The host claimed the message on an earlier boot and had not handed it to OpenClaw (ledger state `accepted`). |
| Never-held | Never-handed, or handed and never started (ledger state `handed` on an earlier boot), including a follow-up dispatch that never got its own run start. OpenClaw's follow-up queue is process memory and lost at a restart, so these are treated as never held. |
| Requeue | The start-up sweep puts a never-held message back into the retry store, due at once, and marks its ledger entry requeued. |
| Interrupted | The row shown on the sending device for a turn a restart cut off after OpenClaw started it, or for a never-held message already requeued once. It is the failed row from failed-turn messages with reason `interrupted`. |
| Owed report | A ledger entry in the new state `interrupted`: an Interrupted report the host still has to deliver to its sending device. |
| Session open | The moment the Hub receives a device session's `peer_info`, where read cursors are sent today. |
| `session-report` | A `peer_info` capability. A peer that lists it accepts owed reports at session open. The host lists it too. |

### Ledger additions

The run ledger entry gains three optional fields and one state. Older entries without them still load.

| Field | Meaning | Lifetime |
|---|---|---|
| sending device key | The device session the message arrived on | From claim until the entry is pruned (24 h). |
| body | The full message as received: text, attachments, reply target | From claim until the entry is `started` or `settled`, then dropped. A `parked` entry keeps it. |
| requeued | Set once by the sweep | Never cleared. Every later write for the id keeps it, along with the device key. |

New state `interrupted`: an owed report. Written only by the sweep. Moves to `settled` when the report is sent or dropped. Entries still age out at 24 h and 10,000, as today, so an owed report that never finds its device expires with its entry.

The claim now receives the sending device key along with the message, on both the relay and the direct path. The Hub already knows it for each request.

Why the body lives on the ledger entry and not in a new store: the claim already writes the entry, the writes already land in order per id, and pruning already exists. A second store would need its own ordering and pruning.

### Start-up sweep

Runs once per process, in the same once-per-process guard as the start-up counts, after the ledger load and after the count lines, before the retry loop starts and before the relay host starts. No device has a session yet, so nothing is broadcast during the sweep. Requeued messages are already in the retry store when the loop's first tick runs.

For each earlier entry:

| Earlier entry | Sweep action | Log line |
|---|---|---|
| `accepted`, not requeued, body present, age ≤ 10 minutes, transcript `missing` | Copy the body into the retry store, due now, at the first retry attempt; entry becomes `parked`, requeued set, body dropped from the ledger | `yorozu: requeued after restart <messageId> accepted` |
| `accepted` or `handed`, not requeued, transcript `found` | Entry becomes `interrupted` (owed), not run again; the report is dropped if a reply arrived | `yorozu: turn interrupted <messageId> already in transcript` |
| `accepted`, not requeued, transcript `unreadable`, or age > 10 minutes | Entry becomes `interrupted` (owed), body dropped | `yorozu: turn interrupted <messageId> transcript unreadable` or `… too old` |
| `handed`, not requeued, body present, transcript `missing` | Copy the body into the retry store, due now, at the first retry attempt; entry becomes `parked`, requeued set, body dropped from the ledger | `yorozu: requeued after restart <messageId> handed` |
| `accepted` or `handed`, already requeued | Entry becomes `interrupted` (owed), body dropped | `yorozu: turn interrupted <messageId> requeued before` |
| `started`, its own start came before its dispatch returned | Entry becomes `interrupted` (owed), body dropped | `yorozu: turn interrupted <messageId> started` |
| `started`, its own start came after its dispatch returned (a follow-up) | Entry becomes `settled`, no report | `yorozu: turn not reported <messageId> follow-up` |
| `accepted`, `handed` or `started` with no device key (written by ticket 01 before this change), or never-held with no body | Entry becomes `settled`, no report | `yorozu: turn not reported <messageId> no device` or `… no body` |
| `parked` | Nothing; the retry loop reruns it as today | none |
| `interrupted` (owed, from an even earlier boot) | Stays owed unless an agent reply for that message arrives, in which case it is `settled` | none, or `yorozu: turn not reported <messageId> reply arrived` |
| `settled` | Nothing | none |

The same transcript rule applies in `claim` when a loaded ledger already has an earlier-boot `accepted` record: `found` owes Interrupted and is not a fresh run; `missing` may rerun only if the entry is still within the awaiting window; `unreadable` or too old owes Interrupted, not a bare `duplicate`. Every no-record claim checks the transcript. Handed, started and same-boot records are treated as `duplicate` without that check. The 10-minute bound is the app's `awaitingWindow` (10 × 60 × 1000 ms) and applies only to auto-requeue of earlier-boot `accepted` records, not to the no-record transcript check.

A requeued message reruns through the existing retry path as a new turn of the same message id. Its first rerun writes `handed` as any parked rerun does. If it fails for a temporary reason, the existing auto-retry schedule applies. In degraded mode (the ledger store could not be read) the sweep does nothing; `claim` keeps today's degraded transcript check. A gone OpenClaw session skips the Interrupted *report*, but does not by itself block a host-side requeue of a never-held message (the agent still needs the text). If an agent reply for an owed `interrupted` message arrives before the report is sent, the owed report is settled and not sent.

The F1 replay test against the real `createLedger` is required: an earlier boot whose `handed` write fails or is late, plus a restart and a later `claim` or sweep, must not run the same message twice when the transcript already contains it.

Why follow-ups that started after their dispatch returned are not reported: the host cannot see those runs end, so a follow-up that finished normally also stays `started` (sync-restart.md, "Log-reading caveats" 2). Reporting them would show false Interrupted rows. Such a follow-up, if a restart did cut it off, hangs until the awaiting window, as today. The ledger records that a start came after the return, which it already knows when it logs `follow-up started after dispatch`.

### New transitions

Ticket 01's transitions (`accepted → handed → started → settled`, plus `parked`) are unchanged. This spec adds:

| From (earlier boot) | Trigger | To |
|---|---|---|
| `accepted`, not requeued, transcript `missing`, age ≤ 10 minutes | Sweep | `parked`, requeued |
| `accepted` or `handed`, not requeued, transcript `found` | Sweep or `claim` | `interrupted` |
| `accepted`, not requeued, transcript `unreadable` or age > 10 minutes | Sweep | `interrupted` |
| `handed`, not requeued | Sweep | `parked`, requeued |
| `accepted` or `handed`, requeued | Sweep | `interrupted` |
| `started` (start before return) | Sweep | `interrupted` |
| `started` (start after return), or no device key or body | Sweep | `settled` |
| `interrupted` | Report sent, or the OpenClaw session is gone | `settled` |

### Report at session open

On each `peer_info`, in the same hook that sends read cursors:

1. Skip unless the peer lists `session-report` and is not a browser peer.
2. For each owed entry whose sending device key equals this session's device key:
   - If the conversation's OpenClaw session is gone, settle the entry with no event and log `yorozu: turn not reported <messageId> session gone`.
   - Otherwise reply to this session only with the existing `error` event: code `run_failed`, the conversation id and message id, raw message `interrupted by a host restart`, reason `interrupted`. Settle the entry and log `yorozu: turn interrupted reported <messageId>`.
3. Other sessions of the same device and other devices get nothing. A device without the capability leaves its owed reports in place until they age out; they are never sent to another device.

The reply goes through the existing per-peer downgrade, so `reason` is dropped for a peer that does not list `failure-reasons`. The raw message is chosen so that any app that saw it without the reason would show today's "The agent run failed: interrupted by a host restart". The report is sent at most once (settled on send, not on delivery). A device that drops the session in that instant loses its row and falls back to today's awaiting window; accepted.

Delivery promise: the report goes to the same device that sent the message, only to a capable app (one that lists `session-report`), within 24 hours of the original send. The send is best-effort: the entry is settled once the report is handed to the relay, and the relay does not buffer frames to the app. An owed report survives later host restarts within those 24 hours. An owed report dropped by age or at the 10,000-entry cap is logged `yorozu: turn interrupted expired <messageId> too old` or `… trimmed`. The session-status check before the send times out after 1.5 s like the transcript check; a timeout logs `yorozu: turn report check slow <messageId>` and leaves the entry owed.

### Wire

No new event kind, no new field. Two additive values:

- capability `session-report` in `peer_info`, listed by the host and by the iOS/Mac app;
- reason value `interrupted` on the existing `run_failed` error, under the existing `failure-reasons` gating.

No `turn_state` event and no `resendOf` field. The relay is unchanged. Windows does not list `session-report`, so it is never sent one.

### App: the Interrupted row

- The app lists `session-report` next to `failure-reasons`.
- `interrupted` becomes a recognised reason in the failed row. The row's sentence is "The host restarted during this reply." It has no command. The raw message sits behind Details, as for every reason.
- Because it is a `run_failed` row with item id `error:<messageId>`, it offers Resend through the existing shared action, unchanged: `resendUserMessage(in:originalMessageId:collapsing:)`, collapsing that row. Everything about Resend comes from failed-turn messages as built: enabled only when the host session is ready and the original user message is in the conversation; the derived message id; text, non-failed attachments (same ids and uploaded state) and the stored reply target copied; the row marked Resent; never automatic.
- The row ends the message's awaiting state like any other error row, so "working…" stops.
- The app does nothing new based on the host's `session-report`. With an older host it simply never receives the report and behaves as today.
- Strings: the English sentence above; Japanese in the string catalog.

This supersedes the note in failed-turn-messages.md that the Interrupted row would be "not an error row, with its own item id". Reusing the failed row needs no new row kind and no second Resend path.

### Release mapping

The plugin part touches the plugin and starts Release Mac and Release OpenClaw host on merge. The app part touches the wire package and the app and starts Release Mac and Release iOS. The PR's base is the failed-turn-messages branch and is retargeted to `main` once PR 788 merges. Merges wait for the owner's go.

## Testing decisions

- **Seams, highest first.**
  1. Plugin: the existing Hub harness with Noise device sessions, over a ledger created on fake stores, with the restart seam from ticket 01 (a new ledger with a new boot id and a new Hub over the same stores), plus the stand-in host's retry store and retry loop. Tests check what each device session receives, what the retry loop runs, log lines and store rows after a reopen.
  2. App: the app model driving a fake host session, as the failed-turn tests do. Tests check the row the conversation shows and the messages the model sends.
- **What a good test checks.** External behaviour: events devices receive, messages OpenClaw is asked to run, rows and sends on the app side. Not the sweep's internals.
- **Plugin cases.**
  1. A recorded restart with a claimed but never-handed message whose transcript is `missing` and whose age is within 10 minutes: after start-up it is in the retry store before the loop's first tick, is run exactly once, and no device gets an error.
  2. Same for a handed message whose follow-up never started.
  1a. F1 replay against the real `createLedger`: earlier boot, `handed` write fails or is late, restart, transcript `found` → `claim` and the sweep do not run the message again (entry owed; Interrupted at session open unless a reply arrived).
  1b. The same setup with transcript `missing` still requeues once.
  1c. Transcript `unreadable`, or an `accepted` entry older than 10 minutes: no auto-run; an Interrupted report is owed.
  3. A handed and started message: after the restart it is not run again and the retry store does not hold it; at session open the sending device, listing `session-report`, gets one `run_failed` with reason `interrupted` and raw message `interrupted by a host restart`; a second session open gets nothing.
  4. Another device, and a second session from a device that did not send it, get nothing.
  5. A session without `session-report` gets no new event, and the owed report stays for the sending device.
  6. A browser peer gets nothing.
  7. The conversation's OpenClaw session is gone: no event, entry settled.
  8. A second restart while an already requeued never-held message is `accepted` or `handed`: not put in the retry store again; reported as Interrupted at session open.
  9. A parked message across a restart: still rerun by the retry loop, never reported.
  10. A follow-up that started after its dispatch returned: not reported.
  11. An earlier entry with no device key: not reported, settled.
  12. Degraded mode: no sweep, no report.
  13. A peer without `failure-reasons` but with `session-report` gets the event without `reason`.
- **App cases.**
  1. A `run_failed` with reason `interrupted` shows an Interrupted row with the sentence, Details and an enabled Resend, and the conversation is no longer awaiting.
  2. Tapping Resend sends exactly one new message through `resendUserMessage`, with the derived id and the original's text, attachments and reply target, and the row collapses to Resent.
  3. Resend is disabled with no session and when the original message is missing.
  4. The app lists `session-report` in its `peer_info`.
  5. With a host whose `peer_info` lacks `session-report`, the conversation behaves as today (no new row; the awaiting window still applies).
- **Windows.** No change; its conformance host still passes unchanged.
- **Prior art.** Plugin ledger, retry and failure-reasons tests; the app's failed-turn tests.
- **Acceptance commands** (from the repo root; `pnpm install --frozen-lockfile --filter @yorozu/relay` first if the Windows core script needs relay dependencies, a setup step and not a product change):

  ```sh
  node --test 'plugins/openclaw-yorozu/test/*.test.ts'
  env -u SDKROOT swift test --package-path packages/YorozuWire --scratch-path .build/wire
  tuist generate --no-open --path apps/ios
  env -u SDKROOT xcodebuild test -workspace apps/ios/Yorozu.xcworkspace -scheme YorozuTests -destination 'platform=macOS' -derivedDataPath .build/xcode-tests -clonedSourcePackagesDirPath .build/xcode-packages -skipPackagePluginValidation -quiet CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=
  env -u SDKROOT xcodebuild build -workspace apps/ios/Yorozu.xcworkspace -scheme YorozuIOS -destination 'platform=macOS' -derivedDataPath .build/xcode-mac -clonedSourcePackagesDirPath .build/xcode-packages -skipPackagePluginValidation -quiet CODE_SIGNING_ALLOWED=NO
  bash apps/windows/ci/core.sh
  ```

## Alternatives considered

- **A new `turn_state` event, or a `resendOf` field.** Withdrawn: the existing `run_failed` plus a reason already gives the app a row with Resend, and the derived Resend id already links a resend to its original.
- **Broadcast the report to every device.** Not taken (A-2): the sending device is the one waiting on the row.
- **Send the report at sweep time.** Impossible and unwanted: the sweep runs before the relay host starts, so no session exists yet.
- **Automatically replay started turns.** Not taken: the agent may already have used tools; only a tap starts a new turn.
- **Report never-held messages too, instead of requeueing.** Not taken (A-9): OpenClaw never held them, so sending them is what the owner expected when ✓✓ appeared.
- **Requeue without a limit.** Not taken: a message that crashes the Gateway would loop forever.
- **Keep bodies in a separate store.** Not taken: the ledger already writes, orders and prunes per id.
- **Report follow-ups that started after their dispatch returned.** Not taken: the host can't tell a finished one from a cut-off one, so it would show false rows.
- **A new Interrupted row kind with its own item id.** Not taken: the failed row with a new reason already has Details, Resend and Resent.
- **Consume a retry attempt for the requeue, or delay it.** Not taken: the message never ran; it is sent as soon as the loop starts.
- **`run_started` at session open (A-8) and the app-side unlisted-message rule.** Deferred, not part of the acceptance checks.

## Risks

| Risk | Mitigation or check |
|---|---|
| OpenClaw's restart recovery resumes a cut-off started run (sync-restart.md, T0 answer 1), so the owner sees an Interrupted row and then a reply | Resend stays a tap, so nothing runs twice by itself. Post-release, Yorozu (the agent) matches `turn interrupted` lines against later replies for the same message. If it happens, a later change can skip the report when a reply was recorded. |
| A `handed` message whose dispatch had already reached OpenClaw before the restart (the 2 s handed-write deadline, A-12) is requeued and runs twice | OpenClaw's durable source-turn check may skip it (T0 answer 2). Post-release check: no message id logs `run started` twice with the same attempt and boot. |
| A crash loop replays a message | Requeue once; the requeued flag survives every later write. Plugin case 8. |
| A device that never reconnects with a capable app never sees its row | The owed report ages out with its entry at 24 h. The awaiting window still ends the row, as today. |
| The report is lost if the session drops as it is sent | Settled on send. Falls back to today's awaiting window. Accepted. |
| Message bodies on disk | Already kept today for parked messages in the retry store. The ledger keeps a body only until the turn starts or settles, at most 24 h. |
| Entries written by ticket 01 have no device key or body | Not requeued and not reported; logged `turn not reported … no device` once, at the first start-up after the upgrade. They behave as today. |
| A false Interrupted row for a finished follow-up | Follow-ups that started after their dispatch returned are never reported. Plugin case 10. |
| The relay contract drifts from this design | Accepted for this PR: editing the contract means regenerating the help-mcp content, which starts a website deploy on merge. This spec is the source for `session-report` and reason `interrupted` until a later docs PR. |
| Start-order change breaks start-up | The sweep only reads the ledger and writes the ledger and retry store; its failures are logged and never stop the account. Rollback: revert; an older plugin ignores the new fields and state. |
| The two-week A-6 window could not be measured | Recorded under Problem. The post-release checks below measure what the sweep does. |
| Every ledger write fails, the message is already in the transcript, then a restart and a resend | `claim` finds no record but finds the message, so it is a settled duplicate: never run again, never reported. Named residual in [COVERAGE.md](../formal/run-ledger/COVERAGE.md). |

Later work, not this PR: a Report liveness property (fair Report, `acked ~> runs > 0 \/ reported`); an incremental transcript scan past the cached rev (the claim path still rescans per message, and the timeout cannot cancel a synchronous read); a behaviour test in place of the `relay.ts` source grep in `keyed-queue.test.ts`.

## Out of scope

- A-8: `run_started` at session open.
- The app-side unlisted-message rule from the earlier snapshot design.
- Any change to the relay, pairing, clocks or timestamps, or the Windows client's capability list.
- Editing the relay contract or regenerating help-mcp content.
- Changing the about-4-minute auto-retry rule or its delays.
- A per-device watermark (A-7).
- Telling devices other than the sender, and an Interrupted row on Windows or in a browser.
- Multi-account hosts (one ledger per process, as in ticket 01).
- Merging and releasing.

## Further notes

- **Assumed (reversible) defaults:**
  - A handed message that never started, including a never-started follow-up, counts as never-held and is requeued (Coder, because the follow-up queue is process memory).
  - Requeue once, with a persisted flag; a second restart reports Interrupted instead.
  - The full body and the sending device key are kept on the ledger entry from claim until started or settled; after that only ids and the device key.
  - Requeued messages are due at once and start at the first retry attempt.
  - The report is settled on send and sent at most once; owed reports expire with their entry at 24 h.
  - Follow-ups that started after their dispatch returned, and entries with no device key or body, are never reported.
  - The Interrupted row is the failed row with reason `interrupted`, item id `error:<messageId>`.
  - The host lists `session-report` too; the app does not depend on it.
  - Wording: English "The host restarted during this reply."; raw message "interrupted by a host restart"; reason `interrupted`. Japanese lives in the string catalog, polished at implementation and assumed until the product owner reviews the PR.
  - The unlisted-message rule and A-8 stay deferred.
  - No contract edit in this PR; no glossary or ADR, since the terms are defined here and the wire additions fall under the existing capability and tolerant-reader ADRs.
- **Post-release measures (Yorozu (the agent)):** within the Gateway logs still retained (about four days today), every `turn interrupted` line matched to a restart; no message id logs `run started` twice with the same attempt and boot; `requeued after restart` lines counted against the `not handed` and `handed not started` counts.
- **No live Gateway data was read for this spec** beyond the ledger line and event count in the brief.

## F1 and the model gate

These requirements come from Yorozu's pstack-verification brief (the formal-skill PRs themselves are a separate handoff and are not opened here).

- **F1 (double run).** A message from an earlier boot that has no `handed` record must not be run again until the host has checked the transcript the way the degraded ledger already does. Without that check, a slow or failed `handed` write plus a lost `delivered` marker can start the same message twice after a Gateway restart. The check lives in the start-up sweep and in `claim`, as in the Solution and the sweep table, together with the F1 replay test against the real `createLedger`.
- **Model gate.** `RunLedger.tla` with the F1 and F2 configs passing is an acceptance check for this PR. F1 is "no second run after restart when the `handed` write was lost". F2 is this restart sweep: a delivered-but-never-run message is no longer lost silently. The model describes the sweep and the transcript check as implemented here. It does not reintroduce the withdrawn `turn_state` / `resendOf` wire fields. The model lives in `docs/formal/run-ledger/` (this PR). F1 (`f1.cfg`, `f1b3.cfg`) must pass. HostClaims covers every no-record claim (HostClaimsLate is folded in). The official F2 gate is `OfficialF2` (`~swept \/ mem.st = "interrupted" \/ NotLostAfterDelivered`); `f2.cfg` and `f2b3.cfg` must pass. Original-strength `NotLostAfterDelivered` still fails in the pre-sweep gap, which the product never observes. `Earlier \/ NotLostAfterDelivered` covers that gap but still fails after the sweep owes Interrupted (turn stays idle, runs stays 0), so OfficialF2 treats an owed Interrupted as recovery. `NotSilentlyLost` is a recovery witness only. A failed accepted write resolves `bounded()` immediately; the slow-store-plus-restart case is the pinned residual (behavioural test in `hub-ledger.test.ts`), not a weakening of OfficialF2. This feature branch does not add `.claude/skills/`.

Decision labels used above (CA-6, CA-7, A-2, A-5, A-6, A-8, A-9, A-12) are the ones already recorded in [sync-restart.md](sync-restart.md). This spec does not change them, except that Yorozu's 2026-11-29 brief supersedes A-9's "no Resend" for handed/started cut-off turns: those rows offer Resend.

## EGM (r1) responses

r1 blockers are closed by folding F1 into the Solution, stories, sweep and tests (this revision). Majors:

- Requeue age and unreadable transcripts: accepted, as in the sweep table (Coder, reversible).
- Story 4 over-promise: reworded as best effort; residual cases stay in Risks.
- A gone OpenClaw session still skips the Interrupted report, but does not block a host-side requeue of a never-held message (CONTEST: requeue is delivery to the agent, not a device report).
- An agent reply for an owed Interrupted message settles the report (accepted).
- Post-release log matching is limited to the Gateway's retained logs (about four days today).
- Follow-ups whose start came after dispatch returned stay unreported (already decided; the host cannot tell a finished follow-up from a cut-off one).
- A-8, the unlisted-message rule, and Interrupted rows on non-sending devices stay out of scope.
