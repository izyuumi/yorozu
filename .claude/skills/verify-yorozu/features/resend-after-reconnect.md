# Resend after a lost session

When the session drops before a message is marked delivered, the app resends it in the next session, and the host runs it once. This is the promise in `docs/ios-relay-contract.md`: a repeated `messageId` gets `delivered` again and does not run twice. The run ledger's formal check (`verify-yorozu-run-ledger`) covers the orders this drive cannot reach.

The isolated fake-host recipe passed in `run-LDQxVQ`. See [expanded fake-host run](README.md#expanded-fake-host-run).

## Sub-features

- `resend-relay-drop` resends after the relay drops mid-send, runs once.
- `resend-host-restart` resends after a host restart, runs once.
- `resend-delivered-stops` stops resending once delivered arrives.

## How to get to it (user POV)

- Send while the connection is flaky; the message shows no delivered mark, then gets it after the app reconnects.

## Driving it with bin/drive

Fake host, paired: `bin/drive resend-after-reconnect`. The manual gateway steps follow.

Preconditions:

- Paired; one conversation open.

- **Drop before delivered.** Run `bin/drive relay down`, then `bin/drive send --queued "verify resend 1"`. The new row has no delivered mark.
- **Reconnect.** Run `bin/drive relay up`. Within the app's reconnect backoff (up to 30 s) the row gets the delivered mark and one reply. Use `bin/drive wait "Yorozu verification reply." 30` in a chat with no previous reply, or compare the new reply row with the queued screenshot in an existing chat.
- **Host side.** One `run started` for the `messageId`; any further copies log `duplicate message skipped`. One transcript user row.
- **Host restart.** Send `verify resend 2`, wait for delivered, run `bin/drive gateway restart`, then `bin/drive background` and `bin/drive foreground`. Still one `run started` for that `messageId` across both boots (`boot` differs in the log lines) and one transcript row.

## Gotchas

- `relay down` must keep the port: the app caches the relay URL from the pairing.
- The formal model found that a host restart within the 2 s handed-write deadline, with a slow or failing state store and a lost `delivered`, runs the message twice. This drive cannot force a slow store; the replay test in `verify-yorozu-run-ledger` covers it.
