import CoreGraphics
import Foundation
import ImageIO
import YorozuWire

struct RemoteBubble: Equatable, Identifiable {
    enum Phase: Equatable { case pending, connecting, live, ended, failed, locked }

    let sessionId: String
    let convId: String
    var phase: Phase
    var token: String?
    var expiresAt: Int64?
    var thumbnail: Data?
    var width: Int?
    var height: Int?
    var reason: String?
    var mine = false
    var owned = false
    let receivedAt: Int64

    var id: String { sessionId }
    var tappable: Bool { phase == .pending && token != nil && thumbnail != nil }
    var running: Bool { [.pending, .connecting, .live].contains(phase) }
    var videoAspect: CGFloat? {
        guard let width, let height, width > 0, height > 0 else { return nil }
        return CGFloat(width) / CGFloat(height)
    }

    static func image(_ data: Data?) -> CGImage? {
        data.flatMap { CGImageSourceCreateWithData($0 as CFData, nil) }.flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
    }
}

struct RemoteControlStore: Equatable {
    static let maxBubbles = 32
    static let maxQueued = 64

    private(set) var bubbles: [String: RemoteBubble] = [:]
    private(set) var viewing: String?
    private var offer: RemoteSignal?
    private var queued: [RemoteSignal] = []
    #if os(macOS)
    private var forgotten: Set<String> = []

    var active: Bool { !forgotten.isEmpty || bubbles.values.contains(where: \.running) }
    #endif

    func bubbles(in convId: String) -> [RemoteBubble] {
        bubbles.values.filter { $0.convId == convId }.sorted { ($0.receivedAt, $0.sessionId) < ($1.receivedAt, $1.sessionId) }
    }

    var viewed: RemoteBubble? { viewing.flatMap { bubbles[$0] } }

    func mediaAllowed(_ sessionId: String) -> Bool {
        viewing == sessionId && bubbles[sessionId].map { $0.mine && [.connecting, .live].contains($0.phase) } == true
    }

    @discardableResult
    mutating func receive(_ session: RemoteSession, now: Int64) -> Bool {
        guard let state = session.state else { return false }
        let phase: RemoteBubble.Phase = switch state {
        case .pending: .pending
        case .live: .live
        case .ended: .ended
        case .failed: .failed
        case .locked: .locked
        }
        #if os(macOS)
        if ![.pending, .live].contains(phase) { forgotten.remove(session.sessionId) }
        #endif
        let thumbnail = session.thumbnailData.flatMap { RemoteBubble.image($0) == nil ? nil : $0 }
        guard var bubble = bubbles[session.sessionId] else {
            insert(RemoteBubble(sessionId: session.sessionId, convId: session.convId, phase: phase,
                token: phase == .pending ? session.token : nil, expiresAt: session.expiresAt, thumbnail: thumbnail,
                width: session.width, height: session.height, reason: session.reason, receivedAt: now))
            return true
        }
        guard bubble.convId == session.convId else { return false }
        if phase == .pending, bubble.phase != .pending { return false }
        if phase == .live, !bubble.running { return false }
        if phase == .failed, session.reason == "token_replayed", bubble.owned { return false }
        bubble.phase = phase
        if phase != .pending { bubble.token = nil }
        if let reason = session.reason { bubble.reason = reason }
        if bubble.thumbnail == nil { bubble.thumbnail = thumbnail }
        bubbles[session.sessionId] = bubble
        if !bubble.running, viewing == bubble.sessionId { stopViewing() }
        return true
    }

    mutating func tap(_ sessionId: String, now: Int64) -> RemoteSession? {
        guard var bubble = bubbles[sessionId], bubble.tappable, let token = bubble.token else { return nil }
        if let expiresAt = bubble.expiresAt, expiresAt <= now {
            bubble.phase = .ended
            bubble.token = nil
            bubble.reason = "expired"
            bubbles[sessionId] = bubble
            return nil
        }
        bubble.phase = .connecting
        bubble.token = nil
        bubble.mine = true
        bubbles[sessionId] = bubble
        viewing = sessionId
        offer = nil
        queued.removeAll()
        return .start(convId: bubble.convId, sessionId: sessionId, token: token)
    }

    mutating func view(_ sessionId: String) {
        guard let bubble = bubbles[sessionId], bubble.mine, [.connecting, .live].contains(bubble.phase) else { return }
        viewing = sessionId
    }

    mutating func confirm(_ sessionId: String) {
        guard let bubble = bubbles[sessionId], bubble.mine, [.connecting, .live].contains(bubble.phase) else { return }
        bubbles[sessionId]?.owned = true
    }

    mutating func connectFailed(_ sessionId: String, reason: String) {
        guard bubbles[sessionId]?.phase == .connecting else { return }
        bubbles[sessionId]?.phase = .failed
        bubbles[sessionId]?.reason = reason
        if viewing == sessionId { stopViewing() }
    }

    mutating func sessionLost() {
        for (id, bubble) in bubbles where bubble.running {
            bubbles[id]?.phase = bubble.phase == .connecting ? .failed : .ended
            bubbles[id]?.token = nil
            bubbles[id]?.reason = bubble.phase == .pending ? "expired" : "disconnected"
        }
        #if os(macOS)
        forgotten.removeAll()
        #endif
        stopViewing()
    }

    mutating func end(_ sessionId: String) -> RemoteSession? {
        guard var bubble = bubbles[sessionId], bubble.running, bubble.phase == .pending || bubble.mine else { return nil }
        bubble.phase = .ended
        bubble.token = nil
        bubble.reason = bubble.reason ?? "user"
        bubbles[sessionId] = bubble
        if viewing == sessionId { stopViewing() }
        return .end(convId: bubble.convId, sessionId: sessionId)
    }

    mutating func stopViewing() {
        viewing = nil
        offer = nil
        queued.removeAll()
    }

    @discardableResult
    mutating func queue(_ signal: RemoteSignal) -> Bool {
        guard mediaAllowed(signal.sessionId) else { return false }
        if signal.type == .offer {
            offer = signal
            return true
        }
        guard queued.count < Self.maxQueued else { return false }
        queued.append(signal)
        return true
    }

    mutating func drain(_ sessionId: String) -> [RemoteSignal] {
        guard mediaAllowed(sessionId) else { return [] }
        defer {
            offer = nil
            queued.removeAll()
        }
        return ([offer].compactMap { $0 } + queued).filter { $0.sessionId == sessionId }
    }

    @discardableResult
    mutating func expire(now: Int64) -> Bool {
        var changed = false
        for (id, bubble) in bubbles where bubble.phase == .pending && (bubble.expiresAt.map { $0 <= now } ?? false) {
            bubbles[id]?.phase = .ended
            bubbles[id]?.token = nil
            bubbles[id]?.reason = "expired"
            changed = true
        }
        return changed
    }

    mutating func forget(convId: String) {
        #if os(macOS)
        forgotten.formUnion(bubbles.values.filter { $0.convId == convId && $0.running }.map(\.sessionId))
        #endif
        bubbles = bubbles.filter { $0.value.convId != convId }
        if let viewing, bubbles[viewing] == nil { stopViewing() }
    }

    private mutating func insert(_ bubble: RemoteBubble) {
        bubbles[bubble.sessionId] = bubble
        while bubbles.count > Self.maxBubbles {
            let oldest = bubbles.values.filter { !$0.running }.min { $0.receivedAt < $1.receivedAt }
                ?? bubbles.values.min { $0.receivedAt < $1.receivedAt }
            guard let oldest, oldest.sessionId != viewing else { break }
            bubbles[oldest.sessionId] = nil
        }
    }
}

struct RemoteClickCounter {
    static let interval: TimeInterval = 0.4
    static let slop: CGFloat = 0.02

    private var last: (at: TimeInterval, point: CGPoint, count: Int)?

    mutating func count(at point: CGPoint, time: TimeInterval) -> Int {
        var count = 1
        if let last, time - last.at < Self.interval, hypot(last.point.x - point.x, last.point.y - point.y) < Self.slop {
            count = min(last.count + 1, 3)
        }
        last = (time, point, count)
        return count
    }
}

struct RemoteScroller {
    private var origin: CGPoint?
    private var last = CGPoint.zero

    mutating func begin(at point: CGPoint?) {
        origin = point
        last = .zero
    }

    mutating func change(_ translation: CGPoint) -> RemoteInput? {
        guard let origin else { return nil }
        defer { last = translation }
        return .scroll(x: origin.x, y: origin.y, dx: translation.x - last.x, dy: translation.y - last.y)
    }

    mutating func end() {
        origin = nil
    }
}

enum RemoteGeometry {
    static func fitted(video aspect: CGFloat, in size: CGSize) -> CGRect {
        guard aspect > 0, size.width > 0, size.height > 0 else { return .zero }
        let width = min(size.width, size.height * aspect)
        let height = width / aspect
        return CGRect(x: (size.width - width) / 2, y: (size.height - height) / 2, width: width, height: height)
    }

    static func normalized(_ point: CGPoint, video aspect: CGFloat, in size: CGSize) -> CGPoint? {
        let frame = fitted(video: aspect, in: size)
        guard frame.width > 0, frame.height > 0, frame.insetBy(dx: -0.5, dy: -0.5).contains(point) else { return nil }
        return CGPoint(x: min(max((point.x - frame.minX) / frame.width, 0), 1), y: min(max((point.y - frame.minY) / frame.height, 0), 1))
    }
}
