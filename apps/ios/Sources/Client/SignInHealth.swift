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
        let names = providers.map(\.id).formatted(.list(type: .and))
        return String(localized: "The host can’t sign in to \(names). Some replies or titles may be slow or fail.")
    }

    mutating func forget() {
        providers = nil
        dismissed = nil
        defaults.removeObject(forKey: Self.key)
    }
}
