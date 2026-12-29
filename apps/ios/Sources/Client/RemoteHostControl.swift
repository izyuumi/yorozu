#if os(macOS)
import Foundation
import Observation
import OSLog
import YorozuWire

enum MacSettingsTab { case general, devices, voice, host, about }

@MainActor @Observable
final class RemoteHostControl {
    struct Host: Equatable {
        var known = false
        var room: String?
        var route: DirectRoute?
        var direct: Bool?
        var port = Direct.port
        var ready = false
    }

    enum Place: Equatable { case unknown, thisMac, elsewhere, undetectable }

    enum Status: Equatable, CaseIterable {
        case off, undetectable, needsScreenRecording, needsAccessibility, notListening, notWakeable, markerLeft, notInBackground, ready
    }

    struct System {
        var screenRecording: () -> Bool = { false }
        var accessibility: () -> Bool = { false }
        var requestScreenRecording: () -> Void = {}
        var requestAccessibility: () -> Void = {}
        var loginItem: () -> Bool = { false }
        var setLoginItem: (Bool) -> Void = { _ in }
        var mark: (String?) throws -> Void = { _ in }
        var listen: (String) throws -> Void = { _ in }
        var endSession: (String) -> Void = { _ in }
        var stopListening: () -> Void = {}
        var turnedOff: () -> Void = {}
        var probe: (String, Int) async -> Bool = { _, _ in false }
    }

    static let enabledKey = "remoteHostEnabledRoom"
    static let dismissedKey = "remoteHostDismissedRoom"
    static let pollInterval: Duration = .seconds(5)

    var settingsTab = MacSettingsTab.general
    private(set) var place = Place.unknown
    private var host = Host()
    private var enabledRoom: String?
    private var dismissedRoom: String?
    private var screenRecording = false
    private var accessibility = false
    private var inBackground = false
    private var listening = false
    private var markerFailed = false
    @ObservationIgnored private var marked: Bool?
    @ObservationIgnored private var detection: Task<Void, Never>?
    @ObservationIgnored private var poller: Task<Void, Never>?
    @ObservationIgnored private let system: System
    @ObservationIgnored private let defaults: UserDefaults
    private static let log = Logger(subsystem: "to.yumi.yorozu", category: "remote-host")

    init(system: System, defaults: UserDefaults = .standard) {
        self.system = system
        self.defaults = defaults
        enabledRoom = defaults.string(forKey: Self.enabledKey)
        dismissedRoom = defaults.string(forKey: Self.dismissedKey)
    }

    var enabled: Bool { host.room != nil && enabledRoom == host.room }
    var canEnable: Bool { host.room != nil && place != .elsewhere }
    var offersPill: Bool { place == .thisMac && host.room != nil && !enabled && dismissedRoom != host.room }

    var status: Status {
        guard enabled else {
            if markerFailed { return .markerLeft }
            return place == .undetectable ? .undetectable : .off
        }
        if !screenRecording { return .needsScreenRecording }
        if !accessibility { return .needsAccessibility }
        if !listening { return .notListening }
        if markerFailed { return .notWakeable }
        return inBackground ? .ready : .notInBackground
    }

    static func place(route: DirectRoute?, direct: Bool?, answered: Bool) -> Place {
        if route == .thisMac || answered { return .thisMac }
        switch direct {
        case true?: return .elsewhere
        case false?: return .undetectable
        case nil: return .unknown
        }
    }

    func follow(_ model: AppModel) {
        let host = withObservationTracking { Host(model) } onChange: { [weak self, weak model] in
            Task { @MainActor in
                if let self, let model { self.follow(model) }
            }
        }
        update(host)
    }

    func update(_ new: Host) {
        guard new != host else { return }
        host = new
        if host.known, enabledRoom != nil, enabledRoom != host.room { return turnOff() }
        check()
        detect()
    }

    func detect() {
        detection?.cancel()
        guard let room = host.room else { return place = .unknown }
        guard host.route != .thisMac else { return place = .thisMac }
        detection = Task { [host, system] in
            let answered = await system.probe(room, host.port)
            guard !Task.isCancelled else { return }
            place = Self.place(route: host.route, direct: host.direct, answered: answered)
        }
    }

    func enable() {
        guard canEnable, let room = host.room else { return }
        enabledRoom = room
        defaults.set(room, forKey: Self.enabledKey)
        system.setLoginItem(true)
        check()
        if !screenRecording { system.requestScreenRecording() }
        if !accessibility { system.requestAccessibility() }
    }

    func disable() {
        guard enabled else { return }
        turnOff()
    }

    func dismiss() {
        dismissedRoom = host.room
        defaults.set(host.room, forKey: Self.dismissedKey)
    }

    func check() {
        syncMarker()
        guard enabled, let room = host.room else {
            stop()
            if markerFailed { poll() }
            return
        }
        let permitted = screenRecording && accessibility
        screenRecording = system.screenRecording()
        accessibility = system.accessibility()
        inBackground = system.loginItem()
        if permitted, !screenRecording || !accessibility { system.endSession("permission") }
        if !listening {
            do {
                try system.listen(room)
                listening = true
            } catch {
                Self.log.error("remote host socket failed: \(String(describing: error), privacy: .public)")
            }
        }
        poll()
    }

    private func syncMarker() {
        guard host.known, marked != enabled else { return }
        do {
            try system.mark(enabled ? host.room : nil)
            marked = enabled
            markerFailed = false
        } catch {
            marked = nil
            markerFailed = true
            Self.log.error("remote host marker failed: \(String(describing: error), privacy: .public)")
        }
    }

    private func poll() {
        guard poller == nil else { return }
        poller = Task { [weak self] in
            while true {
                try? await Task.sleep(for: Self.pollInterval)
                guard !Task.isCancelled, let self else { return }
                self.check()
            }
        }
    }

    func stop() {
        poller?.cancel()
        poller = nil
        guard listening else { return }
        listening = false
        system.stopListening()
    }

    private func turnOff() {
        enabledRoom = nil
        defaults.removeObject(forKey: Self.enabledKey)
        system.setLoginItem(false)
        system.turnedOff()
        check()
        detect()
    }
}

extension RemoteHostControl.Host {
    @MainActor init(_ model: AppModel) {
        let pairing = model.pairing
        guard !model.isDemo, !model.pairingUnread else { return }
        known = true
        guard model.paired, let room = pairing?.pairing.roomId else { return }
        self.room = room
        route = model.route
        direct = model.hostInfo.map { $0.capabilities.contains(Direct.capability) }
        port = DirectHintStore().load(room: room)?.port ?? Direct.port
        ready = model.state == .ready
    }
}
#endif
