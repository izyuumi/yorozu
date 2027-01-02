# Changelog

## 0.20.0

### Features

- **plugin:** agent tool offers a remote session in the current conversation (#1147)
- **ios:** use tabs on iPhone Duo when open (#1146)
- **mac:** show downloads and automations in split panes (#1145)
- **mac:** minimal Mail-style chat sidebar (#1143)
- **mac:** bundle remote-control host in-process in Yorozu.app (#1142)
- **mac:** install Sparkle updates when the agent is idle (#1133)
- **plugin:** rolling attachment budget for earlier turns (#1130)
- drag agent files out and add a Downloads page (#1131)
- add thread sections and device attribution (#1129)
- on-demand Mac remote screen and input session (#1120) (#1122)

### Fixes

- **release:** retry Mac DMG creation after hdiutil failures (#1144)
- stabilize typing indicator across plugin and Swift client (#1141)

## 0.19.0

### Features

- **ios:** open agent videos after download (#1118)

### Fixes

- **ios:** ignore late stall progress from the previous turn (#1058)

## 0.18.1

### Fixes

- **ios:** reveal cached chats before history catch-up (#1010)

## 0.18.0

### Features

- **plugin:** journal conversation generations and enable client-initiated erase (#947)
- **plugin:** native queue and steer input modes (v1) (#866)
- **plugin:** update the host plugin when the app reconnects needing a newer one (#833)
- **plugin:** publish the host plugin as an installable package (#834)
- **ios:** hide tool-call rows and keep typing up for the running turn (#910)
- keep unsent composer text on the device per conversation (#814)
- encrypt push previews with a key sent over a pq1 session (#810)
- **wire:** Swift clients use the hybrid post-quantum handshake (#809)
- **sync:** Windows and browser clients use the hybrid post-quantum handshake (#808)
- **plugin:** answer the hybrid X25519 + ML-KEM-768 handshake (#807)

### Fixes

- **ios:** recover skipped history after reconnect (#1004)
- **ios:** keep active typing on replayed replies (#1003)
- fence Live Activity token replay by generation (#996)
- deliver queued Live Activity endings to the original token (#995)
- retain replaced Live Activity endings for reconnect (#994)
- discover Yorozu hosts over IPv6 Bonjour (#993)
- **ios:** focus composer when attached to a window (#990)
- **ios:** preserve line breaks in chat bubbles (#986)
- **verify:** handle interrupts until up output drains (#970)
- **verify:** roll back ownership if draft cleanup fails (#969)
- **plugin:** bound history reads and sequence session announcements (#964)
- **history:** keep card-only reply text when cards are unavailable (#963)
- **sync:** recover missed replies on reconnect (#959)
- **plugin:** deferred messages no longer end the live run's typing, activity or ledger state (#837)
- **ios:** put the Automations sidebar toggle on the same side as in chat (#819)
- **plugin:** anchor message-tool replies of a steered turn at their own tool result (#821)
- **ios:** drive the typing indicator from host frames only (#916)
- **ios:** open a chat with no gap above the composer and no late jump (#815)
- **relay:** flush pending vitest console rpc before teardown (#813)
- **ci:** attest the Mac beta before attaching the Windows installer (#806)
- **relay:** close test websockets before vitest teardown (#800)

## 0.17.0

### Features

- **in-app-llm-login:** ChatGPT sign-in from the app (phase 1) (#797)
- **auth-health:** show a banner when a host sign-in is expired (#789)
- show failed-turn reasons and a Resend button (#788)
- **client:** polish pairing and chat across platforms (#776)
- **ui:** ship the reviewed Yorozu browser chat
- **client:** search words and phrases across conversations (#768)
- **plugin:** durable run ledger with boot ids and restart counts (sync-restart 01) (#751)

### Fixes

- **ios:** keep a split, history cursors, and IME composition intact (#738)
- **browser:** bump vite to 7.3.7 to clear the esbuild advisory (#777)
- **openclaw-yorozu:** persist message-tool and sendText replies for history (#798)
- **plugin:** restore automation-result media after history load (#796)
- **plugin:** restore leftover message-tool images after history load (#795)
- **ios:** show the Mac pairing QR by default (#779)

## 0.16.2

### Fixes

- **openclaw-yorozu:** refuse out-of-unit Live Activity timestamps (#746)
- **ios:** the notification service no longer writes the Live Activity (#745)
- **ios:** show a requested conversation even from Automations (#730)

## 0.16.1

### Fixes

- **ios:** let the composer caret follow again after a dictated insert that no longer fits (#734)
- **ios:** close the Open Beside picker when its conversation goes away (#733)
- **ios:** settle a host request only with its own answer (#735)
- **ios:** load the pairing like a normal launch when leaving a launch demo (#732)
- **ios:** never deliver a cancelled dictation and show the recording limit (#727)
- **plugin:** announce the relay allowlist after every pairing (#726)
- **plugin:** report a failure before the agent run to the app (#728)
- **ios:** record a relay outage by why the socket went offline, not whether the app is active (#725)

## 0.16.0

### Features

- **openclaw-yorozu:** durable host-owned Live Activity writer state (capability withheld) (#682)

## 0.15.0

### Features

- **ios:** make the Live Activity opt-in (#708)
- **ios:** render read-only GenUI cards (#714)
- **plugin:** send read-only GenUI cards to the Yorozu apps (#713)
- **ios:** focus the composer when starting a new conversation (#706)
- **ios:** archive-first trailing swipe and archived-only delete (#702)

### Fixes

- **plugin:** keep Yorozu card guidance after prompt-hook replacement (#718)
- **plugin:** give every agent harness the Yorozu card hints (#715)
- **plugin:** resolve the owner target for message-tool sends (#712)
- **ios:** keep a long chat on its newest message after Send and on open (#703)
- **ios:** surface and retry a failed paired=true save (#699)
- **plugin:** do not revoke a device when the allowlist cannot be read (#698)
- **ios:** drop pending share folders when the inbox is cleared (#697)
- **ios:** keep a stored pairing when connect cannot build a transport (#690)
- **ios:** settle a history request only for a matching message error (#695)
- **plugin:** treat non-integer everyMs cron intervals as Custom (#694)
- **ios:** clear the loading-older spinner when a history request errors (#687)
- **plugin:** name an out-of-range cron schedule by its expression (#685)
- **mcp:** answer 400 or 500 instead of crashing on a bad HTTP target (#684)

## 0.14.0

### Features

- **plugin:** sanitize OpenClaw message presentations into read-only blocks (#673)

### Fixes

- **wire:** ask the race again when the host returns on a relay leg (#679)
- **relay:** pin the Live Activity target at admission and pass the host timestamp through (#675)
- **wire:** hand a stalled direct grant on when the relay leg is gone (#678)
- **ios:** keep a stale background drain from suspending the app after a quick return (#677)
- **relay:** never evict a host-vouched device (#676)

## 0.13.0

### Features

- **wire:** fall back to the relay 3 s into a stalled direct handshake and remember the stall (#672)

### Fixes

- **ios:** write a Live Activity row's label in the same queued step as its job (#664) (#671)

## 0.12.0

### Features

- **ios:** one-line Live Activity rows with Review, finish times and a stale line (#660)
- **relay:** delete room data after 30 idle days; the room rebuilds itself without re-pairing (#656, #661)
- **web:** serve llms.txt and llm.txt (#654)
- **wire:** send the unversioned wire format to plugins that list unversioned-wire (#651)
- **plugin:** list unversioned-wire and test both frame formats (#532 wire step 1) (#650)
- pair with the Gateway on this Mac (#532) (#649)
- offline pairing over the direct path (#532 step 5) (#647)
- Local Network explainer, denied path, Connection row and hourly Bonjour tag (#532 step 4, PR B) (#645)
- direct path hints, candidate filtering, Bonjour and pre-warm (#532 step 4, PR A) (#644)
- direct listener and loopback transport behind the direct capability (#642)
- **ios:** show the demo in all nine languages (#641)
- **ios:** show automation schedules in the app's language (#640)
- **relay:** host push {device, token} for directly connected devices (#634)
- counts-only relay pushes for the Live Activity (#629)
- **ios:** one Live Activity for turns, voice and approvals (#624)
- resumable attachment uploads and downloads (capability resume) (#628)
- **web:** show a Yorozu chat on iPhone in the home hero (#627)
- **ios:** choose a voice input model and keep a voice dictionary (#622)
- **ios:** Talk and Ask launchers for the Lock Screen (#623)
- **ios:** widgets, controls and a device-local Live Activity (#621)
- **web:** simplify the home page and add a copyable AI agent setup prompt (#620)
- serve the help MCP server from the website at yorozu.yumi.to/mcp (#619)
- add a read-only help MCP server for AI agents (#617)
- show the mic in the send slot while the composer is empty (#613)

### Fixes

- **ci:** only queue Promote in release-mac when it will promote (#667)
- **plugin:** keep the plugin runtime scope on direct sockets (#662)
- **ios:** build the app as Yorozu.app, not YorozuIOS.app (#659)
- **app:** retry an attachment open once if the stored-names move removed the old file (#653)
- **app:** migrate pairing-v3 and the -v3 data folders with verified, crash-safe moves (#652)
- **ios:** clear the pairing code when pairing is cancelled (#648)
- label a wired LAN route "Direct (local network)" and skip loopback when the host is on another machine (#532) (#646)
- race the last winner first, give direct a head start only after it won, and re-race at once (#643)
- **relay:** host push refreshes the device's last-seen time (#639)
- **mac:** expose the composer as one Message field (#638)
- tolerate unknown types, fields and values in every reader (#636)
- **ios:** re-decode an LFM3-Audio window that stops before its end (#635)
- **ios:** cap seam de-duplication by the speech in the overlap (#633)
- **ios:** transcribe long LFM3-Audio clips in windows (#632)
- type the frame header bytes in decodeFrame (#630)
- **ios:** show the sidebar on a cold launch (#626)
- **ios:** keep only the Ask Lock Screen launcher, showing the Yorozu mark alone (#625)
- let the 128 MB attachment default apply (#618)
- **ios:** title in-app reply notices with the conversation's title (#616)
- keep the mic beside send while the composer has content (#615)
- **ios:** drop the chat-bubble icon from in-app reply notices (#614)
- use continuous rounded corners for in-app notices (#612)
- drop animations on keyboard and high-frequency actions (#609)

### Performance

- **ios:** keep the times swipe from rebuilding the whole chat (#637)

## 0.11.0

### Features

- **web:** auto-detect the visitor's language and translate the website into eight languages (#603)
- **web:** refresh the website for 0.10 with the current icon and app colors (#601)
- **ios:** script to create the App Store version, attach the build and submit for review (#600)
- **ios:** App Store listing in every app language (#598)

### Fixes

- **mac:** fit the add-device sheet without scrolling and enlarge the QR code on click (#605)
- **ios:** say plainly when the voice model asset pack isn't available yet (#604)
- **ios:** use よろず Yorozu as the Japanese App Store name; show App Store Connect errors (#602)

## 0.10.0

### Features

- **client:** focus the composer when opening a conversation on the Mac (#597)
- About settings with Copy Diagnostics (#595)
- attachments up to 128 MB by default (#583)

### Fixes

- **ci:** What to Test and beta description in every app language (#596)
- **ci:** wait until App Store Connect lists each iOS upload so the next can't reuse its build (#593)
- **ios:** show each feature tip once, at most one a day (#589)
- **ci:** restore one v&lt;version&gt;-beta release per version (#588)
- **client:** tool-call count uses plural variations instead of inflection (#587)
- **ci:** make promote.yml valid YAML (#586)
- **mac:** give reply text and composer SwiftUI accessibility labels (#585)
- **ci:** approve the release PR's checks instead of dispatching them (#582)
- **ci:** keep beta tags; number the next beta from them (#580)