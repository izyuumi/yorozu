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

    private func running(after earlier: [ChatItem] = []) async throws -> (AppModel, ScriptedTransport) {
        var conversation = Conversation(id: convId, createdAt: 1, updatedAt: 1)
        conversation.items = earlier + [ChatItem(id: messageId, kind: .user, text: "Hello", ts: start, status: .delivered)]
        harness.seed([conversation])
        let model = try await harness.openFirstSession()
        let start = self.start
        model.now = { start }
        let transport = try #require(harness.scripted)
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: messageId))))
        try #require(await harness.settled { model.typing.contains(convId) })
        model.setActive(true)
        model.setOnScreen(convId, true)
        return (model, transport)
    }

    private func runStarted(_ transport: ScriptedTransport, _ model: AppModel, _ id: String) async throws {
        let timer = model.stallTimers[convId]
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: id))))
        try #require(await harness.settled { model.typing.contains(convId) && model.stallTimers[convId] != timer })
    }

    private func tool(_ transport: ScriptedTransport, _ model: AppModel, _ callId: String, _ status: Tool.Status, for turn: String? = nil) async throws {
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: turn ?? messageId, callId: callId, name: "search", status: status))))
        try #require(await harness.settled { calls(model, of: turn).contains(ToolCall(id: callId, name: "search", status: status)) })
    }

    private func calls(_ model: AppModel, of turn: String? = nil) -> [ToolCall] {
        model.conversations[convId]?.items.first { $0.id == "tools:\(turn ?? messageId)" }?.tools ?? []
    }

    private func historyCalls(_ json: String) throws -> [HistoryItem.Call] {
        try JSONDecoder().decode([HistoryItem.Call].self, from: Data(json.utf8))
    }

    private func reply(_ transport: ScriptedTransport, _ model: AppModel) async throws -> String {
        let id = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: id, text: "Done", ts: start + 1))))
        try #require(await harness.settled { model.conversations[convId]?.items.contains { $0.id == id } == true })
        return id
    }

    private func hostTypes(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        let armed = model.typingTimers[convId]
        await transport.emit(.event(.typing(Typing(convId: convId, active: true))))
        try #require(await harness.settled { model.typing.contains(convId) && model.typingTimers[convId] != armed })
    }

    private func hostStops(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        await transport.emit(.event(.typing(Typing(convId: convId, active: false))))
        try #require(await harness.settled { !model.typing.contains(convId) })
    }

    private func ended(_ model: AppModel) -> Bool {
        !model.typing.contains(convId) && model.typingTimers[convId] == nil && model.stallTimers[convId] == nil && !model.stalled.contains(convId)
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
        #expect(model.typing.contains(convId))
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

    @Test func aToolTurnEndsWithTheReplyAndStaysEndedThroughLateToolEvents() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        try await tool(transport, model, "b", .running)
        #expect(model.typing.contains(convId))
        #expect(model.awaitingReply.contains(convId))

        let answer = try await reply(transport, model)
        #expect(ended(model))
        #expect(model.awaitingReply.contains(convId))
        #expect(model.conversations[convId]?.transcript.map(\.id) == [messageId, answer])
        try await tool(transport, model, "b", .done)
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: "a", name: "search", status: .running))))
        try await tool(transport, model, "c", .running)
        #expect(calls(model).map(\.status) == [.done, .done, .running])
        #expect(ended(model))
        await transport.emit(.event(.typing(Typing(convId: convId, active: false))))
        #expect(await harness.settled { !model.awaitingReply.contains(convId) })
        #expect(ended(model))
    }

    @Test func aToolOnlyTurnEndsOnTheHostStop() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        #expect(model.typing.contains(convId))
        try await hostStops(transport, model)
        #expect(ended(model))
    }

    @Test func aHostStopDuringARunningToolEndsTypingAndALaterToolDoesNotRaiseIt() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await hostStops(transport, model)
        #expect(ended(model))
        try await tool(transport, model, "b", .running)
        try await tool(transport, model, "a", .done)
        #expect(ended(model))
    }

    @Test(arguments: [false, true])
    func anEarlierTurnsFailureLeavesTheCurrentTurnWorking(previousStartObserved: Bool) async throws {
        let old = WireEvent.newId()
        let earlier = ChatItem(id: old, kind: .user, text: "Earlier", ts: start - 10, status: .delivered)
        let current = ChatItem(id: messageId, kind: .user, text: "Current", ts: start, status: .delivered)
        harness.seed([Conversation(id: convId, createdAt: start, updatedAt: start, items: [earlier, current])])
        let model = try await harness.openFirstSession()
        let transport = try #require(harness.scripted)
        if previousStartObserved {
            try await runStarted(transport, model, old)
        }
        try await runStarted(transport, model, messageId)
        let timer = model.typingTimers[convId]

        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "Earlier failed",
            convId: convId, messageId: old, reason: "timed_out"))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.contains { $0.id == "error:\(old)" } == true })
        #expect(model.typing.contains(convId))
        #expect(model.hostWorking(convId))
        #expect(model.awaitingReply.contains(convId))
        #expect(model.typingTimers[convId] == timer)

        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "Current failed",
            convId: convId, messageId: messageId, reason: "timed_out"))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.contains { $0.id == "error:\(messageId)" } == true })
        #expect(ended(model))
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func aLateRunningToolAfterAnErrorDoesNotRaiseTyping() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: messageId))))
        try #require(await harness.settled { !model.typing.contains(convId) })
        #expect(model.conversations[convId]?.transcript.last?.kind == .error)
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "b", .running)
        try await tool(transport, model, "b", .done)
        #expect(ended(model))
    }

    @Test func aRunningToolForAnEarlierTurnIsStoredUnderThatTurnWithoutRaisingTyping() async throws {
        let old = WireEvent.newId()
        let (model, transport) = try await running(after: [ChatItem(id: old, kind: .user, text: "Earlier", ts: start - 10, status: .read)])
        try await hostStops(transport, model)
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: old, callId: "z", name: "search", status: .running))))
        try #require(await harness.settled { calls(model, of: old).count == 1 })
        try await tool(transport, model, "b", .running)
        #expect(calls(model, of: old) == [ToolCall(id: "z", name: "search", status: .running)])
        #expect(ended(model))
        #expect(model.conversations[convId]?.transcript.map(\.id) == [old, messageId])
    }

    @Test func aDuplicateRunningToolDoesNotClearTheStallBanner() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        model.stallTimerFired(convId)
        #expect(model.stalled.contains(convId))
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: messageId, callId: "a", name: "read", status: .running))))
        try #require(await harness.settled { calls(model) == [ToolCall(id: "a", name: "read", status: .running)] })
        try await hostTypes(transport, model)
        #expect(model.stalled.contains(convId))
    }

    @Test func aNewToolOrAStatusChangeOfAStoredToolClearsTheStallBanner() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        model.stallTimerFired(convId)
        try await tool(transport, model, "a", .done)
        #expect(!model.stalled.contains(convId))
        model.stallTimerFired(convId)
        try await tool(transport, model, "b", .running)
        #expect(!model.stalled.contains(convId))
        #expect(model.typing.contains(convId))
    }

    @Test func aReplayOfAFinishedToolDoesNotClearTheStallBannerOrChangeItsStatus() async throws {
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
        try await hostStops(transport, model)
        #expect(ended(model))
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
        #expect(model.typing.contains(convId))

        let answer = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .tools, id: messageId, seq: 2, ts: start + 1, tools: try historyCalls(#"[{"callId":"a","name":"search","status":"done"}]"#)),
            HistoryItem(kind: .agent, id: answer, seq: 3, ts: start + 2, text: "Done"),
        ], more: false, rev: 3))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.last?.id == answer })
        #expect(ended(model))
    }

    @Test func aHistoryPageWithoutANewAnswerLeavesTypingUp() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .tools, id: messageId, seq: 2, ts: start + 1, tools: try historyCalls(#"[{"callId":"c","name":"read","status":"done"}]"#)),
        ], more: false, rev: 2))))
        try #require(await harness.settled { calls(model).count == 2 })
        #expect(model.typing.contains(convId))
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

    @Test(arguments: [false, true], [false, true])
    func anUnloadedPreviousTurnCannotRenewTheStallTimer(currentLoaded: Bool, repeatStart: Bool) async throws {
        let old = WireEvent.newId()
        if currentLoaded {
            let user = ChatItem(id: messageId, kind: .user, text: "Hello", ts: start, status: .delivered)
            harness.seed([Conversation(id: convId, createdAt: start, updatedAt: start, items: [user])])
        }
        let model = try await harness.openFirstSession()
        let transport = try #require(harness.scripted)
        try await runStarted(transport, model, old)
        try await runStarted(transport, model, messageId)
        if repeatStart { try await runStarted(transport, model, messageId) }
        let transcript = model.conversations[convId]?.transcript
        let stall = try #require(model.stallTimers[convId])
        let typing = try #require(model.typingTimers[convId])
        model.stallTimerFired(convId)
        for status in [Tool.Status.running, .done] {
            try await tool(transport, model, "a", status, for: old)
            #expect(model.stalled.contains(convId))
            #expect(model.stallTimers[convId] == stall)
            #expect(model.typingTimers[convId] == typing)
            #expect(model.conversations[convId]?.transcript == transcript)
        }
        try await tool(transport, model, "a", .running)
        #expect(!model.stalled.contains(convId))
        #expect(model.stallTimers[convId] != stall)
    }

    @Test(arguments: [false, true])
    func missedStartsKeepTheToolProgressFallbackAfterAStopOrReconnect(reconnect: Bool) async throws {
        let (model, transport) = try await running()
        try await runStarted(transport, model, WireEvent.newId())
        model.stallTimerFired(convId)
        try await tool(transport, model, "x", .running, for: WireEvent.newId())
        #expect(!model.stalled.contains(convId))

        if reconnect {
            let before = model.sessionsOpened
            await transport.emit(.state(.offline))
            await transport.emit(.state(.ready))
            await transport.emit(.sessionOpen(PeerInfo(app: "test")))
            try #require(await harness.settled { model.sessionsOpened > before })
        } else {
            try await hostStops(transport, model)
        }
        try await hostTypes(transport, model)
        model.stallTimerFired(convId)
        try await tool(transport, model, "a", .running)
        #expect(!model.stalled.contains(convId))
    }

    @Test func progressOfAnEarlierTurnKnownOnlyByItsToolsRowDoesNotClearTheStallBannerAfterAReconnect() async throws {
        let old = WireEvent.newId()
        let tools = ChatItem(id: "tools:\(old)", kind: .tools, text: "", ts: start - 10, tools: [ToolCall(id: "z", name: "search", status: .running)])
        let (model, transport) = try await running(after: [tools])
        try #require(model.conversations[convId]?.items.contains { $0.id == old } == false)
        let before = model.sessionsOpened
        await transport.emit(.state(.offline))
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try #require(await harness.settled { model.sessionsOpened > before })
        try await hostTypes(transport, model)
        model.stallTimerFired(convId)
        try await tool(transport, model, "z", .done, for: old)
        #expect(model.stalled.contains(convId))
        try await tool(transport, model, "a", .running)
        #expect(!model.stalled.contains(convId))
    }

    @Test func progressOfTheRunningTurnClearsTheStallBannerWhileAFollowUpWaits() async throws {
        let (model, transport) = try await running()
        let queued = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, items: [
            HistoryItem(kind: .user, id: messageId, seq: 1, ts: start, text: "Hello"),
            HistoryItem(kind: .user, id: queued, seq: 2, ts: start + 1, text: "And this"),
        ], more: false, rev: 2))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.last?.id == queued })
        try #require(model.conversations[convId]?.transcript.last?.status == .read)
        model.stallTimerFired(convId)
        try await tool(transport, model, "a", .running)
        #expect(!model.stalled.contains(convId))
    }

    @Test func progressOfAnEarlierTurnDoesNotClearTheStallBannerOfTheRunningTurn() async throws {
        let old = WireEvent.newId()
        let (model, transport) = try await running(after: [ChatItem(id: old, kind: .user, text: "Earlier", ts: start - 10, status: .read)])
        try await tool(transport, model, "a", .running)
        model.stallTimerFired(convId)
        #expect(model.stalled.contains(convId))
        for status in [Tool.Status.running, .done] {
            await transport.emit(.event(.tool(Tool(convId: convId, messageId: old, callId: "z", name: "search", status: status))))
            try #require(await harness.settled { calls(model, of: old) == [ToolCall(id: "z", name: "search", status: status)] })
            try await hostTypes(transport, model)
            #expect(model.stalled.contains(convId))
        }
        try await tool(transport, model, "a", .done)
        #expect(!model.stalled.contains(convId))
        #expect(model.typing.contains(convId))
    }
}
