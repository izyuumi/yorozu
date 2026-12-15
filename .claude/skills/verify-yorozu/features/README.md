# Yorozu verification map

The behaviour-level inventory for Yorozu on this branch. Start here to decide what to drive and what evidence to review. The live driver targets an isolated iPhone simulator; recipes for other surfaces distinguish existing automated checks from manual work and missing coverage. No result in this map applies to the separate rewrite.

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

<details>
<summary>Historical iPhone proof and negative control (2026-11-30 and 2026-12-07)</summary>

`pair-link`, `pair-fingerprint`, `send-new-chat`, `send-delivered`, `send-reply`, and `send-once` were proven on `2b662a2a9364b68e43438233992a71f9cd47e121` (2026-11-30, Asia/Tokyo), against the isolated gateway. `pair-link`, `pair-fingerprint`, `send-new-chat`, `send-delivered`, `send-typing`, `send-reply`, and `send-typing-clears` (typing gone once the final reply is visible, trace `final-reply-typing-stop-dropped`) were proven against the fake host in one `bin/ci` run on `3fca86e9b0bc60d6817e4c79d97517cde6b91a87` with this PR's changes (2026-12-07, Asia/Tokyo), evidence kept, before that in one `bin/ci` run on `dad82d0aa6804950f8696e4b059a5af0cffbeecc` with the changes of this PR's first commit (same date), and before that on `15821a0232e1e537e73ad28b5ac93932168f9ff3` with the fix of #918 (same date), twice: step by step (launch, doctor, `drive pair`, `drive turn`, `down <run id>`) and in one `bin/ci` run. Interrupts, on `dad82d0aa6804950f8696e4b059a5af0cffbeecc` with the changes of this PR's first commit (2026-12-07, Asia/Tokyo), not repeated since: SIGINT during the simulator boot, before the build, and SIGTERM during a build that was replaced by a long sleep for that run only each stopped the running child, released the host, the simulator and the run record, kept the evidence, and exited 130 and 143. Red run, on `15821a0232e1e537e73ad28b5ac93932168f9ff3` and the same date, not repeated since: with a host changed for that run only to send `typing true` 2 seconds after the final reply, `bin/ci` failed at "typing does not come back", exited 1, kept the evidence (dots under the reply in the last screenshot) and released its host and simulator. That shows the check fails when the dots are on screen after the reply; it was not run against an app with the t603 bug. These earlier runs left the following paths unproven: offline banner, conversations, resend after reconnect including host restart, paste/cancel, fresh device, relay down/up, gateway restart, sign-in, approval cards, follow-up queue and steer, and every `bin/drive turn` trace but `final-reply-typing-stop-dropped`.

</details>

## Expanded fake-host run

The #958 evidence below is historical. On candidate `e476a3c9d4befe72d9c8d7a22ef6e74674dfeb90`, targeted run `run-LegPJm` passed paste pairing, offline-banner and conversations. The later #958 head `e283054e30a3d6264af6aa7be258b84e633fbf2e` recorded all 20 v1 traces and four recipes passing in `run-rIlbgh`, and the intended dropped-reply failure in `run-jkk6s6`; both runs recorded clean teardown. These are historical results, not proof for the updated tree.

| Drive | Retained fake-host simulator evidence |
|---|---|
| `pair-paste-code` | Passed in `run-K1dTbN` and `run-LegPJm`, including fingerprint, relay and one paired session. |
| `turn <id>` | All 20 v1 traces passed in `run-K1dTbN`. Dropping the reply in `final-reply-typing-stop-dropped` made `run-HcLQKS` exit 1 at the missing “The report looks complete.” assertion and retain the failure screenshot. Both runs released their simulators and loopback listeners. The 15-minute virtual-clock tail belongs to the unit replays. |
| `turn rename-archive-round-trip` | The targeted simulator trace passed with host-confirmed “May Reports” after submitting “Reports for May”, then archived and restored that conversation. With only the rename confirmation broadcast suppressed, the trace failed on the missing “May Reports” row. Both runs cleaned up their simulators and loopback services. |
| `offline-banner` | `run-LegPJm` passed outage, recovery, background/foreground without a false banner and the final host-session check. |
| `resend-after-reconnect` | Isolated `run-LDQxVQ` passed and released its run. Two receipts for one ID, one host execution and one visible reply after reconnect. Host process restart remains gateway-only. |
| `conversations` | `run-LegPJm` passed create, send, rename, archive, relaunch and archived search, including the host's conversation and archived-list checks. Evidence is in `evidence/conversations/`. |

`--all-traces` discovers 24 traces, including `attachment-missing`, `reaction-both-ways`, `rename-archive-round-trip` and `reply-with-attachment`. It reports one v2 skip: `delete-survives-stale-list-and-reply`. An unlisted v2 fixture, a missing or reversioned skip, or an unknown version fails discovery before pairing. #955 remains open. [v2 simulator replay issue #955](https://github.com/izyuumi/yorozu/issues/955)

`bin/drive offline-banner` checks relay recovery and that the banner stays clear after foregrounding in the loopback simulator. Its session check is not independent proof of a new live session after that transition. [`bin/drive fast-flips`](offline-banner.md) is standalone and advisory because XCUITest transitions can exceed the one-second budget. The unit tests exercise the order of lifecycle events without timing simulator transitions. They include `AppModelOutageTests.aQuickReturnNeverStopsTheTransport`, `SceneLifecycleTests.aDrainThatOutlivesAQuickReturnDoesNotSuspend` and `SceneLifecycleTests.aReturnAndLeaveAgainInvalidatesTheOldDrain`. Reverting the protection in #957 turned all three red. [#957 app job](https://github.com/izyuumi/yorozu/actions/runs/47795775603/job/146549111956)

For a targeted proof on a fresh paired fake host, run `bin/drive turn rename-archive-round-trip`, `bin/drive conversations`, `bin/drive offline-banner` or `bin/drive resend-after-reconnect` after `bin/up --fake-host`, `bin/doctor` and `bin/drive pair-paste-code`. For rename/archive, check the numbered host excerpt for three matched patches, four updates with one session each and the final restored host row, and check the screenshots for the active and archived views and the reopened chat. Release each run with `bin/down <run id>`.

To repeat the positive and negative controls, run from the worktree root on a simulator-capable Mac:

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

## Reaction both ways candidate

The uncommitted #955 harness candidate is based on `bf2dfab0d6a82dfb29cb24972eb18707d4b377b8`. Export it from the candidate worktree and apply it to a clean checkout of that base:

```sh
proof=$(mktemp -d) &&
git diff --binary --full-index bf2dfab0 -- .claude/skills/verify-yorozu > "$proof/reactions.patch" &&
shasum -a 256 "$proof/reactions.patch" &&
git worktree add --detach "$proof/checkout" bf2dfab0 &&
cd "$proof/checkout" &&
git apply --check "$proof/reactions.patch" &&
git apply "$proof/reactions.patch" &&
git diff --check &&
mise exec node@24.24.0 -- node --test .claude/skills/verify-yorozu/test/{fake-host,ci}.test.ts
```

Before publication, independently run both trials on a simulator-capable Mac with the lane available. Install the [fake-host prerequisites](../SKILL.md#launch) in the clean checkout. Run each trial on its own fresh simulator and loopback host. Release each run before starting the next.

```sh
bin=.claude/skills/verify-yorozu/bin

run_reactions() (
  trial=$1
  expected=$2
  shift 2
  test -n "${proof:-}" && test -d "$proof" || exit 1
  report=$(mktemp "$proof/reactions-$trial.XXXXXX") || exit 1
  VERIFY_YOROZU_OUTPUT="$report" mise exec node@24.24.0 -- "$bin/up" --fake-host \
    --simulator-prefix "q955-react-$trial" || exit 1
  run_id=$(sed -n 's/^run_id=//p' "$report") || exit 1
  case "$run_id" in
    run-[a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9][a-zA-Z0-9]) ;;
    *) printf 'Invalid run ID in %s\n' "$report" >&2; exit 1 ;;
  esac
  trap 'trial_status=$?; mise exec node@24.24.0 -- "$bin/down" "$run_id" || exit 1; exit "$trial_status"' EXIT
  evidence=$(sed -n 's/^evidence=//p' "$report") || exit 1
  test -n "$evidence" && test -d "$evidence" || exit 1
  mise exec node@24.24.0 -- "$bin/doctor" || exit 1
  mise exec node@24.24.0 -- "$bin/drive" pair-paste-code || exit 1
  drive_status=0
  mise exec node@24.24.0 -- "$bin/drive" turn reaction-both-ways "$@" || drive_status=$?
  if [ "$drive_status" -ne 0 ]; then
    mise exec node@24.24.0 -- "$bin/doctor" || true
  fi
  printf '%s exited %s. Evidence %s\n' "$trial" "$drive_status" "$evidence"
  test "$drive_status" -eq "$expected" || exit 1
  if [ "$expected" -eq 1 ]; then
    turn="$evidence/send-and-reply/01-turn"
    grep -F 'Error: Missing Agent reacted 🎉"' "$turn-action.json" || exit 1
    grep -F '"op":"drop-agent-reaction"' "$turn-host.log" || exit 1
    test -s "$turn-ui.json" && test -s "$turn-03-screen.png" || exit 1
  fi
)

run_reactions positive 0 && run_reactions negative 1 --drop-agent-reaction
```

- Positive must exit 0. Match the single decoded command `{convId, messageId, emoji: "👍"}` in the numbered host log to the mapped `Reports` conversation and `Ready.` reply. Verify separate user and agent broadcasts with one session each and both slots on that host item. The user chip can come from the app's optimistic update. The host log establishes that the echo was sent. Check the screenshots for one reply with no chips, then 👍, then 👍 and 🎉. Check the three numbered `*-reaction-ui.json` checkpoint trees for the corresponding actor labels `You reacted 👍` and `Agent reacted 🎉`.
- Negative must exit 1 at `Missing Agent reacted 🎉`. Check the final screenshot for `Ready.` and 👍 and the final UI tree for `You reacted 👍` with no agent chip. Match the user command and sent echo in the numbered host log. Check `drop-agent-reaction` for both host slots and zero recipients. History replies for that run exclude the suppressed agent slot.

Keep the numbered host logs, action results, UI trees and screenshots under the reported `evidence/send-and-reply/` paths. The first positive trial stopped before sending a reaction. The exported failure screenshot and UI tree show the React tip open over the reply.

After both trials pass, run the combined ordering on a fresh lane:

```sh
VERIFY_YOROZU_OUTPUT="$proof/reactions-combined" mise exec node@24.24.0 -- \
  "$bin/ci" --all-traces --simulator-prefix q955-react-combined &&
test ! -e .build/verify-yorozu/run.json
```

Verify both traces complete in filename order. In the rename trace's numbered host log, match `reaction-retired` to the completed reaction trace's mapped conversation ID. The runner checks that its old `Reports` row is gone before opening the rename trace. Check that the rename and archive patches use the rename trace's own mapped conversation ID.

## Feature entry contract

Each feature file starts with an H1 and one paragraph on the user-visible behaviour, then four H2s in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with bin/drive`, `Gotchas`.

## Feature index

| Area | Read this recipe | Evidence available |
| --- | --- | --- |
| Onboarding | [Pair a device](./pair-a-device.md) | iPhone smoke: link and fingerprint; paste passed in the expanded fake-host runs above; cancel and fresh-device proof remain open. |
| Chat | [Send and get a reply](./send-and-reply.md) | iPhone smoke: new chat, send, delivered, reply and typing lifecycle for the default trace. The expanded run above records historical proof for all 20 v1 traces. |
| Chat | [Composer, attachments and voice](./composer-media-and-voice.md) | Component tests; native chooser, share and microphone paths need device proof. |
| Conversations | [Conversations](./conversations.md) | iPhone recipes for lifecycle and search; see the historical fake-host proof above and consult the recipe’s proof status. |
| Connection | [Offline banner](./offline-banner.md) | iPhone recipe and formal checks; the smoke does not drive it. See the historical fake-host proof above. |
| Connection | [Resend after a lost session](./resend-after-reconnect.md) | iPhone recipes and a formal run-ledger check; no smoke proof for reconnect or restart. The targeted fake-host reconnect passed; host process restart remains gateway-only and unproven. |
| Connection | [Recover history after reconnect](./history-after-reconnect.md) | App model regressions; a live older-gap recipe is missing. |
| Host and permissions | [ChatGPT sign-in](./sign-in.md) | Isolated sign-in recipe; no live provider authentication in the smoke. |
| Host and permissions | [Approval cards](./approval-cards.md) | Live recipe blocked; see the entry. |
| Turn control | [Follow-up queue and steer](./follow-up-and-steer.md) | Fake-host follow-up passed in `run-K1dTbN`; isolated gateway follow-up and steer remain blocked. See the recipe. |
| System surfaces | [Notifications, widgets and Live Activity](./notifications-and-widgets.md) | Component tests; real system delivery and locked UI are separate. |
| Other clients | [Desktop and browser chat](./desktop-and-browser.md) | Desktop core conformance and browser CI; installed UI proof is separate. |
| Cross-device | [Cross-device journeys](./multi-surface-journeys.md) | Two-client core tests; native cross-platform UI proof is missing. |

## Review a change

1. Identify the affected rows, including any cross-device journey. Run the listed checks from the affected user entry point, using synthetic fixtures and isolated services.
2. In the PR, record the exact commit, platform and host, commands, final observable state, and links to CI or sanitized artifacts. Keep checks labelled **passed**, **failed**, **not run**, or **blocked**. When a fix has a reproducible regression, capture before and after where feasible.
3. Separate CI levels: the PR's `all-checks` can pass with jobs legitimately skipped by path. The isolated simulator job `verify-ios` in [Checks](../../../../.github/workflows/checks.yml) is a separate, manual run; it is not a merge gate. Its default smoke does not certify every row above.
4. Update the recipe or record the gap when the test and map disagree. Do not widen a coverage claim because an adjacent test passed.

## Not covered yet

- The native Mac app is blocked by Keychain isolation; see [the skill](../SKILL.md). The simulator uses an ad-hoc build and can show a Keychain prompt.
- iPad layout, system shortcuts, direct LAN/Tailscale route selection, and settings and diagnostics beyond the recipes above still need dedicated live coverage.
