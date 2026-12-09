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
        await transport.emit(answer(active, rows: [row(stale, seq: 25)]))
        model.open(id)
        try await Task.sleep(for: .milliseconds(80))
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
        let transport = ScriptedTransport()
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
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state == .offline })
        await transport.emit(.state(.ready))
        try #require(await harness.settled { model.state == .ready })
        model.open(id)
        try await Task.sleep(for: .milliseconds(80))
        let between = await historyRequests(transport)
        #expect(between.allSatisfy { if case .historyRequest(let request) = $0 { request.requestId == nil } else { true } })
        await transport.emit(.sessionOpen(PeerInfo(app: "legacy again")))
        try #require(await harness.settled { model.hostInfo?.app == "legacy again" })
    }
}
