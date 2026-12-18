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

    @Test func staleHistoryCannotDropAnActiveResendBeforeItsLiveReply() async throws {
        let id = harness.convId
        let original = WireEvent.newId()
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let errorID = "error:\(original)"
        var conversation = Conversation(id: id, createdAt: now - 2, updatedAt: now - 2, rev: 1)
        conversation.items = [ChatItem(id: original, kind: .user, text: "Run again", ts: now - 2, status: .delivered)]
        harness.seed([conversation])
        let transport = ScriptedTransport(trackConsumption: true)
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        defer { model.unpair() }
        model.now = { now }

        try #require(await transport.emitAndWait(.state(.ready)))
        try #require(await transport.emitAndWait(.sessionOpen(PeerInfo(app: "test", capabilities: [ErrorInfo.reasonCapability]))))
        try #require(await sent(.convList(ConvList()), over: transport))
        let summary = ConvSummary(convId: id, updatedAt: now - 1, rev: 2)
        try #require(await transport.emitAndWait(.event(.convList(ConvList(conversations: [summary])))))
        model.open(id)
        try #require(await sent(.historyRequest(HistoryRequest(convId: id)), over: transport))
        model.setActive(true)
        model.setOnScreen(id, true)

        let interruption = ErrorInfo(code: "run_failed", message: "Restarted", convId: id, messageId: original, reason: "interrupted")
        try #require(await transport.emitAndWait(.event(.error(interruption))))
        try #require(!model.awaitingReply.contains(id))
        try #require(model.canResend(in: id, originalMessageId: original))
        model.resendUserMessage(in: id, originalMessageId: original, collapsing: errorID)
        let retry = WireEvent.resendId(of: original)
        try #require(await harness.settled { model.conversations[id]?.items.last?.status == .sending })
        let sentRetry = Message(convId: id, messageId: retry, text: "Run again")
        try #require(await transport.messages == [sentRetry])
        try #require(await transport.emitAndWait(.event(.delivered(MessageRef(convId: id, messageId: retry)))))
        try #require(model.awaitingReply.contains(id))

        let stale = History(convId: id, items: [
            HistoryItem(kind: .user, id: original, seq: 1, ts: now - 2, text: "Run again"),
        ], more: false, rev: 2)
        try #require(await transport.emitAndWait(.event(.history(stale))))
        #expect(model.conversations[id]?.rev == 2)
        #expect(model.conversations[id]?.transcript.filter { $0.kind == .user }.map(\.id) == [original, retry])
        #expect(model.conversations[id]?.transcript.first { $0.id == errorID }?.resent == true)
        #expect(model.awaitingReply.contains(id))

        let answer = Reply(convId: id, messageId: WireEvent.newId(), text: "Done", ts: now + 1)
        try #require(await transport.emitAndWait(.event(.reply(answer))))
        #expect(model.conversations[id]?.transcript.last?.id == answer.messageId)
        #expect(!model.awaitingReply.contains(id))
        #expect(await transport.messages == [sentRetry])
    }

    @Test func duplicateDeliveryForAPagedOlderMessageDoesNotReopenAnAnsweredTurn() async throws {
        let id = harness.convId
        let older = WireEvent.newId(), previousReply = WireEvent.newId()
        let newer = WireEvent.newId(), reply = WireEvent.newId()
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        harness.seed([Conversation(id: id, createdAt: now, updatedAt: now, rev: 1)])
        let transport = ScriptedTransport(trackConsumption: true)
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        defer { model.unpair() }
        model.now = { now }

        try #require(await transport.emitAndWait(.state(.ready)))
        try #require(await transport.emitAndWait(.sessionOpen(PeerInfo(app: "test"))))
        try #require(await sent(.convList(ConvList()), over: transport))
        let summary = ConvSummary(convId: id, updatedAt: now, rev: 4)
        try #require(await transport.emitAndWait(.event(.convList(ConvList(conversations: [summary])))))
        model.open(id)
        try #require(await sent(.historyRequest(HistoryRequest(convId: id)), over: transport))
        let newest = History(convId: id, items: [
            HistoryItem(kind: .agent, id: previousReply, seq: 3, ts: now - 1, text: "Older answer"),
        ], more: true, rev: 4)
        try #require(await transport.emitAndWait(.event(.history(newest))))
        try #require(model.conversations[id]?.transcript.map(\.id) == [previousReply])

        model.setActive(true)
        model.setOnScreen(id, true)
        model.send("Recent question", in: id, messageId: newer)
        let sentMessage = Message(convId: id, messageId: newer, text: "Recent question")
        try #require(await harness.settled { model.conversations[id]?.items.last?.status == .sending })
        try #require(await transport.messages == [sentMessage])
        try #require(await transport.emitAndWait(.event(.delivered(MessageRef(convId: id, messageId: newer)))))
        try #require(model.awaitingReply.contains(id))
        let response = Reply(convId: id, messageId: reply, text: "Recent answer", ts: now + 1)
        try #require(await transport.emitAndWait(.event(.reply(response))))
        try #require(!model.awaitingReply.contains(id))

        model.loadOlder(id)
        try #require(await sent(.historyRequest(HistoryRequest(convId: id, before: 3)), over: transport))
        let prior = History(convId: id, before: 3, items: [
            HistoryItem(kind: .user, id: older, seq: 2, ts: now - 3, text: "Older question"),
        ], more: false, rev: 4)
        try #require(await transport.emitAndWait(.event(.history(prior))))
        let transcript = [older, previousReply, newer, reply]
        try #require(model.conversations[id]?.transcript.map(\.id) == transcript)
        try #require(!model.awaitingReply.contains(id))

        let receipt = MessageRef(convId: id, messageId: older)
        for _ in 0..<2 {
            try #require(await transport.emitAndWait(.event(.delivered(receipt))))
            #expect(model.conversations[id]?.transcript.map(\.id) == transcript)
            #expect(!model.awaitingReply.contains(id))
            #expect(!model.typing.contains(id))
        }
    }

    @Test func aLateHistoryAnswerIsAppliedWithoutAdvancingTheNextRequest() async throws {
        let ids = [harness.convId, WireEvent.newId(), WireEvent.newId()]
        harness.seed(ids.map { Conversation(id: $0, createdAt: 1, updatedAt: 1, rev: 1) })
        let transport = ScriptedTransport(trackConsumption: true)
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
        try #require(await transport.emitAndWait(.event(.history(History(convId: ids[0], items: [], more: false, rev: 2)))))
        try #require(await harness.settled { model.conversations[ids[0]]?.rev == 2 })
        await model.waitForTransportEffects()
        #expect(await historyRequests(transport) == Array(requests.prefix(2)))

        await transport.emit(.event(.history(History(convId: ids[1], items: [], more: false, rev: 2))))
        try #require(await sent(requests[2], over: transport))
        #expect(await historyRequests(transport) == requests)
    }

    @Test(arguments: [false, true])
    func ordinaryReconnectPagesBelowTheNewestWindow(grouped: Bool) async throws {
        let id = harness.convId
        func row(_ seq: Int, text: String = "History row") -> HistoryItem {
            HistoryItem(kind: .agent, id: WireEvent.newId(), seq: seq, ts: Int64(seq), text: text)
        }
        let cached = row(1), recovered = row(2, text: "The totals match.")
        let rev = grouped ? 61 : 62
        var newest = (3...rev).map { row($0) }
        if grouped { newest.insert(row(3, text: "Second chunk"), at: 1) }

        let transport = ScriptedTransport(trackConsumption: true)
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        defer { model.unpair() }

        let listRequest = WireEvent.convList(ConvList())
        let newestRequest = WireEvent.historyRequest(HistoryRequest(convId: id))
        let before3 = WireEvent.historyRequest(HistoryRequest(convId: id, before: 3))
        let before2 = WireEvent.historyRequest(HistoryRequest(convId: id, before: 2))
        let list = ConvList(conversations: [ConvSummary(convId: id, updatedAt: Int64(rev), rev: rev)])
        func connect() async throws {
            try #require(await transport.emitAndWait(.state(.ready)))
            try #require(await transport.emitAndWait(.sessionOpen(PeerInfo(app: "legacy"))))
            await model.waitForTransportEffects()
            try #require(await transport.sent.last == listRequest)
            try #require(await transport.emitAndWait(.event(.convList(list))))
            await model.waitForTransportEffects()
        }
        func answer(_ items: [HistoryItem], before: Int? = nil, more: Bool, rev: Int) async throws {
            let page = History(convId: id, before: before, items: items, more: more, rev: rev)
            try #require(await transport.emitAndWait(.event(.history(page))))
        }

        try await connect()
        try #require(await historyRequests(transport) == [newestRequest])
        try #require(model.conversations[id]?.items.isEmpty == true)
        try #require(await transport.emitAndWait(.state(.offline)))
        let pending = WireEvent.newId()
        model.send("Pending message", in: id, messageId: pending)
        #expect(model.conversations[id]?.items.last?.status == .queued)
        try await connect()
        try #require(await harness.settled { model.conversations[id]?.items.last?.status == .sending })
        let reconnectRequests = [newestRequest, newestRequest]
        try #require(await historyRequests(transport) == reconnectRequests)

        try await answer([cached], more: false, rev: 1)
        try await answer(newest, more: true, rev: rev)
        #expect(model.conversations[id]?.transcript.map(\.id) == ([cached] + newest).map(\.id) + [pending])
        #expect(model.conversations[id]?.complete == false)
        model.loadOlder(id)
        await model.waitForTransportEffects()
        var expectedRequests = reconnectRequests + [before3]
        let actualRequests = await historyRequests(transport)
        try #require(actualRequests == expectedRequests)

        if grouped {
            try await answer([recovered], before: 3, more: true, rev: rev)
            try await answer(newest, more: true, rev: rev)
            try await answer([cached], more: false, rev: 1)
            #expect(model.conversations[id]?.complete == false)
            model.loadOlder(id)
            await model.waitForTransportEffects()
            expectedRequests.append(before2)
            try #require(await historyRequests(transport) == expectedRequests)
            try await answer([recovered], before: 3, more: true, rev: rev)
            #expect(model.loadingOlder.contains(id))
            try await answer([cached], before: 2, more: false, rev: rev)
            try await answer([recovered], before: 3, more: true, rev: rev)
        } else {
            try await answer([cached, recovered], before: 3, more: false, rev: rev)
            try await answer([cached, recovered], before: 3, more: false, rev: rev)
        }

        #expect(model.conversations[id]?.items.last?.status == .sending)
        try #require(await transport.emitAndWait(.event(.delivered(MessageRef(convId: id, messageId: pending)))))
        #expect(await transport.messages.map(\.messageId) == [pending])
        let conversation = try #require(model.conversations[id])
        #expect(conversation.transcript.map(\.id) == ([cached, recovered] + newest).map(\.id) + [pending])
        #expect(conversation.transcript.count { $0.seq != nil } == 62)
        #expect(conversation.items.last?.status == .delivered)
        #expect(conversation.transcript.count { $0.id == recovered.id && $0.text == "The totals match." } == 1)
        #expect(conversation.oldestSeq == 1)
        #expect(conversation.newestSeq == rev)
        #expect(conversation.complete == true)
        #expect(!model.loadingOlder.contains(id))
        model.loadOlder(id)
        await model.waitForTransportEffects()
        #expect(await historyRequests(transport) == expectedRequests)
    }

    @Test(arguments: [false, true])
    func visibleOlderTriggerRearmsAfterQueuedObsoletePage(fails: Bool) async throws {
        let id = harness.convId, blocker = WireEvent.newId(), pending = WireEvent.newId()
        let rows = (1...124).map { seq in
            HistoryItem(kind: .agent, id: WireEvent.newId(), seq: seq, ts: Int64(seq), text: "History \(seq)")
        }
        harness.seed([Conversation(id: blocker, createdAt: 1, updatedAt: 1)])
        let transport = ScriptedTransport(trackConsumption: true)
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        defer { model.unpair() }

        func emit(_ update: RelayConnection.Update) async throws {
            try #require(await transport.emitAndWait(update))
            await model.waitForTransportEffects()
        }
        func answer(_ range: Range<Int>, before: Int? = nil, more: Bool) async throws {
            try await emit(.event(.history(History(
                convId: id, before: before, items: Array(rows[range]), more: more, rev: 124))))
        }
        func request(_ convId: String, before: Int? = nil) -> WireEvent {
            .historyRequest(HistoryRequest(convId: convId, before: before))
        }

        model.send("Pending message", in: id, messageId: pending)
        #expect(model.conversations[id]?.items.last?.status == .queued)
        try await emit(.state(.ready))
        try await emit(.sessionOpen(PeerInfo(app: "legacy")))
        try #require(await harness.settled { model.conversations[id]?.items.last?.status == .sending })
        try await emit(.event(.convList(ConvList(conversations: [
            ConvSummary(convId: blocker, updatedAt: 1, rev: 1)
        ]))))
        try await answer(2..<62, more: true)

        var renderedCursor: Int?
        func renderOlderTrigger() async {
            guard model.conversations[id]?.complete != true else { return }
            let cursor = model.olderHistoryTrigger(id)
            guard cursor != renderedCursor else { return }
            renderedCursor = cursor
            model.loadOlder(id)
            await model.waitForTransportEffects()
        }

        await renderOlderTrigger()
        #expect(model.loadingOlder.contains(id))
        try #require(await historyRequests(transport) == [request(blocker)])
        try await answer(64..<124, more: true)
        #expect(model.conversations[id]?.olderHistoryCursor == 65)
        await renderOlderTrigger()
        try #require(await historyRequests(transport) == [request(blocker)])
        try await emit(.event(.history(History(convId: blocker, items: [], more: false, rev: 1))))
        try #require(await historyRequests(transport) == [request(blocker), request(id, before: 3)])

        try await answer(0..<2, before: 3, more: false)
        #expect(!model.loadingOlder.contains(id))
        #expect(model.conversations[id]?.complete == false)
        await renderOlderTrigger()
        await renderOlderTrigger()
        var expected = [request(blocker), request(id, before: 3), request(id, before: 65)]
        let rearmedRequests = await historyRequests(transport)
        try #require(rearmedRequests == expected)

        try await answer(4..<64, before: 65, more: true)
        await renderOlderTrigger()
        expected.append(request(id, before: 5))
        try #require(await historyRequests(transport) == expected)
        if fails {
            try await emit(.event(.error(ErrorInfo(code: "internal", message: "History unavailable"))))
        } else {
            try await answer(0..<0, before: 5, more: true)
        }
        #expect(!model.loadingOlder.contains(id))
        await renderOlderTrigger()
        #expect(await historyRequests(transport) == expected)

        model.loadOlder(id)
        await model.waitForTransportEffects()
        expected.append(request(id, before: 5))
        try await answer(0..<4, before: 5, more: false)
        try await emit(.event(.delivered(MessageRef(convId: id, messageId: pending))))
        await renderOlderTrigger()
        #expect(await historyRequests(transport) == expected)
        #expect(await transport.messages.map(\.messageId) == [pending])
        let conversation = try #require(model.conversations[id])
        #expect(conversation.transcript.map(\.id) == rows.map(\.id) + [pending])
        #expect(conversation.newestSeq == 124)
        #expect(conversation.items.last?.status == .delivered)
        #expect(conversation.complete == true)
    }

    @Test func reconnectBackfillsAnOlderMissingReplyWithoutReplacingCachedRows() async throws {
        let id = harness.convId, kept = WireEvent.newId(), cachedOnly = WireEvent.newId()
        let recovered = WireEvent.newId(), newer = WireEvent.newId(), stale = WireEvent.newId()
        func row(_ rowId: String, seq: Int) -> HistoryItem {
            HistoryItem(kind: .agent, id: rowId, seq: seq, ts: Int64(seq), text: "Same reply text")
        }
        harness.seed([Conversation(id: id, createdAt: 1, updatedAt: 30,
            items: [ChatItem(row(kept, seq: 10)), ChatItem(row(cachedOnly, seq: 30))],
            oldestSeq: 10, newestSeq: 30, complete: true, rev: 5)])
        let transport = ScriptedTransport(trackConsumption: true)
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        defer { model.unpair() }
        let host = PeerInfo(app: "test", capabilities: [HistoryRequest.repairCapability])
        model.setOnScreen(id, true)

        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(host))
        func repair(excluding previous: String? = nil) async throws -> HistoryRequest {
            for _ in 0..<100 {
                let requests = await historyRequests(transport)
                for case .historyRequest(let request) in requests.reversed()
                    where request.requestId != nil && request.requestId != previous {
                    return request
                }
                try await Task.sleep(for: .milliseconds(10))
            }
            try #require(Bool(false), "Expected a correlated history repair")
            throw CancellationError()
        }
        let first = try await repair()
        #expect(first.before == 31)
        #expect(first.requestId?.count == 22)

        await transport.emit(.state(.offline))
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(host))
        let active = try await repair(excluding: first.requestId)
        #expect(active.requestId != first.requestId)
        func answer(_ request: HistoryRequest, rows: [HistoryItem], before: Int? = nil) -> RelayConnection.Update {
            .event(.history(History(convId: id, before: before ?? request.before, items: rows,
                more: true, rev: 99, requestId: request.requestId)))
        }
        await transport.emit(answer(first, rows: [row(stale, seq: 15)]))
        await transport.emit(answer(active, rows: [row(stale, seq: 15)], before: 30))
        await transport.emit(.event(.history(History(convId: id, after: 30,
            items: [row(newer, seq: 31)], more: false, rev: 6))))
        await transport.emit(answer(active, rows: [row(kept, seq: 10), row(recovered, seq: 20)]))
        try #require(await harness.settled { model.conversations[id]?.items.contains(where: { $0.id == recovered }) == true })
        #expect(model.conversations[id]?.items.map(\.id) == [kept, recovered, cachedOnly, newer])
        #expect(model.conversations[id]?.oldestSeq == 10)
        #expect(model.conversations[id]?.newestSeq == 31)
        #expect(model.conversations[id]?.complete == true)
        #expect(model.conversations[id]?.rev == 6)
        try #require(await transport.emitAndWait(answer(active, rows: [row(stale, seq: 25)])))
        model.open(id)
        await model.waitForTransportEffects()
        #expect(model.conversations[id]?.items.map(\.id) == [kept, recovered, cachedOnly, newer])
        let requests = await historyRequests(transport)
        #expect(requests.filter { if case .historyRequest(let request) = $0 { request.requestId != nil } else { false } }.count == 2)

        await transport.emit(.state(.offline))
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(host))
        let beforeErase = try await repair(excluding: active.requestId)
        await transport.emit(.event(.convUpdate(ConvUpdate(convId: id, deleted: true))))
        try #require(await harness.settled { model.conversations[id] == nil })
        let staleAnswer = answer(beforeErase, rows: [row(stale, seq: 25)])
        try #require(await transport.emitAndWait(staleAnswer))
        #expect(model.conversations[id] == nil)
        try #require(await transport.emitAndWait(.event(.convList(ConvList(conversations: [])))))
        #expect(model.conversations[id] == nil)
        await transport.emit(.event(.history(History(convId: id, items: [row(newer, seq: 31)], more: false, rev: 1))))
        try #require(await harness.settled { model.conversations[id]?.items.map(\.id) == [newer] })
        try #require(await transport.emitAndWait(staleAnswer))
        #expect(model.conversations[id]?.items.map(\.id) == [newer])
    }

    @Test func legacyHostKeepsOrdinaryCatchUpWithoutARepairRequest() async throws {
        let id = harness.convId
        harness.seed([Conversation(id: id, createdAt: 1, updatedAt: 30, oldestSeq: 10, newestSeq: 30, rev: 5)])
        let transport = ScriptedTransport(trackConsumption: true)
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        defer { model.unpair() }
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "legacy")))
        try #require(await sent(.convList(ConvList()), over: transport))
        await transport.emit(.event(.convList(ConvList(conversations: [ConvSummary(convId: id, updatedAt: 30, rev: 5)]))))
        model.open(id)
        let request = WireEvent.historyRequest(HistoryRequest(convId: id, after: 30))
        try #require(await sent(request, over: transport))
        #expect(await historyRequests(transport) == [request])

        await transport.emit(.sessionOpen(PeerInfo(app: "updated", capabilities: [HistoryRequest.repairCapability])))
        try #require(await harness.settled { model.hostInfo?.app == "updated" })
        try #require(await transport.emitAndWait(.state(.offline)))
        try #require(await transport.emitAndWait(.state(.ready)))
        model.open(id)
        await model.waitForTransportEffects()
        let between = await historyRequests(transport)
        #expect(between.allSatisfy { if case .historyRequest(let request) = $0 { request.requestId == nil } else { true } })
        await transport.emit(.sessionOpen(PeerInfo(app: "legacy again")))
        try #require(await harness.settled { model.hostInfo?.app == "legacy again" })
    }
}
