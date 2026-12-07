# Auth health: the sign-in banner

- Status: reviewed (EGM, three rounds; remaining findings fixed or contested by Coder after the cap; no fourth review). Reports: `.egm/20261129-130522/`, `.egm/20261129-132036/`, `.egm/20261129-133807/`.
- Brief: Coder handoff, 2026-11-29
- Changed by: [in-app sign-in](in-app-llm-login.md) (2026-11-30): detection, change detection and dismiss. The passages it changes carry dated notes.

## Terms

- **Official:** an OpenClaw plugin-sdk entry point that is in the package `exports` and is not on OpenClaw's private local-only list.
- **auth-health:** the additive capability a session lists when it can show host sign-in health.
- **auth_health:** the plugin-to-app event that carries the current expired providers, or an empty list when none remain.
- **sign-in banner:** the in-app banner that names those providers and the login command.
- **status banner:** the existing top bar for a relay outage, an offline Gateway, or a stalled turn.
- **banner set:** the expired-provider set the plugin computes, which `auth_health` carries, compared as the exact set of `id` + `status` pairs.
- **snapshot:** a read-only copy of the agent's auth-profile store, discarded after one check.
- **projection:** the local reduction of that snapshot to the banner set.
- **fence:** a marker OpenClaw writes into the auth store when a refresh starts (pending) or fails (failed). A pending fence is a refresh in progress, not a reason to sign in again.
- **The Yorozu agent:** the OpenClaw agent id in `channels.yorozu.agent` (default `main`), the same one Automations (the Crons tab in the app) uses.
- **Gateway:** the OpenClaw Gateway process that loads the Yorozu plugin.
- **Gateway machine:** the computer that runs the Gateway, where the owner pastes the login command.
- **Host:** in owner-facing copy, the same meaning as Settings › Host: the Gateway and this plugin as the app presents them.

## Context

Yorozu is an OpenClaw chat channel: a TypeScript plugin inside the owner's Gateway talks over an end-to-end-encrypted relay to one SwiftUI app for iPhone, iPad and Mac. The plugin is an untrusted `--link` install, so it cannot call Gateway RPCs ([openclaw-channel.md](../openclaw-channel.md#trust-level)). Sign-in health is read through official plugin-sdk entry points, then reduced to a small event that only sessions listing **auth-health** receive.

### Data flow

1. At channel start the plugin imports the official read-only loader. If that import fails, or the Gateway's OpenClaw version (`runtime.version`, already sent as `peer_info.hostVersion`) is below 2026.11.10 (the version whose loader was verified as read-only), it does not list **auth-health**.
2. On each check it reloads a snapshot for the Yorozu agent's store (that agent may inherit profiles from the default store), projects the banner set, discards the snapshot, and sends **auth_health** only after the first successful check and only when the set changes relative to the last successfully sent set (which starts as "not yet sent", so the first successful check always sends, including `{ providers: [] }`).
3. The app evaluates the visibility rule and draws the sign-in banner under the status banner when both apply. The client keeps no health state, so the banner hides on reconnect until the next `auth_health`.

## Problem

When a model sign-in expires, the app says nothing. In the observed case that prompted this work (a saved login whose OAuth refresh hit a hard timeout), each affected turn ran for about two minutes before failing over, and conversation titles failed for the same reason, from 26 November to 28 November 2026.

v1 covers only sign-ins that official eligibility already records as "only a fresh sign-in recovers". That observed timeout is in scope only if an isolated-profile reproduction confirms the snapshot then shows that result (see Detection).

## Solution

While the banner set is non-empty, the app shows a sign-in banner at the top of the chat view and the conversation list. For one provider the String Catalog string is: "The host can't sign in to \<id\>. Some replies or titles may be slow or fail." For several, one string names them all (for example "The host can't sign in to openai and anthropic. Some replies or titles may be slow or fail."). Each provider still has its own `openclaw models auth login --provider <id>` line and Copy button, which copies exactly that command. The banner clears on the first successful check after recovery; checks run every 60 seconds. The owner can dismiss it with an X until 24 hours pass or the banner set changes, whichever comes first.

A banner is visible where replies fail, without blocking the chat, which is why it was chosen over a sheet, an alert, or a Settings-only notice ([OWNER_DECISIONS.md](../../OWNER_DECISIONS.md#client-ux), [decisions log](../history/decisions-log.md#2026-11-29--sign-in-banner-when-a-host-model-login-is-expired)).

This uses the additive capability **auth-health** and the event **auth_health**.

## Goals (user stories)

1. As the owner, I want a banner at the top of the chat and the conversation list when a provider's sign-in has expired, so that I know why replies are slow or failing.
2. As the owner, I want the banner to name the provider and show the exact login command with a Copy button, so that I can paste it into a terminal on the Gateway machine without looking anything up.
3. As the owner with several expired providers, I want one banner listing each, with a Copy button per provider, so that the top of the chat does not fill up with bars.
4. As the owner, I want the banner to clear on the first successful check after recovery, so that it does not keep warning after a fix.
5. As the owner, I want to dismiss the banner with an X, so that it stops taking space for 24 hours on that device.
6. As the owner who dismissed the banner, I want it back before the 24 hours are up when the banner set changes, so that I do not miss a new problem.
7. As the owner on iPhone, iPad and Mac, I want the banner on every device that supports it, for as long as the condition is reported, unless dismissed on that device.
8. As the owner, I want no banner for a sign-in that is merely `expiring`, for a refresh still in progress, or for a provider outside the configured model chain, so that the banner only appears when a sign-in already needs a new login. *(2026-11-30: changed by [in-app sign-in](in-app-llm-login.md): a refresh still pending after two successful checks 60 s apart now counts ([Banner detection](in-app-llm-login.md#banner-detection-change-to-auth-health-v1)).)*
9. As the owner on an older app or the Windows app, I want nothing to change, so that a newer plugin does not break it.
10. As the owner on a new app talking to an older plugin, I want no banner and today's behaviour, so that the app does not guess.
11. As the owner, I want no profile label, email, token or expiry detail to leave the plugin, so that the event adds no personal fields.
12. As the owner, I want checks never to stall turns, so that the banner does not slow replies.

## Non-goals

- Running `openclaw models auth login`, changing credentials, refreshing tokens, or any sign-in flow in the app.
- `missing` and `expiring` banners; providers outside the configured model chain; treating a pending fence as expired. *(2026-11-30: changed by [in-app sign-in](in-app-llm-login.md): `missing_credential` for a primary or fallback provider, and a pending fence seen on two successful checks 60 s apart, now count; `expiring` and a provider with no profiles still do not.)*
- Push or local notifications for sign-in health.
- The relay, re-pairing, clock changes, or changing how the Gateway is started.
- The Windows app and the in-browser client.
- A shared failed-turn classifier. Revoked logins that still look valid belong to the failed-turn-messages brief. Never-signed-in providers belong to a later `missing` status. *(2026-11-30: a profile with no credential now counts for primary and fallback providers ([in-app sign-in](in-app-llm-login.md)); a provider with no profiles still waits for `missing`.)*

## Implementation decisions

### Capability and event

**Capability `auth-health`** ([ADR 0002](../adr/0002-capabilities-and-feature-flags.md)). Additive, in `peer_info.capabilities` on both sides. The plugin lists it when the official loader import succeeds at channel start *and* `hostVersion` is at least 2026.11.10. It does not withdraw the capability later. The client (iPhone, iPad, Mac) lists it. The Windows app does not list it and is unchanged. `protocolMin`/`protocolMax` stay as they are. The new event names this capability in the code that defines it ([versioning rules](../../OWNER_DECISIONS.md#versioning-rules)).

**Event `auth_health`**, plugin → client, only to a session whose client listed `auth-health`, immediately after that client's `peer_info` when a successful check has already finished in this process, and again only when the banner set changes, the same pattern as `direct_hints` (plugin-to-client addresses for the local path, sent only to sessions that listed the `direct` capability). If a session opens before the first successful check, the plugin sends nothing yet, then sends once the check finishes. *(2026-11-30: for a session listing `auth-login`, a change is any change of the full projected entries, extras included ([in-app sign-in](in-app-llm-login.md)); other sessions keep this rule.)* A failed first check is the same: nothing sent yet, retried on the timer. Payload (from prototype: a type sketched before the build):

```text
{ providers: [{ id: string, status: "expired" }] }
```

- An empty `providers` array is the cleared state.
- Providers are sorted stably by `id`. The plugin sends the first 8 after that sort. The client also keeps at most the first 8 valid entries.
- v1 sends only `id` and `status: "expired"`. Each `id` must match `^[a-z0-9][a-z0-9._-]{0,63}$`. Clients drop entries with an unknown `status` or an `id` that fails the pattern, ignore unknown fields, and apply the rest. The event as a whole is not discarded because one value is unrecognised. Later additive fields and a later `missing` status are ignored by today's clients (tolerant readers). Profile labels, emails, display names, tokens, expiry timestamps and usage never appear without a new privacy decision ([ADR 0021](../adr/0021-privacy-in-logs-diagnostics-and-previews.md)).

### Which providers count

The configured model chain is the Yorozu agent's primary, failover, and utility (`utilityModel`) models, re-read on every check. Each model ref is parsed, then mapped to the sign-in provider id that `openclaw models auth login --provider <id>` expects, using official SDK helpers and the plugin's config/alias parameters. Without alias parameters, a ref such as `openai-pool/gpt-6-sol` maps to `openai-pool`; with the running plugin's aliases it maps to the login id OpenClaw itself would print.

A provider is in the banner set only when **none of its profiles is usable** and official eligibility for that provider is the result that means **only a fresh sign-in recovers** (in practice a failed fence). That is the only source of "expired". The plugin does not read raw fences to rebuild OpenClaw's rules.

- Usable: official eligibility says the profile can still be used, including an OAuth grant that still has refresh material and is not a *failed* fence, even if the access timestamp has lapsed; a *pending* fence (a refresh in progress); `expiring`; a configured environment or config API key; and any unrecognised status or reason. *(2026-11-30: changed by [in-app sign-in](in-app-llm-login.md): `expired` (a pending fence) no longer counts as usable; it counts as stuck once two successful checks 60 s apart saw it.)*
- Expired (v1): only that official "fresh sign-in required" result. Computed from the snapshot only; the plugin never refreshes a token.

`id` on the wire is that sign-in provider id, shown verbatim and used in the copyable command.

Known limit: a failed preferred profile with another usable profile or key for the same provider shows no banner, even if some turns are slower. *(2026-11-30: reversed by [in-app sign-in](in-app-llm-login.md): a stuck or failed profile beside a usable sibling now keeps the provider in the set (the host-step case).)*

### Detection

`cron-store-runtime` is exported but private-local-only, so it is not official; this feature does not use it.

Spike outcomes (2026-11-29, OpenClaw 2026.11.10), without inspecting stored profile contents or calling the Gateway:

- The unexported health-summary helper is not a stable import.
- Official entry points do import: a read-only auth-store loader, model-ref parsing, provider-id alias mapping, and environment/config API-key checks, from public plugin-sdk subpaths. Exact symbols go in the SDK-subpaths table of [openclaw-channel.md](../openclaw-channel.md#sdk-subpaths-used) at implementation.
- The loader is asynchronous and, on 2026.11.10, forced read-only with no refresh calls in its module. Do not call refresh or save helpers from the same modules. One spike run against a throwaway agent directory took about 3.3 s wall-clock and still inherited the default store; contents were not inspected. Implementation must resolve `channels.yorozu.agent` the same way Automations does, and must never log profiles.
- OpenClaw source and tests indicate that a refresh claim writes a pending fence and a failed settlement writes a failed fence; this is not yet confirmed against a real timeout. **Check:** reproduce a refresh hard timeout against an isolated profile and read the resulting official eligibility. The observed November case is in scope only if that check shows "only a fresh sign-in recovers". If it leaves only a pending fence or no trace, pause or re-scope. Do not classify error text, and do not treat a pending fence as expired. A debounce on pending fences is deferred unless that check shows a long-lived pending fence is the only trace. *(2026-11-30: the [in-app sign-in](in-app-llm-login.md) spike recreated the live end state, a long-lived pending fence, but did not run this timeout check; the stuck-refresh rule replaces the deferral.)*
- `openclaw models auth login --provider <id>` exists in OpenClaw v2026.9.8, the plugin's minimum peer version when this was checked (the minimum is now 2026.10.5). Implementation must confirm, without starting a login, that the mapped id for the real model chain is one that command accepts (for example by the CLI's provider list or help). If it does not, pause or re-scope; do not add fallback mapping.

The plugin uses those official loaders and a local projection. The projection is the only source of the banner set.

Call rules: never write the store, never refresh or login, never spawn a CLI, never call Gateway RPCs. Resolve `channels.yorozu.agent` the same way Automations does. Reload a fresh snapshot on each check; discard it after the projection. Log loader or projection failures as a fixed string or error class only. After N consecutive failures (N = 3), log one additional fixed string so the break is visible on the Gateway machine; do not change the wire or the UI in v1. The official loader returns the full auth-profile store, including credential material, for the duration of one check. No official eligibility-only entry point that avoids loading secrets was found. `allowKeychainPrompt: false` avoids prompts; it may still read stored items silently. That in-memory exposure (and the possibility of it appearing in a crash dump) is an accepted risk, recorded in [ADR 0021](../adr/0021-privacy-in-logs-diagnostics-and-previews.md).

If the official import fails at channel start, or the Gateway version is below 2026.11.10, the plugin does not list `auth-health` and sends nothing. If a later check fails, it keeps the last successfully computed banner set, sends no spurious empty state, and retries on the next timer.

### When the plugin checks

Check at channel start and every 60 seconds only, one check at a time, with a running guard and an unref'd interval. On stop, set a stopped flag, clear the timer, and ignore any late result; do not await the in-flight check (channel start must stop soon after abort). Give each check a deadline by racing it with an unref'd timer, as `resolveMagicDNS` does in the direct-hints watcher, and treat a timeout as a failed check.

**Implementation gate:** during one check, record event-loop delay (for example `perf_hooks.monitorEventLoopDelay`) and whether any child process starts. Budget: 50 ms of blocking and no child process. If a check goes over, first try a longer interval; re-scope after that. The 3.3 s figure is one spike run's wall-clock time against a throwaway directory, not a measurement of synchronous blocking.

### Visibility rule

On the device, the sign-in banner is visible when the banner set is non-empty and there is no stored dismiss for this exact set whose `until` is still in the future. *(2026-11-30: with `auth-login` the dismiss is keyed on the full entries, so a new state of the same provider shows again ([in-app sign-in](in-app-llm-login.md)).)*

- Pressing X stores one `{set, until: now + 24 hours}` and replaces any previous dismiss.
- An empty set hides the banner but does not delete the dismiss. If the same set returns within 24 hours, it stays dismissed. A different non-empty set (including A → B, or A → empty → B) shows, so a new problem is not missed.
- A → B → A within 24 hours: B shows; when A returns it is a different set from B, so A shows again unless the owner dismissed B and A happens to equal that stored set (it does not).
- Evaluate the rule on each `auth_health` and whenever the app becomes active.
- Persist only that dismiss, not the last health state. It survives a relaunch. Clear it on unpair only.
- With no session, or when no `auth_health` has arrived in this connection, the banner is hidden. The client listing `auth-health` is defensive only; a plugin that does not list it never sends the event.

### UI

A second top bar, below the status banner when both apply, at the top of the chat view and the conversation list. Pull the existing `StatusBannerBar` chrome and `StatusBanner.announce` out into a shared modifier. Long ids truncate; the full command is still copied and available to assistive technologies. Layout follows [ui-layout.md](../ui-layout.md). String Catalog for all owner-facing text. One SwiftUI app covers iPhone, iPad and Mac.

## Testing decisions

- **Seams, highest first.**
  1. Plugin: the event send to sessions, with the official loader and the model-chain read behind an injected seam (test doubles), so CI needs neither a live OpenClaw auth store nor credentials.
  2. iOS: the sign-in banner's behaviour driven by `peer_info` and `auth_health` events into the app model.
- **Test assertions.** External behaviour only.
  - Plugin:
    - an expired provider produces one `auth_health` to a capable session at session open after the first successful check, and one more on change;
    - the first successful check, including an empty set, is always sent;
    - no event when the set has not changed;
    - recovery produces the cleared state;
    - a session without the capability gets nothing;
    - the plugin does not list `auth-health` when the import fails or `hostVersion` is below 2026.11.10;
    - a session that opens and then sees a failed first check receives nothing until a later successful check;
    - a later failed check does not send an empty state;
    - the serialised payload carries only `id` and `status` (no profile label or email, checked on the bytes);
    - a pending fence from a normal refresh produces no provider in the set; *(2026-11-30: now: until a second successful check at least 60 s later still sees it, per [in-app sign-in](in-app-llm-login.md).)*
    - a provider outside the chain, a still-refreshable grant, `expiring`, or an unrecognised reason never appears;
    - a provider with a usable environment or config API key, or at least one usable profile, is omitted;
    - a model ref whose prefix aliases to a different login id uses that login id;
    - the plugin never sends a status other than `expired`;
    - ids that fail the pattern are dropped;
    - more than 8 providers is cut to the first 8 after sorting by `id`;
    - a hung loader does not block abort, and does not block later checks forever;
    - a check that exceeds its deadline is treated as a failed check.
  - iOS:
    - the sign-in banner appears with the provider and the command;
    - several providers share one sentence and each has its own Copy;
    - Copy copies the command exactly;
    - X hides it for 24 hours (injected clock);
    - expired → dismiss → empty → same set → still hidden (including across a relaunch);
    - a different set shows;
    - the cleared state removes the banner but does not cancel a dismiss for the previous set;
    - with an older plugin (capability absent) there is no banner and behaviour is as today;
    - an event that mixes a known entry with an unknown `status` still shows the known entry;
    - an id that fails the pattern is not shown and is not copied;
    - after reconnect, the banner is hidden until the next `auth_health`.
  - Windows: the conformance host and the current Windows app pass unchanged.
- **Prior art.** `plugins/openclaw-yorozu/test/hints.test.ts` (send right after `peer_info` and on change only to sessions that listed `direct`); the existing status banner tests; Windows envelope tests that unknown kinds decode as unknown; the presentation golden tests proving old sessions receive byte-for-byte unchanged events when a new capability is absent.
- **Acceptance commands.**
  - Plugin: `node --test 'plugins/openclaw-yorozu/test/*.test.ts'` from the repo root (or `node --test test/*.test.ts` from the plugin folder).
  - Wire: `swift test --package-path packages/YorozuWire`.
  - iOS: `tuist generate --no-open --path apps/ios`, then `env -u SDKROOT xcodebuild test -workspace apps/ios/Yorozu.xcworkspace -scheme YorozuTests` (as in `checks.yml`).
  - iOS compile checks as in [release.md](../release.md#compile-checks): iOS generic and macOS, `CODE_SIGNING_ALLOWED=NO`.
  - Windows: the existing windows-core / conformance job, green without code changes.

**Test gate.** This work follows the `xcodebuild test` job in `checks.yml`.

## Docs to update at implementation

- `docs/ios-relay-contract.md`: Kinds table, `peer_info` capabilities, API map constants, the gating paragraph, and the terms above.
- `docs/openclaw-channel.md`: official SDK subpaths and exact symbols used, and that this path is official, unlike `cron-store-runtime`.
- `docs/adr/0002-capabilities-and-feature-flags.md` and `docs/adr/0021-privacy-in-logs-diagnostics-and-previews.md`: already patched in this change; "Where in the code" lists can be completed with the new symbols.
- `OWNER_DECISIONS.md` and `docs/history/decisions-log.md`: the 2026-11-29 banner choice, already added.
- `docs/status.md`: keep the known-limits row for a missing loader.

## Alternatives considered

- **A sheet, an alert, or a Settings-only notice.** A banner stays visible where replies fail, without blocking the chat.
- **Fold it into the existing status banner.** That banner has no Copy or dismiss and covers short outages; a sign-in problem can last for the observed two-day stretch and needs a command, so it gets its own bar below.
- **`models.authStatus` over the Gateway.** A linked plugin may not call Gateway RPCs, and the result carries personal fields.
- **Spawning `openclaw models auth …` as a CLI.** Would run against the live Gateway, and the JSON includes emails and labels.
- **A private import of the unexported health-summary helper.** Not exported; the compiled file name is hashed and unstable.
- **An official already-redacted health helper from OpenClaw.** The real long-term mitigation for in-memory credential exposure; waiting on OpenClaw, against a local projection that works now. Not required for v1.
- **Including `missing` in v1.** Could keep a banner up for a failover or utility provider the owner left signed out on purpose. Deferred; tolerant readers allow adding it later. *(2026-11-30: partly taken by [in-app sign-in](in-app-llm-login.md): no credential counts for primary and fallback providers only.)*
- **Treating a pending fence as expired, or debouncing it.** Causes false banners during a healthy refresh. Deferred unless the isolated timeout reproduction shows a long-lived pending fence is the only trace. *(2026-11-30: taken by [in-app sign-in](in-app-llm-login.md) with a 60 s, two-check debounce.)*
- **Checking after every failed turn.** Saves at most 60 seconds (the accepted delay for keeping checks off the turn path). Dropped.
- **A worker thread, an mtime guard, or a timer only while a session is open.** Extra machinery, incomplete coverage, or start/stop races. Rejected for v1.
- **A dismiss kept only in memory.** It would come back on every relaunch. Dismiss is persisted per device on purpose.
- **A dismiss shared across devices.** Needs a new message kind. Not for v1.
- **Including `expiring`.** Would warn while the sign-in still works.

## Risks

- **Loader missing or changing** on an OpenClaw older than 2026.11.10, or a packaged build that omits the official loader. Mitigation: do not list `auth-health` in those cases, so clients show nothing rather than a wrong state. Recorded in [status.md](../status.md).
- **The November timeout may not show "fresh sign-in required".** Mitigation: isolated-profile reproduction before treating that case as in scope; if it fails, pause or re-scope; do not classify error text or banner on pending fences. *(2026-11-30: [in-app sign-in](in-app-llm-login.md) shows a banner for a pending fence only after two successful checks 60 s apart.)*
- **Privacy leak** through the payload, a log, a snapshot held too long, in-memory credentials, or a crash dump. Mitigation: strip to id and status before any send or log; drop the snapshot after the projection; a plugin test checks the payload bytes; the wider exposure is accepted in [ADR 0021](../adr/0021-privacy-in-logs-diagnostics-and-previews.md). Long-term mitigation: an official redacted helper.
- **False banner** for a still-refreshable grant, a pending refresh, an environment-only key, or an unrecognised reason. Mitigation: those cases count as usable; a pending-fence test is required. *(2026-11-30: a pending fence is no longer usable; [in-app sign-in](in-app-llm-login.md) requires two successful checks 60 s apart and accepts a false banner for a healthy refresh slower than 60 s.)*
- **Wrong login id** for a custom model-provider prefix. Mitigation: map through official alias helpers with the plugin's config; confirm the mapped id is accepted by the login command without starting a login; if it is not, pause or re-scope.
- **Unsafe ids in a pasted command.** Mitigation: strict id pattern on both sides; at most the first 8 entries after sort; tests for each rule.
- **Event-loop stall from checks.** Mitigation: no check on the turn path; one at a time; a deadline; stop does not await; the implementation gate (50 ms blocking, no child process). The 3.3 s wall-clock figure is not evidence of blocking time.
- **Stale banner or missed expiry after repeated check failures.** Mitigation: log a fixed string after 3 consecutive failures; no wire change in v1.
- **Event churn** from a flapping provider. Mitigation: send only when the banner set changes; a dismiss for set A survives a temporary clear and still hides A if it returns within 24 hours.
- **Mixed fleets fail open or break old apps.** Mitigation: capability gating plus the golden and conformance tests.
