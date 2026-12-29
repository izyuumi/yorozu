#if os(macOS)
import Foundation

@MainActor
final class IdleUpdate {
    static let quietInput: TimeInterval = 5 * 60
    static let pollInterval: Duration = .seconds(30)
    static let unseenRemote: Int64 = (120 + 30 + 30 * 60) * 1000

    struct Inputs {
        var automatic: Bool
        var agentIdle: Bool
        var lastInput: Date
        var draft: Bool
        var remote: Bool
    }

    private let now: () -> Date
    private let inputs: () -> Inputs
    private var install: (() -> Void)?
    private var calm = false

    init(now: @escaping () -> Date = { Date() }, inputs: @escaping () -> Inputs) {
        self.now = now
        self.inputs = inputs
    }

    func ready(_ install: @escaping () -> Void) {
        self.install = install
        calm = false
    }

    var waiting: Bool { install != nil }

    @discardableResult
    func poll() -> Bool {
        let inputs = inputs()
        if !inputs.automatic { install = nil }
        let idle = inputs.automatic && inputs.agentIdle && !inputs.draft && !inputs.remote
            && now().timeIntervalSince(inputs.lastInput) >= Self.quietInput
        guard let install, idle, calm else {
            calm = idle
            return false
        }
        self.install = nil
        install()
        return true
    }
}

extension AppModel {
    var agentIdle: Bool {
        guard !isDemo, typing.isEmpty, awaitingReply.isEmpty else { return false }
        if (pairing == nil && !pairingUnread) || state == .updateRequired || state == .unpaired { return true }
        return state == .ready && sessionLive && (!hostReports || hostState?.turns.isEmpty == true)
    }

    func idleUpdateInputs(automatic: Bool, lastInput: Date, voice: VoiceSends? = nil) -> IdleUpdate.Inputs {
        let voiceHeld = (voice ?? .shared).pending.contains { convId, clips in
            clips.contains { $0.failure == nil || conversations[convId] != nil || onScreen.contains(convId) }
        }
        let unseenRemote = pairing != nil && state == .ready && remoteAvailable && now() < remoteUnseenUntil
        return .init(automatic: automatic, agentIdle: agentIdle, lastInput: lastInput,
            draft: !unsentComposers.isEmpty || !attachmentDrafts.isEmpty || voiceHeld,
            remote: remote.active || (hostReports ? hostState?.remote != nil : unseenRemote))
    }
}
#endif
