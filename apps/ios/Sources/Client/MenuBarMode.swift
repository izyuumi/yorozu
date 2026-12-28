#if os(macOS)
import AppKit

enum QuitPolicy {
    enum Request { case user, menuBar, update, system }
    enum Decision { case hide, terminate }

    static func decide(_ request: Request, hostEnabled: Bool) -> Decision {
        request == .user && hostEnabled ? .hide : .terminate
    }
}

@MainActor
enum MenuBarMode {
    nonisolated static let flag = "--remote-host-background"

    static var background = false
    static var openWindow: (() -> Void)?
    static var quitting = QuitPolicy.Request.user

    nonisolated static func requested(_ arguments: [String] = CommandLine.arguments) -> Bool {
        arguments.dropFirst().contains(flag)
    }

    nonisolated static func staysHidden(background: Bool, hostEnabled: Bool) -> Bool { background && hostEnabled }

    nonisolated static func isQuit(_ event: NSAppleEventDescriptor?) -> Bool {
        event?.eventClass == AEEventClass(kCoreEventClass) && event?.eventID == AEEventID(kAEQuitApplication)
    }

    static func quitRequest(_ event: NSAppleEventDescriptor? = NSAppleEventManager.shared().currentAppleEvent) -> QuitPolicy.Request {
        quitting == .user && isQuit(event) ? .system : quitting
    }

    static func quit() {
        quitting = .menuBar
        NSApp.terminate(nil)
    }

    static func enter() {
        for window in NSApp.windows where window.canBecomeMain {
            if let sheet = window.attachedSheet { window.endSheet(sheet) }
            window.close()
        }
        NSApp.setActivationPolicy(.accessory)
        NSApp.hide(nil)
    }

    static func leave() {
        guard NSApp.activationPolicy() != .regular else { return }
        NSApp.setActivationPolicy(.regular)
        NSApp.unhide(nil)
        NSApp.activate()
    }

    static func openApp() {
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: .init())
    }

    static func showMainWindow() {
        leave()
        NSApp.activate()
        let window = NSApp.windows.first { $0.identifier?.rawValue.hasPrefix(mainWindowId) == true && ($0.isVisible || $0.isMiniaturized) }
        if let window { window.makeKeyAndOrderFront(nil) } else { openWindow?() }
    }
}
#endif
