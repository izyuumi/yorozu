import CryptoKit
import Foundation
import Network
import Testing
@testable import YorozuWire

struct PQRelayTests {
    @Test func theQrPinsWithPq1AndKeepsItsVersion() throws {
        let key = Data(repeating: 7, count: 32).base64URLEncodedString()
        for v in [1, 3] {
            let pinned = try QrPayload.decode("yorozu://pair?v=\(v)&relay=wss://relay.example/ws&key=\(key)&token=tok&room=r&pq=1")
            #expect(pinned.v == v && pinned.pq == true)
            #expect(try QrPayload.decode(pinned.encoded()) == pinned)
            let plain = try QrPayload.decode("yorozu://pair?v=\(v)&relay=wss://relay.example/ws&key=\(key)&token=tok&room=r&pq=0")
            #expect(plain.pq == nil)
            #expect(try !plain.encoded().contains("pq="))
        }
        #expect(throws: (any Error).self) { try QrPayload.decode("yorozu://pair?v=4&relay=wss://relay.example/ws&key=\(key)&token=tok&pq=1") }
        let stored = try JSONDecoder().decode(QrPayload.self, from: Data(#"{"v":3,"relayUrl":"wss://r","macPubkey":"k","token":"t"}"#.utf8))
        #expect(stored.pq == nil)
    }

    @Test func aPinnedClientRefusesAClassicalAnswerAndRetriesPQ() async throws {
        let host = try LoopbackHost(mode: .classicalAnswerToPQ)
        defer { host.stop() }
        let run = try await host.connect(pinned: true)
        defer { run.stop() }
        try await host.wait("two pq1 inits on two sockets") { $0.inits.count >= 2 && $0.connections >= 2 }
        #expect(host.snapshot.inits.allSatisfy { $0 == [0x15] })
        #expect(await run.states.contains(.hostOffline))
        #expect(await run.opened == 0)
    }

    @Test func aPinnedClientWithoutAnAnswerFailsClosedAndRetriesPQ() async throws {
        let host = try LoopbackHost(mode: .silent)
        defer { host.stop() }
        let run = try await host.connect(pinned: true, handshakeTimeout: .milliseconds(300))
        defer { run.stop() }
        try await host.wait("two pq1 inits on two sockets") { $0.inits.count >= 2 && $0.connections >= 2 }
        #expect(host.snapshot.inits.allSatisfy { $0 == [0x15] })
        #expect(await run.states.contains(.hostOffline))
        #expect(await run.opened == 0)
    }

    @Test func aPairedDeviceUpgradesToPQOnItsNextConnectWithoutRePairing() async throws {
        let host = try LoopbackHost(mode: .both)
        defer { host.stop() }
        let run = try await host.connect(pinned: false)
        defer { run.stop() }
        try await host.wait("hello over pq1") { $0.helloOverPQ }
        let seen = host.snapshot
        #expect(seen.inits == [[0x03, 0x01], [0x15]])
        #expect(seen.connections == 1)
        #expect(seen.rooms == [run.pairing.roomId])
        #expect(seen.signingKeys == [run.identity.signingPublicKey, run.identity.signingPublicKey])
        #expect(seen.statics == [run.identity.sessionPublicKey, run.identity.sessionPublicKey])
        try await run.eventually("session open") { await run.opened == 1 }
        #expect(await run.states.last == .ready)
        #expect(await run.peers.first?.capabilities.contains(PQKex.capability) == true)
    }

    @Test func theClientPersistsThePinBeforeRedialingOverPQ() async throws {
        let host = try LoopbackHost(mode: .both)
        defer { host.stop() }
        let pins = Pins()
        let run = try await host.connect(pinned: false, pinPQ: { pins.add(host.snapshot.inits) })
        defer { run.stop() }
        try await run.eventually("session open") { await run.opened == 1 }
        #expect(pins.seen == [[[0x03, 0x01]]])
        #expect(host.snapshot.inits == [[0x03, 0x01], [0x15]])
    }

    @Test func aPinnedClientOpensAPQSessionAtOnce() async throws {
        let host = try LoopbackHost(mode: .both)
        defer { host.stop() }
        let pins = Pins()
        let run = try await host.connect(pinned: true, pinPQ: { pins.add(host.snapshot.inits) })
        defer { run.stop() }
        try await host.wait("hello over pq1") { $0.helloOverPQ }
        #expect(host.snapshot.inits == [[0x15]])
        try await run.eventually("session open") { await run.opened == 1 }
        #expect(pins.seen.isEmpty)
    }

    @Test func aPQSessionWithPqPush1StoresThenSendsOneFreshKeyAndTheClassicalLegSendsNone() async throws {
        let host = try LoopbackHost(mode: .both, capabilities: [UnversionedWire.capability, PQKex.capability, PushPreview.pqCapability])
        defer { host.stop() }
        let stored = StoredKeys()
        let run = try await host.connect(pinned: false, previewKeys: stored.store)
        defer { run.stop() }
        try await host.wait("a preview key over pq1") { !$0.previewKeys.isEmpty }
        #expect(host.snapshot.inits == [[0x03, 0x01], [0x15]])
        #expect(host.snapshot.classicalPreviewKeys == 0)
        #expect(stored.keys.map { $0.base64URLEncodedString() } == host.snapshot.previewKeys)
        #expect(stored.keys.allSatisfy { $0.count == 32 })
    }

    @Test func noKeyWithoutPqPush1OrOverAClassicalSession() async throws {
        for capabilities in [[UnversionedWire.capability, PQKex.capability], [UnversionedWire.capability, PushPreview.pqCapability]] {
            let host = try LoopbackHost(mode: .both, capabilities: capabilities)
            defer { host.stop() }
            let stored = StoredKeys()
            let run = try await host.connect(pinned: false, previewKeys: stored.store)
            defer { run.stop() }
            try await run.eventually("session open") { await run.opened == 1 }
            try await Task.sleep(for: .milliseconds(300))
            #expect(stored.keys.isEmpty)
            #expect(host.snapshot.previewKeys.isEmpty && host.snapshot.classicalPreviewKeys == 0)
        }
    }
}

final class StoredKeys: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [Data] = []
    var keys: [Data] { lock.withLock { stored } }
    var store: @Sendable (Data) -> Bool { { [self] key in lock.withLock { stored.append(key) }; return true } }
}

final class Pins: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [[[UInt8]]] = []
    var seen: [[[UInt8]]] { lock.withLock { calls } }
    func add(_ inits: [[UInt8]]) { lock.withLock { calls.append(inits) } }
}

actor ClientRun {
    nonisolated let pairing: QrPayload
    nonisolated let identity: PhoneIdentity
    private let connection: RelayConnection
    private(set) var states: [RelayConnection.State] = []
    private(set) var peers: [PeerInfo] = []
    var opened: Int { peers.count }

    init(pairing: QrPayload, identity: PhoneIdentity, connection: RelayConnection) {
        self.pairing = pairing
        self.identity = identity
        self.connection = connection
    }

    func add(_ update: RelayConnection.Update) {
        switch update {
        case .state(let state): states.append(state)
        case .sessionOpen(let peer): peers.append(peer)
        default: break
        }
    }

    nonisolated func stop() { Task { await connection.stop() } }

    nonisolated func eventually(_ what: String, _ check: @Sendable () async -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(10)
        while ContinuousClock.now < deadline {
            if await check() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw Wire.Failure.malformed("timed out: \(what)")
    }
}

final class LoopbackHost: @unchecked Sendable {
    enum Mode { case silent, classicalAnswerToPQ, both }

    struct Snapshot {
        var port: UInt16?
        var connections = 0
        var inits: [[UInt8]] = []
        var rooms: [String?] = []
        var signingKeys: [Data] = []
        var statics: [Data] = []
        var helloOverPQ = false
        var previewKeys: [String] = []
        var classicalPreviewKeys = 0
        var failure: String?
    }

    private let mode: Mode
    private let capabilities: [String]
    private let room = UUID().uuidString
    private let key = Curve25519.KeyAgreement.PrivateKey()
    private let listener: NWListener
    private let queue = DispatchQueue(label: "yorozu.tests.pq-loopback-host")
    private let lock = NSLock()
    private var recorded = Snapshot()
    private var connections: [NWConnection] = []
    private var sessions: [Data: (session: Session, pq: Bool)] = [:]

    var snapshot: Snapshot { lock.withLock { recorded } }

    init(mode: Mode, capabilities: [String] = [UnversionedWire.capability, PQKex.capability]) throws {
        self.mode = mode
        self.capabilities = capabilities
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let webSocket = NWProtocolWebSocket.Options()
        webSocket.autoReplyPing = true
        parameters.defaultProtocolStack.applicationProtocols.insert(webSocket, at: 0)
        listener = try NWListener(using: parameters)
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready: self.lock.withLock { self.recorded.port = self.listener.port?.rawValue }
            case .failed(let error): self.record { $0.failure = "listener: \(error)" }
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { return connection.cancel() }
            self.connections.append(connection)
            self.record { $0.connections += 1 }
            connection.stateUpdateHandler = { [weak self] state in
                guard let self, case .ready = state else { return }
                self.send(["type": "nonce", "nonce": "n1"], on: connection)
                self.receive(on: connection)
            }
            connection.start(queue: self.queue)
        }
        listener.start(queue: queue)
    }

    func connect(pinned: Bool, handshakeTimeout: Duration = RelayConnection.handshakeTimeout,
        pinPQ: (@Sendable () -> Void)? = nil, previewKeys: (@Sendable (Data) -> Bool)? = nil) async throws -> ClientRun {
        try await wait("listener ready") { $0.port != nil }
        let port = try #require(snapshot.port)
        let pairing = QrPayload(v: 3, relayUrl: "ws://127.0.0.1:\(port)", macPubkey: key.publicKey.rawRepresentation.base64URLEncodedString(),
            token: "", roomId: room, pq: pinned ? true : nil)
        let identity = PhoneIdentity.generate()
        let dial = try #require(URL(string: "ws://127.0.0.1:\(port)/?room=\(room)"))
        let connection = RelayConnection(path: .relay, dial: dial, pairing: pairing, identity: identity, relayKnows: true,
            local: PeerInfo(app: "pq-relay-test"), urlSession: URLSession(configuration: .ephemeral), handshakeTimeout: handshakeTimeout,
            pinPQ: pinPQ, previewKeys: previewKeys)
        let run = ClientRun(pairing: pairing, identity: identity, connection: connection)
        let updates = await connection.updates()
        Task { for await update in updates { await run.add(update) } }
        await connection.start()
        return run
    }

    func stop() {
        queue.sync {
            listener.cancel()
            for connection in connections {
                connection.stateUpdateHandler = nil
                connection.cancel()
            }
            connections.removeAll()
        }
    }

    func wait(_ what: String, _ check: (Snapshot) -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(10)
        while ContinuousClock.now < deadline {
            let state = snapshot
            if let failure = state.failure { throw Wire.Failure.malformed(failure) }
            if check(state) { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw Wire.Failure.malformed("timed out: \(what)")
    }

    private func record(_ change: (inout Snapshot) -> Void) { lock.withLock { change(&recorded) } }

    private func send(_ message: [String: Any], on connection: NWConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: message) else { return record { $0.failure = "encode" } }
        let context = NWConnection.ContentContext(identifier: "relay", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
        connection.send(content: data, contentContext: context, isComplete: true, completion: .idempotent)
    }

    private func receive(on connection: NWConnection) {
        connection.receiveMessage { [weak self] data, context, _, error in
            guard let self, error == nil else { return }
            let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            if metadata?.opcode == .close { return }
            if let data, metadata?.opcode == .text,
               let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                do { try self.handle(message, on: connection) } catch { self.record { $0.failure = "host: \(error)" } }
            }
            self.receive(on: connection)
        }
    }

    private func handle(_ message: [String: Any], on connection: NWConnection) throws {
        switch message["type"] as? String {
        case "join":
            record { $0.rooms.append(message["roomId"] as? String) }
            send(["type": "joined", "roomId": room, "ownerOnline": true, "flowControl": false], on: connection)
        case "frame":
            guard let payload = message["payload"] as? String else { return record { $0.failure = "frame without payload" } }
            let frame = try Frame(payload: payload)
            switch frame {
            case .handshakeInit(let signingKey, let noiseMessage, let format):
                record { $0.inits.append(Array(frame.bytes.prefix(format == .legacy ? 2 : 1))); $0.signingKeys.append(signingKey) }
                try answer(frame, signingKey: signingKey, message: noiseMessage, format: format, on: connection)
            case .transport(let sid, _, _, _):
                guard var entry = sessions[sid] else { return }
                let event = try entry.session.openEvent(frame)
                sessions[sid] = entry
                if case .peerInfo = event, entry.pq { record { $0.helloOverPQ = true } }
                if case .pushPreviewKey(let sent) = event {
                    record { entry.pq ? $0.previewKeys.append(sent.key) : ($0.classicalPreviewKeys += 1) }
                }
            case .handshakeResponse:
                record { $0.failure = "a response from the client" }
            }
        default:
            break
        }
    }

    private func answer(_ frame: Frame, signingKey: Data, message: Data, format: Wire.Format, on connection: NWConnection) throws {
        let prologue = Wire.prologue(roomId: room, deviceSigningKey: signingKey, format: format)
        let sid = frame.sid
        let response: Frame
        var session: Session
        if format == .pq {
            switch mode {
            case .silent: return
            case .classicalAnswerToPQ:
                return reply(.handshakeResponse(sid: sid, message: Data(count: 48), format: .unversioned), on: connection)
            case .both:
                let noise = try NoiseIKhfsHandshake(role: .responder, staticKey: key.rawRepresentation, prologue: prologue)
                _ = try noise.readMessage(message)
                record { $0.statics.append(noise.remoteStatic ?? Data()) }
                response = .handshakeResponse(sid: sid, message: try noise.writeMessage(PQKex.responsePayload), format: .pq)
                session = try noise.split(sid: sid)
            }
        } else {
            var noise = try NoiseIKHandshake(role: .responder, staticKey: key.rawRepresentation, prologue: prologue)
            _ = try noise.readMessage(message)
            record { $0.statics.append(noise.remoteStatic ?? Data()) }
            response = .handshakeResponse(sid: sid, message: try noise.writeMessage(Data()), format: format)
            session = try noise.split(sid: sid, format: format)
        }
        let hello = try session.seal(.peerInfo(PeerInfo(app: "pq-loopback-host", capabilities: capabilities)))
        sessions[sid] = (session, format == .pq)
        reply(response, on: connection)
        reply(hello, on: connection)
    }

    private func reply(_ frame: Frame, on connection: NWConnection) {
        send(["type": "frame", "payload": frame.payload], on: connection)
    }
}
