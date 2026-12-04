import CryptoKit
import Foundation
import Testing
@testable import YorozuWire

struct PQHandshakeTests {
    let v = try! PQFixture.vectors()

    var identity: PhoneIdentity {
        let signing = try! Curve25519.Signing.PrivateKey(rawRepresentation: Data(hex: v.deviceSigningSeed))
        let device = try! Curve25519.KeyAgreement.PrivateKey(rawRepresentation: Data(hex: v.deviceStaticPrivate))
        return PhoneIdentity(signingPrivateKey: signing.rawRepresentation, signingPublicKey: signing.publicKey.rawRepresentation,
            sessionPrivateKey: device.rawRepresentation, sessionPublicKey: device.publicKey.rawRepresentation)
    }

    var pairing: QrPayload {
        QrPayload(v: 3, relayUrl: "wss://relay.test", macPubkey: try! Data(hex: v.hostStaticPublic).base64URLEncodedString(),
            token: "", roomId: v.room)
    }

    func client(_ kem: any MLKEM768Backend) throws -> ClientHandshake {
        try ClientHandshake(identity: identity, pairing: pairing, format: .pq, now: Date(timeIntervalSince1970: Double(v.ts) / 1000),
            ephemeral: Data(hex: v.initiatorEphemeralPrivate), kemSeed: Data(hex: v.kemSeedD) + Data(hex: v.kemSeedZ), kem: kem)
    }

    @Test func theSharedVectorsHoldForEveryBackend() throws {
        #expect(PQKex.protocolName == v.protocolName)
        #expect(Wire.prologue(roomId: v.room, deviceSigningKey: identity.signingPublicKey, format: .pq) == (try Data(hex: v.prologue)))
        #expect(identity.signingPublicKey == (try Data(hex: v.deviceSigningPublic)))
        #expect(PQKex.responsePayload == (try Data(hex: v.responsePayload)))
        for (name, kem) in PQFixture.backends {
            let client = try client(kem)
            guard case .handshakeInit(_, let message, .pq) = client.frame else { throw Wire.Failure.malformed("not a pq init") }
            #expect(message == (try Data(hex: v.message1)), "\(name)")
            #expect(client.frame.bytes == (try Data(hex: v.initFrame)), "\(name)")
            #expect(client.sid == (try Data(hex: v.sid)))
            #expect(YorozuCrypto.verifyFrame(pub: identity.signingPublicKey, data: Data(client.frame.payload.utf8),
                signature: try Data(hex: v.initSignature)))
            let response = try Frame(bytes: Data(hex: v.responseFrame))
            #expect(response.format == .pq)
            var session = try client.finish(response)
            #expect(client.decapsulationKey == nil)
            #expect(session.format == .unversioned)
            #expect(session.handshakeHash == (try Data(hex: v.handshakeHash)), "\(name)")
            #expect(session.sendKey.data == (try Data(hex: v.initiatorSendKey)), "\(name)")
            #expect(session.recvKey.data == (try Data(hex: v.initiatorReceiveKey)), "\(name)")
            #expect(try session.open(Frame(bytes: Data(hex: v.responderFirstBox))) == (try Data(hex: v.boxPlaintext)))
            #expect(try session.seal(Data(hex: v.boxPlaintext)).bytes == (try Data(hex: v.initiatorFirstBox)), "\(name)")
        }
    }

    @Test func theTestResponderReproducesTheHostsResponse() throws {
        let responder = try NoiseIKhfsHandshake(role: .responder, staticKey: Data(hex: v.hostStaticPrivate), prologue: Data(hex: v.prologue),
            kem: NativeMLKEM768Backend(), ephemeral: Data(hex: v.responderEphemeralPrivate), encapsRandomness: Data(hex: v.encapsRandomnessM))
        #expect(try responder.readMessage(Data(hex: v.message1)) == (try Data(hex: v.initPayload)))
        #expect(responder.re1 == (try Data(hex: v.kemPublicKey)))
        #expect(responder.remoteStatic == identity.sessionPublicKey)
        #expect(try responder.writeMessage(PQKex.responsePayload) == (try Data(hex: v.message2)))
        #expect(responder.re1 == nil)
        let (ct, ss) = try NativeMLKEM768Backend().encapsulate(Data(hex: v.kemPublicKey), m: Data(hex: v.encapsRandomnessM))
        #expect(ct == (try Data(hex: v.kemCiphertext)))
        #expect(ss == (try Data(hex: v.kemSharedSecret)))
        let host = try responder.split(sid: Data(hex: v.sid))
        #expect(host.handshakeHash == (try Data(hex: v.handshakeHash)))
        #expect(host.sendKey.data == (try Data(hex: v.initiatorReceiveKey)))
    }

    @Test func pqFramesUseTheirOwnHeadsAndLengths() throws {
        let sid = Data(repeating: 3, count: 8)
        let initFrame = Frame.handshakeInit(deviceSigningKey: Data(repeating: 1, count: 32), message: Data(count: PQKex.initMinimum), format: .pq)
        let response = Frame.handshakeResponse(sid: sid, message: Data(count: PQKex.responseMinimum), format: .pq)
        #expect(initFrame.bytes.first == 0x15 && response.bytes.first == 0x16)
        #expect(try Frame(bytes: initFrame.bytes) == initFrame)
        #expect(try Frame(bytes: response.bytes) == response)
        #expect(PQKex.initMinimum == 32 + 1200 + 48 + 16 && PQKex.responseMinimum == 32 + 1104 + 16)
        #expect(throws: Wire.Failure.malformed("bad frame")) { try Frame(bytes: initFrame.bytes.dropLast()) }
        #expect(throws: Wire.Failure.malformed("bad frame")) { try Frame(bytes: response.bytes.dropLast()) }
        #expect(throws: Wire.Failure.malformed("bad frame")) { try Frame(bytes: Data([0x15]) + Data(count: 32 + 65_536)) }
        #expect(throws: Wire.Failure.malformed("not a wire frame")) { try Frame(bytes: Data([0x17]) + Data(count: 2000)) }
        #expect(throws: Wire.Failure.malformed("not a wire frame")) { try Frame(bytes: Data([0x25]) + Data(count: 2000)) }
        #expect(throws: Wire.Failure.malformed("bad frame")) { try Frame(bytes: Data([0x03, 0x05]) + Data(count: 2000)) }
        #expect(String(decoding: Wire.prologue(roomId: "room", deviceSigningKey: Data([0xff]), format: .pq), as: UTF8.self) == "yorozu-pq1|room|_w")
        #expect(Wire.Format.pq.afterHandshakeTimeout(onRelay: true, awaitingResponse: true) == .pq)
        #expect(PQKex.capability == "pq-kex-1")
    }

    @Test func aPinnedClientRefusesAClassicalResponseWithADowngradeError() throws {
        let peers = PQPeers()
        let pq = try peers.client(.pq)
        #expect(pq.frame.bytes.first == 0x15)
        for format in [Wire.Format.unversioned, .legacy] {
            let classical = try peers.client(format)
            let answer = try peers.answer(classical).response
            guard case .handshakeResponse(_, let message, _) = answer else { throw Wire.Failure.malformed("no answer") }
            #expect(throws: Wire.Failure.downgrade) { try pq.finish(.handshakeResponse(sid: pq.sid, message: message, format: format)) }
        }
        #expect(throws: Wire.Failure.otherSession) {
            try pq.finish(.handshakeResponse(sid: Data(count: 8), message: Data(count: 48), format: .unversioned))
        }
    }

    @Test func aResponseThatIsNotPq1FailsTheHandshake() throws {
        let peers = PQPeers()
        for payload in [Data(), Data(#"{"kex":"classical"}"#.utf8), Data(#"{"kex": "pq1"}"#.utf8)] {
            let client = try peers.client(.pq)
            guard case .handshakeInit(_, let message, _) = client.frame else { throw Wire.Failure.malformed("not an init") }
            let responder = try NoiseIKhfsHandshake(role: .responder, staticKey: peers.host.rawRepresentation, prologue: peers.prologue(.pq))
            _ = try responder.readMessage(message)
            let reply = try responder.writeMessage(payload)
            #expect(throws: Wire.Failure.downgrade) { try client.finish(.handshakeResponse(sid: client.sid, message: reply, format: .pq)) }
        }
    }

    @Test func aFlippedByteInEkCtOrThePrologueBreaksTheHandshake() throws {
        let peers = PQPeers()
        let client = try peers.client(.pq)
        guard case .handshakeInit(_, let message, _) = client.frame else { throw Wire.Failure.malformed("not an init") }
        var ek = message
        ek[32 + 100] ^= 0x01
        #expect(throws: Wire.Failure.decrypt) {
            try NoiseIKhfsHandshake(role: .responder, staticKey: peers.host.rawRepresentation, prologue: peers.prologue(.pq)).readMessage(ek)
        }
        var prologue = peers.prologue(.pq)
        prologue[0] ^= 0x01
        #expect(throws: Wire.Failure.decrypt) {
            try NoiseIKhfsHandshake(role: .responder, staticKey: peers.host.rawRepresentation, prologue: prologue).readMessage(message)
        }
        #expect(throws: Wire.Failure.decrypt) {
            try NoiseIKhfsHandshake(role: .responder, staticKey: peers.host.rawRepresentation, prologue: peers.prologue(.unversioned))
                .readMessage(message)
        }
        guard case .handshakeResponse(_, var reply, _) = try peers.answer(client).response else { throw Wire.Failure.malformed("no answer") }
        reply[32 + 500] ^= 0x01
        #expect(throws: Wire.Failure.decrypt) { try client.finish(.handshakeResponse(sid: client.sid, message: reply, format: .pq)) }
        #expect(client.decapsulationKey == nil)
    }

    @Test func splicingClassicalAndPQMessagesFails() throws {
        let peers = PQPeers()
        let classical = try peers.client(.unversioned)
        let pq = try peers.client(.pq)
        guard case .handshakeInit(_, let classicalInit, _) = classical.frame,
              case .handshakeInit(_, let pqInit, _) = pq.frame else { throw Wire.Failure.malformed("not an init") }
        guard case .handshakeResponse(_, let pqReply, _) = try peers.answer(pq).response else { throw Wire.Failure.malformed("no answer") }
        #expect(throws: Wire.Failure.self) {
            try classical.finish(.handshakeResponse(sid: classical.sid, message: pqReply, format: .unversioned))
        }
        #expect(throws: Wire.Failure.self) {
            try NoiseIKhfsHandshake(role: .responder, staticKey: peers.host.rawRepresentation, prologue: peers.prologue(.pq))
                .readMessage(classicalInit + Data(count: PQKex.initMinimum))
        }
        #expect(throws: Wire.Failure.self) {
            var responder = try NoiseIKHandshake(role: .responder, staticKey: peers.host.rawRepresentation, prologue: peers.prologue(.unversioned))
            _ = try responder.readMessage(pqInit)
        }
        let fresh = try peers.client(.pq)
        guard case .handshakeResponse(_, let classicalReply, _) = try peers.answer(classical).response else {
            throw Wire.Failure.malformed("no answer")
        }
        #expect(throws: Wire.Failure.self) {
            try fresh.finish(.handshakeResponse(sid: fresh.sid, message: classicalReply + Data(count: PQKex.responseMinimum), format: .pq))
        }
    }

    @Test func everyHandshakeHasItsOwnEkAndDropsItsDkAfterMessageTwo() throws {
        let peers = PQPeers()
        var keys: Set<Data> = []
        for _ in 0..<100 {
            let client = try peers.client(.pq)
            guard case .handshakeInit(_, let message, _) = client.frame else { throw Wire.Failure.malformed("not an init") }
            let responder = try NoiseIKhfsHandshake(role: .responder, staticKey: peers.host.rawRepresentation, prologue: peers.prologue(.pq))
            _ = try responder.readMessage(message)
            keys.insert(try #require(responder.re1))
        }
        #expect(keys.count == 100)

        let client = try peers.client(.pq, kem: NativeMLKEM768Backend())
        let key = try #require(client.decapsulationKey as? NativeDecapsulationKey)
        #expect(key.bytes.contains { $0 != 0 })
        _ = try client.finish(peers.answer(client).response)
        #expect(client.decapsulationKey == nil)
        #expect(key.bytes.allSatisfy { $0 == 0 })
    }

    @Test(arguments: [true, false])
    func noReferenceToTheDkSurvivesMessageTwo(native: Bool) throws {
        let peers = PQPeers()
        let kem: any MLKEM768Backend = native ? NativeMLKEM768Backend() : MLKEM.platform
        let client = try peers.client(.pq, kem: kem)
        let response = try peers.answer(client).response
        weak let dropped = client.decapsulationKey
        #expect(dropped != nil)
        _ = try client.finish(response)
        #expect(client.decapsulationKey == nil)
        #expect(dropped == nil)
    }

    @Test func pqHandshakeTiming() throws {
        let peers = PQPeers()
        func median(_ format: Wire.Format, _ kem: any MLKEM768Backend) throws -> Double {
            var times: [Double] = []
            for _ in 0..<50 {
                let start = ContinuousClock.now
                let client = try peers.client(format, kem: kem)
                let (response, _) = try peers.answer(client, kem: kem)
                _ = try client.finish(response)
                let elapsed = ContinuousClock.now - start
                times.append(Double(elapsed.components.attoseconds) / 1e15 + Double(elapsed.components.seconds) * 1000)
            }
            return times.sorted()[25]
        }
        let classical = try median(.unversioned, MLKEM.platform)
        for (name, kem) in PQFixture.backends {
            let pq = try median(.pq, kem)
            print(String(format: "pq-hybrid-kex timing (%@): median of 50 classical %.3f ms, pq1 %.3f ms, difference %.3f ms",
                name, classical, pq, pq - classical))
        }
    }
}
