import Foundation

public struct RemoteSession: Codable, Equatable, Sendable {
    public static let capability = "remote-control"

    public enum State: String, Codable, Sendable { case pending, live, ended, failed, locked }
    public enum Action: String, Codable, Sendable { case start, end }

    public var convId: String
    public var sessionId: String
    public var state: State?
    public var action: Action?
    public var token: String?
    public var expiresAt: Int64?
    public var thumbnail: String?
    public var width: Int?
    public var height: Int?
    public var reason: String?

    public init(convId: String, sessionId: String, state: State? = nil, action: Action? = nil, token: String? = nil,
        expiresAt: Int64? = nil, thumbnail: String? = nil, width: Int? = nil, height: Int? = nil, reason: String? = nil) {
        self.convId = convId
        self.sessionId = sessionId
        self.state = state
        self.action = action
        self.token = token
        self.expiresAt = expiresAt
        self.thumbnail = thumbnail
        self.width = width
        self.height = height
        self.reason = reason
    }

    public static func start(convId: String, sessionId: String, token: String) -> RemoteSession {
        RemoteSession(convId: convId, sessionId: sessionId, action: .start, token: token)
    }

    public static func end(convId: String, sessionId: String) -> RemoteSession {
        RemoteSession(convId: convId, sessionId: sessionId, action: .end)
    }

    public var thumbnailData: Data? { thumbnail.flatMap { Data(base64Encoded: $0) } }

    var valid: Bool {
        WireEvent.isId(convId) && WireEvent.isId(sessionId) && (state == nil) != (action == nil)
            && token.map(Self.isToken) ?? true && (reason?.count ?? 0) <= 64
    }

    static func isToken(_ token: String) -> Bool {
        token.utf8.count == 43 && token.utf8.allSatisfy { $0.isBase64URL }
    }
}

public struct HostState: Codable, Equatable, Sendable {
    public static let capability = "host-state"

    public var turns: [String]
    public var remote: String?

    public init(turns: [String] = [], remote: String? = nil) {
        self.turns = turns
        self.remote = remote
    }
}

public struct RemoteSignal: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable { case offer, answer, ice }

    public var sessionId: String
    public var type: Kind
    public var sdp: String?
    public var candidate: String?
    public var sdpMid: String?
    public var sdpMLineIndex: Int?

    public init(sessionId: String, type: Kind, sdp: String? = nil, candidate: String? = nil, sdpMid: String? = nil, sdpMLineIndex: Int? = nil) {
        self.sessionId = sessionId
        self.type = type
        self.sdp = sdp
        self.candidate = candidate
        self.sdpMid = sdpMid
        self.sdpMLineIndex = sdpMLineIndex
    }

    var valid: Bool {
        guard WireEvent.isId(sessionId) else { return false }
        return type == .ice ? candidate?.isEmpty == false : sdp?.isEmpty == false
    }
}

public enum RemoteInput: Equatable, Sendable, Codable {
    public enum Button: String, Codable, Sendable { case left, right }
    public enum Modifier: String, Codable, Sendable, CaseIterable { case shift, control, option, command }
    public enum Key: String, Codable, Sendable, CaseIterable {
        case `return`, tab, space, delete, forwardDelete, escape, left, right, up, down, home, end, pageUp, pageDown
    }

    case move(x: Double, y: Double)
    case down(x: Double, y: Double, button: Button)
    case up(x: Double, y: Double, button: Button)
    case click(x: Double, y: Double, button: Button, count: Int)
    case scroll(x: Double, y: Double, dx: Double, dy: Double)
    case key(Key, down: Bool, modifiers: [Modifier])
    case text(String)

    public static let channel = "input"
    public static let maxText = 4096
    public static let maxMessage = 16 * 1024

    public static func fits(_ text: String) -> Bool {
        !text.isEmpty && text.utf16.count <= maxText && ((try? RemoteInput.text(text).encoded().count) ?? .max) <= maxMessage
    }

    private enum Keys: String, CodingKey { case type, x, y, button, count, dx, dy, key, down, modifiers, text }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let point = { (try c.decode(Double.self, forKey: .x), try c.decode(Double.self, forKey: .y)) }
        switch try c.decode(String.self, forKey: .type) {
        case "move":
            let (x, y) = try point()
            self = .move(x: x, y: y)
        case "down":
            let (x, y) = try point()
            self = .down(x: x, y: y, button: try c.decode(Button.self, forKey: .button))
        case "up":
            let (x, y) = try point()
            self = .up(x: x, y: y, button: try c.decode(Button.self, forKey: .button))
        case "click":
            let (x, y) = try point()
            self = .click(x: x, y: y, button: try c.decode(Button.self, forKey: .button), count: try c.decode(Int.self, forKey: .count))
        case "scroll":
            let (x, y) = try point()
            self = .scroll(x: x, y: y, dx: try c.decode(Double.self, forKey: .dx), dy: try c.decode(Double.self, forKey: .dy))
        case "key":
            self = .key(try c.decode(Key.self, forKey: .key), down: try c.decode(Bool.self, forKey: .down),
                modifiers: try c.decodeIfPresent([Modifier].self, forKey: .modifiers) ?? [])
        case "text":
            self = .text(try c.decode(String.self, forKey: .text))
        default:
            throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown input")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        func point(_ type: String, _ x: Double, _ y: Double) throws {
            try c.encode(type, forKey: .type)
            try c.encode(Self.clamp(x), forKey: .x)
            try c.encode(Self.clamp(y), forKey: .y)
        }
        switch self {
        case .move(let x, let y):
            try point("move", x, y)
        case .down(let x, let y, let button):
            try point("down", x, y)
            try c.encode(button, forKey: .button)
        case .up(let x, let y, let button):
            try point("up", x, y)
            try c.encode(button, forKey: .button)
        case .click(let x, let y, let button, let count):
            try point("click", x, y)
            try c.encode(button, forKey: .button)
            try c.encode(min(max(count, 1), 3), forKey: .count)
        case .scroll(let x, let y, let dx, let dy):
            try point("scroll", x, y)
            try c.encode(dx, forKey: .dx)
            try c.encode(dy, forKey: .dy)
        case .key(let key, let down, let modifiers):
            try c.encode("key", forKey: .type)
            try c.encode(key, forKey: .key)
            try c.encode(down, forKey: .down)
            if !modifiers.isEmpty { try c.encode(modifiers, forKey: .modifiers) }
        case .text(let text):
            try c.encode("text", forKey: .type)
            try c.encode(text, forKey: .text)
        }
    }

    public func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(self)
    }

    static func clamp(_ value: Double) -> Double { value.isFinite ? min(max(value, 0), 1) : 0 }
}

private extension UInt8 {
    var isBase64URL: Bool {
        (0x41...0x5a).contains(self) || (0x61...0x7a).contains(self) || (0x30...0x39).contains(self) || self == 0x2d || self == 0x5f
    }
}
