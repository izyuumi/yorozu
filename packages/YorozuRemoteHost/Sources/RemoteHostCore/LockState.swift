import Foundation

public enum LockState: String, Equatable, Sendable {
    case unlocked, locked

    public static let screenIsLockedKey = "CGSSessionScreenIsLocked"
    public static let onConsoleKey = "kCGSSessionOnConsoleKey"
    public static let loginDoneKey = "kCGSessionLoginDoneKey"
    public static let lockedNotification = "com.apple.screenIsLocked"
    public static let unlockedNotification = "com.apple.screenIsUnlocked"

    public init(session: [String: Any]?) {
        guard let session, Self.flag(session[Self.onConsoleKey]) == true, Self.flag(session[Self.loginDoneKey]) == true,
              session[Self.screenIsLockedKey] == nil || Self.flag(session[Self.screenIsLockedKey]) == false else {
            self = .locked
            return
        }
        self = .unlocked
    }

    static func flag(_ value: Any?) -> Bool? {
        guard let number = value.flatMap({ $0 as? NSNumber }) else { return nil }
        if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue }
        guard CFGetTypeID(number) == CFNumberGetTypeID(), !CFNumberIsFloatType(number) else { return nil }
        switch number.int64Value {
        case 0: return false
        case 1: return true
        default: return nil
        }
    }
}
