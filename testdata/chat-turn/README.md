# Chat-turn traces

Golden traces of one chat turn as a client sees it: the host's wire events in order, the few things that happen around them (a send, a lost connection, a relaunch, time passing), and the state the user must see at the end. Every client replays the same files and asserts the same end state, so the Swift app (`apps/ios`) and the Tauri core (`apps/windows`) cannot drift. Conventions: [ADR 0034](../../docs/adr/0034-test-conventions-and-fixtures.md). Wire: [docs/ios-relay-contract.md](../../docs/ios-relay-contract.md).

All ids, names and text are synthetic. Never paste a real conversation, relay URL, device id or key here.

## Traces

| File | What it proves |
|---|---|
| `plain-turn-host-stop.json` | Baseline: typing is on while the host says so and off at the reply; the host's `typing false` changes nothing. |
| `tool-turn-done-reply-stop.json` | A complete tool turn; tool calls add no row to the visible transcript, and typing follows the host's typing frames alone. |
| `tool-done-missing-before-reply.json` | A tool left at `running` does not hold typing: it is off at the final reply. |
| `tool-done-and-stop-missing.json` | A 19 s tool stretch keeps typing up only by the host's keepalives; tool `done` and the stop are both lost, and typing is off at the reply and stays off. |
| `tool-events-duplicate-replayed-out-of-order.json` | Duplicate, stale, out-of-order and late `tool` events, injected as decoded events, change nothing visible and never raise typing. |
| `final-reply-typing-stop-dropped.json` | t603: final reply visible, `typing false` dropped; typing is off at the reply and stays off. |
| `final-reply-via-history-catch-up.json` | t603: reply and stop both lost in a gap; typing outlives the 20 s gap, and the `history` page after reconnect shows the reply and clears it. |
| `overlapping-history-fills-earlier-gap.json` | Given a newest page that supplies a missing reply at seq 2, the transcript inserts it between existing rows 1 and 3 and shows the new reply at seq 4. |
| `pending-send-survives-reconnect-history.json` | The user sends before disconnect. A reconnect page contains only the earlier reply. The pending user row stays visible exactly once through the page and the later `delivered`. |
| `trailing-keepalive-after-final-reply.json` | t603: `typing false` dropped, then a trailing `typing true`: it raises typing again, on 29 s after that frame, off at 31 s. |
| `reconnect-mid-turn.json` | A short gap, the reconnect and a `history` page without an answer neither clear nor extend typing; the turn ends normally. |
| `session-reopens-without-host-frames.json` | The session reopens three times within 30 s and no host typing frame arrives: typing is on 29 s after the last frame, off at 31 s. |
| `background-foreground-answer-meanwhile.json` | The answer arrives while the app is in the background; back in the foreground typing is off before the sync, and the page shows the answer. |
| `relaunch-turn-left-running.json` | Relaunch while the turn runs: typing shows with the next keepalive and the turn ends normally. |
| `relaunch-turn-finished-meanwhile.json` | Relaunch after the turn ended unseen: typing is off once the session is open, and still off after the `history` page that shows the answer. |
| `relaunch-answered-cache.json` | Relaunch with the answer cached while a trailing keepalive had typing up: typing starts off and the sync does not raise it. |
| `interim-reply-more-tools-final-reply.json` | An interim reply clears typing; the next tool call does not raise it, the next keepalive does, and the final reply clears it for good. |
| `follow-up-while-turn-runs.json` | A message sent mid-turn runs after the first; each reply clears typing, the second run raises it, both answers show. |
| `late-reply-of-previous-turn.json` | Accepted limit: a late reply of the previous turn, injected as a decoded event, clears the running turn's typing at once; the next keepalive raises it again. |
| `error-ends-turn.json` | `error run_failed` ends typing by itself and shows a failed row; late tool events do not raise typing. |
| `delete-survives-stale-list-and-reply.json` | Local delete emits the erase patch. After confirmation, a stale list answer and a late reply must each leave the chat erased. |
| `rename-archive-round-trip.json` | Rename reaches the host. Archive removes the chat from the active list. Restoring it brings back the confirmed title. |
| `reaction-both-ways.json` | The host receives the user's reaction. Its echo and an agent reaction appear in separate slots on the same reply. |
| `reply-with-attachment.json` | A reply displays its file with the correct id, name, MIME type and byte count. |
| `attachment-missing.json` | A missing file produces a warning on the original message without offering resend. The turn still receives a reply. |

## Typing rule

The product rule every trace follows (owner, 2026-12-07):

- Typing is driven by the host alone. The host's `typing true` and its keepalives (every 8 s while the run lasts) show it. The host's `typing false`, any visible reply for the conversation (live, or brought by a `history` page) and the turn's `error` clear it at once. A later `typing true` raises it again: that is how an interim reply followed by more work looks.
- A `tool` event never raises or holds typing, and a tool call is never a visible row.
- The indicator lapses 30 s after the last host typing frame. A new session, a reconnect, a `history` page and the foreground never re-arm or extend that deadline. Losing the session is not a host frame, so it does not end typing early either.
- On relaunch or foreground with an answered cache (the cached conversation ends with the agent's reply), typing starts off.
- Accepted limit: a reply carries no turn id, so a late reply of another turn clears the indicator at once, like any visible reply; the next keepalive raises it again.

So the checkpoint right after a visible reply always requires typing off. Those checkpoints catch t603: a client that waits for `typing false`, for a tool's `done` or for its own timeout fails there. Keepalives in the traces sit on the host's 8 s grid, counted from the run's first `typing true`.

## Shape

One JSON object per file, with an explicit `version`. A replay fails on any key or `op` it does not know.

| Key | Meaning |
|---|---|
| `version` | `1` or `2`. Bump only with a format change made on purpose. |
| `id` | The file name without `.json`. |
| `title`, `proves` | What the trace is and the behaviour it pins. |
| `bug` | Optional: the owner bug the trace reproduces. |
| `optionalSteps` | Step `op`s a client without that concept may skip (see [Skipping](#skipping)). Empty for most traces. |
| `start` | `clockMs`: the clock at step 0, epoch milliseconds. `convId`: the conversation. `peerInfo`: the host's `peer_info` event of the open session. |
| `steps` | The ordered steps, below. |
| `end` | `state`: the end state, asserted after the last step. `thenAdvanceMs`: the quiet period that follows (see [Invariants](#invariants)). |

**Start state.** The client is paired; its session is open and ready with the host's `start.peerInfo`; the first sync has finished; conversation `start.convId` exists, is empty with no cached item sequence, is open and on screen; the app is in the foreground; the clock reads `start.clockMs`.

**Clock.** One injected clock drives everything the client times: its wall clock and every timer. Only `advance` moves it. A replay never sleeps and never uses real time to pass a trace, so a client whose timers sleep on real time needs a scheduler the replay can drive. After every step, and so before every `expect`, the replay lets the client finish handling what it was given (queued events, tasks, timers that are due): a checkpoint never reads a state that is still settling.

**Ids.** `convId` and `messageId` are lowercase UUIDs, as on the wire. A harness that mints its own conversation or message id may map a trace id to its own, one to one and through the whole trace (events, steps and expectations alike).

**History numbers.** `seq` and `rev` are the host's transcript sequence numbers. Every transcript event takes one, shown or not: a user message, an assistant message (its tool calls and its text share the number), and each tool result, which adds no item. So a turn with one finished tool call reads user 1, tools 2, reply 4, `rev` 4.

### Steps

Each step has an `op`. `wire`, `connect`, `disconnect`, `background`, `foreground` and `relaunch` may carry a `note`, which is for the reader only.

| `op` | Fields | Meaning |
|---|---|---|
| `wire` | `event` | The host's event reaches the client: `{"kind", "data"}`, exactly the envelope of the wire contract. Kinds used: `delivered`, `run_started`, `typing`, `tool`, `reply`, `error`, `conv_list`, `history`. A `conv_list` or `history` event is the host's answer of the sync after `connect`; a client that takes such an answer only after asking gets it against its matching request, and the replay does not assert the request. A step whose `note` starts with `injected decoded event` is a duplicate, stale or late event that the replay hands to the client already decoded: a sealed frame is never accepted twice in one session, so it cannot come from replaying a frame. |
| `send` | `message` | The user sends a message: the `data` of the client's `message` event (`convId`, `messageId`, `text`). The transport accepts it (✓ sent). `delivered` follows as its own `wire` step. |
| `disconnect` | — | The connection is lost; the client has no session. The host's events are not queued meanwhile. |
| `connect` | `peerInfo` | A new session is open and ready: the host's `peer_info` event has arrived. The client's own sync requests follow; their answers are the next `wire` steps. |
| `background` | — | The app leaves the foreground. It says nothing about the connection: a `disconnect` step follows when the session ends. |
| `foreground` | — | The app is in the foreground again, the conversation on screen. |
| `relaunch` | — | The app's process ends and starts again: a new model over the same persisted data, so everything in memory is gone and everything the client persists is kept. There is no session until `connect`. The conversation is opened and on screen again. |
| `advance` | `ms` | The clock moves forward by `ms`; every timer due by then fires. |
| `expect` | `invariant`, `state`, `why` | A checkpoint: `state` holds here. |

### State

What the user sees in the conversation. A checkpoint lists only the keys it asserts; `end.state` lists all three in v1 and also lists `conversations` in v2.

| Key | Meaning |
|---|---|
| `typing` | The typing indicator of the conversation is visible. |
| `stalled` | The banner saying the agent has not responded is visible. |
| `transcript` | The visible rows, complete and in order. `{"kind": "user" \| "agent", "id", "text"}`: a message with that id and text. `{"kind": "error", "messageId"}`: the failed row of the user message `messageId`; its text is the client's own and not asserted. A tool call is never a visible row, so a transcript never lists one. The replay compares the rows the client really shows; it does not filter tool rows out in a test adapter. |

### Version 2

V2 adds host `conv_update`, host `reaction`, and optional wire-format `attachments` on `reply` and `send.message`. A send with files starts after upload. The host can return `error` with code `attachment_missing` if it no longer holds one of those files.

Four local actions target `start.convId`. Each replay checks the emitted wire payload before applying the next host event.

| Operation | Additional fields | Outbound event |
|---|---|---|
| `rename` | `title` | `conv_patch` with the new title |
| `archive` | `archived` (boolean) | `conv_patch` with the archive flag |
| `delete` | none | `conv_patch` with `deleted: true` |
| `react` | `messageId`, `emoji` | `reaction` for that message and emoji, with `remove: true` when toggling off |

`conversations` gives the complete conversation state in ascending id order. Each entry requires `id`, `title` (the assigned title, empty if unset), `archived` and `deleted`. A confirmed deletion removes the chat from the list and emits the client’s erase notification. Its entry has `archived: false` and `deleted: true`.

Every transcript row also requires `reactions` (an object with optional `user` and `agent` emoji) and `attachments` (an ordered array of objects with `id`, `name`, `mime` and integer `size`). Empty objects and arrays assert absence. Error rows also require `errorCode` and `offersResend`. A closed conversation has no visible rows, typing indicator or stall banner.

Windows has no local archive control or archived list. Its rename/archive replay reports the optional `archive` action and archived metadata as skipped. It still checks the outgoing rename, closure and removal from the active list on the host archive, and the restored listing. [Issue 860](https://github.com/izyuumi/yorozu/issues/860)

Both clients check the local delete patch and confirmed removal before applying stale traffic. A repeated erase confirmation separates the stale-list and late-reply probes. Both clients report the known resurrection when it occurs, and the fixture requires deletion at both checkpoints. [Issue 912](https://github.com/izyuumi/yorozu/issues/912)

The Windows negative controls replay in-memory copies with an ineffective erase, an ineffective archive, a changed reaction, missing reply attachments, and a changed error code. Each must fail its state assertion.

The PR9 simulator reader currently accepts v1. The Swift model and Windows core replays read both versions.

### Invariants

- `end.state` and the quiet period after it are invariants in every trace: every client asserts them.
- The quiet period: after the last step the replay advances the clock by `thenAdvanceMs` (15 minutes) with no other step. `end.state` must hold at every timer firing on the way, not only at the two ends: the replay moves from one due timer to the next, lets the client finish handling each, asserts the state each time, and asserts it once more at the end. A stall banner that appears and clears in between fails. This is how a trace says that no typing or stall hold is left without naming a client's timer.
- An `expect` step with `"invariant": true` follows from the wire contract and the [typing rule](#typing-rule) and holds for every client.
- An `expect` step with `"invariant": false` is a state the product accepts but does not require. No trace has one today. The accepted limit in `late-reply-of-previous-turn.json` is not such a state: a visible reply, even of another turn, clears typing at once and the next keepalive raises it again, and both checkpoints are invariants. A client asserts an `"invariant": false` state or names it in an explicit skip list in its replay, with the reason.

### Skipping

A replay supports every `op`, with one exception: an `op` listed in the trace's `optionalSteps` may be skipped by a client that has no such concept (a desktop client and `background`). The replay names the skipped `op`s in its own code and reports each skip; it never skips a step silently and never skips an `op` the trace does not list. The invariants hold with those steps skipped.

## Rules

- Both clients replay these files as they are. Neither keeps a copy, a subset or a translation.
- A test run never writes here. A tool rewrites the traces only for a format change made on purpose, behind `UPDATE_FIXTURES=1`, with both replays changed in the same pull request. An expectation changes only by hand, with the owner decision that changed it.
- A new turn bug never rewrites an existing trace: it gets its own trace that fails first ([ADR 0034](../../docs/adr/0034-test-conventions-and-fixtures.md)).
