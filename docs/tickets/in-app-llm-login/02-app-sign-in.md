# 02: Wire and app: Sign in on the banner and in Settings › Host, Host sign-in conversation, sign-in card

- Blocked by: none
- Status: merged
- Executor: claude
- Shared: apps/ios/Resources/Localizable.xcstrings, packages/YorozuWire/Sources/YorozuWire/WireEvent.swift
- Check: `env -u SDKROOT swift test --package-path packages/YorozuWire --scratch-path .build/wire && tuist generate --no-open --path apps/ios && env -u SDKROOT xcodebuild test -workspace apps/ios/Yorozu.xcworkspace -scheme YorozuTests -destination 'platform=macOS' -derivedDataPath .build/xcode-tests -clonedSourcePackagesDirPath .build/xcode-packages -skipPackagePluginValidation -quiet CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=`

## What to build
Spec: `docs/designs/in-app-llm-login.md`, sections "Data flow", "Capability auth-login", "auth_health additions", "Sign-in card data on the reply", "Cancel sends /stop", "App", "Privacy", "Testing decisions" (Swift tests). `packages/YorozuWire` and `apps/ios` only. The client lists `auth-login`. Decode the optional `label`, `login {kind, command}`, `hostHint` on auth_health providers and the optional `signIn {url, code, expiresIn}` on `reply` (anchor expiresIn to receipt time), tolerantly (unknown fields and kinds ignored, old payloads still decode). Banner: Sign in for `login.kind == "chat"`, host hint line with Copy for `hostHint` (e.g. `claude auth login`, `openclaw models auth login --provider anthropic`; where that login offers a choice the copy points to an API key, never a setup-token). Settings › Host "Model sign-in" section. Sign in opens the Host sign-in conversation, whose id is a deterministic UUIDv5 per paired host (spec), sends `login.command` as a normal message, and only after the first `reply`/`conv_update` for it sends `conv_patch {title: "Host sign-in"}`; disabled while offline or while a waiting card exists there. Exclude the Host sign-in conversation from any Spotlight/Siri indexing (spec Risks). Card copy includes "Approve only if you started this sign-in, on your own account." Sign-in card states waiting / expired / cancelled; Cancel sends `/stop` in that conversation. The main button **Copy code and open** puts the code on the system clipboard and opens the URL in the system browser in one tap (iOS: UIPasteboard + openURL; Mac: NSPasteboard + openURL, through the app's existing platform seams), then the card shows "Code copied, paste it"; the code also has its own Copy. The device-code message's text stays selectable/copyable in the conversation (long-press or context-menu Copy, as other messages). See spec "The user approves on OpenAI's page": never automate OpenAI's page. All copy in the String Catalog (with Japanese and the app's other localizations as the catalog already does for the sign-in banner). Follow docs/ui-layout.md. No new `///` comments.

## Acceptance criteria
- [ ] YorozuWire decodes old and new `auth_health` and `reply` payloads; unknown fields/kinds ignored (red test first)
- [ ] Client capabilities include `auth-login`
- [ ] SignInBannerTests: Sign in visible only for `login.kind == "chat"` and only when the session lists `auth-login`; hostHint shows the hint line; old entries unchanged
- [ ] Sign in uses the same deterministic conversation id for a host on every call, sends exactly `login.command`, and patches the title only after the host answers (order test)
- [ ] Main action test: one tap writes exactly the code to the clipboard seam, opens exactly `signIn.url`, and shows "Code copied, paste it"
- [ ] The device-code message text can be copied from the conversation
- [ ] Card state tests: waiting (countdown), expired (after expiresAt), cancelled (after Cancel sends `/stop`)
- [ ] Settings › Host section lists the set or "No sign-in problems found.", only with auth-health
- [ ] An entry with `hostStep: "old-profile-first"` shows "Signed in. One step left on the host: …" on the banner and the card, with no Sign in button
- [ ] iOS generic and macOS compile checks pass (release.md compile checks)
