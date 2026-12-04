import CryptoKit
import Foundation

public enum UnversionedWire {
    public static let capability = "unversioned-wire"
}

public enum PQKex {
    public static let capability = "pq-kex-1"
    static let protocolName = "Noise_IKhfs_25519+MLKEM768_ChaChaPoly_SHA256"
    static let responsePayload = Data(#"{"kex":"pq1"}"#.utf8)
    static let initMinimum = 32 + MLKEM.encapsulationKeyBytes + 16 + 48 + 16
    static let responseMinimum = 32 + MLKEM.ciphertextBytes + 16 + 16
}

public enum Wire {
    public enum Format: Equatable, Sendable {
        case legacy, unversioned, pq

        init(unversionedWire: Bool) { self = unversionedWire ? .unversioned : .legacy }

        func afterHandshakeTimeout(onRelay: Bool, awaitingResponse: Bool) -> Self {
            self != .pq && onRelay && awaitingResponse ? .legacy : self
        }

        var session: Self { self == .pq ? .unversioned : self }
    }
    public static let version: UInt8 = 3
    public static let protocolName = "Noise_IK_25519_ChaChaPoly_SHA256"
    public static let sidBytes = 8
    public static let maxCounter: UInt64 = 9_007_199_254_740_991

    public enum Failure: Error, Equatable, Sendable {
        case malformed(String)
        case otherSession
        case replay
        case decrypt
        case kem
        case downgrade
        case noAnswer
    }

    public static func prologue(roomId: String, deviceSigningKey: Data, format: Format = .legacy) -> Data {
        let label = switch format {
        case .legacy: "yorozu-v3"
        case .unversioned: "yorozu"
        case .pq: "yorozu-pq1"
        }
        return Data("\(label)|\(roomId)|\(deviceSigningKey.base64URLEncodedString())".utf8)
    }
}

enum Noise {
    static func hkdf(_ ck: Data, _ ikm: Data) -> (Data, Data) {
        let temp = SymmetricKey(data: Data(HMAC<SHA256>.authenticationCode(for: ikm, using: SymmetricKey(data: ck))))
        let one = Data(HMAC<SHA256>.authenticationCode(for: Data([1]), using: temp))
        let two = Data(HMAC<SHA256>.authenticationCode(for: one + Data([2]), using: temp))
        return (one, two)
    }

    static func nonce(_ n: UInt64) throws -> ChaChaPoly.Nonce {
        try ChaChaPoly.Nonce(data: Data(count: 4) + withUnsafeBytes(of: n.littleEndian) { Data($0) })
    }

    static func encrypt(_ key: SymmetricKey, _ n: UInt64, _ ad: Data, _ plaintext: Data) throws -> Data {
        let box = try ChaChaPoly.seal(plaintext, using: key, nonce: nonce(n), authenticating: ad)
        return box.ciphertext + box.tag
    }

    static func decrypt(_ key: SymmetricKey, _ n: UInt64, _ ad: Data, _ ciphertext: Data) throws -> Data {
        let c = Data(ciphertext)
        guard c.count >= 16 else { throw Wire.Failure.decrypt }
        do {
            let box = try ChaChaPoly.SealedBox(nonce: nonce(n), ciphertext: c.prefix(c.count - 16), tag: c.suffix(16))
            return try ChaChaPoly.open(box, using: key, authenticating: ad)
        } catch {
            throw Wire.Failure.decrypt
        }
    }

    static func dh(_ priv: Curve25519.KeyAgreement.PrivateKey, _ pub: Data) throws -> Data {
        try priv.sharedSecretFromKeyAgreement(with: .init(rawRepresentation: pub)).withUnsafeBytes { Data($0) }
    }
}

struct NoiseSymmetricState {
    var ck: Data
    var h: Data
    var k: SymmetricKey?
    var n: UInt64 = 0

    init(protocolName: String) {
        let name = Data(protocolName.utf8)
        h = name.count <= 32 ? name + Data(count: 32 - name.count) : Data(SHA256.hash(data: name))
        ck = h
    }

    mutating func mixHash(_ data: Data) { h = Data(SHA256.hash(data: h + data)) }

    mutating func mixKey(_ ikm: Data) {
        let (ck, k) = Noise.hkdf(ck, ikm)
        self.ck = ck
        self.k = SymmetricKey(data: k)
        n = 0
    }

    mutating func encryptAndHash(_ plaintext: Data) throws -> Data {
        guard let k else { mixHash(plaintext); return plaintext }
        let c = try Noise.encrypt(k, n, h, plaintext)
        n += 1
        mixHash(c)
        return c
    }

    mutating func decryptAndHash(_ ciphertext: Data) throws -> Data {
        guard let k else { mixHash(ciphertext); return ciphertext }
        let p = try Noise.decrypt(k, n, h, ciphertext)
        n += 1
        mixHash(ciphertext)
        return p
    }
}

public struct NoiseIKHandshake {
    public enum Role: Sendable { case initiator, responder }

    public let role: Role
    private let s: Curve25519.KeyAgreement.PrivateKey
    private var e: Curve25519.KeyAgreement.PrivateKey?
    private let fixedEphemeral: Data?
    public private(set) var remoteStatic: Data?
    private var re: Data?
    private var state: NoiseSymmetricState
    private var step = 0

    public init(role: Role, staticKey: Data, remoteStatic: Data? = nil, prologue: Data, ephemeral: Data? = nil) throws {
        self.role = role
        s = try .init(rawRepresentation: staticKey)
        fixedEphemeral = ephemeral
        self.remoteStatic = remoteStatic
        state = NoiseSymmetricState(protocolName: Wire.protocolName)
        state.mixHash(prologue)
        let responderStatic = role == .initiator ? remoteStatic : s.publicKey.rawRepresentation
        guard let responderStatic, responderStatic.count == 32 else { throw Wire.Failure.malformed("responder static key") }
        state.mixHash(responderStatic)
    }

    public var handshakeHash: Data { state.h }

    public mutating func writeMessage(_ payload: Data) throws -> Data {
        guard step == (role == .initiator ? 0 : 1) else { throw Wire.Failure.malformed("handshake out of order") }
        let e = try fixedEphemeral.map { try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: $0) }
            ?? Curve25519.KeyAgreement.PrivateKey()
        self.e = e
        let epub = e.publicKey.rawRepresentation
        state.mixHash(epub)
        var out = epub
        if role == .initiator {
            guard let rs = remoteStatic else { throw Wire.Failure.malformed("responder static key") }
            state.mixKey(try Noise.dh(e, rs))
            out += try state.encryptAndHash(s.publicKey.rawRepresentation)
            state.mixKey(try Noise.dh(s, rs))
        } else {
            guard let re, let rs = remoteStatic else { throw Wire.Failure.malformed("handshake out of order") }
            state.mixKey(try Noise.dh(e, re))
            state.mixKey(try Noise.dh(e, rs))
        }
        out += try state.encryptAndHash(payload)
        step += 1
        return out
    }

    public mutating func readMessage(_ message: Data) throws -> Data {
        guard step == (role == .responder ? 0 : 1) else { throw Wire.Failure.malformed("handshake out of order") }
        let m = Data(message)
        let minimum = role == .responder ? 32 + 48 + 16 : 32 + 16
        guard m.count >= minimum, m.count <= 65_535 else { throw Wire.Failure.malformed("handshake message length") }
        let re = m.prefix(32)
        self.re = re
        state.mixHash(re)
        var rest = m.dropFirst(32)
        if role == .responder {
            state.mixKey(try Noise.dh(s, re))
            let rs = try state.decryptAndHash(Data(rest.prefix(48)))
            rest = rest.dropFirst(48)
            remoteStatic = rs
            state.mixKey(try Noise.dh(s, rs))
        } else {
            guard let e else { throw Wire.Failure.malformed("handshake out of order") }
            state.mixKey(try Noise.dh(e, re))
            state.mixKey(try Noise.dh(s, re))
        }
        let payload = try state.decryptAndHash(Data(rest))
        step += 1
        return payload
    }

    public func split(sid: Data, format: Wire.Format = .legacy) throws -> Session {
        guard step == 2 else { throw Wire.Failure.malformed("handshake not finished") }
        let (k1, k2) = Noise.hkdf(state.ck, Data())
        let (send, recv) = role == .initiator ? (k1, k2) : (k2, k1)
        return Session(sid: sid, handshakeHash: state.h, sendKey: send, recvKey: recv, format: format)
    }
}

final class NoiseIKhfsHandshake {
    typealias Role = NoiseIKHandshake.Role

    let role: Role
    private let s: Curve25519.KeyAgreement.PrivateKey
    private var e: Curve25519.KeyAgreement.PrivateKey?
    private(set) var remoteStatic: Data?
    private var re: Data?
    private(set) var re1: Data?
    private(set) var dk: (any MLKEMDecapsulationKey)?
    private var state: NoiseSymmetricState
    private var step = 0
    private let kem: any MLKEM768Backend
    private let ephemeral: Data?
    private let kemSeed: Data?
    private let encapsRandomness: Data?

    init(role: Role, staticKey: Data, remoteStatic: Data? = nil, prologue: Data, kem: any MLKEM768Backend = MLKEM.platform,
        ephemeral: Data? = nil, kemSeed: Data? = nil, encapsRandomness: Data? = nil) throws {
        self.role = role
        s = try .init(rawRepresentation: staticKey)
        self.remoteStatic = remoteStatic
        self.kem = kem
        self.ephemeral = ephemeral
        self.kemSeed = kemSeed
        self.encapsRandomness = encapsRandomness
        state = NoiseSymmetricState(protocolName: PQKex.protocolName)
        state.mixHash(prologue)
        let responderStatic = role == .initiator ? remoteStatic : s.publicKey.rawRepresentation
        guard let responderStatic, responderStatic.count == 32 else { throw Wire.Failure.malformed("responder static key") }
        state.mixHash(responderStatic)
    }

    var handshakeHash: Data { state.h }

    func writeMessage(_ payload: Data) throws -> Data {
        guard step == (role == .initiator ? 0 : 1) else { throw Wire.Failure.malformed("handshake out of order") }
        let e = try ephemeral.map { try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: $0) }
            ?? Curve25519.KeyAgreement.PrivateKey()
        self.e = e
        let epub = e.publicKey.rawRepresentation
        state.mixHash(epub)
        var out = epub
        if role == .initiator {
            guard let rs = remoteStatic else { throw Wire.Failure.malformed("responder static key") }
            state.mixKey(try Noise.dh(e, rs))
            let pair = try kem.generate(seed: kemSeed)
            dk = pair.decapsulationKey
            out += try state.encryptAndHash(pair.encapsulationKey)
            out += try state.encryptAndHash(s.publicKey.rawRepresentation)
            state.mixKey(try Noise.dh(s, rs))
        } else {
            let ek = re1
            re1 = nil
            guard let re, let ek, let rs = remoteStatic else { throw Wire.Failure.malformed("handshake out of order") }
            state.mixKey(try Noise.dh(e, re))
            let encapsulation = try kem.encapsulate(ek, m: encapsRandomness)
            out += try state.encryptAndHash(encapsulation.ciphertext)
            state.mixKey(encapsulation.sharedSecret)
            state.mixKey(try Noise.dh(e, rs))
        }
        out += try state.encryptAndHash(payload)
        step += 1
        return out
    }

    func readMessage(_ message: Data) throws -> Data {
        guard step == (role == .responder ? 0 : 1) else { throw Wire.Failure.malformed("handshake out of order") }
        let m = Data(message)
        let minimum = role == .responder ? PQKex.initMinimum : PQKex.responseMinimum
        guard m.count >= minimum, m.count <= 65_535 else { throw Wire.Failure.malformed("handshake message length") }
        let re = Data(m.prefix(32))
        self.re = re
        state.mixHash(re)
        var rest = Data(m.dropFirst(32))
        if role == .responder {
            state.mixKey(try Noise.dh(s, re))
            re1 = try state.decryptAndHash(Data(rest.prefix(MLKEM.encapsulationKeyBytes + 16)))
            rest = Data(rest.dropFirst(MLKEM.encapsulationKeyBytes + 16))
            let rs = try state.decryptAndHash(Data(rest.prefix(48)))
            rest = Data(rest.dropFirst(48))
            remoteStatic = rs
            state.mixKey(try Noise.dh(s, rs))
        } else {
            let dk = dk
            self.dk = nil
            defer { dk?.wipe() }
            guard let e, let dk else { throw Wire.Failure.malformed("handshake out of order") }
            state.mixKey(try Noise.dh(e, re))
            let ct = try state.decryptAndHash(Data(rest.prefix(MLKEM.ciphertextBytes + 16)))
            rest = Data(rest.dropFirst(MLKEM.ciphertextBytes + 16))
            var ss = try dk.decapsulate(ct)
            state.mixKey(ss)
            ss.resetBytes(in: ss.indices)
            state.mixKey(try Noise.dh(s, re))
        }
        let payload = try state.decryptAndHash(rest)
        step += 1
        return payload
    }

    func split(sid: Data) throws -> Session {
        guard step == 2 else { throw Wire.Failure.malformed("handshake not finished") }
        let (k1, k2) = Noise.hkdf(state.ck, Data())
        let (send, recv) = role == .initiator ? (k1, k2) : (k2, k1)
        return Session(sid: sid, handshakeHash: state.h, sendKey: send, recvKey: recv, format: Wire.Format.pq.session)
    }
}

public enum Frame: Equatable, Sendable {
    case handshakeInit(deviceSigningKey: Data, message: Data, format: Wire.Format = .legacy)
    case handshakeResponse(sid: Data, message: Data, format: Wire.Format = .legacy)
    case transport(sid: Data, counter: UInt64, ciphertext: Data, format: Wire.Format = .legacy)

    public var format: Wire.Format {
        switch self {
        case .handshakeInit(_, _, let format), .handshakeResponse(_, _, let format), .transport(_, _, _, let format): format
        }
    }

    private func head(_ type: UInt8) -> Data {
        switch format {
        case .legacy: Data([Wire.version, type])
        case .unversioned: Data([0x10 + type])
        case .pq: Data([type == 3 ? 0x13 : 0x14 + type])
        }
    }

    public var sid: Data {
        switch self {
        case .handshakeInit(_, let message, _): Data(message.prefix(Wire.sidBytes))
        case .handshakeResponse(let sid, _, _), .transport(let sid, _, _, _): sid
        }
    }

    public var bytes: Data {
        switch self {
        case .handshakeInit(let key, let message, _): head(1) + key + message
        case .handshakeResponse(let sid, let message, _): head(2) + sid + message
        case .transport(let sid, let counter, let ciphertext, _):
            head(3) + sid + withUnsafeBytes(of: counter.littleEndian) { Data($0) } + ciphertext
        }
    }

    public var payload: String { bytes.base64URLEncodedString() }

    public init(bytes raw: Data) throws {
        let b = Data(raw)
        let sid = Wire.sidBytes
        guard let first = b.first else { throw Wire.Failure.malformed("not a wire frame") }
        let format: Wire.Format
        let type: UInt8
        let body: Data
        if first == Wire.version, b.count >= 2 {
            format = .legacy
            type = b[1]
            body = Data(b.dropFirst(2))
        } else if (0x11...0x13).contains(first) {
            format = .unversioned
            type = first - 0x10
            body = Data(b.dropFirst())
        } else if (0x15...0x16).contains(first) {
            format = .pq
            type = first - 0x14
            body = Data(b.dropFirst())
        } else {
            throw Wire.Failure.malformed("not a wire frame")
        }
        let (initMinimum, responseMinimum) = format == .pq ? (PQKex.initMinimum, PQKex.responseMinimum) : (96, 48)
        switch type {
        case 1 where body.count >= 32 + initMinimum && body.count <= 32 + 65_535:
            self = .handshakeInit(deviceSigningKey: body.prefix(32), message: Data(body.dropFirst(32)), format: format)
        case 2 where body.count >= sid + responseMinimum && body.count <= sid + 65_535:
            self = .handshakeResponse(sid: body.prefix(sid), message: Data(body.dropFirst(sid)), format: format)
        case 3 where format != .pq && body.count >= sid + 8 + 16:
            let counter = body.dropFirst(sid).prefix(8).reversed().reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            guard counter <= Wire.maxCounter else { throw Wire.Failure.malformed("counter out of range") }
            self = .transport(sid: body.prefix(sid), counter: counter, ciphertext: Data(body.dropFirst(sid + 8)), format: format)
        default:
            throw Wire.Failure.malformed("bad frame")
        }
    }

    public init(payload: String) throws {
        guard let bytes = Data(base64URLEncoded: payload) else { throw Wire.Failure.malformed("payload is not base64url") }
        try self.init(bytes: bytes)
    }
}

public struct Session: Sendable {
    public let format: Wire.Format
    public let sid: Data
    public let handshakeHash: Data
    let sendKey: SymmetricKey
    let recvKey: SymmetricKey
    public private(set) var sendCounter: UInt64 = 0
    public private(set) var lastReceived: UInt64?

    init(sid: Data, handshakeHash: Data, sendKey: Data, recvKey: Data, format: Wire.Format = .legacy) {
        self.format = format
        self.sid = sid
        self.handshakeHash = handshakeHash
        self.sendKey = SymmetricKey(data: sendKey)
        self.recvKey = SymmetricKey(data: recvKey)
    }

    public mutating func seal(_ plaintext: Data) throws -> Frame {
        guard sendCounter <= Wire.maxCounter else { throw Wire.Failure.malformed("session exhausted") }
        let counter = sendCounter
        let ciphertext = try Noise.encrypt(sendKey, counter, Data(), plaintext)
        sendCounter += 1
        return .transport(sid: sid, counter: counter, ciphertext: ciphertext, format: format)
    }

    public mutating func open(_ frame: Frame) throws -> Data {
        guard case .transport(let sid, let counter, let ciphertext, _) = frame else { throw Wire.Failure.malformed("not a transport frame") }
        guard frame.format == format else { throw Wire.Failure.malformed("wrong wire format") }
        guard sid == self.sid else { throw Wire.Failure.otherSession }
        if let lastReceived, counter <= lastReceived { throw Wire.Failure.replay }
        let plaintext = try Noise.decrypt(recvKey, counter, Data(), ciphertext)
        lastReceived = counter
        return plaintext
    }

    public mutating func seal(_ event: WireEvent) throws -> Frame { try seal(event.encoded()) }

    public mutating func openEvent(_ frame: Frame) throws -> WireEvent {
        try JSONDecoder().decode(WireEvent.self, from: open(frame))
    }
}

public struct HandshakePayload: Codable, Equatable, Sendable {
    public var ts: Int64
    public var proof: String?

    public init(ts: Int64, proof: String? = nil) {
        self.ts = ts
        self.proof = proof
    }

    public func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try encoder.encode(self)
    }
}

public struct ClientHandshake {
    private enum Pending {
        case classical(NoiseIKHandshake)
        case pq(NoiseIKhfsHandshake)
    }

    public let frame: Frame
    private let noise: Pending

    public init(identity: PhoneIdentity, pairing: QrPayload, format: Wire.Format = .legacy, now: Date = Date(), ephemeral: Data? = nil) throws {
        try self.init(identity: identity, pairing: pairing, format: format, now: now, ephemeral: ephemeral, kemSeed: nil, kem: MLKEM.platform)
    }

    init(identity: PhoneIdentity, pairing: QrPayload, format: Wire.Format, now: Date, ephemeral: Data?, kemSeed: Data?,
        kem: any MLKEM768Backend) throws {
        guard let roomId = pairing.roomId, let hostKey = Data(base64URLEncoded: pairing.macPubkey), hostKey.count == 32 else {
            throw Wire.Failure.malformed("pairing lacks room or host key")
        }
        let prologue = Wire.prologue(roomId: roomId, deviceSigningKey: identity.signingPublicKey, format: format)
        let proof = pairing.secret.map {
            YorozuCrypto.helloProof(secret: $0, pub: identity.sessionPublicKey.base64URLEncodedString(),
                spub: identity.signingPublicKey.base64URLEncodedString())
        }
        let payload = try HandshakePayload(ts: Int64(now.timeIntervalSince1970 * 1000), proof: proof).encoded()
        let message: Data
        if format == .pq {
            let noise = try NoiseIKhfsHandshake(role: .initiator, staticKey: identity.sessionPrivateKey, remoteStatic: hostKey,
                prologue: prologue, kem: kem, ephemeral: ephemeral, kemSeed: kemSeed)
            message = try noise.writeMessage(payload)
            self.noise = .pq(noise)
        } else {
            var noise = try NoiseIKHandshake(role: .initiator, staticKey: identity.sessionPrivateKey, remoteStatic: hostKey,
                prologue: prologue, ephemeral: ephemeral)
            message = try noise.writeMessage(payload)
            self.noise = .classical(noise)
        }
        frame = .handshakeInit(deviceSigningKey: identity.signingPublicKey, message: message, format: format)
    }

    public var sid: Data { frame.sid }

    var decapsulationKey: (any MLKEMDecapsulationKey)? {
        guard case .pq(let noise) = noise else { return nil }
        return noise.dk
    }

    public func finish(_ response: Frame) throws -> Session {
        guard case .handshakeResponse(let sid, let message, _) = response else { throw Wire.Failure.malformed("not a handshake response") }
        guard sid == self.sid else { throw Wire.Failure.otherSession }
        guard response.format == frame.format else {
            throw frame.format == .pq ? Wire.Failure.downgrade : Wire.Failure.malformed("wrong wire format")
        }
        switch noise {
        case .classical(var noise):
            _ = try noise.readMessage(message)
            return try noise.split(sid: sid, format: frame.format)
        case .pq(let noise):
            guard try noise.readMessage(message) == PQKex.responsePayload else { throw Wire.Failure.downgrade }
            return try noise.split(sid: sid)
        }
    }
}
