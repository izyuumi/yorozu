import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct AppModelTurnLivenessTests {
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

    private func opened(age: Int64 = 11 * 60 * 1000, status: SendStatus = .delivered) async throws -> (AppModel, ScriptedTransport) {
        var conversation = Conversation(id: convId, createdAt: 1, updatedAt: 1)
        conversation.items = [ChatItem(id: messageId, kind: .user, text: "Hello", ts: start - age, status: status)]
        harness.seed([conversation])
        let model = try await harness.openFirstSession()
        let start = self.start
        model.now = { start }
        model.clock = { [ticks] in ticks.now }
        return (model, try #require(harness.scripted))
    }

    private func started(_ model: AppModel, _ transport: ScriptedTransport) async throws {
        await transport.emit(.event(.runStarted(MessageRef(convId: convId, messageId: messageId))))
        try #require(await harness.settled { model.typing.contains(convId) })
    }

    private func hostTypes(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        let armed = model.typingTimers[convId]
        await transport.emit(.event(.typing(Typing(convId: convId, active: true))))
        try #require(await harness.settled { model.typing.contains(convId) && model.typingTimers[convId] != armed })
    }

    private func startedThenLost(age: Int64 = 11 * 60 * 1000) async throws -> (AppModel, ScriptedTransport) {
        let (model, transport) = try await opened(age: age)
        try await started(model, transport)
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        return (model, transport)
    }

    private func reopen(_ transport: ScriptedTransport, _ model: AppModel) async throws {
        let before = model.sessionsOpened
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test")))
        try #require(await harness.settled { model.sessionsOpened > before })
    }

    private func pass(_ seconds: Int) { ticks.now += .seconds(seconds) }

    private func expectNoTurns(_ model: AppModel) {
        #expect(model.typing.isEmpty)
        #expect(model.stalled.isEmpty)
        #expect(model.typingTimers.isEmpty)
        #expect(model.stallTimers.isEmpty)
        model.typingTimerFired(convId)
        model.stallTimerFired(convId)
        #expect(model.typing.isEmpty)
        #expect(model.stalled.isEmpty)
    }

    @Test func settlingOneChatDoesNotInterruptTheOtherChatsTurn() async throws {
        let otherConv = WireEvent.newId(), otherMessage = WireEvent.newId()
        let conversations = [(convId, messageId), (otherConv, otherMessage)].map { conv, id in
            Conversation(id: conv, createdAt: start, updatedAt: start,
                         items: [ChatItem(id: id, kind: .user, text: "Hello", ts: start, status: .delivered)])
        }
        harness.seed(conversations)
        let model = try await harness.openFirstSession()
        let transport = try #require(harness.scripted)
        let start = self.start
        model.now = { start }
        model.clock = { [ticks] in ticks.now }
        model.setActive(true)
        model.setOnScreen(convId, true)
        model.setOnScreen(otherConv, true)
        try await started(model, transport)
        await transport.emit(.event(.runStarted(MessageRef(convId: otherConv, messageId: otherMessage))))
        try #require(await harness.settled { model.typing.contains(otherConv) })
        let otherTimer = try #require(model.typingTimers[otherConv])

        let answer = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: answer, text: "First done", ts: start + 1))))
        try #require(await harness.settled { model.conversations[convId]?.transcript.last?.id == answer })
        #expect(!model.typing.contains(convId))
        #expect(model.typing.contains(otherConv))

        await transport.emit(.event(.typing(Typing(convId: convId, active: false))))
        try #require(await harness.settled { !model.hostWorking(convId) })
        #expect(!model.awaitingReply.contains(convId))
        #expect(model.typing.contains(otherConv))
        #expect(model.hostWorking(otherConv))
        #expect(model.awaitingReply.contains(otherConv))
        #expect(model.typingTimers[otherConv] == otherTimer)
        #expect(model.conversations[otherConv]?.transcript.map(\.id) == [otherMessage])

        let otherAnswer = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: otherConv, messageId: otherAnswer, text: "Second done", ts: start + 2))))
        await transport.emit(.event(.typing(Typing(convId: otherConv, active: false))))
        try #require(await harness.settled { model.conversations[otherConv]?.transcript.last?.id == otherAnswer && !model.hostWorking(otherConv) })
        #expect(!model.awaitingReply.contains(otherConv))
        #expect(model.conversations[convId]?.transcript.map(\.id) == [messageId, answer])
        expectNoTurns(model)
    }

    @Test func aHistoryRepairRefusalDoesNotStopTheActiveTurn() async throws {
        let id = convId
        let user = ChatItem(HistoryItem(kind: .user, id: messageId, seq: 3, ts: start, text: "Keep working"))
        harness.seed([Conversation(id: id, createdAt: start, updatedAt: start, items: [user], newestSeq: 3)])
        let transport = ScriptedTransport(trackConsumption: true)
        await transport.setSendResult(true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: [HistoryRequest.repairCapability])))
        try #require(await harness.settled { model.hostInfo != nil })
        try await started(model, transport)
        let timer = try #require(model.typingTimers[id])

        func latestRepair() async throws -> HistoryRequest {
            model.open(id)
            await model.waitForTransportEffects()
            return try #require(await transport.all.reversed().compactMap {
                if case .historyRequest(let request) = $0, request.requestId != nil { request } else { nil }
            }.first)
        }
        let first = try await latestRepair()
        let requestID = try #require(first.requestId)
        try #require(await transport.emitAndWait(.event(.error(ErrorInfo(
            code: "unsupported", message: "Could not load history", convId: id, requestId: requestID
        )))))
        #expect(model.typing.contains(id))
        #expect(model.hostWorking(id))
        #expect(model.awaitingReply.contains(id))
        #expect(model.typingTimers[id] == timer)
        #expect(model.conversations[id]?.transcript.map(\.id) == [messageId])
        let retry = try await latestRepair()
        #expect(retry.before == first.before)
        #expect(retry.requestId != requestID)
    }

    @Test func runStartedRaisesTypingAndItLapsesThirtySecondsLater() async throws {
        let (model, transport) = try await opened()
        try await started(model, transport)
        #expect(model.typingTimers[convId] != nil)
        pass(29)
        model.typingTimerFired(convId)
        #expect(model.typing.contains(convId))
        #expect(model.typingTimers[convId] != nil)
        pass(1)
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func aKeepaliveMovesTheDeadlineToThirtySecondsAfterIt() async throws {
        let (model, transport) = try await opened()
        try await started(model, transport)
        pass(20)
        try await hostTypes(transport, model)
        pass(29)
        model.typingTimerFired(convId)
        #expect(model.typing.contains(convId))
        pass(1)
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
    }

    @Test func typingLapsesThirtySecondsAfterTheLastHostFrameWhileNotReady() async throws {
        let (model, _) = try await startedThenLost()
        pass(29)
        model.typingTimerFired(convId)
        #expect(model.typing.contains(convId))
        #expect(model.awaitingReply.contains(convId))
        pass(1)
        model.typingTimerFired(convId)
        #expect(model.state != .ready)
        #expect(!model.typing.contains(convId))
        #expect(!model.awaitingReply.contains(convId))
        #expect(model.typingTimers[convId] == nil)
    }

    @Test func reconnectToAnOldHostKeepsAwaitingUntilTheOriginalDeadline() async throws {
        let (model, transport) = try await startedThenLost(age: 0)
        let start = self.start
        pass(5)
        model.now = { start + 5_000 }
        try await reopen(transport, model)
        #expect(model.typing.contains(convId))
        pass(25)
        model.now = { start + 30_000 }
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.awaitingReply.contains(convId))

        model.now = { start + 600_000 }
        #expect(model.awaitingReply.contains(convId))
        model.now = { start + 600_001 }
        #expect(!model.awaitingReply.contains(convId))
        let transcript = try #require(model.conversations[convId]?.transcript)
        #expect(transcript.map(\.id) == [messageId])
        #expect(transcript.first?.rejected == nil)
    }

    @Test func typingLapsesAfterAReadySessionStaysSilent() async throws {
        let (model, transport) = try await startedThenLost()
        pass(10)
        try await reopen(transport, model)
        #expect(model.typing.contains(convId))
        pass(20)
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func aKeepaliveAfterReconnectKeepsTheSameRow() async throws {
        let (model, transport) = try await startedThenLost()
        pass(10)
        try await reopen(transport, model)
        try await hostTypes(transport, model)
        pass(29)
        model.typingTimerFired(convId)
        #expect(model.typing.contains(convId))
        #expect(model.awaitingReply.contains(convId))
    }

    @Test func eachReplyChunkClearsTypingAndAKeepaliveRaisesItAgain() async throws {
        let (model, transport) = try await opened()
        try await started(model, transport)
        model.setActive(true)
        model.setOnScreen(convId, true)
        let first = WireEvent.newId(), second = WireEvent.newId()
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: first, text: "Hi", ts: start))))
        await transport.emit(.event(.reply(Reply(convId: convId, messageId: second, text: "There", ts: start + 1))))
        #expect(await harness.settled { model.conversations[convId]?.items.last?.id == second })
        #expect(!model.typing.contains(convId))
        #expect(model.typingTimers[convId] == nil)
        #expect(model.stallTimers[convId] == nil)
        #expect(model.awaitingReply.contains(convId))
        try await hostTypes(transport, model)
        #expect(model.awaitingReply.contains(convId))
        #expect(model.stallTimers[convId] != nil)
    }

    @Test func aTurnThatNeverStartedStillLeavesAfterTheWindow() async throws {
        let (model, _) = try await opened(age: 0, status: .sent)
        #expect(model.awaitingReply.contains(convId))
        let window = model.awaitingWindow, start = self.start
        model.now = { start + window + 1 }
        #expect(!model.awaitingReply.contains(convId))
    }

    @Test func aStallBannerShowsWhileKeepalivesContinueAndLeavesWithTyping() async throws {
        let (model, transport) = try await opened()
        try await started(model, transport)
        #expect(model.stallTimers[convId] != nil)
        model.stallTimerFired(convId)
        #expect(model.stalled.contains(convId))
        try await hostTypes(transport, model)
        #expect(model.stalled.contains(convId))
        pass(30)
        model.typingTimerFired(convId)
        #expect(!model.typing.contains(convId))
        #expect(model.stalled.isEmpty)
        #expect(model.stallTimers[convId] == nil)
    }

    @Test func unpairClearsTyping() async throws {
        let (model, transport) = try await opened()
        try await started(model, transport)
        model.unpair()
        expectNoTurns(model)
    }

    @Test func demoClearsTyping() async throws {
        let (model, transport) = try await opened()
        try await started(model, transport)
        model.enterDemo()
        expectNoTurns(model)
    }

    @Test func aNewPairingClearsTyping() async throws {
        let (model, transport) = try await opened()
        try await started(model, transport)
        model.notice = InAppNotice(convId: convId, title: "Chat", text: "Hi")
        let payload = QrPayload(v: 3, relayUrl: "wss://relay.example/ws", macPubkey: Data(repeating: 1, count: 32).base64URLEncodedString(),
            token: "tok", roomId: "room-new", secret: Data(repeating: 2, count: 32).base64URLEncodedString())
        model.confirm(payload)
        expectNoTurns(model)
        #expect(harness.stored()?.pairing.roomId == "room-new")
        #expect(model.notice != nil)
    }

    @Test func aRebuiltTurnRowKeepsItsStart() {
        let sent: Int64 = 1_800_000_123_456
        let first = YorozuJob.turnStart(sent: sent, now: Date(timeIntervalSince1970: 1_800_000_200))
        let rebuilt = YorozuJob.turnStart(sent: sent, now: Date(timeIntervalSince1970: 1_800_000_900))
        #expect(first == rebuilt)
        #expect(first == Date(timeIntervalSince1970: Double(sent) / 1000))
        let now = Date(timeIntervalSince1970: 1_800_000_300)
        #expect(YorozuJob.turnStart(sent: nil, now: now) == now)
    }
}
