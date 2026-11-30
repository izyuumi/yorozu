import Foundation
import Observation
import Synchronization
import Testing
import YorozuWire

@MainActor
@Suite struct HostSignInTests {
    private let harness: ModelHarness
    private static let url = "https://auth.openai.com/codex/device"
    private static let code = "FAKE-0000"
    private static let chatGPT = AuthHealth.Provider(id: "openai", label: "ChatGPT", login: .init(command: "/login codex"))
    private let start: Int64 = 1_800_000_000_000

    init() throws {
        harness = try ModelHarness()
    }

    private func opened(_ capabilities: [String] = [AuthHealth.capability, AuthHealth.loginCapability],
        sends: Bool = true) async throws -> (AppModel, ScriptedTransport) {
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession(capabilities: capabilities)
        let transport = try #require(harness.scripted)
        await transport.setSendResult(sends)
        model.now = { [start] in start }
        await transport.emit(.event(.authHealth(AuthHealth(providers: [Self.chatGPT]))))
        try #require(await harness.settled { model.signInBanner == [Self.chatGPT] })
        return (model, transport)
    }

    private func hostId(_ model: AppModel) throws -> String {
        try #require(model.hostSignInId)
    }

    private func messages(_ transport: ScriptedTransport, settle count: Int) async -> [Message] {
        for _ in 0..<100 where await transport.messages.count < count { try? await Task.sleep(for: .milliseconds(10)) }
        return await transport.messages
    }

    private func reply(_ convId: String, text: String = "OpenAI Codex device code\nURL: \(url)\nCode: \(code)\nExpires in 15 minutes",
        signIn: SignIn? = SignIn(url: url, code: code, expiresIn: 840), id: String = WireEvent.newId()) -> RelayConnection.Update {
        .event(.reply(Reply(convId: convId, messageId: id, text: text, ts: 2, signIn: signIn)))
    }

    private func card(_ model: AppModel, _ convId: String) async throws -> ChatItem {
        try #require(await harness.settled { model.conversations[convId]?.items.contains { $0.signIn != nil } == true })
        return try #require(model.conversations[convId]?.items.last { $0.signIn != nil })
    }

    private func patches(_ transport: ScriptedTransport) async -> [ConvPatch] {
        await transport.sent.compactMap { if case .convPatch(let patch) = $0 { patch } else { nil } }
    }

    @Test func theClientListsAuthLogin() async throws {
        _ = try await opened()
        #expect(harness.transports.local?.capabilities.contains(AuthHealth.loginCapability) == true)
        #expect(harness.transports.local?.capabilities.contains(AuthHealth.capability) == true)
    }

    @Test func theConversationIdIsDerivedFromTheHostKey() async throws {
        let one = SignInHealth.conversationId(hostKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        #expect(one == SignInHealth.conversationId(hostKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"))
        #expect(one != SignInHealth.conversationId(hostKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"))
        #expect(WireEvent.isId(one))
        #expect(Array(one)[14] == "5")
        #expect(SignInHealth.conversationId(hostKey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8") == "1a643426-acbe-5ade-97a6-91188fd6b61a")
        let (model, _) = try await opened()
        #expect(model.hostSignInId == SignInHealth.conversationId(hostKey: "key"))
        let again = harness.makeModel()
        #expect(again.hostSignInId == model.hostSignInId)
    }

    @Test func signInSendsTheCommandAndPatchesTheTitleOnlyAfterTheHostAnswers() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        #expect(model.canStartSignIn)
        model.startSignIn(Self.chatGPT)
        #expect(model.requestedConversation == id)
        let sent = await messages(transport, settle: 1)
        #expect(sent.map(\.text) == ["/login codex"])
        #expect(sent.map(\.convId) == [id])
        await transport.emit(.event(.convUpdate(ConvUpdate(convId: id, deleted: true))))
        try await Task.sleep(for: .milliseconds(100))
        #expect(await patches(transport).isEmpty)

        await transport.emit(reply(id, text: "Provider sign-in", signIn: nil))
        try #require(await harness.settled { model.conversations[id]?.items.contains { $0.kind == .agent } == true })
        for _ in 0..<100 where await patches(transport).isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(await patches(transport) == [ConvPatch(convId: id, title: "Host sign-in")])
        let order = await transport.all.compactMap { event -> String? in
            switch event {
            case .message(let message): message.text
            case .convPatch: "patch"
            default: nil
            }
        }
        #expect(order.first == "/login codex")
        #expect(order.last == "patch")

        await transport.emit(reply(id, text: "Another line", signIn: nil))
        try await Task.sleep(for: .milliseconds(100))
        #expect(await patches(transport).count == 1)
    }

    @Test func signInNeverRenamesATitledConversation() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        await transport.emit(.event(.convUpdate(ConvUpdate(convId: id, title: "Mine"))))
        try #require(await harness.settled { model.conversations[id]?.title == "Mine" })
        model.startSignIn(Self.chatGPT)
        await transport.emit(reply(id, signIn: nil))
        try #require(await harness.settled { model.conversations[id]?.items.contains { $0.kind == .agent } == true })
        try await Task.sleep(for: .milliseconds(100))
        #expect(await patches(transport).isEmpty)
    }

    @Test func signInWaitsForAConnectedHostAndAnEndedCard() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        await transport.emit(reply(id))
        _ = try await card(model, id)
        #expect(!model.canStartSignIn)
        model.startSignIn(Self.chatGPT)
        try await Task.sleep(for: .milliseconds(100))
        #expect(await transport.messages.isEmpty)

        model.now = { [start] in start + 841_000 }
        #expect(model.canStartSignIn)
        await transport.emit(.state(.hostOffline))
        try #require(await harness.settled { model.state == .hostOffline })
        #expect(!model.canStartSignIn)
    }

    @Test func aWaitingSignInBecomesStartableWhenItsCodeExpires() async throws {
        let (model, transport) = try await opened()
        let gate = SignInBannerTests.Gate()
        model.signInAfter = { await gate.wait($0) }
        let id = try hostId(model)
        await transport.emit(reply(id))
        _ = try await card(model, id)
        #expect(!model.canStartSignIn)
        try #require(await harness.settled { gate.waiting })
        #expect(gate.delays == [840])

        let changed = Mutex(false)
        withObservationTracking { _ = model.canStartSignIn } onChange: { changed.withLock { $0 = true } }
        model.now = { [start] in start + 840_000 }
        gate.fire()
        #expect(await harness.settled { changed.withLock { $0 } })
        #expect(model.canStartSignIn)
    }

    @Test func signInNeedsAuthLoginAndAChatLogin() async throws {
        let (model, _) = try await opened([AuthHealth.capability])
        #expect(model.signInAction(Self.chatGPT) == .command("openclaw models auth login --provider openai"))
    }

    @Test func copyCodeAndOpenCopiesTheCodeAndOpensThePage() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        await transport.emit(reply(id))
        let item = try await card(model, id)
        #expect(item.signIn == ChatItem.SignInCode(url: Self.url, code: Self.code, expiresAt: start + 840_000))
        var copied: [String] = []
        var opened: [URL] = []
        #expect(!model.signInCopied.contains(item.id))
        model.copyCodeAndOpen(item, copy: { copied.append($0) }, open: { opened.append($0) })
        #expect(copied == [Self.code])
        #expect(opened == [URL(string: Self.url)!])
        #expect(model.signInCopied.contains(item.id))
        #expect(SignInHealth.copiedHint == "Code copied, paste it")
    }

    @Test func theDeviceCodeMessageKeepsItsTextForCopy() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        let text = "OpenAI Codex device code\nURL: \(Self.url)\nCode: \(Self.code)"
        await transport.emit(reply(id, text: text))
        let item = try await card(model, id)
        #expect(item.text == text)
        #expect(item.summary.contains(Self.code))
    }

    @Test func theCardCountsDownFromItsReceiptAndExpires() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        await transport.emit(reply(id))
        let item = try await card(model, id)
        #expect(model.signInCard(item, in: id) == .waiting(secondsLeft: 840))
        model.now = { [start] in start + 100_000 }
        #expect(model.signInCard(item, in: id) == .waiting(secondsLeft: 740))
        #expect(SignInHealth.countdown(740) == "Expires in 12:20")

        let relaunched = harness.makeModel()
        relaunched.now = { [start] in start + 100_000 }
        let kept = try #require(relaunched.conversations[id]?.items.first { $0.id == item.id })
        #expect(relaunched.signInCard(kept, in: id) == .waiting(secondsLeft: 740))

        model.now = { [start] in start + 840_000 }
        #expect(model.signInCard(item, in: id) == .expired)
    }

    @Test func cancelSendsStopAndEndsTheCardHere() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        await transport.emit(reply(id))
        let item = try await card(model, id)
        model.cancelSignIn(item, in: id)
        #expect(model.signInCard(item, in: id) == .cancelled)
        let sent = await messages(transport, settle: 1)
        #expect(sent.map(\.text) == ["/stop"])
        #expect(sent.map(\.convId) == [id])
        #expect(model.canStartSignIn)
    }

    @Test func aLaterReplyOrHistoryItemEndsTheCard() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        await transport.emit(reply(id))
        let item = try await card(model, id)
        await transport.emit(reply(id, text: "Signed in.", signIn: nil))
        try #require(await harness.settled { model.conversations[id]?.items.count == 2 })
        #expect(model.signInCard(item, in: id) == .ended)

        await transport.emit(reply(id, id: WireEvent.newId()))
        try #require(await harness.settled { model.conversations[id]?.items.count == 3 })
        let second = try await card(model, id)
        #expect(second.id != item.id)
        #expect(model.signInCard(second, in: id) == .waiting(secondsLeft: 840))
        await transport.emit(.event(.history(History(convId: id, after: 0, items: [
            HistoryItem(kind: .agent, id: WireEvent.newId(), seq: 9, ts: 3, text: "Login cancelled."),
        ], more: false, rev: 3))))
        try #require(await harness.settled { model.signInCard(second, in: id) == .ended })
    }

    @Test func signInAgainOnAnExpiredCardStopsFirst() async throws {
        let (model, transport) = try await opened()
        let id = try hostId(model)
        model.startSignIn(Self.chatGPT)
        _ = await messages(transport, settle: 1)
        await transport.emit(reply(id))
        let item = try await card(model, id)
        model.now = { [start] in start + 900_000 }
        #expect(model.signInCard(item, in: id) == .expired)
        model.signInAgain(item, in: id)
        let sent = await messages(transport, settle: 3)
        #expect(sent.map(\.text) == ["/login codex", "/stop", "/login codex"])
    }

    @Test func returningToTheForegroundCatchesUpAWaitingCard() async throws {
        let (model, transport) = try await opened(sends: true)
        let id = try hostId(model)
        await transport.emit(.event(.convList(ConvList(conversations: []))))
        await transport.emit(reply(id))
        _ = try await card(model, id)
        model.setActive(false)
        model.setActive(true)
        let newest = model.conversations[id]?.newestSeq
        let request = WireEvent.historyRequest(HistoryRequest(convId: id, after: newest))
        for _ in 0..<100 where await !transport.sent.contains(request) { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(await transport.sent.contains(request))
    }

    @Test func noPillForTheHostSignInConversation() async throws {
        let (model, transport) = try await opened()
        model.setActive(true)
        let id = try hostId(model)
        await transport.emit(reply(id))
        _ = try await card(model, id)
        #expect(model.notice == nil)
        let other = WireEvent.newId()
        await transport.emit(reply(other, text: "Hello", signIn: nil))
        #expect(await harness.settled { model.notice?.convId == other })
    }

    @Test func spotlightAndSiriSkipTheHostSignInConversation() async throws {
        let (model, transport) = try await opened()
        model.setActive(true)
        let id = try hostId(model)
        await transport.emit(reply(id))
        _ = try await card(model, id)
        let other = WireEvent.newId()
        await transport.emit(reply(other, text: "Code words", signIn: nil))
        try #require(await harness.settled { model.conversations[other] != nil })
        #expect(model.indexable.contains { $0.id == other })
        #expect(!model.indexable.contains { $0.id == id })
        #expect(model.search("Code").map(\.id) == [other])
    }

    @Test func theWidgetPreviewSkipsTheHostSignInConversation() {
        let id = WireEvent.newId()
        var item = ChatItem(id: WireEvent.newId(), kind: .agent, text: "Code: \(Self.code)", ts: 5)
        item.signIn = ChatItem.SignInCode(url: Self.url, code: Self.code, expiresAt: 10)
        let conversation = Conversation(id: id, createdAt: 1, updatedAt: 5, items: [item])
        #expect(WidgetSnapshot(conversations: [conversation], previews: true, accent: nil, live: true).preview != nil)
        #expect(WidgetSnapshot(conversations: [conversation], previews: true, accent: nil, live: true, hiding: id).preview == nil)
    }

    @Test func aMergeThatAlignsIdsKeepsTheCode() {
        let id = WireEvent.newId()
        var live = ChatItem(id: id, kind: .agent, text: "Code: \(Self.code)", ts: 5)
        live.signIn = ChatItem.SignInCode(url: Self.url, code: Self.code, expiresAt: 10)
        var conversation = Conversation(id: WireEvent.newId(), createdAt: 1, updatedAt: 5, items: [live])
        conversation.merge([ChatItem(HistoryItem(kind: .agent, id: id, seq: 1, ts: 5, text: "Code: [login code redacted]"))])
        #expect(conversation.items.count == 1)
        #expect(conversation.items[0].signIn == live.signIn)
    }
}
