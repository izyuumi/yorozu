import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct ChatTurnLifecycleTests {
    private let harness: ModelHarness
    private let messageId = WireEvent.newId()
    private let start = Int64(Date().timeIntervalSince1970 * 1000)

    init() throws {
        harness = try ModelHarness()
        _ = try harness.store(paired: true)
    }

    private var convId: String { harness.convId }

    private func launched() async throws -> (AppModel, ScriptedTransport) {
        let model = try await harness.openFirstSession()
        model.typingTimeout = .seconds(3600)
        model.stallTimeout = .seconds(3600)
        let start = self.start
        model.now = { start }
        model.setActive(true)
        model.setOnScreen(convId, true)
        let transport = try #require(harness.scripted)
        await transport.setSendResult(true)
        return (model, transport)
    }

    private func opened() async throws -> (AppModel, ScriptedTransport) {
        var conversation = Conversation(id: convId, createdAt: 1, updatedAt: 1, rev: 1)
        conversation.items = [ChatItem(id: messageId, kind: .user, text: "Hello", ts: start, status: .delivered, seq: 1)]
        conversation.oldestSeq = 1
        conversation.newestSeq = 1
        harness.seed([conversation])
        return try await launched()
    }

    private func running() async throws -> (AppModel, ScriptedTransport) {
        let (model, transport) = try await opened()
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: messageId))))
        await hostTypes(transport)
        try #require(await harness.settled { shown(model) })
        return (model, transport)
    }

    private func shown(_ model: AppModel) -> Bool { model.typing.contains(convId) }

    private func rows(_ model: AppModel) -> [ChatItem] { model.conversations[convId]?.transcript ?? [] }

    private func calls(_ model: AppModel) -> [ToolCall] {
        model.conversations[convId]?.items.first { $0.id == "tools:\(messageId)" }?.tools ?? []
    }

    private func hostTypes(_ transport: ScriptedTransport) async {
        await transport.emit(.event(.typing(Typing(convId: convId, active: true))))
    }

    private func emit(_ transport: ScriptedTransport, _ callId: String, _ status: Tool.Status, name: String = "search") async {
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: callId, name: name, status: status))))
    }

    private func tool(_ transport: ScriptedTransport, _ model: AppModel, _ callId: String, _ status: Tool.Status) async throws {
        await emit(transport, callId, status)
        try #require(await harness.settled { calls(model).contains(ToolCall(id: callId, name: "search", status: status)) })
    }

    private func replay(_ transport: ScriptedTransport, _ model: AppModel, _ callId: String, _ status: Tool.Status, name: String) async throws {
        await emit(transport, callId, status, name: name)
        try #require(await harness.settled { calls(model).first { $0.id == callId }?.name == name })
    }

    private func reply(_ transport: ScriptedTransport, _ model: AppModel, id: String = WireEvent.newId()) async throws -> String {
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: id, text: "Done", ts: start + 3))))
        try #require(await harness.settled { rows(model).contains { $0.id == id } })
        return id
    }

    private func page(_ transport: ScriptedTransport, after: Int? = nil, _ items: [HistoryItem], more: Bool = false) async {
        await transport.emit(.event(.history(History(convId: convId, after: after, items: items, more: more, rev: 3))))
    }

    private func toolsRow(_ status: String, seq: Int = 2) throws -> HistoryItem {
        let stored = try JSONDecoder().decode([HistoryItem.Call].self, from: Data(#"[{"callId":"a","name":"search","status":"\#(status)"}]"#.utf8))
        return HistoryItem(kind: .tools, id: messageId, seq: seq, ts: start + 1, tools: stored)
    }

    private func answerRow(_ id: String, seq: Int = 3) -> HistoryItem {
        HistoryItem(kind: .agent, id: id, seq: seq, ts: start + 2, text: "Done")
    }

    private func asked(_ transport: ScriptedTransport, after: Int) async -> Bool {
        let request = WireEvent.historyRequest(HistoryRequest(convId: convId, after: after))
        for _ in 0..<100 {
            if await transport.sent.contains(request) { return true }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return false
    }

    private func lose(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
    }

    private func reopen(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        let before = model.sessionsOpened
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try #require(await harness.settled { model.sessionsOpened > before })
    }

    private func background(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        model.setActive(false)
        model.suspend(visit: model.enterBackground())
        try #require(await harness.settled { model.state != .ready })
        #expect(await transport.stops == 1)
    }

    private func foreground(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        model.resume()
        try await reopen(transport, model)
    }

    private func expectAnswered(_ model: AppModel, by answer: String) {
        #expect(!shown(model))
        #expect(rows(model).map(\.id) == [messageId, answer])
        #expect(!rows(model).contains { $0.kind == .tools })
    }

    private func expectAnsweredAfterRelaunch(by answer: String) async throws {
        let (relaunched, _) = try await launched()
        #expect(relaunched.typing.isEmpty)
        expectAnswered(relaunched, by: answer)
    }

    @Test func aLiveFinalReplyEndsTypingWhenTheHostStopNeverArrives() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        #expect(shown(model))
        let answer = try await reply(transport, model)
        expectAnswered(model, by: answer)
        #expect(model.conversations[convId]?.items.contains { $0.kind == .tools } == true)
        try await expectAnsweredAfterRelaunch(by: answer)
    }

    @Test func aLiveFinalReplyOfATurnWithoutToolsEndsTypingWhenTheHostStopNeverArrives() async throws {
        let (model, transport) = try await running()
        #expect(shown(model))
        let answer = try await reply(transport, model)
        expectAnswered(model, by: answer)
        try await expectAnsweredAfterRelaunch(by: answer)
    }

    @Test func duplicateAndOutOfOrderToolEventsEndAtTheFinalReplyWithoutAHostStop() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .done)
        try await replay(transport, model, "a", .running, name: "read")
        try await tool(transport, model, "b", .running)
        await emit(transport, "b", .running)
        try await tool(transport, model, "b", .done)
        await emit(transport, "b", .done)
        #expect(shown(model))

        let answer = try await reply(transport, model)
        expectAnswered(model, by: answer)

        try await replay(transport, model, "a", .running, name: "grep")
        await emit(transport, "b", .done)
        await emit(transport, "b", .running)
        _ = try await reply(transport, model, id: answer)
        try await replay(transport, model, "a", .done, name: "list")
        expectAnswered(model, by: answer)
        try await expectAnsweredAfterRelaunch(by: answer)
    }

    @Test func aTrailingKeepaliveAfterTheFinalReplyLapsesOnTheTypingTimer() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        let answer = try await reply(transport, model)
        await hostTypes(transport)
        try #require(await harness.settled { shown(model) })
        model.typingTimerFired(convId)
        expectAnswered(model, by: answer)
    }

    @Test func aLiveReplyAfterReconnectingMidTurnEndsTypingWithoutAHostStop() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await lose(transport, model)
        #expect(shown(model))
        try await reopen(transport, model)
        #expect(shown(model))
        let answer = try await reply(transport, model)
        expectAnswered(model, by: answer)
        try await expectAnsweredAfterRelaunch(by: answer)
    }

    @Test func syncAfterReconnectingMidTurnBringsTheAnswerAndEndsTyping() async throws {
        let (model, transport) = try await running()
        try await lose(transport, model)
        try await reopen(transport, model)
        #expect(shown(model))

        await transport.emit(.event(.convList(ConvList(conversations: [ConvSummary(convId: convId, updatedAt: start, rev: 3)]))))
        try #require(await asked(transport, after: 1))
        await page(transport, after: 1, [try toolsRow("done")], more: true)
        try #require(await asked(transport, after: 2))
        #expect(shown(model))
        #expect(rows(model).map(\.id) == [messageId])

        let answer = WireEvent.newId()
        await page(transport, after: 2, [answerRow(answer)])
        try #require(await harness.settled { rows(model).last?.id == answer })
        expectAnswered(model, by: answer)
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .done)])
        try await expectAnsweredAfterRelaunch(by: answer)
    }

    @Test func openingTheChatCatchesUpAnAnswerWhoseLiveReplyAndHostStopWereLost() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        model.open(convId)
        try #require(await asked(transport, after: 1))
        #expect(shown(model))

        let answer = WireEvent.newId()
        await page(transport, after: 1, [try toolsRow("running"), answerRow(answer)])
        try #require(await harness.settled { rows(model).last?.id == answer })
        expectAnswered(model, by: answer)
        _ = try await reply(transport, model, id: answer)
        try await replay(transport, model, "a", .done, name: "read")
        expectAnswered(model, by: answer)
    }

    @Test func anAnswerMissedInTheBackgroundEndsTypingAfterTheReturn() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await background(transport, model)
        try await foreground(transport, model)
        #expect(shown(model))
        #expect(rows(model).map(\.id) == [messageId])

        let answer = WireEvent.newId()
        await page(transport, after: 1, [try toolsRow("done"), answerRow(answer)])
        try #require(await harness.settled { rows(model).last?.id == answer })
        expectAnswered(model, by: answer)
    }

    @Test func returningFromTheBackgroundDropsTypingLeftByAKeepaliveAfterTheReply() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        let answer = try await reply(transport, model)
        await hostTypes(transport)
        try #require(await harness.settled { shown(model) })
        try await background(transport, model)
        try await foreground(transport, model)
        expectAnswered(model, by: answer)
    }

    @Test func aRelaunchWithAToolHoldLeftRunningShowsNoTypingAndCatchesUpTheAnswer() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        #expect(shown(model))

        let (relaunched, next) = try await launched()
        #expect(relaunched.typing.isEmpty)
        #expect(rows(relaunched).map(\.id) == [messageId])
        #expect(calls(relaunched) == [ToolCall(id: "a", name: "search", status: .running)])
        try await replay(next, relaunched, "a", .running, name: "read")
        #expect(relaunched.typing.isEmpty)

        let answer = WireEvent.newId()
        await page(next, after: 1, [answerRow(answer)])
        try #require(await harness.settled { rows(relaunched).last?.id == answer })
        await next.emit(.event(.typing(Typing(convId: convId, active: false))))
        try await replay(next, relaunched, "a", .done, name: "grep")
        #expect(relaunched.typing.isEmpty)
        expectAnswered(relaunched, by: answer)
    }
}
