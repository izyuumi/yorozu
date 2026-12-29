import CryptoKit
import Foundation

public enum LocalPairing {
    public static let flag = "local-pair"
    public static let timeout = Duration.seconds(5)

    public struct Found: Equatable, Sendable {
        public let path: String
        public let room: String
        public let signingKey: Data
    }

    public enum Failure: Error, Equatable, Sendable {
        case notFound
        case hostFailed
    }

    public static func find(port: Int = Direct.port, timeout: Duration = LocalPairing.timeout, urlSession: URLSession = .shared)
        async throws -> Found {
        try await find(urls: urls(port: port), timeout: timeout) { URLSessionPairingSocket(urlSession.webSocketTask(with: $0)) }
    }

    public static func hostAnswers(room: String, port: Int = Direct.port, timeout: Duration = LocalPairing.timeout,
        urlSession: URLSession = .shared) async -> Bool {
        await hostAnswers(room: room, urls: urls(port: port), timeout: timeout) { URLSessionPairingSocket(urlSession.webSocketTask(with: $0)) }
    }

    static func hostAnswers(room: String, urls: [URL], timeout: Duration, connect: @Sendable (URL) -> any LocalPairingSocket) async -> Bool {
        for url in urls {
            if let answer = try? await race(connect(url), timeout: timeout, identify), answer.room == room { return true }
        }
        return false
    }

    static func urls(port: Int) -> [URL] {
        ["127.0.0.1", "[::1]"].compactMap { URL(string: "ws://\($0):\(port)") }
    }

    static func find(urls: [URL], timeout: Duration, connect: @Sendable (URL) -> any LocalPairingSocket) async throws -> Found {
        var failure = Failure.notFound
        for url in urls {
            do {
                return try await ask(connect(url), timeout: timeout)
            } catch Failure.hostFailed {
                failure = .hostFailed
            } catch {}
        }
        throw failure
    }

    static func ask(_ socket: any LocalPairingSocket, timeout: Duration,
        sleep: @escaping RacingConnection.Sleep = { try await Task.sleep(for: $0) }) async throws -> Found {
        try await race(socket, timeout: timeout, sleep: sleep, exchange)
    }

    private static func race<Answer: Sendable>(_ socket: any LocalPairingSocket, timeout: Duration,
        sleep: @escaping RacingConnection.Sleep = { try await Task.sleep(for: $0) },
        _ talk: @escaping @Sendable (any LocalPairingSocket) async throws -> Answer) async throws -> Answer {
        try await withThrowingTaskGroup(of: Answer.self) { group in
            group.addTask { try await talk(socket) }
            group.addTask {
                try await sleep(timeout)
                throw Failure.notFound
            }
            defer {
                group.cancelAll()
                socket.close()
            }
            guard let found = try await group.next() else { throw Failure.notFound }
            return found
        }
    }

    @Sendable private static func identify(_ socket: any LocalPairingSocket) async throws -> (room: String, key: Data) {
        let nonce = Direct.newNonce()
        try await socket.send(text(["type": "probe", "nonce": nonce]))
        let answer = try await object(socket.receive())
        guard answer["type"] as? String == "probe", let pubkey = answer["pubkey"] as? String, let sig = answer["sig"] as? String,
              let room = verify(nonce: nonce, pubkey: pubkey, sig: sig), let key = Data(base64URLEncoded: pubkey) else {
            throw Failure.notFound
        }
        return (room, key)
    }

    @Sendable static func exchange(_ socket: any LocalPairingSocket) async throws -> Found {
        let (room, key) = try await identify(socket)
        try await socket.send(text(["type": "local_pair"]))
        let reply = try await object(socket.receive())
        guard reply["type"] as? String == "local_pair" else { throw Failure.notFound }
        guard let path = reply["path"] as? String, path.hasPrefix("/") else { throw Failure.hostFailed }
        return Found(path: path, room: room, signingKey: key)
    }

    public static func verify(nonce: String, pubkey: String, sig: String) -> String? {
        guard let key = Data(base64URLEncoded: pubkey), key.count == 32 else { return nil }
        let room = Data(SHA256.hash(data: key)).base64URLEncodedString()
        return Direct.verifyProbe(room: room, nonce: nonce, pubkey: pubkey, sig: sig) ? room : nil
    }

    private static func text(_ message: [String: String]) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: message), as: UTF8.self)
    }

    private static func object(_ text: String) throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { throw Failure.notFound }
        return object
    }
}

protocol LocalPairingSocket: Sendable {
    func send(_ text: String) async throws
    func receive() async throws -> String
    func close()
}

struct URLSessionPairingSocket: LocalPairingSocket {
    let task: URLSessionWebSocketTask

    init(_ task: URLSessionWebSocketTask) {
        self.task = task
        task.maximumMessageSize = 64 << 10
        task.resume()
    }

    func send(_ text: String) async throws { try await task.send(.string(text)) }

    func receive() async throws -> String {
        guard case .string(let text) = try await task.receive() else { throw LocalPairing.Failure.notFound }
        return text
    }

    func close() { task.cancel(with: .normalClosure, reason: nil) }
}
