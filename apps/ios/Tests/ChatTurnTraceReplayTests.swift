import Foundation
import Testing
import YorozuWire

private func chatTurnFiles() throws -> [URL] {
    let directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../testdata/chat-turn").standardizedFileURL
    let entries: [URL] = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    var files: [URL] = entries.filter { $0.pathExtension == "json" }
    files.sort { $0.lastPathComponent < $1.lastPathComponent }
    try #require(!files.isEmpty)
    return files
}

@MainActor
@Suite(.serialized) struct ChatTurnTraceReplayTests {
    @Test(arguments: try chatTurnFiles())
    func replay(_ file: URL) async throws {
        let data = try Data(contentsOf: file)
        let trace = try ChatTurnTrace.decode(ChatTurnTrace.self, from: data)
        let fileID = file.deletingPathExtension().lastPathComponent
        let quietMs: Int64 = 900_000
        try #require(trace.version == 1)
        try #require(trace.id == fileID)
        try #require(trace.end.thenAdvanceMs == quietMs)
        let end = trace.end.state
        try #require(end.typing != nil)
        try #require(end.stalled != nil)
        try #require(end.transcript != nil)

        let replay = try Replay(start: trace.start)
        do {
            try await replay.start(trace.start)
            for (index, step) in trace.steps.enumerated() {
                try await replay.apply(step, at: "\(trace.id) step \(index + 1)")
            }
            try replay.check(end, "end")
            try replay.advance(trace.end.thenAdvanceMs) {
                try replay.check(end, "quiet interval")
            }
        } catch {
            await replay.transport.finishUpdates()
            throw error
        }
        await replay.transport.finishUpdates()
    }
}

@MainActor
private final class Replay {
    let harness: ModelHarness
    let clock: ChatTurnTraceClock
    private(set) var transport = ScriptedTransport()
    private var model: AppModel
    private let id: String

    init(start: ChatTurnTrace.Start) throws {
        id = start.convId
        harness = try ModelHarness()
        clock = ChatTurnTraceClock(epochMs: start.clockMs)
        _ = try harness.store(paired: true)
        harness.seed([Conversation(id: id, createdAt: 1, updatedAt: 1)])
        harness.transports.fails = false
        harness.transports.scripted = transport
        model = harness.makeModel(dateNow: { [clock] in clock.date })
        configure()
    }

    private func configure() {
        model.now = { [clock] in clock.wallMs }
        model.clock = { [clock] in clock.instant }
        model.setActive(true)
        model.setVisible(id)
        model.setOnScreen(id, true)
        clock.observe(model, in: id)
    }

    func start(_ start: ChatTurnTrace.Start) async throws {
        try await connect(start.peerInfo)
        model.open(id)
        let summary = ConvSummary(convId: id, updatedAt: start.clockMs, rev: 0)
        let list = ConvList(conversations: [summary])
        try await emit(.event(.convList(list)))
        let history = History(convId: id, items: [], more: false, rev: 0)
        try await emit(.event(.history(history)))
        let catchingUp = model.catchingUp.contains(id)
        try #require(!catchingUp)
        try check(.init(typing: false, stalled: false, transcript: []), "start")
    }

    private func connect(_ event: WireEvent) async throws {
        guard case .peerInfo(let host) = event else { throw TraceError("Expected peer_info") }
        await transport.setSendResult(true)
        await transport.emit(.state(.ready))
        try await emit(.sessionOpen(host))
        try #require(model.hostReady)
    }

    private func emit(_ update: RelayConnection.Update) async throws {
        let applied = await transport.emitAndWait(update)
        try #require(applied)
        clock.observe(model, in: id)
    }

    func apply(_ step: [String: JSONValue], at location: String) async throws {
        var fields = step
        let op = try fields.take("op", as: ChatTurnTrace.Operation.self)
        switch op {
        case .wire, .connect, .background, .foreground, .disconnect, .relaunch:
            if fields["note"] != nil { _ = try fields.take("note", as: String.self) }
        case .advance, .expect, .send:
            break
        }
        switch op {
        case .wire:
            let event = try fields.take("event", as: WireEvent.self)
            switch event {
            case .delivered, .runStarted, .typing, .reply, .error, .tool, .convList, .history:
                try await emit(.event(event))
            default:
                throw TraceError("\(location) unsupported wire event \(event.kind)")
            }
        case .send:
            let message = try fields.take("message", as: Message.self)
            model.send(message.text, in: message.convId, messageId: message.messageId)
            let sending = await harness.settled { () -> Bool in
                let conversation: Conversation? = self.model.conversations[message.convId]
                let item: ChatItem? = conversation?.items.first { $0.id == message.messageId }
                return item?.status == .sending
            }
            try #require(sending)
            let sent = await transport.messages.last
            try #require(sent == message)
            try await emit(.accepted(messageId: message.messageId))
        case .disconnect:
            try await emit(.state(.offline))
        case .connect:
            try await connect(fields.take("peerInfo", as: WireEvent.self))
        case .background:
            _ = model.enterBackground()
        case .foreground:
            model.resume()
        case .relaunch:
            await transport.finishUpdates()
            transport = ScriptedTransport()
            harness.transports.scripted = transport
            model = harness.makeModel(dateNow: { [clock] in clock.date })
            configure()
        case .advance:
            let ms = try fields.take("ms", as: Int64.self)
            try #require(ms >= 0)
            advance(ms) {}
        case .expect:
            _ = try fields.take("invariant", as: Bool.self)
            let why = try fields.take("why", as: String.self)
            try check(fields.take("state", as: ChatTurnTrace.State.self), "\(location) \(why)")
        }
        let keys: [String] = fields.keys.sorted()
        try #require(keys.isEmpty, "\(location) unexpected fields \(keys)")
        clock.observe(model, in: id)
    }

    func advance(_ ms: Int64, check: () throws -> Void) rethrows {
        try clock.advance(ms, model: model, in: id, check: check)
    }

    func check(_ expected: ChatTurnTrace.State, _ checkpoint: String) throws {
        let context = Comment(rawValue: "\(checkpoint) at \(clock.wallMs) ms")
        if let typing = expected.typing {
            let actualTyping = model.typing.contains(id)
            #expect(actualTyping == typing, context)
        }
        if let stalled = expected.stalled {
            let actualStalled = model.stalled.contains(id)
            #expect(actualStalled == stalled, context)
        }
        if let transcript = expected.transcript {
            let saved: Conversation? = model.conversations[id]
            let conversation = try #require(saved, context)
            let rows: [[String: String]] = conversation.transcript.map { (item: ChatItem) -> [String: String] in
                if let failed = item.failedMessageId {
                    return ["kind": "error", "messageId": failed]
                }
                return ["kind": item.kind.rawValue, "id": item.id, "text": item.text]
            }
            #expect(rows == transcript, context)
        }
    }
}

private struct TraceError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

private extension ModelHarness {
    func makeModel(dateNow: @escaping @MainActor () -> Date) -> AppModel {
        AppModel(demo: false, storage: storage, migration: migration, cache: cache,
            transport: { [transports] _, local in
                transports.local = local
                return try transports.make()
            }, shares: { [] }, notifications: {}, defaults: defaults, dateNow: dateNow)
    }
}

private extension ScriptedTransport {
    func emitAndWait(_ update: RelayConnection.Update) -> Bool {
        emit(update)
        return false
    }

    func finishUpdates() {}
}
