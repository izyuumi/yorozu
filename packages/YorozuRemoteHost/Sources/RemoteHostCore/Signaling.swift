import Foundation

public enum Signal: Equatable, Sendable {
    case offer(String)
    case answer(String)
    case ice(candidate: String, sdpMid: String?, sdpMLineIndex: Int32?)
    case live
    case end(String?)

    private struct Line: Codable {
        var type: String
        var id: String?
        var sdp: String?
        var candidate: String?
        var sdpMid: String?
        var sdpMLineIndex: Int32?
        var state: String?
        var reason: String?
    }

    public static let maxLine = 256 * 1024

    public func line(id: String? = nil) -> Data {
        var fields: Line = switch self {
        case .offer(let sdp): Line(type: "offer", sdp: sdp)
        case .answer(let sdp): Line(type: "answer", sdp: sdp)
        case .ice(let candidate, let mid, let index): Line(type: "ice", candidate: candidate, sdpMid: mid, sdpMLineIndex: index)
        case .live: Line(type: "state", state: "live")
        case .end(let reason): Line(type: "end", reason: reason)
        }
        fields.id = id
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return ((try? encoder.encode(fields)) ?? Data(#"{"type":"end","reason":"error"}"#.utf8)) + Data([0x0a])
    }

    public init?(line: Data) {
        guard line.count <= Self.maxLine, let fields = try? JSONDecoder().decode(Line.self, from: line) else { return nil }
        switch fields.type {
        case "offer":
            guard let sdp = fields.sdp, !sdp.isEmpty else { return nil }
            self = .offer(sdp)
        case "answer":
            guard let sdp = fields.sdp, !sdp.isEmpty else { return nil }
            self = .answer(sdp)
        case "ice":
            guard let candidate = fields.candidate, !candidate.isEmpty else { return nil }
            self = .ice(candidate: candidate, sdpMid: fields.sdpMid, sdpMLineIndex: fields.sdpMLineIndex)
        case "state":
            guard fields.state == "live" else { return nil }
            self = .live
        case "end":
            self = .end(fields.reason)
        default:
            return nil
        }
    }
}

public struct LineBuffer: Sendable {
    private var pending = Data()
    public private(set) var overflowed = false

    public init() {}

    public mutating func append(_ data: Data) -> [Data] {
        pending.append(data)
        var lines: [Data] = []
        while let newline = pending.firstIndex(of: 0x0a) {
            let line = pending[pending.startIndex..<newline]
            guard line.count <= Signal.maxLine else { break }
            if !line.isEmpty { lines.append(Data(line)) }
            pending = Data(pending[pending.index(after: newline)...])
        }
        if (pending.firstIndex(of: 0x0a) ?? pending.endIndex) - pending.startIndex > Signal.maxLine {
            pending = Data()
            overflowed = true
        }
        return lines
    }
}

public enum ProbeOutput {
    public static func line(locked: Bool, jpeg: Data? = nil, size: PixelSize? = nil, id: String? = nil) -> Data {
        var fields: [String: Any] = ["locked": locked]
        if let id {
            fields["type"] = "probe"
            fields["id"] = id
        }
        if !locked, let jpeg, let size {
            fields["thumbnail"] = jpeg.base64EncodedString()
            fields["width"] = size.width
            fields["height"] = size.height
        }
        let json = (try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data(#"{"locked":true}"#.utf8)
        return json + Data([0x0a])
    }
}
