# Cross-device journeys

Pairing, session history and read state cross client boundaries. Verify both ends; a healthy sender does not prove that the receiver caught up.

## Sub-features

- Send on A; open the same conversation on B and confirm one matching row. React on B; the reaction appears on A.
- Read on A; B's unread count clears while B remains outside the conversation.
- Delete on A; B closes the conversation and does not show it after relaunch.
- Reconnect B without replaying completed sends or replacing newer cached rows.

## How to get to it (user POV)

Use two independently paired test clients against the same throwaway host. Open the same test thread; keep a second test thread open as a negative control for the conversation-specific actions.

## Driving it with bin/drive

- **Core automation:** from the repo root run `pnpm install --frozen-lockfile --filter @yorozu/relay`, then `bash apps/windows/ci/core.sh`. Read the named cases in [multi-device tests](../../../../apps/windows/conformance/host/multidevice.test.ts) and [sync tests](../../../../apps/windows/conformance/host/sync.test.ts). The Windows core check runs the same script, and the tests use a local relay.
- **Cross-platform UI gap:** the single-device iPhone driver and desktop core tests do not assert a native iPhone-to-Mac or Windows-to-iPhone UI journey. Keep that result separate. Use isolated clients only; the native Mac pairing is not isolated by this skill.

## Gotchas

- Record both client types, two before/after states, and a sanitized fixture identifier correlated across clients. Do not upload invitation codes, actual chat content or pairing keys.
- For a device restart or duplicate send, distinguish a repeated visual row from a second run on the host. See [resend](./resend-after-reconnect.md).
