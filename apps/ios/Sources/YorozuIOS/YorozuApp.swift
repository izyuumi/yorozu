import SwiftUI

@main
struct YorozuApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate
    #else
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate
    #endif

    init() {
        FeatureTips.configure()
        #if os(macOS)
        AppDelegate.remoteHostSystem = .live
        MenuBarMode.background = MenuBarMode.requested()
        MacUpdates.restoreBackground()
        #endif
    }

    private var root: some View {
        #if os(macOS)
        RootView(model: delegate.model, remoteHost: delegate.remoteHost)
        #else
        RootView(model: delegate.model)
        #endif
    }

    var body: some Scene {
        #if os(macOS)
        mainWindow
            .defaultLaunchBehavior(MenuBarMode.background ? .suppressed : .automatic)
            .restorationBehavior(MenuBarMode.background ? .disabled : .automatic)
            .commands { ZoomCommands() }
        MenuBarExtra(isInserted: Binding(get: { delegate.remoteHost.enabled }, set: { _ in })) {
            RemoteHostMenu(control: delegate.remoteHost)
        } label: {
            RemoteHostMenuLabel(model: delegate.model)
        }
        Settings {
            SettingsView(model: delegate.model, remoteHost: delegate.remoteHost)
                .yorozuTint()
                .zoomable()
        }
        .commands { MacAppCommands(model: delegate.model) }
        #else
        mainWindow
            .commands { ZoomCommands() }
        #endif
    }

    private var mainWindow: some Scene {
        WindowGroup(id: mainWindowId) {
            root
                .zoomable()
                #if DEBUG
                .task {
                    if DemoData.longChatCount != nil, delegate.model.isDemo {
                        if DemoData.seedsDraft { delegate.model.drafts.set(DemoData.seededDraft, for: DemoData.longChatID) }
                        try? await Task.sleep(for: .milliseconds(DemoData.openDelayMilliseconds))
                        delegate.model.requestedConversation = DemoData.longChatID
                    }
                }
                #endif
                #if os(macOS)
                .task(id: delegate.model.isDemo) {
                    guard !delegate.model.isDemo else { return }
                    MacUpdates.start(model: delegate.model)
                }
                .frame(minWidth: LayoutMetrics.windowMinWidth, minHeight: LayoutMetrics.windowMinHeight)
                .onAppear { MenuBarMode.leave() }
                #endif
        }
    }
}
