import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct AppModelSyncTests {
    private let harness: ModelHarness

    init() throws {
        harness = try ModelHarness()
        _ = try harness.store(paired: true)
    }

    private func historyRequests(_ transport: ScriptedTransport) async -> [WireEvent] {
        await transport.sent.filter {
            if case .historyRequest = $0 { return true }
            return false
        }
    }

    private func sent(_ request: WireEvent, over transport: ScriptedTransport) async -> Bool {
        for _ in 0..<100 {
            if await transport.sent.contains(request) { return true }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return false
    }

    @Test func aLateHistoryAnswerIsAppliedWithoutAdvancingTheNextRequest() async throws {
        let ids = [harness.convId, WireEvent.newId(), WireEvent.newId()]
        harness.seed(ids.map { Conversation(id: $0, createdAt: 1, updatedAt: 1, rev: 1) })
        let transport = ScriptedTransport()
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        let model = harness.makeModel()
        defer { model.unpair() }

        try #require(await sent(.convList(ConvList()), over: transport))
        let summaries = ids.map { ConvSummary(convId: $0, updatedAt: 1, rev: 1, title: "Synced") }
        await transport.emit(.event(.convList(ConvList(conversations: summaries))))
        try #require(await harness.settled { model.conversations[ids[0]]?.title == "Synced" })

        let requests = ids.map { WireEvent.historyRequest(HistoryRequest(convId: $0)) }
        model.open(ids[0])
        model.open(ids[1])
        try #require(await sent(requests[0], over: transport))

        await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        try #require(await sent(requests[1], over: transport))
        model.open(ids[2])
        await transport.emit(.event(.history(History(convId: ids[0], items: [], more: false, rev: 2))))
        try #require(await harness.settled { model.conversations[ids[0]]?.rev == 2 })
        try await Task.sleep(for: .milliseconds(100))
        #expect(await historyRequests(transport) == Array(requests.prefix(2)))

        await transport.emit(.event(.history(History(convId: ids[1], items: [], more: false, rev: 2))))
        try #require(await sent(requests[2], over: transport))
        #expect(await historyRequests(transport) == requests)
    }

    private func item(_ seq: Int, _ id: String) -> HistoryItem {
        HistoryItem(kind: .agent, id: id, seq: seq, ts: Int64(seq), text: "Reply \(seq)")
    }

    private func listed(_ held: Conversation, rev: Int) async throws -> (AppModel, ScriptedTransport) {
        harness.seed([held])
        let transport = ScriptedTransport()
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        let model = harness.makeModel()
        try #require(await sent(.convList(ConvList()), over: transport))
        await list(rev: rev, over: transport)
        return (model, transport)
    }

    private func list(rev: Int, title: String? = nil, over transport: ScriptedTransport) async {
        await transport.emit(.event(.convList(ConvList(conversations: [
            ConvSummary(convId: harness.convId, updatedAt: 9, rev: rev, title: title),
        ]))))
    }

    private func held(_ ids: [String], seqs: [Int]) -> Conversation {
        Conversation(id: harness.convId, createdAt: 1, updatedAt: 9,
            items: zip(seqs, ids).map { ChatItem(item($0, $1)) },
            oldestSeq: seqs.min(), newestSeq: seqs.max(), complete: true, rev: 1)
    }

    private func asked(_ count: Int, over transport: ScriptedTransport) async -> [WireEvent] {
        for _ in 0..<100 {
            if await historyRequests(transport).count >= count { break }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return await historyRequests(transport)
    }

    private func newest() -> WireEvent { .historyRequest(HistoryRequest(convId: harness.convId)) }

    private func cursor(_ after: Int) -> WireEvent { .historyRequest(HistoryRequest(convId: harness.convId, after: after)) }

    @Test func aHeldConversationIsAskedForItsNewestPageOncePerLaunch() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held(ids, seqs: [4, 5]), rev: 1)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [newest()])
        await transport.emit(.event(.history(History(convId: harness.convId, items: [item(4, ids[0]), item(5, ids[1])], more: false, rev: 1))))
        await list(rev: 1, title: "Again", over: transport)
        try #require(await harness.settled { model.conversations[self.harness.convId]?.title == "Again" })
        model.open(harness.convId)
        #expect(await asked(2, over: transport) == [newest(), cursor(5)])
        #expect(model.conversations[harness.convId]?.items.map(\.id) == ids)
    }

    @Test func aFirstNewestPageIsNotAskedForAgain() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(Conversation(id: harness.convId, createdAt: 1, updatedAt: 9, rev: 1), rev: 2)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [newest()])
        await transport.emit(.event(.history(History(convId: harness.convId, items: [item(1, ids[0]), item(2, ids[1])], more: false, rev: 2))))
        await list(rev: 2, title: "Again", over: transport)
        try #require(await harness.settled { model.conversations[self.harness.convId]?.title == "Again" })
        model.open(harness.convId)
        #expect(await asked(2, over: transport) == [newest(), cursor(2)])
        #expect(model.conversations[harness.convId]?.items.map(\.id) == ids)
    }

    @Test func openingAConversationAsksAgainForANewestPageThatFailed() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held(ids, seqs: [4, 5]), rev: 1)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [newest()])
        await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        try #require(await harness.settled { !model.catchingUp.contains(self.harness.convId) })
        model.open(harness.convId)
        #expect(await asked(2, over: transport) == [newest(), cursor(5)])
        await transport.emit(.event(.history(History(convId: harness.convId, after: 5, items: [], more: false, rev: 1))))
        #expect(await asked(3, over: transport) == [newest(), cursor(5), newest()])
    }

    @Test func aNewSessionAsksAgainForAnUnansweredNewestPage() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held(ids, seqs: [4, 5]), rev: 1)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [newest()])
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        await list(rev: 1, over: transport)
        #expect(await asked(2, over: transport) == [newest(), newest()])
    }

    @Test func theNewestPageBringsBackAReplyBelowTheCursor() async throws {
        let ids = (0..<6).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held([ids[0], ids[1], ids[3], ids[4]], seqs: [1, 2, 4, 5]), rev: 2)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await transport.emit(.event(.history(History(convId: harness.convId, after: 5, items: [], more: false, rev: 2))))
        #expect(await asked(2, over: transport) == [cursor(5), newest()])
        await transport.emit(.event(.history(History(convId: harness.convId,
            items: ids.enumerated().map { item($0.offset + 1, $0.element) }, more: true, rev: 3))))

        try #require(await harness.settled { model.conversations[self.harness.convId]?.items.count == 5 })
        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == Array(ids.prefix(5)))
        #expect(conversation.items.map(\.seq) == [1, 2, 3, 4, 5])
        #expect(conversation.newestSeq == 5)
        #expect(conversation.oldestSeq == 1)
        #expect(conversation.rev == 2)
        #expect(conversation.complete == true)
    }

    @Test func theNewestPageKeepsACachedReplyItLacks() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        var cached = held(Array(ids.suffix(3)), seqs: [4, 5, 6])
        cached.items[1].presentation = Presentation(blocks: [.text("Card")])
        let (model, transport) = try await listed(cached, rev: 1)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [newest()])
        await transport.emit(.event(.history(History(convId: harness.convId,
            items: [item(3, ids[0]), item(4, ids[1]), item(6, ids[3])], more: false, rev: 1))))

        try #require(await harness.settled { model.conversations[self.harness.convId]?.items.count == 4 })
        #expect(model.conversations[harness.convId]?.items.map(\.id) == ids)
    }

    @Test func aCursorAnswerWithoutItsCursorIsNotAskedAgain() async throws {
        let ids = (0..<3).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held(Array(ids.prefix(2)), seqs: [4, 5]), rev: 2)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await transport.emit(.event(.history(History(convId: harness.convId, items: [item(6, ids[2])], more: false, rev: 2))))
        #expect(await asked(2, over: transport) == [cursor(5), newest()])
        await transport.emit(.event(.history(History(convId: harness.convId,
            items: ids.enumerated().map { item($0.offset + 4, $0.element) }, more: false, rev: 2))))
        try #require(await harness.settled { !model.catchingUp.contains(self.harness.convId) })
        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(5), newest(), cursor(6)])
        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.newestSeq == 6)
        #expect(conversation.rev == 2)
    }
}
