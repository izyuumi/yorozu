import SwiftUI
import UserNotifications
import YorozuWire

enum NoticeHaptics {
    static let key = "noticeHaptics"
}

enum CommandReturnSends {
    static let key = "commandReturnSends"
}

struct SettingsView: View {
    private enum LocalRemoval { case forget, revoke }
    let model: AppModel
    #if os(macOS)
    let remoteHost: RemoteHostControl
    #endif
    var onUnpair: () -> Void = {}

    @AppStorage(NoticeHaptics.key) private var haptics = true
    @AppStorage(SpotlightIndexer.enabledKey) private var spotlight = true
    @AppStorage(Appearance.key) private var appearance = Appearance.system
    @AppStorage(Accent.key) private var accent = Accent.vermilion
    #if os(macOS)
    @AppStorage(CommandReturnSends.key) private var commandReturnSends = false
    #else
    @AppStorage(WidgetStore.previewsKey, store: WidgetStore.defaults) private var widgetPreviews = false
    @AppStorage(LiveActivitySetting.key) private var liveActivities = false
    #endif
    @State private var permission: UNAuthorizationStatus?
    @State private var renaming: DeviceInfo?
    @State private var deviceName = ""
    @State private var removing: DeviceInfo?
    @State private var localRemoval: LocalRemoval?
    @State private var addingDevice = false
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        content
        .sheet(isPresented: $addingDevice) { AddDeviceSheet(model: model) }
        .task(id: model.state == .ready) { model.refreshDevices() }
        .task(id: scenePhase) {
            guard !model.isDemo else { return }
            permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        }
        .alert("Rename Device", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }), presenting: renaming) { device in
            TextField("Device name", text: $deviceName)
            Button("Save") { model.renameDevice(device.id, to: deviceName) }
                .disabled(deviceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || deviceName.utf16.count > 64)
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog(String(localized: "Revoke access for this device?"),
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
            titleVisibility: .visible, presenting: removing) { device in
            Button(String(localized: "Revoke Access"), role: .destructive) { model.removeDevice(device.id) }
        } message: { _ in
            Text("It stops reaching the host and has to pair again.")
        }
        .confirmationDialog(localRemoval == .revoke ? String(localized: "Revoke this device’s access?") : String(localized: "Forget this device?"),
            isPresented: Binding(get: { localRemoval != nil }, set: { if !$0 { localRemoval = nil } }),
            titleVisibility: .visible, presenting: localRemoval) { removal in
            if removal == .revoke {
                Button(String(localized: "Revoke Access"), role: .destructive) {
                    onUnpair()
                    Task { await model.unpairEverywhere() }
                }
            } else {
                Button(String(localized: "Forget This Device"), role: .destructive) {
                    onUnpair()
                    model.unpair()
                }
            }
        } message: { removal in
            if removal == .revoke {
                Text("Asks the host to revoke access and clears the pairing and cached chats here.")
            } else {
                Text("Clears the pairing and cached chats here. It does not revoke access on the host.")
            }
        }
    }

    private var current: DeviceInfo? { model.devices?.first(where: \.current) }

    @ViewBuilder private var content: some View {
        #if os(macOS)
        TabView(selection: Binding(get: { model.isDemo && remoteHost.settingsTab == .host ? .general : remoteHost.settingsTab },
            set: { remoteHost.settingsTab = $0 })) {
            page { general }
                .tabItem { Label(String(localized: "General"), systemImage: "gearshape") }
                .tag(MacSettingsTab.general)
            page { deviceSections }
                .tabItem { Label(String(localized: "Devices"), systemImage: "laptopcomputer.and.iphone") }
                .tag(MacSettingsTab.devices)
            page { VoiceInputSection() }
                .tabItem { Label(String(localized: "Voice Input"), systemImage: "mic") }
                .tag(MacSettingsTab.voice)
            if !model.isDemo {
                page { host }
                    .tabItem { Label(String(localized: "Host"), systemImage: "server.rack") }
                    .tag(MacSettingsTab.host)
            }
            MacAboutTab(model: model)
                .tabItem { Label(String(localized: "About"), systemImage: "info.circle") }
                .tag(MacSettingsTab.about)
        }
        #else
        Form {
            Section {
                page(String(localized: "General"), systemImage: "gearshape") { general }
                page(String(localized: "Voice Input"), systemImage: "mic") { VoiceInputSection() }
                page(String(localized: "Devices"), systemImage: "laptopcomputer.and.iphone") { deviceSections }
                if !model.isDemo {
                    page(String(localized: "Host"), systemImage: "server.rack") { host }
                }
            }
            Section {
                page(String(localized: "About"), systemImage: "info.circle") { AboutSections(model: model) }
            }
        }
        .formStyle(.grouped)
        #endif
    }

    #if os(macOS)
    private func page(@ViewBuilder _ sections: () -> some View) -> some View {
        SettingsTab { sections() }
    }
    #else
    private func page(_ title: String, systemImage: String, @ViewBuilder _ sections: @escaping () -> some View) -> some View {
        NavigationLink {
            Form { sections() }
                .formStyle(.grouped)
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
        } label: {
            Label(title, systemImage: systemImage)
        }
    }
    #endif

    @ViewBuilder private var general: some View {
        looks
        if model.isDemo {
            Section {
                Label(String(localized: "Demo"), systemImage: "play.rectangle")
                Text("Sample conversations and scripted replies. No host connection; changes disappear when you exit.")
                Button(String(localized: "Exit Demo")) {
                    onUnpair()
                    model.exitDemo()
                }
                .accessibilityIdentifier("demo.exit")
            }
        } else {
            notifications
            siri
            #if os(iOS)
            widgets
            liveActivitySection
            #endif
        }
        #if os(macOS)
        Section {
            Toggle(String(localized: "Send with ⌘Return"), isOn: $commandReturnSends)
        } header: {
            Text("Send Key")
        } footer: {
            Text(commandReturnSends
                ? "Return adds a new line; ⌘Return sends."
                : "Return sends a one-line message. Shift-Return adds a new line, and once a message has several lines Return adds more; ⌘Return sends.")
        }
        #endif
    }

    @ViewBuilder private var deviceSections: some View {
        if model.isDemo || model.devicesAvailable { devices }
        if !model.isDemo {
            Section {
                Button(String(localized: "Forget This Device"), role: .destructive) { localRemoval = .forget }
                    .disabled(!model.paired)
                    .accessibilityIdentifier("settings.forgetDevice")
                if model.devicesAvailable {
                    Button(String(localized: "Revoke This Device’s Access"), role: .destructive) { localRemoval = .revoke }
                        .disabled(model.state != .ready || current == nil)
                        .accessibilityIdentifier("settings.revokeDevice")
                }
            } footer: {
                Text("Forget clears this device only. Revoke removes access on the host and requires a new pairing.")
            }
        }
    }

    private var notifications: some View {
        Section {
            LabeledContent(String(localized: "Notifications"), value: permissionText)
            if permission == .denied || permission == .notDetermined {
                Button(String(localized: "Open Notification Settings")) { openNotificationSettings() }
            }
            if model.devicesAvailable, let current {
                Toggle(String(localized: "Push from the Host"), isOn: Binding(get: { current.push }, set: { model.setPush($0, for: current.id) }))
                    .disabled(model.state != .ready)
            }
            #if os(iOS)
            Toggle(String(localized: "Haptic for In-App Notices"), isOn: $haptics)
            #endif
        } header: {
            Text("Notifications")
        } footer: {
            Text("While Yorozu is open, replies in other conversations show at the top of the screen instead of as notifications.")
        }
    }

    private var looks: some View {
        Section {
            Picker(String(localized: "Appearance"), selection: $appearance) {
                ForEach(Appearance.allCases) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("settings.appearance")
            LabeledContent(String(localized: "Accent Color")) {
                Text(accent.name).foregroundStyle(.secondary)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: controlTarget), spacing: LayoutMetrics.inner)], spacing: LayoutMetrics.inner) {
                ForEach(Accent.allCases) { choice in
                    AccentSwatch(accent: choice, selected: choice == accent) {
                        withAnimation(.snappy) { accent = choice }
                        model.publishWidgets()
                    }
                }
            }
            .padding(.vertical, LayoutMetrics.tight)
        } header: {
            Text("Appearance")
        }
    }

    #if os(iOS)
    private var widgets: some View {
        Section {
            Toggle(String(localized: "Show Message Previews in Widgets"), isOn: $widgetPreviews)
                .onChange(of: widgetPreviews) {
                    model.publishWidgets()
                    YorozuActivities.shared?.previewsChanged()
                }
        } header: {
            Text("Widgets")
        } footer: {
            Text("Widgets show conversation titles and unread counts, hidden on the Lock Screen until you unlock. Previews add the first line of the latest reply.")
        }
    }

    private var liveActivitySection: some View {
        Section {
            Toggle(String(localized: "Live Activities"), isOn: $liveActivities)
                .accessibilityIdentifier("settings.liveActivities")
                .onChange(of: liveActivities) { _, on in
                    if !on { YorozuActivities.shared?.disable() }
                }
        } header: {
            Text("Live Activities")
        } footer: {
            Text("Off by default. Shows running replies, recordings and approvals on the Lock Screen and in the Dynamic Island.")
        }
    }
    #endif

    private var siri: some View {
        Section {
            Toggle(String(localized: "Show Conversations in Siri and Search"), isOn: $spotlight)
                .onChange(of: spotlight) { Task { await SpotlightIndexer.shared?.sync() } }
        } header: {
            Text("Siri & Search")
        } footer: {
            Text("Siri and Spotlight can find conversations by their titles and recent messages. The index stays on this device and is removed when you unpair.")
        }
    }

    @ViewBuilder private var host: some View {
        Section {
            if let name = model.hostInfo?.name { LabeledContent(String(localized: "Name"), value: name) }
            if let agent = model.hostInfo?.agent { LabeledContent(String(localized: "Agent"), value: agent) }
            if let version = model.hostInfo?.hostVersion { LabeledContent(String(localized: "OpenClaw"), value: version) }
            if let app = model.hostInfo?.app { LabeledContent(String(localized: "Yorozu Plugin"), value: app) }
            LabeledContent(String(localized: "Status"), value: model.state.label)
            if let route = model.route {
                LabeledContent(String(localized: "Connection")) {
                    VStack(alignment: .trailing, spacing: LayoutMetrics.hair) {
                        Text(route.label)
                        if let at = model.routeChangedAt { Text(Self.switched(at)).textStyle(.caption) }
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("settings.connection")
            }
            LabeledContent(String(localized: "Relay"), value: model.pairing.flatMap { URL(string: $0.pairing.relayUrl)?.host() } ?? "")
            LabeledContent(String(localized: "Host Fingerprint"), value: model.fingerprint ?? "")
            if let at = model.pairing?.pairedAt {
                LabeledContent(String(localized: "Paired"), value: at.formatted(date: .abbreviated, time: .shortened))
            }
        } header: {
            Text("Host")
        }
        if let providers = model.signInSettings {
            Section {
                if providers.isEmpty {
                    Text(SignInHealth.noProblems).foregroundStyle(.secondary)
                }
                ForEach(providers, id: \.id) { SignInProviderRow(model: model, provider: $0, named: true) }
            } header: {
                Text("Model sign-in")
            }
        }
        #if os(macOS)
        RemoteHostSection(control: remoteHost)
        #endif
        localNetwork
    }

    private var localNetwork: some View {
        Section {
            Toggle(String(localized: "Direct on Local Network"), isOn: Binding(get: { model.localNetworkAllowed }, set: { on in
                Task { if on { await model.allowLocalNetwork() } else { model.disallowLocalNetwork() } }
            }))
            .accessibilityIdentifier("settings.localNetwork")
        } footer: {
            if model.localNetworkAllowed && model.localNetworkDenied {
                VStack(alignment: .leading, spacing: LayoutMetrics.inner) {
                    Text("Local Network access is off for Yorozu, so it connects through the relay or Tailscale.")
                    Button(String(localized: "Open Privacy › Local Network")) { openLocalNetworkSettings() }
                        .accessibilityIdentifier("settings.localNetwork.open")
                }
            } else {
                Text("Connects straight to your host when both are on the same network. Messages stay end-to-end encrypted.")
            }
        }
        .onAppear { model.readLocalNetwork() }
    }

    private var devices: some View {
        Section {
            if let devices = model.devices {
                ForEach(devices) { device in
                    VStack(alignment: .leading, spacing: LayoutMetrics.hair) {
                        HStack {
                            Text(device.name ?? String(localized: "Unknown device"))
                            if device.current { Text("This Device").textStyle(.caption).foregroundStyle(.secondary) }
                            if !model.isDemo {
                                Button("Rename Device", systemImage: "pencil") {
                                    deviceName = device.name ?? ""
                                    renaming = device
                                }
                                .labelStyle(.iconOnly)
                                .buttonStyle(.borderless)
                                .disabled(!model.canOrganize)
                            }
                        }
                        Text(Self.date(device.pairedAt), format: .dateTime.year().month().day())
                            .textStyle(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .badge(device.push ? nil : Text("Push off"))
                    .swipeActions {
                        if !model.isDemo, !device.current {
                            Button(String(localized: "Revoke Access"), role: .destructive) { removing = device }
                        }
                    }
                    .contextMenu {
                        if !model.isDemo, !device.current {
                            Button(String(localized: "Revoke Access…"), systemImage: "trash", role: .destructive) { removing = device }
                        }
                    }
                }
            } else if model.state == .ready {
                ProgressView()
            } else {
                Text(model.state.label).foregroundStyle(.secondary)
            }
            if let error = model.devicesError {
                Text(error).foregroundStyle(YorozuPalette.warning)
            }
            if model.inviteAvailable {
                Button(String(localized: "Add a Device…"), systemImage: "plus") { addingDevice = true }
                    .disabled(model.state != .ready)
            }
        } header: {
            Text("Paired Devices")
        } footer: {
            if model.isDemo {
                Text("This fictional device is for preview only. No host is paired.")
            } else {
                Text("A removed device stops reaching the host at once and has to pair again.")
            }
        }
    }

    private var permissionText: String {
        switch permission {
        case .authorized, .provisional, .ephemeral: String(localized: "Allowed")
        case .denied: String(localized: "Off")
        case .notDetermined: String(localized: "Not asked yet")
        default: ""
        }
    }

    private func openNotificationSettings() {
        #if os(iOS)
        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
        #else
        if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") { openURL(url) }
        #endif
    }

    private func openLocalNetworkSettings() {
        #if os(iOS)
        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
        #else
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork") { openURL(url) }
        #endif
    }

    private static func switched(_ at: Date) -> String {
        Calendar.current.isDateInToday(at)
            ? String(localized: "Since \(at.formatted(date: .omitted, time: .shortened))")
            : String(localized: "Switched \(at.formatted(.relative(presentation: .named)))")
    }

    private static func date(_ ms: Int64) -> Date { Date(timeIntervalSince1970: TimeInterval(ms) / 1000) }
}

#if os(macOS)
private struct SettingsTab<Content: View>: View {
    @ViewBuilder let content: Content
    @State private var contentHeight: CGFloat?
    private let windowChrome: CGFloat = 120

    var body: some View {
        Form { content }
            .formStyle(.grouped)
            .scrollBounceBehavior(.basedOnSize)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, height in
                contentHeight = height
            }
            .frame(width: LayoutMetrics.settingsWidth, height: contentHeight.map { min($0, maxHeight) })
    }

    private var maxHeight: CGFloat {
        (NSScreen.main?.visibleFrame.height ?? 800) - windowChrome
    }
}
#endif

private struct AccentSwatch: View {
    let accent: Accent
    let selected: Bool
    let pick: () -> Void
    private let circle: CGFloat = 30

    var body: some View {
        Button(action: pick) {
            Circle()
                .fill(accent.tint)
                .frame(width: circle, height: circle)
                .overlay {
                    if selected {
                        Image(systemName: "checkmark").textStyle(.caption, weight: .bold).foregroundStyle(.background)
                    }
                }
                .padding(LayoutMetrics.tight / 2)
                .overlay { Circle().strokeBorder(accent.tint, lineWidth: 2).opacity(selected ? 1 : 0) }
                .frame(width: controlTarget, height: controlTarget)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(accent.name))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

#if os(iOS)
struct SettingsSheet: View {
    let model: AppModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SettingsView(model: model) { dismiss() }
                .navigationTitle("Settings")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button(String(localized: "Done")) { dismiss() } }
                }
        }
        .onChange(of: model.requestedConversation) { _, convId in
            if convId != nil, convId == model.hostSignInId { dismiss() }
        }
    }
}
#endif
