---
name: verify-yorozu
description: Drive the real Yorozu stack like a user to prove a change works - a throwaway iOS Simulator running the app, paired through a local relay to the plugin inside an isolated OpenClaw profile (never the owner's Gateway or installed app). Use after any change to apps/ios, packages/YorozuWire, plugins/openclaw-yorozu or apps/relay, before claiming it works, and when reproducing a bug report.
---

# verify-yorozu

Proves behaviour on the running stack: the app in a throwaway iOS Simulator, the plugin in an isolated OpenClaw profile, and a local relay. Unit tests (`YorozuTests`, `node --test`, the relay's vitest) prove pieces; this skill proves the user path. Read `features/README.md` before driving, then the feature file for what you changed.

## Hard isolation rules

- Never drive, restart, reconfigure or read the state of the owner's Gateway (the default OpenClaw profile) or the tmux session `yumi`. Everything here uses the profile `yorozu-verify` (`~/.openclaw-yorozu-verify`) and port 19422.
- Never run a Mac build of the app on the owner's Mac. Every Mac build shares the installed app's Keychain service, so pairing or unpairing in it can replace or delete the installed app's pairing ([docs/release.md](../../../docs/release.md#compile-checks)). The Mac surface stays out of scope until the Keychain service can be overridden per build.
- Ad-hoc-signed dev builds get a Keychain prompt after every rebuild, because each rebuild is a new signing identity. This skill's simulator build signs that way (`CODE_SIGN_IDENTITY=-`). Expect the prompt on a fresh install; it is not a product bug.
- Never use `wss://relay.yumi.to`. The isolated profile points at the local relay this skill starts.
- Never check out branches in the owner's main checkout. Work in your own worktree; the plugin is linked from it.
- Run one verification at a time per machine: the profile name and port are fixed. If `bin/doctor` reports another run's instance, stop; do not take it over.

## Launch

Use Node 26, OpenClaw with local plugin linking, the repo's pinned Tuist, and Xcode with an iOS runtime that supports iPhone 17 Pro Max. Install the relay's locked dependencies with `pnpm --filter @yorozu/relay install --frozen-lockfile` if they are missing.

From the worktree root:

```sh
.claude/skills/verify-yorozu/bin/up
```

`up` does, in order, and stops on the first failure:

1. Starts the local relay (`startRelay` from `apps/relay/src/index.ts`) on a free loopback port and writes its pid and port to `$RUN/relay.json`.
2. Creates the profile with `gateway.mode local` and the loopback fixed-reply backend (see Gotchas in `features/send-and-reply.md`). Links the worktree plugin with `plugins install --link plugins/openclaw-yorozu --force --accept-capabilities` and sets `channels.yorozu.relayUrl` to `ws://127.0.0.1:<port>` and `channels.yorozu.direct.enabled` to `false`. The CLI and gateway get a private home and an allowlisted environment.
3. Starts `openclaw --profile yorozu-verify gateway run --port 19422` in the background, logging to `$RUN/gateway.log`.
4. Creates and boots a simulator named `yorozu-verify-<run id>` as `scripts/app_preview_capture.sh` does. Builds and installs the app with `TUIST_VOICE_INPUT=0`, `tuist generate --no-open --path apps/ios`, and `xcodebuild build -scheme YorozuIOS -destination 'generic/platform=iOS Simulator'`. Builds the standalone XCUITest runner and checks the pairing screen.

`$RUN` is `${TMPDIR:-/tmp}/yorozu-verify/<run id>`. Keep the same worktree and temporary directory for all commands. The profile records the active run for `doctor`, `drive` and `down`. Evidence goes to `$RUN/evidence/` (see Evidence).

Ready means all of: `$RUN/gateway.log` contains `registered at relay`; `openclaw --profile yorozu-verify channels status` lists `yorozu` running; `xcrun simctl bootstatus <udid>` returns; the app launches to the pairing screen (`pairing.scan` or `pairing.code` is on screen).

## Doctor

```sh
.claude/skills/verify-yorozu/bin/doctor
```

Read-only. Prints one line per check and exits non-zero on the first failure:

- the relay pid in `$RUN/relay.json` is alive and its port answers;
- port 19422 is owned by the gateway pid this run started, and that gateway's profile is `yorozu-verify`;
- the gateway started Yorozu and its profile's plugin load path links to this worktree;
- the gateway log's newest `registered at relay` corresponds to a registration in the local relay log and a live socket from the recorded gateway to that relay. The plugin logs the room in the registration line, so doctor checks the URL in the profile and the socket. Any `relay.yumi.to` line fails the check;
- the simulator `yorozu-verify-<run id>` is booted and the installed app's build matches this worktree's `HEAD`.

Run it before the first drive, after any failed drive, and whenever something looks off.

## Drive

`bin/drive <action> [args]` wraps the steps the feature files use. Actions print JSON (`{"ok":true,...}`) and save evidence. The clipboard check prints `match` or `mismatch`.

- `bin/drive pair` runs the isolated profile's `yorozu pair`, opens the `open:` link with `simctl openurl`, compares the fingerprint, taps **Pair**, and waits for `conversations.new`. `bin/drive pair-code` saves an invitation for manual entry. `bin/drive devices` saves the isolated profile's device list. `bin/drive fresh-device` replaces this run's simulator for a second-device attempt while retaining the host's state.
- `bin/drive send <text>` taps `chat.new` or `conversations.new`, types into `composer.text`, taps `composer.send`, and checks delivery, the fixed reply and the host transcript. `bin/drive send --queued <text>` uses the open chat during a relay outage and checks that the new row stays undelivered.
- `bin/drive tap <accessibility id>`, `bin/drive type <accessibility id> <text>`, `bin/drive wait <accessibility id> [seconds]`.
- `bin/drive press <selector>` opens a context menu by long press. `bin/drive absent <selector> [seconds]` waits for a label or identifier to disappear.
- `bin/drive background` / `bin/drive foreground`: send the app to the Home Screen and back (scene phase changes, as a user does).
- `bin/drive fast-flips` performs two Home Screen cycles in one XCUITest and fails if they exceed one second. `bin/drive relaunch` terminates and opens the installed app.
- `bin/drive relay down` / `bin/drive relay up`: stop and restart the local relay on the same port (a network outage the app cannot tell from a real one).
- `bin/drive gateway restart`: restart the isolated gateway (a host restart), keeping its state.
- `bin/drive owner on|off` and `bin/drive auth broken-openai|clear` toggle the isolated profile's sign-in fixture. `bin/drive clipboard-matches <accessibility id>` compares the simulator clipboard and the visible sign-in code without printing either value.
- `bin/drive screenshot <name>`: `xcrun simctl io <udid> screenshot $RUN/evidence/<name>.png`.

Taps and typing run through the XCUITest runner in `.claude/skills/verify-yorozu/runner/` (its own Tuist project; it drives the installed app by bundle id `to.yumi.yorozu.ios`, so it adds nothing to the app target). Prefer accessibility identifiers (the full list: `rg -o 'accessibilityIdentifier\("[^"]*"\)' apps/ios/Sources`); fall back to the visible label for system alerts. Never tap coordinates.

## Evidence

Each drive writes to `$RUN/evidence/<feature id>/`. Set `YOROZU_VERIFY_FEATURE` to the recipe's id when reusing an action from another recipe.

- `NN-<step>-*.png`: a screenshot after every action, plus the pairing prompt, delivered state, and typing indicator for those actions. Background evidence shows the Home Screen;
- `ui.json`: the accessibility tree after the last action (from the runner);
- `gateway.log` excerpt: lines from the action's start to its end (for example `run started <messageId>`, `duplicate message skipped`);
- `transcript.json`: the isolated profile's Yorozu transcript rows from `sessions.list` and `chat.history`, called through `openclaw --profile yorozu-verify gateway call`. Compare the user transport message id with the gateway's `run started` line;
- `relay.log`: the local relay's log for the run.

Keep pairing codes private. Share the screenshots and the evidence paths for the proof.

Proof standards:

- Drive the user path (the app's own buttons, deep links, scene changes), never internal setters, test-only endpoints or `--demo`.
- Capture the action and the state after it, not only the last screen.
- Check the side effect on the host (transcript rows, gateway log) beside what the app shows.
- The local relay is the only stand-in, and it is the shipped Node relay. Nothing else is mocked except the reply backend (see `features/send-and-reply.md`).

## Cleanup

```sh
.claude/skills/verify-yorozu/bin/down
```

Stops the gateway and relay by the pids this run recorded (never by name), deletes the simulator `yorozu-verify-<run id>`, and removes `~/.openclaw-yorozu-verify`. It keeps `$RUN/evidence/` and prints its path; check that it still exists after `down`. Run `down` after every failed iteration too.

## Helpers

All in `.claude/skills/verify-yorozu/bin/`, executable, no comments (the repo bans them; `node scripts/comments.mjs check`):

| Helper | Invocation |
|---|---|
| `up` | `bin/up` (prints the run id and `$RUN`) |
| `doctor` | `bin/doctor` |
| `drive` | `bin/drive <action> [args]`, actions above |
| `down` | `bin/down` |

## Keeping it honest

Run `/maintain-verification-skill` against this skill after features change. The feature map is the source of truth for what "verified" covers; a proof that drives one convenient entry point is incomplete when the map lists others. Formal checks for the run ledger and the offline banner live in `verify-yorozu-run-ledger` and `verify-yorozu-outage-memory`.
