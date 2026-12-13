# Desktop and browser chat

Windows desktop and the browser have their own entry points for pairing and chat. The parallel Tauri Mac beta is not the native Mac app and is not proof for the separate rewrite.

## Sub-features

- Pair from each supported entry point using a throwaway invitation; open a conversation and send a message.
- Reopen the app or page and verify reload behavior, not just the first successful reply.
- For shared UI changes, drive both builds that actually consume the affected component; do not infer parity from their shared source.

## How to get to it (user POV)

Start a test client in the Windows installer smoke environment or in a new browser context. Pair to a throwaway host. Open a chat, send fixture text and watch the delivery, reply and reconnect states.

## Driving it with bin/drive

- The iPhone driver does not operate these surfaces. Use [Windows local and CI checks](../../../../apps/windows/README.md#run); `bash apps/windows/ci/core.sh` exercises Rust plus loopback conformance, not the installed frontend.
- Follow the `test` job in [browser client CI](../../../../.github/workflows/browser-client.yml) locally, including `YOROZU_CHROMIUM_PATH` pointing to an installed Chrome/Chromium. Run the actual browser test; a Vite build is not browser behavior proof. **Do not dispatch** that workflow for verification: dispatch can deploy.
- For native macOS SwiftUI, see the skill's Keychain isolation warning. No desktop UI run is implied by an iPhone proof.

## Gotchas

- Keep Windows installer smoke, desktop core conformance and browser interaction distinct in the evidence. Report unavailable OS, signing or runner separately.
- This map is based on this checkout; do not treat browser source in it as a commitment to ship the browser. See [owner decisions](../../../../OWNER_DECISIONS.md#tauri-desktop-beta).
