import Foundation
import Testing
@testable import YorozuWire

struct PQInteropTests {
    static func node() -> URL? {
        let path = ProcessInfo.processInfo.environment["PATH"]?.split(separator: ":").map(String.init) ?? []
        return (path + ["/opt/homebrew/bin", "/usr/local/bin"])
            .map { URL(fileURLWithPath: $0).appendingPathComponent("node") }
            .first { FileManager.default.isExecutableFile(atPath: $0.path) }
    }

    final class Lines {
        private let handle: FileHandle
        private var buffer = Data()

        init(_ handle: FileHandle) { self.handle = handle }

        func next() throws -> String {
            while true {
                if let end = buffer.firstIndex(of: 0x0a) {
                    let line = String(decoding: buffer[buffer.startIndex..<end], as: UTF8.self)
                    buffer = Data(buffer[(end + 1)...])
                    return line
                }
                let chunk = handle.availableData
                guard !chunk.isEmpty else { throw Wire.Failure.malformed("the TS host exited") }
                buffer += chunk
            }
        }
    }

    @Test func aRealPQHandshakeAndAHundredBoxesEachWayWithTheTSHost() throws {
        guard let node = Self.node() else {
            if ProcessInfo.processInfo.environment["CI"] != nil { Issue.record("node is required for the TS host interop test") }
            return
        }
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("pq-host.mjs")
        let room = "interop-\(UUID().uuidString)"
        let process = Process()
        let input = Pipe()
        let output = Pipe()
        process.executableURL = node
        process.arguments = [script.path, room]
        process.standardInput = input
        process.standardOutput = output
        try process.run()
        defer {
            try? input.fileHandleForWriting.close()
            process.terminate()
        }
        let lines = Lines(output.fileHandleForReading)
        func send(_ line: String) { input.fileHandleForWriting.write(Data("\(line)\n".utf8)) }

        let hostStatic = try Data(hex: lines.next())
        let identity = PhoneIdentity.generate()
        let pairing = QrPayload(v: 3, relayUrl: "wss://relay.test", macPubkey: hostStatic.base64URLEncodedString(), token: "", roomId: room, pq: true)
        let client = try ClientHandshake(identity: identity, pairing: pairing, format: .pq)
        #expect(client.frame.bytes.first == 0x15)
        let sig = try YorozuCrypto.signFrame(priv: identity.signingPrivateKey, data: Data(client.frame.payload.utf8))
        send("init \(client.frame.bytes.hex) \(sig.hex)")
        let answer = try lines.next().split(separator: " ").map(String.init)
        try #require(answer.count == 3 && answer[0] == "response", "\(answer)")
        #expect(answer[2] == "pq1")
        let response = try Frame(bytes: Data(hex: answer[1]))
        #expect(response.format == .pq)
        var session = try client.finish(response)
        #expect(client.decapsulationKey == nil)

        for index in 0..<100 {
            let plain = Data("box \(index) \(UUID().uuidString)".utf8)
            send("box \(try session.seal(plain).bytes.hex)")
            let echo = try lines.next().split(separator: " ").map(String.init)
            try #require(echo.count == 2 && echo[0] == "box", "\(echo)")
            #expect(try session.open(Frame(bytes: Data(hex: echo[1]))) == plain)
        }
        #expect(session.sendCounter == 100 && session.lastReceived == 99)
    }
}
