# Send and get a reply

The user starts a chat, sends a message, sees it marked delivered, sees the agent typing, and gets the reply in the same conversation. The host runs the message exactly once.

Proof status: `send-new-chat`, `send-delivered`, `send-reply`, and `send-once` were proven on `2b662a2a9364b68e43438233992a71f9cd47e121` (2026-11-30, Asia/Tokyo).

## Sub-features

- `send-new-chat` sends the first message of a new conversation.
- `send-delivered` shows the delivered mark once the host has the message.
- `send-reply` shows the reply under the message.
- `send-once` runs the agent once per message (host side).

## How to get to it (user POV)

- Tap New chat (`chat.new` or `conversations.new`), type in the composer, tap Send.
- On a hardware keyboard, Return sends.

## Driving it with bin/drive

Preconditions:

- Paired (`bin/drive pair`).

- **Send.** Run `bin/drive send "verify ping 1"`. The message row appears with the delivered mark.
- **Reply.** `bin/drive send` waits for the reply row with the exact text `Yorozu verification reply.`.
- **Host side.** The gateway log has exactly one `run started <messageId>` for this message; the transcript has one user row with that `messageId`.
- **Return key.** Open a new chat, then run `bin/drive type composer.text $'verify ping 2\n'` in a shell that supports ANSI-C quoting. Wait for Delivered or Read and the same reply. Check the same host side effect for this second message.

## Gotchas

- The first message uses OpenClaw. The Hermes test stub requires a scripted request sequence and the plugin's `/backend hermes` opt-in requires an existing OpenClaw session. The isolated profile uses its own OpenAI-compatible loopback provider, `yorozu-fixed/reply`, with a fixture token and zero model fallbacks. It streams a fixed reply through the real OpenClaw conversation and transcript path.
- The stream pauses before sending text so the runner can capture the typing indicator. Keep the typing screenshot with the delivered and reply evidence.
