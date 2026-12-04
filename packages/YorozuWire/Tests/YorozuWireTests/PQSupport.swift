import CryptoKit
import Foundation
import Testing
@testable import YorozuWire

extension Data {
    init(hex: String) throws {
        let digits = Array(hex.utf8)
        guard digits.count.isMultiple(of: 2) else { throw Wire.Failure.malformed("odd hex") }
        self = try Data(stride(from: 0, to: digits.count, by: 2).map { index in
            guard let byte = UInt8(String(decoding: digits[index..<index + 2], as: UTF8.self), radix: 16) else {
                throw Wire.Failure.malformed("hex")
            }
            return byte
        })
    }

    var hex: String { map { String(format: "%02x", $0) }.joined() }
}

extension SymmetricKey {
    var data: Data { withUnsafeBytes { Data($0) } }
}

enum PQFixture {
    static func json<T: Decodable>(_ name: String, as: T.Type) throws -> T {
        let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
        return try JSONDecoder().decode(T.self, from: Data(contentsOf: url))
    }

    struct Vectors: Decodable {
        let protocolName, room: String
        let ts: Int64
        let deviceStaticPrivate, deviceSigningSeed, hostStaticPrivate, initiatorEphemeralPrivate, responderEphemeralPrivate: String
        let kemSeedD, kemSeedZ, encapsRandomnessM, boxPlaintext: String
        let deviceSigningPublic, hostStaticPublic, kemPublicKey, kemCiphertext, kemSharedSecret: String
        let initPayload, responsePayload, sid, prologue, message1, initFrame, initSignature, message2, responseFrame: String
        let handshakeHash, initiatorSendKey, initiatorReceiveKey, initiatorFirstBox, responderFirstBox: String
    }

    static func vectors() throws -> Vectors { try json("pq-hybrid-kex", as: Vectors.self) }

    static var backends: [(name: String, kem: any MLKEM768Backend)] {
        var list: [(name: String, kem: any MLKEM768Backend)] = [("mlkem-native", NativeMLKEM768Backend())]
        if #available(iOS 26, macOS 26, *) { list.append(("CryptoKit", CryptoKitMLKEM768Backend())) }
        return list
    }
}

struct PQPeers {
    let room = "pq-test-room"
    let host = Curve25519.KeyAgreement.PrivateKey()
    let identity = PhoneIdentity.generate()

    var pairing: QrPayload {
        QrPayload(v: 3, relayUrl: "wss://relay.test", macPubkey: host.publicKey.rawRepresentation.base64URLEncodedString(),
            token: "", roomId: room)
    }

    func client(_ format: Wire.Format, kem: any MLKEM768Backend = MLKEM.platform) throws -> ClientHandshake {
        try ClientHandshake(identity: identity, pairing: pairing, format: format, now: Date(), ephemeral: nil, kemSeed: nil, kem: kem)
    }

    func prologue(_ format: Wire.Format) -> Data {
        Wire.prologue(roomId: room, deviceSigningKey: identity.signingPublicKey, format: format)
    }

    func answer(_ client: ClientHandshake, kem: any MLKEM768Backend = MLKEM.platform) throws -> (response: Frame, session: Session) {
        guard case .handshakeInit(_, let message, let format) = client.frame else { throw Wire.Failure.malformed("not an init") }
        if format == .pq {
            let responder = try NoiseIKhfsHandshake(role: .responder, staticKey: host.rawRepresentation, prologue: prologue(.pq), kem: kem)
            _ = try responder.readMessage(message)
            let reply = try responder.writeMessage(PQKex.responsePayload)
            return (.handshakeResponse(sid: client.sid, message: reply, format: .pq), try responder.split(sid: client.sid))
        }
        var responder = try NoiseIKHandshake(role: .responder, staticKey: host.rawRepresentation, prologue: prologue(format))
        _ = try responder.readMessage(message)
        let reply = try responder.writeMessage(Data())
        return (.handshakeResponse(sid: client.sid, message: reply, format: format), try responder.split(sid: client.sid, format: format))
    }
}
