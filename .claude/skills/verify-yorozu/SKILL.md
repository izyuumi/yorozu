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

Cursor agents load this same tree: `.cursor/skills` is a tracked symlink to `.claude/skills`, so `.cursor/skills/verify-yorozu/SKILL.md` is this file and there is one skill tree and one feature map.

## Hard isolation rules

- Never drive, restart, reconfigure or read the state of the owner's Gateway (the default OpenClaw profile) or the tmux session `yumi`. The gateway path uses the profile `yorozu-verify` (`~/.openclaw-yorozu-verify`) and port 19422. The fake-host path starts no Gateway, reads no OpenClaw profile and runs no `openclaw` command.
- Never run a Mac build of the app on the owner's Mac. Every Mac build shares the installed app's Keychain service, so pairing or unpairing in it can replace or delete the installed app's pairing ([docs/release.md](../../../docs/release.md#compile-checks)). The Mac surface stays out of scope until the Keychain service can be overridden per build.
- Ad-hoc-signed dev builds get a Keychain prompt after every rebuild, because each rebuild is a new signing identity. This skill's simulator build signs that way (`CODE_SIGN_IDENTITY=-`). Expect the prompt on a fresh install; it is not a product bug.
- Never use `wss://relay.yumi.to`. Both paths use a relay this skill starts on a loopback port.
- Never check out branches in the owner's main checkout. Work in your own worktree; the plugin is linked from it.
- Run one gateway verification at a time per machine: the profile name and port are fixed. A fake-host run belongs to its worktree (`.build/verify-yorozu/run.json`), one per worktree, and it does not start while this worktree has a gateway run, or the other way round. If `bin/up` says the worktree already has a run, nothing was started and nothing is yours to clean: leave that run to its owner and do not run `bin/down`. If `bin/doctor` reports another run's instance, stop; do not take it over.

## Launch

Use Node 26, the repo's pinned Tuist, and Xcode with an iOS runtime that supports iPhone 17 Pro Max. Install the relay's locked dependencies with `pnpm install --frozen-lockfile --filter @yorozu/relay` if they are missing. The gateway path also needs OpenClaw with local plugin linking. A fake-host run also starts on Node 24.2 or a later Node 24.

From the worktree root, pick one:

```sh
.claude/skills/verify-yorozu/bin/up --fake-host
.claude/skills/verify-yorozu/bin/up
```

`up --fake-host` does, in order, and stops on the first failure:

1. Starts the fake host (`bin/services.ts host`): the desktop conformance suite's `fakeHost` (`apps/windows/conformance/host/fake-host.ts`), which runs the plugin's real `Hub`, pairing and Noise code against the shipped Node relay (`startRelay`), all inside one process. The relay listens on a free loopback port. A second loopback port takes the driver's pairing, trace and recipe requests. The host answers every message by replaying one trace from `testdata/chat-turn/` in real time. Its pid and ports go to `$RUN/host.json`, its log to `$RUN/host.log`.
2. Creates and boots the simulator, builds and installs the app, builds the XCUITest runner and checks the pairing screen, as step 4 below. Build output goes to `.build/verify-yorozu/` in the worktree, so a second run and a CI cache reuse it.

`up` (gateway) does, in order, and stops on the first failure:

1. Starts the local relay (`startRelay` from `apps/relay/src/index.ts`) on a free loopback port and writes its pid and port to `$RUN/relay.json`.
2. Creates the profile with `gateway.mode local` and the loopback fixed-reply backend (see Gotchas in `features/send-and-reply.md`). Links the worktree plugin with `plugins install --link plugins/openclaw-yorozu --force --accept-capabilities` and sets `channels.yorozu.relayUrl` to `ws://127.0.0.1:<port>` and `channels.yorozu.direct.enabled` to `false`. The CLI and gateway get a private home and an allowlisted environment.
3. Starts `openclaw --profile yorozu-verify gateway run --port 19422` in the background, logging to `$RUN/gateway.log`.
4. Creates and boots a simulator named `yorozu-verify-<run id>` as `scripts/app_preview_capture.sh` does. Builds and installs the app with `TUIST_VOICE_INPUT=0`, `tuist generate --no-open --path apps/ios`, and `xcodebuild build -scheme YorozuIOS -destination 'generic/platform=iOS Simulator'`. Builds the standalone XCUITest runner and checks the pairing screen.

Either form takes `--simulator-prefix <prefix>` last, for an orchestrator that must own the simulator's name: the device is then `<prefix>-<run id>`.

An `up` that fails or is interrupted after it took the worktree releases what it started before it exits: it stops its host processes, deletes its simulator and removes its run record, then exits with the failure's status. `$RUN`, with `build.log`, the service logs and `evidence/`, stays. There is nothing to clean up after a failed `up`.

Interrupts: SIGINT, SIGTERM and SIGHUP are handled at any point of `up` and `ci`, also in the middle of the simulator build. Every command that can take long is a child in its own process group that the driver waits for without blocking: the builds, `tuist generate`, every `simctl` call (boot, boot wait, shutdown, install, launch, delete, `openurl` for the pairing link), the XCUITest run, the attachment export, and every `openclaw` call. On a signal the driver first stops each child that is running: SIGTERM to its group, and SIGKILL to the group 10 seconds after that SIGTERM, also when the group's leader has already exited. It waits until the whole group is gone. Then it releases the run this process took and no other (host processes, then the simulator, then the run record), keeps `$RUN`, and exits with 128 plus the signal number: 130, 143 or 129. A signal while `up` waits for the worktree's lock ends it before it takes a run or starts a host. A signal during the release does not stop the release, and the process still exits with the signal's status, also when every step before it passed. The first signal decides the status. Only local probes block the driver (`ps`, `lsof`, `nc`, `pgrep`, `plutil`, `git rev-parse`, `which`), each with a configurable 60-second default limit; a signal that arrives during one is acted on at the next step and before any normal exit. An interrupted standalone `drive` stops its child the same way and exits with the same status; it took no run, so it releases none and the run stays for `down <run id>`. An interrupted `down` finishes its teardown first.

`$RUN` is `${TMPDIR:-/tmp}/yorozu-verify/<run id>`, or `$VERIFY_YOROZU_ROOT/yorozu-verify/<run id>` when `up` or `ci` got that variable (see CI). The run record keeps `$RUN`'s full path, so `doctor`, `drive` and `down` find it from the same worktree whatever their own `TMPDIR` is; a record written before the path was kept still needs the same temporary directory. The profile (gateway) or `.build/verify-yorozu/run.json` (fake host) records the active run for `doctor`, `drive` and `down`, which pick the host from that record. Evidence goes to `$RUN/evidence/` (see Evidence).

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
- the simulator with the UDID in `$RUN/simulator.json` is booted and the installed app's build matches this worktree's `HEAD`.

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

- `bin/drive turn [trace id]` plays one chat turn from `testdata/chat-turn/<trace id>.json` (default `final-reply-typing-stop-dropped`). It opens a new chat, sends the trace's message through the composer, and the fake host answers with the trace's wire events at the trace's pace. One XCUITest watches the whole turn: delivered mark, typing indicator visible, final reply visible, typing indicator absent at the first look after the reply is seen (no grace period), and the typing indicator not coming back at any point of the trace's quiet period after the reply (31 seconds for the default). At the end of that period it checks once that the reply is still shown and the stall banner is not. Then the driver checks the host's log: the message arrived once, every event reached one session, the trace finished. This is the default smoke drive. With an explicit ID the runner opens a fresh trace conversation, sends each composer message, drives lifecycle steps and checks the shared fixture checkpoints against the screen. The host holds Hub receipts until their scripted delivery, maps IDs across real sessions and answers the client’s sync requests. Duplicate decoded events are sent as newly sealed events.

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
- `NN-<step>-action.json`: the action's result. The default `turn` records the trace, message ID and ordered host events. The named rename/archive trace records the final mapped host conversation and empty transcript;
- `ui.json`: the accessibility tree after the last action (from the runner);
- `gateway.log` excerpt (gateway): lines from the action's start to its end (for example `run started <messageId>`, `duplicate message skipped`);
- `host.log` excerpt (fake host): one JSON line for each message taken, each wire event sent and each `Hub` log line, from the action's start to its end;
- `transcript.json` (gateway): the isolated profile's Yorozu transcript rows from `sessions.list` and `chat.history`, called through `openclaw --profile yorozu-verify gateway call`. Compare the user transport message id with the gateway's `run started` line;
- `relay.log` (gateway): the local relay's log for the run.

A pairing link carries a token and a secret. The automatic steps (`bin/ci`, `bin/drive pair`, `bin/drive pair-code`) keep it out of the evidence: `NN-pair-code.json` and the action JSON keep the fingerprint and write `[pairing link redacted]` for the link. `bin/drive pair-code` prints the link once on standard output for the manual steps; keep that output private. A link entered by hand is not redacted: `bin/drive type pairing.code <link>` saves its arguments in `NN-type-action.json`, and the screenshot and `ui.json` taken after it can show the field's text. So the evidence of a `bin/ci` run holds no pairing link and is what to share or upload; the evidence of a run with manual pairing steps (a typed or pasted link) stays private. The private home, raw host log, pairing receipts and test bundles stay in `$RUN`. The workflow collects the build and test-runner logs separately.

Proof standards:

- Drive the user path (the app's own buttons, deep links, scene changes), never internal setters, test-only endpoints or `--demo`.
- Capture the action and the state after it, not only the last screen.
- Check the side effect on the host (transcript rows, gateway log, or the fake host's log) beside what the app shows.
- Gateway path: the local relay is the only stand-in, and it is the shipped Node relay. Nothing else is mocked except the reply backend (see `features/send-and-reply.md`).
- Fake-host path: the app, the relay and the plugin's `Hub`, pairing and encryption are real. OpenClaw, the plugin's conversation and history code and the agent are not there: the host's events come from a trace. A fake-host proof says what the app does with those events and nothing about whether the plugin sends them.

## Cleanup

```sh
.claude/skills/verify-yorozu/bin/down <run id>
```

Stops what that run started by the pids it recorded (never by name): the fake host, or the gateway, relay and reply backend. Deletes the run's simulators (below). Removes `~/.openclaw-yorozu-verify` (gateway) or `.build/verify-yorozu/run.json` (fake host; the build output beside it stays for the next run). It keeps `$RUN/evidence/` and prints its path; check that it still exists after `down`.

Simulators are deleted by recorded UDID and by nothing else:

- Every `simctl create` of a run writes its answer, the new UDID, straight into a file of its own, `$RUN/simulators/<n>`, which exists before the command starts. The UDID is on disk the moment `simctl` prints it, also when the driver is killed before it reads the answer. `$RUN/simulator.json` names the run's current simulator for `doctor` and `drive`.
- `down`, the release at the end of `ci` and of a failed `up`, and `drive fresh-device` read those files, ask `xcrun simctl list devices -j` once, shut down and delete each recorded UDID that the inventory lists, then ask the inventory again and fail if a recorded UDID is still there. They need nothing from the process that created the simulator, so `down <run id>` cleans up after a driver that was killed.
- A device this run has no UDID for is never deleted, whatever its name: there is no prefix, substring or pattern matching, and a foreign simulator that carries the run's exact name is left alone and does not get in the way of `doctor` or `down`.
- The inventory has to be a JSON object with a `devices` map. A `simctl list` that fails, times out, prints nothing or prints anything else fails the cleanup: nothing counts as deleted, the exit status is non-zero and the run record stays, so `down <run id>` can be run again.
- If a create ended without a UDID in its file (it was killed or timed out mid-way) and a simulator with this run's name exists afterwards, `down` names that UDID, does not delete it, exits non-zero and keeps the run record. Check that the device is this run's, delete it with `xcrun simctl delete <udid>`, and run `down <run id>` again.

Who cleans up what:

- Cleanup belongs to the run that took the worktree. `down <run id>` (the id `up` printed) stops that run and nothing else: it reads the run record, checks that the record still names that id before it stops anything and again before it removes the record, and when the worktree's active run is another one it prints `Nothing stopped` and exits 0. An empty or malformed id is a usage error. Scripts always pass the id.
- `down` without an id stops whatever run is active in this worktree. Use it only by hand, for a run you started. Never run it after an `up` that reported another run.
- Taking and giving back the worktree's run record happen one at a time. `up` (the checks, writing the record, and the moment the process counts the run as its own) and the last step of `down` (the check that the record still names the run, and its removal) each hold the worktree's lock, `.build/verify-yorozu/lock/`: a directory that holds one file naming the holder's pid and start time, put in place with one atomic rename. A command that finds the lock held waits up to 30 seconds. The lock is stale only when the process it names no longer exists (same pid and start time); only then does a waiter remove that holder's file, by its unique name, so a live holder's lock is never taken. The start time is read with a fixed time zone and locale (`TZ=UTC LC_ALL=C ps`), so callers whose shells differ in `TZ` or locale see the same value for the same process. A `down` that finds its run already released by another caller prints `already released` and removes nothing, even when a new run has taken the worktree since; that includes a second `down` whose simulator delete failed because the first had already deleted it. The run record is published whole or not at all: `up` writes it to a draft file beside it and hard-links the draft to the record's name, which fails when a record exists. A write that fails leaves no record. An `up` that fails between publishing the record and owning the run removes the record again.
- A failed or interrupted `up` and `bin/ci` release their own run themselves (see Launch and CI); do not follow them with `down`.
- A failed `drive` in a run started with `up` leaves the run alive so you can look: run `bin/doctor`, read the evidence, drive again, then `down <run id>`.

## Helpers

All in `.claude/skills/verify-yorozu/bin/`, executable, no comments (the repo bans them; `node scripts/comments.mjs check`):

| Helper | Invocation |
|---|---|
| `up` | `bin/up [--fake-host] [--simulator-prefix <prefix>]` (prints the run id and `$RUN`) |
| `doctor` | `bin/doctor` |
| `drive` | `bin/drive <action> [args]`, actions above |
| `down` | `bin/down [run id]` |
| `ci` | `bin/ci [--all-traces] [--simulator-prefix <prefix>]` (fake host: up, doctor, pair, turn, and always the cleanup) |

`node --test '.claude/skills/verify-yorozu/test/*.test.ts'` checks the helpers themselves without a simulator.

## CI

The job a workflow needs, on a macOS runner with Xcode, an iOS simulator runtime, Node 26, pnpm and the pinned Tuist:

```sh
pnpm install --frozen-lockfile --filter @yorozu/relay
.claude/skills/verify-yorozu/bin/ci
```

`bin/ci` is one process that runs `up --fake-host`, `doctor`, `drive pair` and `drive turn`, stops at the first failure, and in every case (success, a failed step, SIGINT, SIGTERM or SIGHUP at any point, the build included) releases the run it started before it exits: host stopped, simulator deleted, run record removed. It exits 0 only when every step passed. When a command it ran failed, it exits with that command's own status (65 for a failed `xcodebuild` build or XCUITest); any other failure exits 1; after a signal it exits 130, 143 or 129 (see Launch, Interrupts). The failing step's error is printed first. It never touches a run it did not start: when the worktree already has a run it fails at once and leaves that run alone. Do not add a `down` step after it. Give the job's cancellation enough grace for the release, because it shuts down and deletes a simulator, and a child that ignores SIGTERM adds up to 10 seconds. Measured from the signal to the exit on an earlier revision of this driver: 27 seconds while the simulator was still booting, and 4 seconds during the build step when that step was a sleeping process put in place of `xcodebuild` for the measurement. A cancellation during a real compile has not been measured.

With `--all-traces`, CI pairs by paste and drives 23 traces in filename order. These include 20 v1 traces and three v2 traces, `reaction-both-ways`, `rename-archive-round-trip` and `reply-with-attachment`. It reports two v2 skips for #955, `attachment-missing` and `delete-survives-stale-list-and-reply`. It also drives the offline-banner, resend-after-reconnect and conversations recipes. Each recipe also runs as `bin/drive <recipe>` on the fake host. Paste submits the link itself. Its first retained screenshot shows the paired app. The runner omits paste evidence on failure before confirmation. A failed named trace assertion with a retained screenshot exits 1. The hosted `verify-ios` job remains advisory and invokes default smoke coverage. Operator commands and current proof status are in [the feature map](features/README.md#expanded-fake-host-run).

`bin/drive turn rename-archive-round-trip` uses the rename alert and the Archive and Unarchive context-menu actions. The fake host captures each patch before its usual dispatch and compares the mapped conversation ID and exact payload in fixture order. The runner submits “Reports for May” and requires the host's “May Reports” title on the active and Archived rows. The numbered host excerpt records patch payloads, updates, checkpoints and completion alongside the UI screenshots. Append `--drop-rename-confirmation` on a fresh fake-host run to retain the host's rename and suppress its first post-rename broadcast. Expect exit 1 at “Missing conversation with title May Reports”, a failure screenshot and a `drop-rename-confirmation` host entry. The 15-minute virtual-clock tail stays in the unit replays.

`bin/drive turn reaction-both-ways` uses the shipped React menu. See [the reaction candidate](features/README.md#reaction-both-ways-candidate) for the independent positive and agent-only suppression trials.

Afterwards, also when the job failed, upload `$RUN/evidence/`. A `bin/ci` run's evidence holds no pairing link (see Evidence). Cache `.build/verify-yorozu/`.

The simulator limits apply to every command. Only `ci` reads the work budget. Only `up` and `ci` create a root or publish outputs.

| Variable | Default | Allowed | Effect |
|---|---|---|---|
| `VERIFY_YOROZU_COMMAND_TIMEOUT_S` | 60 for probes and fake-host startup/stop | whole seconds, 1 to 1800 | Sets the default for probes and commands without an explicit action limit. Each service startup and stop gets this limit separately. Explicit limits still apply, including 300 seconds for Tuist and 300–1200 seconds for Xcode. All limits fit within the remaining CI budget. |
| `VERIFY_YOROZU_BOOT_TIMEOUT_S` | 180 | whole seconds, 1 to 1800 | Maximum for each `simctl bootstatus <udid> -b` after boot and before install or launch. |
| `VERIFY_YOROZU_SIMCTL_TIMEOUT_S` | 60 | whole seconds, 1 to 600 | How long any other single `simctl` call may take (list, create, boot, shutdown, install, launch, terminate, delete, screenshot, clipboard), in the release too. The `openurl` for the pairing link keeps its 30 seconds unless this value is larger. |
| `VERIFY_YOROZU_SPAWN_TIMEOUT_S` | 300 | whole seconds, 1 to 1800 | Maximum for one `simctl spawn` on the booted device. |
| `VERIFY_YOROZU_CI_WORK_TIMEOUT_S` | unset | whole seconds, 1 to 3600 | Shared work budget for `ci`. Each call gets at most the remaining time. Release can continue until 90 seconds past the work deadline. |
| `VERIFY_YOROZU_ROOT` | unset: `$TMPDIR` | an absolute path that does not exist; its parent does | The folder that holds `yorozu-verify/<run id>`. The command creates it itself, mode 700, as its first action. If the path exists (a folder, a file, a symbolic link, also a dangling one) or cannot be created, the command fails with status 1 before it takes the worktree, starts a host or creates a simulator, and it reports nothing. |
| `VERIFY_YOROZU_OUTPUT` | unset: nothing written | an absolute file path | Once the run folder and its `evidence/` exist, the command appends three lines to this file: `run_id=<run id>`, `run=<$RUN>`, `evidence=<$RUN/evidence>`. In GitHub Actions pass `"$GITHUB_OUTPUT"`. |

A value outside the allowed range (also an empty one) is an error with status 1, printed before anything is created.

In `bin/ci`, `GITHUB_SHA` or `VERIFY_SHA` identifies the workflow checkout. Each must be a full 40-digit hexadecimal SHA and both must agree when supplied. Without either value, the build reads Git HEAD before and after compilation and doctor checks it again. The installed binary and plist hashes are checked in both modes.

The manual Checks job allows 12, 14 or 16 minutes for the drive. Work gets 600, 720 or 840 seconds respectively. The remaining 120 seconds cover 90 seconds of release budget and 30 seconds for termination and exit. At the largest setting, warm-up (8 minutes), drive (16), fallback cleanup (4), evidence collection (1) and upload (2) total 31 minutes. Setup and job overhead share the remaining 3 minutes of the 34-minute job.

Each finite command logs its operation and resolved limit before spawn, then elapsed milliseconds and outcome. The fresh simulator restarts after setting AppleLanguages and AppleLocale so system prompts use US English. Shutdown, boot and bootstatus share the remaining work budget and retain their individual caps. On success or failure, the workflow stages the attempt’s drive log, including these timings, the reported run’s available build and runner output, and its automatic CI evidence. If the registered run’s evidence directory is missing, its available logs still upload. A failure before run registration publishes only the attempt’s drive log.

During service cleanup the driver checks the recorded PID and start time before each signal. A failed identity check leaves the record for the workflow’s fallback cleanup.

Evidence and cleanup in a job, without searching any folder:

```sh
VERIFY_YOROZU_ROOT="$RUNNER_TEMP/verify-yorozu-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" \
VERIFY_YOROZU_OUTPUT="$GITHUB_OUTPUT" \
  .claude/skills/verify-yorozu/bin/ci
```

- The step's outputs `run_id`, `run` and `evidence` exist only when this invocation created its root and its run folder, and they name that run and no other. Upload `evidence` when the output is set; when it is empty there is nothing of this job to upload, and the job must not look into `VERIFY_YOROZU_ROOT` or `$TMPDIR` instead, because a folder found there may be older than the job.
- `bin/ci` releases its run itself. A step that always runs covers the cases where it could not (the runner killed it, or the inventory did not answer): `.claude/skills/verify-yorozu/bin/down "$run_id"`, only when the `run_id` output is set, with the same simulator limits. It stops the recorded host, deletes the recorded simulators as described under Cleanup, exits non-zero when it could not confirm that, and prints `Nothing stopped` and exits 0 when `ci` had already released the run. The job needs no simulator sweep of its own, and must not delete simulators by name.

A job that needs its own steps between `up` and the cleanup keeps the id from `up`'s `run id=<id>` line (or the `run_id` output) and ends with `bin/down "$id"` in a step that always runs. If `up` failed, the id is empty (a usage error, nothing stopped) or names a run `up` already released (`Nothing stopped`), so that step cannot stop another run.

## Keeping it honest

Run `/maintain-verification-skill` against this skill after features change: drive the changed feature with this skill, fix the recipe or the helper where the run and the map disagree, record the new proof (commit and date) in the feature file and in `features/README.md`, and move what is still unproven into the list there. The feature map is the source of truth for what "verified" covers; a proof that drives one convenient entry point is incomplete when the map lists others. Formal checks for the run ledger and the offline banner live in `verify-yorozu-run-ledger` and `verify-yorozu-outage-memory`.
