# Failed-turn messages and Resend

- **Status:** draft
- **Brief:** product brief `20261129-1248-yorozu-yorozu-failed-turn-messages` (2026-11-29). The related brief `20261129-1248-yorozu-yorozu-restart-interrupted-turns` reuses Resend for its Interrupted row: a row that is not an error row, with its own item id, shown when a Gateway restart cuts off a turn.

## Problem

When a turn fails, the app shows "The agent run failed: " followed by the raw host text, up to 500 characters on most paths. On 2026-11-25 the owner saw:

> The agent run failed: SqliteIntegrityError: SqliteIntegrityError: SQLite integrity_check failed for … malformed inverted index for FTS5 table main.session_transcript_fts …

The text did not say what was wrong in plain words or what to do about it. The error carries no reason code, so the app can't explain it, and the failed row has no Resend, so the owner had to retype the message by hand once the host was fixed.

## Solution

Yorozu is an OpenClaw chat channel: a TypeScript plugin inside the owner's OpenClaw Gateway talks over the end-to-end-encrypted relay to client apps on iPhone, iPad and Mac (and a Windows app). The Gateway runs on the owner's host. This work changes the plugin and the iOS/Mac app. The relay is unchanged. The Windows app keeps working as it does today.

- The plugin sorts each failure into an optional **reason** (with a **provider** for an expired sign-in) and sends it next to the raw message, which stays as today except that `context_overflow` and `request_too_large` failures get a short explanation in front ([Wire](#wire)). Tagging a reason for display is not "classification" in the [owner decisions](../../OWNER_DECISIONS.md) sense: Yorozu still does not run its own agent classification.
- When the reason is present, the app shows a short localized sentence and the next step. If the next step is a command to run on the host, the sentence says "run the command below" and the command appears only in its own row with a **Copy** button, never inside the sentence. The raw text moves behind a **Details** disclosure.
- When the reason is absent (an older plugin, a peer that did not list the capability, or a failure that did not match), the app shows today's text ("The agent run failed: " + `message`), still with Resend on a `run_failed` row. In this document "today's text" always means that string built from the `message` received; for a `context_overflow` or `request_too_large` failure that `message` already starts with the plugin's explanation, so an older app or a peer without the capability shows the explanation too.
- Every `run_failed` row has a **Resend** button in the iOS/Mac app. Tapping it sends the original message again as a new message at the bottom of the conversation, and the failed row collapses to **Resent**.
- Resend is one shared action, `resendUserMessage`, so the later Interrupted row can call the same thing.
- The app never runs a host command. It only tells the owner what to run.
- Windows UI, a device that was offline at failure time, and a confirmation dialog are out of scope.

## User stories

1. As the owner, when the model's sign-in has expired, I want the row to name the provider (for example openai), show `openclaw models auth login --provider openai` with a Copy button, and tell me to tap Resend after, so that I can fix the login from a terminal without reading a stack trace. When no provider id is known, I want `openclaw configure` with a Copy button instead.
2. As the owner, when the agent's database on my host is damaged, I want the row to say it needs repair and show `openclaw doctor --fix` with a Copy button, so that I know the next step and can paste it on the host.
3. As the owner, when the model was unavailable or overloaded, or the request timed out, I want a plain sentence with what to do next and no command, so that I know to wait or check my host and then tap Resend.
4. As the owner, when the plugin could not tag the failure, I want today's raw "The agent run failed: …" text plus Resend, so that I still see the original wording and have a way to try again.
5. As the owner, I want the raw error text behind Details on every failed row that has a reason, so that I can still read or report it without it filling the chat by default.
6. As the owner using a newer app with an older plugin that sends no reason, I want today's "The agent run failed: …" text, so that the app stays compatible.
7. As the owner using an older app with a newer plugin, I want today's text, so that the plugin change is safe to ship first.
8. As the owner, I want Copy to put only the command on the clipboard, so that I can paste it straight into a terminal. When the command cannot be built safely, I want no Copy button.
9. As the owner, I want tapping Resend to send exactly one new message with a new id and the same text, attachments and reply target as the original, appended at the bottom, so that I don't retype anything.
10. As the owner, I want the failed row to stay in place, collapsed to "Resent" with no button, after I or another of my devices taps Resend, so that I am not offered a second Resend of the same failure.
11. As the owner, I want Resend disabled while the app has no session with the host, so that a tap does not queue a delayed send.
12. As the owner, I want Resend to happen only when I tap it, never by itself, so that I decide what gets sent again.
13. As the owner, when the resent message fails too, I want it to get its own failed row with its own Resend, so that each attempt is visible and retryable.
14. As the owner, I want the app never to run `openclaw doctor` or any other host command, so that repairs on my host stay in my hands.
16. As the owner, when Resend leaves out attachments that had already failed, I want the new message to say so ("1 attachment wasn’t resent"), so that I know which files did not go.
15. As the owner, I want a temporary failure that happens before any reply or tool call still to be retried by the plugin for about four minutes before any error shows, as today. A failure after a reply or tool is shown at once, and Resend then starts a new turn.

## Implementation decisions

### Product decisions already made

These come from the 2026-11-29 product brief, except where this spec notes a reversible default.

- Tagged failed turns show a plain-language reason and next step instead of raw text. The raw message is kept for older apps and sits behind Details on new apps.
- Visible copy (English source, Japanese in the string catalog, signed off on the PR). No sentence contains a command; the command sits only in the Copy row.

  | Case | Sentence | Command (Copy row) |
  |---|---|---|
  | `signin_expired` with provider | "Couldn’t sign in to PROVIDER. On your host, run the command below, then tap Resend." | `openclaw models auth login --provider PROVIDER` |
  | `signin_expired`, no usable provider | "Couldn’t sign in to the model provider. On your host, run the command below to sign in again, then tap Resend." | `openclaw configure` |
  | `host_db_damaged` | "The agent’s database on your host needs repair. On your host, run the command below, then tap Resend." | `openclaw doctor --fix` |
  | `model_unavailable` | "The model is busy or unavailable right now. Wait a minute, then tap Resend." | none |
  | `timed_out` | "The request timed out. Tap Resend to try again. If it keeps happening, check your host." | none |

  The database command is the one the brief specified; this spec does not claim that it repairs every form of database damage.
- Every `run_failed` row offers Resend. A tap sends a new message with a new message id and the original's text, attachments and reply target, appended at the bottom. The failed row stays, its error collapsed to "Resent". Resend is disabled with no session and never automatic. The four-minute auto-retry rule ([OWNER_DECISIONS.md](../../OWNER_DECISIONS.md), 2026-10-23) is unchanged. The restart-interrupted-turns brief reuses this Resend.
- The app never runs `openclaw doctor` or any other host command.

### Wire

The existing `error` event (kind `error`) with code `run_failed` gains two optional string fields in its `data` object, sent only to a peer that lists the capability `failure-reasons` in `peer_info` (a list each side sends of the features it supports). The plugin also lists `failure-reasons`, and omits both fields through the existing event-downgrade path when the client did not list it, including for a browser peer (the browser output path today forwards an `error` event unchanged, and the browser does not list this capability). The iOS/Mac app lists it. The Windows app does not list it in this work.

| Field | Values | When |
|---|---|---|
| `reason` | `signin_expired`, `host_db_damaged`, `model_unavailable`, `timed_out`, `context_overflow`, `request_too_large` | When the plugin tags the failure as one of these, and the peer listed `failure-reasons`. |
| `provider` | The provider id, lowercase, for example `openai` | Only with `signin_expired`, and only when a valid id is present. |

`message` keeps the raw text exactly as today, except that `context_overflow` and `request_too_large` failures put a short explanation before it ([Host tagging](#host-tagging)). Other error codes are unchanged. This follows [OWNER_DECISIONS.md](../../OWNER_DECISIONS.md) (2026-10-28): a sender uses new behavior only when the other side listed the capability. `presentation` and `replyTo` are also optional fields and are gated the same way. The 2026-11-29 brief said to gate if a reader is strict; gating here also satisfies that rule and the versioning rule. An old app shows the same text as today except for `context_overflow` and `request_too_large` failures: their explanation is part of `message`, not a gated field, so older apps show it too.

An app that does not recognise a `reason` value treats it as absent and shows today's text, built from `message` as received (including the size explanation where the plugin added one). The Swift and TypeScript error types gain optional `reason` and `provider` (absent when missing). Tests on those updated types show that unknown keys still decode and that a payload with the new fields decodes. A Windows decode test that proves the same is left to a later small PR: changing `apps/windows/core/tests/events.rs` in this PR would start the Windows installer release.

### Host tagging

The plugin builds every `run_failed` event in one place (`runFailed`). That builder tags the reason, or omits `reason` and `provider` if tagging throws. It is used at all three send sites:

1. **After a started run failed** — the run began, then threw. `message` is `String(error)`, with the size explanation in front for `context_overflow` and `request_too_large` (step 4 below), cut to 500 characters.
2. **Before a run started** — failure setting up the turn. `message` is the error text, with the same size explanation in front for those two reasons, cut to 500 characters.
3. **Text-only fail path** — `externalTurn().fail`, whose only caller is the Hermes test backend. The text is already cut and prefixed by that caller. Tagging is best-effort; the path ends by 2026-12-31.

Tagging uses the full error (and its `name` / `code` when present) before any cut, so a match is not lost to truncation. Matching is case-insensitive and treats typographic apostrophes as ASCII. The first match wins:

1. `signin_expired`: only when the text contains "saved login looks expired" or "models auth login --provider". "Couldn't sign in to …" alone (for example "Couldn't sign in to github.com") is not enough. `provider` is taken only from "models auth login --provider <id>", stripped of trailing punctuation (such as a closing backtick), lowercased, and kept only when it matches `^[a-z0-9][a-z0-9._-]{0,63}$`. Otherwise `provider` is omitted. The host-side check is only tidiness; the app's check, done when it builds the command, is the safety control. This step runs first, so a sign-in error that also mentions a "hard timeout" is still `signin_expired`.
2. `host_db_damaged`: the text must contain "sqlite" (any case, which covers `SQLITE_` codes) and one of `SqliteIntegrityError`, `SQLITE_CORRUPT`, "integrity_check failed", "malformed inverted index", or "database disk image is malformed". "malformed response from database tool", bare "FTS5", "malformed JSON", or "malformed request" is not enough.
3. `timed_out` when the text matches `ETIMEDOUT`, the word "timed out", or the word "timeout" when it is not part of an identifier or setting (`ETIMEDOUT|\btimed out\b|\btimeout\b(?![\w=])`): "timeout=3s" and "timeoutMs" do not match. This step comes before the temporary-error test, because that test matches only `ETIMEDOUT` and would otherwise leave a plain "timed out" untagged.
4. `context_overflow` when the text says "prompt is too long" or "prompt too long", "context overflow" (also `context_overflow`), "context length exceeded" (also `context_length_exceeded`), "context window exceeded" (also `context_window_exceeded`), "maximum context length", that something exceeds, is over or beyond (as whole words, so "discover model context window" does not match), or "ran out of room in" the "context window", "input is too long", or "input length and `max_tokens` exceed context limit"; then `request_too_large` for a `413` status (a `status` or `statusCode` of 413, or `413` at the start of a line (optionally after an error name such as `Error:`, or a short label ending in "error:" or "failed:" such as "⚠️ Request failed:"), after `HTTP` or after "status" or "status code"; not after other labels such as "request id: 413", and not "retry after 413 seconds" or "Retry-After: 413"), "request too large" (also `request_too_large`), "payload too large", "request entity too large" or "request exceeds the maximum size". "invalid contextLength parameter" is not enough. For these two, the first two send sites put a sentence before `message`: earlier attachments exceeded the model's request limit, and without the attachment budget hook sending `/new` resets the conversation. The result is still cut to 500 characters. The sentence is left out, and the reason kept, when OpenClaw's text names another cause: fixed instructions that "exceed the model's context window before chat history", or a message that "exceeds the model's context window on its own". When OpenClaw delivers such a failure as a final error reply instead of throwing (for example "⚠️ Context overflow — prompt too large for this model…"), the same sentence goes below that reply's text; other replies are unchanged.
5. If the existing temporary-error test (`isTemporary`) would accept the error, unchanged: `model_unavailable`. The helper is not edited.
6. Otherwise no `reason` is sent. The app then shows today's text plus Resend.

The tagger does not decide whether to retry. Auto-retry still runs only when there has been no reply and no tool call, the error is temporary, and parking in the keyed state namespace `retry` succeeds (the existing four-minute retry). A failure after a reply or tool is sent at once.

### App: the failed row

```text
FailedRow
  reason absent or unrecognised → today's text: "The agent run failed: " + message
  reason present                → sentence(reason, provider) + command? + Details(message)
  Resend tapped or observed     → Resent   (terminal: no button, error collapsed)
```

"Observed" means the derived Resend message id has appeared in the conversation, from this device's send or from history.

The row is stored, not rebuilt at display time. The chat item gains optional `errorCode`, `reason`, `provider`, `rawMessage` and `resent` fields; older saved rows decode with these as nil. When a `run_failed` arrives for an id that already has an error row (for example after `attachment_missing`, which uses the same `error:<messageId>` id), the app updates that row in place: `text`, `errorCode`, `reason`, `provider` and `rawMessage`. A later `run_failed` does not overwrite a Resent row. When the error arrives the app writes `text` to the sentence if there is a recognised reason, or to today's string if not. Siri's ask path keeps that stored wording, in the language it had when the error arrived. Search and Spotlight skip error rows, so they are not a test target. The Live Activity's push state carries no message text. The conversation's needs-attention flag (the orange mark on a conversation that has a newer error than the read marker) does change: a `resent` row does not count toward it.

- **Reason present.** The row shows the localized sentence. When the reason has a command and the command can be built safely, the command appears on its own with a Copy button; Copy puts only the command on the clipboard. The raw `message` sits behind Details, collapsed by default.
- **Reason absent or unrecognised.** The row shows today's text, built from `message` as received (for a size failure that includes the plugin's explanation), with Resend if the stored `errorCode` is `run_failed`. Rows saved before this change have no `errorCode` and get no Resend.
- **Resend is offered only on `run_failed` rows.** Other error rows (`bad_request`, `internal`, `unsupported`, and share-staging failures, which are errors created while preparing a share before it is sent) stay as they are; the client already stops resending after `bad_request`.
- **Commands.** `signin_expired`: `openclaw models auth login --provider PROVIDER`, only when `provider` passes the same id check as on the host; the command uses the lowercased id. `host_db_damaged`: `openclaw doctor --fix`. If `signin_expired` has no usable provider (missing or failing the id check), the command is `openclaw configure`. The other reasons have none. The command is shown only in its own row, as plain monospaced text with a Copy button; the sentence says "run the command below" and never contains it.
- **Visible copy.** The table in Product decisions.
- **Resent display and persistence.** A Resent row shows the word "Resent", with no command, Copy, Details or button. `resent` is saved so it survives a relaunch, and is also set when the derived Resend id appears in the conversation. A `resent` row does not count toward needs-attention.
- **Cleanup.** On a store reload, the app already drops an error row whose original user message is no longer in the conversation (`withoutStrayErrors`). A Resent row is still an error row tied to that original id. The test is a reload after the new message is appended, while the original user message remains.
- **Strings.** All new UI text lives in the app's string catalog. English is the source language; languages without a translation fall back to English. This work adds Japanese. Button labels: Resend / 再送信, Resent / 再送信済み, Details / 詳細, Copy / コピー. English says "your host" and Japanese says ホスト; the copy never names a machine model. The plugin sends no localized prose: only `reason`, optional `provider`, and the raw `message`.

`run_failed` is sent once to devices that have a session at that moment, and it is not stored in history. A device that is offline at failure time sees the user message with no failed row and no Resend. A later fix for that gap belongs with the restart-interrupted-turns brief or the plugin's run ledger, not this PR.

### App: shared Resend (`resendUserMessage`)

One action on the app model, used by the failed row now and by the Interrupted row later:

- **Name.** `resendUserMessage`. The existing internal outbox flag that flushes queued messages after reconnect (outbox retry) stays as it is and is not this action.
- **Input.** Conversation id, original user message id, and the item id of the row to collapse. For a `run_failed` row that item id is `error:<originalMessageId>`. The later Interrupted row will pass its own item id.
- **Enabled when** the host session is ready (`hostReady`: a connection is present, its state is ready, and the host's peer info has arrived) and the original user message is found in the conversation. "No session" means not ready. If either check fails the button is disabled, and a call is a no-op.
- **New message id.** The id is derived from the original user message id, not from the row, so every source row for that original collapses together. Method: SHA-256 of the UTF-8 bytes of `"resend:"` plus the original id; take the first 16 bytes; set the RFC 4122 version nibble to 4 and the variant bits to `10`; format as a lowercase 8-4-4-4-12 UUID, the same form as every other message id. The function lives in the shared wire package, next to the existing random id generator, with a fixed test vector. Only the app computes this id. That id is still a new message id relative to the failed turn, which is what the brief's "fresh messageId" requires: the plugin must see a new turn, not a reuse of the failed id. The plugin's run ledger skips a `messageId` it has accepted in the last 24 hours (at most 10,000 entries), and that skip is kept across plugin restarts, so a second device's tap does not run the agent again. On a skip the plugin still broadcasts `delivered`, and the second device's copy has the same derived id, so it merges on history load. A later Resend of a *failed resend* derives from that resend's id, so a second attempt is a different turn.
- **When the derived id appears** in the conversation, from this device's send or from history, the source row collapses to Resent, so a second device does not keep a live button after the first device has already sent it.
- **Effect.** Copy the original's text, attachments (the same attachment ids and their uploaded state; attachments already marked failed are left out, and the new message then shows the notice "1 attachment wasn’t resent" / "N attachments weren’t resent", stored in its own `notice` field rather than `rejected`, so the message still sends) and its stored reply target, without rebuilding that target from the chat row. There is a send helper that takes a stored reply target rather than deriving one. Append the new user message at the bottom with the derived id and pump the outbox. Outbox redelivery after a tap is accepted: the derived id and the run ledger make a repeat harmless. "Never automatic" means only a tap starts a Resend; it does not mean the outbox is avoided after that tap. Mark the source row Resent, which removes its button, before the send is acknowledged.
- **Nothing left to send.** If the original has no text and every attachment had failed, Resend does nothing and adds no message. Otherwise Resend stays enabled.
- **After.** The new message is an ordinary queued user message. If the session drops after the tap, the outbox sends it when the session is back. If the new turn fails, it gets its own `run_failed` row and its own Resend.
- **Never automatic.** Nothing calls `resendUserMessage` except a tap.
- **Reply target length.** The stored reply target is copied as stored. After a history load it may be cut to 280 characters. That is acceptable; the spec does not reconstruct a longer quote.

### Out-of-app parts

- **Windows.** UI unchanged. The current types do not deny unknown fields, so a `run_failed` error with `reason`, `provider` and an unknown key still decodes as a message error. The decode test itself is not in this PR, because `apps/windows/core/tests/events.rs` starts the Windows installer release; it can go in a later small PR.
- **Contract doc.** This PR does not edit the top-level relay contract ([docs/ios-relay-contract.md](../ios-relay-contract.md)). A consistent contract edit would also require regenerating the help-mcp content file, and that path starts the Deploy website workflow on merge. This design is the source for the additive fields and the `failure-reasons` capability until a later contract pass, which the product owner can take as a docs PR.
- **No glossary, no ADR.** Resend is an ordinary button label; the wire addition falls under [ADR 0001](../adr/0001-wire-format-and-tolerant-readers.md) and the existing versioning rules, and the capability under [ADR 0002](../adr/0002-capabilities-and-feature-flags.md).


## Implementation plan

Phases, in order: plugin, then the wire package, then the iOS/Mac app. The capability string is `failure-reasons`, defined next to the other capability constants (plugin peer-info list and the iOS client's advertised capabilities). `runFailed` is new. The Windows decode test is deferred, as above.

| Phase | Area | What changes |
|---|---|---|
| 1 | Plugin | Optional `reason` and `provider` on the error type; `failure-reasons` on the plugin's peer info; one `runFailed` builder used at the three send sites; downgrade and browser output omit the fields when the peer did not list the capability; tests including the recorded strings, negatives, a throwing tagger, and a browser peer. |
| 2 | Wire package | Optional fields on the error type; derived-id function next to the existing random id generator, with a fixed test vector; a decoder test that unknown keys and the new fields still decode. |
| 3 | iOS/Mac app | Store `errorCode` and the new row fields; upsert a later `run_failed` over an existing error row unless it is Resent; localized sentences and Japanese strings; `resendUserMessage`; the failed-row UI; app-model tests. |
| 4 | Windows | No change in this PR. A decode test can follow in a later small PR. |

## Testing decisions

- **Seams, highest first.**
  1. Plugin: the existing stand-in host used by the pre-run error and retry tests. Feed recorded error strings through a failing run and assert the `run_failed` event devices receive.
  2. App: the app model, as in the existing sync tests, driving a fake host session. Assert the row the conversation shows and the messages the model sends.
  3. Wire: the tolerant decoder tests for wire events, including the derived-id test vector.
  4. Windows: no change in this PR (a later small PR can add the decode case below).
- **What a good test checks.** What crosses the boundary: the event's `reason`, `provider` and `message` on the host side; the row's sentence, command, Copy, Details and Resend state, and the sent message, on the app side. Not the tagger's internals.
- **Plugin cases.** The recorded 2026-11-25 shape "Caused by: SQLite integrity_check failed for /…/openclaw-agent.sqlite: malformed inverted index for FTS5 table main.session_transcript_fts" (path anonymised) → `host_db_damaged`. The verbatim 2026-11-27 log text "Couldn't sign in to openai. Your saved login looks expired or no longer works. Run \`openclaw models auth login --provider openai\` or \`openclaw configure\`. | OAuth token refresh failed for openai: … exceeded hard timeout (120000ms). …" → `signin_expired`, `provider` `openai` (from `--provider`; sign-in wins over the timeout). Negatives with no reason: "exceeded timeout=3s", "timeoutMs must be a number", "malformed response from database tool", "Couldn't sign in to github.com". One string each for `timed_out` and `model_unavailable` (including a temporary class that today's retry helper already accepts, such as `ECONNRESET`). An unrecognised string → no `reason`. If the tagger throws, the event has no `reason`. In every case except `context_overflow` and `request_too_large`, `message` equals the raw text as today (cut to 500 characters only where it already is); for those two it is the explanation followed by the raw text, cut to 500 characters. Negative cases: an FTS5 syntax error, "malformed JSON", and "malformed request" are not `host_db_damaged`; a uuid that contains "429" is not `model_unavailable`. A client that does not list `failure-reasons` receives no `reason` or `provider`. The text-only fail path is tagged by the same rules.
- **Wire case.** A `run_failed` error carrying `reason`, `provider` and an extra unknown key decodes with the current decoder as an error event, `message` intact. The derived id of a fixed original id matches the test vector.
- **App cases.** Each recognised reason shows its sentence, and its command with Copy where the command is safe; Copy yields only the command. A hostile `provider` and a missing `provider` show the model-provider sentence with `openclaw configure`. No sentence names a machine model or contains a command. A Resend that leaves out a failed attachment sends only the others and shows "1 attachment wasn’t resent" on the new message. No reason shows today's text. Resend is offered only for `run_failed`. `resendUserMessage` sends exactly one new message whose id is the derived id, with the original's text, attachments (same ids, uploaded state) and stored reply target, appended last, and marks the old row Resent with no button. A second call, or a second device seeing the derived id, does not send another message and collapses every source row for that original. Resend is disabled and a call is a no-op with no session, and when the original message is missing. A failure of the resent message adds its own failed row with a different derived id. A Resent row does not count toward needs-attention, survives a reload of stored conversations, and is not dropped when the new message is appended. Siri's ask path still sees the stored `text`. An existing error row for the same message is updated in place when `run_failed` arrives, unless it is already Resent. A store reload keeps `errorCode` and `resent`, and does not drop the Resent row while the original message remains.
- **Windows.** Out of this PR. A later small PR can assert that a `run_failed` error with `reason`, `provider` and an unknown key still decodes as a message error.
- **Prior art.** Plugin pre-run error and retry tests; wire event tolerant decoder tests; iOS app model sync tests.
- **Acceptance setup and commands** (from the repo root). Generate the iOS project and install the plugin test tools first:

  `tuist generate --no-open --path apps/ios`

  `pnpm install --frozen-lockfile --filter @yorozu/relay`

  Then:

  ```sh
  node --test 'plugins/openclaw-yorozu/test/*.test.ts'
  env -u SDKROOT swift test --package-path packages/YorozuWire --scratch-path .build/wire
  env -u SDKROOT xcodebuild test -workspace apps/ios/Yorozu.xcworkspace -scheme YorozuTests -destination 'platform=macOS' -derivedDataPath .build/xcode-tests -clonedSourcePackagesDirPath .build/xcode-packages -skipPackagePluginValidation -quiet CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=
  bash apps/windows/ci/core.sh
  ```

## Alternatives considered

- **Send the new fields to every peer, with no capability.** Not taken: [OWNER_DECISIONS.md](../../OWNER_DECISIONS.md) (2026-10-28) says a sender uses new behavior only when the other side listed it, and `presentation` and `replyTo` already follow that for optional fields. Gating does not change what an old app shows.
- **Pack the provider into the reason** (for example `signin_expired_openai`). Not taken: one reason per sentence keeps the string catalog small, and the provider is data, not a new kind of failure.
- **Tag the reason in the app from the raw text.** Not taken: older apps couldn't benefit, every client would repeat the patterns, and the plugin is where the error originates.
- **Send localized prose from the plugin.** Not taken: the app owns its languages; the plugin sends only the reason, optional provider, and raw message.
- **Rebuild the reply target from the chat row on Resend.** Not taken: the stored reply target is the one the owner sent; rebuilding it can change the quote after history load.
- **Re-upload attachments, or mint new attachment ids, on Resend.** Not taken: the same ids and uploaded state let the plugin acknowledge a file it already has. If a file has been evicted, the turn still runs without those files (`attachment_missing`); a pre-check would need bytes the app may no longer hold.
- **Remove the failed row after Resend.** Not taken: the row stays, collapsed to Resent, so the owner can see that the failure was retried.
- **Automatic Resend once the session is back.** Not taken: Resend is tap-only. The plugin's four-minute auto-retry already covers temporary failures that happen before any reply or tool call. A failure after a reply or tool is shown, and only a tap starts a new turn.
- **A confirmation dialog before Resend.** Not taken for this brief: the product ask is a single Resend tap. The risk that this re-runs tools is recorded below.
- **Random new message ids.** Not taken: a second paired device would send a second turn. A derived id uses the existing run-ledger skip and needs no new wire field.
- **A `resendOf` wire field, or inferring Resent from history without a derived id.** Not taken: a new field would need plugin logic to join a random id back to the failed row; history alone cannot do that.
- **Rewrite the retry helper to share a new tagger.** Not taken: that would change what gets auto-retried, which this work must not do. The new tagger calls the existing helper after the specific reasons.
- **Keep an `unknown` reason that replaces the raw text with a generic sentence.** Not taken: the owner is better served by today's raw text plus Resend. The brief's "unknown" category is implemented as "no reason".
- **Merge `timed_out` and `model_unavailable` into one `temporary` reason.** Not taken: the brief listed them separately, and the next-step wording differs.
- **Leave the text-only fail path untagged.** Not taken: a matching string should get the same reason wherever `run_failed` is sent.
- **Queue Resend through the outbox when there is no session.** Not taken: the button stays disabled until a session is up. After a tap, the new message may ride the outbox, which is accepted.
- **Edit the relay contract in this PR.** Not taken: a consistent edit requires regenerating help-mcp content, and that path starts Deploy website on merge. The design is the source until a later docs PR.

## Risks

| Risk | Mitigation or check |
|---|---|
| Mis-tagging sends the owner to the wrong fix | Specific patterns first, then the existing temporary-error test; raw text always behind Details when a reason is present; plugin tests pin the real recorded strings and the negative cases, including "malformed JSON". Unmatched failures carry no reason and show today's text. |
| Old apps keep showing raw text | Accepted: `message` is unchanged except for the explanation in front of `context_overflow` and `request_too_large` failures, which old apps show as part of the raw text, and the fields are omitted unless the peer listed `failure-reasons`. |
| Two devices each tap Resend and the agent runs twice | The new id is derived from the original, so the plugin's run ledger skips a `messageId` accepted in the last 24 hours (at most 10,000 entries), including across restarts. Seeing that id collapses the other device's row to Resent. After 24 hours, or if the ledger has evicted the id past 10,000 newer entries, a late second tap could run again; those bounds are the existing skip window. Accepted. |
| Resend starts a new turn that repeats tool calls already used in the failed turn | Tap-only, never automatic. Accepted for this brief; no confirmation dialog. |
| The plugin's run ledger does not skip the derived id | An older plugin, a ledger entry from an earlier boot that is accepted for a re-run, or a degraded ledger can run the turn again. The app still collapses the row to Resent and will not offer a second tap. Accepted as the existing ledger's bounds. |
| `openclaw doctor --fix` may not repair this FTS5 index damage | Accepted: the command is the brief's next step, not a verified repair. The raw text stays behind Details. |
| A hostile `provider` value is copied into a shell command | The app builds a Copy-able command only for ids that match the provider pattern, using the lowercased id. Otherwise it offers the fixed `openclaw configure`. Tests include a hostile string. |
| Raw error text (paths, ids) shown in the default view | Behind Details, collapsed by default, whenever a reason is present. |
| The app's existing cleanup drops a failed or Resent row | App test: the Resent row stays after the new message is appended, and while the original user message remains. |
| An evicted attachment on Resend | The plugin runs the turn without the missing files and sends `attachment_missing` (same message id). A later `run_failed` uses the same error-row id and replaces that row. No pre-check in this work. |
| A device offline at failure time never sees the failed row or Resend | `run_failed` is not in history. Accepted in this PR; a later fix belongs with restart-interrupted-turns or the run ledger. |
| The relay contract drifts from this design until a later docs PR | Accepted: avoids starting Deploy website from a help-mcp content regeneration on this merge. |
| Rollback | Revert. Older apps ignore the fields or never receive them; newer apps without a reason show today's text. |

## Out of scope

- Relay changes.
- Pairing.
- Clock and timestamp changes.
- Changing the four-minute auto-retry rule or its delays, or rewriting the existing temporary-error helper.
- Windows failed-row UI, and listing `failure-reasons` on Windows in this work.
- Running `openclaw doctor` or any host command from the app.
- The Interrupted row itself; only `resendUserMessage` is built here for it.
- A failed-row or Resend for a device that was offline when the turn failed.
- A confirmation dialog before Resend.
- Editing the top-level relay contract, or regenerating help-mcp content, in this PR.
- Merging and releasing (those wait for the product owner and, where a merge starts a release, the owner's go).

## Further notes

- **Reversible defaults:**
  - Reason names, the optional `provider` field, and the capability name `failure-reasons`.
  - Match order and patterns, including calling the existing temporary-error test unchanged, requiring SQLite context for database damage, a login hint for sign-in, and a bare word for timeout.
  - Unmatched failures omit `reason`, so today's text stays visible (the brief listed "unknown" as a category).
  - Copy copies only a safely built command; `provider` is sent and used lowercased; the app's check is the safety control.
  - Resent collapse, persistence, and a new failure getting its own row.
  - `resendUserMessage` inputs, the SHA-256 derived-id method, and the enable rule. "Fresh message id" means a new id, not a random one.
  - "No session" means the host session is not ready (product brief).
  - Windows UI unchanged; the decode test is deferred to a later small PR so this one does not start the installer release.
  - No glossary or ADR; no contract edit in this PR.
  - Japanese labels in the string catalog, with other languages falling back to English (product brief, plus this default).
  - Case-insensitive matching and typographic apostrophes normalised.
  - An unrecognised `reason` value is treated as absent.
- **Order of shipping.** This brief ships before restart-interrupted-turns, which calls `resendUserMessage` for its Interrupted row without depending on the row being an error.
