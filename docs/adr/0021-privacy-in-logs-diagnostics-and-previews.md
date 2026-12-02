# 0021. Privacy in logs, diagnostics and push previews

- Status: Accepted
- Date: 2026-11-21 (recorded from code comments)

## Context

Logs and diagnostics are read by whoever debugs Yorozu, and push previews pass through Apple. None of them may carry message content, keys or the room id.

## Decision

- The client logs a relay connection as `"<path> <host[:port]>"`, never the query, which holds the room id.
- The plugin logs an error by its code or name only, never its message, which may quote content (`errorTag`).
- The diagnostics report is plain text for whoever debugs Yorozu: app, device, connection state and this run's log. It holds no keys, tokens or message text. Card statistics are counts only ([0017](0017-presentation-cards-in-the-client.md)).
- Push previews are sealed with ChaCha20-Poly1305 and always a fresh nonce: a repeated nonce under the same key breaks the cipher. Production `sealPreview` takes no nonce on purpose; only a test helper chooses one, to make the fixture reproducible.
- The `auth_health` payload carries each provider's id and status only: no profile label, email, token or expiry ([design](../designs/auth-health.md)).
- Sign-in health (v1) loads the Yorozu agent's auth-profile store into the plugin process for the duration of each check, including credential material. That in-memory exposure is an accepted risk: the store is never logged or forwarded, the snapshot is discarded after the projection, and only provider id and status go on the wire. The long-term mitigation is an official already-redacted health helper from OpenClaw ([design](../designs/auth-health.md)).
- With `auth-login`, `auth_health` entries add only fixed labels, commands, hints and `hostStep` from a plugin map, never a profile id, email, account label or token. A sign-in code and its verification URL travel only in the live `reply`'s `signIn` and text, sealed per device; the plugin keeps them in memory for up to 15 minutes (its `sign-in` record holds no code) and never logs or stores them. No push or preview carries them, and the client keeps the Host sign-in conversation out of Spotlight, the widget and the in-app pill. `history` shows OpenClaw's redacted transcript ([design](../designs/in-app-llm-login.md#privacy-and-push)). (2026-11-30)
- The voice dictionary is never logged ([0024](0024-voice-engines-catalogue-and-dictionary.md)).

## Consequences

- Logs and reports can be shared for debugging without exposing conversations.

## Where in the code

- `packages/YorozuWire/Sources/YorozuWire/RelayConnection.swift` — `RelayConnection.host`
- `plugins/openclaw-yorozu/src/cards.ts` — `errorTag`
- `apps/ios/Sources/YorozuIOS/Diagnostics.swift` — diagnostics report
- `plugins/openclaw-yorozu/src/push.ts` — `sealPreview`
- `plugins/openclaw-yorozu/test/push-preview.test.ts` — `sealWithNonce`
- `plugins/openclaw-yorozu/src/authhealth.ts` — `projectAuthHealth`, `sanitize`, `watchAuthHealth` (fixed log strings)
- `plugins/openclaw-yorozu/test/authhealth.test.ts` — payload bytes test
