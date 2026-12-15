# Offline banner

When the relay or host becomes unreachable while the app is in use, the app shows the offline banner; it clears when the session is back. Sending the app to the background and back must not show the banner by itself (#741).

The standalone fake-host recipe passed in `run-LegPJm`, including ordinary background/foreground recovery and the final host-session check. See [expanded fake-host run](README.md#expanded-fake-host-run).

## Sub-features

- `banner-outage` shows the banner when the relay goes down with the app in front.
- `banner-clears` hides it once the session is ready again.
- `banner-no-false` shows no banner after background and foreground with the relay up.

## How to get to it (user POV)

- Use the app while the network or host goes away; leave the app and come back.

## Driving it with bin/drive

Fake host, paired: `bin/drive offline-banner`. The manual gateway steps follow.

Preconditions:

- Paired; conversation list on screen; session ready.

- **Outage.** `bin/drive relay down`, then `bin/drive wait "Can’t reach the relay. Retrying…" 30`. The screenshot and `ui.json` show the banner.
- **Recovery.** `bin/drive relay up`, then `bin/drive absent "Can’t reach the relay. Retrying…" 30`. The banner disappears once the app reconnects.
- **No false banner.** With the relay up: `bin/drive background`, wait 2 s (past the 500 ms suspend delay), `bin/drive foreground`. No banner at any screenshot.
- **Quick flips (standalone advisory).** Run `bin/drive fast-flips` on a paired fake host. One continuous clock runs from before the first foreground check through the second activation. Both Home presses, background state checks and activation calls share the one-second budget. Only if the cycles finish in time does the runner check once for either outage banner.

Read the numbered action JSON, UI tree and screenshot in `evidence/offline-banner/`. An overrun leaves the banner check untested. A banner failure records what was visible after the second activation. Establishing the event order from the outage model requires separate evidence of transport stops and state delivery.

## Gotchas

- The simulator's Home Screen action is a real scene change; do not use `simctl terminate`, which skips the background path.
- The banner text is localized; read it from `ui.json` in English.
