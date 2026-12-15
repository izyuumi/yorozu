# Send and get a reply

The user starts a chat, sends a message, sees it marked delivered, sees the agent typing, and gets the reply in the same conversation. Once the final reply is visible the typing indicator is gone, whether or not the host says it stopped. The host runs the message exactly once.

Proof status: `send-new-chat`, `send-delivered`, `send-reply`, and `send-once` were proven on `2b662a2a9364b68e43438233992a71f9cd47e121` (2026-11-30, Asia/Tokyo), against the isolated gateway. `send-new-chat`, `send-delivered`, `send-typing`, `send-reply`, and `send-typing-clears` were proven against the fake host with `bin/drive turn` (trace `final-reply-typing-stop-dropped`) through `bin/ci` on `3fca86e9b0bc60d6817e4c79d97517cde6b91a87` with this PR's changes (2026-12-07, Asia/Tokyo), and before that on `15821a0232e1e537e73ad28b5ac93932168f9ff3` with the fix of #918 (same date), step by step and through `bin/ci`. Red run, on `15821a0232e1e537e73ad28b5ac93932168f9ff3` and the same date, not repeated since: a host that sent `typing true` 2 seconds after the final reply (changed for that run only) made the turn fail at "typing does not come back", with the dots under the reply in the last screenshot; the check was not run against an app with the t603 bug. `send-once` and the Return key are not proven against the fake host.

## Sub-features

- `send-new-chat` sends the first message of a new conversation.
- `send-delivered` shows the delivered mark once the host has the message.
- `send-typing` shows the typing indicator while the host says the agent is working.
- `send-reply` shows the reply under the message.
- `send-typing-clears` removes the typing indicator once the final reply is visible, also when the host's `typing false` never arrives, and keeps it off afterwards (owner bug t603).
- `send-once` runs the agent once per message (host side).

## How to get to it (user POV)

- Tap New chat (`chat.new` or `conversations.new`), type in the composer, tap Send.
- On a hardware keyboard, Return sends.
- Watch the row under the message: three dots while the agent works (VoiceOver: "The agent is typing"), then the reply in their place.

## Driving it with bin/drive

Fake host (`bin/up --fake-host`), the path for `send-typing` and `send-typing-clears`:

Preconditions:

- Paired (`bin/drive pair`).

- **Turn.** Run `bin/drive turn`. It plays `testdata/chat-turn/final-reply-typing-stop-dropped.json`: the message "Please check the report.", delivered, `typing true`, a tool call, a keepalive, then the reply "The report looks complete." about 9 seconds after the send, and no `typing false` at all.
- **What the runner asserts, in order.** The row "You: Please check the report." appears. Delivered or Read appears (`delivered` screenshot). "The agent is typing" appears (`typing` screenshot). The reply text appears, and at the next look, with no grace period, "The agent is typing" is not there (`reply` screenshot, taken at that look whether it passes or fails; `typing-gone` screenshot after it passed). For the trace's 31 quiet seconds it never comes back (watched the whole time). At the end the reply is still there and "The agent hasn’t responded in 5 minutes." is not (checked once, `quiet` screenshot).
- **Host side.** The action's JSON lists `hostSent`: `run_started`, `typing true`, `tool running`, `tool done`, `typing true`, `reply`, and no `typing false`. The driver fails unless the fake host took exactly one message with the trace's text and every event reached exactly one session.
- **Another trace.** `bin/drive turn plain-turn-host-stop` plays the named fixture and checks its screen checkpoints. See the [expanded fake-host run](README.md#expanded-fake-host-run). All 20 v1 traces passed in `run-K1dTbN`.

To check two attachment traces on one fresh fake host, run `bin/doctor`, `bin/drive pair-paste-code`, `bin/drive turn attachment-missing` and `bin/drive turn reply-with-attachment` in order. The first uses Paste in the composer for a synthetic 42-byte report. Check the warning and live reply in the two upload UI trees. When the next replay starts, its host log must show `upload-title-restored` for the first conversation. The runner checks that `Replay attachment-missing` is visible and the old `Reports` title is absent before the next conversation can use it. Release the run with `bin/down <run id>`.

To isolate the three reconnects on a fresh fake host, run `bin/doctor`, `bin/drive pair-paste-code` and `bin/drive turn session-reopens-without-host-frames`. Keep the numbered action, screenshots, UI, host log and `*-typing-samples.json` in `evidence/send-and-reply/`. Always release that run with `bin/down <run id>`.

Step numbers are zero-based. Step 5 broadcasts the only active typing frame. The runner brackets that request and each typing query on one monotonic clock. `earliestMs` and `latestMs` bound the age of the broadcast at the query. Steps 27 and 29 check the unchanged transcript immediately and require visible typing at 28 and 29 seconds. The entire query must fit within its second, from 28 to just before 29 and from 29 to just before the 30-second deadline, even if typing stays visible. Step 31 requires it gone at 31 seconds. Compare the host’s `enteredMs` and `releasedMs` against `targetMs` at advances 28 and 30 to distinguish work before the wait from a late wake-up. These timings do not measure when the app received the frame.

Isolated gateway (`bin/up`), the path for `send-once` and the host transcript:

Preconditions:

- Paired (`bin/drive pair`).

- **Send.** Run `bin/drive send "verify ping 1"`. The message row appears with the delivered mark.
- **Reply.** `bin/drive send` waits for the reply row with the exact text `Yorozu verification reply.`.
- **Host side.** The gateway log has exactly one `run started <messageId>` for this message; the transcript has one user row with that `messageId`.
- **Return key.** Open a new chat, then run `bin/drive type composer.text $'verify ping 2\n'` in a shell that supports ANSI-C quoting. Wait for Delivered or Read and the same reply. Check the same host side effect for this second message.

## Gotchas

- The first message uses OpenClaw. The Hermes test stub requires a scripted request sequence and the plugin's `/backend hermes` opt-in requires an existing OpenClaw session. The isolated profile uses its own OpenAI-compatible loopback provider, `yorozu-fixed/reply`, with a fixture token and zero model fallbacks. It streams a fixed reply through the real OpenClaw conversation and transcript path.
- The stream pauses before sending text so the runner can capture the typing indicator. Keep the typing screenshot with the delivered and reply evidence.
- The `reply` and `typing-gone` screenshots of a `turn` look alike when the app is right: the indicator leaves in the same update that shows the reply. The assertion at the `reply` look is what proves it; a client that waits for `typing false` still has the dots then and fails there, with the dots in the `reply` screenshot and no `typing-gone` one.
- A failed `turn` says only that the XCUITest failed (`exit 65`). Which stage failed is the first stage screenshot that is missing; the `screen` screenshot and `ui.json` show the app at the failure.
- The screenshot numbers of one action follow the result bundle's export order, not time. Go by the names (`delivered`, `typing`, `reply`, `typing-gone`, `quiet`).
- A `turn` runs on real time, so it takes the trace's length: about 45 seconds of app time for the default. The trace's 15 minute quiet period after the end state is not watched here; the unit replays cover it on an injected clock.
- The fake host keeps the trace's reply text and maps the trace's conversation and message ids to the app's, with a fresh reply id per turn, so a second `turn` in the same run is a second conversation with its own rows.
- A fake-host `turn` proves what the app does with the host's events. That the plugin sends those events for a real run is the gateway path's job (`bin/drive send`).
