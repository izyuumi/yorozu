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

`pair-link`, `pair-fingerprint`, `send-new-chat`, `send-delivered`, `send-reply`, and `send-once` were proven on `2b662a2a9364b68e43438233992a71f9cd47e121` (2026-11-30, Asia/Tokyo), against the isolated gateway. `pair-link`, `pair-fingerprint`, `send-new-chat`, `send-delivered`, `send-typing`, `send-reply`, and `send-typing-clears` (typing gone once the final reply is visible, trace `final-reply-typing-stop-dropped`) were proven against the fake host in one `bin/ci` run on `3fca86e9b0bc60d6817e4c79d97517cde6b91a87` with this PR's changes (2026-12-07, Asia/Tokyo), evidence kept, before that in one `bin/ci` run on `dad82d0aa6804950f8696e4b059a5af0cffbeecc` with the changes of this PR's first commit (same date), and before that on `15821a0232e1e537e73ad28b5ac93932168f9ff3` with the fix of #918 (same date), twice: step by step (launch, doctor, `drive pair`, `drive turn`, `down <run id>`) and in one `bin/ci` run. Interrupts, on `dad82d0aa6804950f8696e4b059a5af0cffbeecc` with the changes of this PR's first commit (2026-12-07, Asia/Tokyo), not repeated since: SIGINT during the simulator boot, before the build, and SIGTERM during a build that was replaced by a long sleep for that run only each stopped the running child, released the host, the simulator and the run record, kept the evidence, and exited 130 and 143. Red run, on `15821a0232e1e537e73ad28b5ac93932168f9ff3` and the same date, not repeated since: with a host changed for that run only to send `typing true` 2 seconds after the final reply, `bin/ci` failed at "typing does not come back", exited 1, kept the evidence (dots under the reply in the last screenshot) and released its host and simulator. That shows the check fails when the dots are on screen after the reply; it was not run against an app with the t603 bug. Unproven, for later PRs: offline banner, conversations, resend after reconnect including host restart, paste/cancel, fresh device, relay down/up, gateway restart, sign-in, approval cards, follow-up queue and steer, and every `bin/drive turn` trace but `final-reply-typing-stop-dropped`.

</details>

## Feature entry contract

Each feature file starts with an H1 and one paragraph on the user-visible behaviour, then four H2s in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with bin/drive`, `Gotchas`.

## Feature index

| Area | Read this recipe | Evidence available |
| --- | --- | --- |
| Onboarding | [Pair a device](./pair-a-device.md) | iPhone smoke: link and fingerprint; paste and cancel are separate paths. |
| Chat | [Send and get a reply](./send-and-reply.md) | iPhone smoke: new chat, send, delivered, reply and typing lifecycle for the default trace. |
| Chat | [Composer, attachments and voice](./composer-media-and-voice.md) | Component tests; native chooser, share and microphone paths need device proof. |
| Conversations | [Conversations](./conversations.md) | iPhone recipes for lifecycle and search; consult each recipe’s proof status. |
| Connection | [Offline banner](./offline-banner.md) | iPhone recipe and formal checks; the smoke does not drive it. |
| Connection | [Resend after a lost session](./resend-after-reconnect.md) | iPhone recipes and a formal run-ledger check; no smoke proof for reconnect or restart. |
| Connection | [Recover history after reconnect](./history-after-reconnect.md) | App model regressions; a live older-gap recipe is missing. |
| Host and permissions | [ChatGPT sign-in](./sign-in.md) | Isolated sign-in recipe; no live provider authentication in the smoke. |
| Host and permissions | [Approval cards](./approval-cards.md) | Live recipe blocked; see the entry. |
| Turn control | [Follow-up queue and steer](./follow-up-and-steer.md) | Live recipe blocked; see the entry. |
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
