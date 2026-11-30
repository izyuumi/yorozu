# In-app model sign-in, phase 1 (ChatGPT)

- Status: reviewed (EGM, three rounds), not yet implemented
- Brief: the owner's request, 2026-11-30: "Can we make it so that the user can login to chatgpt and claude on their yorozu app?"
- Builds on: [auth-health.md](auth-health.md) (the sign-in banner, #789) and [openclaw-channel.md](../openclaw-channel.md#trust-level).
- Owner decisions: [ADR 0037](../adr/0037-yorozu-chats-as-openclaw-owner.md), [OWNER_DECISIONS.md](../../OWNER_DECISIONS.md) and [Further notes](#further-notes).
- Researched against: OpenClaw 2026.11.10 (d6e33c5) and the spike.
- Reviews: `.egm/20261130-211652/` (CR-1 to CR-25) and `.egm/20261130-214214/` (CR7-1 to CR7-38) and `.egm/20261130-220819/`, applied in this revision.

## Terms

- **Owner:** the person who owns the host. Their OpenClaw authority is called **OpenClaw owner authority** below.
- **Host:** the machine that runs the OpenClaw Gateway. In owner-facing copy it means Settings › Host, as in [auth-health.md](auth-health.md#terms).
- **Gateway:** the OpenClaw Gateway process that loads the Yorozu plugin.
- **Spike:** the 2026-11-30 investigation on an isolated OpenClaw profile (OpenClaw 2026.11.10). Its evidence is kept by the maintainers outside the repo; this design cites only what it observed, and OpenClaw source paths refer to that version, outside this repo.
- **verify-yorozu:** the repo's isolated end-to-end check (`.claude/skills/verify-yorozu`).
- **Chat login:** OpenClaw core's `/login` chat command. It runs a provider sign-in from a private chat, before any model is called. It needs OpenClaw owner authority: a sender listed in `commands.ownerAllowFrom`, or a session with admin scope. In 2026.11.10 the only chat login is OpenAI's Codex device-code login, `/login codex`.
- **Owner sender:** the Yorozu sender id `yorozu:owner`, the id OpenClaw sees for every Yorozu chat.
- **auth-login:** the additive capability a session lists when it can start a chat login from the app.
- **Host sign-in conversation:** one ordinary Yorozu conversation per paired host, titled "Host sign-in", that every device uses for every chat login on that host. Its id is derived from the host key ([App](#app)).
- **Sign-in code:** the short code and verification URL that OpenAI's device-code login shows, single use and valid 15 minutes. Whoever approves it on OpenAI's page, signed in to any ChatGPT account, binds the host to that account.
- **Sign-in card:** the app's rendering of the sign-in code reply.
- **Sign-in turn:** a Yorozu turn whose inbound text, trimmed, matches `/^\/login(?:@\S+)?(?:\s|$)/i`, the test OpenClaw itself uses (`src/config/sessions/command-transcript.ts`).
- **Running sign-in:** a sign-in turn that has started and not ended, in one conversation. It ends when the plugin's dispatch promise for it settles. The plugin is the authority for it.
- **Stuck or failed profile:** eligibility `expired` or `refresh_failed` ([Banner detection](#banner-detection-change-to-auth-health-v1)).
- **Host step:** remove the old ChatGPT sign-in or move the new one first, in the Models page of OpenClaw's Control UI on the host (`/settings/model-providers`) or with OpenClaw's CLI there.
- **Banner set, fence, snapshot, projection, sign-in banner:** as in [auth-health.md](auth-health.md#terms).

## Problem

On 2026-11-29 and 2026-11-30 the host's ChatGPT sign-in stopped working. The app said nothing, and fixing it needed a terminal on the host. Two things went wrong:

1. The sign-in banner stayed silent. The spike recreated the live end state: OpenClaw reported the OpenAI profile as `expired` with no expiry, which is a **pending fence** that had not settled when observed. The spike did not reproduce how the live fence got stuck. auth-health v1 counts `expired` as usable on purpose, so nothing was sent. A profile with no access and no refresh material (`missing_credential`) is also silent.
2. Even with a banner, the only fix was a command pasted into a terminal on the host, which the owner cannot do from an iPhone away from home.

## Solution

When a host sign-in is broken, the app says so on every device. For ChatGPT it adds a **Sign in** button that opens the Host sign-in conversation and sends `/login codex`. The app then shows (about 5 s in one spike run) OpenClaw's sign-in code as a card: the owner copies the code, opens the page on the same device and approves, and the host saves the new sign-in. Tokens never leave the host.

The plugin re-checks when the sign-in turn ends. The banner clears only when no stuck or failed profile is left for the provider, or (if the plugin can register `model_call_ended`) once a model call for it completes outside the Host sign-in conversation. Otherwise it moves to the host-step state: a sign-in never replaces a stuck profile with another id ([After the sign-in](#after-the-sign-in-the-old-profile-still-goes-first)), so for the owner's real `openai:token-sharing:…` profile the host step remains.

Phase 1: Sign in from iPhone, iPad and Mac; a banner for the three detection reasons; the host-step text. Removing the host step is [phase 2](#phase-2-not-in-this-change).

For Claude: status and the host command; no in-app sign-in. Phase 1 covers ChatGPT only (the owner's decision, 2026-11-30).

## Goals (user stories)

1. As the owner, I want the sign-in banner to appear when the host's ChatGPT sign-in is stuck or gone, not only when a refresh failed, so that I learn why replies fail.
2. As the owner, I want no banner for a token refresh that settles within 60 s, so that the banner is not noise.
3. As the owner on iPhone, iPad or Mac, I want a Sign in button on the banner for ChatGPT, so that I can sign in again without a terminal.
4. As the owner, I want the same Sign in in Settings › Host, so that I can find it after dismissing the banner.
5. As the owner, I want the sign-in to run in one "Host sign-in" conversation shared by all my devices, so that my chats are not interrupted and the sign-in history stays in one place.
6. As the owner, I want one tap to copy the code and open OpenAI's page, with the code shown large and a countdown, so that I only paste the code and never retype it.
7. As the owner, I want to approve the sign-in myself on OpenAI's page, so that no app ever acts on my OpenAI account for me.
8. As the owner, I want Cancel on the card to stop the sign-in, so that the host is not left waiting for 15 minutes.
9. As the owner, I want the card to turn grey with "Code expired. Try again." when its countdown ends (capped at five minutes, ahead of OpenClaw's stuck-session abort), so that I do not paste a dead code.
10. As the owner, I want the banner to clear on every device once no stuck or failed sign-in is left, and otherwise to name the one host step left, so that I know whether it worked.
11. As the owner with a broken Claude sign-in, I want status plus the host command to run, and no in-app Claude login, so that phase 1 stays within what I decided.
12. As the owner whose host does not list the owner sender in `commands.ownerAllowFrom`, I want today's banner with no Sign in button, and OpenClaw's own refusal text if I type `/login`, so that the app offers no button that cannot work.
13. As the owner on an older app, the Windows app or the browser client, I want no new fields or kinds, so that a newer plugin breaks nothing.
14. As the owner on an older app that lists `auth-health`, I want the new cases in today's banner and a plain text reply to `/login codex`, so that I still learn of the problem.
15. As the owner, I want no token, profile id, account label or email to leave the host, so that the feature adds no personal data to the relay.
16. As the owner with a sign-in already running, I want a second Sign in, from any device or after a relaunch, to show the running code with Cancel while the plugin still holds it, and otherwise to tell me to send `/stop` or wait, so that I never start a second 15-minute login by accident.

## Non-goals

- Claude sign-in of any kind in the app, setup-token or API-key entry.
- PKCE "Sign in with ChatGPT", paste-back flows, `/login refresh` UI.
- Banners for the eligibility status `unavailable`, and `expiring` warnings.
- Windows and browser client UI, push notifications for sign-in health.
- Relay, pairing and Gateway start-up changes.
- Reordering or removing auth profiles ([phase 2](#phase-2-not-in-this-change)).

## Implementation decisions

### Data flow

1. The plugin's auth-health check finds an OpenAI provider in the chain that needs a sign-in. It sends `auth_health` with `login: { kind: "chat", command: "/login codex" }` for that entry to `auth-login` sessions.
2. The owner taps **Sign in**. The app opens the Host sign-in conversation and sends `/login codex` as an ordinary `message`.
3. If a sign-in already runs in that conversation, the plugin answers itself ([The plugin owns "a sign-in is running"](#the-plugin-owns-a-sign-in-is-running)). Otherwise it dispatches the turn to OpenClaw core as today.
4. OpenClaw core asks OpenAI for a device code and sends the sign-in messages as block replies to the plugin's `deliver` callback.
5. The plugin drops the duplicate heading, parses the device-code note into `signIn` (for `auth-login` peers only), records it, and sends the `reply` events. No push is sent for the turn.
6. On the first `reply` for that conversation, the app sets the title ([App](#app)).
7. The app renders the reply with `signIn` as the sign-in card. The owner taps **Copy code and open**, pastes the code on OpenAI's page and approves.
8. OpenClaw saves the new sign-in, switches the Host sign-in session to the new profile, and replies with its completion line. Or the owner taps **Cancel**, the app sends `/stop`, and OpenClaw aborts the turn.
9. When the turn ends, however it ends, the plugin drops the record and asks for one auth-health check. It drops the provider from the set (empty when none remain) when no stuck or failed profile is left.
10. Otherwise the banner stays, with the host step for `auth-login` peers, until the stuck profile is gone or (where the hook fires) a model call for that provider completes outside the Host sign-in conversation.

### Who starts the login: OpenClaw core's chat login

The app sends `/login codex` as an ordinary message. OpenClaw core handles it before any model runs, so it works while every model is failing. The plugin gains no authority and starts no child process: it stays an untrusted `--link` install. Yorozu turns do gain OpenClaw owner authority, because this needs the owner sender in `commands.ownerAllowFrom`: every Yorozu turn gets OpenClaw's owner-only commands and agent tools ([Risks](#risks-and-mitigations)). The owner approved that on 2026-11-30, and it is set on the owner's host ([ADR 0037](../adr/0037-yorozu-chats-as-openclaw-owner.md)). Adding the entry hot-reloads without a Gateway restart, but restarts every channel account once (spike).

What the spike observed, and this design relies on:

- The live reply arrived, about 5 s after `/login codex` in one run, as three messages: a heading with the verification URL (text plus a presentation whose button block Yorozu cannot render), the same heading again from that presentation, and a note "OpenAI Codex device code" with `URL: <…>`, `Code: …` and the expiry in minutes.
- These are block replies despite `disableBlockStreaming`, which only stops streaming of model text: the `/login` handler sends each through `opts.onBlockReply` (`emitLoginMessage` in `src/auto-reply/reply/commands-login.ts`). They reach the plugin's `deliver` callback in `conversation.ts`.
- The transcript, which `history` reads, keeps the sign-in replies with "[login URL redacted]" and "[login code redacted]" in place of URL and code, plus a first "Provider sign-in" summary reply. A `/login` turn creates the session entry like any other turn.
- The sign-in turn blocks its conversation for up to 15 minutes; later messages, `/login cancel` included, queue behind it. `/stop` aborts the turn and the login at once.
- Eligibility per state: lapsed access with refresh material present → eligible, `reasonCode: "ok"`; pending fence → `expired`; failed fence → `refresh_failed`; no tokens → `missing_credential`. So an idle grant with lapsed access never enters the set.
- A healthy token refresh settled in under 5 s (one observation; slower ones are not ruled out).

From OpenClaw source, what a completed login writes:

- `extensions/openai/openai-chatgpt-provider.ts`: a ChatGPT login writes an email-named profile id. It overwrites an existing profile only when that profile has the same id; a different workspace on the same email gets `<id>:<accountId>`. A stuck `openai:token-sharing:…` profile is never the same id, so it stays.
- `src/auto-reply/reply/commands-login.ts`: after the login, OpenClaw switches only the session that ran `/login`, here the Host sign-in session, to the new profile. The same file refuses a concurrent flow, but only once the first turn has freed the lane. That is why the plugin answers a second `/login` itself.

### The plugin owns "a sign-in is running"

Claim, single-flight per conversation: on a sign-in turn, before any await, the plugin checks and sets an in-memory claim for `convId`. A turn that finds a claim, or a stored record, is answered as below. A turn that wins writes a record to its keyed state store (namespace `sign-in`, key `convId`, 15-minute expiry, only start time and expiry, never URL or code) and only then dispatches. Once the note is parsed, the plugin keeps the verification URL, code and capped card expiry in memory beside the record. The plugin drops claim and record when the turn ends (its dispatch promise settles, however it ends) and always when it sees `/stop` in that conversation. The record survives a channel restart, so a new generation keeps coalescing.

Busy conversation: if the plugin already has a running turn in the Host sign-in conversation (`runningTurns`), it does not dispatch `/login`, because OpenClaw would defer it (`deferredToActiveRun`) and the dispatch promise would settle before the login runs. It answers "Another reply is running here. Send /stop or wait, then tap Sign in again."

A second sign-in turn from a Yorozu peer in a conversation with a claim or record is not dispatched. The plugin answers it with a plugin-made `reply` whose text is "A sign-in is already running. Use its code, or tap Cancel." and, for `auth-login` peers, the in-memory `signIn` with `expiresIn` recomputed for now. So any device, also after a relaunch or reconnect, gets the card with Cancel while the plugin still holds `signIn`. Before the note is parsed, after a restart (memory lost), or once `expiresIn` reaches 0, the answer is text only: "A sign-in is already running. Send /stop to cancel it, or wait M min." with M the record's minutes left. `/stop` still goes through; other text queues as today.

Retry and run ledger: a sign-in turn is never parked for the contract's temporary-failure retry (`src/retry.ts`), and its ledger record (`src/ledger.ts`) is written `settled` once it is dispatched or answered by the plugin, so a restart sweep or an outbox resend never re-dispatches it. A reload never issues a device code nobody asked for.

### Cancel sends `/stop`

The card's Cancel sends `/stop` in the Host sign-in conversation: OpenClaw's supported abort, which bypasses the queue and aborts whatever runs there. The app sends only `/login` and `/stop` there; a message the owner typed there during a sign-in is queued and handled after the abort.

### Capability `auth-login`

Additive, in `peer_info.capabilities` on both sides ([ADR 0002](../adr/0002-capabilities-and-feature-flags.md)). The plugin lists it only when both hold at channel start:

- it lists `auth-health`, and
- `commands.ownerAllowFrom` names the owner sender, compared the way OpenClaw compares it.

OpenClaw's rule (`resolveOwnerAllowFromList`, `src/auto-reply/command-owner-facts.ts`, not exported):

1. Each entry is trimmed.
2. An entry whose part before `:` names a channel (compared lowercased) is kept only for that channel, prefix removed.
3. The rest is compared exactly (the plugin defines no `formatAllowFrom`).
4. `*` never counts.

So an entry counts when, trimmed, it is `owner`, or a prefix that lowercases to `yorozu`, then `:owner`. A test pins `yorozu:owner`, ` Yorozu:owner `, `owner`, `*` and `telegram:owner`.

A config reload restarts the channel account, so the capability follows config changes. The iPhone, iPad and Mac client lists it. The Windows app and the browser client do not.

### `auth_health` additions, only for peers that list `auth-login`

Provider entries gain optional fields. `label`, `login` and `hostHint` come from a fixed plugin map keyed by sign-in provider id. `hostStep` comes from the state in [After the sign-in](#after-the-sign-in-the-old-profile-still-goes-first). No profile id, token or email comes from the auth store.

| id | `label` | `login` | `hostHint` |
|---|---|---|---|
| `openai` | `ChatGPT` | `{ kind: "chat", command: "/login codex" }` | none |
| `claude-cli` | `Claude` | none | `claude auth login` |
| `anthropic` | `Claude` | none | `openclaw models auth login --provider anthropic` |
| any other id | none | none | none |

For every id, `hostStep` is `"old-profile-first"` in the host-step case and absent otherwise.

- The id is the one auth-health v1 resolves from the chain's model ref ([auth-health.md](auth-health.md#which-providers-count)). A ref whose provider resolves to `openai` (e.g. `openai/gpt-6.1-sol`) gets the `openai` row; a ref that resolves to another id, such as an unaliased `openai-pool`, gets the "any other id" row. A test pins both.
- **Change detection and dismiss.** For `auth-login` sessions the plugin's "did the set change" comparison covers the full projected entry (`id`, `status`, `label`, `login`, `hostHint`, `hostStep`), so entering or leaving the host-step case is sent. Sessions without `auth-login` keep today's `id` + `status` comparison and cadence. The app keys its dismiss on the same full entries, so a new state, such as entering the host-step case, shows the banner again within the 24 hours.
- `claude-cli` runs the Claude CLI with the CLI's own sign-in, so the CLI's login is its fix. `anthropic` is OpenClaw's own Anthropic profile.
- The app never suggests or accepts a setup-token, a long-lived credential the owner would paste through the app. Only `openclaw models auth login --provider anthropic` advises choosing an API key. `claude auth login` is the Claude CLI sign-in for Max-plan users and carries no advice to switch to API billing.
- A session without `auth-login` gets exactly today's bytes: `{ providers: [{ id, status: "expired" }] }`, sorted, capped at 8. A golden test pins those bytes.
- `status` stays `"expired"` for every detection reason below, because older clients drop any other value. The reason is not on the wire.
- Clients ignore unknown fields and an unknown `login.kind` or `hostStep`, and show today's banner for such an entry.

### Sign-in card data on the reply

During a sign-in turn, for peers that list `auth-login`, the plugin parses the device-code note and adds an optional field to that `reply`:

```text
signIn: { url: string, code: string, expiresIn: number }
```

- `url` must be `https` with host exactly `auth.openai.com`. `code` must match `^[A-Z0-9][A-Z0-9-]{3,15}$`. `expiresIn` is the whole seconds left until the card expires, using the shorter of the stated lifetime and five minutes from when the plugin received the note. OpenClaw 2026.11.10's watchdog can abort a pending turn after 3 × 120 s at default settings, while a 15-minute code is still valid. The app saves its own receipt time with the item and counts down from it, so host and device clocks are never compared. If validation fails or no whole seconds remain, the plugin sends no `signIn`.
- The stated minutes are rounded, so the card can outlive OpenAI's expiry by up to a minute; the page then rejects the code.
- The reply `text` is unchanged, so older peers still read it.
- The parse runs only inside a sign-in turn, and only on the note titled "OpenAI Codex device code". It is pinned to 2026.11.10's wording by a fixture test, and it fails closed.
- The plugin never logs the code or the URL. A test captures the plugin log through a sign-in turn and asserts neither appears.

### One heading, not two

During a sign-in turn, every peer receives the first heading as text with the URL. The plugin drops the presentation and skips the duplicate heading. The displayed heading says "Tap Cancel or send /stop." both live and in history. The app shows the card in place of the note's text bubble. Outside a sign-in turn nothing changes; a golden test pins non-sign-in `presentation` bytes.

### Banner detection (change to auth-health v1)

Each check classifies the profiles of every provider in the configured model chain that has no configured API key:

- **refresh failed** (`refresh_failed`, a failed fence): counts at once, as in v1.
- **stuck refresh** (`expired`, a pending fence): counts only when two consecutive checks both saw it, with at least 60 s between their completion times. Consecutive means two successive successful checks; a failed or timed-out check neither counts nor resets. The watcher keeps the first-seen completion time per provider in memory and drops it when a check no longer sees the state.
- **no credential** (`missing_credential`): counts at once, only when no profile of the provider is usable, and only for providers of the primary or a fallback model, never for one outside those (a utility-only provider included). That chain position is the owner's decision (2026-11-30). OpenClaw reports it for a profile with no access and no refresh material, for example after `openclaw models auth logout`.

One rule: a provider is in the banner set when a stuck or failed profile exists for it and either no profile is usable, or a usable sibling exists but the stuck or failed one remains (the host-step case, which ends as [After the sign-in](#after-the-sign-in-the-old-profile-still-goes-first) says). No credential needs no usable profile, as above.

A profile is usable when eligibility says eligible, or its reason is one the plugin does not recognise (fail open, as in v1). `expired` no longer counts as usable. A provider with no profiles stays out of scope (a later `missing` status). This reverses auth-health's "a pending fence is not expired" rule for the long-lived case only, and its Known limit on usable siblings. The spike recreated the reported end state; it did not run auth-health's Detection check (a refresh hard timeout on an isolated profile).

60 s, not more than the 120 s refresh timeout, so a stuck fence shows within about a minute; a healthy refresh slower than 60 s may raise a false banner ([Risks](#risks-and-mitigations)).

### After the sign-in: the old profile still goes first

In the spike, with a stuck profile and a new usable profile for `openai`, a ChatGPT turn still refreshed the stuck profile, hit OpenClaw's 120 s refresh timeout (`OAUTH_REFRESH_CALL_TIMEOUT_MS`) and failed over to the next model without trying the new profile, though `models.authStatus` listed the new one first. The owner's host showed the old profile still first on 2026-11-30 after a real sign-in, as reported by the maintainers: the new profile is `openai:<email>`, and the old `openai:token-sharing:…` one is still tried first.

Putting the new profile first with `models.authOrderSet`, or removing the stuck one with `models.authLogout {profileIds}`, made the next turn use the new profile at once. Both are `operator.admin` Gateway methods. `runtime.gateway.request` is open only to bundled or trusted official plugins, and a channel turn carries no operator scope. No chat command and no action of the agent's `gateway` tool (`src/agents/tools/gateway-tool.ts`) reaches `models.authOrderSet` or `models.authLogout`. The agent's `terminal` tool could run the host step's CLI command, and the owner could ask it to; phase 1 neither relies on nor suggests that, because it needs a working model, which is what is broken. So in phase 1 the plugin changes no profile.

What the plugin does instead:

- **No false "fixed".** A provider in the host-step case stays in the set until no stuck or failed profile is left for it, or a model call for it completes outside the Host sign-in conversation (whose session alone uses the new profile) after the stuck state was first seen. The plugin learns of calls through the `model_call_ended` hook: its metadata asks for no conversation access (`MODEL_HOOK_METADATA` in `src/plugins/hook-model.types.ts`), and its payload carries `provider`, `sessionKey` and `outcome` (`PluginHookModelCallBaseEvent` and `PluginHookModelCallEndedEvent` in `src/plugins/hook-types.ts`). The plugin maps `provider` to the sign-in id the same way as the chain. If an untrusted plugin cannot register the hook, or it does not fire for the harness that runs the model, this clear path is gone: only "stuck profile gone" clears, and the host-step text tells the owner what to remove.
- **Say what is left.** For `auth-login` peers, an entry in the host-step case carries `hostStep: "old-profile-first"`. The banner and the Settings row then say: "Signed in. One step left on the host: in OpenClaw's Models page, remove the old ChatGPT sign-in or move the new one first." Without a usable profile, the entry is the usual Sign in entry.

### Re-check after a sign-in turn

When a sign-in turn ends, the plugin asks the auth-health watcher for one check, off the turn path, under the timer's single-flight guard and deadline. If a check is running, the request runs as one trailing check after it; further requests fold into that one. This check counts as the second stuck-refresh observation only if it completes at least 60 s after the first.

### App

- **Banner:** for an entry with `login.kind == "chat"`, the sign-in banner shows **Sign in** next to that provider, labelled with `label`. Entries with `hostHint` show the hint line with Copy instead of the `openclaw models auth login` line. An entry with `hostStep` shows the host-step text instead of Sign in. Other entries are unchanged. Dismiss lasts 24 hours as today, keyed on the full entries ([`auth_health` additions](#auth_health-additions-only-for-peers-that-list-auth-login)).
- **Settings › Host:** a "Model sign-in" section lists the current banner set with the same Sign in, hint or host step per provider, or "No sign-in problems found." when the set is empty. The section only appears when the host's `peer_info` lists `auth-health`.
- **Sign in:**
  - The Host sign-in conversation id is a UUIDv5 from a fixed namespace UUID (a constant in the client) and the paired host's static public key, `QrPayload.macPubkey` (`pairing.pairing.macPubkey` in `apps/ios/Sources/Client/AppModel.swift`), written as a lowercase UUID to fit the wire's id pattern. Nothing is stored: every device paired with that host computes the same id.
  - The app opens that conversation and sends `login.command` as a normal message first. On the first `reply` for that conversation, so the host has its session entry, it sends `conv_patch {title: "Host sign-in"}`, only when the conversation has no title. A `conv_update {deleted: true}` is never a trigger. If the patch fails, the conversation keeps its generated title.
  - If the owner deleted the conversation, the next Sign in recreates it under the same id.
  - The button is disabled while the host is offline, and while a card in that conversation is *waiting* on this device.
- **Sign-in card:** a reply with `signIn` renders as the card: title "Sign in to ChatGPT", the code in large monospaced text with its own Copy button, a main button **Copy code and open**, "Expires in M:SS", the line "Approve only if you started this sign-in, on your own account.", and **Cancel**. The main button puts the code on the system clipboard and opens `url` in the system browser; the card then says "Code copied, paste it". States:
  - *waiting*: the countdown runs from the saved receipt time plus `expiresIn`, also after a relaunch while the store kept the live item. An item rebuilt from history has no `signIn` and shows text only.
  - *expired*: the countdown reached zero. Greyed, "Code expired. Try again." with **Sign in again**. If the card has not ended, Sign in again sends `/stop` first, then `login.command`.
  - *ended*: on the device that tapped Cancel, at once, from local state: greyed, "Sign-in cancelled.". On every device, a later reply or history item in that conversation without `signIn` ends the card: the `/stop` reply, OpenClaw's completion or failure line. Those devices show "Sign-in ended.". The app matches no OpenClaw wording.

  The card lives only on the live item and holds no state beyond the message, apart from the "copied" hint and the local cancel. When the app returns to the foreground while a card is *waiting*, it catches up that conversation with the existing `AppModel.open(_:)` history request, so a completion that came in the background ends the card. All copy is in the String Catalog.
- **History:** a merge that aligns ids keeps `signIn` and its receipt time on the live item, as the store already keeps fields a history item lacks. Per message:
  - `/login codex`: as today.
  - "Provider sign-in" summary: in history only.
  - Heading: its URL redacted.
  - Device-code note: the card if ids align, else its redacted text and no card.
  - Completion, failure or abort line: as the transcript holds it.
  - The plugin's own answers and the undispatched `/login`: no transcript entry; they vanish from history.
- **Code in the chat text:** on a device that received the reply live, the text stays selectable.
- **No previews of the Host sign-in conversation:** no in-app pill or Mac local notification (the `.reply` case in `AppModel`); the Spotlight indexer skips it (`SpotlightIndexer.sync`, `apps/ios/Sources/YorozuIOS/YorozuIntents.swift`), and the widget preview skips it (`WidgetSnapshot.init`, `apps/ios/Sources/Client/WidgetPublisher.swift`).
- No token, profile id, account label or email exists in the app.

### The user approves on OpenAI's page

Yorozu copies the code and opens OpenAI's page in one tap. The user pastes the code and approves on OpenAI's own page, signed in to their own account. Yorozu never automates that step: no scripted browser, no form submission, no stored OpenAI session.

OpenAI's device flow offers no link with the code in it (spike): the `deviceauth/usercode` response has no `verification_uri_complete`, and `https://auth.openai.com/codex/device?user_code=…` drops the parameter on its first redirect. The page fills every box from a pasted code. If OpenAI adds a prefilled link, the main button opens it, with no wire change beyond `url`.

### Privacy and push

On the wire: provider ids, the fixed labels, commands, hints and `hostStep`, and during a sign-in the sign-in code and verification URL. Never: access or refresh tokens, profile ids, emails, account labels or API keys ([ADR 0021](../adr/0021-privacy-in-logs-diagnostics-and-previews.md)). A plugin test seeds a store with known secret values, profile ids and an email, and asserts that no payload byte contains them.

The code is held in: the live delivery; the plugin's memory for up to five minutes (the `sign-in` record holds no code and lasts 15 minutes); each receiving device's message store; and, after Copy, the system clipboard, which Universal Clipboard can carry to the owner's other Apple devices. It is not in history: that rests on OpenClaw's transcript redaction, which verify-yorozu checks. It is not in any push: for a sign-in turn, `conversation.ts` skips its `notifyReply` call, so the relay gets no `notify` or sealed preview; the "already running" answer sends none either (tested).

## Testing decisions

- **Seams, highest first:**
  1. The plugin's hub and auth-health public functions under `node --test`, with injected sources and fixtures. Prior art: the existing auth-health and `direct_hints` gating tests.
  2. The Swift client model: `YorozuWire` decoding and `AppModel`/banner state tests. Prior art: `SignInBannerTests`, `ModelHarness`.
  3. verify-yorozu on the isolated profile and simulator for the user path.
- **Plugin tests:**
  - `auth-login` gating per OpenClaw's owner rule (the cases above);
  - golden `auth_health` bytes without `auth-login`; extras with it; the provider map per id; `openai/gpt-6.1-sol` resolves to `openai`, an unaliased `openai-pool/…` to the "any other id" row;
  - change detection: for an `auth-login` session, a change of `hostStep` alone (Sign in → host step → cleared) sends a new `auth_health`; for an older session it sends nothing and its bytes and cadence are unchanged;
  - stuck refresh enters only on the second successful check completing at least 60 s after the first; a failed check between them neither counts nor resets;
  - refresh failed enters at once; no credential enters at once for a primary or fallback provider with no usable profile, never for one outside them;
  - an idle grant with lapsed access and refresh material (`reasonCode: "ok"`) never enters (fixture);
  - host-step case: a stuck profile plus a usable sibling stays in the set, with `hostStep` for `auth-login` peers and plain `expired` for others; a `completed` `model_call_ended` for that provider outside the Host sign-in conversation clears it; one inside it, or an `error`, does not; removing the stuck profile clears it;
  - the stuck-profile probe with fake tokens: a pending-fence `openai:token-sharing:*` profile plus a fake usable `openai:*` profile keeps the banner with the host step, and no token, profile id or email is in any payload;
  - re-check after a sign-in turn, also when it throws; one trailing check while a check runs;
  - `signIn` parsed from the 2026.11.10 fixture; omitted for older peers, on a parse failure, for a URL off `https://auth.openai.com`, and at `expiresIn` 0;
  - heading sent once in a sign-in turn; non-sign-in `presentation` bytes unchanged (golden);
  - matching: `/login codex`, `  /LOGIN codex`, `/login@bot codex` match; `/loginx`, `/stop` do not;
  - a second `/login` from another session, or a new session after a relaunch, during a running sign-in is not dispatched and gets the same `signIn` and the "already running" text (text only without `auth-login`); after the dispatch promise settles, `/login` dispatches again;
  - two back-to-back `/login` messages from two devices: exactly one is dispatched;
  - `/login` while another turn runs in that conversation is not dispatched and gets the "Another reply is running" text;
  - restart mid-login: a new generation reads the `sign-in` record and coalesces with the text-only "Send /stop … or wait M min" answer; `/stop` always drops it, as does expiry;
  - a sign-in turn that fails for a temporary reason is not parked for retry; after a restart sweep or an outbox resend, a dispatched or plugin-answered `/login` is not dispatched again (ledger `settled`);
  - no `notify` for a sign-in turn or the "already running" answer; the log never holds the code or URL; no secret, profile id or email bytes in any payload.
- **Swift tests:**
  - old and new `auth_health` and `reply` payloads decode, ignoring unknown fields and kinds;
  - Sign in only for `login.kind == "chat"` with `auth-login`; the `claude-cli` and `anthropic` hints; the host-step text on banner and Settings row;
  - a dismissed `{openai, expired}` banner shows again when the same entry arrives with `hostStep`;
  - card states waiting, expired, ended (local tap, a later reply or history item without `signIn`); countdown anchored to the saved receipt time, also after a relaunch;
  - Sign in again on an expired, not ended card sends `/stop` first; a foreground return with a waiting card requests that conversation's history;
  - the Host sign-in id is equal for the same `macPubkey` and differs for another host;
  - `login.command` goes before any `conv_patch`, which follows the first `reply`, never `conv_update {deleted: true}`;
  - no pill, Mac notification, Spotlight entry or widget preview for that conversation; `signIn` survives a history merge that aligns ids.
- **verify-yorozu (isolated profile and simulator only):** a synthetic broken OpenAI profile in the isolated chain → banner with Sign in → tap → card within 30 s (5 s was one spike run) → Copy code and open (clipboard holds the code, the page opens, "Code copied, paste it") → relaunch the app and tap Sign in again → the same card with "already running" (two-device coalescing is covered by plugin tests) → Cancel → card ended, `/stop` answered → the conversation's history holds only placeholders. Then without the owner sender: no Sign in button, and typed `/login codex` gets OpenClaw's refusal. Screenshots go in the run's evidence folder, out of commits; their codes are the isolated profile's and cancelled by the end.
- **Merge gate:** the isolated proof up to the code being issued, plus the stuck-profile probe test. A real completed login does not gate the merge (there is no test account); a real login on the beta is a post-merge release check owned by the maintainers.
- **Acceptance commands:**
  - Plugin: `node --test 'plugins/openclaw-yorozu/test/*.test.ts'` from the repo root, and the typecheck in [the plugin README](../../plugins/openclaw-yorozu/README.md#typecheck).
  - Wire: `swift test --package-path packages/YorozuWire`.
  - iOS: `tuist generate --no-open --path apps/ios`, then `env -u SDKROOT xcodebuild test -workspace apps/ios/Yorozu.xcworkspace -scheme YorozuTests` (as in `checks.yml`).
  - Windows: the existing windows-core / conformance job, green without code changes (Goal 13).
  - Compile checks as in [release.md](../release.md#compile-checks); `help-mcp generate --check`; CI green on the PR.

## Docs to update at implementation

- `docs/designs/auth-health.md`: mark as changed by this design, with a link: Goal 8; the two Non-goals on `missing` and pending fences; the usable list and Known limit in "Which providers count"; the Detection bullet on the timeout check; the Risks "The November timeout…" and "False banner"; the pending-fence test; the Alternatives on `missing` and pending fences; change detection and dismiss keyed on the full entry for `auth-login` sessions.
- `docs/ios-relay-contract.md`: the Kinds rows for `reply` (`signIn`?) and `auth_health` (`label`?, `login`?, `hostHint`?, `hostStep`?, and the full-entry change detection and dismiss for `auth-login`); the `peer_info` capability table (`auth-login`); the Sign-in health bullet (detection, host-step case, re-check); the retry and ledger bullets (sign-in turns never parked or re-dispatched); the Cards section (heading dedupe); a short section for sign-in turns (match, running-sign-in answer, no push).
- `docs/openclaw-channel.md`: the Replies line (`/login` block replies through `deliver`); the `resolveAuthProfileEligibility` SDK row (`refresh_failed`, `expired`, `missing_credential`); the `model_call_ended` hook (no conversation access, its payload); the `/login` transcript redaction; the owner-matching rule.
- `plugins/openclaw-yorozu/README.md`: `authhealth.ts` (detection, host-step case, re-check) and `conversation.ts` (sign-in turns, the `sign-in` keyed record, dedupe, `signIn`, no push, no retry).
- `docs/adr/0002-capabilities-and-feature-flags.md`: add `auth-login`.
- `docs/adr/0021-privacy-in-logs-diagnostics-and-previews.md`: the sign-in code on the wire and in plugin memory only, never logged or stored, and kept out of push, Spotlight, the widget and the pill.
- `OWNER_DECISIONS.md`: the Settings line ("these are the only admin calls Yorozu makes") gains the chat login; the sign-in banner line gains Sign in for ChatGPT; new dated lines for Yorozu as owner, ChatGPT only in phase 1, the Host sign-in conversation, no setup-token, and no credential for primary and fallback providers only.
- `docs/history/decisions-log.md`: a 2026-11-30 entry for the same decisions.
- `docs/status.md`: the `commands.ownerAllowFrom` row ("Pending … Not set") becomes set on 2026-11-30; known limits for the channel restart when `commands` changes, for a login that leaves a stuck or failed profile in place (always so for `token-sharing`, and older clients' `openclaw models auth login` line does not fix it either), and for a no-credential banner on a fallback signed out on purpose.
- `docs/setup.md`: the owner-only tools section says the entry also enables in-app sign-in and restarts every channel account once.
- `apps/mcp/src/content.json`: regenerate with `help-mcp generate` after the doc edits.

## Alternatives considered

- **Owner rights only for `/login`.** OpenClaw's owner check is per sender, not per command, so this is impossible without a core change.
- **A separate sender id only for the Host sign-in conversation.** It would keep owner-only tools out of ordinary chats, but needs a second sender identity and allowlist entry per host. Possible later; for phase 1 the owner chose owner rights for Yorozu chats ([ADR 0037](../adr/0037-yorozu-chats-as-openclaw-owner.md)).
- **Plugin maps `/login cancel` to an abort.** An untrusted plugin has no abort API, and rewriting the text into `/stop` would fake a core command. `/stop` is the supported path.
- **Login in the current chat.** It would block that chat for up to 15 minutes. Rejected for the dedicated conversation.
- **Host sign-in conversation id stored per device, or advertised by the plugin.** Per device, each device creates its own conversation; advertised, it needs a new field for an id the client can derive. Rejected for the derived id.
- **The app alone decides "a sign-in is running".** Another device or a relaunch would start a second login that waits 15 minutes behind the first. Rejected.
- **In-app Claude sign-in.** OpenClaw 2026.11.10 has no Claude chat login, so it would need a setup-token pasted through the app, a long-lived credential on the wire and in the app. Rejected; ChatGPT only in phase 1 (the owner's decision, 2026-11-30).
- **A trusted plugin driving `models.authLogin` and `wizard.*`.** Covers every provider, but widens the plugin's authority to every Gateway RPC. Not planned; phase 2 calls only `models.authOrderSet`.
- **PKCE browser callback, or pasting the callback URL back.** The callback lands on the host's localhost, which the phone cannot reach; paste-back means copying a long URL between apps.
- **The app parses the device-code text.** It would put OpenClaw's wording into every client.
- **New wire statuses (`stuck`, `missing`).** Older clients would drop them and show nothing.
- **Stuck refresh by fence age, or by a failed turn.** The pending fence has no reliable start time; waiting for a failure warns too late.
- **The plugin demotes or removes the stuck profile itself.** `models.authOrderSet` and `models.authLogout` are `operator.admin` methods closed to untrusted plugins. Writing the auth store directly would bypass the Gateway's publication of auth changes and let a chat plugin delete credentials. Rejected for phase 1; see [phase 2](#phase-2-not-in-this-change).
- **Hiding the Host sign-in conversation.** Needs a client-only flag and hides history. Kept visible.

## Risks and mitigations

- **Account substitution.** Whoever approves the code within 15 minutes binds the host to their ChatGPT account; later prompts go there, so the code is handled like a one-time password. Mitigation: the card's "Approve only if…" line; the code is kept out of history, push and previews. Accepted by the owner, 2026-11-30.
- **Owner-only tools in every Yorozu chat.** Every Yorozu turn gets OpenClaw's owner-only agent tools (`GATEWAY_OWNER_ONLY_CORE_TOOLS` in `src/security/dangerous-tools.ts`, among them `gateway`, `plugins`, `sessions`, `terminal`, `computer` and `nodes`) and owner-only commands (`ownerOnly: true` in `src/auto-reply/reply/commands-*.ts`, such as `/debug` and `/mcp`). A successful prompt injection in content the agent reads in any chat can drive these tools. Mitigation: the owner's choice ([ADR 0037](../adr/0037-yorozu-chats-as-openclaw-owner.md)); removing the entry turns this off on the next channel start.
- **A lost paired device has owner authority.** It can start `/login` and run owner-only commands. Mitigation: unpair it from the host, the same as for any paired device today ([ADR 0037](../adr/0037-yorozu-chats-as-openclaw-owner.md)).
- **A new sign-in does not replace the stuck profile.** Other sessions keep waiting 120 s on it. Mitigation: the banner stays and names the host step; [phase 2](#phase-2-not-in-this-change) removes the step.
- **State lost on restart.** The stuck first-seen time and the "cleared by a completed call" marker stay in memory. After a restart the 60 s spacing starts again, and a cleared host-step provider may show the banner again until the next completed call. Accepted.
- **Stale sign-in record after a restart.** If the turn ended while the channel restarted, the record outlives it, and Sign in gets "A sign-in is already running. Send /stop to cancel it, or wait M min." with no card for up to 15 minutes. Mitigation: `/stop` in the Host sign-in conversation always clears the record; the text names it.
- **The `model_call_ended` clear may not exist.** If the hook cannot be registered or does not fire, a host-step banner clears only when the stuck profile is gone. Mitigation: the host-step text says exactly what to remove.
- **Older clients preview the code.** Older Apple builds, the Windows app and the browser client get the note's text with the code and may index or preview it. Mitigation: no push carries it; single use, 15 minutes. Accepted.
- **False no-credential banner** for a fallback signed out on purpose. Mitigation: dismiss it or drop that fallback; `status.md` records it.
- **False stuck-refresh banner** from a healthy refresh slower than 60 s. Mitigation: two successful checks at least 60 s apart (tested); the banner clears on the next check, and the owner can dismiss it.
- **OpenClaw changes the device-code wording, the redaction or the queueing.** The parse fails closed to plain text, pinned by a fixture; verify-yorozu checks the redaction; `/stop` still works.
- **Channel restart when `commands` changes.** Adding the entry, which enables this feature, triggers it once. `status.md` and `setup.md` document it.
- **Code in a screenshot, the clipboard or a message store.** Single use and short-lived; never logged by the plugin (tested); evidence stays out of commits.
- **Mixed fleets break an older client.** Mitigation: capability gating, golden bytes and tolerant decoding tests.

## Phase 2 (not in this change)

A trusted plugin mode calls `models.authOrderSet` right after a successful sign-in, so the new profile goes first and the host step disappears. It needs the owner's approval to change how the plugin is installed: trusted, not an untrusted `--link` install, which widens the plugin's authority to Gateway RPCs. So it is not part of phase 1.

## Further notes

- `assumed (reversible)`: the Host sign-in conversation is visible in the list.
- `assumed (reversible)`: Settings › Host lists only the current banner set, not every provider in the chain.
- Owner decisions this design rests on, all 2026-11-30: Yorozu chats as owner ([ADR 0037](../adr/0037-yorozu-chats-as-openclaw-owner.md)), ChatGPT only in phase 1, the dedicated Host sign-in conversation, and no credential for primary and fallback providers only. The implementation change records them in `OWNER_DECISIONS.md` and `docs/history/decisions-log.md`.
