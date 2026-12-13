# Recover conversation history after reconnect

A reply missed while offline should return to its original conversation once the app reconnects, even when a newer cached row is already visible.

## Sub-features

- Reopen an existing conversation with cached rows; let the host fill an older gap without removing newer rows.
- Reconnect twice; the recovered row remains a single row in the same conversation.
- Keep ordinary catch-up working with a host that doesn't advertise history repair.

## How to get to it (user POV)

Pair and open a conversation on an isolated iPhone simulator. Give it a cached newer message, disconnect, then reconnect and open the same conversation. Compare the same thread before and after. Start with ordinary resend separately if it was the **outgoing** message that lacked a delivered mark.

## Driving it with bin/drive

- **Automated model proof:** the `app` CI job runs [AppModelSyncTests](../../../../apps/ios/Tests/AppModelSyncTests.swift), including the correlated repair, preservation of newer cache rows, and legacy host fallback. Review the named tests, not only the job badge.
- **Live gap:** `bin/drive relay down` and `bin/drive relay up` can exercise connection loss. There is no driver recipe here that seeds an older missing reply below the cursor. Until then, report the simulator proof for that case as missing, not passed.
- **Evidence to add:** before/after transcript screenshots and one host message identifier correlated with exactly one recovered row; save the commit and host type.

## Gotchas

- A newly arrived live reply or a complete history on a fresh device does not prove repair of an older gap.
- The desktop core has separate paging and reconnect coverage; see [cross-device journeys](./multi-surface-journeys.md).
