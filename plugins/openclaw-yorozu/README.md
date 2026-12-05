# openclaw-yorozu

The OpenClaw channel plugin `yorozu`. It holds the host keys, one outbound WebSocket to the relay and a [direct listener](#direct-listener-srcdirectts) on private addresses, answers wire handshakes from allowlisted devices ([docs/ios-relay-contract.md](../../docs/ios-relay-contract.md)), and runs one agent turn per incoming message. Install, config keys, pairing and troubleshooting: [docs/setup.md](../../docs/setup.md). The OpenClaw SDK surface it relies on: [docs/openclaw-channel.md](../../docs/openclaw-channel.md).

## Entry points

- `index.ts`: the channel entry, the `openclaw yorozu` CLI registration, and the Gateway methods below (all scope `operator.admin`).
- `setup-entry.ts`: the setup entry (`defineSetupPluginEntry`).
- `openclaw.plugin.json`: plugin id `yorozu`, channel `yorozu`, CLI command `yorozu`, and the `channels.yorozu` schema.

| Gateway method | Params | Used by |
|---|---|---|
| `yorozu.pair.begin` | none | `openclaw yorozu pair` |
| `yorozu.devices.list` | none | `openclaw yorozu devices` |
| `yorozu.devices.remove` | `{id}`: full key or a unique prefix | `openclaw yorozu devices remove` |

A method fails with `UNAVAILABLE` and the error text, for example while the channel reaches neither its relay nor its direct listener.

## Relay host (`src/relay.ts`, `src/wire.ts`, `src/envelope.ts`)

- Connects to `<relayUrl>?room=<room id>`, registers by signing the relay's nonce, then sends the device allowlist (`devices`). Pings every 30 s and drops a half-open socket. Redials with backoff from 1 s up to 30 s until the account stops.
- A handshake is answered only when the device's Ed25519 key and the X25519 key its handshake authenticates both match an allowlist row, or when it proves a pending pairing. Anything else on the relay gets a `revoke` to the relay, except when the allowlist could not be read: that handshake is dropped without a revoke or a pairing attempt. A handshake id that was already answered is not answered again within the 5-minute freshness window.
- One session per device, in memory (`src/hub.ts`), each over its own path: the relay or the direct listener. A new session on either path replaces the old one, and an older direct socket is closed `4102`. Relay sessions survive relay reconnects; no session survives a channel or Gateway restart.
- Each device must send `peer_info` before anything else counts. If the protocol versions do not overlap, the device gets `error update_required` and its session is dropped. The host's `peer_info` carries the agent, the OpenClaw version, `mediaMaxBytes` and the capabilities `attachments`, `devices`, `invite`, `replies`, `reactions`, `resume`, `unversioned-wire` (always; #532 wire migration step 1), `presentation` ([Cards](#cards)) and `pq-kex-1` (always; see the next point) and `pq-push-1` (always; [Push](#read-marks-push-automations-attachments-settings)), plus `liveActivityPush` while the relay can push, `direct` while the direct listener is listening, and `push-proxy` while the relay's `registered` says `pushProxy: true`.
- Post-quantum handshake ([design](../../docs/designs/pq-hybrid-kex.md)): besides the classical inits (`0x03`, `0x11`, browser `0x21`) the host answers `Noise_IKhfs_25519+MLKEM768_ChaChaPoly_SHA256` inits `0x15` (browser `0x25`) with a `0x16` response whose payload is `{"kex":"pq1"}`; boxes stay `0x13`. ML-KEM-768 is vendored `@noble/post-quantum` ([src/vendor](src/vendor/README.md)); randomness is `node:crypto`. The first pq1 handshake from a device key records `kex: "pq1"` on its allowlist row, and from then on classical inits from that key are dropped (`classical refused (pinned)`). `channels.yorozu.strictPq` (default `false`) drops every classical init (`classical refused (strict)`). `openclaw yorozu devices` and `device_list` show each device's `kex` (`pq1` or `classical`).
- Unknown input never ends a session: an unknown kind is answered `error unsupported`, unknown fields are ignored, an unknown enum value passes validation (an unknown `live_activity` job kind or state is dropped before it reaches the relay), and an unknown relay message type is ignored.
- Relay retention: the allowlist is the only record of which devices are paired, and the relay room only a cache of it. The relay deletes a room nobody connected to for 30 days; the next `register` and `devices` announce rebuild it, so nothing here changes. A close `4010` from an older relay is an ordinary close: the plugin reconnects and keeps every pairing.
- Frames the relay buffered (`seq`) are acked after handling. Host frames are batched at up to 16 frames and under 1 MiB per batch. Fan-out over the relay leaves out devices connected directly.

## Direct listener (`src/direct.ts`)

Capability `direct` (#532): clients reach the plugin without the relay, over the same Noise sessions ([wire](../../docs/ios-relay-contract.md#direct-path)).

| Config key | Default | Meaning |
|---|---|---|
| `channels.yorozu.direct.enabled` | `true` | `false` turns the listener off |
| `channels.yorozu.direct.port` | `8738` | Its port, an integer from 1024 to 65535 (anything else falls back to 8738) |
| `channels.yorozu.direct.bonjour` | `true` | `false` stops the `_yorozu._tcp` Bonjour responder; hints still go out |

- Its own WebSocket server (`WebSocketServer` from `openclaw/plugin-sdk/websocket-runtime`), not a Gateway route: one per local address that is loopback, RFC 1918, ULA or 100.64.0.0/10, read from `os.networkInterfaces()` when the channel starts and again every 5 s (`src/hints.ts`): new addresses are bound, addresses that went away are closed with their sockets. It never binds `0.0.0.0`, `::` or a public address. A port that no address can bind is logged, and the channel runs relay only.
- A socket must send `probe {nonce}` first; the plugin answers with the host's Ed25519 key and its signature over `yorozu-direct|<room>|<nonce>`. Then an init frame from an allowlisted device or one that proves a pending pairing, then signed boxes, each answered `accepted`. At most 8 sockets wait for their handshake, each for 10 s; a message over 1 MiB closes `4103`; anything out of order, a refused handshake, a bad signature or a browser `Origin` closes `4101`; a socket silent for 90 s is dropped. On a loopback listener, `local_pair` may come instead of the init ([Pairing](#pairing)); elsewhere it closes `4101`.
- Hints (`direct_hints {port, lan[{address,prefix}], tailscale[{address}], magicDNS?}`, flag `direct`): the bound non-loopback addresses, split into LAN and Tailscale (100.64.0.0/10, `fd7a:115c:a1e0::/48`), plus the `.ts.net` name from a reverse lookup of the Tailscale IPv4 (2 s timeout). They go inside the encrypted session to devices whose `peer_info` lists `direct`, right after it and again whenever they change, over whichever path the device is on.
- Bonjour (`src/bonjour.ts`): a small mDNS responder on `node:dgram`, IPv4 LAN addresses only. One receive socket joins 224.0.0.251:5353 on each LAN address; replies and announcements go out from a socket bound to that address, never a wildcard. It advertises `<tag>._yorozu._tcp.local` with TXT `t=<tag>`, where the tag is the base64url of the first 9 bytes of HMAC-SHA256 (key: the host static public key, message `yorozu-bonjour`). Only a paired device, which knows that key, can match it to the host.
- `push_token {token}` from a device (capability `push-proxy`) goes to the relay as `push {device, token}` while the relay offers `pushProxy`, and is dropped otherwise.
- `node --test` covers the address filter, the probe, the limits and rebinding (`test/direct.test.ts`), hint extraction, MagicDNS and the watcher (`test/hints.test.ts`), and the tag vector, DNS parsing and a responder answering on loopback (`test/bonjour.test.ts`); `apps/relay/src/direct.test.ts` runs the listener and `hub.ts` end to end with a device, directly and through the Node relay.

## Keys and devices (`src/keys.ts`, `src/devices.ts`)

- **Host keys**: an X25519 static key and an Ed25519 relay key, made on first start in `<OpenClaw credentials dir>/yorozu/host-keys.json` (`resolveOAuthDir()`, written with `createSecretFileAtomic`) and never rewritten. The room id is `base64url(sha256(Ed25519 public key))`. It is logged at start and on every registration; keys are never logged. A malformed file stops the channel rather than being replaced. Deleting the file makes a new room, and every device has to pair again.
- **Allowlist**: rows in the plugin's keyed state store (namespace `devices`), keyed by the device's Ed25519 key, with its X25519 key, model name (from `peer_info`), paired time, push flag and `kex: "pq1"` once it has made a post-quantum handshake, plus a `previewKey` when the device has sent `push_preview_key` on a pq1 session. At most 16 devices; past that the oldest is removed and revoked at the relay.

## Pairing

- `pair` (`src/pairing.ts`): the plugin asks the relay for a one-time join token (`mint`) and makes a 32-byte secret. The secret is kept in memory until the token expires. It returns `yorozu://pair?v=3&relay=…&key=…&token=…&room=…&secret=…`, the same query as the fragment of `https://yorozu.yumi.to/pair#…` (which is what the QR carries), the host fingerprint, the expiry and `directOnly`. While the direct listener is listening, the link also carries `port`, up to 4 LAN hints as `lan=<addr>/<prefix>,…` and up to 2 Tailscale addresses as `ts=<addr>,…` (no MagicDNS name). Every link ends in `pq=1` (the host takes post-quantum handshakes); `v` stays `3` (`4` for browser invites), and readers ignore the unknown parameter. The CLI writes to stdout directly, because OpenClaw's console capture redacts key- and token-like text.
- Relay down: if the relay can't mint but the direct listener is listening, the token is 32 random bytes the relay doesn't know and the code expires in 10 minutes; the CLI says it pairs over the direct path only. With neither, `pair` fails.
- Joining: when a handshake's `helloProof` matches a pending secret, on the relay or the direct listener, the device is added and the secret is dropped; an expired or spent secret is refused. After a pairing over direct, the relay gets the `devices` allowlist at once if it is connected, else on the next `registered`. That code's relay token is not burned: it stays valid at the relay until it expires, but can't pair anyone else. A Gateway restart forgets pending secrets.
- `pair_invite` from a paired device gets a fresh code made the same way, so a device can be added away from the host.
- Local Mac pairing (`src/localpair.ts`, flag `local-pair`): on a loopback listener only, a socket whose probe was answered may send `{"type":"local_pair"}` instead of its init. The plugin always writes an offline-style code (random 32-byte token, one-time secret, 10-minute expiry, `directOnly`, as in #647) to `<OpenClaw state dir>/yorozu/local-pairing` (the `yorozu://pair?…` link and a newline; directory `0700`, file `0600`, through an exclusively created temp file renamed over it, so a symlink there is replaced, never followed), answers `{"type":"local_pair","path":…}` (or `error` when no code could be made) and closes `1000`. No relay mint request: pairing uses loopback and the relay learns the device through allowlist sync. The button looks only on default port 8738; with a custom `channels.yorozu.direct.port`, use `openclaw yorozu pair` instead. The link never goes over the socket. While the code has a minute left and its secret is unspent, a new request rewrites the same link. The file is deleted when its secret is spent (on either path), when it expires (an unref'd timer), at channel start (a leftover is stale) and at shutdown. `node --test` covers it in `test/localpair.test.ts`.
- Removal (`devices remove`, or `device_patch {removed}` from Settings): the row is deleted, the session is dropped, and the relay gets `revoke`. If the relay is unreachable at that moment, the next registration's `devices` list has the same effect.

## Conversations (`src/conversation.ts`)

Every device is the same channel peer, `owner`. A conversation is the session `<owner session>:thread:<convId>`, where `<owner session>` is the key OpenClaw routes the peer to: `agent:<agent>:yorozu:direct:owner` by default, with `<agent>` from `channels.yorozu.agent`, but `bindings` and `session.identityLinks` can change the agent or the peer part, so the plugin resolves it at start (`setThreadBase`).

- **In**: a `message` is answered `delivered` to every device at once. A repeated `messageId` gets `delivered` again but does not run twice (remembered for 24 h). The message's uploaded files become media facts, and the turn runs through `runChannelInboundEvent` with commands authorized. Slash commands pass through as text; OpenClaw handles `/new` for that thread only.
- **Out**, to every device with a live session: `run_started`, then `typing` (repeated every 8 s), then `tool` per tool call (`running`, then `done` or `failed`), then one `reply` per chunk of the text chunk limit. Media goes on the last chunk as `attachments`. A failure sends `error run_failed`. Failures before the agent run starts also report this error, including on a parked retry, and end the Live Activity turn as failed. Nothing is queued for offline devices; `history` serves the reply from the transcript later.
- **Retries** (`src/retry.ts`): a run that fails with a temporary error (plugin reload, overload, rate limit, 429/503/529, connection reset) before any reply or tool call is parked in the keyed state store (namespace `retry`). It runs again after 5, 15, 30, 60 and 120 s, and only the last failure is shown. A generation that replaces this one after a reload picks up the parked runs.
- **Replies** (`src/replies.ts`): a `message`'s `replyTo` reaches the turn as OpenClaw's quote context (`ReplyToId`, `ReplyToBody`). The channel's reply mode is `off`, so only an explicit `[[reply_to…]]` tag or the message tool's `replyTo` gives an outbound `replyToId`; the plugin turns it into the `reply`'s `replyTo`, with the target's text from the turn or the transcript. Each `replyTo` is kept by the replying message's id (namespace `replies`) for its history item.
- **Reactions** (`src/reactions.ts`): one emoji per person per message. A device's `reaction` updates the user's slot, goes to every device, and queues the system event `Yorozu reaction added: <emoji> on msg <id>` (or `removed`) in the conversation's session, replacing a pending one for that message; it does not start a turn. The agent reacts through the `message` tool's `react` action (`plugin.actions`; `capabilities.reactions`, `reactionSlots: "single"`), which updates the agent's slot and sends `reaction` with `by: "agent"`. Reactions are kept by message id (namespace `reactions`) for history items.
- **Cards**: see [Cards](#cards).
- **Sign-in turns** (a trimmed text matching `/^\/login(?:@\S+)?(?:\s|$)/i`): before any await the plugin claims the conversation, writes a record (namespace `sign-in`, key `convId`, 15-minute expiry, start time and expiry only) and dispatches; a second sign-in turn there, from any device or after a restart, is answered by the plugin ("A sign-in is already running…", with the held `signIn` for `auth-login` sessions) and not dispatched, and one sent while another turn runs there gets "Another reply is running here…". Claim and record go when the dispatch promise settles or on `/stop`. Inside the turn the first `/login` heading goes out once as text, its presentation-only copy is dropped, and the "OpenAI Codex device code" note gains `signIn {url, code, expiresIn}` for `auth-login` sessions. A sign-in turn sends no push, is never parked for retry, and its ledger record is `settled` once dispatched or answered. The code and URL are never logged. Details: [Sign-in turns](../../docs/ios-relay-contract.md#sign-in-turns-login).
- **Deliveries from outside a turn** (cron): the outbound adapter's `sendText`, `sendMedia` and `sendPayload` send a `reply` into the conversation named by the delivery's `threadId`, with `to: "owner"`. `resolveOutboundSessionRoute` maps it to the thread session, so OpenClaw mirrors the text into that transcript.

## Cards

`src/cards.ts`, `src/presentation.ts`, `src/presentations.ts`; capability `presentation`. What clients see: [Cards](../../docs/ios-relay-contract.md#cards-presentation). The OpenClaw side of both paths: [openclaw-channel.md](../../docs/openclaw-channel.md#behaviour-the-plugin-depends-on).

- **Sending**: a payload's Message Presentation is sanitized into a read-only card (title, text, context, divider, table, chart; no buttons or selects) and sent on the reply's last chunk, to sessions whose client lists the capability. The text is always sent; the app shows the text bubble, then the card, and only the card for a card-only reply (text equal to the card's fallback). A JSON string over 64 KiB is dropped; an object over the limits is trimmed and sent with a note. A dropped card logs exactly "yorozu: dropped a card that cannot be shown; the reply goes out without it", and the reply goes out with its own text. OpenClaw's `normalizeMessagePresentation` drops a block it cannot read before the plugin sees it, with no note: for example a `table` without `caption` (an agent writing `title` instead has been seen).
- **Tables from the message tool**: OpenClaw drops a table without a `caption` before the plugin sees it, so a `before_tool_call` hook on Yorozu `message` sends (`index.ts`, `prepareToolPresentation`) first uses the table's `title` as its caption, and turns a table that still can't be shown into a `context` summary ending `(table omitted: invalid data)`. The text still goes out.
- **Two paths**:
  - `deliver`: a turn's own reply, and on a host without `channels.yorozu` a `message` tool send to the current conversation (internal-ui sink).
  - Outbound `renderPresentation` → `sendPayload`: on a host with `channels.yorozu`, a `message` tool send to the current conversation (`messaging.targetResolver` recognizes `owner`, `threading.resolveAutoThreadId` supplies the turn's convId), explicit-target sends and cron. `renderPresentation` puts the sanitized card in `channelData.yorozu.presentation`. For a dropped card it logs the line above and returns the payload with its own text, so core never sends its flattening of the card; with `presentationTextMode: "fallback"` it returns `null`, and core sends the authored text. `sendPayload` sanitizes the card again, chunks the text by `textChunkLimit` and sends every chunk, files and card on the last. Without a card it does what `sendText` and `sendMedia` do: one reply per chunk, one per file with text on the first, and nothing (no id, no throw) without text or files.
  - Both paths send cards live. History shows a card only when it was stored, which needs a running turn in its conversation and a store that answers. The tests run both paths against the fake host (`test/genui-host.js`); the outbound path was also checked on a Gateway with `channels.yorozu` set.
- **Running turn**: `handleMessage` records a conversation's turn (inbound user messageId, routed agent id, session key) from the run-start hook until `finally`; it sets `onPreparedAgentRunStart` and the legacy `onAgentRunStart` to the same handler, which records the turn once even if a host calls both (current hosts call only the first; hosts without it call the second), so a message queued behind a running turn does not take that turn's cards. It assumes one run per session at a time. A newer turn replaces the entry; an older turn ending removes it only while it still owns it.
- **Keys**: cards are kept in keyed state namespace `presentations` and listed per conversation in `presentation-index` (key `convId`).
  - Matched: a payload with a card and text takes a transcript message's ids only when that message's text is the payload's text (`sameText`: `MEDIA:` lines and whitespace aside). The card is keyed `<sessionId>:<transcript event id>`, and history puts it on that message's last chunk.
  - Turn-keyed: every other card of the turn (a card-only payload, text no transcript message says, every `sendPayload` card) is keyed `<sessionId>:turn:<inbound user messageId>:<live id of the last chunk>` and stores every chunk of the live reply (`reply: [{messageId, ts, text}, …]`). Files of such a reply are not tied to its ids, so its history items have none.
- **History**: a page reads each turn's turn-keyed cards once.
  - A card whose chunks, joined, say the text of one of the turn's agent messages that has no card of its own takes that message's place: the live reply's chunks come back at its position, under their live ids, with `replyTo`, reactions and the card on the last, and the message's own items are left out. On a host with `channels.yorozu`, core mirrors an outbound send into the transcript, so this is how such a card comes back, once.
  - Otherwise the reply comes back as its own items after the turn's other items: every chunk under its live id, with its `replyTo` and reactions, the card on the last. A card never goes on another reply's text. Matching uses the text before any attachment-failure lines. With `presentationTextMode: "fallback"` the sent text can differ from the mirrored one, so the card comes back as its own items next to the mirrored message.
  - Cards and these items count toward the page's 192 KiB. A lookup that fails or times out gives the page without cards and one content-free warning. A card-only reply has no transcript text of its own (core mirrors nothing for empty text), so when its card is not available (store down, or evicted) its whole bubble is missing from that page, not just the card.
- **Store**:
  - Bounds: each namespace keeps at most 10,000 rows (oldest dropped); an index row keeps at most 500 keys (the 501st card deletes the oldest). A row over OpenClaw's 1 MiB value or 512-byte key limit is not written (`CardTooLarge`).
  - Deadlines: every operation fails with `CardStoreTimeout` 5 s after it was called, its wait in the write queue included. Writes run one at a time; one whose time runs out while it waits does not run. A timed-out operation makes no further write. The deadline covers a store call that rejects, never settles, or is still queued. A synchronous store call that hangs blocks the event loop, and with it the deadline's timer; a write already handed to the store cannot be taken back.
  - Storing is not awaited: the replies go out first, and a store failure costs only the history card, with one warning that names the error and nothing else.
  - Delete: cards are read only through the conversation's index. `deleted` awaits forgetting the listed cards and the index row, then deletes the session entry. A forget that fails or times out answers `internal` and keeps the entry; a retry can finish. A conversation deleted in this process (the newest 1,000) stores no more cards (`CardForgotten`), so a turn still running at delete does not bring its cards back. Archiving does not forget cards.
  - Not stored (the card still goes out live, with one content-free warning): an outbound send to a conversation without a running turn, a turn without a session id, a deleted conversation, or a store failure, timeout or size rejection.
  - Orphans: a timed-out operation's write already handed to the store may land after delete; an evicted index row leaves its cards unreachable; an operation that times out between its two writes can leave an index entry without a card. Unreachable rows age out at the 10,000-row cap; an index entry without a card is ignored by history and removed on delete. Rows are plaintext on the host, like transcripts, and OpenClaw's archived transcript keeps the card in the tool call's arguments.
- **Known limitation**: a reply without a card still takes transcript ids by position, as before cards. Where core mirrored an outbound send earlier in the turn, the live id of the turn's final reply can differ from its history id until the app reloads. This is unchanged behaviour, left for a follow-up.

## Gateway notices (`src/updates.ts`)

Yorozu never updates OpenClaw itself; it relies on OpenClaw's auto-update ([setup.md](../../docs/setup.md#openclaw-updates)). Each time the channel starts, the plugin may post up to two notices into the most recent unarchived conversation. Each goes out through `sendDurableMessageBatch` with a transcript mirror, so a device that connects later finds it in history. With no conversation yet, nothing is posted.

- **Version**: the OpenClaw version (`runtime.version`) is kept in the keyed state store (namespace `gateway`, key `version`). When it differs from the one stored at the last start, the plugin posts `Updated OpenClaw <old> → <new>` once. The first start only stores it.
- **Auto-update**: the plugin checks what OpenClaw's auto-updater checks: `update.auto.enabled` is `true`, `update.checkOnStart` is not `false`, `OPENCLAW_NO_AUTO_UPDATE` is not set, and the Gateway runs as the service `openclaw gateway install` made (`OPENCLAW_SERVICE_MARKER=openclaw` and `OPENCLAW_SERVICE_KIND=gateway` in its environment). If any check fails, it posts one notice that names each failing check and how to fix it. The list of failures is stored (key `auto-update`), and the notice is posted again only when that list changes. Once every check passes, the stored list is cleared.

## History (`src/history.ts`, `src/activity.ts`)

- `conv_list` and `history` are answered to the asking device only. They are read from the session store and the transcript (`listSessionEntriesAsync`, `getSessionEntryAsync`, `loadTranscriptEvents`, `readTranscriptStatsAsync`, through `src/session-store.ts`, which falls back to the sync calls they replace on a host without them), never from `chat.history`. Pages hold up to 60 items and 192 KiB; one item's text is cut at 60,000 characters (the transcript keeps the whole text). Built item lists are cached for the 8 most recent sessions.
- Live replies take their ids from the transcript message they came from, so a device does not show a reply twice after paging.
- **Message times**: `conv_list`'s `updatedAt` is the conversation's newest user or agent message time from its transcript. It is kept per transcript revision in the keyed state store (namespace `message-times`).

## Titles, rename, pin, archive, delete (`src/sessions.ts`)

- After a turn, a conversation with neither `label` nor `displayName` gets a title. It comes from `generateConversationLabel` on its first non-command user message and is written as `displayName`, with at most 60 characters.
- `conv_patch`:
  - `title` sets `label` (an empty title clears it); `label` wins over `displayName`.
  - `archived` sets or clears `archivedAt`; archiving also clears `pinnedAt`.
  - `pinned` sets or clears `pinnedAt`. An archived conversation cannot be pinned.
  - `deleted` archives the conversation, deletes its stored cards, then `deleteSessionEntry` with the transcript archived, and drops its read cursor.
  - All writes keep the entry's activity time (`preserveActivity`).
- The plugin watches session changes (`subscribeSessionChanges`) and sends every device a `conv_update` when a conversation's title, archive or pin state changed, whoever changed it.

## Read marks, push, automations, attachments, settings

- **Read marks** (`src/reads.ts`): one cursor per conversation (namespace `read`). It only moves forward, is broadcast to every device, and goes to each device when its session opens.
- **Push** (`src/push.ts`): one relay `notify` per finished reply, including cron deliveries with text. It is sealed per device (title and first line, 256 bytes at most): with HKDF of the device's last `push_preview_key` when it has one (`pq-push-1`, info `yorozu-push-preview/pq1`), otherwise the classical static-static key. `push_preview_key {key}` (32 random bytes, base64url) is accepted only on a pq1 session and stored on that allowlist row, replacing the last; a classical session gets `error unsupported` and nothing is stored. The `{n,c}` box and the relay are unchanged. It goes to every paired device except those with push off and those whose live session reports the app in front or this conversation open. When a device reads a conversation, the other devices alerted for it get a silent `notify` of class `sync`. Details: [Push](../../docs/ios-relay-contract.md#push).
- **Live Activity push** (`src/liveactivity.ts`, wired in `src/relay.ts` and `src/conversation.ts`): capability `liveActivityPush`, listed only while the relay's `registered` says `liveActivity: true`. A device's `live_activity` report (push token, jobs, running turn → conversation) is kept in memory and its token sent to the relay (`activityToken`). Tool calls and the end of a turn change only that turn's job; the whole state goes to the relay as `activityPush`, steps at priority 5 at most once per 15 s, finished rows at priority 10, `end` when nothing runs. Other jobs pass through unchanged. Details: [Live Activity push](../../docs/ios-relay-contract.md#live-activity-push).
- **Automations** (`src/cron.ts`, `src/cron-text.ts`): `cron_list` is answered with every job of the configured agent, including disabled ones. A job without `agentId` counts for the system agent, or else the default agent. Each job comes with its schedule in English words (`src/cron-text.ts`; a cron expression outside the shapes and ranges the app names is `Cron <expr>`, and an interval that is not positive is `Custom`), next and last run, last status and error, and its Yorozu conversation when it delivers into one. The list is read from the cron store with `loadCronStore`. If that fails, the answer carries `error`. Yorozu only reads the jobs.
- **Attachments** (`src/attachments.ts`, `src/spool.ts`): uploads arrive in chunks, spooled to disk so they resume after a reconnect or restart (`upload_status`, capability `resume`), then go into OpenClaw's media store, indexed in the keyed state store (namespace `attachments`). Outbound media is staged and announced in the `reply`, and each device downloads it on request, sealed for that device. The size limit is the media limit in [setup.md](../../docs/setup.md#2-config).
- **Sign-in health** (`src/authhealth.ts`, wired in `src/channel.ts`, `src/relay.ts` and `src/hub.ts`): capability `auth-health`, listed only when the official `agent-runtime` and `provider-auth` imports succeed at channel start and OpenClaw is 2026.11.10 or later. At start and every 60 s (one check at a time, a 20 s deadline) it re-reads the Yorozu agent's primary, failover and utility models, maps each to its login id and loads a read-only snapshot of the auth store. With no usable key, a provider is listed for a failed refresh (`refresh_failed`) at once, a stuck refresh (`expired`) seen by two successful checks at least 60 s apart, or no credential (`missing_credential`) for a primary or fallback provider with no usable profile; a stuck or failed profile beside a usable sibling keeps it listed (the host-step case) until that profile is gone or a `model_call_ended` hook reports a completed call for it outside the Host sign-in conversation. When a sign-in turn ends the watcher runs one extra check (a trailing one if a check is running). `auth_health {providers: [{id, status: "expired"}]}` goes to capable sessions after their `peer_info` once a check has succeeded, and on change; sessions that listed `auth-login` get the `label`, `login`, `hostHint` and `hostStep` extras and a change of any of them. Capability `auth-login` is listed when `auth-health` is and `commands.ownerAllowFrom` names the owner sender at channel start. Failures log a fixed string and the error class. Details: [Sign-in health](../../docs/ios-relay-contract.md#sign-in-health-auth_health).
- **Settings**: `device_list` lists the paired devices (key, model, paired time, push, and which one is asking). `device_patch` turns push on or off for a device, or removes it.

## Trying it without the main Gateway

An OpenClaw profile keeps its own state, config and port (`~/.openclaw-<name>`). From the repository root:

```sh
openclaw --profile yorozu-dev config set gateway.mode local
openclaw --profile yorozu-dev plugins install --link plugins/openclaw-yorozu --force --accept-capabilities
openclaw --profile yorozu-dev gateway run --port 19422     # foreground; Ctrl-C stops it
openclaw --profile yorozu-dev channels status              # another terminal
openclaw --profile yorozu-dev yorozu pair
```

Use `gateway run`, not `gateway install`, which would add a login service for the profile.

## Package

Public users install a release package, not this folder ([setup](../../docs/setup.md#1-install-the-plugin)). `scripts/build-package.mjs` makes it, with Node 26 alone and no installed dependency:

```sh
node plugins/openclaw-yorozu/scripts/build-package.mjs        # into artifacts/openclaw-yorozu/
node plugins/openclaw-yorozu/scripts/build-package.mjs --out /tmp/openclaw-yorozu --version 0.18.0
```

- It writes `openclaw-yorozu-<version>.tgz`, `openclaw-yorozu-<version>.tgz.sha256` (`<hex>  <file name>`, the form `shasum -a 256 -c` reads) and `package/`, the same tree unpacked. `--version` is `<major>.<minor>.<patch>` without leading zeros and defaults to `version` in `package.json`; the release workflow passes the version of each release it attaches to.
- In the output folder it replaces only those two files and the `package/` it made before, which it knows by the `.openclaw-yorozu-build` file it leaves beside it. Files of other versions stay. A `package/` without that file is someone else's: the build stops and touches nothing.
- Each `.ts` file under `index.ts`, `setup-entry.ts` and `src/` becomes a `.js` file at the same path under `dist/`, with its types removed by Node's own `module.stripTypeScriptTypes` (still marked experimental in Node 26). Imports already name `.js` files, so no specifier changes, and nothing is bundled: `openclaw/plugin-sdk/…` stays an import that OpenClaw resolves. The vendored `.js` files and their licenses are copied; `.d.ts` files are left out.
- The package's `package.json` is this folder's without `scripts`, with `openclaw.extensions` and `openclaw.setupEntry` pointing at `./dist/index.js` and `./dist/setup-entry.js`. `openclaw.plugin.json`, this README (every link to another file made a full GitHub address) and the repository's `LICENSE` sit beside it. In the archive everything is under `package/`, the layout of `npm pack`, which OpenClaw's archive install unpacks.
- The build fails when a relative import has no file in the package, or when a file imports a package other than `node:…` or `openclaw/plugin-sdk/…`.
- Output never goes into this folder. A linked checkout loads `index.ts`, and OpenClaw would prefer a `dist/index.js` beside it.
- The same Node build gives the same bytes for the same input. The files carry a fixed date.

`test/package.test.ts` builds into a temporary folder, unpacks the archive with `tar`, and checks the manifest, the entries, the checksum, that the whole package loads with only `openclaw/…` stubbed, that the host keys path and the device store are the same from the package as from `src/`, and that a build leaves an unrelated `package/` and the files of other versions alone.

`release-host.yml` attaches both files to the newest beta release, and to the newest stable one when it has no package ([release.md](../../docs/release.md#ci)). The asset names and the manual ClawHub step are in [the design note](../../docs/designs/plugin-public-package.md).

## Typecheck

`tsconfig.json` extends `node_modules/openclaw/tsconfig.json`, so link the OpenClaw source checkout behind the `openclaw` command first (`node_modules/` is git-ignored):

```sh
cd plugins/openclaw-yorozu
mkdir -p node_modules
ln -s "$(dirname "$(realpath "$(command -v openclaw)")")" node_modules/openclaw
node_modules/openclaw/node_modules/.bin/tsc -p . | grep -E '^(index|setup-entry|src/)'
```

No output means the plugin typechecks. The `grep` drops errors from inside the OpenClaw checkout.

## Tests

`src/liveactivity.ts`, `src/envelope.ts`, `src/direct.ts`, `src/hints.ts`, `src/bonjour.ts`, `src/hub.ts`, `src/pairing.ts`, `src/localpair.ts`, `src/authhealth.ts` and `src/cron-text.ts` import nothing from OpenClaw, so Node runs their tests without it: `node --test test/*.test.ts` (Node 26, from this folder; `test/envelope.test.ts` maps the sibling `./x.js` imports to `./x.ts` with a resolve hook). The Live Activity tests share `apps/ios/Tests/Fixtures/activity-content-state.json` with the relay's and the app's tests.

The card tests (`test/presentations.test.ts`, `test/genui-golden.test.ts`) run `conversation.ts`, `history.ts`, `sessions.ts` and `presentations.ts` as shipped: `test/genui-hooks.ts` sends every `openclaw/…` import and the Gateway-bound plugin files to the fake host in `test/genui-host.js`. `test/genui-golden.test.ts` holds the wire JSON from before cards and must keep passing unchanged. `test/fixtures/genui-wire.json` captures the wire events for app decoder replay (regenerate with `UPDATE_FIXTURES=1`); `GenUIReplayTests` and `PresentationTests` in `packages/YorozuWire` decode it.
