import Darwin
import Foundation
import Testing
@testable import RemoteHostCore

@MainActor private final class FakeSession: RemoteHostSession {
    nonisolated(unsafe) var started = false
    nonisolated(unsafe) var received: [Signal] = []
    nonisolated(unsafe) var ended: String?
    let output: @MainActor (Signal) -> Void
    init(output: @escaping @MainActor (Signal) -> Void) { self.output = output }
    nonisolated func start() { started = true }
    nonisolated func receive(_ signal: Signal) { received.append(signal) }
    nonisolated func end(_ reason: String) {
        ended = reason
        MainActor.assumeIsolated { output(.end(reason)) }
    }
}

private struct Peer: Sendable {
    let fd: Int32

    init(_ path: String) throws {
        fd = socket(AF_UNIX, SOCK_STREAM, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard connected == 0 else { throw CocoaError(.fileNoSuchFile) }
        var wait = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    }

    func say(_ line: String) { _ = (line + "\n").withCString { write(fd, $0, strlen($0)) } }

    func line() async -> String? {
        await Task.detached {
            var bytes: [UInt8] = []
            var byte: UInt8 = 0
            while read(fd, &byte, 1) == 1 {
                if byte == 0x0a { return String(decoding: bytes, as: UTF8.self) }
                bytes.append(byte)
            }
            return nil
        }.value
    }

    func closed() async -> Bool {
        await Task.detached {
            var byte: UInt8 = 0
            return read(fd, &byte, 1) == 0
        }.value
    }

    func object() async -> [String: String] {
        guard let line = await line() else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: Data(line.utf8))) ?? ["raw": line]
    }

    func trust() async -> Bool {
        let challenge = await object()
        say(#"{"type":"auth","pubkey":"key","sig":"proof \#(challenge["nonce"] ?? "")"}"#)
        return await object() == ["type": "ready"]
    }
}

@MainActor @Suite(.serialized) struct RemoteHostServerTests {
    private final class World {
        var available = true
        var sessions: [FakeSession] = []
        let files = RemoteHostFiles(directory: NSTemporaryDirectory() + "yrh-\(UUID().uuidString.prefix(8))")

        @MainActor func server(uid: uid_t = getuid(), authTimeout: Duration = .seconds(10)) -> RemoteHostServer {
            RemoteHostServer(files: files, uid: uid, authTimeout: authTimeout, handlers: .init(
                verify: { nonce, pubkey, sig in pubkey == "key" && sig == "proof \(nonce)" },
                probe: { id, thumbnail in
                    self.available ? ProbeOutput.line(locked: false, jpeg: thumbnail ? Data([0xff, 0xd8, 0xff]) : nil,
                        size: PixelSize(width: 854, height: 480), id: id) : nil
                },
                session: { output in
                    guard self.available else { return nil }
                    let session = FakeSession(output: output)
                    self.sessions.append(session)
                    return session
                }))
        }

        deinit { try? FileManager.default.removeItem(atPath: files.directory) }
    }

    private let world = World()

    private func mode(_ path: String) -> mode_t? {
        var info = stat()
        return lstat(path, &info) == 0 ? info.st_mode & 0o777 : nil
    }

    private func settled(_ done: () -> Bool) async -> Bool {
        for _ in 0..<200 where !done() { try? await Task.sleep(for: .milliseconds(10)) }
        return done()
    }

    @Test func theInstalledPathFitsAndTheDirectoryAndSocketArePrivate() throws {
        let installed = RemoteHostFiles(support: URL(filePath: "/Users/averyveryverylongusername/Library/Application Support"), bundleId: "to.yumi.yorozu")
        #expect(installed.socket == "/Users/averyveryverylongusername/Library/Application Support/to.yumi.yorozu/remote-host/host.sock")
        #expect(installed.socket.utf8.count <= RemoteHostServer.maxPath)
        let server = world.server()
        try server.start()
        #expect(mode(world.files.directory) == 0o700)
        #expect(mode(world.files.socket) == 0o600)
        #expect(throws: RemoteHostServer.Failure.inUse) { try world.server().start() }
        server.stop()
        #expect(mode(world.files.socket) == nil)
        let long = RemoteHostFiles(directory: "/tmp/" + String(repeating: "a", count: 100))
        let refused = RemoteHostServer(files: long, handlers: .init(verify: { _, _, _ in true }, probe: { _, _ in nil }, session: { _ in nil }))
        #expect(throws: RemoteHostServer.Failure.pathTooLong) { try refused.start() }
    }

    @Test func aStaleSocketIsReplacedAndAnotherFileIsNot() throws {
        let server = world.server()
        try world.files.prepare()
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: world.files.socket.utf8) }
        _ = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        close(fd)
        #expect(mode(world.files.socket) != nil)
        try server.start()
        server.stop()
        try Data("kept".utf8).write(to: URL(filePath: world.files.socket))
        #expect(throws: RemoteHostServer.Failure.notASocket) { try server.start() }
        #expect(try String(contentsOfFile: world.files.socket, encoding: .utf8) == "kept")
    }

    @Test func theMarkerIsPrivateAndNamesTheRoom() throws {
        try world.files.mark(room: "first")
        try world.files.mark(room: "room")
        #expect(mode(world.files.marker) == 0o600)
        #expect(mode(world.files.directory) == 0o700)
        #expect(try String(contentsOfFile: world.files.marker, encoding: .utf8) == "room\n")
        #expect(try FileManager.default.contentsOfDirectory(atPath: world.files.directory) == ["enabled"])
        try world.files.unmark()
        #expect(mode(world.files.marker) == nil)
        try world.files.unmark()
        try RemoteHostFiles(directory: world.files.directory + "/absent").unmark()
    }

    @Test func markerFailuresAreReported() throws {
        try world.files.prepare()
        try FileManager.default.createDirectory(atPath: world.files.marker + "/kept", withIntermediateDirectories: true)
        #expect(throws: RemoteHostFiles.Failure.self) { try world.files.unmark() }
        #expect(throws: RemoteHostFiles.Failure.self) { try world.files.mark(room: "room") }
        #expect(try FileManager.default.contentsOfDirectory(atPath: world.files.directory) == ["enabled"], "no temporary file is left")
    }

    @Test func anOversizedFrameClosesTheConnectionUnread() async throws {
        let server = world.server()
        try server.start()
        defer { server.stop() }
        let frame = { (bytes: Int) in
            let head = #"{"type":"session","id":"s","pad":""#
            return head + String(repeating: "あ", count: (bytes - head.utf8.count - 2) / 3) + String(repeating: "a", count: (bytes - head.utf8.count - 2) % 3) + #""}"#
        }
        let (largest, larger) = (frame(Signal.maxLine), frame(Signal.maxLine + 1))
        #expect(largest.utf8.count == Signal.maxLine)
        let over = try Peer(world.files.socket)
        defer { close(over.fd) }
        #expect(await over.trust())
        await Task.detached { over.say(larger) }.value
        #expect(await over.closed(), "EOF, not a timeout")
        #expect(world.sessions.isEmpty)
        let fits = try Peer(world.files.socket)
        defer { close(fits.fd) }
        #expect(await fits.trust())
        await Task.detached { fits.say(largest) }.value
        #expect(await settled { world.sessions.count == 1 })
    }

    @Test func anotherUserABadProofAndASilentPeerAreDropped() async throws {
        let stranger = world.server(uid: getuid() + 1)
        try stranger.start()
        #expect(await (try Peer(world.files.socket)).line() == nil)
        stranger.stop()

        let server = world.server(authTimeout: .milliseconds(100))
        try server.start()
        defer { server.stop() }
        let forger = try Peer(world.files.socket)
        #expect(await forger.object()["type"] == "challenge")
        forger.say(#"{"type":"auth","pubkey":"key","sig":"proof of something else"}"#)
        #expect(await forger.line() == nil)
        let early = try Peer(world.files.socket)
        _ = await early.line()
        early.say(#"{"type":"probe","id":"1"}"#)
        #expect(await early.line() == nil, "nothing is served before the proof")
        let silent = try Peer(world.files.socket)
        _ = await silent.line()
        #expect(await silent.line() == nil)
    }

    @Test func probesAndOneSessionShareAConnection() async throws {
        let server = world.server()
        try server.start()
        defer { server.stop() }
        let peer = try Peer(world.files.socket)
        #expect(await peer.trust())
        peer.say(#"{"type":"session","id":"s"}"#)
        #expect(await settled { world.sessions.first?.started == true })
        let session = try #require(world.sessions.first)
        session.output(.offer("v=0"))
        #expect(await peer.line() == #"{"id":"s","sdp":"v=0","type":"offer"}"#)
        peer.say(#"{"type":"probe","id":"p","thumbnail":true}"#)
        #expect(await peer.line() == #"{"height":480,"id":"p","locked":false,"thumbnail":"/9j/","type":"probe","width":854}"#)
        peer.say(#"{"type":"answer","id":"other","sdp":"no"}"#)
        peer.say(#"{"type":"answer","id":"s","sdp":"yes"}"#)
        #expect(await settled { !session.received.isEmpty })
        #expect(session.received == [.answer("yes")])

        let second = try Peer(world.files.socket)
        #expect(await second.trust())
        second.say(#"{"type":"session","id":"t"}"#)
        #expect(await second.line() == #"{"id":"t","reason":"busy","type":"end"}"#)
        close(second.fd)
        close(peer.fd)
        #expect(await settled { session.ended != nil })
        #expect(session.ended == "disconnected")
        #expect(world.sessions.count == 1)
    }

    @Test func aMissingPermissionRefusesAndRevokingEndsTheSession() async throws {
        let server = world.server()
        try server.start()
        defer { server.stop() }
        let peer = try Peer(world.files.socket)
        #expect(await peer.trust())
        peer.say(#"{"type":"session","id":"s"}"#)
        #expect(await settled { !world.sessions.isEmpty })
        world.available = false
        server.endSession("permission")
        #expect(await peer.line() == #"{"id":"s","reason":"permission","type":"end"}"#)
        #expect(world.sessions[0].ended == "permission")
        for type in ["probe", "session"] {
            peer.say(#"{"type":"\#(type)","id":"x"}"#)
            #expect(await peer.object() == ["type": "error", "id": "x", "reason": "unavailable"])
        }
    }

    @Test func stoppingTellsThePeerAndCloses() async throws {
        let server = world.server()
        try server.start()
        let peer = try Peer(world.files.socket)
        #expect(await peer.trust())
        peer.say(#"{"type":"session","id":"s"}"#)
        #expect(await settled { !world.sessions.isEmpty })
        server.stop()
        #expect(await peer.line() == #"{"id":"s","reason":"stopped","type":"end"}"#)
        #expect(await peer.line() == nil)
        #expect(throws: (any Error).self) { try Peer(world.files.socket) }
    }
}
