import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct HiddenToolRowsTests {
    private let harness: ModelHarness
    private let messageId = WireEvent.newId()
    private let start = Int64(Date().timeIntervalSince1970 * 1000)

    init() throws {
        harness = try ModelHarness()
        _ = try harness.store(paired: true)
    }

    private var convId: String { harness.convId }

    private func opened(after earlier: [ChatItem] = [], cached: [ChatItem]? = nil) async throws -> (AppModel, ScriptedTransport) {
        var conversation = Conversation(id: convId, createdAt: 1, updatedAt: 1)
        conversation.items = cached ?? earlier + [ChatItem(id: messageId, kind: .user, text: "Hello", ts: start, status: .delivered)]
        harness.seed([conversation])
        let model = try await harness.openFirstSession()
        model.typingTimeout = .seconds(3600)
        model.stallTimeout = .seconds(3600)
        let start = self.start
        model.now = { start }
        model.setActive(true)
        model.setOnScreen(convId, true)
        return (model, try #require(harness.scripted))
    }

    private func running(after earlier: [ChatItem] = [], cached: [ChatItem]? = nil) async throws -> (AppModel, ScriptedTransport) {
        let (model, transport) = try await opened(after: earlier, cached: cached)
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: messageId))))
        try #require(await harness.settled { model.typing.contains(convId) })
        return (model, transport)
    }

    private func tool(_ transport: ScriptedTransport, _ model: AppModel, _ callId: String, _ status: Tool.Status) async throws {
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: callId, name: "search", status: status))))
        try #require(await harness.settled { calls(model).contains(ToolCall(id: callId, name: "search", status: status)) })
    }

    private func calls(_ model: AppModel) -> [ToolCall] {
        model.conversations[convId]?.items.first { $0.id == "tools:\(messageId)" }?.tools ?? []
    }

    private func lapse(_ model: AppModel, times: Int = 3) {
        for _ in 0..<times { model.typingTimerFired(convId) }
    }

    private func historyCalls(_ json: String) throws -> [HistoryItem.Call] {
        try JSONDecoder().decode([HistoryItem.Call].self, from: Data(json.utf8))
    }

    @Test func liveToolEventsAndHistoryToolsAreStoredAndMerged() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        try await tool(transport, model, "b", .running)
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .done), ToolCall(id: "b", name: "search", status: .running)])

        let stored = try historyCalls(#"[{"callId":"b","name":"search","status":"failed"},{"callId":"c","name":"read","status":"done"}]"#)
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .tools, id: messageId, seq: 2, ts: start + 1, tools: stored),
        ], more: false, rev: 2))))
        #expect(await harness.settled { calls(model).count == 3 })
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .done), ToolCall(id: "b", name: "search", status: .failed),
            ToolCall(id: "c", name: "read", status: .done)])
        #expect(model.conversations[convId]?.items.map(\.kind) == [.user, .tools])
        #expect(harness.cache.loadAll().first { $0.id == convId }?.items.last?.tools?.count == 3)
    }

    @Test func theTranscriptLeavesOutToolsRowsAndKeepsEverythingElse() throws {
        let card = Presentation(title: "Trip costs", tone: .info, blocks: [.text("Totals per traveler.")])
        let failed = ChatItem.failedRow(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: messageId),
            messageId: messageId, ts: 5)
        var conversation = Conversation(id: convId, createdAt: 1, updatedAt: 1)
        conversation.items = [
            ChatItem(id: messageId, kind: .user, text: "Hello", ts: 1),
            ChatItem(id: "tools:\(messageId)", kind: .tools, text: "", ts: 2, tools: [ToolCall(id: "a", name: "search", status: .running)]),
            ChatItem(id: "sign-in", kind: .agent, text: "Sign in", ts: 3, signIn: .init(url: "https://example.com", code: "ABCD", expiresAt: 9)),
            ChatItem(id: "card", kind: .agent, text: "Costs", ts: 4, presentation: card),
            failed,
            ChatItem(id: "error:other", kind: .error, text: "The host couldn’t handle this", ts: 6),
            ChatItem(id: "reset", kind: .reset, text: "", ts: 7),
        ]
        let transcript = conversation.transcript
        #expect(!transcript.contains { $0.kind == .tools })
        #expect(transcript == conversation.items.filter { $0.id != "tools:\(messageId)" })
        #expect(transcript.first { $0.id == "sign-in" }?.signIn?.code == "ABCD")
        #expect(transcript.first { $0.id == "card" }?.presentation == card)
        #expect(transcript.first { $0.id == failed.id }?.offersResend == true)
        #expect(conversation.items.count == transcript.count + 1)
    }

    @Test func theCodeDemoConversationKeepsItsToolsItemOutOfTheTranscript() async throws {
        let model = harness.makeModel(demo: true)
        try #require(await harness.settled { model.conversations[DemoData.codeID] != nil })
        model.open(DemoData.codeID)
        try #require(await harness.settled { model.conversations[DemoData.codeID]?.items.contains { $0.kind == .tools } == true })
        let conversation = try #require(model.conversations[DemoData.codeID])
        #expect(conversation.items.first { $0.kind == .tools }?.tools?.map(\.name) == ["demo_sample"])
        #expect(!conversation.transcript.isEmpty)
        #expect(!conversation.transcript.contains { $0.kind == .tools })
    }

    @Test func typingStaysThroughALongToolStretchUntilTheReply() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        lapse(model)
        #expect(model.typing.contains(convId))
        #expect(model.typingTimers[convId] != nil)
        try await tool(transport, model, "a", .done)
        lapse(model)
        #expect(model.typing.contains(convId))
        #expect(model.awaitingReply.contains(convId))

        let reply = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: reply, text: "Done", ts: start + 1))))
        await transport.emit(.event(.typing(Typing(convId: convId, active: false))))
        #expect(await harness.settled { !model.typing.contains(convId) })
        #expect(model.conversations[convId]?.transcript.last?.id == reply)
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func typingOutlastsAHostStopDuringAToolAndEndsWithTheReply() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.event(.typing(Typing(convId: convId, active: false))))
        try await tool(transport, model, "b", .running)
        #expect(model.typing.contains(convId))
        lapse(model)
        #expect(model.typing.contains(convId))

        let reply = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: reply, text: "Done", ts: start + 1))))
        #expect(await harness.settled { !model.typing.contains(convId) })
        #expect(model.conversations[convId]?.items.last?.id == reply)
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: "b", name: "search", status: .done))))
        try #require(await harness.settled { calls(model).last?.status == .done })
        #expect(!model.typing.contains(convId))
    }

    private func reply(_ transport: ScriptedTransport, _ model: AppModel) async throws -> String {
        let id = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: id, text: "Done", ts: start + 1))))
        try #require(await harness.settled { model.conversations[convId]?.items.contains { $0.id == id } == true })
        return id
    }

    private func hostStops(_ transport: ScriptedTransport) async {
        await transport.emit(.event(.typing(Typing(convId: convId, active: false))))
    }

    @Test func aToolFinishingAfterTheReplyDoesNotRaiseTyping() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        lapse(model)
        _ = try await reply(transport, model)
        #expect(!model.typing.contains(convId))
        try await tool(transport, model, "a", .done)
        await hostStops(transport)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func aToolOnlyTurnEndsOnTheHostStop() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        lapse(model)
        #expect(model.typing.contains(convId))
        await hostStops(transport)
        #expect(await harness.settled { !model.typing.contains(convId) })
        #expect(model.typingTimers[convId] == nil)
    }

    @Test func aLateRunningToolAfterAnErrorDoesNotRaiseTyping() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: messageId))))
        try #require(await harness.settled { !model.typing.contains(convId) })
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "b", .running)
        try await tool(transport, model, "b", .done)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
    }

    @Test func aReplayedRunningToolAfterAFinishedTurnDoesNotRaiseTyping() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        _ = try await reply(transport, model)
        await hostStops(transport)
        try #require(await harness.settled { !model.typing.contains(convId) })
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: "a", name: "read", status: .running))))
        try #require(await harness.settled { calls(model).first?.name == "read" })
        #expect(calls(model).first == ToolCall(id: "a", name: "read", status: .done))
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
    }

    @Test func aDuplicateRunningToolDoesNotRenewAStalledHold() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        lapse(model)
        model.stallTimerFired(convId)
        #expect(model.stalled.contains(convId))
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: "a", name: "read", status: .running))))
        try #require(await harness.settled { calls(model) == [ToolCall(id: "a", name: "read", status: .running)] })
        #expect(model.typing.contains(convId))
        #expect(model.stalled.contains(convId))
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func aStatusChangeOfAStoredToolRenewsAStalledHold() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        model.stallTimerFired(convId)
        try await tool(transport, model, "a", .done)
        #expect(!model.stalled.contains(convId))
        lapse(model)
        #expect(model.typing.contains(convId))
    }

    @Test func aReplayOfAFinishedToolDoesNotRenewAStalledHoldOrChangeItsStatus() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        model.stallTimerFired(convId)
        #expect(model.stalled.contains(convId))
        for (name, status) in [("read", Tool.Status.running), ("grep", .done), ("list", .failed)] {
            await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: "a", name: name, status: status))))
            try #require(await harness.settled { calls(model).first?.name == name })
            #expect(calls(model) == [ToolCall(id: "a", name: name, status: .done)])
            #expect(model.typing.contains(convId))
            #expect(model.stalled.contains(convId))
        }
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func aRunningToolAfterAnEarlyHostStopAndAnInterimReplyRaisesTypingUntilTheFinalMessage() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await hostStops(transport)
        _ = try await reply(transport, model)
        try #require(await harness.settled { !model.typing.contains(convId) })
        try await tool(transport, model, "b", .running)
        #expect(model.typing.contains(convId))
        #expect(model.typingTimers[convId] != nil)
        #expect(model.stallTimers[convId] != nil)
        let final = try await reply(transport, model)
        #expect(await harness.settled { !model.typing.contains(convId) })
        #expect(model.conversations[convId]?.transcript.last?.id == final)
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func aRunningToolForAnOlderTurnThanTheLiveOneDoesNotRaiseTyping() async throws {
        let old = WireEvent.newId()
        let (model, transport) = try await running(after: [ChatItem(id: old, kind: .user, text: "Earlier", ts: start - 10, status: .read)])
        await hostStops(transport)
        try #require(await harness.settled { !model.typing.contains(convId) })
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: old, callId: "z", name: "search", status: .running))))
        try #require(await harness.settled { model.conversations[convId]?.items.first { $0.id == "tools:\(old)" }?.tools?.count == 1 })
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        try await tool(transport, model, "b", .running)
        #expect(model.typing.contains(convId))
    }

    @Test func aFinalReplyWithALostHostStopEndsTypingAtOnce() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        lapse(model)
        _ = try await reply(transport, model)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
        try await tool(transport, model, "a", .done)
        #expect(!model.typing.contains(convId))
    }

    @Test func aHostKeepaliveAfterAnInterimReplyRaisesTypingUntilTheFinalMessage() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        _ = try await reply(transport, model)
        #expect(!model.typing.contains(convId))
        await hostTypes(transport)
        try #require(await harness.settled { model.typing.contains(convId) })
        try await tool(transport, model, "b", .running)
        try await tool(transport, model, "b", .done)
        #expect(model.typing.contains(convId))
        let final = try await reply(transport, model)
        #expect(ended(model))
        #expect(model.conversations[convId]?.transcript.last?.id == final)
    }

    @Test func anAnswerRecoveredThroughHistoryAfterReconnectEndsTyping() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        let before = model.sessionsOpened
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try #require(await harness.settled { model.sessionsOpened > before })
        lapse(model)
        #expect(model.typing.contains(convId))

        let answer = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .tools, id: messageId, seq: 2, ts: start + 1, tools: try historyCalls(#"[{"callId":"a","name":"search","status":"done"}]"#)),
            HistoryItem(kind: .agent, id: answer, seq: 3, ts: start + 2, text: "Done"),
        ], more: false, rev: 3))))
        #expect(await harness.settled { !model.typing.contains(convId) })
        #expect(model.conversations[convId]?.transcript.last?.id == answer)
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func aHistoryPageWithoutANewAnswerKeepsTheHold() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .tools, id: messageId, seq: 2, ts: start + 1, tools: try historyCalls(#"[{"callId":"c","name":"read","status":"done"}]"#)),
        ], more: false, rev: 2))))
        try #require(await harness.settled { calls(model).count == 2 })
        lapse(model)
        #expect(model.typing.contains(convId))
    }

    @Test func typingEndsWhenAToolTurnFails() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        lapse(model)
        #expect(model.typing.contains(convId))
        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: messageId))))
        #expect(await harness.settled { !model.typing.contains(convId) })
        #expect(model.conversations[convId]?.transcript.last?.kind == .error)
        lapse(model)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
    }

    @Test func aStalledToolTurnStillLetsTypingLapse() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        lapse(model)
        #expect(model.typing.contains(convId))
        model.stallTimerFired(convId)
        #expect(model.stalled.contains(convId))
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
        #expect(model.stalled.isEmpty)
    }

    @Test func typingWithoutToolsStillLapses() async throws {
        let (model, _) = try await running()
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
    }

    private func hostTypes(_ transport: ScriptedTransport) async {
        await transport.emit(.event(.typing(Typing(convId: convId, active: true))))
    }

    private func ended(_ model: AppModel) -> Bool {
        !model.typing.contains(convId) && model.typingTimers[convId] == nil && model.stallTimers[convId] == nil
    }

    @Test func aHostStopEndsTypingWhenAToolStartedAfterAReplyNeverFinishedBeforeIt() async throws {
        let (model, transport) = try await running()
        await hostTypes(transport)
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        let answer = try await reply(transport, model)
        try await tool(transport, model, "b", .running)
        #expect(model.typing.contains(convId))
        await hostStops(transport)
        try #require(await harness.settled { !model.typing.contains(convId) })
        #expect(ended(model))
        try await tool(transport, model, "b", .done)
        lapse(model)
        #expect(ended(model))
        #expect(model.conversations[convId]?.transcript.last?.id == answer)
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func theReplyEndsTypingWhileAToolIsStillRunning() async throws {
        let (model, transport) = try await running()
        await hostTypes(transport)
        try await tool(transport, model, "a", .running)
        lapse(model)
        #expect(model.typing.contains(convId))
        let answer = try await reply(transport, model)
        #expect(ended(model))
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .running)])
        #expect(model.conversations[convId]?.transcript.last?.id == answer)
    }

    @Test func aReplyThroughHistoryEndsTypingWhileAToolIsStillRunning() async throws {
        let (model, transport) = try await running()
        await hostTypes(transport)
        try await tool(transport, model, "a", .running)
        let answer = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .tools, id: messageId, seq: 2, ts: start + 1, tools: try historyCalls(#"[{"callId":"a","name":"search","status":"running"}]"#)),
            HistoryItem(kind: .agent, id: answer, seq: 3, ts: start + 2, text: "Done"),
        ], more: false, rev: 3))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.last?.id == answer })
        #expect(ended(model))
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .running)])
    }

    @Test func aReplyThroughHistoryEndsTypingOfATurnWithoutTools() async throws {
        let (model, transport) = try await running()
        await hostTypes(transport)
        let answer = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .agent, id: answer, seq: 2, ts: start + 2, text: "Done"),
        ], more: false, rev: 2))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.last?.id == answer })
        #expect(ended(model))
    }

    @Test func aNewToolAfterAReplyRaisesTypingOnlyUntilTheTypingTimer() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        _ = try await reply(transport, model)
        #expect(ended(model))
        try await tool(transport, model, "b", .running)
        #expect(model.typing.contains(convId))
        model.typingTimerFired(convId)
        #expect(ended(model))
    }

    @Test func resumingDropsTypingRaisedAgainAfterTheReply() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        _ = try await reply(transport, model)
        await hostTypes(transport)
        try #require(await harness.settled { model.typing.contains(convId) })
        model.resume()
        #expect(ended(model))
    }

    @Test func reconnectingDropsTypingRaisedAgainAfterTheReply() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        _ = try await reply(transport, model)
        await hostTypes(transport)
        try #require(await harness.settled { model.typing.contains(convId) })
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        let before = model.sessionsOpened
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try #require(await harness.settled { model.sessionsOpened > before })
        #expect(ended(model))
    }

    @Test func reconnectingKeepsTheHoldOfATurnWithoutAReply() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        let before = model.sessionsOpened
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try #require(await harness.settled { model.sessionsOpened > before })
        model.resume()
        lapse(model)
        #expect(model.typing.contains(convId))
        model.stallTimerFired(convId)
        model.typingTimerFired(convId)
        #expect(ended(model))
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

    private func earlierAnswer(seq: Int) -> ChatItem {
        ChatItem(id: WireEvent.newId(), kind: .agent, text: "Earlier answer", ts: start - 10, seq: seq)
    }

    @Test func aCatchUpThatBringsTheTurnAndItsAnswerEndsTheHold() async throws {
        let (model, transport) = try await running(cached: [
            ChatItem(id: WireEvent.newId(), kind: .user, text: "Earlier", ts: start - 20, status: .read, seq: 1), earlierAnswer(seq: 2),
        ])
        try await tool(transport, model, "a", .running)
        try await lose(transport, model)
        try await reopen(transport, model)
        lapse(model)
        #expect(model.typing.contains(convId))

        let answer = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, after: 2, items: [
            HistoryItem(kind: .user, id: messageId, seq: 3, ts: start, text: "Hello"),
            HistoryItem(kind: .tools, id: messageId, seq: 4, ts: start + 1, tools: try historyCalls(#"[{"callId":"a","name":"search","status":"done"}]"#)),
            HistoryItem(kind: .agent, id: answer, seq: 5, ts: start + 2, text: "Done"),
        ], more: false, rev: 5))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.last?.id == answer })
        #expect(ended(model))
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func anOlderPageWithoutTheTurnKeepsTheHold() async throws {
        let (model, transport) = try await running(cached: [earlierAnswer(seq: 5)])
        try await tool(transport, model, "a", .running)
        let older = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, before: 5, items: [
            HistoryItem(kind: .user, id: WireEvent.newId(), seq: 3, ts: start - 40, text: "Before"),
            HistoryItem(kind: .agent, id: older, seq: 4, ts: start - 30, text: "Older answer"),
        ], more: false, rev: 5))))
        try #require(await harness.settled { model.conversations[convId]?.items.contains { $0.id == older } == true })
        lapse(model)
        #expect(model.typing.contains(convId))
        #expect(model.typingTimers[convId] != nil)
        _ = try await reply(transport, model)
        #expect(ended(model))
    }

    @Test func aCatchUpAnswerEndsTypingRaisedByAKeepaliveAlone() async throws {
        let (model, transport) = try await opened()
        await hostTypes(transport)
        try #require(await harness.settled { model.typing.contains(convId) })
        let answer = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .agent, id: answer, seq: 2, ts: start + 2, text: "Done"),
        ], more: false, rev: 2))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.last?.id == answer })
        #expect(ended(model))
        await hostTypes(transport)
        try #require(await harness.settled { model.typing.contains(convId) })
        try await lose(transport, model)
        #expect(ended(model))
    }

    @Test func losingTheConnectionAfterTheAnswerEndsATrailingKeepalive() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        _ = try await reply(transport, model)
        await hostTypes(transport)
        try #require(await harness.settled { model.typing.contains(convId) })
        try await lose(transport, model)
        #expect(ended(model))
        #expect(!model.awaitingReply.contains(convId))
        #expect(model.sessionsOpened == 1)
    }

    @Test func aKeepaliveForAnAnsweredTurnLapsesWhileNotReady() async throws {
        let (model, transport) = try await running()
        _ = try await reply(transport, model)
        try await lose(transport, model)
        await hostTypes(transport)
        try #require(await harness.settled { model.typing.contains(convId) })
        model.typingTimerFired(convId)
        #expect(model.state != .ready)
        #expect(ended(model))
    }

    @Test func losingTheConnectionBeforeAnyAnswerKeepsTheToolHold() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await lose(transport, model)
        lapse(model)
        #expect(model.typing.contains(convId))
        #expect(model.awaitingReply.contains(convId))
    }

    @Test func aFollowUpSentWhileATurnRunsHoldsTypingThroughItsOwnTools() async throws {
        let (model, transport) = try await running()
        let followUp = WireEvent.newId()
        model.send("And then?", in: convId, messageId: followUp)
        let first = try await reply(transport, model)
        #expect(ended(model))
        #expect(model.conversations[convId]?.transcript.map(\.id) == [messageId, followUp, first])

        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: followUp))))
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: followUp, callId: "a", name: "search", status: .running))))
        try #require(await harness.settled { model.conversations[convId]?.items.last?.tools?.first?.status == .running })
        lapse(model)
        #expect(model.typing.contains(convId))
        await hostStops(transport)
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: followUp, callId: "a", name: "search", status: .done))))
        try #require(await harness.settled { model.conversations[convId]?.items.last?.tools?.first?.status == .done })
        lapse(model)
        #expect(model.typing.contains(convId))
        let second = try await reply(transport, model)
        #expect(ended(model))
        #expect(model.conversations[convId]?.transcript.last?.id == second)
    }

    @Test func liveActivityStepsCountStoredToolsOfTheLatestTurn() async throws {
        let (model, transport) = try await running()
        #expect(model.conversations[convId]?.turnSteps == 0)
        try await tool(transport, model, "a", .done)
        try await tool(transport, model, "b", .running)
        #expect(model.conversations[convId]?.turnSteps == 2)

        var conversation = Conversation(id: convId, createdAt: 1, updatedAt: 1)
        conversation.items = [
            ChatItem(id: "u1", kind: .user, text: "One", ts: 1),
            ChatItem(id: "tools:u1", kind: .tools, text: "", ts: 2, tools: [ToolCall(id: "a", name: "search", status: .done)]),
            ChatItem(id: "u2", kind: .user, text: "Two", ts: 3),
        ]
        #expect(conversation.turnSteps == 0)
        conversation.merge([ChatItem(HistoryItem(kind: .tools, id: "u2", seq: 4, ts: 4,
            tools: try historyCalls(#"[{"callId":"x","name":"read","status":"done"},{"callId":"y","name":"read","status":"done"}]"#)))])
        #expect(conversation.turnSteps == 2)
    }
}
