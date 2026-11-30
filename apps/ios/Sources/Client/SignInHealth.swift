import CryptoKit
import Foundation
import YorozuWire

struct SignInHealth {
    struct Dismiss: Codable, Equatable {
        var set: [AuthHealth.Provider]
        var until: Date
    }

    static let key = "yorozu.signInDismiss"
    static let dismissFor: TimeInterval = 24 * 60 * 60

    private(set) var providers: [AuthHealth.Provider]?
    private(set) var dismissed: Dismiss?
    private let defaults: UserDefaults

    init(defaults: UserDefaults) {
        self.defaults = defaults
        dismissed = defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode(Dismiss.self, from: $0) }
    }

    static func normalized(_ providers: [AuthHealth.Provider]) -> [AuthHealth.Provider] {
        var seen = Set<String>()
        return Array(providers.filter {
            $0.status == AuthHealth.Provider.expired && AuthHealth.Provider.isValidId($0.id) && seen.insert($0.id).inserted
        }.sorted { $0.id < $1.id }.prefix(AuthHealth.maxProviders))
    }

    mutating func receive(_ health: AuthHealth) {
        providers = Self.normalized(health.providers)
    }

    mutating func sessionLost() {
        providers = nil
    }

    func visible(now: Date) -> [AuthHealth.Provider] {
        hiddenUntil(now: now) == nil ? providers ?? [] : []
    }

    func hiddenUntil(now: Date) -> Date? {
        guard let providers, !providers.isEmpty, let dismissed, Set(dismissed.set) == Set(providers), dismissed.until > now else { return nil }
        return dismissed.until
    }

    mutating func dismiss(now: Date) {
        guard let providers, !providers.isEmpty else { return }
        let dismiss = Dismiss(set: providers, until: now.addingTimeInterval(Self.dismissFor))
        dismissed = dismiss
        if let data = try? JSONEncoder().encode(dismiss) { defaults.set(data, forKey: Self.key) }
    }

    static func sentence(_ providers: [AuthHealth.Provider]) -> String {
        let names = providers.map(name).formatted(.list(type: .and))
        return String(localized: "The host can’t sign in to \(names). Some replies or titles may be slow or fail.")
    }

    static func name(_ provider: AuthHealth.Provider) -> String { provider.label ?? provider.id }

    enum Action: Equatable {
        case signIn(String)
        case hostStep(String)
        case hint(String)
        case command(String)
    }

    static func action(_ provider: AuthHealth.Provider, canLogin: Bool) -> Action {
        if provider.hostStep == AuthHealth.Provider.oldProfileFirst {
            return .hostStep(String(localized: "Signed in. One step left on the host: in OpenClaw’s Models page, remove the old \(name(provider)) sign-in or move the new one first."))
        }
        if canLogin, let login = provider.login, login.kind == AuthHealth.Provider.Login.chat { return .signIn(login.command) }
        if let hint = provider.hostHint { return .hint(hint) }
        return .command(provider.command)
    }

    static var noProblems: String { String(localized: "No sign-in problems found.") }
    static func hintAdvice(for hint: String) -> String? {
        guard hint == "openclaw models auth login --provider anthropic" else { return nil }
        return String(localized: "Run this on the host. If it asks how to sign in, choose an API key.")
    }
    static var copiedHint: String { String(localized: "Code copied, paste it") }
    static var conversationTitle: String { String(localized: "Host sign-in") }

    static func countdown(_ seconds: Int) -> String {
        let clock = "\(seconds / 60):" + String(format: "%02d", seconds % 60)
        return String(localized: "Expires in \(clock)")
    }

    enum Card: Equatable {
        case waiting(secondsLeft: Int)
        case expired
        case cancelled
        case ended

        var waiting: Bool { if case .waiting = self { true } else { false } }
    }

    static func card(_ item: ChatItem, in conversation: Conversation?, now: Int64, cancelled: Bool) -> Card? {
        guard let code = item.signIn else { return nil }
        if cancelled { return .cancelled }
        let later = conversation?.items.drop { $0.id != item.id }.dropFirst() ?? []
        if later.contains(where: { ($0.kind == .agent || $0.kind == .error) && $0.signIn == nil }) { return .ended }
        let left = code.expiresAt - now
        return left > 0 ? .waiting(secondsLeft: Int((left + 999) / 1000)) : .expired
    }

    static func isSignInTurn(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
            .range(of: "^/login(?:@\\S+)?(?:\\s|$)", options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static let namespace = UUID(uuidString: "6c48cdcf-7bf9-4ea1-91b7-458982784f56")!

    static func conversationId(hostKey: String) -> String {
        let name = withUnsafeBytes(of: namespace.uuid) { Data($0) } + Data(hostKey.utf8)
        var bytes = Array(Insecure.SHA1.hash(data: name).prefix(16))
        bytes[6] = bytes[6] & 0x0f | 0x50
        bytes[8] = bytes[8] & 0x3f | 0x80
        return bytes.enumerated().map { index, byte in
            ([4, 6, 8, 10].contains(index) ? "-" : "") + String(format: "%02x", byte)
        }.joined()
    }

    mutating func forget() {
        providers = nil
        dismissed = nil
        defaults.removeObject(forKey: Self.key)
    }
}
