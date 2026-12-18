import Foundation

public struct LiveGate: Equatable, Sendable {
    public enum Channel: Sendable { case connecting, open, closing, closed }
    public enum Change: Equatable, Sendable { case live, end }

    public private(set) var live = false
    private var connected = false
    private var open = false

    public init() {}

    public mutating func peerConnected() -> Change? {
        connected = true
        return promote()
    }

    public mutating func channel(_ state: Channel) -> Change? {
        switch state {
        case .connecting:
            return nil
        case .open:
            open = true
            return promote()
        case .closing, .closed:
            open = false
            return .end
        }
    }

    private mutating func promote() -> Change? {
        guard connected, open, !live else { return nil }
        live = true
        return .live
    }
}
