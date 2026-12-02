# 04: verify-yorozu: sign-in recipe and drive helpers

- Blocked by: none
- Status: merged
- Executor: codex-sol-medium
- Shared: .claude/skills/verify-yorozu/bin/verify.ts
- Check: `node --check .claude/skills/verify-yorozu/bin/verify.ts && node scripts/comments.mjs check --base origin/main`

## What to build
Spec: `docs/designs/in-app-llm-login.md`, "Testing decisions" (verify-yorozu). Add feature id `sign-in` and a recipe `features/sign-in.md` (follow the existing feature files and features/README.md). Add drive actions that touch only the isolated profile: `owner on|off` (set or clear `yorozu:owner` in the isolated profile's `commands.ownerAllowFrom`, keeping one non-Yorozu placeholder entry like a real host, by editing the isolated config file and waiting for the gateway log's hot-reload line), and `auth broken-openai|clear` (add `openai/<model>` after the fixed reply in the isolated chain's fallbacks and write a synthetic OpenAI OAuth profile in the isolated auth store as a failed refresh fence, via the official plugin-sdk writer; `clear` removes both). Refuse to run unless the state dir is `~/.openclaw-yorozu-verify`. Never touch `~/.openclaw`, port 8652, or the production relay. Recipe steps: auth broken-openai, owner on, wait for banner Sign in, tap it, wait for the sign-in card (code and URL) within 30 s, screenshot, tap Copy code and open, check the simulator clipboard (`xcrun simctl pbpaste`) equals the card's code without printing it (compare, print match/mismatch), screenshot the opened page and the card's "Code copied, paste it", relaunch the app, tap Sign in again and screenshot the same card with "already running", tap Cancel, screenshot the ended card; owner off, relaunch, banner without Sign in, type `/login codex` in a chat, OpenClaw's refusal; auth clear. No new `///` comments in bin files (repo bans comments there).

## Acceptance criteria
- [ ] `sign-in` is an accepted feature id and `features/sign-in.md` documents the recipe
- [ ] `drive owner on|off` and `drive auth broken-openai|clear` exist and refuse any non-isolated state dir
- [ ] A `drive clipboard-matches <accessibility id>` (or equivalent) compares the simulator clipboard with the code element and prints only match or mismatch
- [ ] `node --check` and `comments.mjs check` pass
