---
name: verify-yorozu
description: Drive the real Yorozu app like a user to prove a change works - a throwaway iOS Simulator running the app, paired through a loopback relay either to a fake host that replays the shared chat-turn traces (CI, no OpenClaw) or to the plugin inside an isolated OpenClaw profile (never the owner's Gateway or installed app). Use after any change to apps/ios, packages/YorozuWire, plugins/openclaw-yorozu or apps/relay, before claiming it works, and when reproducing a bug report.
---

# verify-yorozu

Proves behaviour on the running app in a throwaway iOS Simulator. Unit tests (`YorozuTests`, `node --test`, the relay's vitest) prove pieces; this skill proves the user path. Read `features/README.md` before driving, then the feature file for what you changed.

There are two hosts, and one run uses exactly one:

| Host | Start | Proves | Needs |
|---|---|---|---|
| Fake host | `bin/up --fake-host` | What the app shows for a host's wire events: pairing, send, delivered, typing, reply, and that typing is gone once the final reply is visible. | Node, Tuist, Xcode. No OpenClaw. This is the path for CI. |
| Isolated gateway | `bin/up` | The whole stack: the plugin inside OpenClaw profile `yorozu-verify`, the shipped relay, the host transcript. | The same, plus OpenClaw with local plugin linking. |

Cursor loads this same file: `.cursor/skills` is a symlink to `.claude/skills`, so there is one skill tree and one feature map.

## Hard isolation rules

- Never drive, restart, reconfigure or read the state of the owner's Gateway (the default OpenClaw profile) or the tmux session `yumi`. The gateway path uses the profile `yorozu-verify` (`~/.openclaw-yorozu-verify`) and port 19422. The fake-host path starts no Gateway, reads no OpenClaw profile and runs no `openclaw` command.
- Never run a Mac build of the app on the owner's Mac. Every Mac build shares the installed app's Keychain service, so pairing or unpairing in it can replace or delete the installed app's pairing ([docs/release.md](../../../docs/release.md#compile-checks)). The Mac surface stays out of scope until the Keychain service can be overridden per build.
- Ad-hoc-signed dev builds get a Keychain prompt after every rebuild, because each rebuild is a new signing identity. This skill's simulator build signs that way (`CODE_SIGN_IDENTITY=-`). Expect the prompt on a fresh install; it is not a product bug.
- Never use `wss://relay.yumi.to`. Both paths use a relay this skill starts on a loopback port.
- Never check out branches in the owner's main checkout. Work in your own worktree; the plugin is linked from it.
- Run one gateway verification at a time per machine: the profile name and port are fixed. A fake-host run belongs to its worktree (`.build/verify-yorozu/run.json`), one per worktree. If `bin/doctor` reports another run's instance, stop; do not take it over.

## Launch

Use Node 26, the repo's pinned Tuist, and Xcode with an iOS runtime that supports iPhone 17 Pro Max. Install the relay's locked dependencies with `pnpm install --frozen-lockfile --filter @yorozu/relay` if they are missing. The gateway path also needs OpenClaw with local plugin linking. A fake-host run also starts on Node 24.2 or a later Node 24.

From the worktree root, pick one:

```sh
.claude/skills/verify-yorozu/bin/up --fake-host
.claude/skills/verify-yorozu/bin/up
```

`up --fake-host` does, in order, and stops on the first failure:

1. Starts the fake host (`bin/services.ts host`): the desktop conformance suite's `fakeHost` (`apps/windows/conformance/host/fake-host.ts`), which runs the plugin's real `Hub`, pairing and Noise code against the shipped Node relay (`startRelay`), all inside one process. The relay listens on a free loopback port. A second loopback port takes the driver's two requests (a pairing link, the trace for the next turn). The host answers every message by replaying one trace from `testdata/chat-turn/` in real time. Its pid and ports go to `$RUN/host.json`, its log to `$RUN/host.log`.
2. Creates and boots the simulator, builds and installs the app, builds the XCUITest runner and checks the pairing screen, as step 4 below. Build output goes to `.build/verify-yorozu/` in the worktree, so a second run and a CI cache reuse it.

`up` (gateway) does, in order, and stops on the first failure:

1. Starts the local relay (`startRelay` from `apps/relay/src/index.ts`) on a free loopback port and writes its pid and port to `$RUN/relay.json`.
2. Creates the profile with `gateway.mode local` and the loopback fixed-reply backend (see Gotchas in `features/send-and-reply.md`). Links the worktree plugin with `plugins install --link plugins/openclaw-yorozu --force --accept-capabilities` and sets `channels.yorozu.relayUrl` to `ws://127.0.0.1:<port>` and `channels.yorozu.direct.enabled` to `false`. The CLI and gateway get a private home and an allowlisted environment.
3. Starts `openclaw --profile yorozu-verify gateway run --port 19422` in the background, logging to `$RUN/gateway.log`.
4. Creates and boots a simulator named `yorozu-verify-<run id>` as `scripts/app_preview_capture.sh` does. Builds and installs the app with `TUIST_VOICE_INPUT=0`, `tuist generate --no-open --path apps/ios`, and `xcodebuild build -scheme YorozuIOS -destination 'generic/platform=iOS Simulator'`. Builds the standalone XCUITest runner and checks the pairing screen.

Either form takes `--simulator-prefix <prefix>` last, for an orchestrator that must own the simulator's name: the device is then `<prefix>-<run id>`.

`$RUN` is `${TMPDIR:-/tmp}/yorozu-verify/<run id>`. Keep the same worktree and temporary directory for all commands. The profile (gateway) or `.build/verify-yorozu/run.json` (fake host) records the active run for `doctor`, `drive` and `down`, which pick the host from that record. Evidence goes to `$RUN/evidence/` (see Evidence).

Ready, fake host: `$RUN/host.json` exists and its pid owns both ports; `xcrun simctl bootstatus <udid>` returns; the app launches to the pairing screen (`pairing.scan` or `pairing.code` is on screen).

Ready, gateway: `$RUN/gateway.log` contains `registered at relay`; `openclaw --profile yorozu-verify channels status` lists `yorozu` running; the simulator and pairing screen as above.

## Doctor

```sh
.claude/skills/verify-yorozu/bin/doctor
```

Read-only. Prints one line per check and exits non-zero on the first failure.

Fake host:

- the pid in `$RUN/host.json` is the one this run started, owns the relay port and the control port, and the relay port answers;
- that process holds a socket to its own loopback relay, its log has no `relay.yumi.to` line, and the run recorded no gateway and no separate relay;
- the simulator is booted and the installed app's build matches this worktree's `HEAD`.

Gateway:

- the relay pid in `$RUN/relay.json` is alive and its port answers;
- port 19422 is owned by the gateway pid this run started, and that gateway's profile is `yorozu-verify`;
- the gateway started Yorozu and its profile's plugin load path links to this worktree;
- the gateway log's newest `registered at relay` corresponds to a registration in the local relay log and a live socket from the recorded gateway to that relay. The plugin logs the room in the registration line, so doctor checks the URL in the profile and the socket. Any `relay.yumi.to` line fails the check;
- the simulator `yorozu-verify-<run id>` is booted and the installed app's build matches this worktree's `HEAD`.

Run it before the first drive, after any failed drive, and whenever something looks off.

## Drive

`bin/drive <action> [args]` wraps the steps the feature files use. Actions print JSON (`{"ok":true,...}`) and save evidence. The clipboard check prints `match` or `mismatch`.

Both hosts:

- `bin/drive pair` gets a one-time link and the host fingerprint (from the fake host, or from the isolated profile's `yorozu pair`), opens the link with `simctl openurl`, compares the fingerprint, taps **Pair**, and waits for `conversations.new`.
- `bin/drive tap <accessibility id>`, `bin/drive type <accessibility id> <text>`, `bin/drive wait <accessibility id> [seconds]`.
- `bin/drive press <selector>` opens a context menu by long press. `bin/drive absent <selector> [seconds]` waits for a label or identifier to disappear.
- `bin/drive background` / `bin/drive foreground`: send the app to the Home Screen and back (scene phase changes, as a user does).
- `bin/drive fast-flips` performs two Home Screen cycles in one XCUITest and fails if they exceed one second. `bin/drive relaunch` terminates and opens the installed app.
- `bin/drive screenshot <name>`: `xcrun simctl io <udid> screenshot $RUN/evidence/<name>.png`.

Fake host only:

- `bin/drive turn [trace id]` plays one chat turn from `testdata/chat-turn/<trace id>.json` (default `final-reply-typing-stop-dropped`). It opens a new chat, sends the trace's message through the composer, and the fake host answers with the trace's wire events at the trace's pace. One XCUITest watches the whole turn: delivered mark, typing indicator visible, final reply visible, typing indicator gone within 3 seconds of the reply, and no typing indicator, a visible reply and no stall banner through the trace's quiet period after the reply (31 seconds for the default). Then the driver checks the host's log: the message arrived once, every event reached one session, the trace finished. Traces that need a second send, a lost connection, a relaunch, a `history` answer or an injected event are refused; `test/fake-host.test.ts` lists the ones accepted.

Gateway only (a fake-host run refuses them and says so):

- `bin/drive pair-code` saves an invitation for manual entry. `bin/drive devices` saves the isolated profile's device list. `bin/drive fresh-device` replaces this run's simulator for a second-device attempt while retaining the host's state.
- `bin/drive send <text>` taps `chat.new` or `conversations.new`, types into `composer.text`, taps `composer.send`, and checks delivery, the fixed reply and the host transcript. `bin/drive send --queued <text>` uses the open chat during a relay outage and checks that the new row stays undelivered.
- `bin/drive relay down` / `bin/drive relay up`: stop and restart the local relay on the same port (a network outage the app cannot tell from a real one).
- `bin/drive gateway restart`: restart the isolated gateway (a host restart), keeping its state.
- `bin/drive owner on|off` and `bin/drive auth broken-openai|clear` toggle the isolated profile's sign-in fixture. `bin/drive clipboard-matches <accessibility id>` compares the simulator clipboard and the visible sign-in code without printing either value.

Taps and typing run through the XCUITest runner in `.claude/skills/verify-yorozu/runner/` (its own Tuist project; it drives the installed app by bundle id `to.yumi.yorozu.ios`, so it adds nothing to the app target and nothing to `apps/ios/Project.swift`). Prefer accessibility identifiers (the full list: `rg -o 'accessibilityIdentifier\("[^"]*"\)' apps/ios/Sources`); fall back to the visible label for system alerts. Never tap coordinates.

## Evidence

Each drive writes to `$RUN/evidence/<feature id>/`. Set `YOROZU_VERIFY_FEATURE` to the recipe's id when reusing an action from another recipe.

- `NN-<step>-*.png`: a screenshot after every action, plus the pairing prompt, delivered state, and typing indicator for those actions. A `turn` adds `reply`, `typing-gone` and `quiet` (the end of the quiet period). Background evidence shows the Home Screen;
- `NN-<step>-action.json`: the action's result. For a `turn`: the trace, the message id and the host's events in the order sent;
- `ui.json`: the accessibility tree after the last action (from the runner);
- `gateway.log` excerpt (gateway): lines from the action's start to its end (for example `run started <messageId>`, `duplicate message skipped`);
- `host.log` excerpt (fake host): one JSON line for each message taken, each wire event sent and each `Hub` log line, from the action's start to its end;
- `transcript.json` (gateway): the isolated profile's Yorozu transcript rows from `sessions.list` and `chat.history`, called through `openclaw --profile yorozu-verify gateway call`. Compare the user transport message id with the gateway's `run started` line;
- `relay.log` (gateway): the local relay's log for the run.

Keep pairing codes private. Share the screenshots and the evidence paths for the proof.

Proof standards:

- Drive the user path (the app's own buttons, deep links, scene changes), never internal setters, test-only endpoints or `--demo`.
- Capture the action and the state after it, not only the last screen.
- Check the side effect on the host (transcript rows, gateway log, or the fake host's log) beside what the app shows.
- Gateway path: the local relay is the only stand-in, and it is the shipped Node relay. Nothing else is mocked except the reply backend (see `features/send-and-reply.md`).
- Fake-host path: the app, the relay and the plugin's `Hub`, pairing and encryption are real. OpenClaw, the plugin's conversation and history code and the agent are not there: the host's events come from a trace. A fake-host proof says what the app does with those events and nothing about whether the plugin sends them.

## Cleanup

```sh
.claude/skills/verify-yorozu/bin/down
```

Stops what this run started by the pids it recorded (never by name): the fake host, or the gateway, relay and reply backend. Deletes the run's simulator. Removes `~/.openclaw-yorozu-verify` (gateway) or `.build/verify-yorozu/run.json` (fake host; the build output beside it stays for the next run). It keeps `$RUN/evidence/` and prints its path; check that it still exists after `down`. Run `down` after every failed iteration too.

## Helpers

All in `.claude/skills/verify-yorozu/bin/`, executable, no comments (the repo bans them; `node scripts/comments.mjs check`):

| Helper | Invocation |
|---|---|
| `up` | `bin/up [--fake-host] [--simulator-prefix <prefix>]` (prints the run id and `$RUN`) |
| `doctor` | `bin/doctor` |
| `drive` | `bin/drive <action> [args]`, actions above |
| `down` | `bin/down` |

`node --test '.claude/skills/verify-yorozu/test/*.test.ts'` checks the helpers themselves without a simulator.

## CI

The job a workflow needs, on a macOS runner with Xcode, an iOS simulator runtime, Node 26, pnpm and the pinned Tuist:

```sh
pnpm install --frozen-lockfile --filter @yorozu/relay
.claude/skills/verify-yorozu/bin/up --fake-host
.claude/skills/verify-yorozu/bin/doctor
.claude/skills/verify-yorozu/bin/drive pair
.claude/skills/verify-yorozu/bin/drive turn
.claude/skills/verify-yorozu/bin/down
```

Run `down` whatever the earlier steps did, then upload `$RUN/evidence/` (the path `up` and `down` print). Cache `.build/verify-yorozu/`.

## Keeping it honest

Run `/maintain-verification-skill` against this skill after features change: drive the changed feature with this skill, fix the recipe or the helper where the run and the map disagree, record the new proof (commit and date) in the feature file and in `features/README.md`, and move what is still unproven into the list there. The feature map is the source of truth for what "verified" covers; a proof that drives one convenient entry point is incomplete when the map lists others. Formal checks for the run ledger and the offline banner live in `verify-yorozu-run-ledger` and `verify-yorozu-outage-memory`.
