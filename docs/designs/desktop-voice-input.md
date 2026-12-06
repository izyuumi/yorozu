# Desktop voice input (Tauri macOS beta and Windows)

- Tier: spec
- Status: draft, awaiting owner go on the 2026-12-06 voice input proposal (`OWNER_DECISIONS.md`) and spec review (EGM)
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
- **No Sparkle, no URL scheme, no reserved identifiers:** `apps/windows/ci/identifier-guard.sh` continues to guard the desktop tree.
- **Locked-down webview (ADR 0027, `lockdown.rs`):** strict CSP (`connect-src ipc: http://ipc.localhost`), no remote origins, no `localStorage`/`fetch`/`WebSocket` in React, no `tauri-plugin-shell`, no JS opener links (`open_js_links_on_click(false)`), and every IPC command declared in four places (`commands`/module, `lib.rs`, `build.rs` `AppManifest`, capability JSON).
- **Privacy (ADR 0021, ADR 0024):** audio samples, transcripts, and the voice dictionary remain strictly on-device. The voice dictionary and transcript text are never logged, never included in diagnostics, and never sent in CLI arguments or environment variables.
- **UI fidelity (`OWNER_DECISIONS.md`, 2026-12-06):** the Tauri UI on both macOS and Windows mirrors the SwiftUI Mac app's layout, interactions, shortcuts (`⌘Return` / `Ctrl+Enter`), icon-only controls with accessible labels/tooltips, and wording.
- **Release isolation:** PRs 24–26 must touch only `apps/windows/**` and desktop/check workflows (never `apps/ios/`, `packages/`, `plugins/`, or `scripts/`), so merges do not trigger `release-mac.yml` or `release-ios.yml`.

Proposed decisions awaiting the owner's go (`OWNER_DECISIONS.md`, 2026-12-06, "Proposed, awaiting the owner"):

- **Recommended path in `OWNER_DECISIONS.md`:** a small Swift helper bundled inside `Yorozu.app` speaking line-delimited JSON over `stdin`/`stdout`, linking `packages/YorozuVoice` unchanged (WhisperKit, FluidAudio, Apple Speech); LFM3-Audio deferred; catalog files downloaded into desktop storage and verified against `VoiceCatalog`; Apple Speech managed by macOS `AssetInventory`; Windows without voice at first, adding `whisper.cpp` later behind the same commands.
- **Specific item `OWNER_DECISIONS.md` delegated to PR 23:** `OWNER_DECISIONS.md` provisionally sketched microphone capture inside the Swift helper and explicitly required PR 23 to confirm TCC behavior on a signed build before locking PRs 24–26. This spec analyzes both locations and recommends moving audio capture and mic permission into the main Tauri Rust process (see [Audio capture and microphone permissions](#audio-capture-and-microphone-permissions)).
- **Recorded alternatives in `OWNER_DECISIONS.md`:** Swift static library via C ABI, XPC service, Apple Speech alone via `objc2`, `whisper.cpp` on both platforms, or deferring voice until cut-over. All are evaluated below.

Implementation of PRs 24–26 waits for the owner's explicit go on the voice proposal.

## Swift app baseline

Every desktop behavior below is grounded in the existing Swift implementation:

| Area | Swift source | Exact behavior to match |
| --- | --- | --- |
| Engines & catalog | `packages/YorozuVoice/Sources/SpeechEngines/*.swift`, `VoiceText/VoiceCatalog.swift`, `VoiceEngineChoice.swift`, `VoiceLanguage.swift` | Protocol `SpeechEngine` takes `[Float]` at 16 kHz mono + optional ISO language code + `[String]` hints. Display order: `apple`, `lfm` (omitted in beta), `whisper-large-v3-turbo` (19 files, 739,798,664 B, 99 langs, 5 GiB threshold shown as 6 GB, MIT), `whisper-small` (19 files, 489,357,480 B, 99 langs, 3 GiB / 4 GB, MIT), `nemotron-3.5-asr` (10 files, 615,434,988 B, 8 langs, arm64 only, 3 GiB / 4 GB, streaming badge, OpenMDW-1.1). `VoiceEngineChoice.resolve` prefers stored choice if usable, else Apple Speech when available, else downloaded usable, else first usable. |
| Availability gating | `VoiceSetup.swift:25-44` | Apple Speech requires macOS 26+ (`SpeechTranscriber.isAvailable`); Nemotron requires `arm64`; RAM check compares physical memory against `engine.minimumMemory`. |
| Recording | `VoiceRecorder.swift` | 16 kHz mono float32 PCM, hard limit `maxSeconds = 300` (4,800,000 samples ≈ 19.2 MB), stops hardware capture and enters `capped` state at limit while keeping clip. RMS dBFS level: `clamp((20 * log10(max(rms, 1e-6)) + 50) / 50, 0, 1)`, 120-bar trail. |
| Dictation & pending sends | `VoiceInput.swift`, `Chat.swift:250-266, 827-959` | `VoiceSession` phases: `idle`, `recording` (with `capped` flag and background `prewarm` load), `transcribing`, `failed(message)` keeping clip for Retry. `VoiceBar`: `✕` Cancel (`Esc`), Waveform + `M:SS` timer (or `"Recording limit reached"`), Insert Transcript (`Return`, inserts at caret), Transcribe and Send (`⌘Return`, hands clip + draft + staged attachments + automation + reply target to `VoiceSends`, clears composer at once, renders `PendingVoiceBubble` with Retry/Delete). Empty trimmed transcript fails with `"No speech was recognized."`. |
| Model downloads | `VoiceModel.swift` | On macOS, downloads from pinned Hugging Face URLs into `<support>/VoiceModel/<folder>/` (excluded from Time Machine backup) via `.part` files with HTTP `Range` resume (206 append, 200 truncate), pauses on expensive/constrained networks unless cellular override confirmed, checks exact byte size and streaming SHA-256 (8 MiB chunks) before atomic move. Apple Speech uses `AssetInventory` with progress observation. |
| Dictionary | `VoiceText/VoiceDictionary.swift`, `VoiceSettings.swift:243-345` | Up to 200 entries, terms and `heardAs` trimmed/single-line/capped at 64 chars. First 50 case-insensitive unique terms passed as engine hints; `apply(to:)` rewrites transcripts in one left-to-right pass, longest match first (stable), case- and width-insensitive, whole-word boundaries in spaced scripts, unspaced anywhere for CJK/Thai/Lao/Khmer/Myanmar, preserving initial capital for all-lowercase terms. Stored on-device only; never logged. |
| LFM3-Audio | `Transcriber.swift`, `packages/Llama/Package.swift`, ADR 0025 | Uses `llama.cpp` b11954 (`mtmd`) + 90 s VAD windowing, token budget, degeneration retry, density check, tail probe, seam dedup. Lives in `apps/ios/`, not in `packages/YorozuVoice`. |

## Architecture comparison: macOS engines and Windows path

### Option A vs Option B (macOS engines)

| Dimension | (a) Swift static library linked into `yorozu` (C ABI) | (b) Signed Swift sidecar binary (`yorozu-voice`) over stdio JSONL |
| --- | --- | --- |
| **Reuse of `packages/YorozuVoice`** | Requires a Swift wrapper target exposing `@_cdecl` C shims over `async throws` actors (`WhisperSpeechEngine`, `NemotronSpeechEngine`, `AppleSpeechEngine`) and `AssetInventory`. | Direct Swift `async`/`await` executable depending on `../../packages/YorozuVoice` unchanged (`VoiceText` + `SpeechEngines`). Zero `@_cdecl` or manual `Unmanaged` handles. |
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
- **Apple Speech alone via `objc2`:** `SpeechAnalyzer` (macOS 26+) is Swift-only with no Objective-C API. `objc2` reaches only legacy `SFSpeechRecognizer`, which requires an extra `NSSpeechRecognitionUsageDescription` TCC permission, drops macOS 15 support, and sacrifices WhisperKit and FluidAudio.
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

If the owner instead wants `AVAudioEngine` in the helper, PR 25 must land before PR 24 and a Developer ID signed-build TCC check must confirm responsible-process prompt attribution before PR 24 merges. Under the recommended design, main-process capture removes that risk by construction and still includes a signed-build TCC check in PR 24's acceptance.

#### macOS microphone permission and capture details

- **Info.plist and entitlements (already in repo):**
  - `apps/windows/app/src-tauri/Info.plist` already contains `NSMicrophoneUsageDescription` = `"Yorozu turns what you say into a message, on this device, when you use voice input."` (matching `apps/ios/Project.swift`).
  - `apps/windows/ci/macos-desktop.entitlements` already grants `com.apple.security.device.audio-input = true` (needs no provisioning profile under hardened runtime).
- **Permission check (`objc2`):** query `AVAudioApplication.sharedInstance.recordPermission` (macOS 14+, matching `VoiceInput.swift:46`; fallback `AVCaptureDevice.authorizationStatusForMediaType(AVMediaTypeAudio)`).
  - Never prompt on app launch or when merely toggling Settings › Voice Input on. Prompt only when the user initiates recording.
  - `undetermined`: call async permission request; if the user clicks "Don't Allow", return to idle quietly without stacking an in-app alert on top of the OS dialog (matching `VoiceInput.swift:52-53`).
  - `denied` or `restricted`: report `micDenied`; UI shows `"Microphone access is off"` / `"To speak a message, allow Yorozu to use the microphone in Privacy & Security › Microphone."` with `"Open Settings"` calling an allowlisted Rust command that opens `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` via `tauri_plugin_opener`.
  - `granted`: start capture.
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

- Swift package location: `apps/windows/voice-macos/` with local path dependency `.package(path: "../../packages/YorozuVoice")` and committed `Package.resolved` pinning `argmax-oss-swift` 1.1.1, `FluidAudio` 0.18.0, and `swift-argument-parser` 1.8.2.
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

Rust rejects any mismatched `protocol` version and closes the helper. Every subsequent request carries a monotonic integer `id` and `op`; responses and progress events echo `id`:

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
- **Cold-load timeout:** Whisper Large v3 Turbo's first-ever Core ML compilation measured ~121 s on an M4 Mac mini (`docs/status.md`). Cold `prewarm`/`transcribe` therefore uses a generous 300 s deadline (not a short 30 s timeout), while remaining user-cancellable at any moment via `cancel` (2 s grace before `SIGKILL` + respawn). `probe` uses a 10 s deadline.
- **Crash recovery:** unexpected helper exit fails in-flight requests cleanly (never hanging the UI), preserves all recorded `[f32]` clips in `VoiceSession` and `VoiceSends` for immediate Retry, preserves `.part` downloads on disk, and applies a respawn backoff cap (max 3 unexpected exits in 60 s before surfacing an error to prevent crash loops).
- **Queued background sends (`VoiceSends`):** `WhisperSpeechEngine` and `NemotronSpeechEngine` are serialized Swift actors. Because `yorozu-voice` caches the single active loaded `(engine, language)` instance across `prewarm` and `transcribe`, handing a recording off to `VoiceSends` reuses the prewarmed engine without reloading. Rust maintains per-`convId` pending send items (each holding its `[f32]` samples + captured draft text, staged attachment IDs, automation job, and reply target), dispatches transcriptions sequentially, and on completion sends through the existing `send_message`/`send_attachments` path. Discarding a pending item (or erasing/unpairing its conversation) cancels its job and discards any captured staged attachments so no staged files leak.
- **Quit teardown (`quit.rs`):** app exit stops recording, unlinks `VoiceTemp/`, and terminates `yorozu-voice` immediately; pending in-memory transcriptions do not block the 10-second outbox drain (matching the SwiftUI app).

### Model download, desktop-owned storage, and checksum verification

#### Storage layout

| Platform | Item | Path | Notes |
| --- | --- | --- | --- |
| macOS | Model weights & tokenizers | `~/Library/Application Support/to.yumi.yorozu.desktop/VoiceModel/<folder>/` | Desktop-owned via `app_local_data_dir()`. Excluded from Time Machine (`NSURLIsExcludedFromBackupKey = true`). Never reads `~/Library/Application Support/to.yumi.yorozu/`. |
| macOS | Apple Speech language packs | System-managed (`AssetInventory`) | Downloaded, verified, and shared across apps by macOS. Nothing written to desktop storage. |
| macOS | Ephemeral PCM handoff | `~/Library/Application Support/to.yumi.yorozu.desktop/VoiceTemp/` | Mode `0700`, files `0600`, excluded from backup, swept on launch, completion, and exit. |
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
  - To place **Settings › Voice Input** in the native Settings window (matching `Settings.swift:82`) without weakening that boundary, PR 26 adds a narrow second capability file `capabilities/settings.json` for `"windows": ["settings"]` granting ONLY `core:event:allow-listen`, `core:event:allow-unlisten`, and the `allow-voice-*` settings/model/dictionary/licenses commands — never `snapshot`, pairing, chat, or attachment commands. `lockdown.rs` is updated to pin both files and assert that `settings.json` contains zero non-voice commands.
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
    - Trailing (while recording/capped): Insert Transcript (`Return`, inserts at saved textarea selection/caret) and accent circle Transcribe and Send (`⌘Return` on macOS / `Ctrl+Enter` on Windows).
- **Conversation timeline (`Conversation.tsx`, matching `VoiceInput.swift:243-277`):**
  - Render per-`convId` **`PendingVoiceBubble`** entries at the end of the message list: `"Transcribing…"` with spinner, or failed `"Voice message"` with error text, **Retry**, and **Delete**.
- **Settings › Voice Input (`Settings.tsx`, matching `VoiceSettings.swift`):**
  - Add a **Voice Input** tab to the Settings window (syncing state with `main` via `"voice-state"` events).
  - Match all controls and dialogs: Voice Input toggle, Model selector subpage (sizes, language counts, memory requirements, Streaming badge, Licenses link, Delete unselected model), download progress + Wi-Fi wait + `"Download Using Cellular…"` confirmation dialog, Language selector (filtered dynamically for Apple Speech, Automatic footer explaining device language vs auto-detect), Dictionary subpage (Add/Edit/Delete Word + Heard As, 200-word cap, `autocorrect="off"`), and Delete Model confirmation dialog.
- **Localization:** reuse the exact English source strings from `apps/ios/Resources/Localizable.xcstrings`, wired through the i18n layer introduced in PRs 21–22 (or `strings.ts` keys mapped 1:1 to those entries).

## Open decisions awaiting the owner

1. **Go/no-go on voice in the Tauri Mac beta (`OWNER_DECISIONS.md`, 2026-12-06):** confirm building the signed Swift sidecar (PRs 24–26) vs keeping voice in the SwiftUI app only until cut-over.
2. **Audio capture location:** confirm moving microphone permission and audio capture into the main Tauri Rust process (recommended here) rather than inside the Swift sidecar (`OWNER_DECISIONS.md` provisional sketch). This confirms the PR 24 → 25 → 26 order and removes `audio-input` from the sidecar.
3. **Settings window capability:** confirm adding a narrow `capabilities/settings.json` with voice-settings commands only (keeping `snapshot`/pairing/chat out of the Settings window), vs hosting Voice Input settings inside the main window's dialog.
4. **Windows `whisper.cpp` timing:** confirm deferring Windows `whisper.cpp` to a post-PR-26 follow-up (matching `OWNER_DECISIONS.md`).

## Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| First-load Core ML compilation for Whisper Large v3 Turbo takes ~2 minutes (`docs/status.md`) | Short IPC timeout falsely fails first transcription | 300 s cold-load deadline + user-triggered Cancel (`SIGKILL` after 2 s grace) + prewarm started as soon as recording begins |
| Helper crashes or hangs inside Core ML / FluidAudio | Hung composer or lost dictation | Isolated child process; Rust retains PCM clip in memory for Retry; bounded respawn rate; watchdog terminates hung helper cleanly |
| Uncleaned PCM temp files or leaked dictionary terms | Privacy regression (ADR 0021) | `VoiceTemp/` mode `0700`, files `0600` (`O_EXCL`/`O_NOFOLLOW`), unlinked immediately after decode + swept at startup/exit; manual redacting `Debug` + sentinel log tests |
| macOS TCC microphone prompt fails or re-prompts on dev rebuilds | Broken recording or noisy prompts | Main-process capture directly under `Yorozu.app` (`Info.plist` + `audio-input`); `macos-dev-sign.sh` stable identity for local builds; signed-build TCC check in PR 24 |
| `desktop-mac*.yml` runs on `macos-15` without Swift 6.2 / macOS 26 SDK | Sidecar fails to compile `packages/YorozuVoice` | Align macOS bundle workflows' sidecar build step to Xcode 27.1 (matching `checks.yml`) while keeping `windows-core-macos` Swift-free |
| Partial or tampered model files from Hugging Face CDN | Corrupt weights or unbounded disk write | Pinned commit SHA + HTTPS-only + streaming byte cap + SHA-256 verification on `.part` before atomic move; symlink rejection |
| Settings window capability widens attack surface | Breaks `lockdown.rs` guarantee | Separate `capabilities/settings.json` strictly allowlisting voice-settings commands only, pinned in `lockdown.rs` |
| Touching `packages/YorozuVoice` or `apps/ios/` by accident | Triggers `release-mac.yml` / `release-ios.yml` | Consume `../../packages/YorozuVoice` read-only from `apps/windows/voice-macos/`; defer LFM3-Audio |

## PR split: PRs 24–26

Each PR is scoped strictly to `apps/windows/**` (plus desktop/check workflow files where listed) and uses `chore(windows): …` commit/PR titles so no Swift Mac/iOS release starts.

### PR 24: `chore(windows): desktop audio recorder and microphone permissions`

- **Depends on:** owner go on PR 23.
- **Scope:**
  - Add `apps/windows/app/src-tauri/src/voice/` (`mod.rs`, `recorder.rs`, `permission.rs`, `resample.rs`, `meter.rs`, `settings.rs`).
  - Cross-platform audio capture (`cpal` CoreAudio on macOS, WASAPI on Windows) producing 16 kHz mono `f32` PCM, multi-channel downmix, anti-aliased resampling with tail flush on stop, 300 s (4,800,000-sample) hard cap (`idle | running | capped`), ~20 Hz RMS dBFS metering matching `VoiceRecorder.swift:92-95`, and device-disconnect error handling.
  - Platform microphone permissions: macOS `AVAudioApplication` / `AVCaptureDevice` via `objc2` (`undetermined | granted | denied | restricted`), Windows WASAPI `E_ACCESSDENIED` + Capability Access Manager check, and an allowlisted Rust privacy-settings opener (`x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone` on macOS, `ms-settings:privacy-microphone` on Windows).
  - Device-local settings store `<app_local_data_dir>/voice.json` (`enabled`, `engine`, `language`, `dictionary` with 200-entry / 64-char cleaning, `0600` on Unix, atomic write, redacted `Debug`).
  - Hook app quit (`quit.rs`) and main window destroy to stop capture cleanly.
  - No Swift sidecar and no visible UI yet.
- **Acceptance:**
  - Rust unit tests cover: resampling from 8/16/44.1/48/96 kHz mono and stereo to 16 kHz mono (frequency & length accuracy, tail flush); RMS level curve matching `VoiceRecorder.swift` within 1e-5; exact 4,800,000-sample cap stopping capture into `capped`; `voice.json` persistence, entry limits, and redacted `Debug` (sentinel terms absent); privacy-settings opener rejecting any URL outside the two hardcoded targets.
  - Manual check on macOS (Developer ID or `macos-dev-sign.sh` `.app`): first capture prompts under `"Yorozu"` with `Info.plist`'s `NSMicrophoneUsageDescription`; denying sets `micDenied` and opens `Privacy & Security › Microphone`; granting records intelligible 16 kHz mono PCM and turns off the mic indicator immediately on stop/cancel/cap.
  - Manual check on Windows: WASAPI records intelligible 16 kHz mono PCM; turning off "Let desktop apps access your microphone" surfaces `micDenied` and opens `ms-settings:privacy-microphone`.
  - CI green: `apps/windows/ci/core.sh`, `core-macos.sh`, `windows-installer.yml` (`app.ps1`), `desktop-mac.yml`, `identifier-guard.sh`, `lockdown.rs`.

### PR 25: `chore(windows): macOS Swift voice sidecar and engine bridge`

- **Depends on:** PR 24.
- **Scope:**
  - Add SwiftPM package `apps/windows/voice-macos/` (`Package.swift`, committed `Package.resolved`, `Sources/YorozuVoiceHelper/`, `Tests/YorozuVoiceHelperTests/`) depending read-only on `../../packages/YorozuVoice` (`VoiceText`, `SpeechEngines`).
  - Implement JSONL stdio protocol v1 (`hello`, `probe`, `prepare_model`, `pause_model`, `delete_model`, `prewarm`, `transcribe`, `cancel`, `shutdown`) covering Apple Speech (macOS 26+), Whisper Large v3 Turbo, Whisper Small, and Nemotron 3.5 ASR (arm64); LFM3-Audio omitted (`compiled(.lfm) == false`).
  - Implement resumable Hugging Face downloads into `--models-dir` (`~/Library/Application Support/to.yumi.yorozu.desktop/VoiceModel/`), Time Machine exclusion, HTTPS-only + byte-cap + streaming SHA-256 verification against `VoiceCatalog.swift`, `.part` atomic rename, Wi-Fi/hotspot/Low Data Mode pause with cellular confirmation, Apple Speech `AssetInventory` status/install progress, and `VoiceText.VoiceDictionary.apply(to:)`.
  - Add Rust `SpeechBackend` trait, `MacSidecarBackend` (`cfg(target_os = "macos")`), `UnsupportedBackend` (`cfg(not(target_os = "macos"))`), `VoiceTemp/` (`0600` PCM handoff + sweep), `VoiceSession` and `VoiceSends` coordinators, idle shutdown (5 min), cancel/kill watchdog, crash recovery retaining clips, and quit teardown in `apps/windows/app/src-tauri/src/voice/`.
  - Wire `bundle.externalBin` in `tauri.macos.conf.json`, add sidecar build step on Xcode 27.1 in `desktop-mac.yml` and `desktop-mac-signed.yml`, update `macos-dev-sign.sh` (inside-out signing), `macos-bundle-check.sh` (helper presence), and `macos-signed-check.sh` + `macos-signed-check.test.sh` (explicit helper `codesign` / `TeamIdentifier` / hardened runtime / entitlements verification).
- **Acceptance:**
  - Swift tests (`swift test --package-path apps/windows/voice-macos`): JSONL framing and protocol v1 messages; catalog probe filtering (no LFM, arch/RAM/OS gating); local HTTP test server proving HTTP 206 resume, HTTP 200 truncate, oversized-stream abort, SHA-256 mismatch deletion, and atomic move; `VoiceDictionary` application; empty transcript → `no_speech`; zero sentinel terms/transcripts on stderr.
  - Rust tests (all OSes via fake sidecar binary, no Swift toolchain needed in `cargo test`): lazy spawn, protocol mismatch fail-closed, `0600` PCM temp handoff and cleanup across success/failure/cancel/crash/startup, sidecar crash mid-transcribe retains clip and succeeds on Retry after respawn, cancel kills hung sidecar after 2 s, idle timeout stops helper, path guard rejects anything outside `app_local_data_dir`, Windows compiles with `UnsupportedBackend`.
  - Signed macOS verification (`desktop-mac-signed.yml`): `macos-signed-check.sh` passes on both `Yorozu.app` and `Contents/MacOS/yorozu-voice`; notarization, `stapler validate`, and `spctl -a -vv` pass; live transcription works on macOS with Whisper Small / Turbo / Nemotron (and Apple Speech on macOS 26+), writing only under `~/Library/Application Support/to.yumi.yorozu.desktop/VoiceModel/` while `~/Library/Application Support/to.yumi.yorozu` stays untouched.
  - CI green across `checks.yml`, `desktop-mac.yml`, `windows-installer.yml`, `identifier-guard.sh`, and zero files changed under `apps/ios/`, `packages/`, `plugins/`, or `scripts/`.

### PR 26: `chore(windows): voice input UI and settings`

- **Depends on:** PR 25 (aligns copy with PRs 21–22 localization if already landed).
- **Scope:**
  - Expose typed `voice_*` Tauri commands in `apps/windows/app/src-tauri/src/voice/commands.rs`, `lib.rs`, `build.rs` (`AppManifest`), `capabilities/default.json` (`main`), and a new narrow `capabilities/settings.json` (`settings`: `core:event:allow-listen`, `core:event:allow-unlisten`, and voice-settings/model/dictionary/licenses commands only). Update `tests/lockdown.rs` to pin both capability files and assert `settings.json` grants zero core/chat/pairing/attachment commands.
  - Add `"voice-state"` and `"voice-level"` event emission so `main` and `settings` stay synchronized without polling.
  - Add React composer and chat components (`apps/windows/app/src/components/voice/`): Mic button in `Composer` (`showsSend = hasContent || !voiceAvailable`), `VoiceBar` (`✕`/`Esc` cancel, 120-bar accent `Waveform` + `M:SS` timer, `"Recording limit reached"` cap state, `"Transcribing…"` spinner, failed state + Retry, `Return` Insert Transcript at saved caret, `⌘Return` / `Ctrl+Enter` Transcribe and Send), `PendingVoiceBubble` per `convId` in `Conversation.tsx` (Retry + Delete with staged-attachment cleanup), `VoiceSetupSheet` auto-dismissing dialog, and `"Microphone access is off"` alert with `"Open Settings"`.
  - Add **Voice Input** tab in `apps/windows/app/src/screens/Settings.tsx` (`VoiceSettings.tsx`) and update the Settings window height/scrolling in `src-tauri/src/settings.rs` (currently `520 × 260`, too short for the Voice Input form and subpages; SwiftUI uses `480` px height for `VoiceSetupSheet` and subpages): toggle, Model selector subpage (sizes, languages, memory, Streaming badge, Licenses link, Delete unselected model), download progress + Wi-Fi wait + `"Download Using Cellular…"` confirmation, Language picker, Dictionary editor subpage (Add/Edit/Delete, 200-entry limit), and Delete Model confirmation dialog.
  - Cancel active recording on conversation switch/unmount while letting `PendingVoiceBubble` transcriptions finish; cancel and discard pending sends for erased or unpaired conversations.
- **Acceptance:**
  - Frontend tests (`cd apps/windows/app && pnpm test`): `VoiceBar` phase transitions (`idle → recording → capped → transcribing → failed → retry → idle`), caret text insertion helper, `PendingVoiceBubble` draft+transcript+automation formatting, `VoiceSettings` dictionary limits and unsupported-engine/Windows-hidden states.
  - Rust `lockdown.rs` tests pass with exact CSP, exact `default.json` and `settings.json` command lists, zero non-voice commands in `settings.json`, and zero `localStorage`/`fetch`/`WebSocket` in `app/src`.
  - Manual walkthrough on signed macOS build: enable Voice Input in Settings → download a model (pause and resume) → add a Dictionary entry with `Heard As` → record and insert at caret (`Return`) → record and Transcribe & Send (`⌘Return`) with draft and attachment → test Cancel (`Esc`), failure + Retry, Delete Model, and disabling Voice Input (mic hides).
  - Windows CI (`app.ps1`) builds, installs, passes `--smoke`, hides composer mic cleanly when `!supported`, and shows unavailable message in Settings › Voice Input.
  - Full workspace checks green: `pnpm build`, `pnpm test`, `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`, and `identifier-guard.sh`.
