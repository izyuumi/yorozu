#if os(macOS)
import ServiceManagement
import SwiftUI

extension RemoteHostControl.Status {
    var label: String {
        switch self {
        case .off: String(localized: "Off")
        case .undetectable: String(localized: "Can’t tell if your host runs on this Mac")
        case .needsScreenRecording: String(localized: "Needs Screen Recording permission")
        case .needsAccessibility: String(localized: "Needs Accessibility permission")
        case .notListening: String(localized: "Couldn’t start")
        case .notWakeable, .markerLeft: String(localized: "Setting not fully saved")
        case .notInBackground: String(localized: "Won’t start when you log in")
        case .ready: String(localized: "Ready for remote control")
        }
    }
}

struct RemoteHostSection: View {
    let control: RemoteHostControl
    @Environment(\.openURL) private var openURL

    var body: some View {
        Section {
            Toggle(String(localized: "Allow Remote Control of This Mac"), isOn: Binding(get: { control.enabled }, set: { on in
                if on { control.enable() } else { control.disable() }
            }))
            .disabled(!control.enabled && !control.canEnable)
            .accessibilityIdentifier("settings.remoteHost")
            LabeledContent(String(localized: "Status"), value: control.status.label)
                .accessibilityIdentifier("settings.remoteHost.status")
            Button(String(localized: "Open Privacy › Screen Recording")) { open("Privacy_ScreenCapture") }
            Button(String(localized: "Open Privacy › Accessibility")) { open("Privacy_Accessibility") }
            if control.status == .notInBackground {
                Button(String(localized: "Open Login Items")) { SMAppService.openSystemSettingsLoginItems() }
            }
        } header: {
            Text("Remote Control")
        } footer: {
            footer
        }
        .onAppear { control.check() }
    }

    private var footer: Text {
        switch control.status {
        case .needsScreenRecording, .needsAccessibility:
            Text("Turn on Yorozu in System Settings. macOS may ask you to reopen Yorozu afterward.")
        case .notInBackground:
            Text("Turn on Yorozu in Login Items so that it comes back after you log in or restart.")
        case .notWakeable:
            Text("Remote control works while Yorozu is open, but your host can’t open Yorozu after you quit it. Yorozu keeps trying to save this setting.")
        case .markerLeft:
            Text("Remote control is off, but your host may still try to open Yorozu. Yorozu keeps trying to save this setting.")
        case .undetectable:
            Text("Direct connections are off on your host, so Yorozu can’t check whether it runs on this Mac. Turn this on only if it does.")
        case .off where control.place == .elsewhere:
            Text("Your host wasn’t found on this Mac. Remote control works only on the Mac that runs your host.")
        case .off, .notListening, .ready:
            Text("When the agent gets stuck, you can see and control this Mac from your iPhone or iPad. While this is on, Yorozu stays in the menu bar and opens when you log in.")
        }
    }

    private func open(_ pane: String) {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") { openURL(url) }
    }
}

struct RemoteHostPill: View {
    let control: RemoteHostControl
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        HStack(spacing: LayoutMetrics.inner) {
            Text("Control this Mac from your iPhone or iPad?").textStyle(.subheadline)
            Button(String(localized: "Enable")) {
                control.enable()
                guard control.status != .ready else { return }
                control.settingsTab = .host
                openSettings()
            }
            .accessibilityIdentifier("remoteHost.enable")
            Button(String(localized: "Dismiss"), systemImage: "xmark") { control.dismiss() }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("remoteHost.dismiss")
        }
        .padding(.horizontal, LayoutMetrics.stack)
        .padding(.vertical, LayoutMetrics.inner)
        .yorozuGlass(in: Capsule())
        .padding(LayoutMetrics.inner)
        .accessibilityElement(children: .contain)
    }
}

extension View {
    func remoteHostPill(_ control: RemoteHostControl) -> some View {
        VStack(alignment: .trailing, spacing: 0) {
            frame(maxWidth: .infinity, maxHeight: .infinity)
            if control.offersPill { RemoteHostPill(control: control) }
        }
    }
}

struct RemoteHostMenuLabel: View {
    let model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Image(systemName: "display")
            .accessibilityLabel(Text(verbatim: "Yorozu"))
            .onAppear {
                MenuBarMode.openWindow = { openWindow(id: mainWindowId) }
                MacUpdates.start(model: model)
            }
    }
}

struct RemoteHostMenu: View {
    let control: RemoteHostControl
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        Text("Remote Control: \(control.status.label)")
        Divider()
        Button(String(localized: "Open Yorozu")) { MenuBarMode.openApp() }
        Button(String(localized: "Remote Control Settings…")) {
            control.settingsTab = .host
            NSApp.activate()
            openSettings()
        }
        Divider()
        Button(String(localized: "Quit Yorozu")) { MenuBarMode.quit() }
    }
}
#endif
