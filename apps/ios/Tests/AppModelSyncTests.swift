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

    private func held(_ ids: [String], seqs: [Int]) -> Conversation {
        Conversation(id: harness.convId, createdAt: 1, updatedAt: 9,
            items: zip(seqs, ids).map { ChatItem(item($0, $1)) },
            oldestSeq: seqs.min(), newestSeq: seqs.max(), complete: true, rev: 1)
    }

    private func opened(_ held: Conversation) async throws -> (AppModel, ScriptedTransport) {
        harness.seed([held])
        let transport = ScriptedTransport()
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        let model = harness.makeModel()
        try #require(await sent(.convList(ConvList()), over: transport))
        try await list("Listed", to: model, over: transport)
        model.open(harness.convId)
        return (model, transport)
    }

    private func list(_ title: String, to model: AppModel, over transport: ScriptedTransport) async throws {
        await transport.emit(.event(.convList(ConvList(conversations: [
            ConvSummary(convId: harness.convId, updatedAt: 9, rev: 1, title: title),
        ]))))
        try #require(await harness.settled { model.conversations[self.harness.convId]?.title == title })
    }

    private func answer(_ items: [HistoryItem] = [], after: Int? = nil, more: Bool = false, rev: Int = 1,
        over transport: ScriptedTransport) async {
        await transport.emit(.event(.history(History(convId: harness.convId, after: after, items: items, more: more, rev: rev))))
    }

    private func forget(over transport: ScriptedTransport) async {
        await transport.emit(.event(.convUpdate(ConvUpdate(convId: harness.convId, deleted: true))))
    }

    private func asked(_ count: Int, over transport: ScriptedTransport) async -> [WireEvent] {
        for _ in 0..<100 {
            if await historyRequests(transport).count >= count { break }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return await historyRequests(transport)
    }

    private func idle(_ model: AppModel) async -> Bool {
        await harness.settled { !model.catchingUp.contains(self.harness.convId) }
    }

    private func newest() -> WireEvent { .historyRequest(HistoryRequest(convId: harness.convId)) }

    private func cursor(_ after: Int) -> WireEvent { .historyRequest(HistoryRequest(convId: harness.convId, after: after)) }

    @Test func openingAConversationAsksForItsNewestPageOncePerLaunch() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), newest()])
        await answer([item(4, ids[0]), item(5, ids[1])], over: transport)
        try #require(await idle(model))

        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(5), newest(), cursor(5)])
        await answer(after: 5, over: transport)
        try #require(await idle(model))
        #expect(await historyRequests(transport) == [cursor(5), newest(), cursor(5)])
        #expect(model.conversations[harness.convId]?.items.map(\.id) == ids)
    }

    @Test func openingAConversationWithNoCursorAsksForItsNewestPageOnly() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(Conversation(id: harness.convId, createdAt: 1, updatedAt: 9, rev: 1))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [newest()])
        await answer([item(1, ids[0]), item(2, ids[1])], over: transport)
        try #require(await idle(model))

        #expect(await historyRequests(transport) == [newest()])
        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.oldestSeq == 1)
        #expect(conversation.newestSeq == 2)
        #expect(conversation.complete == true)
    }

    @Test func theNewestPageBringsBackAReplyBelowTheCursor() async throws {
        let ids = (0..<6).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held([ids[0], ids[1], ids[3], ids[4]], seqs: [1, 2, 4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), newest()])
        await answer(ids.enumerated().map { item($0.offset + 1, $0.element) }, more: true, rev: 3, over: transport)
        try #require(await idle(model))

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == Array(ids.prefix(5)))
        #expect(conversation.items.map(\.seq) == [1, 2, 3, 4, 5])
        #expect(conversation.oldestSeq == 1)
        #expect(conversation.newestSeq == 5)
        #expect(conversation.complete == true)
        #expect(conversation.rev == 1)
    }

    @Test func theNewestPageKeepsACachedReplyItLacks() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        var cached = held(Array(ids.suffix(3)), seqs: [4, 5, 6])
        cached.items[1].presentation = Presentation(blocks: [.text("Card")])
        let (model, transport) = try await opened(cached)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(6)])
        await answer(after: 6, over: transport)
        #expect(await asked(2, over: transport) == [cursor(6), newest()])
        await answer([item(3, ids[0]), item(4, ids[1]), item(6, ids[3])], over: transport)
        try #require(await idle(model))

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.oldestSeq == 4)
    }

    @Test func theNewestPageKeepsALiveReplyWithTheSameTextUnderAnotherId() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        var cached = held([ids[0], ids[2]], seqs: [1, 3])
        cached.items.append(ChatItem(id: ids[3], kind: .agent, text: "Reply 2", ts: 9))
        let (model, transport) = try await opened(cached)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(3)])
        await answer(after: 3, over: transport)
        #expect(await asked(2, over: transport) == [cursor(3), newest()])
        await answer((0..<3).map { item($0 + 1, ids[$0]) }, over: transport)
        try #require(await idle(model))

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.items.map(\.seq) == [1, 2, 3, nil])
    }

    @Test func aHostThatOmitsTheCursorInItsAnswerIsNotAskedInALoop() async throws {
        let ids = (0..<3).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(Array(ids.prefix(2)), seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer([item(6, ids[2])], over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), newest()])
        await answer(ids.enumerated().map { item($0.offset + 4, $0.element) }, over: transport)
        try #require(await idle(model))

        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(5), newest(), cursor(6)])
        await answer(over: transport)
        try #require(await idle(model))
        #expect(await historyRequests(transport) == [cursor(5), newest(), cursor(6)])
        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.newestSeq == 6)
    }

    @Test(arguments: [true, false])
    func anUnansweredNewestPageIsAskedAgainOnlyInANewSession(failed: Bool) async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        var expected = [cursor(5), newest()]
        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == expected)
        if failed {
            await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
            try #require(await idle(model))
            model.open(harness.convId)
            expected.append(cursor(5))
            #expect(await asked(3, over: transport) == expected)
            await answer(after: 5, over: transport)
            try #require(await idle(model))
            #expect(await historyRequests(transport) == expected)
        }

        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try await list("Again", to: model, over: transport)
        model.open(harness.convId)
        expected.append(cursor(5))
        #expect(await asked(expected.count, over: transport) == expected)
        await answer(after: 5, over: transport)
        expected.append(newest())
        #expect(await asked(expected.count, over: transport) == expected)
    }

    @Test func forgettingAConversationDropsItsWaitingNewestPageRequest() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await forget(over: transport)
        await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        try #require(await idle(model))
        #expect(await historyRequests(transport) == [cursor(5)])
        #expect(model.conversations[harness.convId] == nil)
    }

    @Test func aNewestPageForAForgottenConversationDoesNotRestoreIt() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), newest()])
        await forget(over: transport)
        await answer([item(4, ids[0]), item(5, ids[1])], over: transport)
        try #require(await idle(model))
        #expect(await historyRequests(transport) == [cursor(5), newest()])
        #expect(model.conversations[harness.convId] == nil)
    }
}
