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

    private func list(rev: Int, over transport: ScriptedTransport) async {
        await transport.emit(.event(.convList(ConvList(conversations: [ConvSummary(convId: harness.convId, updatedAt: 9, rev: rev)]))))
    }

    private func held(_ ids: [String], seqs: [Int]) -> Conversation {
        Conversation(id: harness.convId, createdAt: 1, updatedAt: 9,
            items: zip(seqs, ids).map { ChatItem(item($0, $1)) },
            oldestSeq: seqs.min(), newestSeq: seqs.max(), complete: true, rev: 1)
    }

    @Test func aChangedConversationIsAskedForItsNewestPageOncePerLaunch() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held(ids, seqs: [4, 5]), rev: 3)
        defer { model.unpair() }
        let cursor = WireEvent.historyRequest(HistoryRequest(convId: harness.convId, after: 5))
        let newest = WireEvent.historyRequest(HistoryRequest(convId: harness.convId))

        try #require(await sent(cursor, over: transport))
        await transport.emit(.event(.history(History(convId: harness.convId, after: 5, items: [], more: false, rev: 2))))
        try #require(await sent(newest, over: transport))
        #expect(await historyRequests(transport) == [cursor, newest])

        await list(rev: 3, over: transport)
        await transport.emit(.event(.history(History(convId: harness.convId, items: [item(4, ids[0]), item(5, ids[1])], more: false, rev: 2))))
        await transport.emit(.event(.history(History(convId: harness.convId, after: 5, items: [], more: false, rev: 2))))
        try #require(await harness.settled { !model.catchingUp.contains(self.harness.convId) })
        try await Task.sleep(for: .milliseconds(100))
        #expect(await historyRequests(transport) == [cursor, newest, cursor])
        #expect(model.conversations[harness.convId]?.items.map(\.id) == ids)
    }

    @Test func theNewestPageBringsBackAReplyBelowTheCursor() async throws {
        let ids = (0..<5).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held([ids[0], ids[1], ids[3], ids[4]], seqs: [1, 2, 4, 5]), rev: 2)
        defer { model.unpair() }

        try #require(await sent(.historyRequest(HistoryRequest(convId: harness.convId, after: 5)), over: transport))
        await transport.emit(.event(.history(History(convId: harness.convId, after: 5, items: [], more: false, rev: 2))))
        try #require(await sent(.historyRequest(HistoryRequest(convId: harness.convId)), over: transport))
        await transport.emit(.event(.history(History(convId: harness.convId,
            items: ids.enumerated().map { item($0.offset + 1, $0.element) }, more: false, rev: 2))))

        try #require(await harness.settled { model.conversations[self.harness.convId]?.items.count == 5 })
        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.items.map(\.seq) == [1, 2, 3, 4, 5])
        #expect(conversation.newestSeq == 5)
        #expect(conversation.oldestSeq == 1)
        #expect(conversation.rev == 2)
        #expect(conversation.complete == true)
    }

    @Test func aConversationWithoutACursorIsAskedOnce() async throws {
        let (model, transport) = try await listed(Conversation(id: harness.convId, createdAt: 1, updatedAt: 1, rev: 1), rev: 2)
        defer { model.unpair() }
        let newest = WireEvent.historyRequest(HistoryRequest(convId: harness.convId))

        try #require(await sent(newest, over: transport))
        await transport.emit(.event(.history(History(convId: harness.convId, items: [], more: false, rev: 2))))
        try #require(await harness.settled { model.conversations[self.harness.convId]?.rev == 2 })
        try await Task.sleep(for: .milliseconds(100))
        #expect(await historyRequests(transport) == [newest])
    }

    @Test func aNewestPageAboveTheCursorLeavesTheCursorForTheCatchUp() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        let (model, transport) = try await listed(held([ids[0], ids[1]], seqs: [4, 5]), rev: 2)
        defer { model.unpair() }
        let cursor = WireEvent.historyRequest(HistoryRequest(convId: harness.convId, after: 5))
        let newest = WireEvent.historyRequest(HistoryRequest(convId: harness.convId))

        try #require(await sent(cursor, over: transport))
        await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        try #require(await sent(newest, over: transport))
        await transport.emit(.event(.history(History(convId: harness.convId, items: [item(8, ids[2]), item(9, ids[3])], more: true, rev: 2))))

        try #require(await harness.settled { model.conversations[self.harness.convId]?.items.count == 4 })
        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.newestSeq == 5)
        #expect(conversation.oldestSeq == 4)
        #expect(conversation.rev == 1)
        #expect(conversation.complete == true)
        try #require(await harness.settled { model.catchingUp.contains(self.harness.convId) })
        try await Task.sleep(for: .milliseconds(100))
        #expect(await historyRequests(transport) == [cursor, newest, cursor])
    }
}
