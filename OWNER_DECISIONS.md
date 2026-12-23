# Owner decisions

The owner's decisions that are in force now, by area. Each line ends with the date it was made or last changed. The full log, superseded entries included, is [docs/history/decisions-log.md](docs/history/decisions-log.md).

When the owner makes or changes a decision, rewrite the line here so no two lines contradict, and append the entry to the log. Open questions and their defaults live in [docs/status.md](docs/status.md).

On 2026-10-15 the owner replaced the secretary system with Yorozu as an OpenClaw channel (tracking issue #415). The secretary-era decisions are superseded and kept in the log ([Superseded](#superseded)). Where other docs disagree with this file, this file wins.

## Shape

- Yorozu is an OpenClaw chat channel, a peer of Signal or Telegram: a TypeScript channel plugin inside the owner's OpenClaw Gateway talks over the end-to-end-encrypted relay to Yorozu client apps on iPhone, iPad and Mac. OpenClaw runs the agent, sessions, memory and cron; Yorozu only carries messages, with a Signal-like UX. (2026-10-15)
- Yorozu runs nothing of its own: no routing, classification, workers, coding agents, memory, jobs, Hermes or cua. All of `Sources/ProjectXCore` engine code and the Mac host role go. (2026-10-15)
  - Exception, test only: the Hermes backend test may run Hermes Agent as a second backend inside the plugin, behind `channels.yorozu.backends.hermes` (off by default) and opted into per conversation. OpenClaw stays the default throughout. The exception ends at the test's go/no-go or on 2026-12-31, whichever is first; with no go, the flag and its code are removed. (2026-11-19, Yumi)
  - Exception, permanent: the AG-UI backend: the plugin may run a configured AG-UI agent server as another backend behind `channels.yorozu.backends.agui` (off by default), opted into per conversation; OpenClaw stays the default; wire, relay and clients are unchanged. (2026-12-06, Yumi)
- No Mac host process. The OpenClaw channel plugin (`plugins/openclaw-yorozu`, TypeScript) holds the host keys and the relay connection itself. Fallback, only if the spike shows a plugin cannot: a Mac bridge app between Gateway and relay. (2026-10-15)
- One multiplatform SwiftUI client app for iPhone, iPad and Mac. Clients only; no host role anywhere in Swift. (2026-10-15)
- Wire protocol 3. Old wire types, store and engine are deleted, not flagged off. (2026-10-15)
- "v3" leaves names and prose: `V3Connection` → `RelayConnection`, `WireV3` → `Wire`, `V3Event` → `WireEvent`, and the other `V3…` types drop the prefix; docs say "the wire". Stored names (`pairing-v3`, `Conversations-v3/`, `Attachments-v3/`) move in two phases: read new with fallback to old and write new, then drop the fallback and delete leftovers. Wire constants (the frame's version byte, the `yorozu-v3|…` Noise prologue, the QR's `v=3`) move in three steps: the plugin accepts both formats, decided by each connection's init frame; clients send unversioned frames (type byte first, prologue `yorozu|<room>|<key>`, no `v`); the plugin drops the old format when the owner decides. ([#532](https://github.com/izyuumi/yorozu/issues/532)) (2026-10-28)

## Conversations

- The client mirrors OpenClaw sessions, minimal. In scope: conversation list, open with history, send with replies arriving, new conversation, tool calls shown collapsed, attachments, push, read/unread marks, rename/archive/delete. Out: agent picker in the client UI; AG-UI agents are chosen per conversation by chat command. (2026-10-15, AG-UI 2026-12-06)
- Peer = the owner, not the device: all paired devices share one channel peer, so every conversation shows everywhere. Session key `agent:<agent>:yorozu:direct:owner:thread:<convId>` (thread-scoped sessions, as Telegram DM topics). (2026-10-15)
- One OpenClaw agent from plugin config (`channels.yorozu.agent`), default `main`; AG-UI agents are extra host-side backends under `channels.yorozu.backends.agui`. (2026-10-15, AG-UI 2026-12-06)
- Only Yorozu conversations are listed; other channels' sessions are not. (2026-10-15)
- Compose (`square.and.pencil`, at the top trailing corner of the chat list, 2026-10-18; the window toolbar on the Mac) makes a new `convId` (new thread session). Inside a conversation the same button sits at the top trailing corner of its bar (2026-10-23), hidden while that conversation is still empty: on iPhone it opens the new conversation in place; on iPad and iPhone Duo open, a tap opens it in place and holding it offers New Conversation Beside (⌥⌘N), and with two side by side each pane has its own, opening into that pane. From iOS 27 it is pinned at the trailing edge, so iPhone Duo's side bars keep it right after Back instead of moving it to the overflow menu (2026-10-25). `/new` inside a conversation resets that session in place. Other slash commands pass through as text, except `/backend` and, in a conversation routed to an AG-UI agent, `/agui` and `/stop`, which the host handles. (2026-10-17, AG-UI 2026-12-06)
- Titles are generated automatically by OpenClaw's own title generator (`utilityModel`, as for Telegram DM topics). A manual rename (session `label`) overrides it. (2026-10-15)
- History: the Gateway transcript is the source of truth. Clients keep a local cache and backfill from the plugin on open/reconnect; new devices see full history. (2026-10-15)

## Status marks

- Outgoing: ✓ sent = relay accepted; ✓✓ delivered = plugin received and decrypted; read = agent run started. Typing indicator from run start until the reply. (2026-10-15)
- Replies arrive as whole messages, chunked by length (no edit-in-place streaming). (2026-10-15)

## Pairing and security

- A paired device can add another from Settings › Add a Device, away from the host: the plugin sends it the same one-time code over the relay (`pair_invite`), shown as a QR and a link. (2026-10-17)
- A new Mac, which has no camera, shows a code on its pairing screen instead; a paired iPhone or iPad scans it (Settings › Add a Device › Scan a Mac's Code, or the system Camera through `yorozu.yumi.to/add`) and, after "Add … ?", sends it a `pair_invite` link sealed to the Mac through a one-time mailbox on the relay. The Mac then asks "Pair with this host?" as always; both show the host fingerprint. Mac only: iPhones and iPads scan. ([contract](docs/ios-relay-contract.md#pairing-from-another-device)) (2026-10-27)
- `openclaw yorozu pair` prints the pairing QR (plus the `yorozu://pair…` link) in the terminal. The QR carries relay URL, room id, host public key, one-time token and secret. Scanned devices join the plugin's allowlist. (2026-10-15)
- Crypto: Noise-style handshake (IK: the device knows the host static key from the QR) per connection for forward secrecy, over the existing primitives (X25519, HKDF-SHA256, ChaCha20-Poly1305, Ed25519 relay frames). (2026-10-15)
- Baseline: client cache under iOS Data Protection `complete`; client keys in Keychain, this-device-only, non-syncing; plugin keys in OpenClaw's credentials store, `0600`; push previews sealed; fingerprint shown on both sides at pairing. (2026-10-15)
- Transcripts on the Mac stay plaintext in OpenClaw's state (same trust model as every OpenClaw channel). (2026-10-15)
- Yorozu chats act as an OpenClaw owner: the owner's host lists `yorozu:owner` in `commands.ownerAllowFrom`, so every Yorozu turn and every paired device gets OpenClaw's owner-only commands and agent tools; the owner accepted the prompt-injection and lost-device risks. Chat login is the only owner action the app starts itself. ([ADR 0037](docs/adr/0037-yorozu-chats-as-openclaw-owner.md)) (2026-11-30)

## Remote control

- On-demand, ephemeral control of the host Mac from the iPhone and iPad app ([#1120](https://github.com/izyuumi/yorozu/issues/1120), [contract](docs/ios-relay-contract.md#remote-control-remote_session-and-remote_signal)). When the agent stalls, the conversation gets a bubble with a 480p thumbnail of the Mac's main display and a single-use token valid for 120 s; tapping the thumbnail is the consent and opens the session at once (main display only, 1080p at 30 fps, no audio, no redaction; mouse, scroll, keys and text). Pairing stays as it is; no media connection exists before the tap, and every end (the user, a lost peer, a lock, a timeout) tears down the peer connection, the capture and the token. The Mac shows no Yorozu UI during a session. (2026-12-18)
- A locked Mac or the login window shows "Mac locked" and offers nothing; a lock during a session ends it. Input goes through the HID event tap (`.cghidEventTap`), clicks included, after the Secure Input spike. No fallback for now: no Screen Sharing tunnel, no privileged helper. Out of scope: file sync, audio, more than one display, a dedicated TURN server. (2026-12-18)
- Exception to "clients only; no host role anywhere in Swift": the Mac helper `yorozu-remote-host` (`packages/YorozuRemoteHost`: ScreenCaptureKit, CoreGraphics, BSD-licensed WebRTC from stasel/WebRTC 159.0.0) is a short-lived Swift process the plugin starts for one probe or one session and stops with it; it is not a background service. (2026-12-18)

## Transport

- Direct path with automatic fallback to the relay, for latency, working without internet, less relay load and less metadata on a third party ([#532](https://github.com/izyuumi/yorozu/issues/532); replaces "relay only" of 2026-10-15). (2026-10-28)
  - Clients: iPhone, iPad and Mac, over the same LAN, Tailscale or WireGuard addresses, and loopback for a Mac on the Gateway's machine.
  - Switching: the client races the candidates when connecting and re-races on any network-path change; no live migration of an open session.
  - Encryption: the same Noise-sealed frames and pairing-key authentication as over the relay; the direct path is a byte pipe, no TLS. Before init the client sends a nonce and checks the host key's signature over `yorozu-direct|<room>|<nonce>`.
  - Listener: the plugin's own WebSocket server, on by default (`channels.yorozu.direct.enabled`), port 8738 (`channels.yorozu.direct.port`, 1024–65535), bound only to loopback, RFC 1918, ULA and 100.64.0.0/10 addresses, never `0.0.0.0` or a public one. At most 8 pending handshakes of 10 s each, frames up to 1 MiB; close codes 4101 unauthorized, 4102 replaced, 4103 too large.
  - Discovery: the plugin sends address hints inside the session, fresh whenever an address changes, and the client caches them with the pairing; Bonjour `_yorozu._tcp` carries a short HMAC of the room key, never the room or host name; the Tailscale IP comes with its MagicDNS name as fallback. The client skips impossible candidates (LAN off its subnet, Tailscale without a VPN interface, loopback off the Mac), dials last time's winner first and the rest 50 ms apart, gives direct a 300 ms head start over the relay only when direct won last time on that network kind, browses Bonjour alongside until a path authenticates, and starts the race on foreground and on network changes.
  - iOS Local Network permission is asked right after pairing, on a screen that explains it; if denied, LAN candidates are skipped quietly. Settings has a switch and points to Privacy › Local Network when denied.
  - Delivery: ✓ on direct means the plugin acknowledged the frame; nothing is buffered on direct, so without a direct answer the client uses the relay buffer, or keeps messages in its outbox when offline. After a re-race the outbox resends anything without ✓ and the plugin drops duplicates by event id. Each device uses its own path: relay fan-out and silent `sync` pushes skip devices connected directly, and presence combines both.
  - Push: a direct client sends its APNs token inside the session; the plugin forwards it with a new relay host message `push {device, token}`. A direct client opens no relay socket.
  - Shown only in Settings › Host › Connection: Direct (Wi-Fi), Direct (local network), Direct (Tailscale), Direct (this Mac) or Relay, with the last switch time.
  - Pairing works offline: the QR also carries the hints and a one-time secret (32 bytes, 10 minutes, single use) that the init frame proves with an HMAC over the client key; the relay token flow stays, and whichever path succeeds first uses up both. A Mac paired from a phone keeps the relay mailbox. "Pair with the Gateway on this Mac" pairs over loopback with a one-time secret the plugin writes to a `0600` file in the OpenClaw state directory.
  - Sleep: nothing new; the client retries with backoff, no Wake-on-LAN or sleep assertion.
- The deployed relay also serves 0.4 and 0.5 installs; any relay change must stay backward compatible. (2026-10-15)
- The relay honours `notify.devices` and has a silent `sync` class (#447, merged on `main` and deployed for 0.9). (2026-10-17)
- The relay answers each client frame with `accepted` once it has forwarded it or stored it durably. Merged on `main` in #332 and deployed by the owner. (2026-10-09)

## Push and attachments

- One push per finished agent reply via the relay's `notify`, preview (title + first line) sealed per device, on iPhone and iPad; the Mac shows a local notification while the app runs. Cron output with text delivered into a conversation pushes the same way. No mute yet. (2026-10-15, revised 2026-10-28)
- No push to a device while the app is in front on it, per device; a minimal pill at the top shows a reply in another conversation instead (tap opens it, swipe up or 3 s dismisses; a reply from another conversation replaces it, while a further reply from the same conversation leaves it as it is), with an optional light haptic, on by default. (2026-10-17, revised 2026-10-28)
- Reading a conversation on any device removes its delivered notifications on the others: live over the socket, and through a silent `sync` push for devices whose app is closed. (2026-10-17)
- Attachments both ways (`sendMedia`), 128 MB limit by default, overridable through `agents.defaults.mediaMaxMb` or `channels.yorozu.mediaMaxMb` (the channel setting wins; replaces the 8 MB limit of 2026-10-15, 2026-11-01), sealed chunks under the relay's 1 MiB frame limit. Share extension stays, with a preview of the picture or file being sent; PDFs show their first page (2026-10-17). No voice notes yet. (2026-10-15, revised 2026-11-01)
- Pasting images and files into the chat input stages them as attachments. On iPhone and iPad, the composer's plus menu offers taking a photo in place. Move the plus glyph left within its full tap target so it stays close to the textarea without overlapping it. (2026-10-19) Styled text pastes as plain text, never as an attachment. (2026-10-23)

## Automations

- Automations (ja 自動化, `clock` icon): a tab next to Chats on iPhone, a sidebar row above the chats on iPad and the Mac; all cron jobs on the configured agent, disabled ones greyed; name, human schedule, next run, last status (error on tap). Code and wire names stay `cron`. (2026-10-17, revised 2026-10-28)
- No cron admin calls from Yorozu. Each row has "Edit in Chat": a new conversation opens with the job attached in the composer as a chip, like a file; sent, it becomes part of the text (`Cron job "<name>" (id <id>): …`) and the agent edits the job with its cron tool. (2026-10-15, chip 2026-10-17)
- A job delivering into a Yorozu conversation (`delivery.channel: yorozu`, `threadId`) opens that conversation from its row. (2026-10-15)

## Client UX

- The iOS launch screen shows the oval mark inside the app icon, not the full square icon; the mark and background respond to light and dark appearance. No timed splash delay. (2026-10-19)

- Settings opens with Appearance: System, Light or Dark, and an accent colour from eight (Vermilion, the default; Pink, Purple, Indigo, Blue, Teal, Green, Graphite). The accent is the tint, the user's bubble, the send control and the focus ring; each has a light and a dark value, and the bubble keeps white text at 4.5:1 in both. Both are kept on the device. (2026-10-22)
- Settings: a gear at the top left of the chat list opens it as a sheet; on the Mac it is the Settings window (⌘,). It shows this device's notification permission, the host (name, agent, OpenClaw and plugin versions, relay, key), the paired devices, and Unpair. From it the owner can turn push from the host on or off for this device and remove other devices; these are the only admin calls Yorozu makes, besides starting a model sign-in (OpenClaw's chat login). Unpair also removes this device on the host. (2026-10-17, sign-in 2026-11-30)
- In a conversation: a message's context menu has Copy and Select Text (a sheet to select any part); a small glass circle with a down arrow at the bottom centre appears while the newest message is out of view and scrolls back to it; the composer grows to five lines, then scrolls with the caret in view. (2026-10-17) Dragging the timeline left slides every message over and shows its time at the trailing edge, as in Messages; it springs back on release (iPhone and iPad). (2026-10-18)
- Two conversations side by side on iPad and iPhone Duo's inner display: Open Beside from the conversation's bar (⌘\), from a row's context menu, or by dragging a row onto either half of the conversation, where it opens. One pane is focused: its composer has an accent ring, the list highlights it and it is the one the host hears is in front; a tap in the other pane moves the focus. Both stream; no in-app notice for a reply already on screen. Picking from the list opens into the focused pane, and a conversation already open only takes the focus. The divider drags and snaps to a third, a half or two thirds, a fling to an edge closes that pane, double-tap equalizes. Each pane's menu has Swap Sides, Full Screen and Close. When the window is too narrow for two comfortable panes the sidebar steps aside. At compact width (iPhone, Duo closed) the pair stays, with a segmented switcher at the top of the conversation. A draft survives its pane being rebuilt. (2026-10-21)
- Pin a conversation from its row (swipe from the leading edge, or its menu): pinned ones sit in a Pinned section above Chats on every device, newest pin first. The pin is the OpenClaw session's (`pinnedAt`), so it is shared with OpenClaw's own UI; archiving unpins, and an archived conversation cannot be pinned. (2026-10-23)
- The list is ordered by each conversation's last message time, and that is the time a row shows: the host reads it from the transcript, so renaming, pinning or other changes do not reorder the list. (2026-10-24)
- On iPad and the Mac, when no conversation is open beside the list (at launch, or after the open one was deleted or archived), a new conversation opens, ready to type in, instead of an empty "No conversation selected" pane. Folding iPhone Duo to its phone layout goes back to the list if that new conversation is still empty. (2026-10-25)
- A message's picture or file opens in Quick Look zooming out of where it sits in the conversation, and a swipe down closes it back into place, as in Photos; Done still closes it (iPhone, iPad). The Mac opens it in its default app. (2026-10-26)
- A message sent just before leaving the app still goes out: going to the background on iPhone and iPad keeps the connection open (up to 25 s) until every message has reached the relay (✓); quitting the Mac app waits up to 10 s the same way. Whatever is still waiting after that goes out on the next launch, as before. (2026-10-26)
- Inside a conversation the iPhone's tab bar hides. Chats and Automations use inline titles. A conversation row's preview is one line. (2026-10-17)
- A control or label that a clear symbol can stand for is shown as the icon alone, with its words kept for VoiceOver (accessibility label, and a tooltip on the Mac): fewer visible strings to translate. Menu items, Settings tabs, status words and anything whose icon would be ambiguous keep their text. (2026-10-12)
- ⌘Enter sends by default on the Mac: Enter adds a newline. Hardware keyboards on iPhone and iPad keep smart Enter; the on-screen keyboard keeps its Send button. (2026-10-09, clients 2026-10-15)
- Siri, Shortcuts and Spotlight through App Intents: Ask Yorozu (sends, waits up to 25 s and returns the reply for Siri to read; past that, "the reply will come as a notification"), Open Conversation and New Conversation, with conversations as entities Siri can name; App Shortcuts phrases in English and Japanese. Search Yorozu finds conversations by what was said, with the matching lines; conversations (title and recent messages, up to 4,000 characters) are in an on-device Spotlight index Siri searches, Data Protection `complete`, removed on unpair, with a Settings switch (Siri & Search), on by default. (2026-10-17)
- A run that fails for a moment (a plugin reload, an overloaded or rate-limited model) before any reply or tool runs again by itself, for about four minutes, instead of showing its error; only a failure that outlasts that is shown. (2026-10-23)
- Live Activity is opt-in: off by default for new and existing installs, turned on in Settings › Live Activities; turning it off ends it at once and the host forgets its push token. (2026-11-11)
- When a model sign-in on the host is expired, the app shows a banner at the top of the chat and the conversation list, naming the provider and the command to sign in again. (2026-11-29) For ChatGPT the banner and Settings › Host offer Sign in, which runs OpenClaw's `/login codex` from the app; the owner approves the code on OpenAI's own page. (2026-11-30)
- In-app sign-in is ChatGPT only in phase 1: Claude gets status and the host command, never an in-app login, and the app never asks for or carries a setup-token. (2026-11-30)
- Every sign-in runs in one dedicated "Host sign-in" conversation per host, shared by all devices, not in the current chat. (2026-11-30)
- A provider with no credential at all raises the sign-in banner only when it serves the primary or a fallback model. (2026-11-30)
- The client app is native SwiftUI, with selective AppKit on the Mac, never a web UI or webview wrapper. Use native SwiftUI components wherever they fit. (2026-10-07, clients 2026-10-15)

## Platform and release

- The paired app requests an automatic host plugin update on reconnect when it needs a newer plugin: “the update happens automatically without the user having to do anything... automatically as soon as they update their app or the app updates itself.” (2026-12-06)
- The Mac app is a Tuist-generated Xcode project. Its macOS destination ships as `to.yumi.yorozu`, Developer ID signed and notarized, team `AN5KM8QGEF`. (2026-10-07, id 2026-10-17)
- The Mac updates through Sparkle (macOS only), with its EdDSA key, from GitHub Releases. Two feeds: `yorozu.yumi.to/appcast.xml`, the latest stable release, and `/beta/appcast.xml`, the newest release with prereleases. Settings › Updates › Beta Updates on the Mac picks the beta feed (`YorozuBetaUpdates`). (2026-10-17, channels 2026-10-27)
- The Mac app on the host updates itself when the Yorozu agent is not working: a downloaded update installs and the app relaunches without a prompt once no turn is running, nothing was typed or clicked in the app for 5 minutes, no open composer holds unsent text or attachments, no voice message is being recorded, transcribed or kept for Retry and no remote-control session is open. It comes back in the background if it was there, and reconnects. Install Updates Automatically (Settings › About) off opts out: Sparkle then asks, as before, and an update already handed to the app installs when the app quits. ([release.md](docs/release.md#mac-beta-and-stable-releases)) (2026-12-23)
- Work lands on `main` through worktree + PR; `projectx` is retired. Every merge ships a beta (2026-10-27, after Home Assistant's Companion app):
  - Mac: a push touching `apps/**` (except `apps/web`, `apps/relay`, `apps/mcp` and `apps/windows`), `packages/**`, `plugins/**` or `scripts/**` publishes the prerelease `v<ver>-beta`, replacing the last build's, with release notes generated from the Conventional Commits (`release-mac.yml`; 2026-10-28: one beta per version, not a tag per build. #578 and #580 went back to `v<ver>-beta.<build>` tags by mistake; restored 2026-10-30, with the build numbered past the leftover tags).
  - iOS: a push touching `apps/ios/**`, `packages/**` or its scripts (`upload_ios.sh`, `version.sh`, `build-number.sh`) uploads a build; TestFlight gives it to the internal group automatically (`release-ios.yml`). The plugin rides only in the Mac app.
  - Stable: the version is `scripts/version.sh`, SemVer from the Conventional Commits since the last stable tag (2026-10-29: replaces `version.txt`). Merging the release PR (`chore: release <ver>`, branch `release`) promotes the Mac beta the owner checked, unchanged, to `v<ver>` (`promote.yml`); the PR names that beta by build, source commit and DMG digest, and promote refuses a beta that no longer matches all three (2026-10-27: promoting the last beta instead shipped an unchecked one as 0.9.2; commit and digest 2026-10-31). The iOS build of that version is submitted to the App Store by hand. Release tags can be neither moved nor deleted, so each version has one stable release.
  - Builds count per platform: the Mac from its beta release's build, iOS from App Store Connect.
- External TestFlight is off: CI gives builds to the internal group only. A step that would give a build to an external TestFlight group or submit it for Beta App Review must first pass `scripts/external_testflight.sh`, which allows it only when the repository variable `YOROZU_EXTERNAL_TESTFLIGHT` is exactly `true` (unset now); `checks.yml` audits for such steps. (2026-10-31)
- The iPhone and iPad app is not offered on Apple Silicon Macs (App Store Connect availability off); Macs get the Developer ID app. (2026-10-27)
- Clients reach the plugin directly when they can, otherwise through 0.5's end-to-end-encrypted Cloudflare Workers relay, reused as a deployed service. The relay may be changed when that is the better design (Transport). (2026-10-08, channel 2026-10-15, direct 2026-10-28)
- iOS ships to the public App Store (first release 0.9.0), manual release after approval, no phased release; TestFlight testers first. Review uses a live review host, with a fixture demo behind the documented code `YOROZU-DEMO` as fallback (as OpenClaw does). iOS shows a subtle, dismissible "Update available" row from Apple's lookup API; nothing is forced. (2026-10-08, App Store 2026-10-17)
- The visible build restarts at 1 per version; `CFBundleVersion` = major·10⁷ + minor·10⁵ + patch·10³ + build on every platform (0.9.0 build 1 = `900001`). (2026-10-08, encoding 2026-10-17)
- The app icon is 0.5's Icon Composer mark (blob-identical to 1e2f1fba). (2026-10-08)

## Stable contracts

These never change; future versions migrate around them (2026-10-17):

- Mac bundle id `to.yumi.yorozu`, iOS bundle id `to.yumi.yorozu.ios`, team `AN5KM8QGEF`.
- Sparkle EdDSA key and feed URLs (`yorozu.yumi.to/appcast.xml`, `yorozu.yumi.to/beta/appcast.xml`).
- `CFBundleVersion` formula (Platform and release); never a smaller leading number.
- Bundled plugin path `Contents/Resources/openclaw-channel`, plugin id `yorozu`.
- Keychain service `to.yumi.yorozu.ios`; account `pairing`, moved from `pairing-v3` in two phases (Shape).

## Versioning rules

No version numbers: every change from now on stays backward compatible through these rules. (2026-10-28)

- Additive only: new kinds, fields and enum values are added; existing ones never change meaning or type. (2026-10-17, kinds and values 2026-10-28)
- Tolerant readers: the plugin, the client and the relay ignore unknown kinds, fields and enum values and never fail on them. (2026-10-17, relay 2026-10-28)
- Capability flags instead of versions: each side lists what it supports in `peer_info.capabilities`, and a sender uses new behavior only when the other side listed it. `protocolMin`/`protocolMax` stay at 3. (2026-10-28)
- Breaking changes go in phases: accept both, then send new, then drop old, and dropping is never in the same release as accepting both. (2026-10-28)
- Crypto domain strings and storage keys change only through those phases. (2026-10-28)
- Every new message names the capability that introduced it, in the code that defines it. (2026-10-28)

## Engineering

- Language: Swift wherever possible, for a native feel; never Python. Code that has to live in another ecosystem uses that ecosystem's language, for example the TypeScript channel plugin that runs inside the OpenClaw Gateway. A separate long-running background process of Yorozu's own is Rust. (2026-10-13)
- Not used: Electron, Tauri, web frontends, SwiftData, Core Data, agent orchestration frameworks, vector services, or Python in the repo. (2026-10-09) Exception: the Tauri desktop client in apps/windows, for Windows and, as a parallel beta, the Mac (below and [Tauri desktop beta](#tauri-desktop-beta)). (Windows exception 2026-11-11, Mac beta 2026-11-30)
- apps/windows/** only: the Tauri desktop client (Windows, and the Mac beta) is a Tauri 2 app whose UI is a locked-down web view (strict CSP, only its own commands, no remote content); sockets, crypto and keys are Rust. Its v1 pairs by pasted link and chats over the relay; the other client bullets in this file describe the SwiftUI app. On Windows keys sit under DPAPI, current-user scope; on the Mac in the login Keychain under service `to.yumi.yorozu.desktop`. (2026-11-11, Mac beta 2026-11-30)
- The relay is the public `wss://relay.yumi.to` by default; a user can optionally self-host the relay (`apps/relay`) and point the plugin at it with `channels.yorozu.relayUrl`, and the apps then use that relay. (2026-10-09, self-hosting 2026-10-28)
- The OpenClaw config sets `contextWindow: 272000` for `openai-pool/gpt-6-sol` and `openai-pool/gpt-6-astra` (the owner's global file, approved). OpenClaw's global `contextPruning` stays off. (2026-10-08)
- Working rules the owner set live in [AGENTS.md](AGENTS.md#rules); their dates are in the log.

## Tauri desktop beta

- Start the parallel Tauri Mac beta: the Tauri app in `apps/windows` becomes a second Mac client next to the SwiftUI Mac app, which stays as it is and stays the released one. The go covers planning and pull requests. Publishing a Mac desktop build anywhere (a GitHub release, the website) and the switch-over (plan PRs 29–31) each need the owner's separate go. The one publication that needs no separate go is the Windows beta installer's automatic re-upload on merge, which the blanket merge go below covers. (2026-11-30, updated 2026-12-06)
  - Identity on the Mac: bundle id `to.yumi.yorozu.desktop`, set only in `apps/windows/app/src-tauri/tauri.macos.conf.json`; Keychain service `to.yumi.yorozu.desktop`; data in `~/Library/Application Support/to.yumi.yorozu.desktop`. Windows keeps `to.yumi.yorozu.windows`.
  - It never reads, changes or deletes the SwiftUI app's Keychain items or its data under `~/Library/Application Support/to.yumi.yorozu`. The [stable contracts](#stable-contracts) are untouched.
  - No Sparkle and no appcast. No `yorozu://` registration. The directory stays `apps/windows`, which Release Mac excludes.
  - No switch-over: taking over `to.yumi.yorozu` and the Sparkle hand-off are not started (plan PRs 29–31). Nothing of the SwiftUI app is imported.
  - The relay protocol stays backward compatible and keeps the post-quantum handshake; the Tauri client lists a capability only when it fully implements it.
- "Let's get rid of the browser completely. No need to think about the Windows or browser UI sharing, but Windows UI should be similar to what it is on the Mac." The browser client leaves the repository and nothing is built to be shared with a browser UI. The Tauri UI, on Windows and on the Mac, follows the SwiftUI Mac app's look, layout and wording. (2026-12-06)
- "Make sure that the reviews are done by Fable or Astra." Sonnet or Sol may write the rewrite's pull requests as sub-agents; Fable or Astra reviews each one. (2026-12-06)
- "Yes, you can merge them once it's reviewed in green." Blanket merge go: a Tauri desktop pull request may be merged once Fable or Astra has cross-reviewed it (approved, nothing blocking) and CI is green. It covers what such a merge starts by itself: every merge that touches `apps/windows/` makes the Windows installer workflow (`.github/workflows/windows-installer.yml`, job `attach-beta`) upload the unsigned Windows installer again to the current public beta prerelease, when one exists. It does not cover publishing a Mac desktop build anywhere (a GitHub release, the website), which still needs the owner's separate go. The switch-over pull requests (plan PRs 29–31) are excepted and still need the owner's separate go. (2026-12-06)
- Pairing on the Mac, the path pull requests build while the owner confirms it: the desktop client is a separate device that pairs on its own (link, device code, or "Pair with this Mac") and never reads the SwiftUI app's Keychain items or data. The relayed "No re-pair: import pairing from the Keychain" waits on that confirmation. (2026-12-06)
  - It takes one more of the host's 16 device slots. When all 16 are taken, pairing it removes the device paired longest ago, which then has to pair again (`plugins/openclaw-yorozu/src/devices.ts`). Both apps run side by side, and each can be revoked alone.
  - Not planned: importing the SwiftUI app's pairing. It could only come from a future owner decision, as a one-time, read-only import that converts the SwiftUI pairing into the desktop store's own format and saves it through that store (the protected `pairing.bin` in the desktop data directory, `apps/windows/core/src/store.rs`); copying the Keychain item as it is would leave the desktop client unpaired. Such an import would show a macOS Keychain prompt and make both apps one device: the host keeps only the newest session of a device, so they could not stay connected together, and revoking one would revoke both.

Proposed, awaiting the owner. The three proposals below (voice input, App Intents and Shortcuts, signing of development builds) are not decided and not built until the owner answers. (2026-12-06)

- Voice input. The engines are Swift only (`packages/YorozuVoice`: WhisperKit, FluidAudio and Apple's `SpeechAnalyzer`, which has no Objective-C API).
  - Recommended: a small Swift helper inside the app bundle, started by the Tauri app when voice is first used and spoken to over stdin and stdout with one JSON message per line (start, stop, cancel; level, partial text, final text, error).
    - Engines: the helper links `packages/YorozuVoice` unchanged, so the Mac beta gets its engines (WhisperKit, FluidAudio, Apple Speech) and the same text handling as the SwiftUI app.
    - LFM3-Audio is left out at first. Its engine is not in `packages/YorozuVoice`: it is the SwiftUI app's own `Transcriber` (`apps/ios/Sources/YorozuIOS/Transcriber.swift`), which needs `packages/Llama` (the llama.cpp xcframework). Adding it later means moving `Transcriber` into a package and linking `packages/Llama` into the helper; the helper offers LFM3 only once that is done.
    - Models, catalog downloads (WhisperKit, FluidAudio): the helper downloads them into the desktop app's own data directory and checks each file against the size and SHA-256 pinned in `VoiceCatalog`, as the SwiftUI app does. It does not read the SwiftUI app's copies, so a model is downloaded once more.
    - Models, Apple Speech: its catalog entry has no files. The helper asks macOS for the language assets through `AssetInventory`, as `AppleSpeechEngine` does; macOS downloads, verifies and stores them, shared across apps. Nothing goes into the desktop data directory and there is no SHA-256 check of ours.
    - Microphone: the helper records. macOS asks once, in the Tauri app's name, with the `NSMicrophoneUsageDescription` from its Info.plist. The design spec (plan PR 23) confirms this on a signed build before the split of PRs 24–26 is fixed.
    - Signing: one more executable in the bundle, signed with the same identity and the hardened runtime, with the audio-input entitlement on the helper and the app, and notarized inside the same DMG. Models are data, not code.
    - Windows: no voice at first. Later whisper.cpp through Rust bindings behind the same commands, so the UI does not change.
  - Alternative, a Swift static library linked into the Tauri binary through a C ABI: one process and no message format, but the Rust build then has to build the Swift packages and link the Swift runtime, and an engine crash takes the app down.
  - Alternative, an XPC service in place of stdio: the same helper with launchd managing it; more bundle structure to sign and nothing gained for one caller.
  - Alternative, Apple Speech alone through `objc2`: no helper and no download, but only the older `SFSpeechRecognizer` is reachable, which adds a speech-recognition permission and gives up the other engines.
  - Alternative, whisper.cpp on both Mac and Windows: one engine and one code path, no Swift, but the Mac loses WhisperKit, FluidAudio and Apple Speech, uses other model files, and transcribes differently from the SwiftUI app.
  - Alternative, no voice in the Tauri beta: nothing to build; voice stays in the SwiftUI app until the switch-over is discussed.
- App Intents and Shortcuts. They cannot be compiled into the Tauri binary.
  - Recommended: keep Shortcuts in the SwiftUI app only during the parallel phase. Both apps are installed side by side, so Ask Yorozu and the other actions keep working, and Shortcuts does not show two sets of the same actions. Plan PR 28 is dropped until the switch-over is discussed.
  - Alternative, a Swift App Intents extension in `Contents/PlugIns`, built by Xcode and signed with the app: real Shortcuts actions, but it needs its own channel to the Rust core (a socket in the app's data directory or XPC), since there is no `yorozu://` link to hand off through.
  - Alternative, a Swift helper app inside the bundle that carries the intents: the same channel problem, plus a second app that Shortcuts lists under its own name.
  - Alternative without URLs: command-line arguments passed to the running app through the single-instance check, used from Shortcuts' Run Shell Script; or an AppleScript dictionary. Neither gives Siri phrases or typed actions.
- Keychain prompts on development builds. The login keychain ties each item to the code signature of the app that made it. An ad-hoc signed build has a new signature after every rebuild, so macOS asks again each time.
  - Plan: development builds on the build Mac are signed with one self-signed code-signing identity that stays the same, created once in that Mac's login keychain and never committed. In CI, the desktop Mac workflow runs on `pull_request` and `workflow_dispatch` only, never on push, and its builds are unsigned (plan PR 4). Developer ID signing is reserved for the manually dispatched signing job (plan PR 5); no pull-request job gets the signing secrets.
  - Known limit: an item made by a development build prompts once, or needs a new pairing, when a Developer ID build first reads it; the same holds for an unsigned CI build.

## Process and roadmap

- No test suite yet; acceptance is compile + manual checks. Pull requests get a required compile check for iPhone, iPad and Mac, and the relay's typecheck and tests (`checks.yml`). SwiftLint and Swift tests come later. (2026-10-15, release 2026-10-17, checks 2026-10-27)
- CI/CD (2026-10-27): the relay deploys on each push to `main` touching `apps/relay/**`, after its tests (`deploy-relay.yml`), as the website does. Dependabot: weekly, minor and patch npm bumps grouped, vitest and TypeScript majors by hand, a 3-day cooldown.

## Superseded

Superseded on 2026-10-15 by the channel decisions; their text as of 2026-10-14 is in the log ([decisions log](docs/history/decisions-log.md)): the secretary and its threads, main timeline, Main chat and Quick Chat; routing; workers, coding agents, integrations and cua; jobs and the Scheduled section; memory; the Mac host, its menu-bar UI, Settings, onboarding and setup CLI; the phone as a mirror of the Mac; the 0.7 contract, delivery marks, the outbox and the direct path; notifications as the host sent them; Hermes and the harness choice; role models; assisted setup; the agent id `projectx`; the 0.7.0 website; and the R1–R3 roadmap order.
