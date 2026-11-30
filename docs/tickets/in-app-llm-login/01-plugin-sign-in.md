# 01: Plugin: auth-login capability, sign-in card data, one heading, banner detection fix, re-check after a sign-in turn

- Blocked by: none
- Status: merged
- Executor: codex-sol-xhigh
- Shared: plugins/openclaw-yorozu/src/authhealth.ts, plugins/openclaw-yorozu/src/hub.ts, plugins/openclaw-yorozu/src/conversation.ts
- Check: `node --test 'plugins/openclaw-yorozu/test/*.test.ts' && ~/openclaw/node_modules/.bin/tsc -p plugins/openclaw-yorozu && node scripts/comments.mjs check --base origin/main`

## What to build
Spec: `docs/designs/in-app-llm-login.md`, sections "Data flow", "After the sign-in: the old profile still goes first", "Capability auth-login", "auth_health additions", "Sign-in card data on the reply", "One heading, not two", "Banner detection", "Re-check after a sign-in turn", "Privacy", "Testing decisions" (plugin tests). Plugin only (`plugins/openclaw-yorozu/**`). No app, wire package, relay or docs changes. No child processes, no Gateway RPCs, no new SDK imports beyond what auth-health already uses. The device-code fixture text must match OpenClaw 2026.11.10 exactly: title line `OpenAI Codex device code`, blank line, `Open this URL in your LOCAL browser and enter the code below.`, `URL: <https://auth.openai.com/codex/device>`, `Code: ABCD-12345`, `Code expires in 15 minutes. Never share it.`; the heading reply is text `Sign in with OpenAI. Return here after approving access. Send /login cancel to cancel.\nhttps://auth.openai.com/codex/device` with a presentation `{blocks:[{type:"text",text:<heading>},{type:"buttons",buttons:[{label:"Sign in with OpenAI",action:{type:"url",url}}]}]}` and `presentationTextMode:"fallback"`.

## Acceptance criteria
- [ ] `auth-login` is listed only when auth-health is listed and `commands.ownerAllowFrom` contains `yorozu:owner`; absent otherwise (red test first)
- [ ] Golden test: `auth_health` bytes for a peer without `auth-login` are exactly today's `{providers:[{id,status:"expired"}]}` (sorted, max 8)
- [ ] Peers with `auth-login` get `label`/`login`/`hostHint` from the fixed map (openai → ChatGPT + `/login codex`; claude-cli → Claude + hostHint `claude auth login`; anthropic → Claude + hostHint `openclaw models auth login --provider anthropic`; others none. No copy anywhere suggests a setup-token)
- [ ] Stuck refresh (`expired`) enters the banner set only on a second successful check at least 60 s after the first; a single check never; it leaves when a check no longer sees it
- [ ] refresh_failed and missing_credential (no usable sibling, no API key) enter at once; a usable sibling or API key keeps the provider out; unknown reasons stay usable
- [ ] After a sign-in turn ends (including when dispatch throws) one immediate check runs, single-flight with the timer, dropped if a check is running; an immediate stuck-refresh sighting under 60 s does not count as the second check
- [ ] In a sign-in turn, for `auth-login` peers, the device-code reply carries `signIn {url, code, expiresIn}`; omitted for other peers, outside sign-in turns, and on any parse failure (non-https URL, host not `auth.openai.com`, bad code); reply text unchanged
- [ ] In a sign-in turn the heading is sent once (text with URL), for every peer; golden test: presentation bytes of non-sign-in replies unchanged
- [ ] A `sign-in` keyed-store record (start time + 15-min expiry, never the code or URL) marks a running sign-in and survives a channel restart; sign-in turns are never parked for retry (test)
- [ ] A second `/login` in a conversation with a running sign-in is not dispatched; the plugin answers with the remembered signIn (auth-login peers) and the "already running" text
- [ ] Sign-in turn replies get no push preview (spec Risks); the plugin never logs the code or URL (test)
- [ ] Re-check: at most one trailing check, never dropped
- [ ] After the sign-in: a stuck/failed profile plus a usable sibling keeps the provider in the set (`hostStep: "old-profile-first"` for auth-login peers, plain `expired` otherwise) until `model_call_ended` outcome `completed` for that provider outside a sign-in conversation, or the stuck profile is gone (spec "After the sign-in")
- [ ] Automated repro of the stuck-profile probe (spec "After the sign-in"): a store with a pending-fence `openai:token-sharing:*` profile plus a fake-token usable `openai:*` profile, evaluated through OpenClaw's real eligibility function where the test environment has it (as the existing auth-health tests do) or the same fixtures otherwise: banner stays, `hostStep` set; no fake token, profile id or email in any payload
- [ ] The second `/login` coalesce, push suppression and hook registration need no new authority (no runtime.gateway.request, no store writes)
- [ ] No payload byte contains seeded tokens, profile ids or email
- [ ] Typecheck and `comments.mjs check` pass; no new `///` comments
