import Foundation
import Testing
import YorozuWire

@MainActor
final class FlowSession {
    let harness: ModelHarness
    let model: AppModel
    let transport: ScriptedTransport
    let id: String
    private var offset = 0

    init(_ capabilities: [String] = [], items: [ChatItem] = [], read: ReadCursor? = nil) async throws {
        let harness = try ModelHarness()
        self.harness = harness
        id = read?.convId ?? harness.convId
        _ = try harness.store(paired: true)
        harness.seed([Conversation(id: id, createdAt: 1, updatedAt: 1, items: items, read: read)])
        model = try await harness.openFirstSession(capabilities: capabilities)
        transport = try #require(harness.scripted)
        model.setActive(true)
        model.setOnScreen(id, true)
        await transport.setSendResult(true)
    }

    func row(_ id: String) -> ChatItem? {
        model.conversations[self.id]?.transcript.first { $0.id == id }
    }

    // Consume events in send order so a retry must produce a new frame.
    func next<T>(_ description: String, _ match: (WireEvent) -> T?) async throws -> T {
        for _ in 0..<100 {
            let events = await transport.all
            for event in events.dropFirst(offset) {
                offset += 1
                if let value = match(event) { return value }
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw NSError(domain: "FlowSession", code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Timed out waiting for \(description)"])
    }

    func nextMessage() async throws -> Message {
        try await next("message") { if case .message(let message) = $0 { message } else { nil } }
    }
}
