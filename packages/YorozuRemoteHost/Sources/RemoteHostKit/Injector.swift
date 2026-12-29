import CoreGraphics
import Foundation
import RemoteHostCore

final class Injector {
    let display: CGDirectDisplayID
    private let source = CGEventSource(stateID: .hidSystemState)
    private var mapper = InputMapper()
    private var last = CGPoint.zero

    init(display: CGDirectDisplayID) {
        self.display = display
    }

    var bound: Bool { CGMainDisplayID() == display }

    func handle(_ data: Data) {
        guard bound, let event = InputEvent.decode(data) else { return }
        for synthetic in mapper.map(event, display: CGDisplayBounds(display)) { post(synthetic) }
    }

    func releaseAll() {
        for synthetic in mapper.releaseAll(at: last) { post(synthetic) }
    }

    private func post(_ synthetic: Synthetic) {
        switch synthetic {
        case .mouse(let kind, let point, let button, let clicks):
            last = point
            let type: CGEventType = switch (kind, button) {
            case (.moved, _): .mouseMoved
            case (.down, .left): .leftMouseDown
            case (.up, .left): .leftMouseUp
            case (.dragged, .left): .leftMouseDragged
            case (.down, .right): .rightMouseDown
            case (.up, .right): .rightMouseUp
            case (.dragged, .right): .rightMouseDragged
            }
            let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button == .left ? .left : .right)
            if clicks > 0 { event?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks)) }
            event?.post(tap: .cghidEventTap)
        case .scroll(let point, let dx, let dy):
            last = point
            let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
            event?.location = point
            event?.post(tap: .cghidEventTap)
        case .key(let code, let down, let flags):
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
        case .text(let text):
            let units = Array(text.utf16)
            for down in [true, false] {
                let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
                event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                event?.post(tap: .cghidEventTap)
            }
        }
    }
}
