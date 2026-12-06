# Desktop voice input (Tauri macOS beta and Windows)

- Tier: spec
- Status: draft, not approved. Admission criteria (`docs/designs/README.md`) as of 2026-12-06: owner approval not recorded (the voice input proposal in `OWNER_DECISIONS.md` is still "Proposed, awaiting the owner"); Goldfish (EGM) review not recorded. Both must be recorded on this line before the spec merges; until then nothing here is binding and PRs 24–26 do not start.
- Plan: section J, PR 23 (defines the architecture and exact split for PRs 24–26)
- Sources read: `apps/ios/Sources/YorozuIOS/{VoiceInput,VoiceModel,VoiceRecorder,VoiceSetup,VoiceSettings,Transcriber,Chat,Settings}.swift`, `apps/ios/Sources/Client/SupportDirectory.swift`, `packages/YorozuVoice/`, `packages/Llama/Package.swift`, `apps/windows/`, `OWNER_DECISIONS.md`, `docs/status.md`, `docs/adr/0021`, `0023`, `0024`, `0025`, `0027`, `0028`

## Terms

- **Owner:** the person who uses Yorozu.
- **Desktop client:** the Tauri 2 application in `apps/windows/` (Rust core `apps/windows/core`, Tauri shell `apps/windows/app/src-tauri`, React UI `apps/windows/app/src`), shipping as `to.yumi.yorozu.desktop` on macOS (parallel beta) and `to.yumi.yorozu.windows` on Windows.
- **SwiftUI Mac app:** the existing multiplatform SwiftUI client (`apps/ios/`, bundle id `to.yumi.yorozu`), untouched by this work.
- **Sidecar (`yorozu-voice`):** a signed Swift helper executable bundled inside `Yorozu.app/Contents/MacOS/yorozu-voice`, launched lazily by the Rust shell over `stdin`/`stdout`.
- **`SpeechBackend`:** the Rust trait in `apps/windows/app/src-tauri/src/voice/` that abstracts engine discovery, model management, prewarm, and transcription across macOS (`MacSidecarBackend`), Windows Phase 1 (`UnsupportedBackend`), and Windows Phase 2 (`WhisperCppBackend`).
- **Voice catalog:** the pinned engine and file manifest in `packages/YorozuVoice/Sources/VoiceText/VoiceCatalog.swift` (Hugging Face repository, commit revision, relative path, exact byte length, and SHA-256).
- **TCC:** macOS Transparency, Consent, and Control, which gates microphone access and displays `NSMicrophoneUsageDescription`.

## Problem

The SwiftUI Mac app supports opt-in, on-device voice dictation backed by Apple Speech (`SpeechAnalyzer`), WhisperKit (Whisper Large v3 Turbo and Whisper Small on Core ML), FluidAudio (Nemotron 3.5 ASR Streaming 0.6B on Core ML), and LFM3-Audio-2B (`llama.cpp`), together with resumable hash-verified model downloads, a per-device vocabulary dictionary, live waveform recording in the composer, and background "Transcribing…" bubbles (`docs/status.md`, ADR 0023, ADR 0024).

The Tauri desktop client (`apps/windows/`) has no voice input. Its Rust shell cannot call `SpeechAnalyzer`, WhisperKit, or FluidAudio directly because all three are Swift-only libraries built on Swift concurrency (`async`/`await`, `actor`s) and Apple frameworks with no Objective-C runtime surface for `SpeechAnalyzer`. At the same time, the desktop client must stay strictly isolated from the SwiftUI Mac app's data, keep its webview locked down (`apps/windows/app/src-tauri/tests/lockdown.rs`), pass Developer ID signing and notarization on macOS, avoid triggering Swift Mac/iOS releases, and leave a clean path for `whisper.cpp` on Windows.

## Goals and non-goals

### Goals

1. Bring on-device voice dictation to the Tauri macOS beta with parity to the SwiftUI Mac app for Apple Speech (macOS 26+), Whisper Large v3 Turbo, Whisper Small, and Nemotron 3.5 ASR (Apple silicon), reusing `packages/YorozuVoice` unchanged.
2. Keep all desktop voice models, settings, temporary PCM buffers, and dictionary entries strictly under desktop-owned storage, never reading or writing `~/Library/Application Support/to.yumi.yorozu`.
3. Verify every downloaded model file against its pinned Hugging Face commit revision, exact byte size, and SHA-256 digest before moving it into place.
4. Ensure reliable macOS microphone permission attribution (`NSMicrophoneUsageDescription` + hardened runtime) and clean Windows microphone privacy handling (`ms-settings:privacy-microphone`).
5. Isolate engine crashes, Core ML memory (~0.6–1.9 GB), and Swift compilation from the main Tauri process and from Rust-only CI tests, while preserving recorded audio clips across engine or helper crashes for Retry.
6. Define a single `SpeechBackend` seam and cross-platform Rust recorder so Windows ships cleanly without voice at first and adds `whisper.cpp` later without changing the React UI or Tauri commands.
7. Produce an exact, independently reviewable PR split for PRs 24–26.

### Non-goals

- Voice notes or audio attachments over the relay (voice input produces plain text messages only; zero relay, plugin, or wire protocol changes).
- LFM3-Audio-2B in the initial Tauri beta (deferred because `Transcriber.swift` lives under `apps/ios/` and depends on `packages/Llama`; moving it would trigger Swift Mac and iOS releases).
- Live partial streaming transcripts while speaking (the SwiftUI Mac app transcribes whole clips after recording stops; `docs/status.md`).
- Shipping `whisper.cpp` on Windows inside PRs 24–26 (designed here; implemented as a follow-up PR behind `SpeechBackend`).
- Sharing or importing downloaded voice models or voice settings from the SwiftUI Mac app.
- Global push-to-talk hotkeys, App Intents / Shortcuts, or menu-bar dictation.

## Owner decisions and constraints

Binding decisions already in force (`OWNER_DECISIONS.md`, ADRs 0021, 0023, 0024, 0027, 0028):

- **Separate identity and storage:** macOS Tauri uses bundle id `to.yumi.yorozu.desktop` (`apps/windows/app/src-tauri/tauri.macos.conf.json`) and data directory `~/Library/Application Support/to.yumi.yorozu.desktop`. Windows keeps `to.yumi.yorozu.windows` and `%LOCALAPPDATA%\to.yumi.yorozu.windows`. Neither may read, modify, or delete data under `~/Library/Application Support/to.yumi.yorozu`.
- **Keychain boundary (`OWNER_DECISIONS.md`, Tauri desktop beta):** the desktop client's credential operations use only Keychain service `to.yumi.yorozu.desktop` and never read, modify, or delete the SwiftUI app's Keychain items. Voice input needs no Keychain access at all: neither `voice/` in the Rust shell nor `yorozu-voice` calls any Keychain or Security-framework credential API, and voice settings live in `voice.json`. The entitlement checks under [signing](#privacy-security-lockdown-signing-and-ci) do not establish this boundary on their own (a Developer ID app can reach the login Keychain without an entitlement), so PR 25 adds a source check for it.
- **No Sparkle, no URL scheme, no reserved identifiers:** `apps/windows/ci/identifier-guard.sh` continues to guard the desktop tree.
- **Locked-down webview (ADR 0027, `lockdown.rs`):** strict CSP (`connect-src ipc: http://ipc.localhost`), no remote origins, no `localStorage`/`fetch`/`WebSocket` in React, no `tauri-plugin-shell`, no JS opener links (`open_js_links_on_click(false)`), and every IPC command declared in four places (`commands`/module, `lib.rs`, `build.rs` `AppManifest`, capability JSON).
- **Privacy (ADR 0021, ADR 0024):** recognition runs on-device, and audio samples (PCM) and the voice dictionary never leave the device. A transcript leaves the device only as message text the owner sends: Insert Transcript puts it in the composer, and Transcribe and Send delivers the resulting message text to the paired host over the end-to-end-encrypted relay like any typed message. The voice dictionary and transcript text are never logged, never included in diagnostics, and never sent in CLI arguments or environment variables.
- **UI fidelity (`OWNER_DECISIONS.md`, 2026-12-06):** the Tauri UI on both macOS and Windows mirrors the SwiftUI Mac app's layout, interactions, shortcuts (`⌘Return` / `Ctrl+Enter`), icon-only controls with accessible labels/tooltips, and wording.
- **Release isolation:** PRs 24–26 must touch only `apps/windows/**` and desktop/check workflows (never `apps/ios/`, `packages/`, `plugins/`, or `scripts/`), so merges do not trigger `release-mac.yml` or `release-ios.yml`.

Proposed decisions awaiting the owner's go (`OWNER_DECISIONS.md`, 2026-12-06, "Proposed, awaiting the owner"):

- **Recommended path in `OWNER_DECISIONS.md`:** a small Swift helper bundled inside `Yorozu.app` speaking line-delimited JSON over `stdin`/`stdout`, linking `packages/YorozuVoice` unchanged (WhisperKit, FluidAudio, Apple Speech); LFM3-Audio deferred; catalog files downloaded into desktop storage and verified against `VoiceCatalog`; Apple Speech managed by macOS `AssetInventory`; Windows without voice at first, adding `whisper.cpp` later behind the same commands.
- **Specific item `OWNER_DECISIONS.md` delegated to PR 23:** `OWNER_DECISIONS.md` provisionally sketched microphone capture inside the Swift helper and explicitly required PR 23 to confirm TCC behavior on a signed build before locking PRs 24–26. This spec analyzes both locations and recommends moving audio capture and mic permission into the main Tauri Rust process (see [Audio capture and microphone permissions](#audio-capture-and-microphone-permissions)). It contains no signed-build evidence, so that gate is not met: the split of PRs 24–26 stays provisional until the evidence, or an owner-approved change to the gate, is recorded (see [Open decisions](#open-decisions-awaiting-the-owner), item 2).
- **Recorded alternatives in `OWNER_DECISIONS.md`:** Swift static library via C ABI, XPC service, Apple Speech alone via `objc2`, `whisper.cpp` on both platforms, or deferring voice until cut-over. All are evaluated below.

Implementation of PRs 24–26 waits for the owner's explicit go on the voice proposal.

## Swift app baseline

Every desktop behavior below is grounded in the existing Swift implementation:

| Area | Swift source | Exact behavior to match |
| --- | --- | --- |
| Engines & catalog | `packages/YorozuVoice/Sources/SpeechEngines/*.swift`, `VoiceText/VoiceCatalog.swift`, `VoiceEngineChoice.swift`, `VoiceLanguage.swift` | Protocol `SpeechEngine` takes `[Float]` at 16 kHz mono + optional ISO language code + `[String]` hints. Display order: `apple`, `lfm` (omitted in beta), `whisper-large-v3-turbo` (19 files, 739,798,664 B, 99 langs, 5 GiB threshold shown as 6 GB, MIT), `whisper-small` (19 files, 489,357,480 B, 99 langs, 3 GiB / 4 GB, MIT), `nemotron-3.5-asr` (10 files, 615,434,988 B, 8 langs, arm64 only, 3 GiB / 4 GB, streaming badge, OpenMDW-1.1). `VoiceEngineChoice.resolve` prefers stored choice if usable, else LFM when it is usable and already downloaded, else Apple Speech when usable, else the first downloaded usable engine, else first usable. The desktop beta omits LFM, so its order is the same without the LFM step. |
| Availability gating | `VoiceSetup.swift:25-44` | Apple Speech requires macOS 26+ (`SpeechTranscriber.isAvailable`); Nemotron requires `arm64`; RAM check compares physical memory against `engine.minimumMemory`. |
| Recording | `VoiceRecorder.swift` | 16 kHz mono float32 PCM, hard limit `maxSeconds = 300` (4,800,000 samples ≈ 19.2 MB), stops hardware capture and enters `capped` state at limit while keeping clip. RMS dBFS level: `clamp((20 * log10(max(rms, 1e-6)) + 50) / 50, 0, 1)`, 120-bar trail. |
| Dictation & pending sends | `VoiceInput.swift`, `Chat.swift:250-266, 827-959` | `VoiceSession` phases: `idle`, `recording` (with `capped` flag and background `prewarm` load), `transcribing`, `failed(message)` keeping clip for Retry. `VoiceBar`: `✕` Cancel (`Esc`), Waveform + `M:SS` timer (or `"Recording limit reached"`), Insert Transcript (`Return`, inserts at caret), Transcribe and Send (`⌘Return`, hands clip + draft + staged attachments + automation + reply target to `VoiceSends`, clears composer at once, renders `PendingVoiceBubble` with Retry/Delete; on the desktop the composer clears only after the pending send is durably journaled, see [Pending voice sends](#pending-voice-sends-durable-ownership-validation-and-recovery)). Empty trimmed transcript fails with `"No speech was recognized."`. |
| Model downloads | `VoiceModel.swift` | On macOS, downloads from pinned Hugging Face URLs into `<support>/VoiceModel/<folder>/` (excluded from Time Machine backup) via `.part` files with HTTP `Range` resume (206 append, 200 truncate), pauses on expensive/constrained networks unless cellular override confirmed, checks exact byte size and streaming SHA-256 (8 MiB chunks) before atomic move. Apple Speech uses `AssetInventory` with progress observation. |
| Dictionary | `VoiceText/VoiceDictionary.swift`, `VoiceSettings.swift:243-345` | Up to 200 entries, terms and `heardAs` trimmed/single-line/capped at 64 chars. First 50 case-insensitive unique terms passed as engine hints; `apply(to:)` rewrites transcripts in one left-to-right pass, longest match first (stable), case- and width-insensitive, whole-word boundaries in spaced scripts, unspaced anywhere for CJK/Thai/Lao/Khmer/Myanmar, preserving initial capital for all-lowercase terms. Stored on-device only; never logged. |
| LFM3-Audio | `Transcriber.swift`, `packages/Llama/Package.swift`, ADR 0025 | Uses `llama.cpp` b11954 (`mtmd`) + 90 s VAD windowing, token budget, degeneration retry, density check, tail probe, seam dedup. Lives in `apps/ios/`, not in `packages/YorozuVoice`. |

## Architecture comparison: macOS engines and Windows path

### Option A vs Option B (macOS engines)

| Dimension | (a) Swift static library linked into `yorozu` (C ABI) | (b) Signed Swift sidecar binary (`yorozu-voice`) over stdio JSONL |
| --- | --- | --- |
| **Reuse of `packages/YorozuVoice`** | Requires a Swift wrapper target exposing `@_cdecl` C shims over `async throws` actors (`WhisperSpeechEngine`, `NemotronSpeechEngine`, `AppleSpeechEngine`) and `AssetInventory`. | Direct Swift `async`/`await` executable depending on `../../../packages/YorozuVoice` unchanged (`VoiceText` + `SpeechEngines`). Zero `@_cdecl` or manual `Unmanaged` handles. |
| **Build & Cargo integration** | `src-tauri/build.rs` must drive `swift build`, emit link flags for all transitive SwiftPM static libraries (`WhisperKit`, `FluidAudio`, `fastcluster`, `swift-transformers`), C++ runtime (`c++`), system frameworks (`CoreML`, `Accelerate`, `AVFoundation`, weak-linked `Speech`), and toolchain-version-specific Swift compatibility shims (`-lswiftCompatibility*`, rpaths). Fragile across Xcode updates. | SwiftPM links its own executable natively (`swift build -c release`). Rust crate (`yorozu-windows`) has zero Swift link flags and zero `build.rs` Swift coupling. |
| **PR CI speed & toolchain isolation** | Every macOS `cargo clippy` / `cargo test -p yorozu-windows` (`windows-core-macos` on `macos-15`) must compile Swift 6.2 + WhisperKit + FluidAudio (or split builds behind a Cargo feature). | `windows-core-macos` stays fast on `macos-15` with zero Swift dependency, testing Rust bridge/supervisor logic against a tiny fake helper. Only the sidecar build step in macOS bundle workflows needs Swift 6.2 / Xcode 27.1. |
| **Crash blast radius** | Core ML compilation/inference, FluidAudio/fastcluster C++, or Swift `fatalError` runs inside the main `yorozu` process. Any crash tears down the chat app, drops the Noise session, and loses active drafts and recorded clips. | Isolated in a child process. A Core ML or Metal crash kills only `yorozu-voice`; the main app stays connected, retains the recorded PCM clip in Rust memory, reports a recoverable error, and respawns on Retry. |
| **Memory footprint & idle cost** | WhisperKit/FluidAudio code bloats the main binary for all users (even though voice is opt-in). Core ML/ANE allocations (~0.6–1.9 GB resident) stay mapped in the main process and do not reliably return to the OS after unload. | Opt-in users who never enable voice spawn nothing (0 MB RAM, 0 ms launch overhead). After an idle timeout (5 min) or model delete, terminating `yorozu-voice` returns 100% of Core ML/Metal pages to macOS immediately. |
| **Cancellation & hang recovery** | Core ML first-time graph compilation (~121 s measured for Whisper Turbo on M4; `docs/status.md`) or blocked native inference cannot always be interrupted via Swift `Task.cancel()`; cancelling leaves zombie work inside the app process. | Cooperative `cancel` RPC with a short grace timeout (2 s), followed by `SIGKILL` and clean respawn if native code does not yield. |
| **Packaging, signing & notarization** | One executable (`Contents/MacOS/yorozu`), no extra binary to sign. | One additional Mach-O binary (`Contents/MacOS/yorozu-voice` via `bundle.externalBin` in `tauri.macos.conf.json`), signed with the same Developer ID identity, `--timestamp`, and Hardened Runtime (`--options runtime`), notarized in the same DMG. Verified explicitly by `macos-signed-check.sh`. |
| **IPC overhead** | Microsecond C FFI call; zero PCM copy. | Process spawn ~30–80 ms once per lazy session (hidden behind recording/prewarm). Writing a 10 s clip (640 KB) to a `0600` temp file takes <1 ms; a 5 min max clip (19.2 MB) takes ~5–15 ms on APFS — negligible compared to 100 ms–2 s transcription. |
| **Future LFM3-Audio addition** | Would also link `packages/Llama`'s C++/Metal xcframework directly into the Tauri binary, expanding in-process crash and symbol-collision risk. | Links `packages/Llama` only into `yorozu-voice` once `Transcriber` moves into a Swift package, keeping C++/Metal fully out of `yorozu`. |

**Decision:** choose **(b) Signed Swift sidecar binary (`yorozu-voice`)**. Its build simplicity, CI isolation, memory reclamation, crash isolation, and hard-cancel semantics outweigh the minor packaging step of signing one bundled helper binary and a sub-15 ms file handoff.

### Other alternatives considered (`OWNER_DECISIONS.md`)

- **XPC service (`Contents/XPCServices/*.xpc`):** gives launchd lifecycle management over a sidecar, but adds an `.xpc` bundle Info.plist, nested bundle signing, and custom Rust `NSXPCConnection` / `xpc_connection_t` FFI for no real gain when there is exactly one caller (`Yorozu.app`) and the helper only runs while the app is open.
- **Apple Speech alone via `objc2`:** `SpeechAnalyzer` (macOS 26+) is Swift-only with no Objective-C API. `objc2` reaches only legacy `SFSpeechRecognizer`, which is available on macOS 15 (the SDK declares it from macOS 10.15) but requires an extra `NSSpeechRecognitionUsageDescription` TCC permission, gives up the newer `SpeechAnalyzer` models, and sacrifices WhisperKit and FluidAudio.
- **`whisper.cpp` on both macOS and Windows:** eliminates Swift, but macOS loses WhisperKit Core ML/ANE acceleration, FluidAudio/Nemotron (~0.1 s latency on Apple silicon), and zero-download Apple Speech (macOS 26+), requires a separate GGML model catalog on Mac, and diverges in quality from the SwiftUI Mac app.
- **No voice in the Tauri beta:** lowest near-term cost, leaving voice in the SwiftUI app until cut-over, at the cost of a major feature gap during the parallel beta. Remains an owner option before PR 24 begins.

### Windows `whisper.cpp` path

Core ML (WhisperKit, FluidAudio) and Apple Speech are Apple-only. On Windows, `whisper.cpp` (MIT, same upstream `ggml-org` family as `packages/Llama`) is the target on-device engine, phased cleanly behind the shared `SpeechBackend` trait:

- **Phase 1 (PRs 24–26, matching `OWNER_DECISIONS.md`):** Windows compiles the full cross-platform Rust recorder + Windows microphone privacy handling (PR 24), wires `UnsupportedBackend` under `cfg(not(target_os = "macos"))` (PR 25), and ships the voice UI disabled/hidden when `!supported` (PR 26). Windows CI (`windows-installer.yml`, `app.ps1`) adds zero CMake, LLVM/libclang, or C++ compilation overhead.
- **Phase 2 (post-PR-26 follow-up, after owner go):** add `WhisperCppBackend` on Windows behind `SpeechBackend`, keeping Tauri commands and React UI unchanged:
  - **Process isolation preference:** compare in-process `whisper-rs` (adds CMake + MSVC + LLVM/libclang to `yorozu-windows`, and a C++ fault crashes the app) vs a small out-of-process Rust worker binary `yorozu-voice-whisper.exe` bundled via Windows `externalBin` speaking the same JSONL + temp-PCM protocol as `yorozu-voice`. The isolated worker is preferred because it preserves crash isolation, idle RAM reclamation, and forced-kill cancellation, and keeps `yorozu-windows` free of C++ link dependencies.
  - **Execution backend:** CPU-only with AVX2 by default (no Vulkan/CUDA/DirectML driver or runtime redistributable hazards in v1; GPU acceleration can be opted in later).
  - **Pinned GGML catalog:** Whisper Large v3 Turbo (e.g. quantized GGML `ggml-large-v3-turbo-q5_0.bin`, ~574 MB) and Whisper Small (`ggml-small.bin`, ~488 MB) from pinned Hugging Face commit SHAs, verified by exact byte length and SHA-256, stored under `%LOCALAPPDATA%\to.yumi.yorozu.windows\VoiceModel\`.
  - **Dictionary parity:** port `VoiceDictionary.apply(to:)` (135 lines of pure logic in `packages/YorozuVoice/Sources/VoiceText/VoiceDictionary.swift`) to Rust (leveraging `icu_normalizer`, already in `apps/windows/core/Cargo.toml`, for case/width folding) and validate it against shared JSON test vectors derived from `VoiceDictionaryTests.swift`. On macOS, `yorozu-voice` calls `VoiceText.VoiceDictionary.apply(to:)` directly; on Windows, the Rust worker runs the vector-verified Rust implementation.

## Recommended architecture

```mermaid
flowchart LR
  subgraph UI["React Webview (locked down)"]
    Composer["Composer / VoiceBar / PendingVoiceBubble"]
    SettingsUI["Settings › Voice Input / Setup Sheet"]
  end

  subgraph Shell["Main Tauri Process (Rust: yorozu)"]
    Cmds["voice::commands (typed IPC)"]
    Rec["voice::recorder + voice::permission (PR 24)"]
    Coord["voice::session + voice::sends + voice::settings"]
    Sup["SpeechBackend supervisor (PR 25)"]
    Temp["VoiceTemp/*.pcm (0600)"]
  end

  subgraph Sidecar["macOS Sidecar (Swift: Contents/MacOS/yorozu-voice)"]
    Proto["JSONL stdio loop"]
    Catalog["VoiceCatalog + URLSession downloader"]
    Engines["SpeechEngines: AppleSpeech / WhisperKit / FluidAudio"]
    Dict["VoiceText.VoiceDictionary"]
  end

  Composer <-->|"invoke + voice-state / voice-level"| Cmds
  SettingsUI <-->|"narrow settings capability"| Cmds
  Cmds --> Coord
  Coord --> Rec
  Coord --> Sup
  Sup -->|"write 0600 f32 PCM"| Temp
  Sup <-->|"JSONL stdin/stdout"| Proto
  Proto --> Catalog
  Proto --> Engines
  Proto --> Dict
  Engines -->|"read PCM"| Temp
```

### Audio capture and microphone permissions

`OWNER_DECISIONS.md` provisionally sketched recording inside the Swift helper and asked PR 23 to confirm TCC attribution on a signed build before fixing PRs 24–26. Analyzing both placements shows a clear advantage to **capturing audio in the main Tauri Rust process** rather than inside `yorozu-voice`:

| Concern | Helper-process Swift `AVAudioEngine` | Main-process Rust recorder (Recommended) |
| --- | --- | --- |
| **macOS TCC attribution** | Relies on `tccd` tracing the responsible process from a bare Mach-O child without its own Info.plist back to `Yorozu.app`. If invoked outside the bundle during dev/test or if attribution fails, `AVAudioApplication` aborts (`SIGABRT`) for missing usage description. Requires `com.apple.security.device.audio-input` on both executables. | Runs inside `Yorozu.app/Contents/MacOS/yorozu`, the bundle's `CFBundleExecutable`. `tccd` always attributes the prompt to `to.yumi.yorozu.desktop`, reads `Yorozu.app/Contents/Info.plist` directly, and only the main app needs `com.apple.security.device.audio-input`. The sidecar needs zero microphone permission or audio entitlement. |
| **Clip survival on engine crash** | A Core ML crash while transcribing also loses any buffered clip held in helper memory. | Rust owns the `[f32]` clip in memory until transcription succeeds or the user discards it; a sidecar crash never loses a recording (ADR 0023). |
| **Cross-platform reuse** | macOS-only; Windows would still need a separate Rust recorder. | One Rust recorder (`cpal` CoreAudio on macOS, WASAPI on Windows), one resampler, one RMS meter, one 300 s cap shared by macOS and Windows. |
| **Waveform IPC & PR order** | Requires streaming 20–30 Hz level frames across stdio before emitting to webview; PR 24 (recorder) would block on PR 25 (sidecar). | Emits throttled levels straight from the main process; PR 24 ships and tests cleanly ahead of PR 25. |

If the owner instead wants `AVAudioEngine` in the helper, PR 25 must land before PR 24 and a Developer ID signed-build TCC check must confirm responsible-process prompt attribution before PR 24 merges. Under the recommended design, main-process capture is expected to remove that risk by construction, and PR 24's acceptance includes a signed-build TCC check.

That placement moves the signed-build check out of this spec and into PR 24, which `OWNER_DECISIONS.md` does not yet allow: it asks for the signed-build confirmation before the split is fixed. No signed build was exercised for this spec. The split below is therefore **conditional**, and becomes fixed only when one of these is recorded in `OWNER_DECISIONS.md` (and noted on this spec's Status line):

- signed-build evidence that a Developer ID build of `Yorozu.app` prompts for the microphone in the app's name with its `NSMicrophoneUsageDescription` (obtainable with the PR 24 capture harness below on a branch build, before PR 24 merges), or
- the owner's approval to move the gate, so that the evidence is collected as PR 24's acceptance rather than before the split.

If the evidence contradicts main-process attribution, the split is redrawn before any of PRs 24–26 merges.

#### macOS microphone permission and capture details

- **Info.plist and entitlements (already in repo):**
  - `apps/windows/app/src-tauri/Info.plist` already contains `NSMicrophoneUsageDescription` = `"Yorozu turns what you say into a message, on this device, when you use voice input."` (matching `apps/ios/Project.swift`).
  - `apps/windows/ci/macos-desktop.entitlements` already grants `com.apple.security.device.audio-input = true` (needs no provisioning profile under hardened runtime).
- **Permission check (`objc2`):** query `AVAudioApplication.sharedInstance.recordPermission` (macOS 14+, matching `VoiceInput.swift:46`; fallback `AVCaptureDevice.authorizationStatusForMediaType(AVMediaTypeAudio)`).
  - Never prompt on app launch or when merely toggling Settings › Voice Input on. Prompt only when the user initiates recording.
  - `undetermined`: call async permission request; if the user clicks "Don't Allow", return to idle quietly without stacking an in-app alert on top of the OS dialog (matching `VoiceInput.swift:52-53`).
  - `denied` or `restricted`: report `micDenied`; UI shows `"Microphone access is off"` / `"To speak a message, allow Yorozu to use the microphone in Privacy & Security › Microphone."` with `"Open Settings"` calling an allowlisted Rust command that opens `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` via `tauri_plugin_opener`.
  - `granted`: start capture.
- **Capture harness (PR 24 only):** PR 24 has no voice UI and no `voice_*` commands, so it ships a launch argument `--voice-mic-check` (next to the existing `--smoke`) that runs the real permission check and recorder for 5 seconds, writes the result as a WAV file into `VoiceTemp/` (swept on the next launch), prints one content-free status word (`granted`, `first-denial`, `denied`, `restricted`, `no-device`, `error`) and exits. With `--open-settings` added, it instead calls the allowlisted privacy-settings opener when the status is `denied` or `restricted`. On macOS it must be started through LaunchServices (`open -n Yorozu.app --args --voice-mic-check`), never by running `Contents/MacOS/yorozu` from a terminal, because TCC would then attribute the request to the terminal. It is not reachable from the webview, and PR 26 removes it once the composer drives capture.
- **Stable signatures for TCC:** TCC tracks code identity. Ad-hoc builds change CDHash on every rebuild and can lose TCC grants; local development builds use `apps/windows/ci/macos-dev-sign.sh` ("Yorozu Desktop Dev") and signed artifacts use `desktop-mac-signed.yml`.

#### Windows microphone permission and capture details

- Win32 desktop apps do not receive a per-app runtime prompt; Windows gates access via **Settings › Privacy & security › Microphone** ("Microphone access" and "Let desktop apps access your microphone").
- Before/during WASAPI stream creation:
  - Distinguish missing hardware (`no default input device` → `"No microphone is available."`, matching `VoiceRecorder.swift:43`) from privacy denial (`E_ACCESSDENIED` / `0x80070005`, or Windows Capability Access Manager registry `ConsentStore\microphone` / `NonPackaged` set to `Deny` → `micDenied`).
  - On `micDenied`, UI shows the alert with Windows copy (`"To speak a message, allow desktop apps to use the microphone in Privacy & security › Microphone."`) and `"Open Settings"` launching `ms-settings:privacy-microphone` through the same allowlisted Rust command.

#### Shared audio contract (macOS and Windows)

- **Output format:** 16,000 Hz, mono (1 channel), 32-bit float (`f32`) in `[-1.0, 1.0]`.
- **Downmix & resampling:** average all input channels to mono (matching `AVAudioConverter.downmix = true`) and resample from any native hardware rate (8 kHz Bluetooth HFP, 16 kHz, 44.1 kHz, 48 kHz, 96 kHz) with an anti-aliased pure-Rust resampler (e.g. `rubato` or Kaiser-windowed sinc), flushing buffered samples on `stop()` so the final syllable is never truncated.
- **Device errors:** if an audio device disconnects mid-recording (e.g., Bluetooth headset dropped), stop capture cleanly, report an error state, and retain any already-captured samples if non-empty.
- **Hard cap:** 300 seconds = 4,800,000 samples (~19.2 MB). Reaching the cap stops the hardware input stream immediately, transitions capture state to `capped`, retains the buffer, and notifies the UI (`"Recording limit reached"`). Insert and Send still transcribe the captured 5 minutes.
- **Level metering:** compute RMS over each ~50 ms window and map via `clamp((20 * log10(max(rms, 1e-6)) + 50) / 50, 0.0, 1.0)` (exact formula from `VoiceRecorder.swift:92-95`). Emit `voice-level` events throttled to ~20 Hz containing `{ level, seconds, capped }`; UI keeps the trailing 120 bars.
- **Single-capture & teardown:** at most one active recording app-wide. Unmounting/switching the active conversation or closing/quitting the app (`quit.rs`) stops capture immediately and releases hardware so the OS mic indicator turns off at once.

### Sidecar IPC protocol and supervisor (`yorozu-voice`)

#### Packaging and spawning

- Swift package location: `apps/windows/voice-macos/` with local path dependency `.package(path: "../../../packages/YorozuVoice")` (three levels up: `voice-macos` → `windows` → `apps` → repository root) and committed `Package.resolved` pinning `argmax-oss-swift` 1.1.1, `FluidAudio` 0.18.0, and `swift-argument-parser` 1.8.2.
- Bundled executable path: `Yorozu.app/Contents/MacOS/yorozu-voice`, configured via `bundle.externalBin: ["binaries/yorozu-voice"]` in `apps/windows/app/src-tauri/tauri.macos.conf.json` only (leaving Windows `tauri.conf.json` untouched). The macOS build places the compiled Swift binary at `apps/windows/app/src-tauri/binaries/yorozu-voice-<target-triple>` (e.g. `yorozu-voice-aarch64-apple-darwin`) before `pnpm tauri build`, which strips the target triple and copies it to `Contents/MacOS/yorozu-voice`.
- **No `tauri-plugin-shell`:** the Rust supervisor resolves the helper next to `std::env::current_exe()` (`Contents/MacOS/yorozu-voice`), verifies it is a regular non-symlink file inside the bundle, and spawns it directly via `tokio::process::Command`. An environment override (`YOROZU_VOICE_HELPER`) is compiled under `#[cfg(any(test, debug_assertions))]` only, never in release builds.
- Launch arguments: `--models-dir <app_local_data_dir>/VoiceModel --temp-dir <app_local_data_dir>/VoiceTemp`. Zero secrets, dictionary terms, or transcripts in CLI arguments or environment variables.

#### Framing and PCM handoff

- **Control channel:** UTF-8 line-delimited JSON (JSONL) over `stdin` (Rust → Swift) and `stdout` (Swift → Rust), one JSON object per `\n`, max line length 256 KiB.
- **Diagnostics channel:** `stderr` is reserved for fixed-format, content-free error codes/tags (ADR 0021). Rust drains `stderr` asynchronously into a small bounded ring buffer so the helper can never block on a full pipe.
- **Audio handoff:** because a 5-minute clip is 19.2 MB raw (~25.6 MB base64), PCM is never sent inside JSON lines. Before sending `transcribe`, Rust writes raw little-endian `f32` samples to `<VoiceTemp>/<uuid>.pcm` created with `O_CREAT | O_EXCL | O_NOFOLLOW` and mode `0600`. The Swift helper verifies the canonical path lies inside `--temp-dir`, reads it into `[Float]`, and never modifies or persists it. Rust unlinks the temp file unconditionally once the `transcribe` call finishes, fails, cancels, or times out, and sweeps `VoiceTemp/` on startup and exit.

#### Operations (protocol v1)

On startup, `yorozu-voice` writes a `hello` line:

```json
{"type":"hello","protocol":1,"osVersion":"26.0","arch":"arm64","physicalMemory":17179869184}
```

Rust rejects any mismatched `protocol` version and closes the helper. The greeting has its own 10 s deadline, measured from spawn: a helper that has not written a valid `hello` line by then is killed and counted as an unexpected exit, and every request waiting on it fails with a recoverable error. A request's own deadline (below) starts when the request is issued, not when it is written to the helper, so it includes any spawn and greeting time and a silent helper can never hold a request open. Every subsequent request carries a monotonic integer `id` and `op`; responses and progress events echo `id`:

| Direction | Message (`op` / `type`) | Purpose |
| --- | --- | --- |
| Rust → Swift | `probe` `{ language }` | Returns available engines (omitting LFM), per-engine metadata from `VoiceCatalog`, `unsupportedReason`, disk state (`absent`/`ready`, `receivedBytes`), and Apple Speech availability, supported language codes, `automaticName`, and status for `language`. |
| Rust → Swift | `prepare_model` `{ engine, language?, cellular }` | Starts/resumes Hugging Face download (Whisper/Nemotron) or `AppleSpeech.install` (Apple Speech). |
| Swift → Rust | `progress` `{ id, engine, receivedBytes?, totalBytes?, waitingForWiFi?, fraction? }` | Throttled (~4 Hz) download/install progress events. |
| Rust → Swift | `pause_model` `{ engine }` | Cancels active download task; retains `.part` files on disk. |
| Rust → Swift | `delete_model` `{ engine }` | Pauses download, unloads engine if loaded, removes `<modelsDir>/<folder>`. |
| Rust → Swift | `prewarm` `{ engine, language }` | Loads the selected `SpeechEngine` while the user speaks (matching `VoiceSession.start()`), caching the single active `(engine, language)` instance; switching drops the previous one. |
| Rust → Swift | `transcribe` `{ engine, language, pcmPath, sampleCount, sampleRate, dictionary }` | Awaits in-flight prewarm or loads engine, runs `SpeechEngine.transcribe(samples, language, hints)`, applies `VoiceDictionary.apply(to:)` via `VoiceText`, trims whitespace, returns `{ text }` or structured error (`no_speech`, `model_unavailable`, `language_unavailable`, `unsupported_hardware`, `cancelled`, `failed`). |
| Rust → Swift | `cancel` `{ targetId }` | Cancels the Swift `Task` for `targetId`. |
| Rust → Swift | `shutdown` `{}` | Cancels active tasks, releases loaded models, flushes stdout, exits 0. |

#### Supervisor, `VoiceSends`, timeouts, and crash recovery

- **Lazy startup:** when Voice Input is off and Settings › Voice Input has not been opened, `yorozu-voice` is never spawned.
- **Idle shutdown:** after 5 minutes with no active recording, download, prewarm, or transcription, Rust sends `shutdown` (2 s grace, then `SIGKILL`) so Core ML/Metal memory returns to macOS.
- **Cold-load timeout:** Whisper Large v3 Turbo's first-ever Core ML compilation measured ~121 s on an M4 Mac mini (`docs/status.md`). Cold `prewarm`/`transcribe` therefore uses a generous 300 s deadline (not a short 30 s timeout), while remaining user-cancellable at any moment via `cancel` (2 s grace before `SIGKILL` + respawn). `probe` uses a 10 s deadline. Each deadline runs from the moment Rust issues the request and covers helper spawn and the `hello` greeting (itself capped at 10 s from spawn), so a helper that starts but never greets fails `probe` within 10 s and any other request within 10 s of spawn.
- **Crash recovery:** unexpected helper exit fails in-flight requests cleanly (never hanging the UI), preserves all recorded `[f32]` clips in `VoiceSession` and `VoiceSends` for immediate Retry, preserves `.part` downloads on disk, and applies a respawn backoff cap (max 3 unexpected exits in 60 s before surfacing an error to prevent crash loops).
- **Queued background sends (`VoiceSends`):** `WhisperSpeechEngine` and `NemotronSpeechEngine` are serialized Swift actors. Because `yorozu-voice` caches the single active loaded `(engine, language)` instance across `prewarm` and `transcribe`, handing a recording off to `VoiceSends` reuses the prewarmed engine without reloading. Rust maintains per-`convId` pending send items (each holding its clip + captured draft text, attachments, automation job, and reply target) and dispatches transcriptions sequentially. Ownership, validation, admission and recovery of those items are specified in [Pending voice sends](#pending-voice-sends-durable-ownership-validation-and-recovery).
- **Quit teardown (`quit.rs`):** app exit stops recording, unlinks `VoiceTemp/`, and terminates `yorozu-voice` immediately. A recording that was never submitted (still in the `VoiceBar`) is dropped, like the composer's typed draft today. Voice sends are not dropped: every journal item (pending, refused, being edited, or admitted and not yet delivered) stays on disk and comes back on the next launch. Items the core has not admitted do not block the 10-second outbox drain, which keeps counting only messages the core has admitted (`quit.rs`, `Handle::unsent`). An admitted voice message counts in the drain like any other, and if the drain ends before it is delivered the journal still holds it.

#### Pending voice sends: durable ownership, validation, and recovery

Transcribe and Send takes the owner's draft and attachments out of the composer before any message exists, and transcription can take minutes on a cold model. The existing code would lose all of it on quit: the quit drain counts only sends the core has admitted (`apps/windows/app/src-tauri/src/quit.rs`), the outbox lives in memory, and `AttachmentBridge::new` removes the staged attachment directory on every launch (`apps/windows/app/src-tauri/src/attachments.rs`). The desktop therefore deviates from an in-memory `VoiceSends` and applies one rule: **from the moment the composer clears until the message is delivered to the host or the owner discards it, the content of the send (the draft, the recording until it is transcribed, the final text, and the attachment bytes) is owned by a durable journal.** Admission by the core does not end that ownership, because the outbox is in memory (`apps/windows/core/src/outbox.rs`, `Event::Send` pushes a row into `rows`) and only messages with attachments have a record that `restore_pending` brings back on launch (`apps/windows/core/src/driver.rs`, `launch`).

- **Journal layout:** `<app_local_data_dir>/VoicePending/<itemId>/` (directory `0700`, files `0600`, excluded from backup), holding:
  - `item.json`: `convId`, a `messageId` allocated once at creation, the draft text, the automation job, the reply target, the engine and language chosen at submit time, attachment metadata (name, MIME type, size, order), and the item's state (`pending`, `failed(reason)`, `refused(reason)`, `editing`, `admitting`, `admitted`). From the moment a transcript arrives it also holds `transcript` and `finalText`, the exact formatted text to send; an `editing` item also holds `editText`, the composer text last saved. Every change is written by temp file, `fsync`, and atomic rename.
  - `clip.pcm`: the 16 kHz mono `f32` recording. Removed once `item.json` holds `transcript` and `finalText`, since nothing needs the audio after that.
  - `attachments/`: the attachment files, **moved** out of the staged directory (a rename on the same volume), so the startup cleanup of the staged directory and `discard_staged_attachment` can no longer reach them.
- **Commit before clear:** the Transcribe and Send command returns success only after the item directory is complete and synced. The UI clears the composer only on that success. If the journal write fails (disk full, I/O error), nothing is cleared: the draft and staged attachments stay in the composer, the clip stays in the `VoiceBar` in the failed state with Retry, and partial journal files are removed.
- **Validate the final text before admission:** when the transcript arrives, the coordinator builds the final message text exactly as it will be sent (draft, transcript, and automation formatting combined) and checks it against the same limit the outbox enforces, 60,000 UTF-16 code units (`MAX_TEXT_UTF16`, `apps/windows/core/src/outbox.rs`), using the one shared constant. It also re-checks the attachment rules `send_attachments` applies (host support, per-message count, host size limit). It never hands the core a message the core would refuse, because the fire-and-forget text path reports success on queueing and the outbox then refuses without creating a row (`apps/windows/core/src/driver.rs`, `Effect::Refused`). The outcome is persisted before anything acts on it: one atomic write of `item.json` records `transcript`, `finalText` and the new state (`refused(reason)` or `admitting`) together. After that write no restart needs the engine again: a `refused` item can be edited and an `admitting` item replayed from `finalText` alone, with Voice Input off or the model deleted.
- **Refusal is recoverable, never silent:** a message that fails validation, or whose admission returns an error, stays in the journal as `refused(reason)` and its `PendingVoiceBubble` shows the reason (for length, the outbox's own `"This message is too long. The limit is 60,000 characters."`) with **Edit** and **Delete**. A transcription failure stays `failed(reason)` with Retry and Delete, as in the SwiftUI app.
- **Edit keeps the journal:** the composer is a React in-memory map (`apps/windows/app/src/App.tsx`, `conversationMemory`) and the staged attachment directory is removed on every launch (`attachments.rs`, `AttachmentBridge::new`), so handing a refused item to the composer must not end journal ownership. Edit sets the item to `editing` with `editText` = any text already in that conversation's composer followed by `finalText` (draft and transcript, so the transcription is not repeated), and shows that text, the attachments and the reply target in the composer. The attachment files stay in the item directory and the composer refers to them there; they are not moved back to the staged directory. While the item is `editing`:
  - the composer saves its text to `editText` at most 500 ms after the last change, so a quit or crash loses at most that last half second of typing and never the recovered text;
  - removing a journaled attachment in the composer deletes that file and its metadata from the item; attachments added during the edit are ordinary staged files and move into the item directory when the message is sent;
  - the item's bubble stays in the timeline, marked as being edited, with **Delete**, which is the explicit discard: it removes the item directory and clears the composer content that came from it. Emptying the composer is not a discard;
  - Edit on another refused item of the same conversation is unavailable until this one is sent or deleted;
  - sending from the composer does not create a new message. It validates the composer text and attachments like any send; on failure the item stays `editing` with the reason shown. On success it writes `finalText` = the composer text and state `admitting` in one atomic write and goes through the confirmed admission below with the item's original `messageId`. The composer clears only after that write.
- **Confirmed, idempotent admission:** admission must be confirmed by the core, not assumed. Voice sends go through a core admission that carries the item's `messageId` and reports the outbox result back (as `Handle::send_attachments` does through its reply channel) instead of the fire-and-forget `Handle::command`. The order is: write `admitting` (with `finalText`) to `item.json`, admit with that `messageId`, and write `admitted` after the core confirms. The bubble then gives way to the ordinary outbox row. An admission refused because the app is quitting (`"Yorozu is quitting, so this message was not sent"`) leaves the item `admitting`, to be admitted on the next launch.
- **The journal ends at delivery, not admission:** an `admitted` item keeps `item.json` (with `finalText`, `messageId`, reply target) and its attachments until the core reports that message delivered (the outbox row reaches `Mark::Delivered` or `Mark::Read`, `apps/windows/core/src/outbox.rs`); the core reports that to the coordinator by `messageId`, and only then is the item directory deleted. A message that fails in the outbox after admission keeps its item. The item may instead be deleted at admission only if the core has by then written its own durable record of the complete final payload that it restores on launch; no such record exists for text-only messages today, so PR 25 keeps the journal.
- **Idempotent replay:** on relaunch every `admitting` and `admitted` item is admitted again with the same `messageId` and `finalText`. The admission is idempotent in the core: if the outbox or the restored transfer records already hold that `messageId` (a message with attachments comes back through `restore_pending`), it confirms without adding a second row. The host runs a repeated `messageId` once (`docs/ios-relay-contract.md`, the plugin's `messageId` dedupe), so a message that reached the host before a crash, but whose item was not yet deleted, is still delivered exactly once.
- **Reply target dependency:** the desktop has no reply-aware send today. `send_message` and `send_attachments` take only a conversation, text and attachments, and the driver sets `reply_to: None` (`apps/windows/app/src-tauri/src/commands.rs`, `apps/windows/core/src/driver.rs`). The confirmed admission above therefore takes an optional reply target and passes it through to `ChatMessage.reply_to`. The journal stores the target from the first version. Until the desktop composer can set a reply target (no plan PR up to 26 adds one), the field is always empty and voice behaves as typed sends do; the PR that adds reply compose must send dictated replies through this admission and add the test that a dictated reply keeps its target.
- **Relaunch recovery:** on launch, after the staged-directory cleanup, the coordinator scans `VoicePending/`. Each complete item comes back in its conversation: `pending` items resume transcription automatically when Voice Input is still on and the engine is ready, and otherwise show as failed with Retry and Delete; `refused` and `failed` items show as they were, a `refused` one with Edit working from `finalText` whether or not an engine is available; an `editing` item is put back in its conversation's composer (`editText`, attachments, reply target) with its bubble; `admitting` and `admitted` items are admitted again. An incomplete item directory (no valid `item.json`) is removed.
- **The conversation is restored from the journal:** a conversation missing from the chat list at launch is the normal case, not a sign of deletion. The list starts empty on every launch (`apps/windows/core/src/driver.rs`, `chat: sync::Machine::default()`), and a chat created with New Chat exists only in memory until its first message reaches the host (`apps/windows/core/src/sync.rs`, `Event::New`). The coordinator therefore asks the core to restore a local conversation for each journaled `convId` it does not have (the same list entry `Event::New` makes, without opening it), so the first message of a new offline chat survives a quit. The core also keeps that conversation when the host's list arrives without it: today the `ConvList` handler drops a local-only conversation unless it is open or has a pending outbox row (`sync.rs`, the `self.list.retain` in `Envelope::ConvList`), so a conversation with a journal item counts as pending there until the item is delivered or discarded.
- **Deletion needs evidence:** recovery never deletes a complete item because its conversation is absent from the chat list or from a host list. An item is deleted only on evidence of erase or unpair: the core erased that `convId` (`sync::Effect::Erased`, raised when the host marks the conversation `deleted` or the owner erases it), the owner unpaired or forgot the pairing, or at launch the pairing store reports no pairing (`Loaded::Missing`, `apps/windows/core/src/store.rs`), which covers an unpair interrupted before the journal was removed. A pairing record that cannot be read (`Loaded::Unreadable`) is not evidence: items are kept on disk, not shown, and nothing is admitted.
- **Explicit discard:** Delete on the bubble (in any state, including `editing`), erasing the conversation, unpairing, or forgetting the pairing cancels the item's transcription and removes its whole directory, clip and attachments included, so nothing leaks. These, and delivery, are the only ways an item leaves the journal.
- **Privacy at rest:** this keeps a recording on disk until it is transcribed, and the message text and attachments until delivery, which the in-memory SwiftUI design does not. The clip, the draft, the transcript and the final text stay inside desktop-owned storage with owner-only permissions and are never logged or included in diagnostics (ADR 0021). The clip is deleted once the transcript is persisted, and the rest at delivery or discard. This is listed under [Open decisions](#open-decisions-awaiting-the-owner).

### Model download, desktop-owned storage, and checksum verification

#### Storage layout

| Platform | Item | Path | Notes |
| --- | --- | --- | --- |
| macOS | Model weights & tokenizers | `~/Library/Application Support/to.yumi.yorozu.desktop/VoiceModel/<folder>/` | Desktop-owned via `app_local_data_dir()`. Excluded from Time Machine (`NSURLIsExcludedFromBackupKey = true`). Never reads `~/Library/Application Support/to.yumi.yorozu/`. |
| macOS | Apple Speech language packs | System-managed (`AssetInventory`) | Downloaded, verified, and shared across apps by macOS. Nothing written to desktop storage. |
| macOS | Ephemeral PCM handoff | `~/Library/Application Support/to.yumi.yorozu.desktop/VoiceTemp/` | Mode `0700`, files `0600`, excluded from backup, swept on launch, completion, and exit. |
| macOS | Pending voice sends | `~/Library/Application Support/to.yumi.yorozu.desktop/VoicePending/<itemId>/` | Mode `0700`, files `0600`, excluded from backup. Draft, clip (until transcribed), transcript, final text and attachments of a submitted voice send, kept until the message is delivered or the owner discards it, through refusal, Edit and admission; survives quit and relaunch. |
| macOS | Voice settings & dictionary | `~/Library/Application Support/to.yumi.yorozu.desktop/voice.json` | Mode `0600`, atomic temp+rename, owned by Rust (not `UserDefaults`). |
| Windows | Model weights (Phase 2) | `%LOCALAPPDATA%\to.yumi.yorozu.windows\VoiceModel\<folder>\` | Local (non-roaming) via `app_local_data_dir()`. |
| Windows | Voice settings & dictionary | `%LOCALAPPDATA%\to.yumi.yorozu.windows\voice.json` | Local, device-only, atomic temp+rename. |

Users who already downloaded a model in the SwiftUI Mac app download a separate copy under `to.yumi.yorozu.desktop/VoiceModel/` (accepted trade-off in `OWNER_DECISIONS.md` to keep the parallel beta strictly isolated).

#### Download and verification rules

On macOS, `yorozu-voice` executes catalog downloads directly from `VoiceCatalog.swift` using `URLSession` (reusing the exact `PartWriter` design from `VoiceModel.swift`, gaining native macOS TLS, proxy settings, Time Machine exclusion, and hotspot/Low Data Mode awareness without duplicating 48 hashes or adding an HTTP client crate to the Rust workspace):

1. **Pinned origin and revision:** every URL is constructed strictly from `VoiceCatalog.swift`'s pinned `https://huggingface.co/<repo>/resolve/<40-hex-sha>/<remotePath>`. Redirects to non-HTTPS URLs are refused.
2. **Path hygiene:** reject any catalog relative path containing `..`, absolute prefixes, or symlinks inside `VoiceModel/`.
3. **Resumable `.part` staging:** write to `<modelsDir>/<folder>/<file.path>.part`. If an existing `.part` exceeds `file.bytes`, delete it first. If `0 < offset < file.bytes`, send `Range: bytes=<offset>-`:
   - HTTP `206`: append from `offset`.
   - HTTP `200`: truncate `.part` to 0 and write from start.
   - HTTP `416` or any other status: abort (delete `.part` on `416`) and return `"The download failed (HTTP <code>). Try again."`.
4. **Hard size cap while streaming:** abort and delete `.part` immediately if cumulative bytes written ever exceed `file.bytes` (prevents unbounded disk writes from a broken CDN/redirect).
5. **Checksum verification before commit:** once `size(.part) == file.bytes`, compute streaming SHA-256 (8 MiB chunks via CryptoKit on macOS, `sha2` crate on Windows). On mismatch, delete `.part` immediately and fail with `"The downloaded model was damaged. Try again."`. Only when both byte size and SHA-256 match, atomically move `.part` to its final path.
6. **Network policy (macOS):** by default set `allowsExpensiveNetworkAccess = false`, `allowsConstrainedNetworkAccess = false`, `waitsForConnectivity = true`, reporting `waitingForWiFi = true` when paused on a hotspot or Low Data Mode so the UI offers `"Download Using Cellular…"` with confirmation (`VoiceSettings.swift:46-52`).
7. **Startup readiness scan & deletion:** a model is `ready` when every pinned file exists as a non-symlink regular file with exact `file.bytes` (avoiding re-hashing 740 MB on every launch). Deleting the selected model turns `enabled = false`, pauses downloads, unloads the engine, and deletes `<modelsDir>/<folder>`; deleting an unselected model removes its folder without turning Voice Input off.

### Privacy, security, lockdown, signing, and CI

- **Webview lockdown and Settings window (`lockdown.rs`, `settings.rs`):**
  - Today `capabilities/default.json` serves only `"windows": ["main"]`, and `lockdown.rs` asserts there is one capability file so `settings` has no access to core `snapshot`/pairing/chat commands.
  - To place **Settings › Voice Input** in the native Settings window (matching `Settings.swift:82`) without weakening that boundary, PR 26 adds a narrow second capability file `capabilities/settings.json` for `"windows": ["settings"]` granting exactly two core event permissions, `core:event:allow-listen` and `core:event:allow-unlisten`, plus the `allow-voice-*` settings/model/dictionary/licenses commands — never `snapshot`, pairing, chat, or attachment commands, and none of the composer-side voice commands (record, insert, transcribe and send, pending-send retry/edit/delete). `lockdown.rs` is updated to pin both files and assert that `settings.json` equals that exact list: the two event permissions and the named voice-settings commands, nothing else.
  - Events are scoped by window so the Settings listener cannot receive composer content. Settings data (enabled, engine, language, model and download state, dictionary) goes out as `voice-settings`, emitted to both windows. Recording and pending-send state goes out as `voice-state` and `voice-level`, emitted with `emit_to("main", …)` only. No event payload carries draft text, transcript text, or attachment names: pending-send events carry the item id, conversation id, and state, and `main` reads the text through its own commands.
  - External links (`"Open Settings"` for microphone privacy, `"Licenses"` for `docs/voice-licenses/README.md`) go through typed Rust commands with hardcoded target allowlists (`MicrophoneSettings` / `Licenses`), never accepting arbitrary URLs from JavaScript.
- **No sensitive content in logs or IPC args (ADR 0021):** dictionary entries, transcript text, and PCM contents never appear in Rust `Debug`/`Display` output, stderr logs, diagnostics, CLI arguments, or crash notices.
- **macOS signing and notarization:**
  - `desktop-mac-signed.yml` signs `Yorozu.app/Contents/MacOS/yorozu-voice` and `Yorozu.app` with the same Developer ID Application identity (`--timestamp`, Hardened Runtime). Because main-process Rust captures audio, only `Yorozu.app` requires `com.apple.security.device.audio-input`; the sidecar needs no forbidden entitlements (`keychain-access-groups`, `application-groups`, `app-sandbox`).
  - `apps/windows/ci/macos-signed-check.sh` is extended to run `codesign --verify --strict`, `codesign -dvv` (Developer ID Application, expected `TeamIdentifier`, `runtime` flag), and `--entitlements :-` checks explicitly on `Contents/MacOS/yorozu-voice` as well as `Yorozu.app`.
  - `apps/windows/ci/macos-dev-sign.sh` signs `Contents/MacOS/yorozu-voice` explicitly before signing `Yorozu.app` (inside-out signing).
  - `apps/windows/ci/macos-bundle-check.sh` verifies `Contents/MacOS/yorozu-voice` exists and is executable.
- **CI runner alignment for Swift 6.2:**
  - `packages/YorozuVoice/Package.swift` uses `swift-tools-version: 6.2` and `AppleSpeechEngine.swift` requires the macOS 26 SDK (`@available(macOS 26, *)`), while targeting macOS 15.0 minimum deployment.
  - Today `.github/workflows/checks.yml`'s `app` job runs on `xcode-27` (`xcode-version: '27.1'`), whereas `desktop-mac.yml` and `desktop-mac-signed.yml` run on `macos-15`. PR 25 aligns the macOS bundle workflows' sidecar build to Xcode 27.1 (Swift 6.2 + macOS 26 SDK) and caches SwiftPM checkouts keyed on `apps/windows/voice-macos/Package.resolved`.
  - `checks.yml`'s `windows-core` (Linux) and `windows-core-macos` (`macos-15`) do NOT compile Swift; they test the Rust core and shell against a fake sidecar binary.
  - `apps/ios/`, `packages/`, `plugins/`, and `scripts/` remain completely untouched, so neither `release-mac.yml` nor `release-ios.yml` triggers.

### UI and UX parity with the SwiftUI Mac app

- **Composer (`Composer.tsx`, matching `Chat.swift:827-946`):**
  - Show icon-only Mic button (`aria-label` and `title`: `"Voice Input"`) left of Send when `voiceEnabled && voiceSupported`. When composer has no text/attachments/automation and voice is available, hide Send and show Mic (`showsSend = hasContent || !voiceAvailable`).
  - Clicking Mic when engine is ready starts recording + prewarm; when not ready, opens `VoiceSetupSheet` dialog in `main`, auto-dismissing when `ready` becomes `true`.
  - While active (`phase !== "idle"`), replace the input row with **`VoiceBar`**:
    - Leading: Cancel (`✕`, `Esc` when no modal is open and `!isComposing`).
    - Center: 120-bar accent `Waveform` (`3 px` bars, `2 px` gaps, `aria-hidden="true"`) + monospaced `M:SS` timer (or `"Recording limit reached"` at `5:00`); `"Transcribing…"` spinner while transcribing; warning message + Retry (`↻`) on failure.
    - Trailing (while recording/capped): Insert Transcript (`Return`) and accent circle Transcribe and Send (`⌘Return` on macOS / `Ctrl+Enter` on Windows).
  - **Insertion point (ADR 0014, `ComposerCursor`):** the composer saves the textarea's selection when voice starts, because the `VoiceBar` replaces the textarea. Insert Transcript never replaces text: with a collapsed caret the transcript goes in at the caret; with a non-empty selection it goes in **after the selection's end**, and the selected text stays; with no saved caret it goes at the end. A space separates it from a neighbouring Latin word, and the caret moves to just after the inserted text, so a second dictation lands after the first. Example: the draft is `Call Anna tomorrow` with `Anna` selected; dictating `and Ben` gives `Call Anna and Ben tomorrow` with the caret after `Ben`; dictating `at noon` next gives `Call Anna and Ben at noon tomorrow`.
- **Conversation timeline (`Conversation.tsx`, matching `VoiceInput.swift:243-277`):**
  - Render per-`convId` **`PendingVoiceBubble`** entries at the end of the message list: `"Transcribing…"` with spinner, or failed `"Voice message"` with error text, **Retry**, and **Delete**. A refused send (for example a combined text over the 60,000-character limit) shows its reason with **Edit** and **Delete**; Edit puts the full text, attachments and reply target in the composer and the bubble stays, marked as being edited, with **Delete**, until the message is sent or deleted. Bubbles restored from the journal after a relaunch look and behave the same.
- **Settings › Voice Input (`Settings.tsx`, matching `VoiceSettings.swift`):**
  - Add a **Voice Input** tab to the Settings window (syncing settings with `main` via `"voice-settings"` events; it receives no `"voice-state"` or `"voice-level"` events).
  - Match all controls and dialogs: Voice Input toggle, Model selector subpage (sizes, language counts, memory requirements, Streaming badge, Licenses link, Delete unselected model), download progress + Wi-Fi wait + `"Download Using Cellular…"` confirmation dialog, Language selector (filtered dynamically for Apple Speech, Automatic footer explaining device language vs auto-detect), Dictionary subpage (Add/Edit/Delete Word + Heard As, 200-word cap, `autocorrect="off"`), and Delete Model confirmation dialog.
- **Localization:** reuse the exact English source strings from `apps/ios/Resources/Localizable.xcstrings`, wired through the i18n layer introduced in PRs 21–22 (or `strings.ts` keys mapped 1:1 to those entries).

## Open decisions awaiting the owner

1. **Go/no-go on voice in the Tauri Mac beta (`OWNER_DECISIONS.md`, 2026-12-06):** confirm building the signed Swift sidecar (PRs 24–26) vs keeping voice in the SwiftUI app only until cut-over.
2. **Audio capture location and the signed-build gate:** confirm moving microphone permission and audio capture into the main Tauri Rust process (recommended here) rather than inside the Swift sidecar (`OWNER_DECISIONS.md` provisional sketch), which sets the PR 24 → 25 → 26 order and removes `audio-input` from the sidecar. `OWNER_DECISIONS.md` asks for signed-build microphone evidence before the split is fixed, and this spec has none. Either that evidence is recorded first, or the owner approves collecting it as PR 24's acceptance. Until one of the two is recorded, the split is provisional.
3. **Settings window capability:** confirm adding a narrow `capabilities/settings.json` with voice-settings commands only (keeping `snapshot`/pairing/chat out of the Settings window), vs hosting Voice Input settings inside the main window's dialog.
4. **Windows `whisper.cpp` timing:** confirm deferring Windows `whisper.cpp` to a post-PR-26 follow-up (matching `OWNER_DECISIONS.md`).
5. **Pending voice sends on disk:** confirm keeping a submitted voice send (draft, recording, attachments) in `VoicePending/` until it is delivered or discarded (the recording only until it is transcribed), so quitting during "Transcribing…", while offline, or while editing a refused send loses nothing. The alternative is the SwiftUI app's in-memory behaviour, where such a send is lost on quit; this spec does not recommend it.

## Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| First-load Core ML compilation for Whisper Large v3 Turbo takes ~2 minutes (`docs/status.md`) | Short IPC timeout falsely fails first transcription | 300 s cold-load deadline + user-triggered Cancel (`SIGKILL` after 2 s grace) + prewarm started as soon as recording begins |
| Helper crashes or hangs inside Core ML / FluidAudio | Hung composer or lost dictation | Isolated child process; Rust retains PCM clip in memory for Retry; bounded respawn rate; watchdog terminates hung helper cleanly |
| Quit or crash while a voice send is "Transcribing…" | Draft, recording and attachments lost after the composer cleared | Durable `VoicePending/` journal committed before the composer clears; attachments moved out of the staged directory; relaunch recovery, which restores a local conversation from the journaled `convId` and deletes only on evidence of erase or unpair; confirmed, idempotent admission with a stable `messageId` for exactly-once delivery |
| Quit after a voice message is admitted but before it is delivered (offline) | Text-only message lost: the outbox is in memory and has no restore record | Journal item kept as `admitted` until the core reports delivery; replayed on launch with the same `messageId` |
| Draft plus transcript exceeds 60,000 UTF-16 units | Outbox refuses after the composer cleared; message disappears | Coordinator validates the final text with the outbox's constant before admission; `transcript` and `finalText` persisted with the `refused` state; the item stays journaled through Edit (`editing`, composer text saved to `editText`) until it is resent or deleted |
| Uncleaned PCM temp files or leaked dictionary terms | Privacy regression (ADR 0021) | `VoiceTemp/` mode `0700`, files `0600` (`O_EXCL`/`O_NOFOLLOW`), unlinked immediately after decode + swept at startup/exit; manual redacting `Debug` + sentinel log tests |
| macOS TCC microphone prompt fails or re-prompts on dev rebuilds | Broken recording or noisy prompts | Main-process capture directly under `Yorozu.app` (`Info.plist` + `audio-input`); `macos-dev-sign.sh` stable identity for local builds; signed-build TCC check in PR 24 |
| `desktop-mac*.yml` runs on `macos-15` without Swift 6.2 / macOS 26 SDK | Sidecar fails to compile `packages/YorozuVoice` | Align macOS bundle workflows' sidecar build step to Xcode 27.1 (matching `checks.yml`) while keeping `windows-core-macos` Swift-free |
| Partial or tampered model files from Hugging Face CDN | Corrupt weights or unbounded disk write | Pinned commit SHA + HTTPS-only + streaming byte cap + SHA-256 verification on `.part` before atomic move; symlink rejection |
| Settings window capability widens attack surface | Breaks `lockdown.rs` guarantee | Separate `capabilities/settings.json` strictly allowlisting voice-settings commands only, pinned in `lockdown.rs` |
| Touching `packages/YorozuVoice` or `apps/ios/` by accident | Triggers `release-mac.yml` / `release-ios.yml` | Consume `../../../packages/YorozuVoice` read-only from `apps/windows/voice-macos/`; defer LFM3-Audio |

## Notes for the implementation PR

Review findings left for PRs 24–26 to resolve; the sections above are not changed for them.

- **Shared limit constant:** `MAX_TEXT_UTF16` lives in `apps/windows/core/src/transfer.rs:24`, while `apps/windows/core/src/outbox.rs:93` hardcodes `60_000`; PR 25's shared-limit change must cover both.
- **Where the fake-helper shell tests run:** the CI runner alignment above assigns them to Linux CI (`windows-core`), but `apps/windows/ci/core.sh:33` runs `cargo test --workspace --exclude yorozu-windows`, which leaves out the shell crate; PR 25 must name a job that executes them, or assign them to the jobs that build the shell.
- **Exactly-once check:** one row in the restarted outbox (PR 25, "Exactly once across a crash") can pass even if the host processed two sends across the two processes; add a receiver-side count across both attempts.
- **Journal rollback:** besides failing journal creation before any attachment moves (PR 25, "Journal failure"), inject a failure after the first of two staged files has moved and verify that both original staged IDs still resolve to their bytes, as "Commit before clear" requires.

## PR split: PRs 24–26

Each PR is scoped strictly to `apps/windows/**` (plus desktop/check workflow files where listed) and uses `chore(windows): …` commit/PR titles so no Swift Mac/iOS release starts.

### PR 24: `chore(windows): desktop audio recorder and microphone permissions`

- **Depends on:** owner go on PR 23, and the signed-build gate in [Open decisions](#open-decisions-awaiting-the-owner) item 2: either signed-build microphone evidence already recorded, or the owner's approval to collect it as this PR's acceptance.
- **Scope:**
  - Add the `--voice-mic-check` capture harness (see [macOS microphone permission and capture details](#macos-microphone-permission-and-capture-details)): the only way to start capture in this PR, not reachable from the webview, removed in PR 26.
  - Add `apps/windows/app/src-tauri/src/voice/` (`mod.rs`, `recorder.rs`, `permission.rs`, `resample.rs`, `meter.rs`, `settings.rs`).
  - Cross-platform audio capture (`cpal` CoreAudio on macOS, WASAPI on Windows) producing 16 kHz mono `f32` PCM, multi-channel downmix, anti-aliased resampling with tail flush on stop, 300 s (4,800,000-sample) hard cap (`idle | running | capped`), ~20 Hz RMS dBFS metering matching `VoiceRecorder.swift:92-95`, and device-disconnect error handling.
  - Platform microphone permissions: macOS `AVAudioApplication` / `AVCaptureDevice` via `objc2` (`undetermined | granted | denied | restricted`), Windows WASAPI `E_ACCESSDENIED` + Capability Access Manager check, and an allowlisted Rust privacy-settings opener (`x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` on macOS, `ms-settings:privacy-microphone` on Windows).
  - Device-local settings store `<app_local_data_dir>/voice.json` (`enabled`, `engine`, `language`, `dictionary` with 200-entry / 64-char cleaning, `0600` on Unix, atomic write, redacted `Debug`).
  - Hook app quit (`quit.rs`) and main window destroy to stop capture cleanly.
  - No Swift sidecar and no visible UI yet.
- **Acceptance:**
  - Rust unit tests cover: resampling from 8/16/44.1/48/96 kHz mono and stereo to 16 kHz mono (frequency & length accuracy, tail flush); RMS level curve matching `VoiceRecorder.swift` within 1e-5; exact 4,800,000-sample cap stopping capture into `capped`; `voice.json` persistence, entry limits, and redacted `Debug` (sentinel terms absent); privacy-settings opener rejecting any URL outside the two hardcoded targets.
  - Rust unit tests for the permission state machine with a fake permission source: `undetermined` then "Don't Allow" returns to idle with status `first-denial`, no `micDenied`, and no settings opener call; an already `denied` or `restricted` status reports `micDenied` without requesting again; `granted` starts capture; nothing requests permission at launch or when `enabled` is set.
  - Signed-build check on macOS, on a **Developer ID** build from `desktop-mac-signed.yml` (a `macos-dev-sign.sh` build is useful for iteration but is not this evidence), started with `open -n Yorozu.app --args --voice-mic-check` after `tccutil reset Microphone to.yumi.yorozu.desktop`. Each case is recorded in the PR with the harness status word:
    1. **First run, Allow:** the system prompt names `"Yorozu"` and shows `Info.plist`'s `NSMicrophoneUsageDescription`; status `granted`; the WAV is intelligible 16 kHz mono; the mic indicator turns off when the harness stops.
    2. **First run, Don't Allow** (after another reset): status `first-denial`; no in-app alert and no System Settings window on top of the system dialog.
    3. **Already denied** (run again without a reset): no system prompt; status `denied`, which is the state PR 26 turns into the `"Microphone access is off"` alert; the allowlisted opener, exercised by the harness with `--voice-mic-check --open-settings`, opens `Privacy & Security › Microphone`.
    4. **Granted, second run:** no prompt; status `granted`.
    5. System Settings lists the grant under `Yorozu`, not under a terminal or a helper.
  - Manual check on Windows with the same harness: WASAPI records intelligible 16 kHz mono PCM (status `granted`); turning off "Let desktop apps access your microphone" gives status `denied` (Windows has no first-denial prompt) and the opener launches `ms-settings:privacy-microphone`; with no input device the status is `no-device`.
  - CI green: `apps/windows/ci/core.sh`, `core-macos.sh`, `windows-installer.yml` (`app.ps1`), `desktop-mac.yml`, `identifier-guard.sh`, `lockdown.rs`.

### PR 25: `chore(windows): macOS Swift voice sidecar and engine bridge`

- **Depends on:** PR 24.
- **Scope:**
  - Add SwiftPM package `apps/windows/voice-macos/` (`Package.swift`, committed `Package.resolved`, `Sources/YorozuVoiceHelper/`, `Tests/YorozuVoiceHelperTests/`) depending read-only on `../../../packages/YorozuVoice` (`VoiceText`, `SpeechEngines`).
  - Implement JSONL stdio protocol v1 (`hello`, `probe`, `prepare_model`, `pause_model`, `delete_model`, `prewarm`, `transcribe`, `cancel`, `shutdown`) covering Apple Speech (macOS 26+), Whisper Large v3 Turbo, Whisper Small, and Nemotron 3.5 ASR (arm64); LFM3-Audio omitted (`compiled(.lfm) == false`).
  - Implement resumable Hugging Face downloads into `--models-dir` (`~/Library/Application Support/to.yumi.yorozu.desktop/VoiceModel/`), Time Machine exclusion, HTTPS-only + byte-cap + streaming SHA-256 verification against `VoiceCatalog.swift`, `.part` atomic rename, Wi-Fi/hotspot/Low Data Mode pause with cellular confirmation, Apple Speech `AssetInventory` status/install progress, and `VoiceText.VoiceDictionary.apply(to:)`.
  - Add Rust `SpeechBackend` trait, `MacSidecarBackend` (`cfg(target_os = "macos")`), `UnsupportedBackend` (`cfg(not(target_os = "macos"))`), `VoiceTemp/` (`0600` PCM handoff + sweep), `VoiceSession` and `VoiceSends` coordinators, idle shutdown (5 min), the `hello` and per-request deadlines, cancel/kill watchdog, crash recovery retaining clips, and quit teardown in `apps/windows/app/src-tauri/src/voice/`.
  - Implement the durable pending-send journal (`VoicePending/`, see [Pending voice sends](#pending-voice-sends-durable-ownership-validation-and-recovery)): commit before the composer clears, attachments moved out of the staged directory, final-text and attachment validation with the outbox's shared limit constant, `refused`/`failed` states, `transcript` and `finalText` persisted with the `refused`/`admitting` state, the `editing` state with saved `editText`, items kept as `admitted` until delivery, relaunch recovery, and explicit discard. Add what it needs in `apps/windows/core`: the confirmed admission (caller-supplied `messageId`, idempotent on it, optional reply target passed to `ChatMessage.reply_to`, outbox result reported back) as a new entry point that leaves `send_message` and `send_attachments` behaving as today; a delivery report by `messageId`; restoring a local conversation by `convId`; and keeping a conversation that has a journal item when a host list omits it.
  - Wire `bundle.externalBin` in `tauri.macos.conf.json`, add sidecar build step on Xcode 27.1 in `desktop-mac.yml` and `desktop-mac-signed.yml`, update `macos-dev-sign.sh` (inside-out signing), `macos-bundle-check.sh` (helper presence), and `macos-signed-check.sh` + `macos-signed-check.test.sh` (explicit helper `codesign` / `TeamIdentifier` / hardened runtime / entitlements verification).
- **Acceptance:**
  - Swift tests (`swift test --package-path apps/windows/voice-macos`): JSONL framing and protocol v1 messages; catalog probe filtering (no LFM, arch/RAM/OS gating); local HTTP test server proving HTTP 206 resume, HTTP 200 truncate, oversized-stream abort, SHA-256 mismatch deletion, and atomic move; `VoiceDictionary` application; empty transcript → `no_speech`; zero sentinel terms/transcripts on stderr.
  - Rust tests (all OSes via fake sidecar binary, no Swift toolchain needed in `cargo test`): lazy spawn, protocol mismatch fail-closed, `0600` PCM temp handoff and cleanup across success/failure/cancel/crash/startup, sidecar crash mid-transcribe retains clip and succeeds on Retry after respawn, cancel kills hung sidecar after 2 s, idle timeout stops helper, path guard rejects anything outside `app_local_data_dir`, Windows compiles with `UnsupportedBackend`.
  - Rust deadline tests with a fake helper that starts and never writes `hello`: `probe` fails within its 10 s deadline, a `transcribe` issued at spawn fails within 10 s of spawn rather than after 300 s, the helper is killed and counted as an unexpected exit, and the clip is retained for Retry (tests use a paused clock).
  - Rust pending-send tests, all with a fake helper that accepts `transcribe` and stays paused:
    - **Quit and relaunch:** submit a voice send with a typed draft and a pasted image; assert the command returns only after `VoicePending/<itemId>/` holds `item.json`, `clip.pcm` and the image, and that the staged directory no longer holds the image. Run the normal quit path (`close_sends`, drain, helper terminated): the drain does not wait on the item and the item directory is intact. Construct the app state again as on launch (including `AttachmentBridge::new`'s staged cleanup): exactly one pending item is restored for that conversation with the same draft, clip bytes, image bytes and `messageId`. Let the helper answer: the core receives exactly one admission carrying the draft plus transcript and the image; the item is `admitted`, `clip.pcm` is gone, and the item directory is removed only when the core reports the message delivered.
    - **First message of a new offline chat:** offline, create a chat with New Chat, type a draft, paste an image, submit a recording, and quit by the normal path while the helper is paused. Relaunch offline: the chat list contains that `convId` again although the host has never seen it, with one pending item holding the same draft, clip and image bytes. Reconnect to a fake host whose conversation list does not include the conversation: the conversation and the item are still there. Let the helper answer: the fake host receives exactly one message for that `convId`, with the draft plus transcript, the image bytes and the journaled `messageId`, and the item directory is removed after delivery.
    - **Text-only offline admission survives quit:** offline, submit a voice send with no attachments, let transcription and admission finish (the item is `admitted`, the outbox holds the row), and quit by the normal path; the drain times out with the message unsent. Relaunch: no transfer record exists for the message, the item is admitted again, and after reconnecting the fake host receives exactly one message with the original text and `messageId`. Only then is the item directory gone.
    - **Exactly once across a crash:** stop after admission is confirmed but before `admitted` is written (`admitting`), relaunch, and assert the second admission carries the same `messageId` and the outbox holds one row for it. With an image attached, so that `restore_pending` has already brought the message back, the replayed admission adds no second row. Stop again after delivery is reported but before the directory is deleted: the relaunch replays the admission and the item is removed when delivery is reported again.
    - **Journal failure:** make the journal directory unwritable; the submit command returns an error, the staged attachment is still staged, and no partial item directory remains.
    - **Length limit:** a 59,999-character ASCII draft and the transcript `two words`, no attachments: the core receives no send, no `Effect::Refused` is produced, the item is `refused` with the outbox's too-long reason, and `item.json` holds the transcript and the full combined text as `finalText`, written together with the state. A draft and transcript totalling exactly 60,000 UTF-16 units is admitted. The same check with a non-BMP character proves the count is in UTF-16 units.
    - **Refused, Edit, and two relaunches:** refuse an item with a draft, a pasted image and an over-limit combined text. Relaunch with the backend reporting no usable engine: the item is `refused` with the same `finalText` and image bytes, and no `transcribe` is issued. Edit: the item is `editing`, the composer state returned for the conversation holds `finalText` and the image, and the image file is still in the item directory, not in the staged directory. Save a shortened text and relaunch again (including `AttachmentBridge::new`'s staged cleanup): the item is `editing` with exactly the shortened `editText` and the same image bytes. Send: the core receives exactly one admission, with the shortened text, the image bytes and the original `messageId`; the item is removed after delivery.
    - **Quit during admission:** an admission rejected because sends are closed leaves the item `admitting` with its directory, and the next launch admits it.
    - **Discard needs evidence:** Delete (on a `pending`, a `refused`, and an `editing` item), conversation erase (`Effect::Erased`, both from the owner and from a host row marked `deleted`), unpair, and a launch with no pairing record each remove the item directory, clip and attachments included, and cancel the helper request. A launch with an empty chat list, a host list that omits the conversation, and an unreadable pairing record each leave the item directory intact.
    - **Reply target:** an item journaled with a reply target is admitted with `reply_to` set to it, before and after a relaunch.
  - Keychain boundary check: the test suite asserts that no source file under `apps/windows/app/src-tauri/src/voice/` or `apps/windows/voice-macos/Sources/` references a Keychain or Security-framework credential API (`SecItem`, `SecKeychain`, `kSecClass`, `keyring`, `security_framework`), and that neither contains a Keychain service name.
  - Signed macOS verification (`desktop-mac-signed.yml`): `macos-signed-check.sh` passes on both `Yorozu.app` and `Contents/MacOS/yorozu-voice`; notarization, `stapler validate`, and `spctl -a -vv` pass; live transcription works on macOS with Whisper Small / Turbo / Nemotron (and Apple Speech on macOS 26+), writing only under `~/Library/Application Support/to.yumi.yorozu.desktop/VoiceModel/` while `~/Library/Application Support/to.yumi.yorozu` stays untouched.
  - CI green across `checks.yml`, `desktop-mac.yml`, `windows-installer.yml`, `identifier-guard.sh`, and zero files changed under `apps/ios/`, `packages/`, `plugins/`, or `scripts/`.

### PR 26: `chore(windows): voice input UI and settings`

- **Depends on:** PR 25 (aligns copy with PRs 21–22 localization if already landed).
- **Scope:**
  - Expose typed `voice_*` Tauri commands in `apps/windows/app/src-tauri/src/voice/commands.rs`, `lib.rs`, `build.rs` (`AppManifest`), `capabilities/default.json` (`main`), and a new narrow `capabilities/settings.json` (`settings`: exactly the two core event permissions `core:event:allow-listen` and `core:event:allow-unlisten`, plus the voice-settings/model/dictionary/licenses commands). Update `tests/lockdown.rs` to pin both capability files and assert `settings.json` equals that exact list, with no core, chat, pairing, attachment, or composer-side voice command.
  - Add event emission without polling: `"voice-settings"` (settings, model and download state, dictionary) to both windows; `"voice-state"` and `"voice-level"` to `main` only via `emit_to`. No payload carries draft text, transcript text, or attachment names.
  - Remove the PR 24 `--voice-mic-check` harness.
  - Add React composer and chat components (`apps/windows/app/src/components/voice/`): Mic button in `Composer` (`showsSend = hasContent || !voiceAvailable`), `VoiceBar` (`✕`/`Esc` cancel, 120-bar accent `Waveform` + `M:SS` timer, `"Recording limit reached"` cap state, `"Transcribing…"` spinner, failed state + Retry, `Return` Insert Transcript at the saved caret or after the saved selection per ADR 0014, `⌘Return` / `Ctrl+Enter` Transcribe and Send, clearing the composer only after the journal commit succeeds), `PendingVoiceBubble` per `convId` in `Conversation.tsx` (Retry + Delete for failed items, Edit + Delete for refused items, Edit putting text, attachments and reply target in the composer while the bubble stays with Delete, composer text saved to the item while editing, an `editing` item restored into the composer on launch, bubbles restored from the journal on launch), `VoiceSetupSheet` auto-dismissing dialog, and `"Microphone access is off"` alert with `"Open Settings"`.
  - Add **Voice Input** tab in `apps/windows/app/src/screens/Settings.tsx` (`VoiceSettings.tsx`) and update the Settings window height/scrolling in `src-tauri/src/settings.rs` (currently `520 × 260`, too short for the Voice Input form and subpages; SwiftUI uses `480` px height for `VoiceSetupSheet` and subpages): toggle, Model selector subpage (sizes, languages, memory, Streaming badge, Licenses link, Delete unselected model), download progress + Wi-Fi wait + `"Download Using Cellular…"` confirmation, Language picker, Dictionary editor subpage (Add/Edit/Delete, 200-entry limit), and Delete Model confirmation dialog.
  - Cancel active recording on conversation switch/unmount while letting `PendingVoiceBubble` transcriptions finish; cancel and discard pending sends for erased or unpaired conversations.
- **Acceptance:**
  - Frontend tests (`cd apps/windows/app && pnpm test`): `VoiceBar` phase transitions (`idle → recording → capped → transcribing → failed → retry → idle`), `PendingVoiceBubble` draft+transcript+automation formatting, `VoiceSettings` dictionary limits and unsupported-engine/Windows-hidden states.
  - Caret insertion helper tests (ADR 0014): insert at a collapsed caret; with `Anna` selected in `Call Anna tomorrow`, inserting `and Ben` gives `Call Anna and Ben tomorrow`, keeps `Anna`, and leaves the caret after `Ben`; a second insertion of `at noon` at that updated caret gives `Call Anna and Ben at noon tomorrow`; no saved caret appends at the end; no space is added next to CJK text or punctuation.
  - Submit and recovery tests: when the Transcribe and Send command rejects (journal failure), the composer keeps its text and attachments; when it resolves, the composer clears and a bubble appears; a journal item present at startup renders a bubble.
  - Over-limit check, end to end with a fake backend returning `two words`: type 59,999 ASCII characters, dictate, Transcribe and Send, no attachments. The bubble shows `"This message is too long. The limit is 60,000 characters."` with Edit and Delete and nothing is sent. Edit puts the full combined text (draft plus transcript, over the limit) back in the composer and the bubble stays, marked as being edited, with Delete; shorten it below the limit and send. Assert the core admitted exactly one message, with the shortened text and the item's original `messageId`, and the journal is empty once it is delivered.
  - Refused send across two relaunches, with a fake backend and a pasted image: get the over-limit refusal above, restart the app with the backend reporting no usable engine, press Edit, shorten the text, wait for the save, restart again, and see the shortened text and the image back in the composer without pressing Edit. Send. Assert the admitted text is exactly the shortened text, the attachment bytes equal the pasted image, and the core admitted exactly one message. A second run that presses Delete on the editing bubble instead leaves the composer empty, the journal empty, and nothing admitted.
  - Reply target: if the composer can set a reply target when this PR lands, a test dictates a reply (Transcribe and Send, and again through refusal and Edit) and asserts the admitted message keeps the target. If it cannot yet, this PR records that in its description, and the PR that adds reply compose owns this test.
  - Rust `lockdown.rs` tests pass with exact CSP, exact `default.json` and `settings.json` permission lists (`settings.json`: the two core event permissions and the named voice-settings commands, nothing else), and zero `localStorage`/`fetch`/`WebSocket` in `app/src`. A Rust test asserts `voice-state` and `voice-level` are emitted only to `main`, and that the `voice-settings` payload type has no draft, transcript, or attachment field.
  - Manual walkthrough on signed macOS build: enable Voice Input in Settings → download a model (pause and resume) → add a Dictionary entry with `Heard As` → record and insert at caret (`Return`) → record and Transcribe & Send (`⌘Return`) with draft and attachment → repeat that send and quit while the bubble says "Transcribing…", relaunch, and see the bubble return and the message arrive once with its draft and attachment → go offline, start a new chat, send a first voice message with a draft and an image, quit during "Transcribing…", relaunch, reconnect, and see the chat return and the text and image arrive once → still offline, dictate a text-only message, wait until it shows as queued, quit, relaunch, reconnect, and see it arrive once → test Cancel (`Esc`), failure + Retry, Delete Model, and disabling Voice Input (mic hides).
  - Windows CI (`app.ps1`) builds, installs, passes `--smoke`, hides composer mic cleanly when `!supported`, and shows unavailable message in Settings › Voice Input.
  - Full workspace checks green: `pnpm build`, `pnpm test`, `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, and `identifier-guard.sh`.
