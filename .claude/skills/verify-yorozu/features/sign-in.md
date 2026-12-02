# ChatGPT sign-in

A broken ChatGPT sign-in shows a banner. With OpenClaw owner authority, Sign in opens the Host sign-in conversation and shows a device code. The owner can copy it and open OpenAI's page, recover the active code after relaunch, or cancel it. Without owner authority the banner has no Sign in action, and OpenClaw refuses a typed login command.

## Sub-features

- Sign in from the banner and receive a code within 30 seconds.
- Copy the code and open the browser in one tap.
- Recover the same code after relaunch, then cancel and confirm history redaction.
- Show the banner without Sign in and confirm OpenClaw refuses the typed command.

## How to get to it (user POV)

Tap **Sign in** on the sign-in banner, then **Copy code and open** in Host sign-in. Return to Yorozu, relaunch it, and use the banner again. Tap **Cancel** on the active card.

## Driving it with bin/drive

Start paired with the session ready, the conversation list visible, and OpenClaw 2026.11.10. Run from `.claude/skills/verify-yorozu` after `bin/doctor` passes. Export `YOROZU_VERIFY_FEATURE=sign-in` so all actions record evidence together.

1. Run `bin/drive auth broken-openai`, then `bin/drive owner on`. Check the gateway evidence for the config hot reload.
2. Run `bin/drive wait "Sign in to ChatGPT" 90`, `bin/drive tap "Sign in to ChatGPT"`, then `bin/drive wait "Copy code and open" 30`. The banner button's visible title is Sign in, but its accessibility label is "Sign in to ChatGPT" and it has no identifier. Check the screenshot for the card and its code. The code text has no accessibility identifier in this build, so compare the clipboard with `xcrun simctl pbpaste <udid>` against the code label in the action's `ui.json`, without printing either.
3. If the "React to a reply" tip covers the card, close it with `bin/drive tap xmark.circle.fill`. Run `bin/drive tap "Copy code and open"` and `bin/drive screenshot sign-in-page`. Check the browser for the OpenAI verification URL or its sign-in redirect. Return with `bin/drive foreground`, then compare the clipboard as in step 2 and require a match. Run `bin/drive wait "Code copied, paste it"` for the screenshot of the copy confirmation.
4. Run `bin/drive relaunch`. While a code is waiting, the banner's Sign in is disabled, so open the conversation with `bin/drive tap "Host sign-in"` and `bin/drive wait "Copy code and open" 30`. Confirm that the card shows the original code (compare the code labels in the two `ui.json` files). If the card is below the fold, run `bin/drive tap arrow.down` before tapping inside it.
5. Within about 5 minutes of the code being issued (OpenClaw 2026.11.10 ends a login turn that shows no progress for that long, with “This turn was interrupted because it stopped making progress.”), run `bin/drive tap "Cancel"`, then `bin/drive wait "Sign-in cancelled."`. Confirm OpenClaw answered `/stop` (“Agent was aborted.”) in the chat. Inspect the Host sign-in conversation in the run's `transcript.json`: require `[login URL redacted]` and `[login code redacted]` in the login replies and check that the displayed URL and code are absent from that history.
6. Run `bin/drive owner off` and `bin/drive relaunch`. Wait for the sign-in banner (for example, `bin/drive wait "Dismiss for 24 hours" 90`), then run `bin/drive absent "Sign in to ChatGPT"`. Verify the banner in the screenshot. Open a new chat with `bin/drive tap conversations.new`, enter `bin/drive type composer.text '/login codex'`, then `bin/drive tap composer.send`. Confirm the reply refuses the sign-in: the plugin answers “Only an OpenClaw owner can sign in here. Ask the owner to connect this provider or grant you owner access.” Check the screenshot and chat or transcript evidence.
7. Run `bin/drive auth clear` to remove the failed profile and fallback. Use `bin/down` for the run's normal cleanup.

## Gotchas

- The fixed reply stays primary. The failed refresh fence supplies the banner without a real OAuth credential. The login command does request a real short-lived device code from OpenAI. Stop at the browser screenshot and cancel in Yorozu.
- After owner changes, the channel reconnects. Wait for the banner before checking its buttons. A fresh OpenClaw snapshot can take up to the auth-health polling interval.
- Keep screenshots and accessibility evidence in the private run directory. If a step fails after a code is issued, send `/stop` in Host sign-in before turning owner mode off, then clear the fixture and clean up the run.
