import Foundation

public enum SystemApprovalDecision: String, Codable, Equatable, Sendable {
    case approveOnce = "allow-once"
    case deny
}

public struct SystemApprovalUpdate: Decodable, Equatable, Sendable {
    public enum Status: String, Decodable, Equatable, Sendable {
        case pending, applying, applied, denied, expired, cancelled
        case notApplied = "not-applied"
    }

    public let convId: String
    public let cardId: String
    public let revision: Int
    public let summary: String
    public let expiresAtMs: Int64
    public let status: Status

    public static func decode(_ event: WireEvent) -> Self? {
        guard case .unknown("system_approval", let data?) = event,
              let encoded = try? JSONEncoder().encode(data),
              let update = try? JSONDecoder().decode(Self.self, from: encoded),
              WireEvent.isId(update.convId),
              WireEvent.isId(update.cardId),
              update.revision > 0, update.revision <= 9_007_199_254_740_991,
              !update.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              update.summary.utf8.count <= 2_048,
              update.expiresAtMs > 0, update.expiresAtMs <= 9_007_199_254_740_991
        else { return nil }
        return update
    }

    var terminal: Bool {
        status != .pending && status != .applying
    }
}

public struct SystemApprovalCard: Equatable, Sendable {
    public private(set) var update: SystemApprovalUpdate
    public private(set) var awaitingConfirmation = false

    public init(_ update: SystemApprovalUpdate) {
        self.update = update
    }

    public func canDecide(at nowMs: Int64, connected: Bool) -> Bool {
        connected && !awaitingConfirmation && update.status == .pending && nowMs < update.expiresAtMs
    }

    public mutating func select(_ decision: SystemApprovalDecision, at nowMs: Int64, connected: Bool) -> WireEvent? {
        guard canDecide(at: nowMs, connected: connected) else { return nil }
        awaitingConfirmation = true
        return .unknown(kind: "system_approval_decision", data: .object([
            "convId": .string(update.convId),
            "cardId": .string(update.cardId),
            "decision": .string(decision.rawValue),
        ]))
    }

    public mutating func receive(_ next: SystemApprovalUpdate) {
        guard next.convId == update.convId, next.cardId == update.cardId,
              next.revision > update.revision, !update.terminal,
              update.status != .applying || next.status != .pending
        else { return }
        update = next
        if next.status != .pending { awaitingConfirmation = false }
    }
}
