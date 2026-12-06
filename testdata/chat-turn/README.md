# Chat-turn traces

Golden traces of one chat turn as a client sees it: the host's wire events in order, the few things that happen around them (a send, a lost connection, a relaunch, time passing), and the state the user must see at the end. Every client replays the same files and asserts the same end state, so the Swift app (`apps/ios`) and the Tauri core (`apps/windows`) cannot drift. Conventions: [ADR 0034](../../docs/adr/0034-test-conventions-and-fixtures.md). Wire: [docs/ios-relay-contract.md](../../docs/ios-relay-contract.md).

All ids, names and text are synthetic. Never paste a real conversation, relay URL, device id or key here.

## Traces

| File | What it proves |
|---|---|
| `plain-turn-host-stop.json` | Baseline: typing is on while the run lasts and off after the host's `typing false`. |
| `tool-turn-done-reply-stop.json` | A complete tool turn; tool calls add no row to the visible transcript. |
| `tool-done-missing-before-reply.json` | A tool left at `running` does not hold typing after the final reply and the stop. |
| `tool-done-and-stop-missing.json` | Tool `done` and the stop both lost: typing still ends 31 s after the reply. |
| `tool-events-duplicate-replayed-out-of-order.json` | Duplicate, replayed, out-of-order and late `tool` events change nothing visible and never raise typing again. |
| `final-reply-typing-stop-dropped.json` | t603: final reply visible, `typing false` dropped; typing is off 31 s later and stays off. |
| `final-reply-via-history-catch-up.json` | t603: reply and stop both lost in a gap; the `history` page after reconnect shows the reply and ends typing. |
| `trailing-keepalive-after-final-reply.json` | t603: `typing false` dropped, then a late `typing true`; typing is off 31 s later. |
| `reconnect-mid-turn.json` | A short gap does not end the turn; it ends normally after the reconnect. |
| `background-foreground-answer-meanwhile.json` | The answer arrives while the app is in the background; the foreground sync shows it, typing off. |
| `relaunch-turn-left-running.json` | Relaunch while the turn runs: typing returns with the next keepalive and the turn ends normally. |
| `relaunch-turn-finished-meanwhile.json` | Relaunch after the turn ended unseen: the `history` page shows the answer, typing never comes up. |
| `interim-reply-more-tools-final-reply.json` | A reply does not end the turn while the host keeps typing; the stop after the final reply does. |
| `follow-up-while-turn-runs.json` | A message sent mid-turn runs after the first; both answers show, typing off. |
| `error-ends-turn.json` | `error run_failed` ends typing by itself and shows a failed row; late tool events do not raise typing. |

## Shape

One JSON object per file, `version` 1. A replay fails on any key or `op` it does not know.

| Key | Meaning |
|---|---|
| `version` | `1`. Bump only with a format change made on purpose. |
| `id` | The file name without `.json`. |
| `title`, `proves` | What the trace is and the behaviour it pins. |
| `bug` | Optional: the owner bug the trace reproduces. |
| `optionalSteps` | Step `op`s a client without that concept may skip (see [Skipping](#skipping)). Empty for most traces. |
| `start` | `clockMs`: the clock at step 0, epoch milliseconds. `convId`: the conversation. `peerInfo`: the host's `peer_info` event of the open session. |
| `steps` | The ordered steps, below. |
| `end` | `state`: the end state, asserted after the last step. `thenAdvanceMs`: then advance the clock by this much with no other step and assert `state` again, unchanged. |

**Start state.** The client is paired; its session is open and ready with the host's `start.peerInfo`; the first sync has finished; conversation `start.convId` exists, is empty, is open and on screen; the app is in the foreground; the clock reads `start.clockMs`.

**Clock.** One injected clock drives everything the client times: its wall clock and every timer. Only `advance` moves it. A replay never sleeps and never uses real time to pass a trace.

**Ids.** `convId` and `messageId` are lowercase UUIDs, as on the wire. A harness that mints its own conversation or message id may map a trace id to its own, one to one and through the whole trace (events, steps and expectations alike).

### Steps

Each step has an `op`. `wire`, `connect`, `disconnect`, `background`, `foreground` and `relaunch` may carry a `note`, which is for the reader only.

| `op` | Fields | Meaning |
|---|---|---|
| `wire` | `event` | The host's event reaches the client: `{"kind", "data"}`, exactly the envelope of the wire contract. Kinds used: `delivered`, `run_started`, `typing`, `tool`, `reply`, `error`, `conv_list`, `history`. A `conv_list` or `history` event is the host's answer of the sync after `connect`; a client that takes such an answer only after asking gets it once it has asked, and the replay does not assert the request. |
| `send` | `message` | The user sends a message: the `data` of the client's `message` event (`convId`, `messageId`, `text`). The transport accepts it (✓ sent). `delivered` follows as its own `wire` step. |
| `disconnect` | — | The connection is lost; the client has no session. The host's events are not queued meanwhile. |
| `connect` | `peerInfo` | A new session is open and ready: the host's `peer_info` event has arrived. The client's own sync requests follow; their answers are the next `wire` steps. |
| `background` | — | The app leaves the foreground. It says nothing about the connection: a `disconnect` step follows when the session ends. |
| `foreground` | — | The app is in the foreground again, the conversation on screen. |
| `relaunch` | — | The app's process ends and starts again: everything in memory is gone, everything the client persists is kept. There is no session until `connect`. The conversation is open and on screen again. |
| `advance` | `ms` | The clock moves forward by `ms`; every timer due by then fires. |
| `expect` | `invariant`, `state`, `why` | A checkpoint: `state` holds here. |

### State

What the user sees in the conversation. A checkpoint lists only the keys it asserts; `end.state` lists all three.

| Key | Meaning |
|---|---|
| `typing` | The typing indicator of the conversation is visible. |
| `stalled` | The banner saying the agent has not responded is visible. |
| `transcript` | The visible rows, complete and in order. `{"kind": "user" \| "agent", "id", "text"}`: a message with that id and text. `{"kind": "error", "messageId"}`: the failed row of the user message `messageId`; its text is the client's own and not asserted. A tool call is never a visible row, so a transcript never lists one. |

### Invariants

- `end.state` and the quiet period after it (`thenAdvanceMs`) are invariants in every trace: every client asserts them. The quiet period is how a trace says that no typing or stall hold is left: 15 minutes later nothing has changed.
- An `expect` step with `"invariant": true` follows from the wire contract and holds for every client.
- An `expect` step with `"invariant": false` describes what clients do today where the contract leaves room. A client asserts it or names it in an explicit skip list in its replay, with the reason.

### Skipping

A replay supports every `op`, with one exception: an `op` listed in the trace's `optionalSteps` may be skipped by a client that has no such concept (a desktop client and `background`). The replay names the skipped `op`s in its own code and reports each skip; it never skips a step silently and never skips an `op` the trace does not list. The invariants hold with those steps skipped.

## Rules

- Both clients replay these files as they are. Neither keeps a copy, a subset or a translation.
- A test run never writes here. Rewrite a trace only when its format or the intended behaviour changes on purpose, behind `UPDATE_FIXTURES=1` if a tool does it, and change both replays in the same pull request.
- A new turn bug gets a new trace that fails first ([ADR 0034](../../docs/adr/0034-test-conventions-and-fixtures.md)).
