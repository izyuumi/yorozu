# Queue and Steer: two follow-up modes

- **Status:** draft design. The [v1 scope](#v1-scope-supersedes-the-machinery-below) below supersedes the machinery sections. Each of the [open questions](#open-questions-for-pr-3) is resolved by v1, moved to PR 4 or deferred.
- **Brief:** handoff `20261206-0051-yorozu-queue-steer-modes.md` (2026-12-06).
- **Builds on:** the durable run ledger ([sync-restart.md](sync-restart.md)), its restart sweep ([restart-interrupted-turns.md](restart-interrupted-turns.md)), the `error` event and its reasons ([failed-turn-messages.md](failed-turn-messages.md)), and the YOR-19 host fix for reply anchoring in history, which merges first or is stacked under this work.
- **Roles:** the *owner* uses the app. *Yorozu* is the product, or "Yorozu (the agent)" for the agent that holds its delegated decisions and wrote the brief and the spec. *Coder* wrote this document from that spec, runs the spikes and builds the PRs. *The product owner* reviews each PR and its wording.
- **Code references:** Yorozu paths are checked against `main` at `bc262e0f`. Plugin files are under `plugins/openclaw-yorozu/src`, app files under `apps/ios/Sources`. OpenClaw paths are under its `src` folder unless they start with `docs/` or `packages/`, and refer to OpenClaw 2026.12.1 (`6da6f8bf7de`).

## v1 scope (supersedes the machinery below)

Decided by Yorozu (the agent) on 2026-12-06, after the first host PR for input modes (PR 3, #858) failed two reviews. The Yorozu-side queue is cut. Where this section and a later section disagree, this section wins.

- **Shipped contract.** The host side ships in #866. Its wire is the `input-modes-1` section of [ios-relay-contract.md](../ios-relay-contract.md#input-modes-mode-input_state-and-input_stop), and the plugin's [README](../../plugins/openclaw-yorozu/README.md) describes the code. Where a later section of this document names other wire terms, the contract wins. In v1 the `input_state` states are `steered`, `queued`, `accepted`, `started`, `dropped` and `handled`. Stop is `input_stop {convId}`. There is no `input_cancel`, `input_snapshot` or `input_query`.
- **Modes.** Steer maps to OpenClaw's native `steer`. Queue maps to OpenClaw's native `followup`. The mode is passed per message: as the `/steer <text>` or `/followup <text>` command, and always also as `replyOptions.queueModeOverride` (`steer` or `followup`). The agent and the transcript get the bare text.
- **OpenClaw owns the backlog.** Yorozu keeps no waiting list, no claims, no 10-item limit, no parked retries, no debounce of its own and no backstop.
- **No per-item cancel.** A queued message cannot be cancelled in v1 (#861). Stop interrupts the current run only. Queued messages stay and run afterwards. The special case for a session whose mode is `interrupt` (open question 6) is removed.
- **Outcomes.** The host sends one `input_state` per message, only after OpenClaw's dispatch call has returned, never from an adoption callback. It reads the result: `steered` for `deferredToActiveRun: "steer"`; `started` when the message's own run start was recorded during the dispatch (the run-start hook, `turn.started`); `queued` for `deferredToActiveRun: "followup"`; otherwise `accepted`. An ambiguous return without the recorded own-run start is `accepted`, never `started`. `run_started` stays the live signal and is sent only from that run-start hook, never from typing or a delivered reply.
- **At least once.** `input_state` is idempotent per message id. The host keeps the outcome it sent. When it hands the same message to OpenClaw again, for example after a restart, it sends that same outcome again. Clients keep the first outcome for an id and ignore repeats. The one change is to `dropped`, from `queued` or `accepted`.
- **Handled.** A backend command the plugin answers itself, such as `/backend hermes` sent with a mode, gets `handled`. Nothing ran.
- **Attachment-only and exact text.** A message the command cannot carry unchanged (no text, so attachments only; edge whitespace; a leading `:`; a literal `\n`) goes out with its exact text and files, no command, and `queueModeOverride` alone. So a Queue message never interrupts the running turn, and a Steer message for a run that is still preparing does not interrupt it on an `interrupt` host. Yorozu holds no such message itself. Remaining gate: `queueModeOverride` is OpenClaw-internal. OpenClaw reads it at runtime (`get-reply-run-context.ts:122`), but it is not in the public reply-options type and has no export to test for. The plugin takes the host's `followup` chat command as the sign of it (below). The plugin tests prove what the plugin passes, against a stubbed dispatch. That a real OpenClaw honours the override is part of the real-host check below.
- **Host support.** `resolveCommandAuthorizationAsync` and `listChatCommands` are read from the SDK namespace, never as static imports, so a host without them still loads the plugin. `resolveCommandAuthorizationAsync` is absent at OpenClaw 2026.10.5. Without it, or without the `followup` chat command, the host offers Steer only and never sends `/followup`. When OpenClaw's command authorization refuses this channel's commands, the host advertises no modes. #866 merges after #834, which sets the floor to OpenClaw 2026.10.5 or later.
- **Control words.** OpenClaw checks its control words before the queue mode. A message sent without the command whose text is a control word (`" stop "`, `"yes "`) is handled as that word. This is accepted as OpenClaw's behaviour.
- **Restart.** A message that waits in OpenClaw across a restart runs at most once across OpenClaw's native recovery and the existing sweep, and is not lost. This one criterion is used in every restart check of this document.
- **Queue full and eviction.** OpenClaw's queue-full disposition is read from `onFollowupQueueDisposition`, never from reply text. A refused message gets `dropped` with reason `queue-full`, and no `run_started`. A message evicted from the queue after it was reported `queued` gets `dropped` with reason `queue-evicted`. OpenClaw's own notices are recognised by structure (the queue disposition, and `isStatusNotice` payloads around a `/followup` run's start), never by their text, and are not sent as a `reply`.
- **Hermes and the conversation-level signal.** `input-modes-1` only says that the device or host speaks the protocol. The client decides per conversation from `peer_info.inputModes`, which lists the modes of each backend: `openclaw: ["steer", "queue"]` or `["steer"]`, and `hermes: ["steer"]` while the Hermes backend is on. A client offers Queue only where the conversation's backend lists `queue`. It learns that a conversation runs on Hermes from `backend: "hermes"` on an `input_state`. A Hermes turn ignores the mode and answers `started` with `backend: "hermes"`. A failed Hermes Stop is reported as failed (`ok: false`), not as final. Known limit: the advertised modes are computed once per account start, so a config change shows only after a restart (#869).
- **Durability.** The existing message-durability path is untouched. A message is recorded in the run ledger, with its `mode`, before it is handed to OpenClaw. A write error is caught and logged, and admission and handoff go on after a bounded wait (2 s), as today. v1 adds no confirmed-write requirement for ordinary messages. What #866 adds: `dropped` is broadcast only after the write that settles the message in the ledger is durable. If that write fails, a refused message is reported `accepted` and an evicted one stays `queued`, and the ledger still holds it as unsettled. After a restart the existing sweep decides as before. It hands the message to OpenClaw again only when all of these hold: the record is from an earlier boot and the ledger loaded without degradation; its state is `accepted` or `handed`, not `started`; it is not a sign-in and has a device; no earlier replay is recorded (`requeued`); the transcript is readable and does not contain the message; it is at most 10 minutes old; and its body is stored. Otherwise the sweep records it as `interrupted` or `settled` and does not hand it over.

Not part of v1: the sections on the host waiting list, serial admission, per-item Cancel, `input_cancel` for queued items, snapshots and queries of waiting items, the 10-item limit, the withdrawal of parked or recovered messages, the holding of attachment-only messages, and the interrupt-session drop. They are deferred to #861 (per-item cancel of queued messages) and #862 (Yorozu-side backlog). The old sections stay below for that work, each marked at its head.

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
- What the plugin sees: `result.dispatchResult.deferredToActiveRun` is `"steer"` or `"followup"` (`channels/turn/dispatch-result.ts:12`, `dispatch-from-config.types.ts:33`, set at `dispatch-from-config.finalize.ts:623`). Absent does not prove that the message ran as its own turn: an unconfirmed native injection also leaves it out (open question 3). Only the message's own run start proves an own turn.
- Queued follow-ups run later through `createFollowupRunner` (`followup-runner.ts:133+`). They keep the source's run observers (`onAgentRunStart`, `onPreparedAgentRunStart`, `onAgentRunTerminalOutcome`, `onModelSelected`: `queue/followup-run-payload.types.ts:107-117`), tool-lifecycle callbacks (`followup-turn-execution.ts:251-260`) and typing (`followup-runner.ts:119-131`). Their replies leave through the channel's outbound adapter via `routeReply` (`followup-runner.ts:627`), not through the original dispatcher.
- Cancelling a queued input: aborting the `abortSignal` the message was dispatched with makes `isFollowupRunAborted` true (`queue/types.ts:57-69`). Enqueue then refuses it (`queue/enqueue.ts:78`) and the drain consumes it (`queue/drain.ts:257-266`). `GetReplyOptions.abortSignal` is public (`get-reply-options.types.ts:216-217`). The `/stop` fast-abort outcome reports `aborted` and `queuedCancelled` (`reply/abort.types.ts:18-28`).
- What a plugin cannot do: a channel plugin passes `replyOptions` typed `Omit<GetReplyOptions, ...>` (`channels/turn/types.ts:315`). `queueModeOverride` is on `InternalGetReplyOptions` (`get-reply.types.ts:140`), not on the public type. There is no typed per-message mode field for plugins today. The supported route is the `/followup <msg>` and `/steer <msg>` text commands. v1 passes `queueModeOverride` in `replyOptions` anyway, since OpenClaw reads it at runtime (v1 scope, Attachment-only and exact text).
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

> **Partly deferred (v1):** the tray, the host's own holding of Queue messages, Stop withdrawing waiting messages, attachment-only messages waiting in the host and the snapshot are deferred to #861/#862. In v1 the states are those of the shipped contract: `steered`, `queued`, `accepted`, `started`, `dropped` and `handled`. See [v1 scope](#v1-scope-supersedes-the-machinery-below).

- **Two modes, named for the user.** Steer ("Steer now") maps to OpenClaw `steer`. Queue ("Send after") maps to OpenClaw `followup`.
- **Plain Send steers.** While the agent is working, Send steers. Long-press on the send button (iOS), or Option+Return (Mac and iPad keyboards), queues. A per-device Settings row flips the default (owner, 2026-12-06 00:53 JST).
- **The host tells the app what happened to each message.** A new `input_state` event says accepted, waiting, steered, started, cancelled, dropped or unknown. A steer that fell back to the queue says so. "Cancelled" is shown only when the host says so, never on the app's guess.
- **Nothing is sent again on a guess.** When the host cannot establish what happened to a message, the state is `unknown`. The app shows "Couldn't confirm what happened to this message" and offers "Send again". It never sends that message again by itself.
- **Waiting messages sit in a tray above the composer**, not in the transcript. Each can be edited or cancelled.
- **The host holds Queue messages itself.** It gives OpenClaw one at a time, into an idle conversation. So each gets its own turn, and none is merged into another.
- **Attachments without text wait.** A message with attachments and no text, sent while the agent is working, always queues. The app says so.
- **Stop exists.** It aborts the active run and withdraws every waiting message that carries a mode. The host does this with its own abort handles, without a `/stop` row. That is not proven yet; PR 3 must prove it (Host mapping).
- **State survives a reconnect.** The host keeps each input's mode and disposition in the run ledger. On session open and after history it sends one snapshot frame: what is waiting, and the recent outcomes. A `more` flag tells the app to ask for the rest.
- **A deferred message no longer ends shared state.** Typing, the Live Activity and the ledger entry of the running turn belong to the run owner only.
- **Old apps, old hosts and messages without a mode behave as today.** Everything new is behind the capability `input-modes-1` and applies only to messages that carry a `mode`. The protocol version stays 3. The relay and the cryptography are untouched.

## User stories

> **Partly deferred (v1):** stories 5 to 15 and 18 depend on the waiting list, per-item Cancel, snapshots or the 10-item limit, and are deferred to #861/#862. Story 15 is deferred to #862; the v1 rule for an attachment-only message is in the v1 scope. In v1 Stop (story 9) interrupts the current run only.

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
12. As the owner, when nobody can tell what happened to a message, I want the app to say so and let me send it again myself, so that nothing runs twice behind my back.
13. As the owner, when the host restarts while a message is waiting, I want it to run exactly once: requeued once if the restart lost it, never run a second time, and an "interrupted by a host restart" row only when it really was cut off.
14. As the owner, I want every queued message to get its own turn and its own answer, never merged with another, and at most 10 waiting messages per conversation, with the app saying so when the limit is reached.
15. (Deferred, #862.) As the owner, when I send only attachments while the agent is working, I want them to wait for the current task, and the app to tell me that they wait.
16. As the owner, I want the typing indicator to stay on while the conversation has a live run, even when a later message's handler has finished.
17. As the owner, I want a queued message's reply, and anything the agent sends with the message tool during that turn, to appear at the bottom in order on every device, also on one that was offline.
18. As the owner in a Hermes-routed conversation, I want messages held by its serial queue shown in the same tray, so that the app looks the same there.
19. As the owner using an older app with a newer host, or a newer app with an older host, I want everything to behave as today, so that either side is safe to ship first.
20. As the owner on Windows, I want the same chip, Send menu, Stop and tray, in the Mac look, once the Tauri parity work has landed.

## Design

### Wire

> **Partly deferred (v1):** `input_cancel` for a queued message, `input_snapshot`, `input_query`, the content cap and the 10-item limit are deferred to #861/#862. The capability, `message.mode` and reporting an outcome stay, under the v1 rules. The shipped names are in the contract: `queued` where this section says `waiting`, `handled`, `dropped` reason `queue-evicted`, `input_stop` for Stop, and `peer_info.inputModes` for what each backend takes.

Additive. The protocol version stays 3. The relay does not change. The post-quantum handshake is untouched. All new events ride the existing encrypted session.

- **Capability `input-modes-1`.** Added to `PEER_INFO` (`envelope.ts:40`) and to the Swift and Rust peer info. Hosts advertise it. An app sends the new fields and events only to a host that advertises it, and then sends a `mode` with every message. A host sends the new events only to a device whose `peer_info` lists it, gated per device in `hub.ts` the way `auth_health` is (`hub.ts:305-306`). The capability says only that both sides speak the protocol. Which modes a conversation offers comes from `peer_info.inputModes`, per backend (v1 scope, Hermes).
- **A message without a mode keeps today's path (D4).** An old app or a browser peer sends none. OpenClaw's configured default decides, as today. Such a message gets no `input_state`, is in no snapshot, does not count toward the limit below, is never refused by this design and cannot be cancelled on its own. Only the lifecycle fix of PR 2 touches that path.
- **`message.mode: "steer" | "queue"`** (app to host). The host's validator ignores unknown fields (`envelope.ts:183`), so an old host steers by its default.
- **`input_state`** (host to app): `{convId, messageId, mode?, state, position?, reason?, text?, attachments?, replyTo?, truncated?}`. It exists only for a message that carried a mode, or as the `unknown` answer to a cancel. `mode` is the mode the message asked for. It is left out only on an `unknown` for a message the host has no record of. A `waiting` event also carries the message's `text`, its `attachments` (the refs of `envelope.ts:44`) and its `replyTo`, so that a device that did not send the message can show its tray row and Edit it. They ride the encrypted session like the message itself, and the app fetches the files the way it fetches history attachments.
- **Content cap.** The content of one `waiting` entry (`text`, `attachments` and `replyTo` together, serialized) is at most 16 KiB, in `input_state` and in `input_snapshot` alike. Over that, the host cuts `replyTo.text` to 1 KiB, then cuts `text` at a character boundary until the entry fits, then leaves out `attachments`, and sets `truncated: true`. A message has no text limit of its own on this path (`envelope.ts:183`), and every host frame on the relay counts against every device's flow window ([ios-relay-contract.md](../ios-relay-contract.md), Limits). The cap also keeps a conversation's 10 waiting entries inside one frame (Replay). A truncated row can be cancelled from any device. Edit is offered only on a device that holds the full message, which is the device that sent it.

  | `state` | Meaning |
  |---|---|
  | `waiting` | Held behind a run. `position` is 1-based. `reason` is `steering-unavailable` when the message asked for `steer` and was queued instead. |
  | `steered` | OpenClaw confirmed the injection into the live run. It does not say that the model acted on the message (S5). |
  | `accepted` | OpenClaw's call returned and did not say what happened to the message. The host claims no more than that OpenClaw took it. Only a later `dropped` for the message replaces it. The one change of outcome is to `dropped`, from `queued` or `accepted`. |
  | `started` | Its own turn began. Sent after OpenClaw's dispatch call returns, never before. It needs positive evidence of the message's own run: the own-run start recorded by the run-start hook during the dispatch. Typing is not that evidence. An absent `deferredToActiveRun` is not proof either; a return without the recorded own-run start is `accepted`. `run_started` stays the live signal. |
  | `cancelled` | Withdrawn, alone or by Stop. Sent only after the withdrawal is certain and its ledger write is confirmed on disk (state machine below). |
  | `dropped` | Not run. `reason` is `queue-full` or `refused`. In v1: `queue-full` or `queue-evicted`, sent only after the ledger write that settles the message is durable. |
  | `unknown` | The host cannot establish what happened to the message, or could not record a cancel. `mode` is optional here. Where the host can write the answer, it is recorded, so a repeated cancel and every later snapshot give it again. |

  Failures keep using the existing `error` event. A message cut off by a host restart gets the existing `error` with reason `interrupted`, so the spec's `dropped` reason `restart` is not used (Restart below).
- **`input_cancel`** (app to host): `{convId, messageId?}`. With `messageId` it asks to withdraw that message. Without it, it is Stop: end the active run and withdraw the waiting messages. It carries no `mode`. The answer is the truth, as `input_state` per message: `cancelled` once the withdrawal is confirmed and written, `started` or `steered` when the cancel came too late, or `unknown`. Every `input_cancel` that names a message gets an answer, also for an id the host does not know. A repeated `input_cancel` for a message that already has an outcome is answered with the recorded outcome.
- **`input_snapshot`** (host to app): `{convId?, inputs, ended, more?, queried?}`. Always one frame (Replay below).
  - `inputs` lists the waiting inputs in queue order, with the fields of a `waiting` event. An empty list is sent as an empty list.
  - `ended` lists recent outcomes, newest first: `{convId, messageId, state, mode?, reason?}`, with `state` one of `steered`, `started`, `cancelled`, `dropped` or `unknown`.
  - Without `convId` it covers every conversation and carries no content fields. With `convId` it covers that conversation, and its entries carry the content fields.
  - `more: true` means the host left entries out to stay inside the frame.
  - `queried` is set only on the answer to an `input_query` with `messageIds`. It repeats the ids the host read.
- **`input_query`** (app to host): `{convId, messageIds?}`. The host answers with one `input_snapshot` for that conversation. With `messageIds`, at most 50 per query, `ended` holds exactly those of the named messages the host has a record for, and `queried` repeats the named ids. The app asks about more than 50 messages in several queries. The host reads only the first 50 ids of a query. A query writes nothing on the host.
- **Limit.** At most 10 waiting messages that carry a mode per conversation. The app enforces it and the host refuses the eleventh with `dropped` and reason `queue-full`, to the capable devices. OpenClaw's cap and drop settings are not changed (D5). Messages without a mode are not counted and not refused; they stay under OpenClaw's own cap, as today. The limit does not rely on that cap: Queue messages wait in the host's own list (Host mapping).
- The same events go to every device that lists the capability. The host keeps no per-device bookkeeping for them.
- Apps ignore `input_state` values they do not know. `accepted` is part of `input-modes-1` from the start, so every app that lists the capability knows it.

### Host mapping

> **Partly deferred (v1):** serial admission, the host waiting list, per-message cancel handles, Stop withdrawing waiting messages and the holding of attachment-only messages are deferred to #861/#862. The mode mapping stays. An attachment-only message follows the v1 rule. In v1 Stop interrupts the current run only, and Hermes follows the v1 rule.

- Steer → OpenClaw `steer`. Queue → OpenClaw `followup`, never a coalescing mode (D2).
- Mechanism, in this order, decided by spike S1:
  1. A public typed per-message override, if the pinned SDK exposes one. Today it does not.
  2. `/followup` and `/steer` command routing through `commandBody`, keeping `bodyForAgent` and the transcript text bare. Yorozu already sets `access.commands.authorized: true` and a `commandBody` (`conversation.ts:257`, `:263`). The command handler rewrites the body to the bare message and returns the override.
  3. Never the persisted per-session `/queue` directive: it races and leaves hidden state.
- **Queue messages wait in the host, not in OpenClaw (serial admission).** The plugin keeps one waiting list per conversation. Every Queue message joins it. OpenClaw gets the head only when the conversation is idle. So a Queue message starts its own turn at once and is not part of a backlog that OpenClaw could cap or summarize.
  - **Idle** means: no live run, nothing waiting in OpenClaw that the plugin put there, and no release in progress.
  - **Release.** When the conversation is idle, the plugin dispatches the head of the list: with `/followup` when it has text, with no command when it has none. (open questions 6 and 8) Until the released message has started or reached an outcome, the plugin dispatches no other message of that conversation. A message that arrives in that time waits in arrival order and is dispatched right after, by its own rules. Nothing is refused.
  - **Order.** Messages OpenClaw already holds are ahead of the list. `position` counts both.
  - **Bound.** OpenClaw's backlog for a conversation holds the messages without a mode, any steer that fell back, and at most one Queue message. That one is there only if a run the plugin did not start was live at the release. No other Yorozu message is behind it, because the plugin dispatches none until it starts. So a Queue message is never over OpenClaw's cap and is never folded into another turn. (open question 6)
  - **Ledger.** A message in the list stays `accepted` with its body, since it was never handed to OpenClaw. It counts toward the 10.
  - **Cancel and Stop.** A message in the list is the plugin's own. Cancel writes the outcome to the ledger. When that write is confirmed, the plugin removes the message and answers `cancelled` (Ledger, confirmed writes).
- **A Steer message with text is dispatched at once**, with `/steer`. (open question 8) If OpenClaw cannot steer, it queues the message itself, and the host reports `waiting` with reason `steering-unavailable`. Such a message waits in OpenClaw's backlog, under OpenClaw's cap, like a message without a mode (Compatibility).
- **An attachment-only message has no Steer route.** `/followup` and `/steer` with empty arguments answer with usage text (S1), and a made-up placeholder text would reach the agent and the transcript. So it takes no command. If it asked for `steer` and the conversation is not idle, it joins the waiting list like a Queue message, and the host answers `waiting` with reason `steering-unavailable`. If the conversation is idle, it is dispatched as today.
- If the release tests (Acceptance checks) cannot pass on the pinned OpenClaw, PR 3 stops and reports.
- Cancel handle: every dispatch gets its own `AbortController`, passed as `replyOptions.abortSignal` and kept in a per-message map until the message's turn ends. Cancelling a message that waits in OpenClaw aborts only its controller (S2 proves the active run keeps going). The abort is a request. The host reports `cancelled` only when OpenClaw confirms the withdrawal through the `turnAdoptionLifecycle` callbacks (state machine below). The controller of a waiting message without a mode is never aborted.
- **Stop** withdraws every waiting message that carries a mode and ends the active run (D6, with no exception). In this order:
  1. Every message in the plugin's list is cancelled, as above. This includes a message recovered after a restart (Ledger).
  2. Every message that carries a mode and waits in OpenClaw has its controller aborted, as for a single cancel.
  3. The run owner's own `abortSignal` is aborted, also when the run owner carries no mode.
- Stop never touches a waiting message without a mode. An old app sent it, and that app could not be told. It runs after the stopped run.
- Stop is unproven. S3 found no public in-process stop that leaves the transcript alone, and no spike ran the sequence above. PR 3 must prove it with a test on the plugin path, through `handleMessage` and the SDK dispatch and not through OpenClaw internals. The test uses a mixed backlog: a live run, waiting messages with a mode in the list and in OpenClaw, and waiting messages without a mode. It shows: the run stops, every waiting message that carries a mode is withdrawn, every message without a mode still runs afterwards, the transcript gains no `/stop` user row and no acknowledgement row, and no acknowledgement reaches the conversation.
- There is no `/stop` fallback. An authorized `/stop` clears the whole backlog, including the messages without a mode, and writes two rows into the transcript (S3). If the test above cannot pass, PR 3 stops and reports.
- Hermes-routed conversations ignore the mode. The host answers `input_state` `waiting` while its serial queue holds a message that carries a mode, and the app shows the same tray (D10).
- The Gateway WebSocket API is not used (D13).

### `inputs.ts` state machine

> **Deferred (v1):** the held, released and cancel rows are deferred to #861/#862. In v1 an outcome is reported only after OpenClaw's call returns, never from an adoption callback, and an ambiguous result is `accepted`.

A new module, `plugins/openclaw-yorozu/src/inputs.ts`, owns one state machine per conversation. It is the single source for `input_state`, typing, activity and ledger decisions. `conversation.ts` calls it and does not grow. It follows every message for the lifecycle rules. The table below, and every `input_state`, is for messages that carry a mode.

| From | Trigger | To | `input_state` sent |
|---|---|---|---|
| (none) | Host claims the message | accepted | none (`delivered`, as today) |
| accepted | The conversation already holds 10 waiting messages that carry a mode | terminal | `dropped`, reason `queue-full` |
| accepted | Mode queue. Or mode steer with no text, while the conversation is not idle. | held | `waiting` with `position`; reason `steering-unavailable` if it asked for `steer` |
| accepted | Mode steer, dispatched: the dispatch returns and the message's own run start was recorded during it (open question 3) | started | `started`, after the dispatch returns |
| accepted | Mode steer, dispatched: the dispatch returns with no deferral and no own run was seen to start | accepted | `accepted` |
| accepted | Mode steer, dispatched: the dispatch returns `deferredToActiveRun: "steer"` | steered | `steered` |
| accepted | Mode steer, dispatched: the dispatch returns `deferredToActiveRun: "followup"` | waiting | `waiting` with `position` and reason `steering-unavailable` |
| held | Released: it is the head of the list and the conversation is idle | released | none |
| released | Its own run starts | started | `started` (deferred; not sent in v1) |
| released | Its dispatch returns `deferredToActiveRun: "followup"`: a run the plugin did not start was live | waiting | `waiting` with `position` |
| waiting | Its own run starts (`onAgentRunStart` after the dispatch returned) | started | `started` (deferred; in v1 the message keeps `queued`, and `run_started` is the live signal) |
| held, or accepted before its dispatch | `input_cancel` for it, or Stop | terminal, once the ledger write is confirmed | `cancelled`. If the write fails: unchanged, and `unknown`. |
| waiting or released | `input_cancel` for it, or Stop | cancel pending, once the ledger write is confirmed | none. The host then aborts the message's controller and waits for OpenClaw. If the write fails: unchanged, nothing is aborted, and `unknown`. |
| cancel pending | OpenClaw confirms the withdrawal: `onAbandoned()` and `onSettled()` before adoption (S2) | terminal | `cancelled`, once the outcome is written. If that write fails: `unknown`. |
| cancel pending | The cancellation was retired (`onCancellationRetired()`): the message was claimed for its own turn, or the runtime took the steer (open question 7) | started or steered | `started` or `steered` (too late) |
| cancel pending | The conversation becomes idle and neither callback has fired | terminal | `unknown`, recorded |
| (none) | `input_cancel` for a `messageId` the ledger does not have | terminal | `unknown`, without `mode`, recorded as a settled ledger record |
| terminal | `input_cancel` for it, again | unchanged | the recorded outcome again: `cancelled`, `dropped`, `started`, `steered` or `unknown` |
| waiting or held | A message ahead of it leaves the queue | unchanged | `waiting` with the new `position` |
| waiting, held, released or cancel pending, on an earlier boot | The restart sweep | see Restart | see Restart |
| steered | The run it was steered into ends | terminal | none |
| started | Its run's terminal outcome | terminal | none (replies and `error` as today) |
| steered or started | `input_cancel` for it | unchanged | `steered` or `started` again (too late) |

- Only a message that asked for `steer` can report `steering-unavailable`.
- `cancelled` is never sent on the request alone. S2 shows that adoption can retire a cancellation before the start callback. PR 3 proves by test which callback fires in each window: before the enqueue, while waiting, and between claim and start. A cancel that no callback resolves ends as `unknown` when the conversation becomes idle. It never ends as `cancelled`.
- `steered` is one state, not two. S5: `deferredToActiveRun: "steer"` already means OpenClaw confirmed the injection. Nothing visible to the plugin says whether the model acted on it, so the host never claims that.
- **A cancel for an id the ledger does not have is always answered `unknown`.** The host does not read the transcript for it. It cannot tell "never arrived" from "ran, and the record is gone". It does not know the message's mode either, so the answer and its record carry none.
- **A cancel that arrives before its message.** The host writes that `unknown` as an ordinary settled ledger record before it answers. If the message arrives afterwards, it is a duplicate claim, as for any record (`ledger.ts:220-223`): it is not run, and the sending device gets `unknown` again. If the write failed, the host still answers `unknown`, but it has no record. A message that arrives afterwards then runs as a normal new message, and its own events replace `unknown` on the device.
- A copy of a message that already has a recorded outcome is a duplicate claim, as today. The host answers the sending device with the recorded `input_state`. The app sends no such copy by itself (Replay).

### Lifecycle rules

- `typing: false` and the activity changes `done`, `gone` and `settled` come from the conversation's run owner only, never from a deferred message's handler.
- `runningTurns` becomes per message. An entry is cleared by its run's terminal outcome observer (`onAgentRunTerminalOutcome`, OpenClaw `queue/followup-run-payload.types.ts:110`), not by the dispatch returning.
- A deferred message never settles the ledger record of the run owner. Its own record settles by the settlement table below.
- The typing indicator means "this conversation has a live run", not "this handler has a live run".

### Ledger and formal model

> **Deferred (v1):** the waiting record with its kept body, confirmed writes for cancels, cancel pending, cancel of a recovered message and the rollback table are deferred to #861/#862. v1 leaves the ledger's durability path as it is today.

- `RunRecord.state` keeps its six values and their meaning. It already decides restart recovery (`ledger.ts:4-10`, `:243-256`), and this work does not touch that.
- `RunRecord` gains one optional field, written only for a message that carries a mode: `input?: {mode?: "steer" | "queue", disposition: "waiting" | "steered" | "started" | "cancelled" | "dropped" | "unknown", reason?, cancel?: true}`. `mode` is absent only on the `unknown` record of a cancel for an id the ledger did not have. A record without `input` loads and behaves as today.
- **Settlement.** One rule, used by the code and by the acceptance checks:

  | Record | While the conversation has a live run | Settles (`settled`) when |
  |---|---|---|
  | Run owner | `started`, as today | Its own turn ends: its dispatch returns, as today (`ledger.ts:326-328`), or, for a turn that started after its dispatch returned, its run's terminal outcome arrives. `parked` instead when the turn is parked for a retry, as today. No other message's handler writes it. |
  | Steered input | `handed` until its dispatch returns | Its dispatch returns `"steer"`, as today (`ledger.ts:326-328`), with `input.disposition: "steered"`. This happens while the run is live, and it is correct: the injection is in the transcript, and nothing is left to recover. |
  | Waiting input, in the plugin's list | `accepted`, with `input.disposition: "waiting"` | Never while it waits. On release it is dispatched: `handed`, then `started`, then `settled` at its run's terminal outcome. Or it is cancelled or dropped: `settled`. |
  | Waiting input, held by OpenClaw: a steer that fell back, or a released message behind a run | `handed`, with `input.disposition: "waiting"` | Never while it waits. Its own run starts: `started`, then `settled` at that run's terminal outcome. Or its cancel ends as `cancelled` or `unknown`: `settled`. |
  | `unknown` answer | `settled` from the start | Already settled. |

- **Where a waiting message's payload lives.** In the ledger record's `body`, and only there. Replay never reads the retry store.
  - `accepted` and `handed` keep the body today (`ledger.ts:48`). The write that marks a requeue drops it today (`ledger.ts:80`, `:256`), and the requeued copy then lives only in the retry store until its tick (`retry.ts:29-31`, `:40-49`).
  - Change: a record whose `input.disposition` is `waiting` and that has no `input.cancel` keeps its `body` across the requeue write too. `requeued: true` alone still stops a second requeue (`ledger.ts:247`).
  - The body goes when the record leaves `waiting`: at `started` or `settled`, as today.
- **Confirmed writes.** Today the ledger's write logs a failure and goes on (`ledger.ts:60-90`). That is not enough for a cancel. For every write that a `cancelled` answer depends on, PR 3 waits for the write's result, and the host answers only after it:
  - The write succeeded: the host acts on it and answers `cancelled`.
  - The write failed: the cancel did not happen. The in-memory record is put back to what the disk has. The message stays where it was, in the plugin's list or in OpenClaw, and runs in its turn, once. The host answers `unknown`. Nothing new is on disk, so a restart finds an ordinary waiting record and applies the normal restart rules, which run it once at most.
  - The same holds for each message that Stop withdraws.
- **Cancel pending.** When an `input_cancel` arrives for a `handed` record, the host first writes `input.cancel` and sets `requeued: true`, and waits for that write. Only then does it abort the controller. The write drops the body by the existing rule. `requeued` is not a claim that the message was requeued here. It is the one mark every sweep, old and new, already reads as "never run this again" (`ledger.ts:247`). A pending cancel exists only on a `handed` record. An `accepted` one is still the plugin's and is cancelled directly. When OpenClaw confirms the withdrawal, the host writes `cancelled` and answers after that write. If that second write fails, the host answers `unknown`. The disk still has the pending cancel, and no build can run it: it has no body and is marked `requeued`.
- **A recovered message is cancelled like any other.** After the restart sweep, the message's dispatchable copy is an entry in the retry store until the retry worker's next tick, at most 5 s later (`retry.ts:11`, `:29-31`). The worker takes an entry by deleting it, and runs it only if its own delete removed it (`retry.ts:44`). Cancel and Stop take the entry the same way:
  1. The host deletes the retry-store entry. If its delete removed the entry, no worker of any build can run that copy.
  2. Then it writes `cancelled` to the ledger, waits for the write, and answers `cancelled`. If the write fails, it answers `unknown`. The message still cannot run: the copy is gone, and the record is marked `requeued`, which no sweep requeues again. (open question 5)
  3. If the delete removed nothing, the worker took the entry first. The message has gone through admission again and is an ordinary message of this boot, in the plugin's list or dispatched. The cancel takes the ordinary path for that state. (open question 4)
- So no message is ever locked, and Stop also stops a recovered one (D6). The retry-store delete decides whether the copy runs. The ledger write never does.
- **Rollback.** An older plugin ignores `input` and sweeps by `state`, `requeued` and `body` alone:

  | Record left by the new plugin | What the older build does |
  |---|---|
  | Waiting, `handed` or `accepted`, body present, not requeued | Requeues it once, as it does today for any handed, never-started message. It runs once, without a mode. |
  | Waiting, requeued by the new sweep | The older sweep owes Interrupted and does not requeue again. The copy in the retry store runs once, as it does today after two restarts in a row. |
  | Requeued, then cancelled | Nothing. The cancel deleted the copy in the retry store before it wrote the record. If the record write failed, the record is still waiting and `requeued`: the older sweep owes Interrupted, and nothing runs. (open question 5) |
  | Cancel pending (`handed`, `requeued: true`, no body) | Owes Interrupted (`ledger.ts:247`). It was never requeued, so the retry store has no copy, and a message the owner cancelled does not run. |
  | Cancelled, dropped, steered, unknown (`settled`) | Nothing. A late copy is a duplicate claim. |

  No drain is needed before a downgrade. PR 3 tests each row by running the previous plugin build's sweep and its retry worker over the state the new build wrote.
- The formal model in `docs/formal/run-ledger` changes in the same PR as the ledger. The change is additive: one new optional variable for the input disposition, and the body kept across a requeue for a waiting input. The existing run states and transitions do not change. The "formal" CI job (`.github/workflows/formal.yml`) must pass with model and code in sync. No existing invariant is weakened.

### Restart

> **Partly deferred (v1):** the sweep rows for waiting and cancel-pending inputs are deferred to #861/#862. The existing sweep stays as it is today. The restart check against a real OpenClaw stays a v1 requirement ([Open questions](#open-questions-for-pr-3)).

- The transcript cannot prove custody. S4: a pending input has no transcript row, even while OpenClaw holds it. So `missing` does not tell "still held" from "lost".
- The per-message abort controllers and run observers are plugin process memory. A restart loses them.
- Rule: after a restart the plugin treats OpenClaw's in-process mailbox as lost, as [restart-interrupted-turns.md](restart-interrupted-turns.md) already does ("Never-held"). A waiting record from an earlier boot is an `accepted` record when it was in the plugin's list, or a `handed` one when OpenClaw held it. It takes that design's sweep rows unchanged. At most one requeue, ever.

  | Record from an earlier boot | Sweep outcome | The app sees |
  |---|---|---|
  | waiting, not requeued, body present, transcript `missing`, inside the awaiting window | Requeued once, with its `mode`. The record keeps its body (Ledger). Within 5 s the retry worker gives it to admission again, and it joins the plugin's list or is dispatched like a new message. | The snapshot lists it as `waiting` with its content, then the usual `input_state`. It can be cancelled at any moment (Ledger). |
  | waiting, transcript `found` | OpenClaw admitted it before the restart (the row is written at admission). Not run again. | Interrupted, as qualified below. |
  | waiting, already requeued, or transcript `unreadable`, or too old | Not run again. | Interrupted, as qualified below. |
  | cancel pending (`input.cancel`), whatever the transcript check says | Not requeued and never run. The record is settled with disposition `unknown`. A missing row does not prove the withdrawal: adoption may have won before the crash, and the session may have been deleted since. An unreadable transcript proves nothing either. | `unknown` |
  | steered or started | As today. | As today. |

- "Interrupted" is the existing owed report, with its existing conditions. The record becomes `interrupted`, and on the sending device's next session open the host sends `error` with reason `interrupted`. It sends nothing, and settles the record, when a reply has already arrived for the message or its session is gone (`ledger.ts:279-289`). A record with no device key is settled without a report (`ledger.ts:245`). In those cases the app shows no Interrupted row, and history shows what there is.
- Before PR 3 relies on the rule, it tests the pinned OpenClaw: restart a throwaway instance while a follow-up waits. The criterion is the v1 one: the message runs at most once across OpenClaw's native recovery and the existing sweep, and is not lost. A native recovery alone, with no second run, passes. If the message runs twice or is lost, PR 3 stops and reports.
- PR 3 has one test per row of the table.

### Replay

> **Deferred (v1):** snapshots and queries of waiting items are deferred to #861/#862. The app-side rule against an automatic resend belongs to PR 4 (open question 1).

Every snapshot is one frame, sent to one device only, never broadcast. There are three triggers:

- **Session open.** The host sends an `input_snapshot` without `convId`, next to the session report (`hub.ts:308-320`), to each device that lists `input-modes-1`. It is sent also when both lists are empty. Its entries carry no content: ids, mode, state, position, reason.
- **After history.** After each history response for a conversation, the host sends an `input_snapshot` with that `convId`. Its `waiting` entries carry content. The tray is on screen only in an open conversation, and opening one asks for history.
- **On request.** `input_query` gets the same per-conversation snapshot.

Bounds:

| Snapshot | Holds at most | Left out, with `more: true` |
|---|---|---|
| Session open | 100 waiting entries and the 100 newest outcomes, and 64 KiB serialized | Whatever is past those bounds |
| Per conversation | All of its waiting entries (at most 10, each at most 16 KiB of content) and its 50 newest outcomes: under 192 KiB, the bound history pages use (`history.ts:30`) | Older outcomes only. Waiting entries are never left out. |
| Per conversation, with `messageIds` | The same waiting entries, and the outcome of each named message that has a record. The host reads at most 50 ids, and `queried` repeats the ids it read. | Nothing |

A frame is at most 1 MiB (`relay.ts:46`, `direct.ts:10`), so each snapshot fits one. An outcome is listed for as long as its ledger record lives: 24 h at most (`ledger.ts:44`).

Applying a snapshot:

- On session open the app first sends its pending `input_cancel`s again, then applies the snapshot, and only then lets the outbox run.
- Listed entries are applied: tray rows, positions, steer captions and outcomes. Applying an outcome twice changes nothing.
- A per-conversation snapshot is complete for that conversation's waiting inputs. The app drops every tray row of the conversation that it does not list.
- A session-open snapshot without `more` is complete in the same way, for the tray rows of every conversation. With `more: true` it removes nothing by absence.
- A second device gets the waiting text, attachment refs and reply reference from the `waiting` entries of the per-conversation snapshot. That is enough for its tray, and for Edit when the entry is not truncated.
- The app's locally stored waiting messages only bridge the gap until the snapshot arrives.

Unresolved messages. A message of this device is unresolved when it carried a mode, its first attempt has started (UX), the app holds no outcome for it, and the snapshot does not list it. The app never decides about such a message from a snapshot it did not ask for. It asks:

- It sends `input_query` for the message's conversation and names the unresolved messages in `messageIds`, at most 50 per query. With more than 50 in one conversation it sends several queries, each with at most 50 ids.
- Each answer is final for the ids in its `queried` list, and for no others. A queried id that the answer lists in `inputs` or `ended` gets that state. A queried id that it lists in neither becomes `unknown`.
- An id that was not in `queried` stays unresolved, whatever the answer lists. So absence is applied only to the ids actually asked about.
- So a device learns an outcome it missed while offline without opening the conversation.

No automatic resend. Review round 4 found three ways in which a resend could run a message that another device had cancelled: the record evicted at the count limit and lost in a restart (finding 1), a reconnect to an older host (finding 2), and a pending cancel whose withdrawal the host could not prove (finding 6). All three needed the app to send the message again by itself. It does not, so the three cases are gone:

- The app sends an attempted message that carried a mode at most once by itself. It does not send it again after a reconnect, after a relaunch, or to a different host build.
- A host that has no record of a queried message makes it `unknown`. That covers a record that expired, a record that the count limit removed (`ledger.ts:45`, `:116-122`), and a message that never arrived. The host does not need to keep any record for the sake of a later copy, because no copy comes.
- If the host at session open does not list `input-modes-1`, the app cannot ask. Every unresolved message that carried a mode becomes `unknown` at once. An earlier draft let a message first sent without a mode keep today's resend. That is superseded: PR 4 does not resend it either (open question 1).
- `unknown` is stored with the message on the device, so it is still shown after a relaunch and a reconnect. The row says "Couldn't confirm what happened to this message" and offers "Send again", which sends a new message with a new id, on the owner's tap only.
- The app never shows "Cancelled" for such a message and never treats it as run. A later host event for the message replaces `unknown`. So does its user row arriving in history, which proves that it ran.

### UX (iOS and Mac)

> **Partly deferred (v1):** the tray rows built from host snapshots, per-item Cancel, Edit, pending cancels, the 10-item limit and the forced Queue for attachments without text are deferred to #861/#862. In v1 Stop interrupts the current run only, and Queue is greyed out in a conversation whose backend does not list `queue` in `peer_info.inputModes`, such as a Hermes-routed one.

- **When.** The new controls show while a run is active: the typing flag is set, or any input is waiting.
- **Default.** Plain Send steers. A per-device Settings row flips the default to Queue (D3 and the 00:53 decision).
- **Mode chip.** A small chip above the text field shows "Steer" or "Queue". A tap flips it for the next message only; then it returns to the device default.
- **Attachments without text.** While a run is active and the composer holds attachments and no text, the chip shows "Queue" and cannot be flipped, with the line "Attachments wait for the current task". The app sends the message with mode `queue`, and it goes to the tray.
- **Send button.** It shows the current mode's glyph. Long-press on iOS sends in the other mode, which is Queue under the shipped default. On Mac, right-click opens a menu with "Steer now: change what the agent is doing" and "Send after: wait for it to finish". Use SF Symbols that exist on the minimum OS.
- **Keyboard (Mac and iPad).** Return and Cmd+Return send in the chip's mode. Option+Return sends in the other mode.
- **Voice and the Share extension** send in the device default. (open question 2)
- **Stop.** A square Stop button replaces the mic while the field is empty.
- **Queue tray.** Waiting messages are not in the transcript. They sit in a tray directly above the composer, oldest first. Each row has the text (2 lines), "Waiting, 1st of 2", Edit and Cancel. Swipe left cancels. Rows have VoiceOver labels. When a message starts, it animates into the bottom of the transcript and the tray shrinks; with Reduce Motion it moves without animation. The tray avoids an ordering jump: a local bubble would sit above the in-flight replies and then move below them after history catch-up.
- **Cancel.** The row shows "Cancelling…" from the tap until the host answers. It shows "Cancelled" only on the host's `cancelled`, and "Already started" on `started` or `steered`.
- **Edit.** Pulls the text and attachments back into the composer and sends `input_cancel`. If the host answers `started` or `steered`, the app keeps the message and shows "Already started". Edited text re-enters at the tail of the queue; OpenClaw cannot edit in place (D7). On a device that did not send the message, the text and attachments come from the `waiting` event or the per-conversation snapshot. A truncated entry has no Edit there (Wire, content cap).
- **Never attempted.** A message in `.queued` whose first attempt has not started is provably unsent. For it, and only for it, Cancel is the existing local `discard` (`Client/AppModel.swift:1241-1249`), with nothing on the wire. It works offline.
- **First attempt.** Today the outbox marks `.sending` only after `connection.send` returns (`Client/AppModel.swift:960-961`), and the store writes to disk later, on a background queue, and swallows a failed write (`Client/AppModel.swift:1303-1306`, `Client/Store.swift:220-230`). So a transmitted message can look locally discardable. PR 4 closes this with one mark:
  - The first attempt begins by storing three things with the message: the time of the first attempt, the status `.sending`, and the mode. The outbox waits for that write to reach the disk. The store gets a write that reports success or failure.
  - A failed write means that the attempt did not start. Nothing left the device. The message stays never attempted and shows "Not sent. Couldn't save it on this device", with a retry.
  - Only after a successful write come the attachment uploads, the re-read of the item (`:948-957`) and `connection.send`.
  - The mark is never cleared. The first-attempt time and the in-flight status stay through every later step, a failed send, a reconnect and a relaunch. The message never goes back to `.queued`.
  - The outbox may run the attempt again only when it knows, in the same process, that `connection.send` was never called for the message: an upload failed, or the connection went away first. That is not a resend, since nothing was sent. After a relaunch the app does not know this, and treats the message as possibly transmitted.
  - Once `connection.send` was called, or after a relaunch, the app never sends the message again by itself (Replay).
- **Cancel after the first attempt started.** From the mark on, a transmission was possible, so Cancel never discards locally. This holds during the uploads, during a retry of the attempt, while `connection.send` is suspended and afterwards. The row stays.
  - If the host lists `input-modes-1`: the app stores a pending cancel with the message and sends `input_cancel`. The row shows "Cancelling…" until the host answers. While offline, the pending cancel waits for the next session open.
  - If the host does not list it: the message becomes `unknown` at once, with "Send again".
  - A pending cancel survives a reconnect and an app restart. On session open the app sends every pending `input_cancel` again, before the outbox runs.
  - The outbox never sends a message that has a pending cancel, one the host has answered `cancelled`, or one in `unknown`.
  - Any host answer for the message ends the pending cancel: `cancelled`, `started`, `steered`, `dropped`, `unknown`, or a `waiting` that arrives after the cancel was sent. After such a `waiting` the row is an ordinary tray row again, and Cancel can be tapped again.
- **Unknown.** "Couldn't confirm what happened to this message", with "Send again" (Replay).
- **Steer caption.** The user bubble says "Steering…" after `delivered` and "Steered into the current task" on `steered`. The caption says the message was put into the task. It does not say the agent acted on it; the host cannot know that (S5). If the steer fell back, the bubble moves to the tray with "Couldn't steer right now, so it's queued".
- **Stop result.** Each waiting message shows "Cancelled" once the host says `cancelled`, with a "Send again" action that puts the text back in the composer. One that started first shows "Already started". One the host answers `unknown` shows the Unknown row.
- **Limit reached.** With 10 messages waiting, Queue is disabled with a one-line reason. A message the host still refuses shows as not sent, with "Send again".
- **Offline.** Stop, and Cancel and Edit of a tray row, are disabled with a one-line reason. Waiting messages persist locally, and the tray is rebuilt from the snapshot on reconnect.
- **Old host.** No chip, no menu, no Stop, no tray. The app sends no `mode`, no `input_cancel` and no `input_query`. A message first sent without a mode has no Cancel after its send. It is not resent by the app: an unconfirmed one becomes `unknown` with "Send again" (open question 1; the earlier "resent as today" is superseded). A message that carried a mode, from a time when the host listed the capability, is never resent: if it is unresolved it becomes `unknown` (Replay).
- Layout follows [docs/ui-layout.md](../ui-layout.md): the tray and chip size from their container.

### History

- **Steer.** The user row appears at the transcript position where OpenClaw records the injection, after the in-flight tool results (OpenClaw `docs/concepts/queue-steering.md`, "Runtime boundary", step 6). Replies after it anchor by the YOR-19 fix. This work does not alter the anchoring in `history.ts` (D14).
- **Queue.** The message is not in history until its turn starts. S4 reads from OpenClaw's code that the user row is written only when the turn is admitted, so history needs no filter and the tray stays the single place. PR 3 confirms it with a plugin test: `historyPage` returns no row for a waiting message. Once started, the row and its reply are ordinary transcript content, anchored by their own turn.
- **Required test.** A queued turn's final reply is returned by `historyPage` for `after` set to the cursor from before it (the YOR-19 cursor pattern). The same holds for a message-tool send during a queued turn.

### Windows

> **Partly deferred (v1):** `InputCancel` for a queued message, `InputSnapshot`, `InputQuery`, the tray and the reconnect test are deferred to #861/#862. Windows follows the v1 scope.

- Last in the sequence, after the Tauri parity PRs that add `delivered`, `run_started` and `typing` handling to the Rust core and the React composer. The Windows UI follows the Mac look (owner, 2026-12-06).
- Core (`apps/windows/core/src/events.rs:69-71`, `:135-137`, `model.rs`, `outbox.rs`): the whole wire of this document, behind the capability gate.
  - Out: `Message.mode`, `InputCancel`, `InputQuery`.
  - In: `InputState`, with the `unknown` state, an optional `mode` and `truncated`, and `InputSnapshot`, with `inputs`, `ended`, `more` and `queried`.
  - Snapshot handling as in Replay: applied before the outbox, tray rows removed by absence only from a complete answer, `InputQuery` in batches of at most 50 ids, absence applied only to the ids in `queried`.
  - Outbox as in UX: the first-attempt mark written to disk before anything is sent and never cleared, pending cancels stored and sent again on session open, no local discard after the first attempt started, and no automatic resend of a message that carried a mode.
  - Reconnect test: the core drops its session while two messages wait, one is cancelled from another device, and the core reconnects. It gets a session-open snapshot with `more` set, sends `InputQuery`, rebuilds the tray and shows the cancelled message as cancelled, without opening the conversation. A third message that the host has no record of becomes `unknown` and is not sent again.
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

> **Partly historical (v1):** the answers and proofs stand. The last column was written before the [v1 scope](#v1-scope-supersedes-the-machinery-below), and three of its prescriptions are superseded. They are not requirements for PR 3.
>
> - Reporting an outcome from the adoption callbacks (S2). In v1 the host reports only after OpenClaw's call returns. Per-item cancel is #861.
> - Aborting every waiting message on Stop (S3). In v1 Stop interrupts the current run only, and queued messages run afterwards.
> - Holding an attachment-only message in the plugin's list (S1) and requeueing from the sweep as the restart rule (S4). The list is #862. The v1 restart criterion is at-most-once and not lost.

| Spike | Answer | Proof | What it changes for this design |
|---|---|---|---|
| S1 | During a run, `/followup <msg>` selects `followup` and sets `disableCollectBatching`. `/steer <msg>` selects `steer` when the run can take an injection, and falls back to `followup` otherwise. Both rewrite the prompt and the transcript row to the bare message. When idle, both start an ordinary turn. Empty arguments return a usage reply. | Tests prefixed `S1`. Native steering itself is code-read (`agent-runner-steer-adoption.ts:363`). | **Three catches.** (a) Empty arguments answer with usage, so an attachment-only message cannot take the command route. It is dispatched with no command. Historical, deferred to #862: one sent while the conversation is not idle first waits in the plugin's list (Host mapping). In v1 it is dispatched at once with its exact text and files and `replyOptions.queueModeOverride` (`followup` for Queue, `steer` for Steer), so it does not take the session's mode and does not interrupt a run on an `interrupt` host (v1 scope). When idle, `/followup` starts an ordinary turn, which is what the release of a Queue message relies on. (b) `commandBody` plus `access.commands.authorized` alone leave the command turn kind `normal`. The active-steer lookup needs authorized `text-slash` command metadata (`command-turn-context.ts:114`, `explicit-steer-routing.ts:40`), so PR 3 must pass it. (c) `/followup` emits its own status notices: "Your followup has started." when idle (`dispatch-from-config.execute.ts:175`) and a queued notice when busy (`dispatch-from-config.finalize.ts:158`). PR 3 must keep these out of the conversation; `input_state` replaces them. |
| S2 | Aborting one message's own `replyOptions.abortSignal` removes only that waiting message. The active run keeps going, and the other waiting messages keep their FIFO order. With `turnAdoptionLifecycle`, a withdrawal before adoption calls `onAbandoned()` and `onSettled()`. | `S1/S2/S4: /followup waits separately, withdraws one source, and writes survivors in FIFO order`. | **Historical, superseded by v1 (per-item cancel is #861).** Per-message `AbortController`s work as designed. **Too late** (code-read): once a follow-up is claimed, or a steer is taken by the runtime, the abort cannot retract it; `onCancellationRetired()` marks that moment. The host answers `started` or `steered` then. So the host sends `cancelled` only after `onAbandoned()` and `onSettled()`, never on the request alone, and PR 3 tests a cancel between claim and start. |
| S3 | There is no public in-process Stop that writes no transcript row. An authorized `/stop` dispatched through the SDK aborts the run and the waiting messages and reports `queuedCancelled`, but it mirrors a `/stop` user row and an ack into the transcript. The no-row paths are internal (`tryFastAbortFromMessage`, `abort.ts:94`) or the Gateway `chat.abort` RPC, which Yorozu does not use (D13). | `S3: Stop via %s cancels the run and backlog; only command delivery mirrors /stop`. | **Historical, superseded by v1 (Stop interrupts the current run only; no waiting message is aborted).** The spike did not run a Stop built from the plugin's own handles (abort every waiting message's controller, then the run owner's own `abortSignal`). That Stop is the plan and is unproven. PR 3 must prove it on the plugin path with no `/stop` row and no ack. `/stop` itself is not used: it leaves a user row and an ack, and it clears the whole backlog, including messages without a mode (Host mapping). |
| S4 | On the plain channel path a waiting follow-up stays in OpenClaw's mailbox. The transcript has no user row for it. The row is written when its own turn is admitted, before the agent runs. | Code-read (`reply-input-admission.ts:115`, `followup-turn-execution.ts:369`). No test: the sandbox blocked the ingress path. | History needs no hiding of pending rows; the tray stays the single place. The transcript cannot prove custody of a waiting message after a restart. The sweep therefore treats the mailbox as lost and requeues once at most (Restart). PR 3 first tests the v1 restart criterion: the message runs at most once across native recovery and the existing sweep, and is not lost. |
| S5 | `deferredToActiveRun: "steer"` already means the injection was confirmed: active steering waits for the backend with `waitForTranscriptCommit: true` before dispatch returns. It cannot prove the model acted on the message. The richer receipts (`acceptance`, `outcome`, `ChatInputReceipts`) are internal or Gateway-only. Plugin-visible extras: `onFollowupQueueDisposition` (queue-cap values), the `turnAdoptionLifecycle` callbacks, and the `active_run_injected` diagnostic reason. | `S1/S5: /steer falls back to followup when the active backend changes`; the rest code-read. | The host sends `steered` when dispatch returns `"steer"`. That confirms the injection, not that the model acted on it, and the caption claims no more. The host sends `waiting` with `reason: steering-unavailable` only when a message that asked for `steer` returns `"followup"`. The exact fallback reason is not plugin-visible, so the app shows one caption for all of them. |

## Open questions for PR 3

The last review of this document (round 5, at `34cda6d7`, against OpenClaw `6da6f8bf7de`) asked for changes. The review cap was reached, so the findings were listed here and not fixed. Each rule they contradict is marked "(open question N)" where it stands.

The [v1 scope](#v1-scope-supersedes-the-machinery-below) settles each of them. The first bullet of each item says how: resolved by v1, moved to PR 4, or deferred to #861/#862. The problem, the place and the test are kept for the PR or issue that takes the item.

| Question | v1 |
|---|---|
| 1, 2, 8 | Moved to PR 4 (app side) |
| 3, 7 | Resolved by v1 |
| 6 | Resolved by the v1 attachment-only rule. The release from a waiting list is deferred to #862. |
| 4, 5, 9 | Deferred to #861/#862 |

**v1 requirement, kept: the restart, Stop and override check against a real OpenClaw.** Before the v1 host change merges, a test runs on the plugin path against a throwaway OpenClaw, never the owner's Gateway. It shows three things.

- Restart: a native follow-up that waits in OpenClaw is restarted. The message runs at most once across OpenClaw's native recovery and the existing sweep, and is not lost. A native recovery alone, with no second run, passes. If the message runs twice or is lost, the PR stops and reports.
- Stop: the current run is interrupted. Queued messages are not withdrawn and run afterwards. The transcript gains no `/stop` user row and no acknowledgement row.
- Override: on a throwaway OpenClaw set to `interrupt`, an attachment-only Queue message and a Steer message sent during a run do not abort that run, and the Queue message runs afterwards with its media.

1. **Automatic resend to an old host.**
   - v1: **Moved to PR 4.** The fix is in app code, and its test lands with that code.
   - Problem: the new app still resends a message by itself when it was first sent without a `mode` and the old host could not confirm delivery. The app must store the attempt whether or not the message has a `mode`, keep `unknown`, and ask for a manual "Send again". The cached `.queued` status of an older client proves nothing, because the old outbox calls `send` before it saves `.sending`.
   - Where: Replay ("No automatic resend"); UX, "Old host"; Compatibility, row "New / Old"; Acceptance checks, Swift, "No automatic resend"; `apps/ios/Sources/Client/AppModel.swift:960`.
   - Test: a mode-less message whose delivery an old host did not confirm is not sent again after a reconnect or a relaunch, and shows `unknown` with "Send again". The same after an upgrade from an older client that left the message as `.queued`. This is PR 4's only criterion for the case. Every older line that expects "resent as today" is superseded and marked so.

2. **The Share extension bypasses the outbox guarantee.**
   - v1: **Moved to PR 4.** The fix is in app code, and its test lands with that code.
   - Problem: Share sends in the device default mode through its own sender. That sender calls `connection.send(message)` on every session open once the attachment is uploaded, and again on a completed upload acknowledgment. A lost `delivered` and a reconnect can send the same message with a mode twice.
   - Where: UX, "Voice and the Share extension"; `apps/ios/Sources/YorozuShare/ShareSender.swift:100`.
   - Test: two session opens after one send from Share, and its handoff to the app, transmit the message once.

3. **An indeterminate steer is reported as `started`.**
   - v1: **Resolved by v1.** The host reports an outcome only after OpenClaw's call returns. A result that does not say what happened is reported as `accepted`, never as `started`. `started` needs the own-run start recorded during the dispatch. A queue-full refusal, read from the queue disposition and not from text, is `dropped` with reason `queue-full` and gets no `run_started`. With no per-item cancel there is no "Already started" answer to get wrong. The test below holds with `accepted` in place of `unknown`.
   - Problem: the state table takes a dispatch that returns without `deferredToActiveRun` as proof of an own turn. OpenClaw records an unconfirmed native injection as `skipped/question-response-indeterminate`, forbids replay and also leaves `deferredToActiveRun` out. A cancel would then get a false "Already started". `started` needs positive evidence of an own run, an indeterminate delivery must be stored as `unknown`, and a confirmed queue-cap refusal must be `dropped`.
   - Where: `inputs.ts` state machine, row "Mode steer, dispatched: the dispatch returns with no deferral"; `openclaw/src/auto-reply/reply/agent-runner-steer-adoption.ts:430`; `openclaw/src/auto-reply/reply/dispatch-from-config.finalize.ts:623`.
   - Test: a steer whose injection receipt is lost ends as `unknown`, never `started`, and a cancel for it is not answered "Already started". A confirmed queue-cap refusal ends as `dropped`.

4. **Stop can miss a recovered message between the retry-store delete and admission.**
   - v1: **Deferred to #861/#862.** In v1 Stop interrupts the current run only and withdraws no waiting or recovered message, so this race does not exist.
   - Problem: the design says a failed delete means the worker already admitted the message. The worker can instead delete the entry, see a shutdown and register it again without dispatching. On the dispatch path, routing can also await a lookup before admission. Stop then finds no retry entry and no controller, and the message runs later. Stop must be coordinated with the worker's claim, through re-registration or admission.
   - Where: Ledger and formal model, "A recovered message is cancelled like any other", step 3; `plugins/openclaw-yorozu/src/retry.ts:43`; `plugins/openclaw-yorozu/src/hermes-turn.ts:723`.
   - Test: Stop while the worker is paused right after its delete withdraws the message. The same with a shutdown in that window.

5. **The failed-write recovery rule assumes `requeued` reached the disk.**
   - v1: **Deferred to #861/#862.** v1 has no cancel of a recovered message and leaves the durability path as it is today, so the rule is not relied on.
   - Problem: the sweep registers the retry copy first, then writes `requeued: true` through a writer that swallows failures. If that write fails, Cancel deletes the copy, and its outcome write fails too, the next boot still sees the original body as eligible for a requeue. The design promises that nothing can run in this case. It needs a confirmed recovery marker on disk before it relies on one.
   - Where: Ledger and formal model, "A recovered message is cancelled like any other", step 2, and the rollback row "Requeued, then cancelled"; `plugins/openclaw-yorozu/src/ledger.ts:254`; `plugins/openclaw-yorozu/src/ledger.ts:60`.
   - Test: the `requeued` write fails, the cancel's outcome write fails, then a restart. The message does not run.

6. **An attachment-only Queue message is unprotected against an external run.**
   - v1: **Resolved by the v1 attachment-only rule.** An attachment-only Queue message sent during a run must never interrupt that run and must never be lost. It goes out with its files, no command and `replyOptions.queueModeOverride: "followup"`, so it does not inherit the session's mode. A Steer message carries `queueModeOverride: "steer"` the same way, also next to `/steer`. The override is OpenClaw-internal and has no export to test for: the host offers Queue only where OpenClaw has the `followup` chat command, which works through the same override (v1 scope). v1 has no host waiting list and no release, so the release problem below cannot occur. The release and its test are deferred to #862, with Story 15 and the waiting-list prescription of S1.
   - v1 test (plugin, stubbed dispatch, in #866): an attachment-only Queue message sent during a run on an `interrupt` host keeps its file, carries `queueModeOverride: "followup"`, and the running turn is not aborted. A Steer for a run that is still preparing carries `queueModeOverride: "steer"` and is not aborted either. The real-host check below confirms that OpenClaw honours the override.
   - Problem: a run the plugin did not start can be live at a release. A release without text uses no `/followup`, so it takes the effective OpenClaw mode. On `interrupt` it can abort that run. On `collect` it lacks the individual-drain flag and can be joined with other inputs into one turn. Holding back later Yorozu dispatches does not guard a backlog OpenClaw already has. Such a release needs a follow-up guarantee at admission, or must stay held until admission is exclusive.
   - Where: Host mapping, "Release" and "Bound"; `openclaw/src/auto-reply/reply/agent-runner-run.ts:144`; `openclaw/src/sessions/session-controller.mailbox-dispatch.ts:103`; `openclaw/src/auto-reply/reply/get-reply-run-queue.ts:34`.
   - Test (deferred, #862): one acceptance test that combines an external run with an attachment-only release, under `collect` and under `interrupt`. The run is not aborted, and the message gets its own turn.

7. **The cancel state machine relies on the wrong callback for an ordinary claimed follow-up.**
   - v1: **Resolved by v1.** There is no per-item cancel, and no outcome is taken from an adoption callback. The cancel state machine itself is deferred to #861, which takes the test below.
   - Problem: OpenClaw's drain calls `onCancellationRetired()` for the non-owner members of an adopted aggregate. A single follow-up is its own aggregate owner, so the callback does not fire for it. The table has no `cancel pending` transition for its actual `onAgentRunStart`, and no cancel transition for a dispatched steer whose result is still pending. The actual start, or the confirmed injection, must resolve these races.
   - Where: `inputs.ts` state machine, the "cancel pending" rows; `openclaw/src/auto-reply/reply/queue/drain.ts:149`.
   - Test: a single follow-up claimed just before Cancel is answered `started`. A steer cancelled while its injection receipt is pending is answered by the confirmed result, never by a guess.

8. **Wrapping every text message breaks the sign-in commands.**
   - v1: **Moved to PR 4.** The existing control-command route is kept, and the test lands with the app code.
   - Problem: the app sends `/login` and the sign-in `/stop` through the ordinary `send`. Under the mapping, `/login codex` becomes `/steer /login codex` or `/followup /login codex`. OpenClaw checks the login handler before the wrapper handlers and returns at the first match, so the rewritten text misses the login command. The existing control-command route must be kept.
   - Where: Host mapping, "A Steer message with text is dispatched at once" and "Release"; `apps/ios/Sources/Client/AppModel.swift:400`; `openclaw/src/auto-reply/reply/commands-handlers.runtime.ts:54`; `openclaw/src/auto-reply/reply/commands-core.ts:72`.
   - Test: sign-in and its cancellation work with a host that lists `input-modes-1`.

9. **Non-blocking: the recovered-payload test cannot connect before the sweep.**
   - v1: **Deferred to #862.** Snapshots of waiting items are not part of v1, so the test is not either.
   - Problem: the test asks a second device to connect before the startup sweep. Channel startup awaits `openLedger`, which awaits that sweep, so no device can connect then.
   - Where: Acceptance checks, Plugin, "Recovered payload"; `plugins/openclaw-yorozu/src/channel.ts:120`; `plugins/openclaw-yorozu/src/runs.ts:31`.
   - Test: make the pre-sweep assertion a ledger-level check, and keep the two post-sweep cases as device checks.

## Compatibility

> **Partly deferred (v1):** the tray, `input_cancel` for queued items, `input_query`, the 10-item limit and the rollback table are deferred to #861/#862. In v1 every queued message is in OpenClaw's backlog, under OpenClaw's cap.

All three combinations are tested, and the two mixed ones each get one on-screen run.

| App | Host | Behaviour |
|---|---|---|
| Old | New | The app sends no `mode`, so its messages take today's path: OpenClaw's default, no limit, no refusal, no `input_state`. The lifecycle fixes (causes 4 and 5) still help. |
| New | Old | The host does not list `input-modes-1`. The app shows no chip, menu, Stop or tray, and sends no `mode`, `input_cancel` or `input_query`. A message first sent without a mode is not resent by the app: an unconfirmed one becomes `unknown` with "Send again" (open question 1; the earlier "resent as today" is superseded). A message that carried a mode, sent before a host downgrade, is never resent: if it is unresolved it becomes `unknown`. |
| New | New | Everything in this document. |

- Protocol version 3. No relay change. No edits under `apps/relay` or to the key-exchange files.
- Browser peers are unchanged: they do not list the capability and may send only three-field messages (`hub.ts:327`).
- An old app next to a new one: the new app's tray does not show the old app's waiting messages, and Stop does not withdraw them. Cause 9 (OpenClaw's own cap) stays as today for those messages.
- Known limit: a Steer message that fell back waits in OpenClaw's backlog, next to the messages without a mode. OpenClaw's cap of 20 applies to that backlog as today. At most 10 fallen-back steers can wait (the limit), so the cap is reached only when an old app adds 11 or more messages to the same backlog. A Queue message is never in that position (Host mapping).
- A rollback of the host is safe without draining anything first. An older plugin ignores `mode` and the optional ledger field `input`, and `RunRecord.state` means what it meant before. The rollback table under Ledger has every case, and PR 3 tests each.

## Decisions

> **Partly superseded (v1):** the [v1 scope](#v1-scope-supersedes-the-machinery-below) replaces the per-item cancel of D2, the 10-item cap in D5, the withdrawal in D6, and D7, D8, D10 and D12, and the rows "confirmed cancel", "serial admission" and "no locked message". They are deferred to #861/#862.

D1 to D14 were settled by Yorozu (the agent) in the spec. The rows after them came later.

| Label | Decision |
|---|---|
| D1 | Two user modes only: Steer and Queue. `collect` and `interrupt` are not exposed. Stop followed by Send covers the second. |
| D2 | Queue maps to OpenClaw `followup`, so each message gets its own turn. Cancelling one alone is not part of v1; it moved to #861. |
| D3 | The default is Steer, with a per-device setting. |
| D4 | A message without a mode behaves as today. |
| D5 | No OpenClaw config changes. The app caps waiting messages at 10 per conversation. |
| D6 | Stop aborts the run and withdraws the waiting messages. No exception for a message recovered after a restart. |
| D7 | Edit is cancel plus send again at the tail. |
| D8 | Waiting messages live in a tray, not in the transcript. |
| D9 | Protocol version 3, capability `input-modes-1`, events gated per device. |
| D10 | Hermes-routed conversations ignore the mode and show waiting. |
| D11 | No cryptography or relay change. |
| D12 | State is replayed on session open and with history. |
| D13 | The Gateway WebSocket API is not used. The plugin works in-process. |
| D14 | YOR-19 is not duplicated. A test proves queued replies survive the cursor. |
| Owner, 2026-12-06 00:53 JST | While the agent is working, plain Send steers. Long-press (iOS) or Option+Return (Mac and iPad keyboards) queues. The per-device Settings row that flips the default stays. This closes the spec's one open question and confirms D3. |
| Yorozu (the agent), 2026-12-06, no automatic resend | The app never sends a message that carried a mode again by itself. What cannot be confirmed is `unknown`, shown with a manual "Send again". An earlier draft resent automatically inside a 12-hour window and kept ledger records that long; both are removed. With them go review round 4's findings 1, 2 and 6, which all needed an automatic resend. |
| Yorozu (the agent), 2026-12-06, confirmed cancel | The host answers `cancelled`, to Cancel or to Stop, only after the outcome is confirmed on disk. Otherwise it answers `unknown`. |
| Yorozu (the agent), 2026-12-06, serial admission | Queue messages wait in the host's own list. OpenClaw gets one at a time, into an idle conversation. |
| Yorozu (the agent), 2026-12-06, no locked message, no `/stop` fallback | A message recovered after a restart can be cancelled, and Stop stops it. Stop uses the plugin's own abort handles only. |

## PR sequence

> **Partly deferred (v1):** PR 3's content is cut to the [v1 scope](#v1-scope-supersedes-the-machinery-below). The waiting list, cancels, snapshots, queries, the ledger field and the limit of 10 move to #861/#862. PRs 4 to 6 follow the v1 scope.

Release triggers, checked in the workflows: `release-host.yml` runs on `plugins/openclaw-yorozu/**`. `release-mac.yml` runs on `apps/**` (except web, relay, mcp and windows), `packages/**`, `plugins/**` and `scripts/**`. `release-ios.yml` runs on `apps/ios/**`, `packages/**` and the upload and version scripts. `windows-installer.yml` runs on `apps/windows/**`. On a push to `main` it attaches the installer to the beta release with the matching version, and skips the attach when that release does not exist yet or is a draft (`apps/windows/ci/attach-beta.sh:134-148`). A change only under `docs/designs` starts none of them.

Prerequisite: the YOR-19 host fix (`history.ts:250`) merges first, or this work is stacked on it. No rebase, amend or force-push.

| PR | Content | Paths | Starts |
|---|---|---|---|
| 1 | This document and the spike results. | `docs/designs/**` | Nothing |
| 2 | Host lifecycle fix with no wire change, for causes 4 and 5. A deferred message no longer ends typing, activity or ledger state of the running turn. `runningTurns` per message. Helps old apps at once. Tests first. | `plugins/**` | Host release, Mac release |
| 3 | Host input modes: `input-modes-1`, `message.mode`, `input_state`, `input_cancel`, `input_snapshot`, `input_query`, the optional ledger field with its body, the plugin's waiting list with serial admission, confirmed ledger writes for cancels, the cancel-pending rule, cancel of a recovered message through the retry store, mapping, abort handles, the Stop proof on a mixed backlog, the restart test, the rollback test, the limit of 10. Takes effect only after a Gateway plugin reload, which needs the owner's go. | `plugins/**`, `docs/ios-relay-contract.md`, `docs/formal/run-ledger/**` | Host release, Mac release. The contract edit needs the help content regenerated; the website deploy starts only if that regeneration changes `apps/mcp/src/**` or `apps/web/**` (`deploy-web.yml` paths). |
| 4 | Swift wire and model: YorozuWire types, the app model's state machine, the store write that reports its result, the outbox with the first-attempt mark on disk before anything is sent, no automatic resend of a message that carried a mode, pending cancels, the stored `unknown` state, snapshot handling and batched `input_query`, capability gate, settings key. No visible change; the PR says it is an invisible release. | `packages/**`, `apps/ios/**` | iOS release, Mac release |
| 5 | iOS and Mac UI: composer chip and menu, Stop, tray, steer caption, Settings row, Mac keyboard. Verified in the app as used on iPhone, the iPhone Duo layout and Mac. | `apps/ios/**`, `packages/**` | iOS release, Mac release |
| 6 | Windows core and UI, after the Tauri parity PRs. | `apps/windows/**` | Windows installer. Attached to the matching versioned beta release if it exists and is not a draft; otherwise the attach is skipped. |

- Merges and releases are not part of the brief. Coder reports each green PR and the owner's go decides, for every PR here. PR 6 is not covered by the owner's blanket go for the Tauri rewrite PRs: it adds a feature and attaches a Windows beta, so it needs its own go.
- Every PR and every review starts in a fresh session. The author of a PR is never its reviewer.

## Acceptance checks

> **Partly deferred (v1):** the checks for serial admission, the host list, cancels, snapshots, queries, recovered messages, rollback and the limit of 10 are deferred to #861/#862. The checks for attachment-only messages that wait are deferred to #862. The v1 checks are the mode mapping with `queueModeOverride`, the outcome rules (sent after the dispatch returns; `accepted` for an ambiguous result; `started` only on the recorded own-run start), at-least-once `input_state` per message id, `handled`, the attachment-only rule, `dropped` for `queue-full` and `queue-evicted` only after a durable ledger write, notices recognised by structure, the per-backend `inputModes`, the Hermes rule, and the restart, Stop and override check against a real OpenClaw. The one Stop criterion everywhere: the current run is interrupted, and queued messages run afterwards. A bullet below that disagrees with a v1 check is marked.

Plugin (`cd plugins/openclaw-yorozu && node --test 'test/*.test.ts'`):

- Table test over mode (steer, queue) × state (idle, busy) × outcome. For steer: own turn, deferred steer, steer fallback with each reason. For queue: started when idle, held when busy, released into its own turn, released behind a run the plugin did not start. It checks the exact `input_state` events, `delivered`, `run_started`, typing, activity and ledger writes.
- No mode, same table: the events are today's, no `input_state` is sent to any device, and the record has no `input`.
- A deferred message never sends `typing: false` or activity `gone`, `done` or `settled`, and never writes the run owner's ledger record, while its conversation has a live run.
- Settlement, one test per row of the settlement table.
- Stale `runningTurns`: after a queued follow-up's run ends, the entry is gone, `/login` is not "busy", and a later message-tool reply is keyed to its own turn.
- `steering-unavailable` appears only for mode `steer`: with a deferred follow-up, or for a held attachment-only message. Mode `queue` gives `waiting` with no reason.
- Serial admission. Three Queue messages arrive during a run. None is dispatched while the run is live, and each is answered `waiting` with its position. After the run's terminal outcome the head is dispatched alone and starts its own turn. The next one is dispatched only after that turn has started and the conversation is idle again. The order holds, and each message gets its own turn and its own answer. A Steer message and a message without a mode that arrive during a release are dispatched right after it, and neither is refused.
- Mixed senders across OpenClaw's cap of 20. One live run, 10 Queue messages from a capable device and 21 messages without a mode from a device without the capability, interleaved. Every Queue message runs as its own turn, in order. None is merged into another turn and none is dropped. OpenClaw's backlog never holds more than one Queue message. The messages without a mode are admitted and treated as today, including OpenClaw's own cap among themselves.
- Released behind a run the plugin did not start: the dispatch returns `"followup"`, the message is `waiting`, and the plugin dispatches no other message of the conversation until it starts.
- (Deferred, #862. The v1 check is the v1 test of open question 6.) Attachment-only message mid-run, with mode `steer` and with mode `queue`: the host answers `waiting`, no command is used, and the active run gets no injection. After the run's terminal outcome the message runs as its own turn with its media, a bare transcript row and no usage reply. Its release never returns `deferredToActiveRun`, also when a Steer message arrives during the release. The same on a host whose default mode is `interrupt`: the active run is not aborted. Text, attachment-only, text, all queued, start in that order. A held message counts toward the 10. A held record from an earlier boot is requeued once.
- Attachment-only message mid-run with no mode: dispatched as today.
- Cancel one message in the plugin's list: `cancelled` is sent after the ledger write is confirmed and not before, nothing is dispatched for it, the order of the others holds, and the active run continues.
- Cancel one message that waits in OpenClaw (a steer that fell back): only it is withdrawn. `cancelled` is sent after `onAbandoned()` and `onSettled()` and after the outcome write, and not before.
- Cancel races: a cancel before the enqueue, and a cancel between claim and start. When `onCancellationRetired()` fires, the answer is `started` or `steered` and no `cancelled` is ever sent for that message. When neither callback fires and the conversation becomes idle, the answer is `unknown`, and it is recorded.
- Failed write, then restart, with a ledger store whose write the test fails. (a) Cancel of a message in the list: the answer is `unknown`, never `cancelled`; the message is still in the list and runs once. With a restart in place of the release: it is requeued once and runs once, never twice. (b) Cancel of a message in OpenClaw, first write fails: the controller is not aborted, the answer is `unknown`, the message runs once. (c) The same, and the outcome write fails after OpenClaw confirmed: the answer is `unknown`; after a restart the record becomes `unknown` and the message does not run. (d) The same three under Stop.
- Cancel for an id the ledger does not have: the answer is `unknown`, without `mode`, never `cancelled`. The transcript is not read. The answer is recorded: a second `input_cancel` and the next snapshot give `unknown` again. A case from review: a message runs, its conversation is deleted, its record ages out, and a Cancel arrives; the answer is `unknown`.
- Cancel before the message. An `input_cancel` arrives for an id, then the message with that id. The cancel is answered `unknown` and recorded. The message is a duplicate claim: it is not run, and its sender gets `unknown`. Then with the `unknown` write failing: the cancel is still answered `unknown`, and the message that arrives afterwards runs as a normal new message with its normal events.
- Repeated cancel: an `input_cancel` for a message that is already cancelled, dropped, started, steered or unknown, also after its run finished, is answered with the recorded outcome and changes nothing.
- Recovered message. A waiting message is requeued by the restart sweep. An `input_cancel` between the sweep and the retry tick deletes the retry-store entry, writes the record and is answered `cancelled`; the message never runs, also when the previous plugin build's retry worker runs afterwards. An `input_cancel` whose delete removes nothing, because the worker took the entry first, takes the ordinary path and the message runs at most once. Stop in each window withdraws the message. With the ledger write failing after the delete: the answer is `unknown`, and the message runs neither now nor after another restart.
- Duplicate copy: a copy of a message whose record says `cancelled` is not run, and the sending device gets `cancelled`.
- (Deferred, #861. The v1 Stop check is under Open questions: queued messages are not withdrawn and run afterwards.) Stop on the plugin path, with a mixed backlog: a live run, two messages with a mode in the plugin's list, one steer that fell back and waits in OpenClaw, and two waiting messages without a mode. The run stops. The three messages with a mode are `cancelled`. Both messages without a mode run afterwards, in order. The transcript has no `/stop` user row and no acknowledgement row, and no acknowledgement is delivered. The same with a run owner that carries no mode. No `/stop` is dispatched in any case.
- Cancel too late: the answer is `started` or `steered`.
- Restart, against a throwaway OpenClaw: a follow-up that waits across a restart runs at most once across OpenClaw's native recovery and the existing sweep, and is not lost. A native recovery alone, with no second run, passes.
- Restart sweep, one test per row of the Restart table: requeued once with its mode, listed as `waiting`, and cancellable; transcript `found` gives Interrupted and no second run; already requeued gives Interrupted; cancel pending gives `unknown` and no run, once with transcript `missing`, once with `found` and once with `unreadable`. No message logs `run started` twice. Interrupted is not sent when a reply already exists for the message or its session is gone; the record is settled instead.
- Recovered payload: a waiting message with text and an attachment, then a restart. A second device opens the conversation at three moments: before the sweep, after the sweep and before the retry tick, and after the tick but before the recovered turn starts. Each time its per-conversation snapshot carries the text and the attachment refs, read from the ledger body. (open question 9)
- Ledger: a record without `input` loads and sweeps as today.
- Rollback, one test per row of the rollback table, with the previous plugin build's sweep and retry worker. In particular: a `handed` record with a pending cancel is not requeued and does not run; a waiting record runs once; a requeued and then cancelled record does not run.
- Replay, two devices. Device A queues two messages with an attachment and goes offline. Device B connects and opens the conversation: its per-conversation snapshot carries both with text and attachment refs, and B can Edit one. B cancels the other. A reconnects: its session-open snapshot lists the cancelled one in `ended`, and lists it again on the next reconnect. When nothing waits, the snapshot is sent with empty lists and both trays are empty.
- Snapshot bounds. Session open with more than 100 waiting entries across conversations: one frame of at most 64 KiB, `more: true`. An `input_query` naming a message cancelled while the device was offline returns its outcome in one frame, and no history request is involved. One conversation with 10 waiting messages whose text together is larger than a frame: the per-conversation snapshot is one frame under 192 KiB, each entry at most 16 KiB with `truncated` set, and all 10 are listed.
- Query batches. An `input_query` with 50 ids is answered with `queried` holding those 50. One with 51 ids is answered for the first 50 only, and `queried` holds only those. A named id without a record is in `queried` and in neither list. A query writes no ledger record.
- Content cap on the live path: an `input_state` `waiting` for a message over 16 KiB is truncated the same way.
- Capability gating: a device without `input-modes-1` receives no `input_state` and no `input_snapshot`.
- Limit. The eleventh waiting message that carries a mode is refused with `dropped` and reason `queue-full`. With 10 such messages waiting, a message without a mode from a device without the capability is admitted as today: it gets `delivered`, it is not refused, and it runs.
- History: a queued turn's final reply, and a message-tool send during it, come back for `after` set to the cursor before them. `historyPage` returns no row for a waiting message.
- The formal job passes: model and code in sync.

Swift (the app's unit tests, Swift Testing as in the repo):

- State machine: sending, accepted, waiting, started, cancelled, dropped, unknown. `accepted` is decoded and is never shown as started. Tray order. The limit of 10. Cancel of a never-attempted `.queued` message is a local discard with nothing sent. Cancel of an attempted message sends `input_cancel`, shows "Cancelled" only on the host's `cancelled`, shows "Already started" on `started`, and is sent again after a reconnect. An `input_state` without `mode` and with state `unknown` is decoded and applied. (Deferred, #862: an attachment-only message composed mid-run is sent with mode `queue` and shows that it waits.) With an old host the picker and tray are hidden, and no `mode`, `input_cancel` or `input_query` is sent. A message first sent without a mode is not resent by the app: an unconfirmed one shows `unknown` with "Send again" (open question 1; the earlier expectation "resent as today" is superseded). Unknown `input_state` values are ignored.
- First attempt, with a store whose write the test delays or fails, and a connection whose `send` the test suspends. (a) No upload and no `send` happens before the write of the first-attempt mark has succeeded. (b) Write failed: nothing is uploaded or sent, the message is still never attempted, shows as not sent, and Cancel discards it locally. (c) The app is relaunched at any point after the mark: the message is restored as `.sending` with its first-attempt time, never as `.queued`, has no local discard, and is not sent again. (d) An upload fails and the outbox runs the attempt again in the same process: the first-attempt time and `.sending` are unchanged, and `send` is called once.
- Cancel after the first attempt started. (a) During the first upload: nothing is discarded, `input_cancel` is sent, the row shows "Cancelling…", and `send` is never called for the message. (b) During the preflight of a retry, in the uploads and before `send`: the same. (c) While `send` is suspended: the same, and the message is not sent a second time. (d) The connection changes before `send` returns: the message stays `.sending`, the pending cancel survives, and on the next session open `input_cancel` goes out before the outbox and the message itself is not sent. (e) Offline: the pending cancel is stored and goes out on the next session open. (f) With a host that does not list the capability: the message becomes `unknown` at once and the row stays with "Send again". (g) A `waiting` answer that arrives after the cancel was sent ends the pending cancel: the row is an ordinary tray row and Cancel works again.
- Snapshot: pending cancels go out first, then the snapshot is applied, then the outbox runs. A per-conversation snapshot removes the tray rows it does not list. A session-open snapshot with `more` removes nothing.
- Query batches. 120 unresolved messages in one conversation lead to three queries of 50, 50 and 20 ids. An answer resolves only the ids in its `queried` list: listed ones get their state, the others of that list become `unknown`. With the second answer withheld, its 50 messages stay unresolved and none becomes `unknown`. A snapshot that was not asked for never makes a message `unknown`.
- No automatic resend. In each case the device sends nothing for the message, shows "Couldn't confirm what happened to this message" and never "Cancelled", and "Send again" sends a new id. (a) A sends and loses its session before `delivered`; the host never got the message; A reconnects. (b) The same, and B cancelled the message, and the host's record is gone by the time A reconnects: evicted at the count limit and the host restarted, or expired. (c) A relaunches after `send` and reconnects to a host with no record. (d) A reconnects to a host that does not list `input-modes-1`. Superseded (open question 1): an earlier draft added a contrast here, in which a message first sent without a mode was resent automatically in (a) and (d). That is no longer a test to pass. PR 4's criterion is the opposite: such a message is not sent again by the app either, in (a), (c) and (d) and after an upgrade from an older client that left it as `.queued`. It shows `unknown`, and only a manual "Send again" sends it.
- `unknown` is stored: it is shown after a relaunch, the outbox never sends that message, and a later host event for it, or its user row in history, replaces the state.
- A truncated waiting entry has Cancel and no Edit on a device that did not send it.
- The Settings default is Steer, and a per-send override resets after one message.

App as used (iPhone 17 simulator, the iPhone Duo layout and the Mac target on screen; a recording and frame strips as for #815), against a scripted host with a long run:

1. Steer mid-run: the caption goes "Steering…" then "Steered into the current task", and the final answer addresses both messages.
2. Queue two messages: the tray shows two, "1st of 2". Edit one, cancel one. The remaining one starts when the run ends and moves into the transcript with its answer under it. (In v1 there is no tray, Edit or Cancel, #861/#862: both queued messages run in order after the run, each with its own answer.)
3. Steer fallback: the tray with the fallback caption.
4. (Deferred, #862.) Attachments without text mid-run: the chip shows "Queue", the message waits in the tray and runs after the run.
5. Stop: the current run ends. A message queued before Stop is not cancelled: it runs afterwards and its answer appears under it. (Withdrawing queued messages on Stop is deferred, #861.)
6. Background and force-quit while waiting: reopening shows the tray and the final replies.
7. Airplane mode: Cancel is disabled with a reason, then recovers.
8. Reduce Motion, and VoiceOver labels on the tray.

Each run reports its first-frame and final-frame state.

Real host, by the owner after the Gateway reload, from a script Coder writes into the PR: send a long task; steer once; queue once; background until done; force-quit; reopen. Everything is at the bottom, in order.

Windows: `cargo test -p yorozu-windows`, including decoding of `InputSnapshot` with `more` and of `InputState` with `unknown`, without `mode` and with `truncated`, of `InputSnapshot` with `queried`, encoding of `InputQuery`, and the reconnect test of the Windows section; the conformance run against the real Node relay; installer CI green; a screenshot from the CI artifact showing chip, menu and tray.

Compatibility: old app with new host, and new app with old host, each verified by test and by one on-screen run. The post-quantum handshake is unchanged.

## Risks

> **Partly deferred (v1):** the rows about the plugin's list, cancels, withdrawals, held attachment-only messages, snapshots, queries and the count of 10 belong to #861/#862. The restart row follows the v1 criterion. In v1 OpenClaw's own cap applies to every queued message, and reaching it gives `dropped` with reason `queue-full`. The attachment-only row is answered in v1 by `queueModeOverride` (v1 scope).

| Risk | Mitigation or check |
|---|---|
| The `/followup` and `/steer` command route puts the command text in the transcript, or behaves differently when idle | S1 decides before any code merges. If it fails and no typed override exists, PR 3 stops and the question goes back to Yorozu (the agent). |
| Aborting one waiting message's signal also aborts the active run | S2. If so, single cancel is not offered and only Stop ships. |
| "Steered" confirms the injection, not that the model acted on the message (S5) | The caption says "Steered into the current task" and no more. The host has no signal for the model's reaction and sends none. |
| Stop built from the plugin's own abort handles is unproven, and may not stop the run or may leave rows | PR 3 proves it on the plugin path, on a mixed backlog, before anything ships. There is no `/stop` fallback, because `/stop` would also clear the messages without a mode. If the proof fails, PR 3 stops and reports. |
| A cancel races with adoption, and the app shows "Cancelled" for a message that runs | The host sends `cancelled` only after OpenClaw confirms the withdrawal. The app shows it only on that event. Tests cover a cancel between claim and start. A cancel that no callback resolves ends as `unknown`. |
| The host answers `cancelled`, the ledger write fails, and a restart runs the message | The host answers `cancelled` only after the write is confirmed on disk. A failed write is answered `unknown`, and the message stays where it was. Tested with a failing write followed by a restart. |
| An attachment-only message cannot take a command, so OpenClaw's default would decide: a steer, or on some hosts an interrupt | It is never dispatched into a busy conversation. It waits in the plugin's list and is released into an idle conversation. Tests cover the release, also on a host whose default is `interrupt`. If they cannot pass, PR 3 stops. |
| OpenClaw's cap of 20 with `summarize` folds a Queue message into another turn when old and new apps share a conversation | Queue messages wait in the plugin's list and reach OpenClaw one at a time, into an idle conversation. Tested with 10 Queue messages and 21 messages without a mode. |
| A run the plugin did not start is live at a release, and the released message is deferred | It waits in OpenClaw alone: the plugin dispatches no other message of the conversation until it starts. It can still be cancelled through its controller. Tested. |
| A Cancel lands while the message is being transmitted or retried, or the app is killed right after the send, and a local discard deletes a message that reached the host | The app writes the first-attempt mark to disk, and waits for the write to succeed, before it uploads or sends anything. The mark is never cleared. From then on Cancel goes to the host or ends as `unknown`, and the row stays. Tests delay and fail the write, relaunch, and cancel during a retry's preflight. |
| A message is sent again after the host forgot that it was cancelled | The app never sends an attempted message again by itself. A message the host has no record of is `unknown`, and only the owner can send it again. |
| A message that left the device but never reached the host is not retried | It shows as `unknown` with "Send again". This is the cost of never resending, and it is accepted: a second run behind the owner's back is worse than one more tap. |
| The host is asked about a message it has no trace of | It answers `unknown`, never `cancelled`. For a cancel it records the answer. The app stores it and offers "Send again". |
| The retry store runs a requeued message that the ledger says was cancelled | Cancel and Stop delete the retry-store entry first, the same way the retry worker takes it, and write the ledger after. Tested with the previous build's sweep and worker. |
| [restart-interrupted-turns.md](restart-interrupted-turns.md) treats OpenClaw's follow-up queue as process memory and requeues a handed, never-started message once. OpenClaw's own docs describe queued turns as durable (`docs/concepts/queue.md:58-64`). S4 shows the transcript cannot tell which is true for a waiting message. If both act, it runs twice. | The sweep treats the mailbox as lost and requeues once at most (Restart). PR 3 first tests the v1 criterion: the message runs at most once across native recovery and the existing sweep, and is not lost. If it runs twice or is lost, PR 3 stops and reports. The formal model is updated in the same PR and no invariant is weakened. |
| A host restart loses the per-message abort handles | A cancel request is written to the ledger (`input.cancel`) before the abort. After a restart a message with a recorded cancel is never run and is answered `unknown`, because the host cannot prove the withdrawal. Covered by the sweep tests. |
| A requeued record loses its body, and the tray has no text for a recovered message | A waiting input's record keeps its body across the requeue write. Replay reads the ledger body only. Tested with a second device opening before the recovered turn starts. |
| A rollback meets a pending cancel and the older sweep runs the cancelled message | A pending cancel is written with `requeued: true` and no body. The older sweep never requeues that shape, and the retry store has no copy. Tested with the previous build. |
| A snapshot is too large for one frame | Session-open snapshots carry no content and stop at 64 KiB. Waiting content is capped at 16 KiB per entry, so a conversation's snapshot stays under 192 KiB. `more` and `input_query` reach the rest. Tested on both paths. |
| One conversation has more unresolved messages than one query can name | The app asks in batches of at most 50 ids. Each answer repeats the ids it covers, and absence counts only for those. Tested with 120. |
| The app's count of 10 and the host's count disagree across several devices | The host is the authority and refuses with `dropped` and `queue-full`. The app shows the row as not sent, with "Send again". |
| `input_state` is lost in a connection flap, or a device is offline when a message is cancelled | A snapshot on session open and after history (D12), with the recent outcomes for as long as the ledger has them. After that the app shows `unknown`. |
| An old app is used next to a new one | Its messages have no mode. They are not in the tray, not counted and not withdrawn by Stop. A steer that fell back shares OpenClaw's backlog with them. Named in Compatibility as a known limit. |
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
