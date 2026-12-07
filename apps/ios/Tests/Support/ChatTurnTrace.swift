import Foundation
import Testing
import YorozuWire

struct ChatTurnTrace: Codable {
    struct Start: Codable {
        let clockMs: Int64
        let convId: String
        let peerInfo: WireEvent
    }

    struct End: Codable {
        let state: State
        let thenAdvanceMs: Int64
    }

    struct State: Codable {
        let typing: Bool?
        let stalled: Bool?
        let transcript: [Row]?
        var conversations: [Summary]? = nil
    }

    struct Summary: Codable, Equatable {
        let id: String
        let title: String
        let archived: Bool
        let deleted: Bool
    }

    struct Row: Codable, Equatable {
        let kind: String
        var id: String?
        var text: String?
        var messageId: String?
        var errorCode: String?
        var offersResend: Bool?
        var reactions: Reactions?
        var attachments: [YorozuWire.Attachment]?
    }

    enum Operation: String, Codable {
        case send, wire, disconnect, connect, background, foreground, relaunch, advance, expect, rename, archive, delete, react
    }

    let version: Int
    let id: String
    let title: String
    let proves: String
    let bug: String?
    let optionalSteps: [Operation]
    let start: Start
    let steps: [[String: JSONValue]]
    let end: End

    static func decode<T: Codable>(_ type: T.Type, from bytes: Data) throws -> T {
        let decoder = JSONDecoder()
        let value = try decoder.decode(type, from: bytes)
        let input = try decoder.decode(JSONValue.self, from: bytes)
        let recognized = try decoder.decode(JSONValue.self, from: JSONEncoder().encode(value))
        try #require(input == recognized, "Unrecognized or lossy trace fields in \(type)")
        return value
    }
}

extension Dictionary where Key == String, Value == JSONValue {
    mutating func take<T: Codable>(_ key: String, as type: T.Type) throws -> T {
        let field = removeValue(forKey: key)
        let value = try #require(field, "Missing trace field \(key)")
        return try ChatTurnTrace.decode(type, from: JSONEncoder().encode(value))
    }
}
