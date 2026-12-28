import Darwin
import Foundation

public protocol RemoteHostSession: AnyObject {
    func start()
    func receive(_ signal: Signal)
    func end(_ reason: String)
}

@MainActor public final class RemoteHostServer {
    public struct Handlers {
        public var verify: (_ nonce: String, _ pubkey: String, _ sig: String) -> Bool
        public var probe: (_ id: String, _ thumbnail: Bool) async -> Data?
        public var session: (_ output: @escaping @MainActor (Signal) -> Void) -> (any RemoteHostSession)?

        public init(verify: @escaping (String, String, String) -> Bool, probe: @escaping (String, Bool) async -> Data?,
                    session: @escaping (@escaping @MainActor (Signal) -> Void) -> (any RemoteHostSession)?) {
            self.verify = verify
            self.probe = probe
            self.session = session
        }
    }

    public enum Failure: Error, Equatable {
        case pathTooLong, notASocket, inUse, system(Int32)
    }

    public static let maxPath = 103
    static let maxConnections = 8

    private struct Request: Decodable {
        var type: String
        var id: String?
        var thumbnail: Bool?
        var pubkey: String?
        var sig: String?
    }

    private struct Live {
        let id: String
        let connection: Connection
        let session: any RemoteHostSession
    }

    private let files: RemoteHostFiles
    private var path: String { files.socket }
    private let uid: uid_t
    private let authTimeout: Duration
    private let handlers: Handlers
    private var listener: (any DispatchSourceRead)?
    private var bound: (dev_t, ino_t)?
    private var connections: [ObjectIdentifier: Connection] = [:]
    private var live: Live?

    public init(files: RemoteHostFiles, uid: uid_t = getuid(), authTimeout: Duration = .seconds(10), handlers: Handlers) {
        self.files = files
        self.uid = uid
        self.authTimeout = authTimeout
        self.handlers = handlers
    }

    public func start() throws {
        guard listener == nil else { return }
        guard path.utf8.count <= Self.maxPath else { throw Failure.pathTooLong }
        try files.prepare()
        try removeStale()
        let fd = try Self.socket()
        do {
            guard Self.withAddress(path, { Darwin.bind(fd, $0, $1) }) == 0 else { throw Failure.system(errno) }
            var info = stat()
            guard chmod(path, 0o600) == 0, lstat(path, &info) == 0 else { throw Failure.system(errno) }
            bound = (info.st_dev, info.st_ino)
            guard listen(fd, 8) == 0, fcntl(fd, F_SETFL, O_NONBLOCK) == 0 else { throw Failure.system(errno) }
        } catch {
            close(fd)
            unlinkBound()
            throw error
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        source.setEventHandler { [weak self] in MainActor.assumeIsolated { self?.accept(fd) } }
        source.setCancelHandler { close(fd) }
        source.resume()
        listener = source
    }

    public func stop(_ reason: String = "stopped") {
        endSession(reason)
        listener?.cancel()
        listener = nil
        unlinkBound()
        for connection in connections.values { connection.close() }
        connections = [:]
    }

    public func endSession(_ reason: String) {
        live?.session.end(reason)
        live = nil
    }

    private func removeStale() throws {
        var info = stat()
        guard lstat(path, &info) == 0 else { return }
        guard info.st_mode & S_IFMT == S_IFSOCK, info.st_uid == getuid() else { throw Failure.notASocket }
        let fd = try Self.socket()
        defer { close(fd) }
        guard Self.withAddress(path, { connect(fd, $0, $1) }) != 0 else { throw Failure.inUse }
        guard unlink(path) == 0 else { throw Failure.system(errno) }
    }

    private func unlinkBound() {
        var info = stat()
        if let bound, lstat(path, &info) == 0, info.st_dev == bound.0, info.st_ino == bound.1 { unlink(path) }
        bound = nil
    }

    private static func socket() throws -> Int32 {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure.system(errno) }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        return fd
    }

    private static func withAddress(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> Int32) -> Int32 {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
    }

    private func accept(_ listener: Int32) {
        while true {
            let fd = Darwin.accept(listener, nil, nil)
            guard fd >= 0 else { return }
            var peer = uid_t.max
            var group = gid_t.max
            guard connections.count < Self.maxConnections, getpeereid(fd, &peer, &group) == 0, peer == uid else {
                close(fd)
                continue
            }
            _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
            var on: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            let connection = Connection(fd: fd)
            connections[ObjectIdentifier(connection)] = connection
            connection.read { [weak self, weak connection] lines in
                guard let self, let connection else { return }
                guard let lines else { return self.drop(connection) }
                for line in lines where connection.open { self.receive(line, from: connection) }
            }
            connection.send(["type": "challenge", "nonce": connection.nonce])
            let timeout = authTimeout
            Task { [weak self, weak connection] in
                try? await Task.sleep(for: timeout)
                if let self, let connection, !connection.trusted { self.drop(connection) }
            }
        }
    }

    private func drop(_ connection: Connection) {
        guard connections.removeValue(forKey: ObjectIdentifier(connection)) != nil else { return }
        connection.close()
        guard let live, live.connection === connection else { return }
        self.live = nil
        live.session.end("disconnected")
    }

    private func receive(_ line: Data, from connection: Connection) {
        let request = try? JSONDecoder().decode(Request.self, from: line)
        guard connection.trusted else {
            guard let request, request.type == "auth", let pubkey = request.pubkey, let sig = request.sig,
                  handlers.verify(connection.nonce, pubkey, sig) else { return drop(connection) }
            connection.trusted = true
            return connection.send(["type": "ready"])
        }
        guard let request, let id = request.id, (1...64).contains(id.utf8.count) else { return }
        switch request.type {
        case "probe":
            Task {
                if let line = await handlers.probe(id, request.thumbnail == true) { connection.send(line) } else { refuse(id, connection) }
            }
        case "session":
            open(id, connection)
        default:
            guard let live, live.id == id, live.connection === connection, let signal = Signal(line: line) else { return }
            live.session.receive(signal)
        }
    }

    private func open(_ id: String, _ connection: Connection) {
        guard live == nil else { return connection.send(Signal.end("busy").line(id: id)) }
        let session = handlers.session { [weak self, weak connection] signal in
            guard let self, let connection, let live = self.live, live.id == id, live.connection === connection else { return }
            connection.send(signal.line(id: id))
            if case .end = signal { self.live = nil }
        }
        guard let session else { return refuse(id, connection) }
        live = Live(id: id, connection: connection, session: session)
        session.start()
    }

    private func refuse(_ id: String, _ connection: Connection) {
        connection.send(["type": "error", "id": id, "reason": "unavailable"])
    }
}

@MainActor private final class Connection {
    let nonce = Data((0..<32).map { _ in UInt8.random(in: .min ... .max) }).base64EncodedString()
        .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    var trusted = false
    private(set) var open = true
    private let fd: Int32
    private let io: DispatchIO
    private var buffer = LineBuffer()

    init(fd: Int32) {
        self.fd = fd
        io = DispatchIO(type: .stream, fileDescriptor: fd, queue: .main) { _ in Darwin.close(fd) }
        io.setLimit(lowWater: 1)
    }

    func read(_ handler: @escaping @MainActor ([Data]?) -> Void) {
        io.read(offset: 0, length: .max, queue: .main) { [weak self] done, data, _ in
            let bytes = data.map { Data($0) } ?? Data()
            MainActor.assumeIsolated {
                guard let self, self.open else { return }
                if !bytes.isEmpty { handler(self.buffer.append(bytes)) }
                if done || self.buffer.overflowed { handler(nil) }
            }
        }
    }

    func send(_ message: [String: String]) {
        guard let json = try? JSONSerialization.data(withJSONObject: message, options: [.sortedKeys]) else { return }
        send(json + Data([0x0a]))
    }

    func send(_ line: Data) {
        guard open else { return }
        io.write(offset: 0, data: line.withUnsafeBytes { DispatchData(bytes: $0) }, queue: .main) { _, _, _ in }
    }

    func close() {
        guard open else { return }
        open = false
        shutdown(fd, SHUT_RD)
        io.close()
    }
}
