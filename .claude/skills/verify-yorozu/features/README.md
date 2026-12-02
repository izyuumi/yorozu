# Yorozu verification map

The maintained source for verifying Yorozu's user-facing behaviour on the iPhone app (throwaway iOS Simulator) against the plugin in an isolated OpenClaw profile and a local relay. Read this index before driving, then use the matching feature file as the recipe.

## Baseline preconditions

- `bin/up` finished and `bin/doctor` passes.
- The simulator is freshly created by this run: no pairing, default settings, English.
- The isolated profile uses the deterministic reply backend, so every reply text is known in advance.
- Never drive an instance this run did not start.

## Driving conventions

- Start each recipe from the baseline unless its preconditions say otherwise. `bin/drive pair` is the shared first step after the pairing feature itself.
- Use accessibility identifiers (`composer.send`, `chat.new`), then visible labels for system alerts. Never coordinates.
- Treat each command as literal.
- A host-side effect is checked with the gateway log or the transcript, never inferred from the screen.

## Proof and skip reporting

- Screenshot after every action; `ui.json` after the last.
- Host proof: the gateway log lines and transcript rows named in the feature file.
- Record the feature id and entry point with every artifact.
- Report an unreachable path with the command tried and the unmet precondition. Never report a skipped entry point as verified through another.

Proof status: `pair-link`, `pair-fingerprint`, `send-new-chat`, `send-delivered`, `send-reply`, and `send-once` were proven on `2b662a2a9364b68e43438233992a71f9cd47e121` (2026-11-30, Asia/Tokyo). Unproven, for later PRs: offline banner, conversations, resend after reconnect including host restart, paste/cancel, fresh device, relay down/up, and gateway restart.

## Feature entry contract

Each feature file starts with an H1 and one paragraph on the user-visible behaviour, then four H2s in order: `Sub-features`, `How to get to it (user POV)`, `Driving it with bin/drive`, `Gotchas`.

## Features

- [Pair a device](./pair-a-device.md): pairing by link and by pasted code, the fingerprint prompt, cancel.
- [Send and get a reply](./send-and-reply.md): new chat, send, delivered mark, typing, reply.
- [Resend after a lost session](./resend-after-reconnect.md): a message without delivered is resent once and runs once, also across a host restart.
- [Offline banner](./offline-banner.md): the banner appears for a real outage and not for the app's own background stop.
- [Conversations](./conversations.md): new, rename, archive, search.
- [ChatGPT sign-in](./sign-in.md): owner-only banner action, device code, copy and open, resume, cancel, and refusal without owner authority.

## Not covered yet

- The Mac app (blocked: shared Keychain service, see SKILL.md).
- Ad-hoc-signed dev builds, including this skill's simulator build, show a Keychain prompt after every rebuild (see SKILL.md).
- Share extension, widgets, Live Activities, notification service, voice input (needs a microphone or the preview clip), the browser client (`openclaw yorozu pair-browser`, a Playwright surface for a later map entry), the Windows app.
