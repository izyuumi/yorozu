# Setup

How to put Yorozu on an OpenClaw Gateway, pair a device and chat, plus what building the client needs. Run the OpenClaw commands below on the computer that runs the Gateway. Installing the plugin needs no clone of this repository; the commands that name a repository path run from the repository root of the main checkout. The parts are described in [architecture.md](architecture.md), and the plugin's behaviour in [its README](../plugins/openclaw-yorozu/README.md).

## Tools

| Need | Version | Notes |
|---|---|---|
| OpenClaw | 2026.9.8 or later (`peerDependencies` in `plugins/openclaw-yorozu/package.json`) | The `openclaw` CLI on `PATH` and a running Gateway. The release package holds compiled JavaScript, built for the package install rules of OpenClaw 2026.12.1. A linked checkout loads the plugin's TypeScript from source, with no build step. |
| Xcode | 27 (CI uses 27.1) | Builds the client (`apps/ios`) and `packages/YorozuWire`. |
| Tuist | pinned in `mise.toml` | Install with `mise install`. The generated Xcode project and workspace are gitignored. |
| Upload tools | system | `scripts/upload_ios.sh` also uses `openssl`, `curl`, `jq`, `awk` and `xxd`. |

## 1. Install the plugin

Download `openclaw-yorozu-<version>.tgz` and `openclaw-yorozu-<version>.tgz.sha256` from a [GitHub Release](https://github.com/izyuumi/yorozu/releases) into one folder on the Gateway's computer. Then, in that folder, with `VERSION` set to the version in the file name (here 0.18.0):

```sh
VERSION=0.18.0
shasum -a 256 -c "openclaw-yorozu-$VERSION.tgz.sha256" &&
  openclaw plugins install "./openclaw-yorozu-$VERSION.tgz" --accept-capabilities &&
  openclaw gateway restart
openclaw channels status
```

- The newest release on that page carries the newest plugin. A beta is named `v<version>-beta`, a stable release `v<version>`, and the files have the same names on both.
- The install runs only when `shasum` answers `openclaw-yorozu-<version>.tgz: OK` (on Linux, `sha256sum -c` does the same).
- A GitHub Release is not a ClawHub source, so OpenClaw shows the source and asks before it installs. In a script, where it cannot ask, add `--force`. `--accept-capabilities` gives the capability consent that the install otherwise stops to ask for.
- To update, download a newer release and install it the same way with `--force`, which replaces the installed version, then restart the Gateway.
- No `channels.yorozu` entry is needed, because every key has a default ([Config](#2-config)).
- On first start the plugin makes its host keys. The Gateway log shows `yorozu started (agent <agent>, room <room id>)`, then `yorozu: registered at relay, room <room id>`, and `openclaw channels status` shows the Yorozu channel connected.
- `openclaw plugins install git:github.com/izyuumi/yorozu` is not supported. OpenClaw looks for `openclaw.plugin.json` at the root of the clone, this repository keeps the plugin under `plugins/openclaw-yorozu`, and the clone holds TypeScript only, which a package install refuses.

### From a checkout (development)

```sh
openclaw plugins install --link plugins/openclaw-yorozu --force --accept-capabilities
openclaw gateway restart
```

- `--link` loads the plugin's TypeScript from this directory, and code changes load on the next Gateway restart. Link from a checkout that stays, not from a worktree that will be removed.
- `--force` accepts a source that is not on ClawHub without asking.
- Keep the linked directory free of a `dist` folder: OpenClaw would load `dist/index.js` from it instead of `index.ts`. The package build writes outside the plugin directory for that reason ([plugin README](../plugins/openclaw-yorozu/README.md#package)).
- The Mac app also carries a copy of the plugin's source at `Yorozu.app/Contents/Resources/openclaw-channel`. A Gateway linked there runs the plugin version of the installed app.

### From a linked checkout to the package

Paired devices stay paired. The host keys (`<stateDir>/credentials/yorozu/host-keys.json`) and the device allowlist (OpenClaw's state store, under the plugin id `yorozu`) are in OpenClaw's state directory, not in the plugin's directory ([Data on each side](architecture.md#data-on-each-side)), and the package has the same plugin id.

Run these one at a time, in one terminal window, in the folder that holds the two downloaded files. Yorozu is offline from the `plugins disable` line until the restart.

```sh
VERSION=0.18.0
shasum -a 256 -c "openclaw-yorozu-$VERSION.tgz.sha256"
save() { openclaw config get "$1" --json > "yorozu-$2.json" || { cat "yorozu-$2.json"; rm "yorozu-$2.json"; }; }
restore() { [ ! -f "yorozu-$2.json" ] || openclaw config set "$1" "$(cat "yorozu-$2.json")" --strict-json; }
save channels.yorozu channel
save plugins.allow allow
save plugins.deny deny
openclaw config get plugins.entries.yorozu.enabled > yorozu-enabled.txt
openclaw plugins disable yorozu
save plugins.entries.yorozu entry
openclaw plugins uninstall yorozu
openclaw plugins install "./openclaw-yorozu-$VERSION.tgz" --accept-capabilities --no-enable
restore channels.yorozu channel
restore plugins.allow allow
restore plugins.deny deny
restore plugins.entries.yorozu entry
[ "$(cat yorozu-enabled.txt)" != true ] || openclaw plugins enable yorozu --accept-capabilities
openclaw gateway restart
openclaw yorozu devices
```

- Go on only when `shasum` answers `OK`.
- The `save` lines keep what `uninstall` removes: the `channels.yorozu` config, the `plugins.allow` and `plugins.deny` lists, and the plugin's own entry (`plugins.entries.yorozu`). A line that saved a value prints nothing. A line that prints `{"ok": false, …}` saved nothing and removed its file: when the message says the path is not set, there was nothing to save, and the matching `restore` line does nothing. On any other message, run the line again before going on. Do not change `plugins.allow` or `plugins.deny` until they are restored: they go back whole, as saved.
- `yorozu-enabled.txt` records whether the plugin was on (`true`). `plugins disable` then turns it off before its entry is saved, so the saved entry says `enabled: false` and putting it back cannot start the plugin.
- Uninstall before installing: a linked path outranks an installed package, so the Gateway would keep loading the checkout. `uninstall` lists what it removes before it asks. Host keys and devices are not on the list.
- `--no-enable` (OpenClaw 2026.12.1: "Preserve existing plugin enablement, allowlists, and denylists") installs the package without turning it on, adding it to `plugins.allow` or taking it off `plugins.deny`.
- The `restore` lines run while the plugin is off, so it never starts with default settings in place of a custom `relayUrl` or `strictPq`, and never before your allow and deny lists are back. With `plugins.allow: ["other", "yorozu"]`, `uninstall` leaves `["other"]`, and OpenClaw refuses to enable a plugin that a restrictive allow list leaves out.
- The `plugins enable` line runs only when the plugin was on before; one that was disabled or denied stays that way. If `yorozu-enabled.txt` is empty (no `enabled` value was set) and Yorozu was running, run `openclaw plugins enable yorozu --accept-capabilities` yourself. `--accept-capabilities` repeats the consent given on the install line.
- Outside a terminal neither command can ask, so add `--force` to `plugins uninstall` (it skips the confirmation) and to `plugins install` (it confirms a source that is not on ClawHub).
- `openclaw yorozu devices` then shows the same devices as before. The `yorozu-*.json` files and `yorozu-enabled.txt` can go.

The `openclaw yorozu` commands reach the running plugin through Gateway methods, so the Gateway must be running with the channel connected. They accept the usual Gateway client options (`--url`, `--port`, `--token`, `--password`, `--timeout`).

To try the plugin without touching a Gateway in use, run it in an isolated OpenClaw profile ([plugin README](../plugins/openclaw-yorozu/README.md#trying-it-without-the-main-gateway)).

## 2. Config

Every key under `channels.yorozu` is optional:

| Key | Default | Meaning |
|---|---|---|
| `channels.yorozu.enabled` | `true` | `false` stops the channel |
| `channels.yorozu.agent` | `main` | The agent that answers every Yorozu conversation, and whose cron jobs the Automations tab lists |
| `channels.yorozu.relayUrl` | `wss://relay.yumi.to` | The relay that the plugin and the apps meet on. It goes into the pairing link. |
| `channels.yorozu.mediaMaxMb` | `agents.defaults.mediaMaxMb`, else 128 | Attachment size limit, both ways |
| `channels.yorozu.textChunkLimit` | 4000 | Longest reply chunk, in characters |
| `channels.yorozu.strictPq` | `false` | `true` refuses every classical (non post-quantum) handshake. Turn it on only once `openclaw yorozu devices` shows `pq1` for every device. |
| `channels.yorozu.direct` | `{enabled: true, port: 8738, bonjour: true}` | The plugin's own listener for direct connections ([wire](ios-relay-contract.md#direct-path)), bound only to loopback and private addresses. `direct.enabled: false` turns it off; `direct.port` is an integer from 1024 to 65535. A Mac app on the same machine reaches it over loopback, on port 8738 only; LAN and Tailscale addresses take the port from the plugin's hints. `direct.bonjour: false` stops the `_yorozu._tcp` Bonjour advertisement |

```sh
openclaw config set channels.yorozu.agent <agent id>
```

The plugin declares `channels.yorozu` as its reload prefix, so OpenClaw restarts the channel when that config changes. Changing `relayUrl` moves the host to another relay, so every device has to pair again.

### Owner-only tools

OpenClaw treats a Yorozu turn as a non-owner sender, so its owner-only agent tools are denied. That includes `automations`, which the Automations tab's "Edit in Chat" needs. To give Yorozu turns owner authority, add `yorozu:owner` to `commands.ownerAllowFrom` and keep the entries already there:

```sh
openclaw config get commands.ownerAllowFrom
openclaw config set commands.ownerAllowFrom '[<existing entries>, "yorozu:owner"]' --strict-json
```

This gives every paired device the owner's authority over the agent, a lost one included (unpair it to revoke that), and every Yorozu turn OpenClaw's owner-only agent tools and commands, which content the agent reads can try to drive ([ADR 0037](adr/0037-yorozu-chats-as-openclaw-owner.md)).

The entry also enables in-app model sign-in: with it, the plugin lists `auth-login`, and on iPhone, iPad and Mac the sign-in banner and Settings › Host › Model sign-in get **Sign in** for ChatGPT, which runs OpenClaw's `/login codex` in the "Host sign-in" conversation ([design](designs/in-app-llm-login.md)). Without it there is no Sign in button, and a typed `/login` gets OpenClaw's refusal. Adding or changing the entry hot-reloads without a Gateway restart, but restarts every channel account once, so connected devices reconnect. Removing it turns sign-in off at the next channel start.

### OpenClaw updates

Yorozu does not update OpenClaw. OpenClaw's own auto-update does it: when the Gateway is idle, it drains running turns, updates, restarts and checks the result, and rolls back if that fails. Meanwhile the apps show the Gateway as offline. Auto-update needs both of these:

- `update.auto.enabled` set to `true` (it is off by default), with `update.checkOnStart` not `false` and `OPENCLAW_NO_AUTO_UPDATE` not set:

  ```sh
  openclaw config set update.auto.enabled true
  ```

- The Gateway running as a managed service (launchd, systemd or a Scheduled Task). A Gateway started in a terminal only logs that an update is available:

  ```sh
  openclaw gateway install
  ```

If either is missing, the plugin posts a notice into the most recent conversation after the Gateway starts. It posts it again only when what is missing changes. After an update, it posts `Updated OpenClaw <old> → <new>` there once ([plugin README](../plugins/openclaw-yorozu/README.md#gateway-notices-srcupdatests)). OpenClaw's own guide: `docs/install/updating/automatic-updates.md` in the OpenClaw source.

### Models

Yorozu has no model settings of its own; it uses the configured agent's models. Titles come from OpenClaw's title generator, which uses the agent's utility model first and then its primary model. Attachments reach the model as media, so pictures need a model that accepts image input.

## 3. Install a client

- **iPhone, iPad**: the Yorozu app from TestFlight or the App Store ([release.md](release.md#ios-and-ipados-testflight)).
- **Mac**: `scripts/build_native.sh` builds the client into `/Applications/Yorozu.app` ([release.md](release.md#mac-local-build)).

The app and the plugin speak the same wire; old clients keep working ([contract](ios-relay-contract.md#frames)).

## 4. Pair a device

```sh
openclaw yorozu pair
```

The command prints a QR code, a `yorozu://pair?…` link, the host fingerprint and the expiry time. The code works for one device, within 10 minutes, and only until the next Gateway restart.

1. In the app, on "Pair with your host", do one of these:
   - On iPhone or iPad, tap Scan QR Code and scan the code.
   - On any device, paste the link (or the https link the QR encodes) with Paste, or type it into "Pairing link" and tap Pair.
2. The app asks "Pair with this host?" and shows the host key. Pair only if it matches the fingerprint the command printed.
3. Pairing is done when the conversation list appears and `openclaw yorozu devices` lists the device by its model name. The app then asks to allow notifications.
4. Once the first session opens, the app asks "Connect directly on Wi-Fi?" (iPhone, iPad, and Mac on macOS 15 or later). Continue lets it talk to the host directly on the same network; iOS then asks for Local Network access, and macOS may. Not Now keeps it on the relay, loopback and Tailscale; Settings › Host › Direct on Local Network changes it later.

**A Mac that runs the Gateway itself:** no command needed. On the Mac's pairing screen, click "Pair with the Gateway on this Mac". The button looks only on default port 8738; with a custom `channels.yorozu.direct.port`, use `openclaw yorozu pair` instead. The plugin's loopback listener writes an offline-style pairing link (random token, one-time secret, 10-minute expiry, `directOnly`; no relay mint request) to `<OpenClaw state dir>/yorozu/local-pairing` (`0600`); the app reads it from there and asks "Pair with this host?" as above. Pairing uses loopback; the relay learns the device through allowlist sync. It needs the direct listener on (`channels.yorozu.direct.enabled`, the default) on the default port, and the app running as the same user as the Gateway. "No OpenClaw Gateway with Yorozu was found on this Mac" means nothing answered on loopback, or the plugin predates this; run `openclaw yorozu pair` instead.

**From a paired device:** Settings › Add a Device… makes a fresh pairing code on the host and shows it as a QR code and a link.

**A new Mac from a paired iPhone or iPad:** the Mac's pairing screen shows a code, which changes every 10 minutes.

1. On the iPhone or iPad, open Settings › Add a Device › Scan a Mac's Code (or point the Camera at the code) and tap Add.
2. On the Mac, check that the host key matches and click Pair.

Pair each device separately; all of them see the same conversations. At most 16 devices can be paired: a 17th replaces the oldest.

### Try demo data without a host

On the pairing screen, enter `YOROZU-DEMO` in **Pairing link** and tap **Pair**, or scan a QR code containing that text. Surrounding whitespace is ignored, and the code is case-sensitive. Demo mode shows sample conversations and automations and gives scripted replies; no host is involved. Settings › **Exit Demo** leaves it, and the existing pairing is kept.

For development, launch with `--demo` to start in demo mode directly. On the Mac, use a dev build with its own bundle id ([release.md](release.md#compile-checks)):

```sh
open -n .build/xcode-mac/Build/Products/Debug/Yorozu.app --args --demo
```

On an iOS Simulator with the app installed, run `xcrun simctl launch <udid> to.yumi.yorozu.ios --demo`.

## Devices

```sh
openclaw yorozu devices               # id, name, paired at
openclaw yorozu devices remove <id>   # the id, or a unique start of it
```

`remove` takes the device off the allowlist and tells the relay to forget it and close its sockets. The app then shows "Removed from the host". In the app, Settings lists the paired devices, can turn push on or off for each, and can remove other devices. Settings › Unpair This Device removes this device on the host and deletes its keys and cache.

## Self-hosted relay

The plugin and the apps use the public relay `wss://relay.yumi.to` unless `channels.yorozu.relayUrl` says otherwise. To run your own, use either form of `apps/relay` ([its README](../apps/relay/README.md)):

- **Cloudflare Worker**: in `apps/relay/wrangler.toml`, replace the `relay.yumi.to` route with a domain in your own Cloudflare account, then run `pnpm --filter @yorozu/relay run deploy`.
- **Docker** (Node, keeps everything in memory):

  ```sh
  docker build -f apps/relay/Dockerfile -t yorozu-relay .
  docker run -d --restart unless-stopped -p 8787:8787 yorozu-relay
  ```

  Put it behind a TLS proxy. The apps accept only `wss://`, except `ws://` to `localhost`.

Then point the plugin at it and pair every device again, because the pairing link carries the relay:

```sh
openclaw config set channels.yorozu.relayUrl wss://relay.example.com
openclaw yorozu pair
```

What a self-hosted relay doesn't do:

- **Push:** it can't send push. APNs pushes need the app developer's key, so there are no notifications while the app is closed. The Mac never gets push anyway.
- **Mac pairing codes:** a new Mac's pairing code still goes through the public relay's one-time mailbox. Only the invite link passes there; conversations stay on your relay.
- **Restarts:** the Docker relay loses buffered frames on restart. Devices reconnect by themselves.

## Push notifications

- The relay sends the APNs pushes. It needs the Worker secrets `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_KEY_P8` (`apps/relay/src/apns.ts`). Without them, the relay still forwards frames but wakes nobody. To check the names only, run `wrangler secret list` from `apps/relay`.
- iOS uses production APNs. `UIBackgroundModes: remote-notification` lets the silent push reconnect a suspended app.
- The Mac gets no APNs. While the app runs, a reply in a conversation that is not in front posts a local notification.

## Data paths

Where each side keeps keys, state and cache: [architecture.md](architecture.md#data-on-each-side).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `plugins install` is refused with `Plugin config repair could not be inspected: yorozu …` | OpenClaw's state still holds a pending migration for an older plugin with the id `yorozu`. `openclaw doctor --fix` runs the pending repair, but it rewrites OpenClaw state and also acts on other plugins' pending migrations. |
| `channels status` shows Yorozu `recovering` with `unable to get local issuer certificate` | Node cannot verify the relay's TLS certificate because its OpenSSL has no CA bundle. Restore that OpenSSL's CA bundle, then run `openclaw gateway restart`. |
| `channels status` shows `recovering` with another error | The relay is unreachable. The plugin redials with backoff (up to 30 s) and registers again by itself. |
| The channel stops with `yorozu host key file is malformed` | The host key file is damaged. Restore it from a backup. Deleting it makes a new room, and every device has to pair again. |
| `Configured plugin load path is unavailable: …/plugins/openclaw-yorozu` | The linked directory is gone (for example, a removed worktree). Install again with `--link` from a checkout that exists, or install the release package ([Install the plugin](#1-install-the-plugin)). |
| `plugins install` is refused with `requires compiled runtime output for TypeScript entry` | The source was installed as a package: a clone, a source archive, or a path without `--link`. Install the release package, or link the checkout with `--link` ([Install the plugin](#1-install-the-plugin)). |
| `OpenClaw does not know the command "yorozu"` | The plugin is not installed in this profile, or the Gateway has not been restarted since the install. |
| `openclaw yorozu pair` or `devices` cannot connect, or `pair` fails with `the yorozu channel reaches neither its relay nor its direct listener` | The Gateway is not running, or the channel reaches neither its relay nor its direct listener. Check `openclaw channels status`. With only the relay down, `pair` prints a code that pairs over the direct path only (same network, Tailscale or the Gateway's Mac). For a non-default port or a remote Gateway, pass `--port`, or `--url` with `--token`. |
| The app shows "Couldn’t pair", or "Removed from the host" right after pairing | The relay refused the token (`unknown token` or `expired token`: already used, or older than 10 minutes), or the plugin no longer holds the pairing secret (used, expired, or the Gateway restarted). Run `openclaw yorozu pair` again. |
| Settings › Host › Connection says "Relay" on the host's own network | Direct on Local Network is off, or Local Network access is denied: the footer then says so, and "Open Privacy › Local Network" leads to the switch (the app's page in iOS Settings, or System Settings › Privacy & Security › Local Network on the Mac). The app tries the LAN again when it comes back to the front. A plugin with `direct.enabled: false`, or no private address, also leaves only the relay. |
| The app says "Update required" | The client and the plugin share no protocol version. Update the older side. |
| "Edit in Chat" or session tools are refused by the agent | `yorozu:owner` is not in `commands.ownerAllowFrom` ([Owner-only tools](#owner-only-tools)). |
