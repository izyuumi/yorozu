# 03: Docs: wire contract, owner decisions, status, setup, auth-health pointer

- Blocked by: none
- Status: merged
- Executor: claude
- Shared: docs/ios-relay-contract.md, apps/mcp/src/content.json
- Check: `pnpm --filter @yorozu/help-mcp check`

## What to build
Spec: `docs/designs/in-app-llm-login.md` (its "Docs to update at implementation" list is the checklist) and ADR 0037. Update `docs/ios-relay-contract.md` (capability `auth-login`, the optional auth_health fields, the optional `reply.signIn`, gating paragraph, terms), `docs/openclaw-channel.md` (chat `/login` facts: owner gate, block replies, queueing behind a running login, `/stop` fast abort, commands reload restarts channel accounts), `docs/setup.md` (the `commands.ownerAllowFrom` entry and what it enables), `docs/status.md` (feature row and known limits: card live-only, ChatGPT only), `OWNER_DECISIONS.md` and `docs/history/decisions-log.md` (2026-11-30: Yorozu chats as owner sender, the owner's decision; ChatGPT only; dedicated Host sign-in conversation), `docs/designs/auth-health.md` (dated notes on every passage the spec's list names), ADR 0002 "Where in the code" if it lists capabilities. Then regenerate `apps/mcp/src/content.json` with the help-mcp generator so its check passes (the orchestrator runs the generator if the sandbox cannot). Public repo: say "the owner", no names, emails or personal paths. Docs only.

## Acceptance criteria
- [ ] Contract doc describes `auth-login`, the new optional fields, and that old peers get unchanged bytes
- [ ] OWNER_DECISIONS.md and decisions-log carry the 2026-11-30 decisions
- [ ] status.md lists the feature and its known limits
- [ ] `pnpm --filter @yorozu/help-mcp check` passes after regeneration
