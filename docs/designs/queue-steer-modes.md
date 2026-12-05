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

- Every message enters `handleMessage` (`conversation.ts:150-400`). On the OpenClaw path it calls `runChannelInboundEvent` once per message with `dispatchReplyFromConfig` (`:288-359`). No mode is passed there. The `replyOptions` at `:344-356` carry three boolean options (`:345-347`) and callbacks, and none of them is a mode. So the mode is OpenClaw's default, `steer`, for every message on this path. Hermes-routed conversations have their own dispatch (below).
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
| 4 | Per-handler cleanup ends shared state early. When a deferred message's dispatch returns: `typing: false` is sent if that handler's typing started (the queued path starts one on purpose, OpenClaw `agent-runner-run.ts:374-383`). The legacy Live Activity job for the conversation is removed by `gone` (`liveactivity.ts:98-99`, `activitywatch.ts:472-473`; the seeded lifetime is guarded by `liveTurn`, `activitywatch.ts:461-468`). The ledger marks a steered message `settled` (`ledger.ts:326-328`), while a queued one stays `handed` (`ledger.ts:327`) and is judged by the restart sweep (`ledger.ts:243-257`, `:272-298`), which can report "interrupted by a host restart" for a message OpenClaw may still hold (OpenClaw `docs/concepts/queue.md:58-64` describes queued turns as durable; see Restart). | `conversation.ts:370-399`; `ledger.ts` | C |
| 5 | `runningTurns` can go stale. A queued follow-up fires `onRunStart` after its dispatch already returned and deleted its entry. `onRunStart` sets the entry again (`conversation.ts:270-278`), but the delete at `:371` has already run, so the entry outlives its turn. It then misroutes later message-tool deliveries and makes `/login` answer "busy" (`conversation.ts:173`, `:283`, `:524`, `:571`, `:629`). | The code order of `conversation.ts:270-278` against `:371`. The `afterReturn` ledger path (`ledger.ts:315-320`) exists because this happens. | C |
| 6 | History anchoring after a steer. Replies land under the first user message, and a phone with a newer cursor never fetches them again. Same family, same fix surface. | `history.ts:250`, `:572`, `:589`; `Client/AppModel.swift:985`, `:1111`, `:1211`; handoff `20261206-0036` | Y |
| 7 | Nothing replays input state after a connection flap. The relay socket closed with code 1006 eleven times in a window of about 23 hours on 2026-12-05 and 2026-12-06. Typing, and any "waiting" or "steered" state, would ride live events only. | The Gateway logs, 2026-12-05 and 2026-12-06 | V |
| 8 | No Stop control. The only abort the app can send is the sign-in `/stop`. A user who queued or steered the wrong thing can only wait. | A search of `apps/ios/Sources` finds `/stop` only at `Client/AppModel.swift:418-422` and `:429` | V |
| 9 | Queue overflow is silent. The default cap is 20 with `summarize`, which folds the oldest messages into one turn. The app would show N bubbles and get one answer. | OpenClaw `auto-reply/reply/queue/state.ts:26-28`, `docs/concepts/queue.md:104` | C |

The three "yorozu stopped/started" pairs in the same Gateway log belong to a plugin install, not to this analysis.

## Solution

- **Two modes, named for the user.** Steer ("Steer now") maps to OpenClaw `steer`. Queue ("Send after") maps to OpenClaw `followup`.
- **Plain Send steers.** While the agent is working, Send steers. Long-press on the send button (iOS), or Option+Return (Mac and iPad keyboards), queues. A per-device Settings row flips the default (owner, 2026-12-06 00:53 JST).
- **The host tells the app what happened to each message.** A new `input_state` event says waiting, steered, started, cancelled or dropped. A steer that fell back to the queue says so. "Cancelled" is shown only when the host says so, never on the app's guess.
- **Waiting messages sit in a tray above the composer**, not in the transcript. Each can be edited or cancelled.
- **Stop exists.** It aborts the active run and withdraws every waiting message. How the host does this without leaving a `/stop` row is not proven yet; PR 3 must prove it (Host mapping).
- **State survives a reconnect.** The host keeps each input's mode and disposition in the run ledger. On session open and after history it sends a complete snapshot: what is waiting, and what ended while the device was away. The waiting text rides the per-conversation snapshot. When the host no longer knows what happened to a message, the app says so and does not guess.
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
12. As the owner, when the host restarts while a message is waiting, I want it to run exactly once: sent again once if the restart lost it, never run a second time, and an "interrupted by a host restart" row only when it really was cut off.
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
- **`message.mode?: "steer" | "queue"`** (app to host). The host's validator ignores unknown fields (`envelope.ts:183`), so an old host steers by its default. A missing mode on a new host means today's behaviour, OpenClaw's configured default (D4). A message with attachments and no text carries its mode like any other (Host mapping).
- **`input_state`** (host to app): `{convId, messageId, mode?, state, position?, reason?, text?, attachments?, replyTo?, truncated?}`. `mode` is the mode the message asked for. It is left out when the message asked for none. A `waiting` event also carries the message's `text`, its `attachments` (the refs of `envelope.ts:44`) and its `replyTo`, so that a device that did not send the message can show its tray row and Edit it. They ride the encrypted session like the message itself, and the app fetches the files the way it fetches history attachments.
- **Content cap.** The content of one `waiting` entry (`text`, `attachments` and `replyTo` together, serialized) is at most 64 KiB, in `input_state` and in `input_snapshot` alike. Over that, the host cuts `replyTo.text` to 1 KiB, then cuts `text` at a character boundary until the entry fits, then leaves out `attachments`, and sets `truncated: true`. A message has no text limit of its own on this path (`envelope.ts:183`), and every host frame on the relay counts against every device's flow window ([ios-relay-contract.md](../ios-relay-contract.md), Limits), so a `waiting` event must not carry a whole large message. A truncated row can be cancelled from any device. Edit is offered only on a device that holds the full message, which is the device that sent it.

  | `state` | Meaning |
  |---|---|
  | `waiting` | Held behind a run. `position` is 1-based. `reason` is `steering-unavailable` only when the message asked for `steer` and OpenClaw queued it instead. A message with mode `queue`, or with no mode, gets `waiting` with no reason. |
  | `steered` | OpenClaw confirmed the injection into the live run. It does not say that the model acted on the message (S5). |
  | `started` | Its own turn began. Sent next to the existing `run_started`. |
  | `cancelled` | Withdrawn, alone or by Stop. Sent only after OpenClaw confirmed the withdrawal (state machine below). |
  | `dropped` | Not run. `reason` is `queue-full` or `refused`. |
  | `unknown` | The host cannot tell what happened to the message. Sent only as the answer to an `input_cancel`, and only when the host has no record of the id and cannot read the transcript (state machine below). |

  Failures keep using the existing `error` event. A message cut off by a host restart gets the existing `error` with reason `interrupted`, so the spec's `dropped` reason `restart` is not used (Restart below).
- **`input_cancel`** (app to host): `{convId, messageId?}`. With `messageId` it asks to withdraw that message. Without it, it is Stop: end the active run and withdraw every waiting message. The answer is the truth, as `input_state` per message: `cancelled` once the withdrawal is confirmed, or `started` or `steered` when the cancel came too late. Nothing is answered before the host knows which. A repeated `input_cancel` for a message that already has an outcome is answered with the recorded outcome, to the device that asked.
- **`input_snapshot`** (host to app): `{convId?, page, last, inputs, ended}`. The complete state, for replay (Replay below).
  - `inputs` lists every non-terminal input in queue order: `{convId, messageId, mode?, state, position?, reason?, text?, attachments?, replyTo?, truncated?}`. An empty list is sent as an empty list.
  - `ended` lists the outcomes the host still owes this device: `{convId, messageId, state, reason?}`, with `state` one of `cancelled`, `dropped`, `started` or `steered`. The last two are the answer to a cancel this device asked for that came too late.
  - With `convId` it covers that conversation, and its `waiting` entries carry the content fields, under the content cap. Without `convId` it covers every conversation and carries no content fields.
  - `page` counts from 0. `last: true` marks the final page. Paging and its byte bounds are in Replay.
- **`input_ack`** (app to host): `{messageIds}`. The app sends it for every `ended` entry and every live terminal `input_state` it has applied. The acknowledgement counts for the device that sent it and for no other.
- **Who is owed an outcome.** The device that sent the message, and every device that asked to cancel it: by Cancel, by Edit, or by Stop while it was waiting. Each of them is listed the outcome in `ended` until it acknowledges, or until the ledger record ages out, 24 h after the host first received the message (`ledger.ts:44`, `:147-150`). After that the host has no record, and the app reports the message as unknown (Replay).
- **Limit.** At most 10 waiting messages per conversation. The app enforces it and the host refuses the eleventh with `dropped` and reason `queue-full`. This stays under OpenClaw's cap of 20, so `summarize` never merges. OpenClaw's cap and drop settings are not changed (D5).
- Apps ignore `input_state` values they do not know.

### Host mapping

- Steer → OpenClaw `steer`. Queue → OpenClaw `followup`, never a coalescing mode (D2).
- Mechanism, in this order, decided by spike S1:
  1. A public typed per-message override, if the pinned SDK exposes one. Today it does not.
  2. `/followup` and `/steer` command routing through `commandBody`, keeping `bodyForAgent` and the transcript text bare. Yorozu already sets `access.commands.authorized: true` and a `commandBody` (`conversation.ts:257`, `:263`). The command handler rewrites the body to the bare message and returns the override.
  3. Never the persisted per-session `/queue` directive: it races and leaves hidden state.
- Attachment-only messages take no command. `/followup` and `/steer` with empty arguments answer with usage text (S1), and an attachment-only send is valid (`Client/AppModel.swift:875`) and reaches `commandBody` as empty text today (`conversation.ts:257`). A made-up placeholder text is not acceptable: it would reach the agent and the transcript. The owner's Queue choice still holds for such a message (D2), so the plugin does the waiting itself:
  - **Steer or no mode.** A message whose trimmed text is empty is dispatched as today, with no command. OpenClaw's configured default decides, and it is `steer` on the owner's Gateway. The host reports the result as `input_state`; a Steer message that OpenClaw queued instead gets `waiting` with `steering-unavailable`, like any other.
  - **Queue, conversation idle.** Dispatched as today, with no command. It starts its own turn.
  - **Queue, conversation busy.** The plugin does not dispatch it. It keeps the message in its own per-conversation hold list and answers `waiting` with a `position`. The conversation is busy when it has a live run, a waiting message, or a held message.
  - **Order.** While the hold list of a conversation is not empty, every later Queue-mode message for it joins the list, with text or without, so the order stays one line. Messages OpenClaw already holds are ahead of the list. `position` counts both.
  - **Release.** When a run's terminal outcome arrives and OpenClaw holds no waiting message of that conversation, the plugin dispatches the head of the list: with no command when it has no text, with `/followup` when it has. The media goes with it, and the transcript row is bare. The plugin dispatches no other message of that conversation until the released one has started or its dispatch has returned. The next release waits for the next terminal outcome.
  - **Cancel and Stop.** A held message is the plugin's own. Cancel removes it from the list and the host answers `cancelled` at once. Stop empties the list the same way.
  - **Cap.** Held messages count toward the 10 waiting messages.
  - **Ledger and restart.** A held record stays `accepted` with its body, since it was never handed to OpenClaw. After a restart the existing sweep requeues it once, like any waiting record (Restart).
  - **Required tests in PR 3.** An attachment-only message sent mid-run with mode `steer` and with none: no command, the media reaches the agent, the transcript row is bare, no usage reply appears, and the `input_state` matches what OpenClaw did. With mode `queue`: the host answers `waiting`, the active run gets no injection, and after the run ends the message runs as its own turn with its media, a bare transcript row and no usage reply. A released message never returns `deferredToActiveRun: "steer"`, also when a Steer message arrives during the release. Cancel of a held message answers `cancelled` and nothing is dispatched. Text, attachment-only, text queued in that order start in that order.
  - If the release test cannot pass on the pinned OpenClaw, PR 3 stops. Any exception to the Queue choice for attachment-only messages then needs the owner's approval before PR 3 continues.
- Cancel handle: every dispatch gets its own `AbortController`, passed as `replyOptions.abortSignal` and kept in a per-message map until the message's turn ends. Cancelling a waiting message aborts only its controller (S2 proves the active run keeps going). The abort is a request. The host reports `cancelled` only when OpenClaw confirms the withdrawal through the `turnAdoptionLifecycle` callbacks (state machine below).
- Stop is unproven. S3 found no public in-process stop that leaves the transcript alone. The plan builds Stop from handles the plugin owns: abort every waiting message's controller, then abort the run owner's own `abortSignal`. No spike ran this sequence. PR 3 must prove it with a test on the plugin path, through `handleMessage` and the SDK dispatch and not through OpenClaw internals. The test shows: the run stops, every waiting message is withdrawn, the transcript gains no `/stop` user row and no acknowledgement row, and no acknowledgement reaches the conversation.
- Stop fallback, only if that test cannot pass: dispatch an authorized `/stop` through the SDK. S3 measured it. It aborts the run and the backlog and reports `queuedCancelled`. It also writes two things into the transcript: a `/stop` user row and an acknowledgement. History must then hide both rows, and the acknowledgement must not be delivered as a reply, each with its own test. If either cannot be hidden, the fallback does not ship without the owner's OK. The PR records which Stop shipped.
- Hermes-routed conversations ignore the mode. The host answers `input_state` `waiting` while its serial queue holds the message, and the app shows the same tray (D10).
- The Gateway WebSocket API is not used (D13).

### `inputs.ts` state machine

A new module, `plugins/openclaw-yorozu/src/inputs.ts`, owns one state machine per conversation. It is the single source for `input_state`, typing, activity and ledger decisions. `conversation.ts` calls it and does not grow.

| From | Trigger | To | `input_state` sent |
|---|---|---|---|
| (none) | Host claims the message | accepted | none (`delivered`, as today) |
| accepted | Dispatch returns with no deferral, or its own run starts | started | `started`, next to `run_started` |
| accepted | Dispatch returns `deferredToActiveRun: "steer"` | steered | `steered` |
| accepted | Dispatch returns `deferredToActiveRun: "followup"`, mode queue or absent | waiting | `waiting` with `position`, no reason |
| accepted | Dispatch returns `deferredToActiveRun: "followup"`, mode steer | waiting | `waiting` with `position` and reason `steering-unavailable` |
| accepted | The conversation already holds 10 waiting messages | terminal | `dropped`, reason `queue-full` |
| accepted | Mode queue, and the plugin holds it (Host mapping: attachment-only while busy, or the hold list is not empty) | held | `waiting` with `position`, no reason |
| held | Released: a terminal outcome arrived and nothing is ahead of it | accepted, then dispatched | by its dispatch result, as in the rows above |
| waiting | Its own run starts (`onAgentRunStart` after the dispatch returned) | started | `started`, next to `run_started` |
| accepted, before its dispatch, or held | `input_cancel` for it, or Stop | terminal | `cancelled`, at once. The plugin still owns the message and simply does not dispatch it. |
| waiting, or accepted after its dispatch began | `input_cancel` for it, or Stop | cancel pending | none. The host aborts the message's controller, records the request in the ledger and waits for OpenClaw. |
| cancel pending | OpenClaw confirms the withdrawal: `onAbandoned()` and `onSettled()` before adoption (S2) | terminal | `cancelled` |
| cancel pending | The cancellation was retired (`onCancellationRetired()`): the message was claimed for its own turn, or the runtime took the steer | started or steered | `started` or `steered` (too late) |
| (none), transcript `missing` | `input_cancel` for a `messageId` the ledger does not have | terminal | `cancelled`. The host writes a tombstone: a settled record for the id. A later copy of that message is then a duplicate claim (`ledger.ts:220-223`) and is not run. |
| (none), transcript `found` | The same | terminal | `started`. The message ran, and its record has aged out. Nothing is run. |
| (none), transcript `unreadable` | The same | terminal | `unknown`. The host writes the tombstone anyway, so the message cannot run from then on. |
| terminal | `input_cancel` for it, again | unchanged | the recorded outcome again: `cancelled`, `dropped`, `started` or `steered` |
| waiting or held | A message ahead of it leaves the queue | unchanged | `waiting` with the new `position` |
| waiting, held or cancel pending, on an earlier boot | The restart sweep | see Restart | see Restart |
| steered | The run it was steered into ends | terminal | none |
| started | Its run's terminal outcome | terminal | none (replies and `error` as today) |
| steered or started | `input_cancel` for it | unchanged | `steered` or `started` again (too late) |

- An absent mode uses OpenClaw's configured behaviour (D4), so a follow-up can be what the host was set to do. Only a message that asked for `steer` can report `steering-unavailable`.
- `cancelled` is never sent on the request alone. S2 shows that adoption can retire a cancellation before the start callback. PR 3 proves by test which callback fires in each window: before the enqueue, while waiting, and between claim and start. A window with no confirming callback gets no `cancelled`; the message keeps its last state.
- `steered` is one state, not two. S5: `deferredToActiveRun: "steer"` already means OpenClaw confirmed the injection. Nothing visible to the plugin says whether the model acted on it, so the host never claims that.
- A cancel for an id the ledger does not have checks the transcript first, the way `claim` does for an unknown id (`ledger.ts:183-185`, `:212-216`). Only `missing` proves the message did not run.
- A tombstone is an ordinary ledger record and lives as long as one: 24 h from the cancel (`ledger.ts:44`). That is long enough. The app never sends a message again once it has asked to cancel it (UX). A copy already on its way sits in the relay's buffer for at most 24 h ([ios-relay-contract.md](../ios-relay-contract.md), Limits) and was sent before the cancel, so it arrives or is dropped before the tombstone ages out. A tombstone can leave earlier only through the ledger's count limit, which drops the oldest records past 10,000 (`ledger.ts:45`, `:116-122`); one owner does not send that many messages in a day. PR 3 tests that a late copy is refused for the whole 24 h.

### Lifecycle rules

- `typing: false` and the activity changes `done`, `gone` and `settled` come from the conversation's run owner only, never from a deferred message's handler.
- `runningTurns` becomes per message. An entry is cleared by its run's terminal outcome observer (`onAgentRunTerminalOutcome`, OpenClaw `queue/followup-run-payload.types.ts:110`), not by the dispatch returning.
- A deferred message never settles the ledger record of the run owner. Its own record settles by the settlement table below.
- The typing indicator means "this conversation has a live run", not "this handler has a live run".

### Ledger and formal model

- `RunRecord.state` keeps its six values and their meaning. It already decides restart recovery (`ledger.ts:4-10`, `:243-256`), and this work does not touch that.
- `RunRecord` gains one optional field: `input?: {mode?: "steer" | "queue", disposition: "waiting" | "steered" | "started" | "cancelled" | "dropped", reason?, cancel?: true, owed?: string[]}`. `owed` holds the device keys still owed the outcome (Wire). A record without `input` loads and behaves as today.
- **Settlement.** One rule, used by the code and by the acceptance checks:

  | Record | While the conversation has a live run | Settles (`settled`) when |
  |---|---|---|
  | Run owner | `started`, as today | Its own turn ends: its dispatch returns, as today (`ledger.ts:326-328`), or, for a turn that started after its dispatch returned, its run's terminal outcome arrives. `parked` instead when the turn is parked for a retry, as today. No other message's handler writes it. |
  | Steered input | `handed` until its dispatch returns | Its dispatch returns `"steer"`, as today (`ledger.ts:326-328`), with `input.disposition: "steered"`. This happens while the run is live, and it is correct: the injection is in the transcript, and nothing is left to recover. |
  | Waiting input, held by OpenClaw | `handed`, with `input.disposition: "waiting"` | Never while it waits. Its own run starts: `started`, then `settled` at that run's terminal outcome. Or its cancel is confirmed, or it is dropped: `settled`. |
  | Waiting input, held by the plugin | `accepted`, with `input.disposition: "waiting"` | Never while it waits. On release it is dispatched and follows the rows above. Or it is cancelled or dropped: `settled`. |
  | Tombstone | `settled` from the start | Already settled. |

- **Where a waiting message's payload lives.** In the ledger record's `body`, and only there. Replay never reads the retry store.
  - `accepted` and `handed` keep the body today (`ledger.ts:48`). The write that marks a requeue drops it today (`ledger.ts:80`, `:256`), and the requeued copy then lives only in the retry store until its tick (`retry.ts:29-31`, `:40-49`).
  - Change: a record whose `input.disposition` is `waiting` and that has no `input.cancel` keeps its `body` across the requeue write too. `requeued: true` alone still stops a second requeue (`ledger.ts:247`).
  - The body goes when the record leaves `waiting`: at `started` or `settled`, as today.
  - So a snapshot built at any moment before the recovered turn starts has the text and the attachment refs: before the sweep, after the sweep and before the retry tick, and after the tick.
- **Cancel pending.** When an `input_cancel` arrives for a `handed` record, the host writes `input.cancel`, adds the asking device to `input.owed`, and sets `requeued: true`. That write drops the body by the existing rule. `requeued` is not a claim that the message was requeued. It is the one mark every sweep, old and new, already reads as "never run this again" (`ledger.ts:247`). A pending cancel exists only on a `handed` record. An `accepted` one is still the plugin's and is cancelled at once.
- A cancelled or dropped record is `settled` and keeps `input.owed` until every listed device has acknowledged, or the record ages out.
- **Rollback.** An older plugin ignores `input` and sweeps by `state`, `requeued` and `body` alone:

  | Record left by the new plugin | What the older sweep does |
  |---|---|
  | Waiting, `handed` or `accepted`, body present, not requeued | Requeues it once, as it does today for any handed, never-started message. It runs once, without a mode. |
  | Waiting, already requeued | Owes Interrupted. No second run. |
  | Cancel pending (`handed`, `requeued: true`, no body) | Owes Interrupted (`ledger.ts:247`). It is never requeued, so a message the owner cancelled does not run. |
  | Cancelled, dropped, steered, tombstone (`settled`) | Nothing. A late copy is a duplicate claim. |

  No drain is needed before a downgrade. PR 3 tests each row by running the sweep of the previous plugin build over a ledger the new build wrote.
- The formal model in `docs/formal/run-ledger` changes in the same PR as the ledger. The change is additive: one new optional variable for the input disposition, and the body kept across a requeue for a waiting input. The existing run states and transitions do not change. The "formal" CI job (`.github/workflows/formal.yml`) must pass with model and code in sync. No existing invariant is weakened.

### Restart

- The transcript cannot prove custody. S4: a pending input has no transcript row, even while OpenClaw holds it. So `missing` does not tell "still held" from "lost".
- The per-message abort controllers and run observers are plugin process memory. A restart loses them.
- Rule: after a restart the plugin treats OpenClaw's in-process mailbox as lost, as [restart-interrupted-turns.md](restart-interrupted-turns.md) already does ("Never-held"). A waiting record from an earlier boot is a `handed` record, or an `accepted` one when the plugin held it, and takes that design's sweep rows unchanged. At most one requeue, ever.

  | Record from an earlier boot | Sweep outcome | The app sees |
  |---|---|---|
  | waiting, not requeued, body present, transcript `missing`, inside the awaiting window | Requeued once, with its `mode`. It goes through admission again. The record keeps its body (Ledger). | The snapshot lists it as `waiting`, with its content, until its new dispatch returns, then the usual `input_state`. |
  | waiting, transcript `found` | OpenClaw admitted it before the restart (the row is written at admission). Not run again. | Interrupted, as qualified below. |
  | waiting, already requeued, or transcript `unreadable`, or too old | Not run again. | Interrupted, as qualified below. |
  | cancel pending (`input.cancel`), transcript `missing` | Not requeued. The mailbox is gone, so the withdrawal holds. The sweep reads `input.cancel` before `requeued`. | `cancelled` |
  | cancel pending, transcript `found` | Not run again. | Interrupted, as qualified below. |
  | steered or started | As today. | As today. |

- "Interrupted" is the existing owed report, with its existing conditions. The record becomes `interrupted`, and on the sending device's next session open the host sends `error` with reason `interrupted`. It sends nothing, and settles the record, when a reply has already arrived for the message or its session is gone (`ledger.ts:279-289`). A record with no device key is settled without a report (`ledger.ts:245`). In those cases the app shows no Interrupted row, and history shows what there is.
- Before PR 3 relies on the rule, it tests the pinned OpenClaw: restart a throwaway instance while a follow-up waits, and observe that the message does not run by itself. If it does run by itself, OpenClaw holds it durably and a requeue would run it twice. PR 3 then stops: the sweep must leave such a message alone, and the design comes back for a custody signal and for cancel after a restart. The sweep does one of the two, never both.
- PR 3 has one test per row of the table.

### Replay

Two paths, both to one device only, never broadcast:

- **Session open.** The host sends an `input_snapshot` without `convId`, next to the session report (`hub.ts:308-320`), to each device that lists `input-modes-1`. It is sent also when both lists are empty. Its entries carry no content, so each is small: ids, mode, state, position, reason.
- **After history.** After each history response for a conversation, the host sends an `input_snapshot` with that `convId`. Its `waiting` entries carry content. The tray is on screen only in an open conversation, and opening one asks for history, so the content arrives where it is needed and only on request.

Bounds:

- **What a snapshot can list.** Per conversation: at most 10 waiting inputs (the cap), the started input of the live run, at most 50 inputs steered into it, newest first, and at most 50 outcomes owed to the device, newest first. An owed outcome past 50 is not listed; the app treats that message by the "listed in neither" table below. A steered input past 50 loses only its caption.
- **Pages.** A snapshot is cut into pages of at most 192 KiB of serialized JSON each, the bound history pages use (`history.ts:30`). A page always takes at least one entry. One entry is at most 64 KiB plus its small fixed fields (content cap), so every page fits a frame, and a frame is at most 1 MiB (`relay.ts:46`, `direct.ts:10`).
- **Per-conversation total.** Ten waiting entries of 64 KiB, plus the entries without content, stay under 1 MiB: at most 6 pages.
- **Session-open total.** At most 4 pages. If the state needs more, the host sends the first 4 and sets `last` on none of them.
- **One read, one send.** The host builds all pages of a snapshot from one read of the state and sends them in one call, in order (`page` 0, 1, …). No live `input_state` for that scope is sent between two pages.

Applying a snapshot:

- The app collects the pages. It applies a snapshot only when it holds every page from 0 up to the one with `last: true`. A `page` 0 starts a new collection and discards an unfinished one. A new session discards it too.
- Entries the snapshot lists are applied when it is applied: tray rows, positions, steer captions, and `ended`.
- **Removal by absence happens only after the last page.** Then the snapshot is authoritative for its scope, and the app drops every tray row and steer caption in scope that it does not list. A snapshot without a `last` page removes nothing. The per-conversation snapshots still correct each conversation when it is opened.
- `ended` is how a device that was offline learns an outcome. The app shows "Cancelled", the drop reason, or "Already started", then sends `input_ack`.
- A second device gets the waiting text, attachment refs and reply reference from the `waiting` entries of the per-conversation snapshot. That is enough for its tray, and for Edit when the entry is not truncated.
- The app's locally stored waiting messages only bridge the gap until the snapshot arrives.

A message of this device that a complete snapshot lists in neither `inputs` nor `ended`. Absence proves nothing by itself, so the app decides by what it can check:

| The app's own state for the message | What the app does |
|---|---|
| `.sending` or `.sent`, no cancel pending | The host may not have it. The outbox sends it again, as today. |
| A cancel pending | It sends the `input_cancel` again and does not send the message. The host answers from its record, or by the unknown-id rows of the state machine. |
| `.delivered` or later, and the conversation's history has its user row | It ran. History shows it. |
| `.delivered` or later, and the history catch-up for the conversation has finished without its user row | The outcome is unknown: the record aged out, or fell past the 50 listed. The row says "Couldn't confirm what happened to this message" and offers "Send again". The app never shows "Cancelled" here, and never treats the message as run. |

The last row is the honest end of retention. An outcome is kept until every owed device acknowledges it, or for 24 h. After that the host does not know, and the app says so.

### UX (iOS and Mac)

- **When.** The new controls show while a run is active: the typing flag is set, or any input is waiting.
- **Default.** Plain Send steers. A per-device Settings row flips the default to Queue (D3 and the 00:53 decision).
- **Mode chip.** A small chip above the text field shows "Steer" or "Queue". A tap flips it for the next message only; then it returns to the device default. The chip and the Queue override (long-press, menu, Option+Return) work the same for a message with attachments and no text: it carries its mode, and the host honors Queue for it by holding it (Host mapping).
- **Send button.** It shows the current mode's glyph. Long-press on iOS sends in the other mode, which is Queue under the shipped default. On Mac, right-click opens a menu with "Steer now: change what the agent is doing" and "Send after: wait for it to finish". Use SF Symbols that exist on the minimum OS.
- **Keyboard (Mac and iPad).** Return and Cmd+Return send in the chip's mode. Option+Return sends in the other mode.
- **Voice and the Share extension** send in the device default.
- **Stop.** A square Stop button replaces the mic while the field is empty.
- **Queue tray.** Waiting messages are not in the transcript. They sit in a tray directly above the composer, oldest first. Each row has the text (2 lines), "Waiting, 1st of 2", Edit and Cancel. Swipe left cancels. Rows have VoiceOver labels. When a message starts, it animates into the bottom of the transcript and the tray shrinks; with Reduce Motion it moves without animation. The tray avoids an ordering jump: a local bubble would sit above the in-flight replies and then move below them after history catch-up.
- **Cancel.** The row shows "Cancelling…" from the tap until the host answers. It shows "Cancelled" only on the host's `cancelled`, and "Already started" on `started` or `steered`.
- **Edit.** Pulls the text and attachments back into the composer and sends `input_cancel`. If the host answers `started` or `steered`, the app keeps the message and shows "Already started". Edited text re-enters at the tail of the queue; OpenClaw cannot edit in place (D7). On a device that did not send the message, the text and attachments come from the `waiting` event or the per-conversation snapshot. A truncated entry has no Edit there (Wire, content cap).
- **Not yet sent.** Only a message in `.queued` is provably unsent. For it, Cancel is the existing local `discard` (`Client/AppModel.swift:1241-1249`), with nothing on the wire. It works offline.
- **In flight.** Today the outbox marks `.sending` only after `connection.send` returns (`Client/AppModel.swift:960-961`). During that await the message is still `.queued`, so a local discard could delete a message that is already on the wire. PR 4 closes the window:
  - The outbox writes `.sending` to the store before it calls `connection.send`. The write comes after the attachment uploads and the re-read of the item (`:948-957`), with no suspension point between the write and the call. A Cancel during the uploads is still a local discard, and the re-read then skips the item (`:955`).
  - From that write on, the message is never discarded locally. Cancel during the await takes the "Sent, not yet answered" path below.
  - A send that fails, or a connection that changes during the await (`:960`), leaves the message `.sending`. It is not put back to `.queued`. The next session open sends it again, like every message below `.delivered` (`:942`), unless a cancel is pending for it.
- **Sent, not yet answered.** A message in `.sending` or `.sent` may already be on the host. Cancel sends `input_cancel` and waits for the host's disposition. The row shows "Cancelling…" until then.
  - The pending cancel is stored with the message. It survives a reconnect and an app restart.
  - On session open the app sends every pending `input_cancel` again, before the outbox runs.
  - The outbox never sends a message that has a pending cancel, and never sends one the host has answered `cancelled`. So after a cancel, the only copy that can still reach the host is one sent before it. The host's record or tombstone refuses that copy (state machine).
  - The host's answer ends the pending cancel: `cancelled`, `started`, `steered`, `dropped` or `unknown`. On `unknown` the row says "Couldn't confirm what happened to this message" and offers "Send again".
  - If the host does not advertise `input-modes-1`, these messages have no Cancel, as today.
- **Steer caption.** The user bubble says "Steering…" after `delivered` and "Steered into the current task" on `steered`. The caption says the message was put into the task. It does not say the agent acted on it; the host cannot know that (S5). If the steer fell back, the bubble moves to the tray with "Couldn't steer right now, so it's queued". A message that did not ask for Steer moves to the tray without that line.
- **Stop result.** Each waiting message shows "Cancelled" once the host says `cancelled`, with a "Send again" action that puts the text back in the composer. One that started first shows "Already started".
- **Offline.** Cancel of a host-held message and Stop are disabled with a one-line reason. Waiting messages persist locally, and the tray is rebuilt from the snapshot on reconnect.
- **Old host.** No chip, no menu, no Stop, no tray. The app sends no `mode` and no `input_cancel`.
- Layout follows [docs/ui-layout.md](../ui-layout.md): the tray and chip size from their container.

### History

- **Steer.** The user row appears at the transcript position where OpenClaw records the injection, after the in-flight tool results (OpenClaw `docs/concepts/queue-steering.md`, "Runtime boundary", step 6). Replies after it anchor by the YOR-19 fix. This work does not alter the anchoring in `history.ts` (D14).
- **Queue.** The message is not in history until its turn starts. S4 reads from OpenClaw's code that the user row is written only when the turn is admitted, so history needs no filter and the tray stays the single place. PR 3 confirms it with a plugin test: `historyPage` returns no row for a waiting message. Once started, the row and its reply are ordinary transcript content, anchored by their own turn.
- **Required test.** A queued turn's final reply is returned by `historyPage` for `after` set to the cursor from before it (the YOR-19 cursor pattern). The same holds for a message-tool send during a queued turn.

### Windows

- Last in the sequence, after the Tauri parity PRs that add `delivered`, `run_started` and `typing` handling to the Rust core and the React composer. The Windows UI follows the Mac look (owner, 2026-12-06).
- Core (`apps/windows/core/src/events.rs:69-71`, `:135-137`, `model.rs`, `outbox.rs`): the whole wire of this document, behind the capability gate.
  - Out: `Message.mode`, `InputCancel`, `InputAck`.
  - In: `InputState`, with the `unknown` state and `truncated`, and `InputSnapshot`, with `page`, `last`, `inputs` and `ended`.
  - Snapshot handling as in Replay: pages collected, removal by absence only after the last page, every applied outcome acknowledged with `InputAck`.
  - Outbox as in UX: in-flight state stored before the send, pending cancels stored and sent again on session open, no resend of a message with a pending cancel.
  - Reconnect test: the core drops its session while two messages wait, one is cancelled from another device, and the core reconnects. It decodes a snapshot of more than one page, rebuilds the tray, applies `ended`, sends `InputAck`, and the next snapshot no longer lists that outcome.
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

Run on 2026-12-06 against OpenClaw 2026.12.1 (`6da6f8bf7de`) in a throwaway checkout, with OpenClaw's own Vitest harness: synthetic channel messages, a simulated model and backend, and an isolated temporary home and state database. The owner's Gateway was not touched. The proving file is a test-only spike, `src/auto-reply/reply/channel-queue.qs-spike.test.ts`, run with `OPENCLAW_VITEST_RUNTIME=node node scripts/run-vitest.mjs <file>`. It is not committed anywhere; the PR description quotes its test names and result. The macOS sandbox blocked the SQLite-backed ingress path in the spike, so S4 is answered by reading code, not by a test.

| Spike | Answer | Proof | What it changes for this design |
|---|---|---|---|
| S1 | During a run, `/followup <msg>` selects `followup` and sets `disableCollectBatching`. `/steer <msg>` selects `steer` when the run can take an injection, and falls back to `followup` otherwise. Both rewrite the prompt and the transcript row to the bare message. When idle, both start an ordinary turn. Empty arguments return a usage reply. | Tests prefixed `S1`. Native steering itself is code-read (`agent-runner-steer-adoption.ts:363`). | **Three catches.** (a) Empty arguments answer with usage, so an attachment-only message cannot take the command route. It is dispatched with no command, and a Queue-mode one is first held by the plugin while the conversation is busy (Host mapping). (b) `commandBody` plus `access.commands.authorized` alone leave the command turn kind `normal`. The active-steer lookup needs authorized `text-slash` command metadata (`command-turn-context.ts:114`, `explicit-steer-routing.ts:40`), so PR 3 must pass it. (c) `/followup` emits its own status notices: "Your followup has started." when idle (`dispatch-from-config.execute.ts:175`) and a queued notice when busy (`dispatch-from-config.finalize.ts:158`). PR 3 must keep these out of the conversation; `input_state` replaces them. |
| S2 | Aborting one message's own `replyOptions.abortSignal` removes only that waiting message. The active run keeps going, and the other waiting messages keep their FIFO order. With `turnAdoptionLifecycle`, a withdrawal before adoption calls `onAbandoned()` and `onSettled()`. | `S1/S2/S4: /followup waits separately, withdraws one source, and writes survivors in FIFO order`. | Per-message `AbortController`s work as designed. **Too late** (code-read): once a follow-up is claimed, or a steer is taken by the runtime, the abort cannot retract it; `onCancellationRetired()` marks that moment. The host answers `started` or `steered` then. So the host sends `cancelled` only after `onAbandoned()` and `onSettled()`, never on the request alone, and PR 3 tests a cancel between claim and start. |
| S3 | There is no public in-process Stop that writes no transcript row. An authorized `/stop` dispatched through the SDK aborts the run and the waiting messages and reports `queuedCancelled`, but it mirrors a `/stop` user row and an ack into the transcript. The no-row paths are internal (`tryFastAbortFromMessage`, `abort.ts:94`) or the Gateway `chat.abort` RPC, which Yorozu does not use (D13). | `S3: Stop via %s cancels the run and backlog; only command delivery mirrors /stop`. | The spike did not run a Stop built from the plugin's own handles (abort every waiting message's controller, then the run owner's own `abortSignal`). That Stop is the plan and is unproven. PR 3 must prove it on the plugin path with no `/stop` row and no ack. The fallback is `/stop`, which leaves both a user row and an ack; history must hide both, or the fallback needs the owner's OK (Host mapping). |
| S4 | On the plain channel path a waiting follow-up stays in OpenClaw's mailbox. The transcript has no user row for it. The row is written when its own turn is admitted, before the agent runs. | Code-read (`reply-input-admission.ts:115`, `followup-turn-execution.ts:369`). No test: the sandbox blocked the ingress path. | History needs no hiding of pending rows; the tray stays the single place. The transcript cannot prove custody of a waiting message after a restart. The sweep therefore treats the mailbox as lost and requeues once at most (Restart). PR 3 first tests that a waiting message does not run by itself after a restart. |
| S5 | `deferredToActiveRun: "steer"` already means the injection was confirmed: active steering waits for the backend with `waitForTranscriptCommit: true` before dispatch returns. It cannot prove the model acted on the message. The richer receipts (`acceptance`, `outcome`, `ChatInputReceipts`) are internal or Gateway-only. Plugin-visible extras: `onFollowupQueueDisposition` (queue-cap values), the `turnAdoptionLifecycle` callbacks, and the `active_run_injected` diagnostic reason. | `S1/S5: /steer falls back to followup when the active backend changes`; the rest code-read. | The host sends `steered` when dispatch returns `"steer"`. That confirms the injection, not that the model acted on it, and the caption claims no more. The host sends `waiting` with `reason: steering-unavailable` only when a message that asked for `steer` returns `"followup"`. The exact fallback reason is not plugin-visible, so the app shows one caption for all of them. |

## Compatibility

All three combinations are tested, and the two mixed ones each get one on-screen run.

| App | Host | Behaviour |
|---|---|---|
| Old | New | The app sends no `mode`, so the host uses OpenClaw's default, as today. The host sends it no `input_state`. The lifecycle fixes (causes 4 and 5) still help. |
| New | Old | The host does not list `input-modes-1`. The app shows no chip, menu, Stop or tray, and sends no `mode` or `input_cancel`. |
| New | New | Everything in this document. |

- Protocol version 3. No relay change. No edits under `apps/relay` or to the key-exchange files.
- Browser peers are unchanged: they do not list the capability and may send only three-field messages (`hub.ts:327`).
- A rollback of the host is safe without draining anything first. An older plugin ignores `mode` and the optional ledger field `input`, and `RunRecord.state` means what it meant before. A pending cancel is written with `requeued: true` and no body, which the older sweep never requeues, so a cancelled message does not run after a downgrade. The rollback table under Ledger has every case, and PR 3 tests each.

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

Release triggers, checked in the workflows: `release-host.yml` runs on `plugins/openclaw-yorozu/**`. `release-mac.yml` runs on `apps/**` (except web, relay, mcp and windows), `packages/**`, `plugins/**` and `scripts/**`. `release-ios.yml` runs on `apps/ios/**`, `packages/**` and the upload and version scripts. `windows-installer.yml` runs on `apps/windows/**`. On a push to `main` it attaches the installer to the beta release with the matching version, and skips the attach when that release does not exist yet or is a draft (`apps/windows/ci/attach-beta.sh:134-148`). A change only under `docs/designs` starts none of them.

Prerequisite: the YOR-19 host fix (`history.ts:250`) merges first, or this work is stacked on it. No rebase, amend or force-push.

| PR | Content | Paths | Starts |
|---|---|---|---|
| 1 | This document and the spike results. | `docs/designs/**` | Nothing |
| 2 | Host lifecycle fix with no wire change, for causes 4 and 5. A deferred message no longer ends typing, activity or ledger state of the running turn. `runningTurns` per message. Helps old apps at once. Tests first. | `plugins/**` | Host release, Mac release |
| 3 | Host input modes: `input-modes-1`, `message.mode`, `input_state`, `input_cancel`, `input_snapshot`, `input_ack`, the optional ledger field and its body and cancel-pending rules, mapping, the hold list for attachment-only Queue, abort handles, the Stop proof, the restart test, the rollback test, the cap. Takes effect only after a Gateway plugin reload, which needs the owner's go. | `plugins/**`, `docs/ios-relay-contract.md`, `docs/formal/run-ledger/**` | Host release, Mac release. The contract edit needs the help content regenerated; the website deploy starts only if that regeneration changes `apps/mcp/src/**` or `apps/web/**` (`deploy-web.yml` paths). |
| 4 | Swift wire and model: YorozuWire types, the app model's state machine, outbox with the in-flight state stored before the send, pending cancels, snapshot paging, capability gate, settings key. No visible change; the PR says it is an invisible release. | `packages/**`, `apps/ios/**` | iOS release, Mac release |
| 5 | iOS and Mac UI: composer chip and menu, Stop, tray, steer caption, Settings row, Mac keyboard. Verified in the app as used on iPhone, the iPhone Duo layout and Mac. | `apps/ios/**`, `packages/**` | iOS release, Mac release |
| 6 | Windows core and UI, after the Tauri parity PRs. | `apps/windows/**` | Windows installer. Attached to the matching versioned beta release if it exists and is not a draft; otherwise the attach is skipped. |

- Merges and releases are not part of the brief. Coder reports each green PR and the owner's go decides, for every PR here. PR 6 is not covered by the owner's blanket go for the Tauri rewrite PRs: it adds a feature and attaches a Windows beta, so it needs its own go.
- Every PR and every review starts in a fresh session. The author of a PR is never its reviewer.

## Acceptance checks

Plugin (`cd plugins/openclaw-yorozu && node --test 'test/*.test.ts'`):

- Table test over mode (steer, queue, absent) × state (idle, active) × OpenClaw outcome (own turn, deferred steer, deferred follow-up, steer fallback with each reason). It checks the exact `input_state` events, `delivered`, `run_started`, typing, activity and ledger writes.
- A deferred message never sends `typing: false` or activity `gone`, `done` or `settled`, and never writes the run owner's ledger record, while its conversation has a live run.
- Settlement, one test per row of the settlement table. While a run is live: the owner's record is `started`; a steered input's own record becomes `settled` when its dispatch returns, with disposition `steered`; a waiting input's record stays `handed`, or `accepted` when the plugin holds it, and is not settled. A waiting input's record settles only at its own run's terminal outcome, its confirmed cancel or its drop.
- Stale `runningTurns`: after a queued follow-up's run ends, the entry is gone, `/login` is not "busy", and a later message-tool reply is keyed to its own turn.
- `steering-unavailable` appears only for mode `steer` with a deferred follow-up. Mode `queue` and no mode give `waiting` with no reason.
- Attachment-only message mid-run, with mode `steer` and with none: no command is used, the media reaches the agent, the transcript row is bare, no usage reply appears, and the `input_state` matches what OpenClaw did.
- Attachment-only message mid-run with mode `queue`: the host answers `waiting`, the active run gets no injection, and after the run's terminal outcome the message runs as its own turn with its media, a bare transcript row and no usage reply. Its release never returns `deferredToActiveRun: "steer"`, also when a Steer message arrives during the release. Cancel of the held message answers `cancelled` at once and nothing is dispatched. Stop empties the hold list. Text, attachment-only, text, all queued, start in that order. A held message counts toward the cap of 10. A held record from an earlier boot is requeued once.
- Cancel one waiting message: only it is withdrawn, the order of the others holds, the active run continues. `cancelled` is sent after `onAbandoned()` and `onSettled()`, and not before.
- Cancel races: a cancel before the enqueue, and a cancel between claim and start. When `onCancellationRetired()` fires, the answer is `started` or `steered` and no `cancelled` is ever sent for that message.
- Cancel for an id the ledger does not have, by transcript: `missing` is answered `cancelled` and leaves a tombstone; `found` is answered `started`; `unreadable` is answered `unknown` and leaves a tombstone. A copy of the message arriving afterwards is not run, at any time inside the tombstone's 24 h.
- Repeated cancel: an `input_cancel` for a message that is already cancelled, dropped, started or steered, also after its run finished, is answered with the recorded outcome and changes nothing.
- Outcomes per device. Device A queues a message. Device B edits it and its session drops before the answer. B reconnects: its snapshot lists the outcome in `ended`, and its repeated `input_cancel` gets the same answer. B's `input_ack` removes the outcome from B's snapshots only; A still gets it until A acknowledges. The same with the outcome `started` (too late): B sees "Already started", not "Cancelled".
- Expiry: an owed outcome whose record aged out is in no snapshot. The app-side rule for it is tested in Swift.
- Stop on the plugin path: the run stops, the waiting messages are `cancelled`, the transcript has no `/stop` user row and no acknowledgement row, and no acknowledgement is delivered. If the fallback ships instead: `historyPage` hides both rows and the acknowledgement is not delivered.
- Cancel too late: the answer is `started` or `steered`.
- Restart, against a throwaway OpenClaw: a waiting follow-up does not run by itself after a restart.
- Restart sweep, one test per row of the Restart table: requeued once with its mode; transcript `found` gives Interrupted and no second run; already requeued gives Interrupted; cancel pending with transcript `missing` gives `cancelled` and no run; cancel pending with transcript `found` gives Interrupted. No message logs `run started` twice. Interrupted is not sent when a reply already exists for the message or its session is gone; the record is settled instead.
- Recovered payload: a waiting message with text and an attachment, then a restart. A second device opens the conversation at three moments: before the sweep, after the sweep and before the retry tick, and after the tick but before the recovered turn starts. Each time its per-conversation snapshot carries the text and the attachment refs, read from the ledger body.
- Ledger: a record without `input` loads and sweeps as today.
- Rollback, one test per row of the rollback table, with the previous plugin build's sweep over a ledger the new build wrote. In particular: a `handed` record with a pending cancel is not requeued and does not run; a waiting record runs once; a tombstone still refuses a late copy.
- Replay, two devices. Device A queues two messages with an attachment and goes offline. Device B connects and opens the conversation: its per-conversation snapshot carries both with text and attachment refs, and B can Edit one. B cancels the other. A reconnects: its snapshot lists the cancelled one in `ended` until A sends `input_ack`, and not after. When nothing waits, the snapshot is sent with empty lists and both trays are empty.
- Snapshot size, both replay paths. One conversation holds 10 waiting messages whose text together is larger than one frame. Session open: the snapshot has no content fields and fits its pages. After history: the snapshot comes in several pages, each at most 192 KiB and under the frame limit, each entry at most 64 KiB with `truncated` set, and the last page has `last: true`. A session-open state needing more than 4 pages is sent as 4 pages with no `last`.
- Content cap on the live path: an `input_state` `waiting` for a message over 64 KiB is truncated the same way.
- Capability gating: a device without `input-modes-1` receives no `input_state`.
- The eleventh waiting message is refused with `dropped` and reason `queue-full`.
- History: a queued turn's final reply, and a message-tool send during it, come back for `after` set to the cursor before them.
- The formal job passes: model and code in sync.

Swift (the app's unit tests, Swift Testing as in the repo):

- State machine: sending, waiting, started, cancelled, dropped. Tray order. The 10-message cap. A resend from the outbox on reconnect does not duplicate. Cancel of a `.queued` message is a local discard with nothing sent. Cancel of a `.sending` or `.sent` message sends `input_cancel`, shows "Cancelled" only on the host's `cancelled`, shows "Already started" on `started`, and is sent again after a reconnect. An attachment-only message carries its `mode` and has the Queue override. With an old host the picker and tray are hidden and no `mode` or `input_cancel` is sent. Unknown `input_state` values are ignored.
- In-flight Cancel, with a connection whose `send` the test suspends. (a) The store shows `.sending` before `send` is called. (b) Cancel while `send` is suspended: nothing is discarded locally, `input_cancel` is sent, and the row shows "Cancelling…". (c) The same, and the connection changes before `send` returns: the message stays `.sending`, the pending cancel survives, and on the next session open `input_cancel` goes out before the outbox and the message itself is not sent again. (d) In each case "Cancelled" appears only on the host's `cancelled`, and `started` gives "Already started". (e) Cancel during an attachment upload, before the in-flight write, is a local discard and nothing is sent.
- Snapshot paging: pages are applied only once every page up to `last` has arrived. A tray row missing from page 0 but present on page 1 is never removed. A snapshot with no `last` page removes nothing. A new `page` 0 or a new session discards an unfinished collection. Every applied `ended` entry is answered with `input_ack`.
- Listed in neither, one test per row of the Replay table: resend; repeated cancel and no resend; ran, by history; unknown, with "Couldn't confirm what happened to this message" and never "Cancelled".
- A truncated waiting entry has Cancel and no Edit on a device that did not send it.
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

Windows: `cargo test -p yorozu-windows`, including decoding of `InputSnapshot` pages and `InputState` with `unknown` and `truncated`, encoding of `InputAck`, and the reconnect test of the Windows section; the conformance run against the real Node relay; installer CI green; a screenshot from the CI artifact showing chip, menu and tray.

Compatibility: old app with new host, and new app with old host, each verified by test and by one on-screen run. The post-quantum handshake is unchanged.

## Risks

| Risk | Mitigation or check |
|---|---|
| The `/followup` and `/steer` command route puts the command text in the transcript, or behaves differently when idle | S1 decides before any code merges. If it fails and no typed override exists, PR 3 stops and the question goes back to Yorozu (the agent). |
| Aborting one waiting message's signal also aborts the active run | S2. If so, single cancel is not offered and only Stop ships. |
| "Steered" confirms the injection, not that the model acted on the message (S5) | The caption says "Steered into the current task" and no more. The host has no signal for the model's reaction and sends none. |
| Stop built from the plugin's own abort handles is unproven, and may not stop the run or may leave rows | PR 3 proves it on the plugin path before anything ships. The fallback `/stop` writes a user row and an acknowledgement; both must be hidden, or the owner decides. |
| A cancel races with adoption, and the app shows "Cancelled" for a message that runs | The host sends `cancelled` only after OpenClaw confirms the withdrawal. The app shows it only on that event. Tests cover a cancel between claim and start. |
| An attachment-only message cannot take the `/followup` command, so OpenClaw would steer it | The plugin holds a Queue-mode one while the conversation is busy and dispatches it after the run's terminal outcome, with no command. Tests show that a released message never steers. If they cannot pass, PR 3 stops and the owner decides on any exception. |
| A Cancel lands while the message is being transmitted, and a local discard deletes a message that reaches the host | The app stores `.sending` before it calls `connection.send` and never discards locally from then on. Tests cover Cancel during the await and across a connection change. |
| A device other than the sender cancels or edits, then loses its session | The outcome is owed to the sender and to every device that asked. Acknowledgements count per device. A repeated cancel is answered from the record. |
| [restart-interrupted-turns.md](restart-interrupted-turns.md) treats OpenClaw's follow-up queue as process memory and requeues a handed, never-started message once. OpenClaw's own docs describe queued turns as durable (`docs/concepts/queue.md:58-64`). S4 shows the transcript cannot tell which is true for a waiting message. If both act, it runs twice. | The sweep treats the mailbox as lost and requeues once at most (Restart). PR 3 first tests that a waiting message does not run by itself after a restart; if it does, PR 3 stops and the design comes back. The formal model is updated in the same PR and no invariant is weakened. |
| A host restart loses the per-message abort handles | A cancel request is recorded in the ledger (`input.cancel`). After a restart a message with a recorded cancel is not requeued and is answered `cancelled`, or gets the Interrupted row if OpenClaw had already admitted it. Covered by the sweep tests. |
| A requeued record loses its body, and the tray has no text for a recovered message | A waiting input's record keeps its body across the requeue write. Replay reads the ledger body only. Tested with a second device opening before the recovered turn starts. |
| A rollback meets a pending cancel and the older sweep runs the cancelled message | A pending cancel is written with `requeued: true` and no body. The older sweep never requeues that shape. Tested with the previous build's sweep. |
| A snapshot is too large for one frame, also for a single conversation | Session-open snapshots carry no content. Waiting content is capped at 64 KiB per entry. Pages are at most 192 KiB. The app removes by absence only after the last page. Tested on both replay paths. |
| An outcome ages out before a device learns it | Outcomes are kept until every owed device acknowledges, or 24 h. After that the app shows "Couldn't confirm what happened to this message". It never shows "Cancelled" or assumes a run without proof. |
| The app's cap of 10 and the host's count disagree across several devices | The host is the authority and refuses with `dropped` and `queue-full`. The app shows the row as not sent, with "Send again". |
| `input_state` is lost in a connection flap, or a device is offline when a message is cancelled | A complete `input_snapshot` on session open and after history (D12). Outcomes stay listed for each owed device until that device acknowledges them, or for 24 h. |
| The lifecycle fix (PR 2) changes when typing and the Live Activity end for old apps | Tests first, against today's event order for a single non-deferred message, which must not change. |
| The relay contract edit in PR 3 can start a website deploy | Named in the PR sequence. The help content is regenerated in that PR; the deploy starts only if `apps/mcp/src/**` or `apps/web/**` changes. |
| A long-press on Send is hard to discover | The chip shows the mode at all times while a run is active, and the Settings row names both modes. |
| Hermes-routed conversations cannot cancel a held message | The tray shows waiting. Cancel there is offered only if the serial queue can drop the entry; otherwise the row has no Cancel. Decided in PR 3. |

## Out of scope

- Exposing any other OpenClaw queue mode, or its debounce, cap and drop settings.
- Changing OpenClaw config or persisting a per-session queue mode.
- The YOR-19 anchoring fix itself.
- Any relay, pairing or cryptography change.
- Merging and releasing.
