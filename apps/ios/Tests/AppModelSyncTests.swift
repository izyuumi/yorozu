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

    private func started(_ held: Conversation, with others: [Conversation] = [], onScreen: Bool = false) async throws
        -> (AppModel, ScriptedTransport) {
        harness.seed([held] + others)
        let transport = ScriptedTransport()
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        let model = harness.makeModel()
        if onScreen { model.setOnScreen(harness.convId, true) }
        try #require(await sent(.convList(ConvList()), over: transport))
        try await list("Listed", also: others.map(\.id), to: model, over: transport)
        return (model, transport)
    }

    private func opened(_ held: Conversation) async throws -> (AppModel, ScriptedTransport) {
        let (model, transport) = try await started(held)
        model.open(harness.convId)
        return (model, transport)
    }

    private func list(_ title: String, also others: [String] = [], to model: AppModel, over transport: ScriptedTransport) async throws {
        await transport.emit(.event(.convList(ConvList(conversations: ([harness.convId] + others).map {
            ConvSummary(convId: $0, updatedAt: 9, rev: 1, title: title)
        }))))
        try #require(await harness.settled { model.conversations[self.harness.convId]?.title == title })
    }

    private func answer(_ items: [HistoryItem] = [], before: Int? = nil, after: Int? = nil, more: Bool = false, rev: Int = 1,
        over transport: ScriptedTransport) async {
        await transport.emit(.event(.history(History(convId: harness.convId, before: before, after: after, items: items,
            more: more, rev: rev))))
    }

    private func forget(over transport: ScriptedTransport) async {
        await transport.emit(.event(.convUpdate(ConvUpdate(convId: harness.convId, deleted: true))))
    }

    private func applied(to model: AppModel, over transport: ScriptedTransport) async throws {
        let mark = WireEvent.newId()
        await transport.emit(.event(.convUpdate(ConvUpdate(convId: mark, title: "Mark"))))
        try #require(await harness.settled { model.conversations[mark] != nil })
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

    private func upTo(_ cursor: Int) -> WireEvent { .historyRequest(HistoryRequest(convId: harness.convId, before: cursor + 1)) }

    @Test func openingAConversationAsksForTheRowsUpToItsCursorOncePerLaunch() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), upTo(5)])
        await answer([item(4, ids[0]), item(5, ids[1])], before: 6, over: transport)
        try await applied(to: model, over: transport)

        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(5), upTo(5), cursor(5)])
        await answer(after: 5, over: transport)
        try await applied(to: model, over: transport)
        model.open(harness.convId)
        #expect(await asked(4, over: transport) == [cursor(5), upTo(5), cursor(5), cursor(5)])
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

    @Test func aNewSessionAsksForTheRowsUpToTheCursorOfTheConversationOnScreenOnly() async throws {
        let ids = (0..<3).map { _ in WireEvent.newId() }
        let other = Conversation(id: WireEvent.newId(), createdAt: 1, updatedAt: 9, items: [ChatItem(item(7, ids[2]))],
            oldestSeq: 7, newestSeq: 7, complete: true, rev: 1)
        let (model, transport) = try await started(held(Array(ids.prefix(2)), seqs: [4, 5]), with: [other], onScreen: true)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [upTo(5)])
        await answer([item(4, ids[0]), item(5, ids[1])], before: 6, over: transport)
        try await applied(to: model, over: transport)
        #expect(await historyRequests(transport) == [upTo(5)])

        model.open(other.id)
        #expect(await asked(2, over: transport) == [upTo(5), .historyRequest(HistoryRequest(convId: other.id, after: 7))])
    }

    @Test func theRowsUpToTheCursorBringBackALostReplyOnceAndChangeNothingElse() async throws {
        let ids = (0..<5).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held([ids[0], ids[1], ids[3], ids[4]], seqs: [1, 2, 4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), upTo(5)])
        let page = ids.enumerated().map { item($0.offset + 1, $0.element) }
        await answer(page, before: 6, more: true, rev: 3, over: transport)
        await answer(page, before: 6, more: true, rev: 3, over: transport)
        try await applied(to: model, over: transport)

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.items.map(\.seq) == [1, 2, 3, 4, 5])
        #expect(conversation.oldestSeq == 1)
        #expect(conversation.newestSeq == 5)
        #expect(conversation.complete == true)
        #expect(conversation.rev == 1)
        #expect(conversation.updatedAt == 9)
    }

    @Test func theRowsUpToTheCursorKeepACachedReplyTheyLack() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        var cached = held(Array(ids.suffix(3)), seqs: [4, 5, 6])
        cached.items[1].presentation = Presentation(blocks: [.text("Card")])
        let (model, transport) = try await opened(cached)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(6)])
        await answer(after: 6, over: transport)
        #expect(await asked(2, over: transport) == [cursor(6), upTo(6)])
        await answer([item(3, ids[0]), item(4, ids[1]), item(6, ids[3])], before: 7, more: true, over: transport)
        try await applied(to: model, over: transport)

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.items[2].presentation == Presentation(blocks: [.text("Card")]))
        #expect(conversation.oldestSeq == 4)
        #expect(conversation.complete == true)
    }

    @Test func theRowsUpToTheCursorKeepALiveReplyWithTheSameTextUnderAnotherId() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        var cached = held([ids[0], ids[2]], seqs: [1, 3])
        cached.items.append(ChatItem(id: ids[3], kind: .agent, text: "Reply 2", ts: 9))
        let (model, transport) = try await opened(cached)
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(3)])
        await answer(after: 3, over: transport)
        #expect(await asked(2, over: transport) == [cursor(3), upTo(3)])
        await answer((0..<3).map { item($0 + 1, ids[$0]) }, before: 4, over: transport)
        try await applied(to: model, over: transport)

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.items.map(\.seq) == [1, 2, 3, nil])
    }

    @Test func rowsThatShareASeqKeepThePageOrderNextToTheHeldOnes() async throws {
        let ids = (0..<5).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held([ids[1], ids[2]], seqs: [5, 6]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(6)])
        await answer(after: 6, over: transport)
        #expect(await asked(2, over: transport) == [cursor(6), upTo(6)])
        let page = [item(5, ids[0]), item(5, ids[1]), item(6, ids[2]), item(6, ids[3]), item(6, ids[4])]
        await answer(page, before: 7, over: transport)
        try await applied(to: model, over: transport)

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.items.map(\.seq) == [5, 5, 6, 6, 6])
    }

    @Test func aHostThatOmitsCursorsInItsAnswersIsNotAskedInALoopAndStillCatchesUp() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held([ids[1], ids[2]], seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer([item(6, ids[3])], over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), upTo(5)])
        await answer([item(3, ids[0]), item(4, ids[1]), item(5, ids[2])], over: transport)
        try await applied(to: model, over: transport)

        var conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.newestSeq == 6)

        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(5), upTo(5), cursor(6)])
        await answer(over: transport)
        try await applied(to: model, over: transport)
        model.open(harness.convId)
        #expect(await asked(4, over: transport) == [cursor(5), upTo(5), cursor(6), cursor(6)])
        conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.newestSeq == 6)
    }

    @Test(arguments: [true, false])
    func unansweredRowsUpToTheCursorAreAskedAgainOnTheNextOpenAndInANewSession(failed: Bool) async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        var expected = [cursor(5), upTo(5)]
        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == expected)
        if failed {
            await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
            try await applied(to: model, over: transport)
            #expect(await historyRequests(transport) == expected)
            model.open(harness.convId)
            expected.append(cursor(5))
            #expect(await asked(3, over: transport) == expected)
            await answer(after: 5, over: transport)
            expected.append(upTo(5))
            #expect(await asked(4, over: transport) == expected)
        }

        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try await list("Again", to: model, over: transport)
        model.open(harness.convId)
        expected.append(cursor(5))
        #expect(await asked(expected.count, over: transport) == expected)
        await answer(after: 5, over: transport)
        expected.append(upTo(5))
        #expect(await asked(expected.count, over: transport) == expected)
    }

    @Test func rowsUpToTheCursorThatArriveAfterTheirRequestTimedOutAreStillAdded() async throws {
        let ids = (0..<3).map { _ in WireEvent.newId() }
        let other = Conversation(id: WireEvent.newId(), createdAt: 1, updatedAt: 9, rev: 1)
        let waiting = WireEvent.historyRequest(HistoryRequest(convId: other.id))
        let (model, transport) = try await started(held([ids[0], ids[2]], seqs: [4, 6]), with: [other])
        defer { model.unpair() }

        model.open(harness.convId)
        #expect(await asked(1, over: transport) == [cursor(6)])
        model.requestTimeout = .milliseconds(20)
        await answer(after: 6, over: transport)
        #expect(await asked(2, over: transport) == [cursor(6), upTo(6)])
        model.requestTimeout = .seconds(30)
        model.open(other.id)
        #expect(await asked(3, over: transport) == [cursor(6), upTo(6), waiting])

        await answer((0..<3).map { item($0 + 4, ids[$0]) }, before: 7, over: transport)
        try await applied(to: model, over: transport)
        #expect(model.conversations[harness.convId]?.items.map(\.id) == ids)
        #expect(model.catchingUp.contains(other.id))

        await transport.emit(.event(.history(History(convId: other.id, items: [], more: false, rev: 1))))
        try await applied(to: model, over: transport)
        model.open(harness.convId)
        #expect(await asked(4, over: transport) == [cursor(6), upTo(6), waiting, cursor(6)])
        await answer(after: 6, over: transport)
        try await applied(to: model, over: transport)
        model.open(harness.convId)
        #expect(await asked(5, over: transport) == [cursor(6), upTo(6), waiting, cursor(6), cursor(6)])
    }

    @Test func anErrorAboutAnotherConversationWhileTheRowsUpToTheCursorAreAskedLosesNoCachedRow() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(Array(ids.suffix(3)), seqs: [4, 5, 6]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(6)])
        await answer(after: 6, over: transport)
        #expect(await asked(2, over: transport) == [cursor(6), upTo(6)])
        await transport.emit(.event(.error(ErrorInfo(code: "bad_request", message: "Unknown conversation", convId: WireEvent.newId()))))
        await answer([item(4, ids[0]), item(4, ids[1]), item(6, ids[3])], before: 7, over: transport)
        try await applied(to: model, over: transport)

        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.items.map(\.seq) == [4, 4, 5, 6])

        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(6), upTo(6), cursor(6)])
        await answer(after: 6, over: transport)
        try await applied(to: model, over: transport)
        model.open(harness.convId)
        #expect(await asked(4, over: transport) == [cursor(6), upTo(6), cursor(6), cursor(6)])
    }

    @Test func aLateCatchUpAnswerFromAHostThatOmitsCursorsAdvancesTheCursorWithoutAGap() async throws {
        let ids = (0..<4).map { _ in WireEvent.newId() }
        let (model, transport) = try await started(held(Array(ids.prefix(2)), seqs: [4, 5]))
        defer { model.unpair() }

        model.requestTimeout = .milliseconds(20)
        model.open(harness.convId)
        model.requestTimeout = .seconds(30)
        #expect(await asked(2, over: transport) == [cursor(5), upTo(5)])

        await answer([item(6, ids[2]), item(7, ids[3])], more: true, over: transport)
        await answer([item(4, ids[0]), item(5, ids[1])], over: transport)
        try await applied(to: model, over: transport)
        let conversation = try #require(model.conversations[harness.convId])
        #expect(conversation.items.map(\.id) == ids)
        #expect(conversation.oldestSeq == 4)
        #expect(conversation.newestSeq == 7)

        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(5), upTo(5), cursor(7)])
        await answer(over: transport)
        try await applied(to: model, over: transport)
        model.open(harness.convId)
        #expect(await asked(4, over: transport) == [cursor(5), upTo(5), cursor(7), cursor(7)])
        #expect(model.conversations[harness.convId]?.items.map(\.id) == ids)
    }

    @Test func forgettingAConversationDropsItsWaitingHistoryRequests() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await forget(over: transport)
        await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        try await applied(to: model, over: transport)
        #expect(await historyRequests(transport) == [cursor(5)])
        #expect(model.conversations[harness.convId] == nil)
    }

    @Test(arguments: [true, false], [true, false])
    func rowsUpToTheCursorNeverRestoreAForgottenConversation(recreated: Bool, echoed: Bool) async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }
        model.setActive(true)
        model.setOnScreen(harness.convId, true)

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), upTo(5)])
        await forget(over: transport)
        let live = WireEvent.newId()
        if recreated {
            await transport.emit(.event(.reply(Reply(convId: harness.convId, messageId: live, text: "Live", ts: 10))))
        }
        await answer([item(4, ids[0]), item(5, ids[1])], before: echoed ? 6 : nil, over: transport)
        try await applied(to: model, over: transport)

        let expected: [String]? = recreated ? [live] : nil
        #expect(model.conversations[harness.convId]?.items.map(\.id) == expected)
        #expect(model.conversations[harness.convId]?.oldestSeq == nil)
        #expect(await historyRequests(transport) == [cursor(5), upTo(5)])
    }

    @Test func staleRowsUpToTheCursorStayOutOfARecreatedConversationThatIsBeingLoaded() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }
        model.setActive(true)
        model.setOnScreen(harness.convId, true)

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), upTo(5)])
        await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        await forget(over: transport)
        let live = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: harness.convId, messageId: live, text: "Live", ts: 10))))
        try #require(await harness.settled { model.conversations[self.harness.convId]?.items.map(\.id) == [live] })
        model.open(harness.convId)
        #expect(await asked(3, over: transport) == [cursor(5), upTo(5), newest()])

        await answer([item(4, ids[0]), item(5, ids[1])], before: 6, over: transport)
        try await applied(to: model, over: transport)
        #expect(model.conversations[harness.convId]?.items.map(\.id) == [live])
        #expect(model.conversations[harness.convId]?.oldestSeq == nil)
        #expect(model.catchingUp.contains(harness.convId))
    }

    @Test func rowsUpToTheCursorThatArriveLateNeverRestoreAForgottenConversation() async throws {
        let ids = (0..<2).map { _ in WireEvent.newId() }
        let (model, transport) = try await opened(held(ids, seqs: [4, 5]))
        defer { model.unpair() }

        #expect(await asked(1, over: transport) == [cursor(5)])
        await answer(after: 5, over: transport)
        #expect(await asked(2, over: transport) == [cursor(5), upTo(5)])
        await transport.emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        await forget(over: transport)
        await answer([item(4, ids[0]), item(5, ids[1])], over: transport)
        await answer([item(4, ids[0]), item(5, ids[1])], before: 6, over: transport)
        try await applied(to: model, over: transport)

        #expect(model.conversations[harness.convId] == nil)
        #expect(await historyRequests(transport) == [cursor(5), upTo(5)])
    }
}
