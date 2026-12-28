#if os(macOS)
import AppKit
import ApplicationServices
import OSLog
import RemoteHostCore
import RemoteHostKit
import ServiceManagement
import YorozuWire

extension RemoteHostControl.System {
    @MainActor static let live: Self = {
        let service = RemoteHostService()
        return Self(
            screenRecording: { CGPreflightScreenCaptureAccess() },
            accessibility: { AXIsProcessTrusted() },
            requestScreenRecording: { _ = CGRequestScreenCaptureAccess() },
            requestAccessibility: { _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) },
            loginItem: { SMAppService.mainApp.status == .enabled },
            setLoginItem: { service.setLoginItem($0) },
            mark: { service.mark($0) },
            listen: { try service.listen(room: $0) },
            endSession: { service.server?.endSession($0) },
            stopListening: { service.stop() },
            turnedOff: { NSApp.setActivationPolicy(.regular) },
            probe: { await LocalPairing.hostAnswers(room: $0, port: $1) }
        )
    }()
}

@MainActor
private final class RemoteHostService {
    private(set) var server: RemoteHostServer?
    private var activity: (any NSObjectProtocol)?
    private let files = RemoteHostFiles(support: .applicationSupportDirectory, bundleId: Bundle.main.bundleIdentifier ?? "to.yumi.yorozu")
    private static let log = Logger(subsystem: "to.yumi.yorozu", category: "remote-host")

    private static var permitted: Bool { CGPreflightScreenCaptureAccess() && AXIsProcessTrusted() }

    func listen(room: String) throws {
        let server = RemoteHostServer(files: files, handlers: .init(
            verify: { nonce, pubkey, sig in Direct.verifyRemoteHost(room: room, nonce: nonce, pubkey: pubkey, sig: sig) },
            probe: { id, thumbnail in Self.permitted ? await Probe.run(thumbnail: thumbnail, id: id) : nil },
            session: { output in
                Self.permitted ? HostSession(output: { signal in MainActor.assumeIsolated { output(signal) } }) : nil
            }))
        try server.start()
        self.server = server
        activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Remote control host")
    }

    func stop() {
        server?.stop()
        server = nil
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        activity = nil
    }

    func setLoginItem(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            Self.log.error("login item \(on ? "on" : "off", privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func mark(_ room: String?) {
        guard let room else { return files.unmark() }
        do { try files.mark(room: room) } catch {
            Self.log.error("remote host marker failed: \(String(describing: error), privacy: .public)")
        }
    }
}
#endif
