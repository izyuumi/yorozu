# 0037. Yorozu chats act as an OpenClaw owner

- Status: Accepted
- Date: 2026-11-30

## Context

OpenClaw core's `/login` chat command runs a provider sign-in from a private chat, but only for a sender listed in `commands.ownerAllowFrom` (or a session with admin scope). The Yorozu plugin is an untrusted `--link` install and cannot call the Gateway's login RPCs. Every Yorozu chat reaches OpenClaw as the sender `yorozu:owner`. The owner wanted to fix a broken ChatGPT sign-in from the app, away from the Gateway machine.

## Decision

- The owner's host lists `yorozu:owner` in `commands.ownerAllowFrom` (the owner chose this on 2026-11-30). [setup.md](../setup.md) documents the key.
- The plugin advertises the `auth-login` capability only when that entry is present, so a host without it shows no Sign in button and `/login` gets OpenClaw's refusal.
- Chat login is the only owner action the app starts. Cancelling uses OpenClaw's `/stop`.

## Consequences

- Yorozu turns also get OpenClaw's owner-only agent tools and commands, so content the agent reads in any chat can try to drive them (prompt injection). Accepted by the owner with this decision; OpenClaw's own tool approvals still apply.
- Every paired device, a lost one included, has owner authority: it can start `/login` and run owner-only commands. The fix is the same as for any paired device today: unpair it from the host. Accepted by the owner with this decision.
- Whoever approves a sign-in code on OpenAI's page binds the host to their own account. The app asks the owner to approve only a sign-in they started, on their own account, and keeps the code out of history and previews ([design](../designs/in-app-llm-login.md#risks-and-mitigations)). Accepted by the owner with this decision.
- The change hot-reloads without a Gateway restart, but restarts every channel account once.
- Removing the entry turns the feature off on the next channel start. No app change is needed.

## Where in the code

- Plugin: the `auth-login` capability check next to the `auth-health` one.
- Client: the Sign in button and the Host sign-in conversation.
