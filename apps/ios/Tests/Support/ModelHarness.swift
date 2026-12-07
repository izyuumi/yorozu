import Foundation
import Testing
import YorozuWire

@MainActor
final class ModelHarness {
    @MainActor final class Transports {
        var asked = 0
        var fails = true
        var scripted: ScriptedTransport?
        var local: PeerInfo?

        func make() throws -> any ClientTransport {
            asked += 1
            if fails { throw CocoaError(.featureUnsupported) }
            return scripted ?? IdleTransport()
        }
    }

    let storage = MemoryPairingStorage()
    let migration = PairingMigration.State()
    let transports = Transports()
    let cache: ConversationCache
    let defaults: UserDefaults
    var clock = Date(timeIntervalSince1970: 1_800_000_000)
    let convId: String

    var scripted: ScriptedTransport? { transports.scripted }

    init(convId: String = WireEvent.newId()) throws {
        self.convId = convId
        let bundleID = try #require(Bundle.main.bundleIdentifier)
        try #require(!bundleID.hasPrefix("to.yumi.yorozu"))
        try #require(!clientSupportDirectory.path.contains("to.yumi.yorozu"))
        let environment = ProcessInfo.processInfo.environment
        let home = try #require(environment["HOME"])
        try #require(home == environment["CFFIXED_USER_HOME"])
        try #require(URL(fileURLWithPath: home).lastPathComponent.hasPrefix("YorozuTests-"))
        let suite = "YorozuTests-\(UUID().uuidString)"
        let root = URL(fileURLWithPath: home).appending(path: suite, directoryHint: .isDirectory)
        let completion = try #require(UserDefaults(suiteName: suite))
        cache = ConversationCache(storedNames: StoredNames(root: root, completion: completion))
        defaults = try #require(UserDefaults(suiteName: "\(suite)-defaults"))
    }

    func store(paired: Bool) throws -> Pairing {
        let json = #"{"pairing":{"v":3,"relayUrl":"wss://relay.test","macPubkey":"key","token":"","roomId":"room-\#(convId)"},"identity":{"signingPrivateKey":"","signingPublicKey":"","sessionPrivateKey":"","sessionPublicKey":""},"relayKnows":true,"paired":\#(paired)}"#
        let pairing = try JSONDecoder().decode(Pairing.self, from: Data(json.utf8))
        try pairing.save(storage: storage)
        cache.save(Conversation(id: convId, createdAt: 1, updatedAt: 1))
        return pairing
    }

    func seed(_ conversations: [Conversation]) {
        for conversation in conversations { cache.save(conversation) }
    }

    func makeModel(demo: Bool = false, dateNow: (@MainActor () -> Date)? = nil) -> AppModel {
        AppModel(demo: demo, storage: storage, migration: migration, cache: cache,
            transport: { [transports] _, local in
                transports.local = local
                return try transports.make()
            }, shares: { [] }, notifications: {}, removeDelivered: { _, _ in },
            defaults: defaults, dateNow: dateNow ?? { [weak self] in self?.clock ?? Date() })
    }

    func settled(_ condition: () -> Bool) async -> Bool {
        for _ in 0..<100 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
        return condition()
    }

    func openFirstSession(capabilities: [String] = []) async throws -> AppModel {
        let transport = ScriptedTransport()
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: capabilities)))
        transports.fails = false
        transports.scripted = transport
        let model = makeModel()
        let opened = await settled { model.hostInfo != nil }
        try #require(opened)
        return model
    }

    func stored() -> Pairing? { try? Pairing.load(storage: storage, state: migration) }
}
