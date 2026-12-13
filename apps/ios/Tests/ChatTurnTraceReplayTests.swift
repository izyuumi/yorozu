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
        try #require([1, 2].contains(trace.version))
        try #require(trace.id == fileID)
        try #require(trace.end.thenAdvanceMs == quietMs)
        let optional: Set<ChatTurnTrace.Operation> = trace.version == 2 ? [.background, .foreground, .archive] : [.background, .foreground]
        try #require(trace.optionalSteps.allSatisfy { optional.contains($0) })
        let end = trace.end.state
        try #require(end.typing != nil)
        try #require(end.stalled != nil)
        try #require(end.transcript != nil)

        try #require((end.conversations != nil) == (trace.version == 2))
        let replay = try Replay(trace: trace)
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
    private(set) var transport = ScriptedTransport(trackConsumption: true)
    private var model: AppModel
    private var id: String { harness.convId }

    let trace: ChatTurnTrace
    private var resurrectedTitle: String?
    private var lateRow: ChatTurnTrace.Row?

    init(trace: ChatTurnTrace) throws {
        self.trace = trace
        let start = trace.start
        harness = try ModelHarness(convId: start.convId)
        clock = ChatTurnTraceClock(epochMs: start.clockMs)
        _ = try harness.store(paired: true)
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
        case .advance, .expect, .send, .rename, .archive, .delete, .react:
            break
        }
        switch op {
        case .wire:
            let event = try fields.take("event", as: WireEvent.self)
            if trace.id == "delete-survives-stale-list-and-reply" {
                resurrectedTitle = nil
                lateRow = nil
                if model.deleted == id && model.conversations[id] == nil {
                    switch event {
                    case .convList(let list):
                        resurrectedTitle = list.conversations?.first { $0.convId == id }?.title
                    case .reply(let reply) where reply.convId == id:
                        resurrectedTitle = ""
                        lateRow = ChatTurnTrace.Row(kind: "agent", id: reply.messageId, text: reply.text,
                            reactions: Reactions(), attachments: reply.attachments ?? [])
                    default: break
                    }
                }
            }
            switch event {
            case .convUpdate, .reaction:
                try #require(trace.version == 2)
                try await emit(.event(event))
            case .reply(let reply):
                try #require(trace.version == 2 || reply.attachments == nil)
                try await emit(.event(event))
            case .delivered, .runStarted, .typing, .error, .tool, .convList, .history:
                try await emit(.event(event))
            default:
                throw TraceError("\(location) unsupported wire event \(event.kind)")
            }
        case .rename:
            let title = try fields.take("title", as: String.self)
            try await perform(.convPatch(ConvPatch(convId: id, title: title))) {
                model.rename(id, to: title)
            }
        case .archive:
            let archived = try fields.take("archived", as: Bool.self)
            try await perform(.convPatch(ConvPatch(convId: id, archived: archived))) {
                model.setArchived(id, archived)
            }
        case .delete:
            try await perform(.convPatch(ConvPatch(convId: id, deleted: true))) {
                let accepted = model.delete(id)
                try #require(accepted)
            }
            let gone = await harness.settled { self.model.conversations[self.id] == nil }
            try #require(gone)
        case .react:
            let messageId = try fields.take("messageId", as: String.self)
            let emoji = try fields.take("emoji", as: String.self)
            let item = try #require(model.conversations[id]?.items.first { $0.id == messageId })
            let remove = item.reactions?.user == emoji
            let reaction = Reaction(convId: id, messageId: messageId, emoji: emoji, remove: remove)
            try await perform(.reaction(reaction)) {
                model.react(emoji, to: item, in: id)
            }
            let settled = await harness.settled {
                let row = self.model.conversations[self.id]?.items.first { $0.id == messageId }
                return row != nil && row?.reactions?.user == (remove ? nil : emoji)
            }
            try #require(settled)
        case .send:
            let message = try fields.take("message", as: Message.self)
            try #require(trace.version == 2 || message.attachments == nil)
            let attachments = ChatAttachment.list(message.attachments, uploaded: true) ?? []
            model.send(message.text, attachments: attachments, in: message.convId, messageId: message.messageId)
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
            transport = ScriptedTransport(trackConsumption: true)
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

    private func perform(_ expected: WireEvent, action: () throws -> Void) async throws {
        try #require(trace.version == 2)
        let before = await transport.sent.count
        try action()
        let deadline = ContinuousClock.now + .seconds(5)
        repeat {
            let sent = await transport.sent.dropFirst(before).filter { $0.kind == expected.kind }
            if !sent.isEmpty {
                try #require(Array(sent) == [expected])
                return
            }
            await Task.yield()
        } while ContinuousClock.now < deadline
        throw TraceError("Missing outbound \(expected.kind)")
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
        let v2 = trace.version == 2
        try #require(v2 || expected.conversations == nil)
        let all = model.conversations.values.sorted { $0.id < $1.id }
        let resurrected = model.deleted == id && model.conversations[id] != nil
        if let wanted = expected.conversations {
            var actual = all.map {
                ChatTurnTrace.Summary(id: $0.id, title: $0.title ?? "", archived: $0.archived == true, deleted: false)
            }
            if let deleted = model.deleted, model.conversations[deleted] == nil {
                actual.append(.init(id: deleted, title: "", archived: false, deleted: true))
            }
            actual.sort { $0.id < $1.id }
            if let resurrectedTitle, resurrected && wanted == [.init(id: id, title: "", archived: false, deleted: true)]
                && actual == [.init(id: id, title: resurrectedTitle, archived: false, deleted: false)] {
                withKnownIssue("Swift stale traffic restores erased chat https://github.com/izyuumi/yorozu/issues/912") {
                    #expect(actual == wanted, context)
                }
            } else {
                try #require(actual == wanted, context)
            }
        }
        if let transcript = expected.transcript {
            if !v2 { try #require(model.conversations[id] != nil, context) }
            let rows = (model.conversations[id]?.transcript ?? []).map { item in
                var row = ChatTurnTrace.Row(kind: item.kind.rawValue)
                if let failed = item.failedMessageId {
                    row.messageId = failed
                    if v2 {
                        row.errorCode = item.errorCode
                        row.offersResend = item.offersResend
                    }
                } else {
                    row.id = item.id
                    row.text = item.text
                }
                if v2 {
                    row.reactions = item.reactions ?? Reactions()
                    row.attachments = (item.attachments ?? []).map {
                        Attachment(id: $0.id, name: $0.name, mime: $0.mime, size: $0.size)
                    }
                }
                return row
            }
            if let lateRow, resurrected && transcript.isEmpty && rows == [lateRow] {
                withKnownIssue("Swift late reply restores erased transcript https://github.com/izyuumi/yorozu/issues/912") {
                    #expect(rows == transcript, context)
                }
            } else {
                try #require(rows == transcript, context)
            }
        }
    }
}

private struct TraceError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}
