import CoreGraphics
import Foundation

public enum InputEvent: Equatable, Sendable, Decodable {
    public enum Button: String, Decodable, Sendable { case left, right }
    public enum Modifier: String, Decodable, Sendable { case shift, control, option, command }

    case move(x: Double, y: Double)
    case down(x: Double, y: Double, button: Button)
    case up(x: Double, y: Double, button: Button)
    case click(x: Double, y: Double, button: Button, count: Int)
    case scroll(x: Double, y: Double, dx: Double, dy: Double)
    case key(String, down: Bool, modifiers: [Modifier])
    case text(String)

    private enum Keys: String, CodingKey { case type, x, y, button, count, dx, dy, key, down, modifiers, text }

    public static let maxText = 4096

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        func number(_ key: Keys) throws -> Double {
            let value = try c.decode(Double.self, forKey: key)
            guard value.isFinite else { throw DecodingError.dataCorruptedError(forKey: key, in: c, debugDescription: "not finite") }
            return value
        }
        switch try c.decode(String.self, forKey: .type) {
        case "move":
            self = .move(x: try number(.x), y: try number(.y))
        case "down":
            self = .down(x: try number(.x), y: try number(.y), button: try c.decode(Button.self, forKey: .button))
        case "up":
            self = .up(x: try number(.x), y: try number(.y), button: try c.decode(Button.self, forKey: .button))
        case "click":
            self = .click(x: try number(.x), y: try number(.y), button: try c.decode(Button.self, forKey: .button),
                count: min(max(try c.decode(Int.self, forKey: .count), 1), 3))
        case "scroll":
            self = .scroll(x: try number(.x), y: try number(.y), dx: try number(.dx), dy: try number(.dy))
        case "key":
            let key = try c.decode(String.self, forKey: .key)
            guard Self.keyCodes[key] != nil else { throw DecodingError.dataCorruptedError(forKey: .key, in: c, debugDescription: "unknown key") }
            self = .key(key, down: try c.decode(Bool.self, forKey: .down), modifiers: try c.decodeIfPresent([Modifier].self, forKey: .modifiers) ?? [])
        case "text":
            let text = try c.decode(String.self, forKey: .text)
            guard !text.isEmpty, text.utf16.count <= Self.maxText else { throw DecodingError.dataCorruptedError(forKey: .text, in: c, debugDescription: "bad text") }
            self = .text(text)
        default:
            throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown input")
        }
    }

    public static func decode(_ data: Data) -> InputEvent? { try? JSONDecoder().decode(InputEvent.self, from: data) }

    public static let keyCodes: [String: CGKeyCode] = [
        "return": 0x24, "tab": 0x30, "space": 0x31, "delete": 0x33, "forwardDelete": 0x75, "escape": 0x35,
        "left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E, "home": 0x73, "end": 0x77, "pageUp": 0x74, "pageDown": 0x79,
    ]

    public static func flags(_ modifiers: [Modifier]) -> CGEventFlags {
        modifiers.reduce(into: CGEventFlags()) { flags, modifier in
            switch modifier {
            case .shift: flags.insert(.maskShift)
            case .control: flags.insert(.maskControl)
            case .option: flags.insert(.maskAlternate)
            case .command: flags.insert(.maskCommand)
            }
        }
    }
}

public enum Synthetic: Equatable, Sendable {
    public enum Mouse: Equatable, Sendable { case moved, down, up, dragged }

    case mouse(Mouse, at: CGPoint, button: InputEvent.Button, clicks: Int)
    case scroll(at: CGPoint, dx: Int32, dy: Int32)
    case key(CGKeyCode, down: Bool, flags: CGEventFlags)
    case text(String)
}

public struct InputMapper: Sendable {
    public private(set) var pressed: Set<InputEvent.Button> = []
    public private(set) var keys: Set<CGKeyCode> = []

    public init() {}

    public static func point(x: Double, y: Double, in display: CGRect) -> CGPoint {
        let clamp = { (v: Double) in v.isFinite ? min(max(v, 0), 1) : 0 }
        return CGPoint(x: display.minX + clamp(x) * max(display.width - 1, 0), y: display.minY + clamp(y) * max(display.height - 1, 0))
    }

    public mutating func map(_ event: InputEvent, display: CGRect) -> [Synthetic] {
        switch event {
        case .move(let x, let y):
            let at = Self.point(x: x, y: y, in: display)
            if let held = pressed.contains(.left) ? InputEvent.Button.left : pressed.first {
                return [.mouse(.dragged, at: at, button: held, clicks: 1)]
            }
            return [.mouse(.moved, at: at, button: .left, clicks: 0)]
        case .down(let x, let y, let button):
            pressed.insert(button)
            return [.mouse(.down, at: Self.point(x: x, y: y, in: display), button: button, clicks: 1)]
        case .up(let x, let y, let button):
            pressed.remove(button)
            return [.mouse(.up, at: Self.point(x: x, y: y, in: display), button: button, clicks: 1)]
        case .click(let x, let y, let button, let count):
            let at = Self.point(x: x, y: y, in: display)
            return [.mouse(.moved, at: at, button: button, clicks: 0), .mouse(.down, at: at, button: button, clicks: count),
                .mouse(.up, at: at, button: button, clicks: count)]
        case .scroll(let x, let y, let dx, let dy):
            return map(.move(x: x, y: y), display: display) + [.scroll(at: Self.point(x: x, y: y, in: display), dx: Self.lines(dx), dy: Self.lines(dy))]
        case .key(let key, let down, let modifiers):
            guard let code = InputEvent.keyCodes[key] else { return [] }
            if down { keys.insert(code) } else { keys.remove(code) }
            return [.key(code, down: down, flags: InputEvent.flags(modifiers))]
        case .text(let text):
            return Self.chunks(text).map(Synthetic.text)
        }
    }

    public mutating func releaseAll(at point: CGPoint) -> [Synthetic] {
        defer {
            pressed.removeAll()
            keys.removeAll()
        }
        return pressed.sorted { $0.rawValue < $1.rawValue }.map { .mouse(.up, at: point, button: $0, clicks: 1) }
            + keys.sorted().map { .key($0, down: false, flags: []) }
    }

    static func lines(_ value: Double) -> Int32 {
        Int32(min(max(value.rounded(), -10_000), 10_000))
    }

    public static let chunkUnits = 20

    static func chunks(_ text: String) -> [String] {
        var out: [String] = []
        var current = ""
        for character in text {
            if current.utf16.count + String(character).utf16.count > chunkUnits, !current.isEmpty {
                out.append(current)
                current = ""
            }
            current.append(character)
        }
        if !current.isEmpty { out.append(current) }
        return out
    }
}
