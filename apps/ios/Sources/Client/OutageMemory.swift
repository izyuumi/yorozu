import YorozuWire

struct OutageMemory: Equatable {
    enum Link: Equatable { case running, stoppedByApp }

    private(set) var link: Link = .running
    private(set) var outage: RelayConnection.State?
    private var absorbStop = false

    mutating func appStops() {
        if link == .running { absorbStop = true }
        link = .stoppedByApp
    }

    mutating func appRuns() { link = .running }

    mutating func apply(_ state: RelayConnection.State) {
        switch state {
        case .hostOffline:
            if link == .running { outage = state }
        case .offline:
            if absorbStop { absorbStop = false }
            else if link == .running { outage = state }
        case .connecting, .handshaking:
            break
        default:
            outage = nil
            absorbStop = false
        }
    }

    mutating func reset() { self = OutageMemory() }
}
