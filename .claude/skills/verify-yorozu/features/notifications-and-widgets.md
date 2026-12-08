# Notifications, widgets and Live Activity

A reply should reach the right conversation from the appropriate system surface, without showing message previews where the user disabled them.

## Sub-features

- Foreground reply in a different chat, background notification, and navigation into the right thread.
- Widget unread count and message-preview setting; tap a conversation shortcut.
- Live Activity opt-in, stale display, and dismissal when ended.

## How to get to it (user POV)

On an isolated Apple test device, open one conversation and deliver a fixture reply into another. Compare foreground, background and locked states separately. For widgets and Live Activity, enable only the setting named in the scenario.

## Driving it with bin/drive

- **Automated component proof:** use the `app` check and look at [notification effects](../../../../apps/ios/Tests/NotificationEffectsTests.swift), [widget links](../../../../apps/ios/Tests/WidgetLinkTests.swift), [widget snapshot](../../../../apps/ios/Tests/WidgetSnapshotTests.swift) and [Live Activity setting](../../../../apps/ios/Tests/LiveActivitySettingTests.swift).
- **System gap:** `bin/ci` does not deliver APNs and this map has no system UI driver. Real push delivery, locked-screen visibility and tap-to-thread behavior need device evidence before being called verified.

## Gotchas

- Use synthetic text. Capture settings and the final destination, not a production notification payload or device token.
- A callback test does not prove entitlements, APNs delivery, or operating system presentation.
