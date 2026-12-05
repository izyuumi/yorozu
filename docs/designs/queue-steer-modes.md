# Queue and Steer: two follow-up modes

- **Status:** draft
- **Brief:** handoff `20261206-0051-yorozu-queue-steer-modes.md` (2026-12-06).
- **Builds on:** the durable run ledger ([sync-restart.md](sync-restart.md)), its restart sweep ([restart-interrupted-turns.md](restart-interrupted-turns.md)), the `error` event and its reasons ([failed-turn-messages.md](failed-turn-messages.md)), and the YOR-19 host fix for reply anchoring in history, which merges first or is stacked under this work.
- **Roles:** the *owner* uses the app. *Yorozu* is the product, or "Yorozu (the agent)" for the agent that holds its delegated decisions and wrote the brief and the spec. *Coder* wrote this document from that spec, runs the spikes and builds the PRs. *The product owner* reviews each PR and its wording.
- **Code references:** Yorozu paths are checked against `main` at `bc262e0f`. Plugin files are under `plugins/openclaw-yorozu/src`, app files under `apps/ios/Sources`. OpenClaw paths are under its `src` folder unless they start with `docs/` or `packages/`, and refer to OpenClaw 2026.12.1 (`6da6f8bf7de`).

## Problem

The owner, 2026-12-06 00:38 JST: "there should be two types of queue: one where it's actually a queue and waits for the agent's response, and the other is like a steering mode. And I believe OpenClaw supports them both, so make sure that it's implemented fully. Currently, it's pretty unstable."

Today a message sent while the agent is working always steers, because that is OpenClaw's default and nothing in Yorozu chooses otherwise. The app cannot pick a mode. It does not show which one happened. It cannot stop a run or take a waiting message back.

Vocabulary. The app code already uses "queued" for something else: `SendStatus.queued` (`Client/Store.swift:177-182`) means "not yet sent to the host". In this document:

| Term | Meaning |
|---|---|
| Steer | The user-facing mode "Steer now". The message changes what the agent is doing, in the same run. |
| Queue | The user-facing mode "Send after". The message waits for the current run to finish, then gets its own turn and its own answer. |
| waiting | The state of a message sent in Queue mode that the host holds behind a run. |
| `queued` | In code, the old meaning only: a user bubble not yet sent to the host. |
| deferred | A message OpenClaw attached to an active run, by steering it or by queueing it behind it. |
| run owner | The message whose own run is live in a conversation. |

### What OpenClaw supports

- OpenClaw has four queue modes (`packages/gateway-protocol/src/schema/logs-chat.ts:393`; config enum `config/zod-schema.messages.ts:34-39`). Yorozu exposes two of them. The other two, `collect` and `interrupt`, are not exposed (D1).
- `steer` injects the message into the active run at the next safe boundary, also during tool use. A running tool is never cancelled. Each steered input gets its own delivered answer, in order. If the runtime cannot take it, the message stays queued in its original order and runs after the run, as a follow-up (`docs/concepts/queue.md:45-52`, `docs/concepts/queue-steering.md`).
- `followup` never steers. One queued turn per message, first in first out, after the active run ends.
- The default is `steer` when nothing is configured (`auto-reply/reply/queue/settings.ts:10-19`).
- Precedence, highest first:
  1. A one-turn override, `opts.queueModeOverride` (`auto-reply/reply/get-reply.types.ts:139-140`, read at `get-reply-run-context.ts:122`). The `/steer <msg>` command sets it, only when an active steerable run exists (`commands-steer.ts:29-33`). The `/followup <msg>` command sets it too, and also sets `disableCollectBatching` (`commands-followup.ts:6-31`, `agent-runner-run.ts:144-147`).
  2. An inline `/queue <mode> …` directive in the message text (`auto-reply/reply/queue/directive.ts:13-60`). A directive-only message persists to the session.
  3. Per-session persisted settings: `sessionEntry.queueMode`, `queueDebounceMs`, `queueCap`, `queueDrop` (`config/sessions/types.ts:545-548`).
  4. Config `messages.queue` (`config/zod-schema.messages.ts:42-52`).
  5. Built-ins: debounce 500 ms, cap 20, drop `summarize` (`auto-reply/reply/queue/state.ts:26-28`). `summarize` merges the oldest overflow into one combined turn (`docs/concepts/queue.md:104`).
- The owner's Gateway config has no `messages.queue` key (checked by key only), so it runs the built-ins: mode `steer`, cap 20, drop `summarize`, debounce 500 ms.
- Admission of a message that arrives during a run: steering is tried first when the mode is `steer` (`get-reply-run-admission.ts:495-505`, `agent-runner-run.ts:268-294`, `agent-runner-steer-adoption.ts:105+`). It falls back to a follow-up, recorded as `{status:"accepted", mode:"followup", reason:"steering-unavailable"}` (`reply-operation-run-state.ts:71-100`, `agent-runner-steer-adoption.ts:162-202`), for five reasons: admission-changed (`:215`), execution-settings-changed (`:217`), reply-owner-ended (`:229`), injection_unavailable (`:237`), independent-request (`:252`). Otherwise the message is enqueued, a drain is scheduled for when the active operation clears, and a fresh typing controller runs until the queued turn starts (`agent-runner-run.ts:296-385`).
- What the plugin sees: `result.dispatchResult.deferredToActiveRun` is `"steer"` or `"followup"` (`channels/turn/dispatch-result.ts:12`, `dispatch-from-config.types.ts:33`, set at `dispatch-from-config.finalize.ts:623`). Absent means the message ran as its own turn.
- Queued follow-ups run later through `createFollowupRunner` (`followup-runner.ts:133+`). They keep the source's run observers (`onAgentRunStart`, `onPreparedAgentRunStart`, `onAgentRunTerminalOutcome`, `onModelSelected`: `queue/followup-run-payload.types.ts:107-117`), tool-lifecycle callbacks (`followup-turn-execution.ts:251-260`) and typing (`followup-runner.ts:119-131`). Their replies leave through the channel's outbound adapter via `routeReply` (`followup-runner.ts:627`), not through the original dispatcher.
- Cancelling a queued input: aborting the `abortSignal` the message was dispatched with makes `isFollowupRunAborted` true (`queue/types.ts:57-69`). Enqueue then refuses it (`queue/enqueue.ts:78`) and the drain consumes it (`queue/drain.ts:257-266`). `GetReplyOptions.abortSignal` is public (`get-reply-options.types.ts:216-217`). The `/stop` fast-abort outcome reports `aborted` and `queuedCancelled` (`reply/abort.types.ts:18-28`).
- What a plugin cannot do: a channel plugin passes `replyOptions` typed `Omit<GetReplyOptions, ...>` (`channels/turn/types.ts:315`). `queueModeOverride` is on `InternalGetReplyOptions` (`get-reply.types.ts:140`), not on the public type. There is no typed per-message mode field for plugins today. The supported route is the `/followup <msg>` and `/steer <msg>` text commands.
- The Gateway WebSocket API also carries modes (`chat.send` with `queueMode`, `logs-chat.ts:458-459`; pending inputs in `ChatPendingInputsPage`, `logs-chat.ts:81-118`). Yorozu does not use it. The plugin runs in-process through the SDK (`conversation.ts:288-300`).

### What Yorozu does today

App (iPhone, iPad and Mac share one source tree; Windows is a separate Tauri app):

- The composer is the same whether a run is active or not. There is one send path, `model.send(...)` (`YorozuIOS/Chat.swift:233-248`). `Composer` (`YorozuIOS/Chat.swift:774`) has attach, text, mic and one send button in its row (`:875-947`). There is no mode choice, no stop control and no view of waiting messages. The typing row is the only sign of a run (`YorozuIOS/Chat.swift:44-68`). The only `/stop` the app sends is the sign-in cancel (`Client/AppModel.swift:418-422`, `:429`).
- Wire out: `Message {convId, messageId, text, attachments?, replyTo?}` (`envelope.ts:46`; `packages/YorozuWire/Sources/YorozuWire/WireEvent.swift:126`). No mode, no cancel event.
- A user bubble climbs `.queued` → `.sending` → `.sent` → `.delivered` (host `delivered`) → `.read` (host `run_started`) (`Client/Store.swift:177-185`; `Client/AppModel.swift:937-964`, `:978-989`; `YorozuIOS/Chat.swift:455-459`). "Delete" exists only for `.queued` (`YorozuIOS/Chat.swift:569-574`, `Client/AppModel.swift:1241-1249`).
- Typing: host `typing` events and `run_started` set a per-conversation flag (`Client/AppModel.swift:983-992`, `:1520-1534`). The flag expires after 30 s without a keepalive (`:121`, `:1536-1553`). The host keepalive is 8 s (`conversation.ts:34`).
- Reconnect: unacked user items are sent again on session open (`Client/AppModel.swift:801-807`, `:937-945`). History catch-up asks `after = newestSeq` (`:985`, `:1110-1112`, `:1211`). Typing is held for the offline window (`:767-771`).

Plugin:

- Every message goes through `handleMessage` (`conversation.ts:150-400`), which calls `runChannelInboundEvent` once per message with `dispatchReplyFromConfig` (`:288-359`). No mode is passed. The `replyOptions` at `:344-356` carry only callbacks. So the mode is OpenClaw's default, `steer`, for everything.
- `delivered` is broadcast for every message on receipt (`hub.ts:326-337`). `run_started` is sent only from `onRunStart`, typing start or a delivered reply (`conversation.ts:204-208`, `:218-222`, `:270-278`, `:314`). A steered message triggers none of them.
- After the dispatch returns, the plugin reads `deferredToActiveRun` only to set `queued` and log it (`conversation.ts:361-363`; `ledger.ts:321-325`). Nothing is sent to the app.
- Cleanup at dispatch return assumes one message equals one run (`conversation.ts:370-399`): typing off (`:372`), `activityTurn(… "gone" | "done")` (`:375`), `ledger.turnEnded` (`:394`, `ledger.ts:326-328`).
- Replies of queued turns, and message-tool sends, go through the outbound adapter (`channel.ts:252-308`) into `sendConversationText`, `sendConversationMedia` and `sendConversationPayload` (`conversation.ts:518-639`), which key history cards by `runningTurns.get(convId)` (`:524`, `:571`, `:629`).
- Hermes-routed conversations use a separate per-conversation serial queue (`hermes-turn.ts:62`, `:100-107`, `:705-708`) and know nothing about modes.
- History: user rows come from the transcript, one turn per external user message (`history.ts:572`, `:589`). Reply anchoring is YOR-19's subject (`history.ts:250`).

### Why it is unstable

Evidence grades: **V** = verified in code and in a log line. **C** = read from code, not yet reproduced; Coder writes a failing test first. **Y** = YOR-19, fixed elsewhere.

| # | Cause | Evidence | Grade |
|---|---|---|---|
| 1 | The mode is invisible and fixed. The app cannot choose, the plugin passes none, and the host has no `messages.queue`, so every mid-run message steers. A user who wants "wait for the answer" cannot get it. A user who wants to steer cannot tell that it happened. | `conversation.ts:288-359`; `YorozuIOS/Chat.swift:233-248`, `:875-947`; the owner's Gateway config has no `messages.queue`; OpenClaw `auto-reply/reply/queue/settings.ts:14-19` | V |
| 2 | A mid-run message gets no feedback beyond "Delivered". For a steered message the host sends `delivered` only: no `run_started`, no state, no reply addressed to it. The bubble never reaches "Read". | The Gateway log, 2026-12-05: a run started at 01:42:13 JST; at 01:42:19 JST a second message logged `dispatch returned … deferred steer started false`; that message never logged `run started`; the run ended at 01:43:16 JST. `hub.ts:333`; `conversation.ts:204-208`, `:270-278` | V |
| 3 | Steer falls back to a queue silently. OpenClaw has five fallback reasons. The plugin gets `deferredToActiveRun: "followup"` and only logs it. The user believes they steered; the message waits unseen. | OpenClaw `agent-runner-steer-adoption.ts:162-253`, `dispatch-from-config.finalize.ts:623`; `conversation.ts:361-363` | C (the path is certain; no live fallback in the log window) |
| 4 | Per-handler cleanup ends shared state early. When a deferred message's dispatch returns: `typing: false` is sent if that handler's typing started (the queued path starts one on purpose, OpenClaw `agent-runner-run.ts:374-383`). The legacy Live Activity job for the conversation is removed by `gone` (`liveactivity.ts:98-99`, `activitywatch.ts:472-473`; the seeded lifetime is guarded by `liveTurn`, `activitywatch.ts:461-468`). The ledger marks a steered message `settled` (`ledger.ts:326-328`), while a queued one stays `handed` (`ledger.ts:327`) and is judged by the restart sweep (`ledger.ts:243-257`, `:272-298`), which can report "interrupted by a host restart" for a message OpenClaw still holds durably (OpenClaw `docs/concepts/queue.md:58-64`). | `conversation.ts:370-399`; `ledger.ts` | C |
| 5 | `runningTurns` can go stale. A queued follow-up fires `onRunStart` after its dispatch already returned and deleted its entry. `onRunStart` sets the entry again (`conversation.ts:270-278`), but the delete at `:371` has already run, so the entry outlives its turn. It then misroutes later message-tool deliveries and makes `/login` answer "busy" (`conversation.ts:173`, `:283`, `:524`, `:571`, `:629`). | The code order of `conversation.ts:270-278` against `:371`. The `afterReturn` ledger path (`ledger.ts:315-320`) exists because this happens. | C |
| 6 | History anchoring after a steer. Replies land under the first user message, and a phone with a newer cursor never fetches them again. Same family, same fix surface. | `history.ts:250`, `:572`, `:589`; `Client/AppModel.swift:985`, `:1111`, `:1211`; handoff `20261206-0036` | Y |
| 7 | Nothing replays input state after a connection flap. The relay socket closed with code 1006 eleven times between 2026-12-05 00:56 and 2026-12-06 00:12 JST (00:56, 00:59, 05:35, 07:41, 08:54, 11:19, 13:35, 15:51, 18:56 and 20:33 on 12-05; 00:12 on 12-06). Typing, and any "waiting" or "steered" state, would ride live events only. | The Gateway logs, 2026-12-05 and 2026-12-06 | V |
| 8 | No Stop control. The only abort the app can send is the sign-in `/stop`. A user who queued or steered the wrong thing can only wait. | A search of `apps/ios/Sources` finds `/stop` only at `Client/AppModel.swift:418-422` and `:429` | V |
| 9 | Queue overflow is silent. The default cap is 20 with `summarize`, which folds the oldest messages into one turn. The app would show N bubbles and get one answer. | OpenClaw `auto-reply/reply/queue/state.ts:26-28`, `docs/concepts/queue.md:104` | C |

The three "yorozu stopped/started" pairs in the Gateway log at 2026-12-06 00:33-00:37 JST belong to the post-quantum plugin install, not to this analysis.

## Solution

- **Two modes, named for the user.** Steer ("Steer now") maps to OpenClaw `steer`. Queue ("Send after") maps to OpenClaw `followup`.
- **Plain Send steers.** While the agent is working, Send steers. Long-press on the send button (iOS), or Option+Return (Mac and iPad keyboards), queues. A per-device Settings row flips the default (owner, 2026-12-06 00:53 JST).
- **The host tells the app what happened to each message.** A new `input_state` event says waiting, steered, started, cancelled or dropped. A steer that fell back to the queue says so.
- **Waiting messages sit in a tray above the composer**, not in the transcript. Each can be edited or cancelled.
- **Stop exists.** It aborts the active run and withdraws every waiting message.
- **State survives a reconnect.** The host keeps mode and state in the run ledger and replays every non-terminal input on session open and after history.
- **A deferred message no longer ends shared state.** Typing, the Live Activity and the ledger entry of the running turn belong to the run owner only.
- **Old apps and old hosts behave as today.** Everything new is behind the capability `input-modes-1`. The protocol version stays 3. The relay and the cryptography are untouched.

## User stories

1. As the owner, when I send a message while the agent is working, I want it to steer the current task by default, so that nothing changes from what my phone does today.
2. As the owner, I want to long-press Send (iOS) or press Option+Return (Mac, iPad keyboard) to queue a message instead, so that it waits for the finished answer and then gets its own.
3. As the owner, I want a Settings row on each device that flips the default between Steer and Queue, so that each device sends the way I use it.
4. As the owner, I want a steered bubble to say "Steering…" and then "Steered into the current task", so that I can tell the agent took it.
5. As the owner, when a steer could not be applied, I want the message moved to the tray with "Couldn't steer right now, so it's queued", so that I am not left believing I steered.
6. As the owner, I want waiting messages in a tray above the composer, oldest first, with their position ("Waiting, 1st of 2"), so that I can see what is still to come.
7. As the owner, I want to cancel one waiting message without disturbing the running task or the order of the others.
8. As the owner, I want to edit a waiting message: its text and attachments come back into the composer, and sending it again puts it at the tail of the queue.
9. As the owner, I want a Stop button while a run is active, so that I can end the run and withdraw everything waiting. Withdrawn messages show "Cancelled" with "Send again".
10. As the owner, when I cancel too late, I want the app to say "Already started" and keep the message, so that the screen matches what the agent is doing.
11. As the owner, after a connection drop, a background or a force-quit, I want the tray and the steer captions rebuilt from the host, so that what I see is the truth.
12. As the owner, when the host restarts while a message is waiting and OpenClaw still holds it, I want no "interrupted by a host restart" row for it and no second run.
13. As the owner, I want at most 10 waiting messages per conversation, with the app saying so when the limit is reached, so that OpenClaw never merges several of my messages into one turn.
14. As the owner, I want the typing indicator to stay on while the conversation has a live run, even when a later message's handler has finished.
15. As the owner, I want a queued message's reply, and anything the agent sends with the message tool during that turn, to appear at the bottom in order on every device, also on one that was offline.
16. As the owner in a Hermes-routed conversation, I want messages held by its serial queue shown in the same tray, so that the app looks the same there.
17. As the owner using an older app with a newer host, or a newer app with an older host, I want everything to behave as today, so that either side is safe to ship first.
18. As the owner on Windows, I want the same chip, Send menu, Stop and tray, in the Mac look, once the Tauri parity work has landed.

## Design

### Wire

Additive. The protocol version stays 3. The relay does not change. The post-quantum handshake is untouched. All new events ride the existing encrypted session.

- **Capability `input-modes-1`.** Added to `PEER_INFO` (`envelope.ts:40`) and to the Swift and Rust peer info. Hosts advertise it. An app sends the new fields and events only to a host that advertises it. A host sends the new events only to a device whose `peer_info` lists it, gated per device in `hub.ts` the way `auth_health` is (`hub.ts:305-306`).
- **`message.mode?: "steer" | "queue"`** (app to host). The host's validator ignores unknown fields (`envelope.ts:183`), so an old host steers by its default. A missing mode on a new host means today's behaviour, OpenClaw's default (D4).
- **`input_state`** (host to app): `{convId, messageId, mode, state, position?, reason?}`.

  | `state` | Meaning |
  |---|---|
  | `waiting` | Held behind a run. `position` is 1-based. `reason` is `steering-unavailable` when a steer fell back to the queue. |
  | `steered` | Accepted into the live run. |
  | `started` | Its own turn began. Sent next to the existing `run_started`. |
  | `cancelled` | Withdrawn by the user, alone or by Stop. |
  | `dropped` | Not run. `reason` is `queue-full`, `restart` or `refused`. |

  Failures keep using the existing `error` event.
- **`input_cancel`** (app to host): `{convId, messageId?}`. With `messageId` it withdraws that waiting message. Without it, it is Stop: abort the active run and withdraw every waiting message, mirroring `/stop` (OpenClaw `reply/abort.types.ts:18-28`). The answer is the truth, as `input_state`: `cancelled`, or `started` or `steered` when the cancel came too late.
- **Limit.** At most 10 waiting messages per conversation. The app enforces it and the host refuses the eleventh with `dropped` and reason `queue-full`. This stays under OpenClaw's cap of 20, so `summarize` never merges. OpenClaw's cap and drop settings are not changed (D5).
- Apps ignore `input_state` values they do not know.

### Host mapping

- Steer → OpenClaw `steer`. Queue → OpenClaw `followup`, never a coalescing mode (D2).
- Mechanism, in this order, decided by spike S1:
  1. A public typed per-message override, if the pinned SDK exposes one. Today it does not.
  2. `/followup` and `/steer` command routing through `commandBody`, keeping `bodyForAgent` and the transcript text bare. Yorozu already sets `access.commands.authorized: true` and a `commandBody` (`conversation.ts:257`, `:263`). The command handler rewrites the body to the bare message and returns the override.
  3. Never the persisted per-session `/queue` directive: it races and leaves hidden state.
- Cancel handle: every dispatch gets its own `AbortController`, passed as `replyOptions.abortSignal` and kept in a per-message map until the message's turn ends. Cancelling a waiting message aborts only its controller (S2 proves the active run keeps going). Stop uses OpenClaw's stop path, not a transcript row (S3).
- Hermes-routed conversations ignore the mode. The host answers `input_state` `waiting` while its serial queue holds the message, and the app shows the same tray (D10).
- The Gateway WebSocket API is not used (D13).

### `inputs.ts` state machine

A new module, `plugins/openclaw-yorozu/src/inputs.ts`, owns one state machine per conversation. It is the single source for `input_state`, typing, activity and ledger decisions. `conversation.ts` calls it and does not grow.

| From | Trigger | To | `input_state` sent |
|---|---|---|---|
| (none) | Host claims the message | accepted | none (`delivered`, as today) |
| accepted | Dispatch returns with no deferral, or its own run starts | started | `started`, next to `run_started` |
| accepted | Dispatch returns `deferredToActiveRun: "steer"` | steered | `steered` |
| accepted | Dispatch returns `deferredToActiveRun: "followup"`, mode queue | waiting | `waiting` with `position` |
| accepted | Dispatch returns `deferredToActiveRun: "followup"`, mode steer or absent | waiting | `waiting` with `position` and reason `steering-unavailable` |
| accepted | The conversation already holds 10 waiting messages | terminal | `dropped`, reason `queue-full` |
| waiting | Its own run starts (`onAgentRunStart` after the dispatch returned) | started | `started`, next to `run_started` |
| waiting | `input_cancel` for it, or Stop | terminal | `cancelled` |
| waiting | A message ahead of it leaves the queue | waiting | `waiting` with the new `position` |
| waiting | The restart sweep finds OpenClaw no longer holds it | terminal | `dropped`, reason `restart` |
| steered | The run it was steered into ends | terminal | none |
| started | Its run's terminal outcome | terminal | none (replies and `error` as today) |
| steered or started | `input_cancel` for it | unchanged | `steered` or `started` again (too late) |

Whether `steered` can be split into "accepted" and "injected" depends on S5.

### Lifecycle rules

- `typing: false` and the activity changes `done`, `gone` and `settled` come from the conversation's run owner only, never from a deferred message's handler.
- `runningTurns` becomes per message. An entry is cleared by its run's terminal outcome observer (`onAgentRunTerminalOutcome`, OpenClaw `queue/followup-run-payload.types.ts:110`), not by the dispatch returning.
- A deferred message does not settle the ledger entry of the running turn, and does not settle its own while it is waiting.
- The typing indicator means "this conversation has a live run", not "this handler has a live run".

### Ledger and formal model

- `RunRecord` gains `mode` and `state`. Older records without them still load and behave as today.
- A steered record settles when the run it joined ends. A waiting record stays open until its own turn ends or it is cancelled or dropped.
- The restart sweep reads `state`. A waiting message that OpenClaw still holds is neither run again nor reported "interrupted by a host restart". How the sweep learns that OpenClaw still holds it comes from S4, and is the open point named in Risks.
- The formal model in `docs/formal/run-ledger` changes in the same PR as the ledger. The "formal" CI job (`.github/workflows/formal.yml`) must pass with model and code in sync. No existing invariant is weakened.

### Replay

- On session open the host sends `input_state` again for every non-terminal input, next to the session report (`hub.ts:308-320`), to devices that list `input-modes-1`.
- After each history response for a conversation, the host sends `input_state` again for that conversation's non-terminal inputs.
- The app rebuilds the tray and the steer captions from the replay. Its locally stored waiting messages only bridge the gap until the replay arrives.

### UX (iOS and Mac)

- **When.** The new controls show while a run is active: the typing flag is set, or any input is waiting.
- **Default.** Plain Send steers. A per-device Settings row flips the default to Queue (D3 and the 00:53 decision).
- **Mode chip.** A small chip above the text field shows "Steer" or "Queue". A tap flips it for the next message only; then it returns to the device default.
- **Send button.** It shows the current mode's glyph. Long-press on iOS sends in the other mode, which is Queue under the shipped default. On Mac, right-click opens a menu with "Steer now: change what the agent is doing" and "Send after: wait for it to finish". Use SF Symbols that exist on the minimum OS.
- **Keyboard (Mac and iPad).** Return and Cmd+Return send in the chip's mode. Option+Return sends in the other mode.
- **Voice and the Share extension** send in the device default.
- **Stop.** A square Stop button replaces the mic while the field is empty.
- **Queue tray.** Waiting messages are not in the transcript. They sit in a tray directly above the composer, oldest first. Each row has the text (2 lines), "Waiting, 1st of 2", Edit and Cancel. Swipe left cancels. Rows have VoiceOver labels. When a message starts, it animates into the bottom of the transcript and the tray shrinks; with Reduce Motion it moves without animation. The tray avoids an ordering jump: a local bubble would sit above the in-flight replies and then move below them after history catch-up.
- **Edit.** Pulls the text and attachments back into the composer and sends `input_cancel`. If the host answers `started` or `steered`, the app keeps the message and shows "Already started". Edited text re-enters at the tail of the queue; OpenClaw cannot edit in place (D7).
- **Not yet on the host.** For a message in `.queued`, `.sending` or `.sent`, Cancel is the existing local `discard` (`Client/AppModel.swift:1241-1249`), with nothing on the wire.
- **Steer caption.** The user bubble says "Steering…" after `delivered` and "Steered into the current task" on `steered`. If the steer fell back, the bubble moves to the tray with "Couldn't steer right now, so it's queued".
- **Stop result.** Waiting messages show "Cancelled" with a "Send again" action that puts the text back in the composer.
- **Offline.** Cancel and Stop are disabled with a one-line reason. Waiting messages persist locally, and the tray is rebuilt from the replay on reconnect.
- **Old host.** No chip, no menu, no Stop, no tray. The app sends no `mode` and no `input_cancel`.
- Layout follows [docs/ui-layout.md](../ui-layout.md): the tray and chip size from their container.

### History

- **Steer.** The user row appears at the transcript position where OpenClaw records the injection, after the in-flight tool results (OpenClaw `docs/concepts/queue-steering.md`, "Runtime boundary", step 6). Replies after it anchor by the YOR-19 fix. This work does not alter the anchoring in `history.ts` (D14).
- **Queue.** The message is not in history until its turn starts. S4 confirmed that OpenClaw writes the user row only when the turn is admitted, so history needs no filter and the tray stays the single place. Once started, the row and its reply are ordinary transcript content, anchored by their own turn.
- **Required test.** A queued turn's final reply is returned by `historyPage` for `after` set to the cursor from before it (the YOR-19 cursor pattern). The same holds for a message-tool send during a queued turn.

### Windows

- Last in the sequence, after the Tauri parity PRs that add `delivered`, `run_started` and `typing` handling to the Rust core and the React composer. The Windows UI follows the Mac look (owner, 2026-12-06).
- Core (`apps/windows/core/src/events.rs:69-71`, `:135-137`, `model.rs`, `outbox.rs`): `Message.mode`, `InputState`, `InputCancel` and the capability gate.
- UI (`apps/windows/app/src/components/Composer.tsx`, `apps/windows/app/src/screens/Conversation.tsx`): the same chip, Send menu, Stop and tray. Enter sends in the chip's mode. Alt+Enter sends in the other mode.

### Spikes

Run first, before any code is merged. Results go in the section below and in the PR 1 description.

| Spike | Question |
|---|---|
| S1 | Does mode mapping work through `/followup` and `/steer` via `commandBody`? Does the transcript text stay bare? What happens when idle? What does `disableCollectBatching` do? |
| S2 | Does aborting a waiting message's `abortSignal` withdraw only that message, with the active run still going and the order of the rest intact? |
| S3 | Can Stop work without a transcript row, and is `queuedCancelled` reported? |
| S4 | When does OpenClaw persist a queued user row, and what does the plugin's history see for a pending input? |
| S5 | Is there a "steered" signal beyond `deferredToActiveRun: "steer"`, such as an injection receipt, to tell "accepted" from "injected"? |

Method: the plugin test harness and a throwaway OpenClaw instance with a temporary state directory and a stub model. Never the owner's live Gateway: no restarts, no config edits, no test messages into real conversations.

## Spike results (S1-S5)

Run on 2026-12-06 against OpenClaw 2026.12.1 (`6da6f8bf7de`) in a throwaway checkout, with OpenClaw's own Vitest harness: synthetic channel messages, a simulated model and backend, and an isolated temporary home and state database. The owner's Gateway was not touched. The proving file is a test-only spike, `src/auto-reply/reply/channel-queue.qs-spike.test.ts`, run with `OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs <file>`. It is not committed anywhere; the PR description quotes its test names and result.

| Spike | Answer | Proof | What it changes for this design |
|---|---|---|---|
| S1 | During a run, `/followup <msg>` selects `followup` and sets `disableCollectBatching`. `/steer <msg>` selects `steer` when the run can take an injection, and falls back to `followup` otherwise. Both rewrite the prompt and the transcript row to the bare message. When idle, both start an ordinary turn. Empty arguments return a usage reply. | Tests prefixed `S1`. Native steering itself is code-read (`agent-runner-steer-adoption.ts:363`). | **Two catches.** (1) `commandBody` plus `access.commands.authorized` alone leave the command turn kind `normal`. The active-steer lookup needs authorized `text-slash` command metadata (`command-turn-context.ts:114`, `explicit-steer-routing.ts:40`), so PR 3 must pass it. (2) `/followup` emits its own status notices: "Your followup has started." when idle (`dispatch-from-config.execute.ts:175`) and a queued notice when busy (`dispatch-from-config.finalize.ts:158`). PR 3 must keep these out of the conversation; `input_state` replaces them. |
| S2 | Aborting one message's own `replyOptions.abortSignal` removes only that waiting message. The active run keeps going, and the other waiting messages keep their FIFO order. With `turnAdoptionLifecycle`, a withdrawal before adoption calls `onAbandoned()` and `onSettled()`. | `S1/S2/S4: /followup waits separately, withdraws one source, and writes survivors in FIFO order`. | Per-message `AbortController`s work as designed. **Too late** (code-read): once a follow-up is claimed, or a steer is taken by the runtime, the abort cannot retract it; `onCancellationRetired()` marks that moment. The host answers `started` or `steered` then. |
| S3 | There is no public in-process Stop that writes no transcript row. An authorized `/stop` dispatched through the SDK aborts the run and the waiting messages and reports `queuedCancelled`, but it mirrors a `/stop` user row and an ack into the transcript. The no-row paths are internal (`tryFastAbortFromMessage`, `abort.ts:94`) or the Gateway `chat.abort` RPC, which Yorozu does not use (D13). | `S3: Stop via %s cancels the run and backlog; only command delivery mirrors /stop`. | PR 3 builds Stop from handles the plugin already owns: abort every waiting message's controller, then the run owner's own `abortSignal`. It does not send `/stop`. If aborting the owner's signal turns out not to stop the run cleanly, PR 3 falls back to `/stop` and history hides that row; the PR records which one shipped. |
| S4 | On the plain channel path a waiting follow-up stays in OpenClaw's mailbox. The transcript has no user row for it. The row is written when its own turn is admitted, before the agent runs (`reply-input-admission.ts:115`). | Same test as S2. | History needs no hiding of pending rows; the tray stays the single place. The conflict with `restart-interrupted-turns.md` (Risks) stays open: whether OpenClaw's mailbox survives a Gateway restart decides how the sweep judges a `waiting` record. PR 2 and PR 3 test the sweep with both outcomes. |
| S5 | `deferredToActiveRun: "steer"` already means the injection was confirmed: active steering waits for the backend with `waitForTranscriptCommit: true` before dispatch returns. It cannot prove the model acted on the message. The richer receipts (`acceptance`, `outcome`, `ChatInputReceipts`) are internal or Gateway-only. Plugin-visible extras: `onFollowupQueueDisposition` (queue-cap values), the `turnAdoptionLifecycle` callbacks, and the `active_run_injected` diagnostic reason. | `S1/S5: /steer falls back to followup when the active backend changes`; the rest code-read. | The host sends `steered` when dispatch returns `"steer"`, and `waiting` with `reason: steering-unavailable` when a steer request returns `"followup"`. The exact fallback reason is not plugin-visible, so the app shows one caption for all of them. |

## Compatibility

All three combinations are tested, and the two mixed ones each get one on-screen run.

| App | Host | Behaviour |
|---|---|---|
| Old | New | The app sends no `mode`, so the host uses OpenClaw's default, as today. The host sends it no `input_state`. The lifecycle fixes (causes 4 and 5) still help. |
| New | Old | The host does not list `input-modes-1`. The app shows no chip, menu, Stop or tray, and sends no `mode` or `input_cancel`. |
| New | New | Everything in this document. |

- Protocol version 3. No relay change. No edits under `apps/relay` or to the key-exchange files.
- Browser peers are unchanged: they do not list the capability and may send only three-field messages (`hub.ts:327`).
- A rollback of the host is safe: an older plugin ignores `mode` and the new ledger fields.

## Decisions

Settled by Yorozu (the agent) in the spec, except the last row.

| Label | Decision |
|---|---|
| D1 | Two user modes only: Steer and Queue. `collect` and `interrupt` are not exposed. Stop followed by Send covers the second. |
| D2 | Queue maps to OpenClaw `followup`, so each message gets its own turn and can be cancelled alone. |
| D3 | The default is Steer, with a per-device setting. |
| D4 | A message without a mode behaves as today. |
| D5 | No OpenClaw config changes. The app caps waiting messages at 10 per conversation. |
| D6 | Stop aborts the run and withdraws the waiting messages. |
| D7 | Edit is cancel plus send again at the tail. |
| D8 | Waiting messages live in a tray, not in the transcript. |
| D9 | Protocol version 3, capability `input-modes-1`, events gated per device. |
| D10 | Hermes-routed conversations ignore the mode and show waiting. |
| D11 | No cryptography or relay change. |
| D12 | State is replayed on session open and with history. |
| D13 | The Gateway WebSocket API is not used. The plugin works in-process. |
| D14 | YOR-19 is not duplicated. A test proves queued replies survive the cursor. |
| Owner, 2026-12-06 00:53 JST | While the agent is working, plain Send steers. Long-press (iOS) or Option+Return (Mac and iPad keyboards) queues. The per-device Settings row that flips the default stays. This closes the spec's one open question and confirms D3. |

## PR sequence

Release triggers, checked in the workflows: `release-host.yml` runs on `plugins/openclaw-yorozu/**`. `release-mac.yml` runs on `apps/**` (except web, relay, mcp and windows), `packages/**`, `plugins/**` and `scripts/**`. `release-ios.yml` runs on `apps/ios/**`, `packages/**` and the upload and version scripts. `windows-installer.yml` runs on `apps/windows/**`, and a push to `main` attaches a beta to the current beta release. A change only under `docs/designs` starts none of them.

Prerequisite: the YOR-19 host fix (`history.ts:250`) merges first, or this work is stacked on it. No rebase, amend or force-push.

| PR | Content | Paths | Starts |
|---|---|---|---|
| 1 | This document and the spike results. | `docs/designs/**` | Nothing |
| 2 | Host lifecycle fix with no wire change, for causes 4 and 5. A deferred message no longer ends typing, activity or ledger state of the running turn. `runningTurns` per message. Helps old apps at once. Tests first. | `plugins/**` | Host release, Mac release |
| 3 | Host input modes: `input-modes-1`, `message.mode`, `input_state`, `input_cancel`, replay, ledger persistence, mapping, abort handles, the cap. Takes effect only after a Gateway plugin reload, which needs the owner's go. | `plugins/**`, `docs/ios-relay-contract.md`, `docs/formal/run-ledger/**` | Host release, Mac release. The contract edit also needs the help content regenerated, which starts the website deploy. |
| 4 | Swift wire and model: YorozuWire types, the app model's state machine, outbox, capability gate, settings key. No visible change; the PR says it is an invisible release. | `packages/**`, `apps/ios/**` | iOS release, Mac release |
| 5 | iOS and Mac UI: composer chip and menu, Stop, tray, steer caption, Settings row, Mac keyboard. Verified in the app as used on iPhone, the iPhone Duo layout and Mac. | `apps/ios/**`, `packages/**` | iOS release, Mac release |
| 6 | Windows core and UI, after the Tauri parity PRs. | `apps/windows/**` | Windows installer, attached to the current beta |

- Merges and releases are not part of the brief. Coder reports each green PR and the owner's go decides. The one exception: the owner already allowed merging reviewed, green Tauri PRs, which covers PR 6 only.
- Every PR and every review starts in a fresh session. The author of a PR is never its reviewer.

## Acceptance checks

Plugin (`cd plugins/openclaw-yorozu && node --test 'test/*.test.ts'`):

- Table test over mode (steer, queue, absent) × state (idle, active) × OpenClaw outcome (own turn, deferred steer, deferred follow-up, steer fallback with each reason). It checks the exact `input_state` events, `delivered`, `run_started`, typing, activity and ledger writes.
- A deferred message never sends `typing: false` or activity `gone`, `done` or `settled`, and never settles the ledger, while its conversation has a live run.
- Stale `runningTurns`: after a queued follow-up's run ends, the entry is gone, `/login` is not "busy", and a later message-tool reply is keyed to its own turn.
- Cancel one waiting message: only it is withdrawn, the order of the others holds, the active run continues. Stop: the run is aborted and the waiting messages are `cancelled`. Cancel too late: the answer is `started` or `steered`.
- Restart sweep: a waiting message is neither run again nor reported "interrupted by a host restart" while OpenClaw holds it. Replay on session open restores the tray.
- Capability gating: a device without `input-modes-1` receives no `input_state`.
- The eleventh waiting message is refused with `dropped` and reason `queue-full`.
- History: a queued turn's final reply, and a message-tool send during it, come back for `after` set to the cursor before them.
- The formal job passes: model and code in sync.

Swift (the app's unit tests, Swift Testing as in the repo):

- State machine: sending, waiting, started, cancelled, dropped. Tray order. The 10-message cap. A resend from the outbox on reconnect does not duplicate. Cancel of an unsent message is a local discard. With an old host the picker and tray are hidden and no `mode` or `input_cancel` is sent. Unknown `input_state` values are ignored.
- The Settings default is Steer, and a per-send override resets after one message.

App as used (iPhone 17 simulator, the iPhone Duo layout and the Mac target on screen; a recording and frame strips as for #815), against a scripted host with a long run:

1. Steer mid-run: the caption goes "Steering…" then "Steered into the current task", and the final answer addresses both messages.
2. Queue two messages: the tray shows two, "1st of 2". Edit one, cancel one. The remaining one starts when the run ends and moves into the transcript with its answer under it.
3. Steer fallback: the tray with the fallback caption.
4. Stop: the run ends, waiting messages are cancelled, "Send again" works.
5. Background and force-quit while waiting: reopening shows the tray and the final replies.
6. Airplane mode: Cancel is disabled with a reason, then recovers.
7. Reduce Motion, and VoiceOver labels on the tray.

Each run reports its first-frame and final-frame state.

Real host, by the owner after the Gateway reload, from a script Coder writes into the PR: send a long task; steer once; queue once; background until done; force-quit; reopen. Everything is at the bottom, in order.

Windows: `cargo test -p yorozu-windows`; the conformance run against the real Node relay; installer CI green; a screenshot from the CI artifact showing chip, menu and tray.

Compatibility: old app with new host, and new app with old host, each verified by test and by one on-screen run. The post-quantum handshake is unchanged.

## Risks

| Risk | Mitigation or check |
|---|---|
| The `/followup` and `/steer` command route puts the command text in the transcript, or behaves differently when idle | S1 decides before any code merges. If it fails and no typed override exists, PR 3 stops and the question goes back to Yorozu (the agent). |
| Aborting one waiting message's signal also aborts the active run | S2. If so, single cancel is not offered and only Stop ships. |
| "Steered" means accepted, not injected, so the caption can claim more than happened | S5. Without an injection signal, the caption wording stays at "Steered into the current task" only if `deferredToActiveRun: "steer"` is reliable; otherwise it is softened. |
| [restart-interrupted-turns.md](restart-interrupted-turns.md) treats OpenClaw's follow-up queue as process memory and requeues a handed, never-started message after a restart. This spec reads OpenClaw 2026.12.1 as holding queued turns durably (`docs/concepts/queue.md:58-64`). If both act, a waiting message runs twice. | S4 and the restart-sweep test settle which is true on the pinned version. The sweep then does exactly one of: leave it to OpenClaw, or requeue once. The formal model is updated in the same PR and no invariant is weakened. |
| A host restart loses the per-message abort handles | After a restart a waiting message can still be withdrawn only if OpenClaw's stop path reaches it; otherwise cancel answers with the truth (`started`, or `dropped` with reason `restart`). Covered by the sweep test. |
| The app's cap of 10 and the host's count disagree across several devices | The host is the authority and refuses with `dropped` and `queue-full`. The app shows the row as not sent, with "Send again". |
| `input_state` is lost in a connection flap | Replay on session open and after history (D12). |
| The lifecycle fix (PR 2) changes when typing and the Live Activity end for old apps | Tests first, against today's event order for a single non-deferred message, which must not change. |
| The relay contract edit in PR 3 starts a website deploy | Named in the PR sequence. The help content is regenerated in that PR. |
| A long-press on Send is hard to discover | The chip shows the mode at all times while a run is active, and the Settings row names both modes. |
| Hermes-routed conversations cannot cancel a held message | The tray shows waiting. Cancel there is offered only if the serial queue can drop the entry; otherwise the row has no Cancel. Decided in PR 3. |

## Out of scope

- Exposing any other OpenClaw queue mode, or its debounce, cap and drop settings.
- Changing OpenClaw config or persisting a per-session queue mode.
- The YOR-19 anchoring fix itself.
- Any relay, pairing or cryptography change.
- Merging and releasing.
