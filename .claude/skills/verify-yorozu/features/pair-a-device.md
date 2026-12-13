# Pair a device

Pairing connects a fresh app to a host. The user opens the one-time link (or pastes it), compares the host fingerprint in the "Pair with this host?" prompt, taps Pair, and lands on the conversation list. Cancel leaves the app unpaired.

Proof status: `pair-link` and `pair-fingerprint` were proven on `2b662a2a9364b68e43438233992a71f9cd47e121` (2026-11-30, Asia/Tokyo), against the isolated gateway, and against the fake host through `bin/ci` on `3fca86e9b0bc60d6817e4c79d97517cde6b91a87` with this PR's changes (2026-12-07, Asia/Tokyo). `pair-paste` passed against the fake host in `run-K1dTbN` and `run-LegPJm`. Cancel and fresh-device proof remain open.

## Sub-features

- `pair-link` pairs from an opened `yorozu://pair?…` link.
- `pair-paste` pairs from a link pasted into the pairing field.
- `pair-fingerprint` shows the same fingerprint the host printed.
- `pair-cancel` leaves the app unpaired and the code unspent.

## How to get to it (user POV)

- Open the link from `openclaw yorozu pair` (on a phone, by scanning the QR; here, `simctl openurl`).
- On the pairing screen, tap Paste (`pairing.paste`) or type into the code field (`pairing.code`) and tap `pairing.submit`. Driven with `bin/drive type pairing.code <link>`, the link lands in that action's JSON and can show in its screenshot and `ui.json`: evidence of a run with a typed or pasted link is private (see Evidence in `SKILL.md`).

## Driving it with bin/drive

Preconditions:

- Baseline; the app shows the pairing screen.

- **Link and fingerprint.** Run `bin/drive pair`. It runs the isolated profile's `yorozu pair`, saves the fingerprint (the evidence gets `[pairing link redacted]` in place of the `open:` link), opens the link with `simctl openurl`, checks the fingerprint and loopback host in the alert, captures it, taps Pair, and waits for `conversations.new`.
- **Link and fingerprint, fake host.** In a `bin/up --fake-host` run the same `bin/drive pair` asks the fake host for the link and the fingerprint of its static key, drives the same prompt, and then requires the host's log to show one device's session open over the relay. The manual code and fresh-device actions need the gateway.
- **Paste, fake host.** Run `bin/drive pair-paste-code` on the fresh simulator. The driver writes the invitation to that simulator’s pasteboard. The app’s Paste button submits it and the runner checks the fingerprint before confirming.
- **Get a code for manual steps.** Run `bin/drive pair-code`. The JSON it prints includes the link and fingerprint from the isolated profile's CLI; the saved evidence has the fingerprint and no link. Read this run's UDID from `$RUN/simulator.json`.
- **Open the link.** Run `xcrun simctl openurl <udid> '<link>'`. The alert "Pair with this host?" appears and its message contains `<fp>` and the local relay host.
- **Confirm.** Run `bin/drive tap Pair`. The conversation list appears (`conversations.new` exists).
- **Host side.** `bin/drive devices` lists one device and the gateway log shows the session opening.
- **Cancel (`pair-cancel`).** Run `bin/drive fresh-device` to replace this run's simulator while preserving the first pairing on the host. Open a new link using the new UDID, compare the prompt, and run `bin/drive tap Cancel`. The pairing screen stays and `bin/drive devices` still lists only the first device.
- **Paste (`pair-paste`).** `xcrun simctl pbcopy <udid>` with the link, tap `pairing.paste`, tap `pairing.submit`, confirm. Same end state as `pair-link`.

## Gotchas

- Opening the pairing link with `simctl openurl` while the app is already running first shows a system confirmation, “Open in “Yorozu”?”. The runner taps Open before it waits for “Pair with this host?”.
- A code is one device for 10 minutes; get a new one per attempt.
- The fingerprint must be compared, not just present: a mismatch is a failure.
- The runner declines notification permission on the throwaway simulator when prompted.
- With `direct.enabled false` the code is relay-only; if the local relay is down, `yorozu pair` prints the direct-only line and pairing will fail. That is a precondition failure, not a pass.
