#if os(macOS)
import AppKit
import Combine
import Sparkle
import SwiftUI

@MainActor
enum MacUpdates {
    private static let configuredKey = "YorozuUpdatesConfigured"
    private static weak var model: AppModel?

    static let controller: SPUStandardUpdaterController? = {
        guard Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") != nil else { return nil }
        let controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: delegate, userDriverDelegate: nil)
        if !UserDefaults.standard.bool(forKey: configuredKey) {
            controller.updater.automaticallyChecksForUpdates = true
            controller.updater.automaticallyDownloadsUpdates = true
            controller.updater.updateCheckInterval = 3600
            UserDefaults.standard.set(true, forKey: configuredKey)
        }
        return controller
    }()

    static func start(model: AppModel) {
        self.model = model
        guard !model.isDemo else { return }
        _ = controller
        guard inputMonitor == nil else { return }
        lastInput = Date()
        inputMonitor = NSEvent.addLocalMonitorForEvents(
            matching: [.keyDown, .flagsChanged, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseUp, .rightMouseUp, .otherMouseUp,
                       .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .mouseMoved]) { event in
            lastInput = Date()
            return event
        }
    }

    private static let relaunchKey = "YorozuUpdateRelaunch"
    private static var build: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "" }
    private static var lastInput = Date.distantPast
    private static var inputMonitor: Any?
    private static var poller: Task<Void, Never>?

    private static let idle = IdleUpdate(inputs: {
        guard let model, let updater = controller?.updater else {
            return .init(automatic: false, agentIdle: false, lastInput: lastInput, draft: false, remote: false)
        }
        return model.idleUpdateInputs(automatic: updater.automaticallyDownloadsUpdates, lastInput: lastInput)
    })

    private static func updateReady(_ install: @escaping () -> Void) {
        idle.ready {
            if NSApp.activationPolicy() == .accessory {
                UserDefaults.standard.set(["menubar", build], forKey: relaunchKey)
            } else if NSApp.isActive {
                UserDefaults.standard.removeObject(forKey: relaunchKey)
            } else {
                UserDefaults.standard.set([NSApp.isHidden ? "hidden" : "background", build], forKey: relaunchKey)
            }
            MenuBarMode.quitting = .update
            install()
        }
        poller?.cancel()
        poller = Task {
            while !Task.isCancelled, idle.waiting {
                idle.poll()
                try? await Task.sleep(for: IdleUpdate.pollInterval)
            }
        }
    }

    static func restoreBackground() {
        guard let saved = UserDefaults.standard.stringArray(forKey: relaunchKey) else { return }
        UserDefaults.standard.removeObject(forKey: relaunchKey)
        guard saved.count == 2, saved[1] != build else { return }
        guard saved[0] != "menubar" else { return MenuBarMode.background = true }
        let front = NSWorkspace.shared.frontmostApplication
        relaunched = NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification).first().sink { _ in
            relaunched = nil
            if saved[0] == "background", let front, front != .current, !front.isTerminated, front.activate() { return }
            NSApp.hide(nil)
        }
        Task {
            try? await Task.sleep(for: restoreWindow)
            relaunched = nil
        }
    }

    private static let restoreWindow: Duration = .seconds(10)
    private static var relaunched: AnyCancellable?

    static func checkForUpdates() { controller?.checkForUpdates(nil) }

    nonisolated static let betaKey = "YorozuBetaUpdates"
    nonisolated static let betaFeedURL = "https://yorozu.yumi.to/beta/appcast.xml"

    static func betaChanged() { controller?.updater.checkForUpdatesInBackground() }

    @Observable final class Status {
        var lastCheck: Date?
        var message: String?
    }

    static let status = Status()

    private static let delegate = Delegate()

    private final class Delegate: NSObject, SPUUpdaterDelegate {
        func feedURLString(for updater: SPUUpdater) -> String? {
            UserDefaults.standard.bool(forKey: MacUpdates.betaKey) ? MacUpdates.betaFeedURL : nil
        }

        func updater(_ updater: SPUUpdater, mayPerform updateCheck: SPUUpdateCheck) throws {
            try allowUpdates()
        }

        func updater(_ updater: SPUUpdater, shouldProceedWithUpdate item: SUAppcastItem, updateCheck: SPUUpdateCheck) throws {
            try allowUpdates()
        }

        func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                     immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
            guard updater.automaticallyDownloadsUpdates else { return false }
            nonisolated(unsafe) let install = immediateInstallHandler
            MainActor.assumeIsolated { MacUpdates.updateReady(install) }
            return true
        }

        func updaterWillRelaunchApplication(_ updater: SPUUpdater) {
            MainActor.assumeIsolated { MenuBarMode.quitting = .update }
        }

        func updater(_ updater: SPUUpdater, didAbortWithError error: any Error) {
            MainActor.assumeIsolated {
                if MenuBarMode.quitting == .update { MenuBarMode.quitting = .user }
            }
        }

        func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
            MainActor.assumeIsolated { MacUpdates.status.message = String(localized: "You’re up to date.") }
        }

        func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
            let version = item.displayVersionString
            MainActor.assumeIsolated { MacUpdates.status.message = String(localized: "Version \(version) is available.") }
        }

        func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
            let date = updater.lastUpdateCheckDate
            let failure = (error as NSError?).flatMap { $0.code == 1001 ? nil : $0.localizedDescription }
            MainActor.assumeIsolated {
                MacUpdates.status.lastCheck = date
                if let failure { MacUpdates.status.message = failure }
            }
        }

        private func allowUpdates() throws {
            if MacUpdates.model?.isDemo == true {
                throw NSError(domain: "YorozuDemo", code: 1,
                    userInfo: [NSLocalizedDescriptionKey: String(localized: "Exit demo mode before checking for updates.")])
            }
        }
    }
}

struct MacAppCommands: Commands {
    let model: AppModel

    var body: some Commands {
        CommandGroup(replacing: .appInfo) {
            Button(String(localized: "About Yorozu")) {
                let build = Bundle.main.object(forInfoDictionaryKey: "YorozuBuild") as? String ?? ""
                NSApp.orderFrontStandardAboutPanel(options: [.version: build])
            }
            Button(String(localized: "Check for Updates…")) { MacUpdates.checkForUpdates() }
                .disabled(model.isDemo || MacUpdates.controller == nil)
        }
    }
}
#endif
