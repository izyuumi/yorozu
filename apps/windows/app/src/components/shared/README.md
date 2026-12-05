# Yorozu’s Windows client views

The Windows adapter supplies events and state to the React components through
Tauri commands. These components do not open a socket, store data, or call Tauri.

The Windows UI follows the Mac app. See the native SwiftUI `Root.swift`
(pairing), `Chat.swift` (conversation and composer), `Settings.swift` (devices)
and `YorozuTheme.swift` (default vermilion accent and system appearance).
Windows uses the Mac’s light/dark color treatment, content spacing and rounded
user message bubble. It identifies messages as You or Yorozu and provides a
separate composer, desktop buttons, Ctrl+Enter, delivery marks and retry UI.

Pairing supports a pasted link, QR camera, local image fallback and QR renderer.
Windows listens for mailbox replies through its native core. It asks for host
fingerprint confirmation before saving a pairing and provides a local forget action.
