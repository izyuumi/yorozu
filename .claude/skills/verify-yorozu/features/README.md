# Yorozu verification map

The maintained source for verifying Yorozu's user-facing behaviour on the iPhone app (throwaway iOS Simulator) against one of the skill's two hosts over a loopback relay: the fake host that replays chat-turn traces, or the plugin in an isolated OpenClaw profile. Read this index before driving, then use the matching feature file as the recipe.

## Baseline preconditions

- `bin/up --fake-host` or `bin/up` finished and `bin/doctor` passes.
- The simulator is freshly created by this run: no pairing, default settings, English.
- Every reply text is known in advance: the isolated profile uses the deterministic reply backend, and the fake host replays a trace from `testdata/chat-turn/`.
- Never drive an instance this run did not start.

## Driving conventions

- Start each recipe from the baseline unless its preconditions say otherwise. `bin/drive pair` is the shared first step after the pairing feature itself.
- Use accessibility identifiers (`composer.send`, `chat.new`), then visible labels for system alerts. Never coordinates.
- Treat each command as literal.
- A host-side effect is checked with the gateway log or the transcript (gateway) or the fake host's log (fake host), never inferred from the screen.
- A recipe says which host it needs. A fake-host run proves what the app shows for the host's events; it proves nothing about the plugin's conversation code or OpenClaw.

## Proof and skip reporting

- Screenshot after every action; `ui.json` after the last.
- Host proof: the gateway log lines and transcript rows, or the fake host's log lines, named in the feature file.
- Record the feature id, the host and the entry point with every artifact.
- Report an unreachable path with the command tried and the unmet precondition. Never report a skipped entry point as verified through another.

Proof status: `pair-link`, `pair-fingerprint`, `send-new-chat`, `send-delivered`, `send-reply`, and `send-once` were proven on `2b662a2a9364b68e43438233992a71f9cd47e121` (2026-11-30, Asia/Tokyo), against the isolated gateway. `pair-link`, `pair-fingerprint`, `send-new-chat`, `send-delivered`, `send-typing`, `send-reply`, and `send-typing-clears` (typing gone once the final reply is visible, trace `final-reply-typing-stop-dropped`) were proven against the fake host in one `bin/ci` run on `3fca86e9b0bc60d6817e4c79d97517cde6b91a87` with this PR's changes (2026-12-07, Asia/Tokyo), evidence kept, before that in one `bin/ci` run on `dad82d0aa6804950f8696e4b059a5af0cffbeecc` with the changes of this PR's first commit (same date), and before that on `15821a0232e1e537e73ad28b5ac93932168f9ff3` with the fix of #918 (same date), twice: step by step (launch, doctor, `drive pair`, `drive turn`, `down <run id>`) and in one `bin/ci` run. Interrupts, on `dad82d0aa6804950f8696e4b059a5af0cffbeecc` with the changes of this PR's first commit (2026-12-07, Asia/Tokyo), not repeated since: SIGINT during the simulator boot, before the build, and SIGTERM during a build that was replaced by a long sleep for that run only each stopped the running child, released the host, the simulator and the run record, kept the evidence, and exited 130 and 143. Red run, on `15821a0232e1e537e73ad28b5ac93932168f9ff3` and the same date, not repeated since: with a host changed for that run only to send `typing true` 2 seconds after the final reply, `bin/ci` failed at "typing does not come back", exited 1, kept the evidence (dots under the reply in the last screenshot) and released its host and simulator. That shows the check fails when the dots are on screen after the reply; it was not run against an app with the t603 bug. Cancel, fresh device, gateway restart, sign-in, approval cards and steer still lack simulator proof.

## Expanded fake-host run

PR9 on base `ad4c8b7e` (2026-12-07) has **no new simulator proof yet**. Both invocations below stopped before acquisition at `spawnSync /bin/ps EPERM`. The sandbox also refused CoreSimulatorService and binding a loopback listener. No new screenshots or live teardown measurements were produced.

| Drive | Simulator and host checks awaiting a run |
|---|---|
| `pair-paste-code` | Paste the host invitation through the system Paste button, compare fingerprint and relay, confirm, see Chats and one session. |
| `turn <id>` | Discover every shared JSON trace (20 on this base, zero named skips). Send through the composer, deliver frames through the Hub, check ordered message text, delivery, typing, failed rows and stall state. Reconnect and relaunch cases answer actual sync requests. The 15-minute virtual-clock tail belongs to the unit replays. |
| `offline-banner` | Stop and restore the owned relay on its original port. Check the banner during outage, after recovery, after background/foreground and after quick flips. |
| `resend-after-reconnect` | Lose the first acknowledgement, drop the host session, observe the pending row, reconnect and observe delivery and one reply. Across a second reconnect require two receipts for one ID and one host execution. Host process restart remains gateway-only. |
| `conversations` | Create and send, rename, archive, relaunch, expand Archived, search message text and open the result. Require the host to serve the renamed archived row. |

Run from this worktree on the simulator-capable mini:

```sh
suite=.claude/skills/verify-yorozu/bin/ci
proof=$(mktemp -d)
VERIFY_YOROZU_OUTPUT="$proof/positive" "$suite" --all-traces --simulator-prefix prnine-positive
VERIFY_YOROZU_OUTPUT="$proof/negative" VERIFY_YOROZU_DROP_REPLY=final-reply-typing-stop-dropped "$suite" --all-traces --simulator-prefix prnine-negative
```

Expected statuses are 0 and 1 respectively. For the negative run check the failed trace's action JSON, its `screen.png` attachment and the `drop-reply` entry in its host excerpt. A setup failure returning 1 does not establish the negative control. Both output files name their run and evidence directory. For each completed teardown, the following checks should find zero owned simulators, zero owned listeners and no run record.

```sh
for result in "$proof/positive" "$proof/negative"; do
  run=$(sed -n 's/^run=//p' "$result")
  test -f "$run/host.json" || break
  xcrun simctl list devices -j > "$proof/inventory.json" || break
  for receipt in "$run"/simulators/*; do
    jq -e --arg id "$(cat "$receipt")" '[.devices[][] | select(.udid == $id)] | length == 0' "$proof/inventory.json"
  done
  pid=$(jq -r .pid "$run/host.json")
  for port in $(jq -r '.port, .control' "$run/host.json"); do
    lsof -nP -a -p "$pid" -iTCP:"$port" -sTCP:LISTEN
  done
done
test ! -e .build/verify-yorozu/run.json
```

## Feature entry contract

Each feature file starts with an H1 and one paragraph on the user-visible behaviour, then four H2s in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with bin/drive`, `Gotchas`.

## Features

- [Pair a device](./pair-a-device.md): pairing by link and by pasted code, the fingerprint prompt, cancel.
- [Send and get a reply](./send-and-reply.md): new chat, send, delivered mark, typing, reply, and typing gone once the final reply is visible.
- [Resend after a lost session](./resend-after-reconnect.md): a message without delivered is resent once and runs once, also across a host restart.
- [Offline banner](./offline-banner.md): the banner appears for a real outage and not for the app's own background stop.
- [Conversations](./conversations.md): new, rename, archive, search.
- [ChatGPT sign-in](./sign-in.md): owner-only banner action, device code, copy and open, resume, cancel, and refusal without owner authority.
- [Approval cards](./approval-cards.md): read-only cards on a reply, no approve or deny action, the denied-approval line. Recipes blocked; see the file.
- [Follow-up queue and steer](./follow-up-and-steer.md): a message sent while a turn runs. Recipes blocked; see the file.

## Not covered yet

- Live Activity and push: the Lock Screen and Dynamic Island activity, alert and background pushes, push previews, the notification service extension, and the `approval` push class. The fake host sends no push. Nothing in this skill starts, reads or asserts them; a change there is not verified by any recipe here.
- The Mac app (blocked: shared Keychain service, see SKILL.md).
- Ad-hoc-signed dev builds, including this skill's simulator build, show a Keychain prompt after every rebuild (see SKILL.md).
- Share extension, widgets, voice input (needs a microphone or the preview clip), the browser client (`openclaw yorozu pair-browser`, a Playwright surface for a later map entry), the Windows app.
