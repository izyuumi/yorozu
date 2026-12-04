import CryptoKit
import Foundation
import Testing
@testable import YorozuWire

struct PushPreviewTests {
    struct Fixture: Decodable {
        struct Preview: Decodable { let b, c, e, t, v: String }
        struct PQ: Decodable { let deviceKey, key, n, c: String }
        let hostStaticPub, deviceStaticPriv, key, n, c: String
        let preview: Preview
        let pq: PQ
    }

    static func fixture() throws -> Fixture {
        let url = try #require(Bundle.module.url(forResource: "push-preview", withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    static func bytes(_ key: SymmetricKey) -> Data { key.withUnsafeBytes { Data($0) } }

    @Test func opensPluginSealedPQPreview() throws {
        let fixture = try Self.fixture()
        let deviceKey = try #require(Data(base64URLEncoded: fixture.pq.deviceKey))
        #expect(Self.bytes(PushPreview.pqKey(deviceKey)) == Data(base64URLEncoded: fixture.pq.key))
        let userInfo: [AnyHashable: Any] = ["preview": ["n": fixture.pq.n, "c": fixture.pq.c]]
        let preview = try #require(PushPreview.open(userInfo: userInfo, key: PushPreview.pqKey(deviceKey)))
        #expect(preview.body == fixture.preview.b)
        let classical = try PushPreview.key(
            myPriv: try #require(Data(base64URLEncoded: fixture.deviceStaticPriv)),
            theirPub: try #require(Data(base64URLEncoded: fixture.hostStaticPub)))
        #expect(PushPreview.open(userInfo: userInfo, key: classical) == nil)
    }

    @Test func rotationKeepsCurrentAndPreviousWithTheTime() {
        let a = Data(repeating: 1, count: 32), b = Data(repeating: 2, count: 32), c = Data(repeating: 3, count: 32)
        let t0 = Date(timeIntervalSince1970: 1_000), t1 = Date(timeIntervalSince1970: 2_000)
        let first = PushPreview.PQKeys.rotated(nil, to: a, at: t0)
        #expect(first == PushPreview.PQKeys(current: a, previous: nil, rotatedAt: t0))
        let second = PushPreview.PQKeys.rotated(first, to: b, at: t1)
        #expect(second == PushPreview.PQKeys(current: b, previous: a, rotatedAt: t1))
        #expect(PushPreview.PQKeys.rotated(second, to: c, at: t1).previous == b)
    }

    @Test func trialDecryptionTriesCurrentThenPreviousInGraceThenClassical() throws {
        let fixture = try Self.fixture()
        let old = try #require(Data(base64URLEncoded: fixture.pq.deviceKey))
        let new = Data(repeating: 6, count: 32)
        let rotatedAt = Date(timeIntervalSince1970: 10_000)
        let keys = PushPreview.PQKeys.rotated(PushPreview.PQKeys(current: old, rotatedAt: .distantPast), to: new, at: rotatedAt)
        let classical = SymmetricKey(data: Data(repeating: 9, count: 32))

        let inGrace = keys.keys(at: rotatedAt.addingTimeInterval(PushPreview.grace - 1))
        #expect(inGrace.map(Self.bytes) == [new, old].map { Self.bytes(PushPreview.pqKey($0)) })
        let expired = keys.keys(at: rotatedAt.addingTimeInterval(PushPreview.grace))
        #expect(expired.map(Self.bytes) == [Self.bytes(PushPreview.pqKey(new))])
        #expect(PushPreview.grace == 72 * 3600)

        let sealedWithOld: [AnyHashable: Any] = ["preview": ["n": fixture.pq.n, "c": fixture.pq.c]]
        #expect(PushPreview.open(userInfo: sealedWithOld, keys: inGrace + [classical])?.body == fixture.preview.b)
        #expect(PushPreview.open(userInfo: sealedWithOld, keys: expired + [classical]) == nil)

        let hostKey = try PushPreview.key(
            myPriv: try #require(Data(base64URLEncoded: fixture.deviceStaticPriv)),
            theirPub: try #require(Data(base64URLEncoded: fixture.hostStaticPub)))
        let sealedClassical: [AnyHashable: Any] = ["preview": ["n": fixture.n, "c": fixture.c]]
        #expect(PushPreview.open(userInfo: sealedClassical, keys: expired + [hostKey])?.body == fixture.preview.b)
    }

    @Test func opensPluginSealedPreview() throws {
        let fixture = try Self.fixture()
        let key = try PushPreview.key(
            myPriv: try #require(Data(base64URLEncoded: fixture.deviceStaticPriv)),
            theirPub: try #require(Data(base64URLEncoded: fixture.hostStaticPub)))
        #expect(key.withUnsafeBytes { Data($0) } == Data(base64URLEncoded: fixture.key))

        let userInfo: [AnyHashable: Any] = ["aps": ["mutable-content": 1], "preview": ["n": fixture.n, "c": fixture.c]]
        let preview = try #require(PushPreview.open(userInfo: userInfo, key: key))
        #expect(preview == PushPreview(cls: fixture.preview.c, event: fixture.preview.e, body: fixture.preview.b,
                                       title: fixture.preview.t, convId: fixture.preview.v))
        #expect(preview.cls == "reply")
        #expect(preview.body == "今日の予定は a/b です")

        #expect(PushPreview.open(userInfo: userInfo, key: SymmetricKey(data: Data(repeating: 9, count: 32))) == nil)
    }
}
