import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct ChatTurnLifecycleTests {
    private final class Ticks {
        var now = ContinuousClock.now
    }

    private let harness: ModelHarness
    private let messageId = WireEvent.newId()
    private let start = Int64(Date().timeIntervalSince1970 * 1000)
    private let ticks = Ticks()

    init() throws {
        harness = try ModelHarness()
        _ = try harness.store(paired: true)
    }

    private var convId: String { harness.convId }

    private func launched() async throws -> (AppModel, ScriptedTransport) {
        let model = try await harness.openFirstSession()
        let start = self.start
        model.now = { start }
        model.clock = { [ticks] in ticks.now }
        model.setActive(true)
        model.setOnScreen(convId, true)
        let transport = try #require(harness.scripted)
        await transport.setSendResult(true)
        return (model, transport)
    }

    private func opened(before earlier: [ChatItem] = [], answeredBy answer: String? = nil) async throws -> (AppModel, ScriptedTransport) {
        var items = earlier + [ChatItem(id: messageId, kind: .user, text: "Hello", ts: start, status: .delivered)]
        if let answer { items.append(ChatItem(id: answer, kind: .agent, text: "Done", ts: start + 2)) }
        for index in items.indices { items[index].seq = index + 1 }
        var conversation = Conversation(id: convId, createdAt: 1, updatedAt: 1, rev: items.count)
        conversation.items = items
        conversation.oldestSeq = 1
        conversation.newestSeq = items.count
        harness.seed([conversation])
        return try await launched()
    }

    private func running(before earlier: [ChatItem] = []) async throws -> (AppModel, ScriptedTransport) {
        let (model, transport) = try await opened(before: earlier)
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: messageId))))
        try await hostTypes(transport, model)
        return (model, transport)
    }

    private func shown(_ model: AppModel) -> Bool { model.typing.contains(convId) }

    private func ended(_ model: AppModel) -> Bool {
        !shown(model) && model.typingTimers[convId] == nil && model.stallTimers[convId] == nil && !model.stalled.contains(convId)
    }

    private func rows(_ model: AppModel) -> [ChatItem] { model.conversations[convId]?.transcript ?? [] }

    private func calls(_ model: AppModel) -> [ToolCall] {
        model.conversations[convId]?.items.first { $0.id == "tools:\(messageId)" }?.tools ?? []
    }

    private func hostTypes(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        let armed = model.typingTimers[convId]
        await transport.emit(.event(.typing(Typing(convId: convId, active: true))))
        try #require(await harness.settled { shown(model) && model.typingTimers[convId] != armed })
    }

    private func hostStops(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        let marker = WireEvent.newId()
        await transport.emit(.event(.typing(Typing(convId: convId, active: false))))
        await transport.emit(.event(.typing(Typing(convId: marker, active: true))))
        try #require(await harness.settled { model.typing.contains(marker) })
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
        let marker = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: id, text: "Done", ts: start + 3))))
        await transport.emit(.event(.typing(Typing(convId: marker, active: true))))
        try #require(await harness.settled { model.typing.contains(marker) })
        try #require(rows(model).contains { $0.id == id })
        return id
    }

    private func page(_ transport: ScriptedTransport, _ model: AppModel, before: Int? = nil, after: Int? = nil, _ items: [HistoryItem],
        more: Bool = false) async throws {
        let marker = WireEvent.newId()
        await transport.emit(.event(.history(History(convId: convId, before: before, after: after, items: items, more: more,
            rev: items.map(\.seq).max() ?? 0))))
        await transport.emit(.event(.typing(Typing(convId: marker, active: true))))
        try #require(await harness.settled { model.typing.contains(marker) })
    }

    private func userRow(seq: Int = 1) -> HistoryItem { HistoryItem(kind: .user, id: messageId, seq: seq, ts: start, text: "Hello") }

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

    private func pass(_ seconds: Int) { ticks.now += .seconds(seconds) }

    private func expectAnswered(_ model: AppModel, by answer: String) {
        #expect(ended(model))
        #expect(rows(model).map(\.id) == [messageId, answer])
        #expect(!rows(model).contains { $0.kind == .tools })
    }

    private func expectAnsweredAfterRelaunch(by answer: String) async throws {
        let (relaunched, _) = try await launched()
        #expect(relaunched.typing.isEmpty)
        #expect(relaunched.typingTimers.isEmpty)
        #expect(rows(relaunched).map(\.id) == [messageId, answer])
    }

    @Test func aLiveFinalReplyEndsTypingWhenTheHostStopNeverArrives() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        #expect(shown(model))
        let answer = try await reply(transport, model)
        expectAnswered(model, by: answer)
        #expect(model.awaitingReply.contains(convId))
        pass(30)
        #expect(!model.awaitingReply.contains(convId))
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

    @Test(arguments: [false, true])
    func replayingAnEarlierReplyKeepsTheCurrentTurnActive(fromHistory: Bool) async throws {
        let (model, transport) = try await running()
        let earlier = WireEvent.newId()
        if fromHistory {
            try await page(transport, model, after: 1, [answerRow(earlier, seq: 2)])
        } else {
            _ = try await reply(transport, model, id: earlier)
        }
        expectAnswered(model, by: earlier)

        pass(1)
        let current = WireEvent.newId()
        model.send("Follow up", in: convId, messageId: current)
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: current))))
        try #require(await harness.settled { rows(model).last?.status == .read })
        try await hostTypes(transport, model)
        let typingTimer = try #require(model.typingTimers[convId])
        let stallTimer = try #require(model.stallTimers[convId])

        model.stallTimerFired(convId)
        try #require(model.stalled.contains(convId))
        pass(5)
        _ = try await reply(transport, model, id: earlier)
        #expect(shown(model))
        #expect(model.stalled.contains(convId))
        #expect(model.typingTimers[convId] == typingTimer)
        #expect(model.stallTimers[convId] == stallTimer)
        #expect(rows(model).map(\.id) == [messageId, earlier, current])

        let answer = try await reply(transport, model)
        #expect(ended(model))
        #expect(rows(model).map(\.id) == [messageId, earlier, current, answer])

        pass(24)
        #expect(model.hostWorking(convId))
        pass(1)
        #expect(!model.hostWorking(convId))
    }

    @Test func theReplyEndsTypingWhileAToolIsStillRunning() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        #expect(shown(model))
        let answer = try await reply(transport, model)
        expectAnswered(model, by: answer)
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .running)])
    }

    @Test func aToolStartedAfterTheReplyDoesNotRaiseTypingAndTheHostStopEndsItsKeepalive() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        let answer = try await reply(transport, model)
        try await tool(transport, model, "b", .running)
        expectAnswered(model, by: answer)

        try await hostTypes(transport, model)
        try await hostStops(transport, model)
        expectAnswered(model, by: answer)
        try await tool(transport, model, "b", .done)
        expectAnswered(model, by: answer)
    }

    @Test func aHostStopEndsTypingWhileAToolRuns() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        #expect(shown(model))
        try await hostStops(transport, model)
        #expect(ended(model))
        try await tool(transport, model, "b", .running)
        try await tool(transport, model, "a", .done)
        #expect(ended(model))
        #expect(rows(model).map(\.id) == [messageId])
    }

    @Test func toolEventsNeverRaiseTyping() async throws {
        let (model, transport) = try await opened()
        try await tool(transport, model, "a", .running)
        try await tool(transport, model, "a", .done)
        try await tool(transport, model, "b", .failed)
        #expect(ended(model))
        #expect(calls(model).map(\.status) == [.done, .failed])
        #expect(rows(model).map(\.id) == [messageId])
    }

    @Test(arguments: [false, true])
    func aRunningToolDoesNotHoldTypingPastThirtySecondsWithoutAKeepalive(fromUnloadedEarlierTurn: Bool) async throws {
        let (model, transport) = try await running()
        try #require(model.conversations[convId]?.items.map(\.id) == [messageId])
        let transcript = rows(model)
        try await tool(transport, model, "a", .running)
        pass(29)
        model.typingTimerFired(convId)
        #expect(shown(model))

        let toolMessageId = fromUnloadedEarlierTurn ? WireEvent.newId() : messageId
        let call = ToolCall(id: "b", name: "search", status: .running)
        await transport.emit(.event(.tool(Tool(convId: convId, messageId: toolMessageId, callId: call.id, name: call.name, status: call.status))))
        try #require(await harness.settled {
            model.conversations[convId]?.items.contains {
                $0.id == "tools:\(toolMessageId)" && $0.kind == .tools && $0.tools?.contains(call) == true
            } == true
        })
        #expect(rows(model) == transcript)
        #expect(shown(model))
        pass(1)
        model.typingTimerFired(convId)
        #expect(ended(model))
        #expect(calls(model).map(\.status) == (fromUnloadedEarlierTurn ? [.running] : [.running, .running]))
    }

    @Test func keepalivesCarryTypingThroughALongToolStretch() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        for _ in 0..<10 {
            pass(8)
            model.typingTimerFired(convId)
            #expect(shown(model))
            try await hostTypes(transport, model)
        }
        pass(29)
        model.typingTimerFired(convId)
        #expect(shown(model))
        pass(1)
        model.typingTimerFired(convId)
        #expect(ended(model))
    }

    @Test func anInterimReplyClearsTypingAndTheNextKeepaliveRaisesItUntilTheFinalReply() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .done)
        let interim = try await reply(transport, model)
        #expect(ended(model))
        try await tool(transport, model, "b", .running)
        #expect(ended(model))
        try await hostTypes(transport, model)
        #expect(model.awaitingReply.contains(convId))
        let final = try await reply(transport, model)
        #expect(ended(model))
        #expect(rows(model).map(\.id) == [messageId, interim, final])
    }

    @Test func aReplyOfAnotherTurnClearsTypingUntilTheNextKeepalive() async throws {
        let earlier = ChatItem(id: WireEvent.newId(), kind: .user, text: "Earlier", ts: start - 10, status: .read)
        let (model, transport) = try await running(before: [earlier])
        try await tool(transport, model, "a", .running)
        let late = try await reply(transport, model)
        #expect(ended(model))
        #expect(rows(model).map(\.id) == [earlier.id, messageId, late])
        pass(8)
        try await hostTypes(transport, model)
        #expect(shown(model))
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

    @Test func aTrailingKeepaliveAfterTheFinalReplyLapsesThirtySecondsAfterIt() async throws {
        let (model, transport) = try await running()
        let answer = try await reply(transport, model)
        pass(5)
        try await hostTypes(transport, model)
        pass(29)
        model.typingTimerFired(convId)
        #expect(shown(model))
        pass(1)
        model.typingTimerFired(convId)
        expectAnswered(model, by: answer)
    }

    @Test func anErrorForTheTurnEndsTyping() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: messageId))))
        try #require(await harness.settled { rows(model).last?.kind == .error })
        #expect(ended(model))
        try await tool(transport, model, "b", .running)
        #expect(ended(model))
    }

    @Test(arguments: ["attachment_missing", "internal", "run_failed"])
    func anErrorForAWaitingFollowUpKeepsTheRunningTurnsTyping(code: String) async throws {
        let (model, transport) = try await running()
        let followUp = WireEvent.newId()
        model.send("And this", in: convId, messageId: followUp)
        await transport.emit(.event(.error(ErrorInfo(code: code, message: "no", convId: convId, messageId: followUp))))
        try #require(await harness.settled { rows(model).last?.id == "error:\(followUp)" })
        #expect(shown(model))
        #expect(model.hostWorking(convId))
    }

    @Test(arguments: ["internal", "run_failed"])
    func anErrorForAWaitingFollowUpAfterAnInterimReplyKeepsTheRunningTurnsTyping(code: String) async throws {
        let (model, transport) = try await running()
        let followUp = WireEvent.newId()
        model.send("And this", in: convId, messageId: followUp)
        _ = try await reply(transport, model)
        #expect(ended(model))
        try await hostTypes(transport, model)
        await transport.emit(.event(.error(ErrorInfo(code: code, message: "no", convId: convId, messageId: followUp))))
        try #require(await harness.settled { rows(model).contains { $0.id == "error:\(followUp)" } })
        #expect(shown(model))
        #expect(model.hostWorking(convId))
        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: messageId))))
        try #require(await harness.settled { rows(model).contains { $0.id == "error:\(messageId)" } })
        #expect(ended(model))
    }

    @Test func aMissingAttachmentDoesNotEndTheTurnThatRunsWithoutIt() async throws {
        let (model, transport) = try await running()
        await transport.emit(.event(.error(ErrorInfo(code: "attachment_missing", message: "a.png", convId: convId, messageId: messageId))))
        try #require(await harness.settled { rows(model).last?.kind == .error })
        #expect(shown(model))
    }

    @Test func anEarlierTurnsFailureReportedAfterAReconnectKeepsTheRunningTurnsTyping() async throws {
        let earlier = ChatItem(id: WireEvent.newId(), kind: .user, text: "Earlier", ts: start - 10, status: .read)
        let (model, transport) = try await running(before: [earlier])
        try await lose(transport, model)
        try await reopen(transport, model)
        try await hostTypes(transport, model)
        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: earlier.id))))
        try #require(await harness.settled { rows(model).contains { $0.id == "error:\(earlier.id)" } })
        #expect(shown(model))
        await transport.emit(.event(.error(ErrorInfo(code: ChatItem.runFailed, message: "boom", convId: convId, messageId: messageId))))
        try #require(await harness.settled { rows(model).contains { $0.id == "error:\(messageId)" } })
        #expect(ended(model))
    }

    @Test func aSecondDeviceEndsTypingOnANewestPageWithTheAnswerButNotTheUserRow() async throws {
        let (model, transport) = try await launched()
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: messageId))))
        try await hostTypes(transport, model)
        try await tool(transport, model, "a", .running)
        try await lose(transport, model)
        try await reopen(transport, model)
        #expect(shown(model))

        let answer = WireEvent.newId()
        try await page(transport, model, [answerRow(answer, seq: 9)], more: true)
        #expect(rows(model).map(\.id) == [answer])
        #expect(ended(model))
        #expect(model.awaitingReply.contains(convId))
        pass(30)
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func aStalledToolTurnExpiresOfflineThirtySecondsAfterTheLastHostFrame() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        pass(10)
        try await lose(transport, model)
        #expect(model.typingTimers[convId] != nil)
        #expect(model.stallTimers[convId] != nil)
        model.stallTimerFired(convId)

        pass(19)
        model.typingTimerFired(convId)
        #expect(shown(model))
        #expect(model.stalled.contains(convId))
        pass(1)
        model.typingTimerFired(convId)
        #expect(model.state == .offline)
        #expect(!shown(model))
        #expect(!model.stalled.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func sessionsReopeningFasterThanTheDeadlineDoNotExtendTyping() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        for _ in 0..<2 {
            pass(10)
            try await lose(transport, model)
            try await reopen(transport, model)
            #expect(shown(model))
        }
        pass(10)
        try await lose(transport, model)
        try await reopen(transport, model)
        #expect(ended(model))
        #expect(rows(model).map(\.id) == [messageId])
    }

    @Test func joiningMidTurnALateToolEventAfterTheRecoveredAnswerDoesNotRaiseTyping() async throws {
        let (model, transport) = try await opened()
        try await hostTypes(transport, model)
        let answer = WireEvent.newId()
        try await page(transport, model, [userRow(), answerRow(answer, seq: 2)])
        expectAnswered(model, by: answer)

        try await tool(transport, model, "late", .running)
        expectAnswered(model, by: answer)
        try await hostStops(transport, model)
        try await tool(transport, model, "late", .done)
        expectAnswered(model, by: answer)
    }

    @Test func aTrailingKeepaliveAfterRelaunchOnAnAnsweredCacheLapsesThirtySecondsLaterWhileOffline() async throws {
        let answer = WireEvent.newId()
        let (model, transport) = try await opened(answeredBy: answer)
        #expect(model.typing.isEmpty)
        #expect(model.typingTimers.isEmpty)
        try await hostTypes(transport, model)
        try await lose(transport, model)
        pass(29)
        model.typingTimerFired(convId)
        #expect(shown(model))
        pass(1)
        model.typingTimerFired(convId)
        #expect(model.state != .ready)
        expectAnswered(model, by: answer)
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func aSessionOpeningAfterTheDeadlineDropsTypingLeftByALostTurn() async throws {
        let (model, transport) = try await running()
        try await lose(transport, model)
        pass(31)
        #expect(shown(model))
        try await reopen(transport, model)
        #expect(ended(model))
    }

    @Test func returningToTheForegroundAfterTheDeadlineDropsTypingAtOnce() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await background(transport, model)
        #expect(shown(model))
        pass(31)
        model.resume()
        #expect(ended(model))
        try await reopen(transport, model)
        #expect(ended(model))
        #expect(rows(model).map(\.id) == [messageId])
    }

    @Test func prewarmingAfterTheDeadlineDropsTyping() async throws {
        let (model, transport) = try await running()
        try await background(transport, model)
        pass(30)
        model.prewarm()
        #expect(ended(model))
    }

    @Test func returningToTheForegroundWithinTheDeadlineKeepsTypingWithoutExtendingIt() async throws {
        let (model, transport) = try await running()
        try await background(transport, model)
        pass(10)
        model.resume()
        try await reopen(transport, model)
        #expect(shown(model))
        pass(19)
        model.setActive(false)
        model.setActive(true)
        #expect(shown(model))
        pass(1)
        model.setActive(false)
        model.setActive(true)
        #expect(ended(model))
    }

    @Test func anAnswerMissedInTheBackgroundEndsTypingAfterTheReturn() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        try await background(transport, model)
        pass(10)
        model.resume()
        try await reopen(transport, model)
        #expect(shown(model))
        #expect(rows(model).map(\.id) == [messageId])

        let answer = WireEvent.newId()
        try await page(transport, model, after: 1, [try toolsRow("done"), answerRow(answer)])
        expectAnswered(model, by: answer)
    }

    @Test func syncAfterReconnectingMidTurnBringsTheAnswerAndEndsTyping() async throws {
        let (model, transport) = try await running()
        try await lose(transport, model)
        try await reopen(transport, model)
        #expect(shown(model))

        await transport.emit(.event(.convList(ConvList(conversations: [ConvSummary(convId: convId, updatedAt: start, rev: 3)]))))
        try #require(await asked(transport, after: 1))
        try await page(transport, model, after: 1, [try toolsRow("done")], more: true)
        try #require(await asked(transport, after: 2))
        #expect(shown(model))
        #expect(rows(model).map(\.id) == [messageId])

        let answer = WireEvent.newId()
        try await page(transport, model, after: 2, [answerRow(answer)])
        expectAnswered(model, by: answer)
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .done)])
        try await expectAnsweredAfterRelaunch(by: answer)
    }

    @Test func reconnectKeepsSameTextRepliesDistinctWithoutExtendingHostWork() async throws {
        let (model, transport) = try await running()
        let interim = WireEvent.newId(), recovered = WireEvent.newId()
        let text = "Sample"
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: interim, text: text, ts: start + 1))))
        try #require(await harness.settled { rows(model).map(\.id) == [messageId, interim] })

        pass(10)
        try await lose(transport, model)
        pass(10)
        try await reopen(transport, model)
        await transport.emit(.event(.convList(ConvList(conversations: [ConvSummary(convId: convId, updatedAt: start + 2, rev: 3)]))))
        try #require(await asked(transport, after: 1))

        pass(9)
        #expect(model.hostWorking(convId))
        pass(1)
        #expect(!model.hostWorking(convId))

        try await page(transport, model, after: 1, [
            HistoryItem(kind: .agent, id: interim, seq: 2, ts: start + 1, text: text),
            HistoryItem(kind: .agent, id: recovered, seq: 3, ts: start + 2, text: text),
        ])
        let transcript = rows(model)
        #expect(transcript.map(\.id) == [messageId, interim, recovered])
        #expect(transcript.compactMap(\.seq) == [1, 2, 3])
        #expect(transcript.filter { $0.kind == .agent }.map(\.text) == [text, text])
        #expect(!model.hostWorking(convId))
    }

    @Test func openingTheChatCatchesUpAnAnswerWhoseLiveReplyAndHostStopWereLost() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        model.open(convId)
        try #require(await asked(transport, after: 1))
        #expect(shown(model))

        let answer = WireEvent.newId()
        try await page(transport, model, after: 1, [try toolsRow("running"), answerRow(answer)])
        expectAnswered(model, by: answer)
        _ = try await reply(transport, model, id: answer)
        try await replay(transport, model, "a", .done, name: "read")
        expectAnswered(model, by: answer)
    }

    @Test func aHistoryPageWithoutANewerAnswerLeavesTypingUp() async throws {
        let old = WireEvent.newId()
        let (model, transport) = try await running(before: [
            ChatItem(id: WireEvent.newId(), kind: .user, text: "Earlier", ts: start - 20, status: .read),
            ChatItem(id: old, kind: .agent, text: "Earlier answer", ts: start - 10),
        ])
        try await page(transport, model, after: 3, [try toolsRow("running", seq: 4)])
        #expect(shown(model))
        try await page(transport, model, [
            HistoryItem(kind: .agent, id: old, seq: 2, ts: start - 10, text: "Earlier answer"), userRow(seq: 3), try toolsRow("done", seq: 4),
        ])
        #expect(shown(model))
        #expect(calls(model) == [ToolCall(id: "a", name: "search", status: .done)])
    }

    @Test func pagesBringingOnlyEarlierAnswersLeaveTypingUp() async throws {
        let (model, transport) = try await launched()
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: messageId))))
        try await hostTypes(transport, model)
        let earlier = WireEvent.newId(), older = WireEvent.newId()
        try await page(transport, model, [
            HistoryItem(kind: .user, id: WireEvent.newId(), seq: 3, ts: start - 20, text: "Earlier"),
            HistoryItem(kind: .agent, id: earlier, seq: 4, ts: start - 10, text: "Earlier answer"),
            userRow(seq: 5),
        ], more: true)
        #expect(shown(model))
        try await page(transport, model, before: 3, [
            HistoryItem(kind: .user, id: WireEvent.newId(), seq: 1, ts: start - 40, text: "Before"),
            HistoryItem(kind: .agent, id: older, seq: 2, ts: start - 30, text: "Older answer"),
        ])
        #expect(rows(model).map(\.id).filter { [older, earlier, messageId].contains($0) } == [older, earlier, messageId])
        #expect(shown(model))
        let answer = try await reply(transport, model)
        #expect(ended(model))
        #expect(rows(model).last?.id == answer)
    }

    @Test func aRelaunchMidTurnShowsNoTypingUntilAHostFrameAndCatchesUpTheAnswer() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .running)
        #expect(shown(model))

        let (relaunched, next) = try await launched()
        #expect(relaunched.typing.isEmpty)
        #expect(relaunched.typingTimers.isEmpty)
        #expect(rows(relaunched).map(\.id) == [messageId])
        #expect(calls(relaunched) == [ToolCall(id: "a", name: "search", status: .running)])
        try await replay(next, relaunched, "a", .running, name: "read")
        try await tool(next, relaunched, "b", .running)
        #expect(relaunched.typing.isEmpty)

        try await hostTypes(next, relaunched)
        let answer = WireEvent.newId()
        try await page(next, relaunched, after: 1, [answerRow(answer)])
        expectAnswered(relaunched, by: answer)
        try await replay(next, relaunched, "a", .done, name: "grep")
        expectAnswered(relaunched, by: answer)
    }

    @Test func returningToTheForegroundOnAnAnsweredCacheStartsWithTypingOff() async throws {
        let (model, transport) = try await running()
        let answer = try await reply(transport, model)
        try await hostTypes(transport, model)
        try await background(transport, model)
        #expect(shown(model))
        pass(5)
        model.resume()
        expectAnswered(model, by: answer)
        #expect(model.awaitingReply.contains(convId))
        try await reopen(transport, model)
        expectAnswered(model, by: answer)
        #expect(model.awaitingReply.contains(convId))
        pass(25)
        #expect(!model.awaitingReply.contains(convId))
        model.setActive(false)
        model.setActive(true)
        expectAnswered(model, by: answer)
    }

    @Test func leavingTheAppForAMomentWhileConnectedKeepsTypingUpAfterAnInterimReply() async throws {
        let (model, transport) = try await running()
        let interim = try await reply(transport, model)
        try await hostTypes(transport, model)
        let timer = try #require(model.typingTimers[convId])
        model.setActive(false)
        model.setActive(true)
        #expect(shown(model))
        #expect(model.typingTimers[convId] == timer)
        #expect(rows(model).last?.id == interim)
        pass(30)
        model.setActive(false)
        model.setActive(true)
        #expect(ended(model))
    }

    @Test func askYorozuKeepsWaitingWhenTheAppReturnsToTheForegroundAfterAnInterimReply() async throws {
        let (model, transport) = try await launched()
        let asking = Task { try await model.ask("Hello", in: convId, timeout: .seconds(10)) }
        try #require(await harness.settled { model.conversations[convId]?.items.last?.kind == .user })
        let sent = try #require(model.conversations[convId]?.items.last?.id)
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: sent))))
        try await hostTypes(transport, model)
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: WireEvent.newId(), text: "Looking", ts: start + 1))))
        try #require(await harness.settled { !shown(model) })
        try await background(transport, model)
        pass(5)
        model.resume()
        try await reopen(transport, model)
        #expect(ended(model))
        try await Task.sleep(for: .milliseconds(1200))
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: WireEvent.newId(), text: "Found it", ts: start + 2))))
        try await hostStops(transport, model)
        guard case .reply(let text) = try await asking.value else {
            Issue.record("Ask Yorozu returned without the reply")
            return
        }
        #expect(text == "Looking\n\nFound it")
    }

    @Test func theLiveActivityTurnSurvivesAReturnToTheForegroundAfterAnInterimReplyUntilTheHostStops() async throws {
        let (model, transport) = try await running()
        _ = try await reply(transport, model)
        try await background(transport, model)
        pass(5)
        model.resume()
        try await reopen(transport, model)
        #expect(ended(model))
        #expect(model.awaitingReply.contains(convId))
        pass(10)
        model.setActive(false)
        model.setActive(true)
        #expect(ended(model))
        #expect(model.awaitingReply.contains(convId))
        try await hostTypes(transport, model)
        _ = try await reply(transport, model)
        #expect(ended(model))
        #expect(model.awaitingReply.contains(convId))
        try await hostStops(transport, model)
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func theTypingTimerFiresAtTheStoredDeadlineWhenItStartsLate() async throws {
        final class LateStart {
            var reads = 0
            var late = Duration.zero
        }
        let (model, transport) = try await opened()
        let clock = LateStart()
        model.clock = {
            defer {
                clock.reads += 1
                clock.late = .seconds(30) - .milliseconds(200)
            }
            return ContinuousClock.now + clock.late
        }
        await transport.emit(.event(.typing(Typing(convId: convId, active: true))))
        try #require(await harness.settled { clock.reads > 0 })
        #expect(await harness.settled { clock.reads > 1 && ended(model) })
    }

    @Test func askYorozuWaitsThroughAnInterimReplyForTheHostToStop() async throws {
        let (model, transport) = try await launched()
        let asking = Task { try await model.ask("Hello", in: convId, timeout: .seconds(10)) }
        try #require(await harness.settled { model.conversations[convId]?.items.last?.kind == .user })
        let sent = try #require(model.conversations[convId]?.items.last?.id)
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: sent))))
        try await hostTypes(transport, model)
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: WireEvent.newId(), text: "Looking", ts: start + 1))))
        try #require(await harness.settled { !shown(model) })
        try await Task.sleep(for: .milliseconds(1200))
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: WireEvent.newId(), text: "Found it", ts: start + 2))))
        try await hostStops(transport, model)
        guard case .reply(let text) = try await asking.value else {
            Issue.record("Ask Yorozu returned without the reply")
            return
        }
        #expect(text == "Looking\n\nFound it")
    }

    @Test func theLiveActivityTurnOutlastsAnInterimReplyAndEndsWhenTheHostStops() async throws {
        let (model, transport) = try await running()
        try await tool(transport, model, "a", .done)
        _ = try await reply(transport, model)
        #expect(!shown(model))
        #expect(model.awaitingReply.contains(convId))
        try await hostTypes(transport, model)
        _ = try await reply(transport, model)
        #expect(model.awaitingReply.contains(convId))
        try await hostStops(transport, model)
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func theLiveActivityTurnEndsThirtySecondsAfterTheLastHostFrameWhenTheStopIsLost() async throws {
        let (model, transport) = try await running()
        _ = try await reply(transport, model)
        pass(29)
        #expect(model.awaitingReply.contains(convId))
        pass(1)
        #expect(ended(model))
        #expect(!model.awaitingReply.contains(convId))
    }
}
