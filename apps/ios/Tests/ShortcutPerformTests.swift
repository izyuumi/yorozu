import AppIntents
import Testing
import YorozuWire

@MainActor
@Suite struct ShortcutPerformTests {
    // A direct perform() call bypasses the Shortcuts runner. Set its dependency
    // on this instance via the public wrapper setter, keeping parallel tests isolated.
    private func bind<I: AppIntent>(_ intent: I, to model: AppModel) throws -> I {
        let dependencies = Mirror(reflecting: intent).children.compactMap { $0.value as? AppDependency<AppModel> }
        let dependency = try #require(dependencies.first)
        dependency.wrappedValue = model
        return intent
    }

    @Test func askReturnsTheNewReplyFromTheSelectedConversation() async throws {
        let old = ChatItem(id: WireEvent.newId(), kind: .agent, text: "Earlier answer", ts: 2)
        let s = try await FlowSession(items: [old])
        let chat = try #require(s.model.conversations[s.id])
        let ask = try bind(AskYorozuIntent(), to: s.model)
        ask.message = "Which day?"
        ask.conversation = ConversationEntity(chat)
        let task = Task { try await ask.perform().value }
        defer { task.cancel() }
        let sent = try await s.nextMessage()
        #expect(sent.convId == s.id)
        #expect(sent.text == "Which day?")
        let reply = Reply(convId: s.id, messageId: WireEvent.newId(), text: "Monday", ts: 3)
        await s.transport.emit(.event(.reply(reply)))
        #expect(try await task.value == "Monday")
    }

    @Test func searchReturnsOnlyMatchingConversationEntities() async throws {
        let h = try ModelHarness()
        _ = try h.store(paired: true)
        let line = ChatItem(id: WireEvent.newId(), kind: .agent, text: "Pack the telescope", ts: 2)
        let wanted = Conversation(id: h.convId, createdAt: 1, updatedAt: 2, items: [line])
        let other = Conversation(id: WireEvent.newId(), createdAt: 1, updatedAt: 3, title: "Groceries")
        h.seed([wanted, other])
        let search = try bind(SearchYorozuIntent(), to: h.makeModel())
        search.query = "telescope"
        let result = try await search.perform()
        let found = try #require(result.value)
        #expect(found.map(\.id) == [wanted.id])
        #expect(found.first?.recentText == "Yorozu: Pack the telescope")
    }

    @Test func openRequestsTheSelectedConversation() async throws {
        let s = try await FlowSession()
        let chat = try #require(s.model.conversations[s.id])
        let open = try bind(OpenConversationIntent(), to: s.model)
        open.conversation = ConversationEntity(chat)
        _ = try await open.perform()
        #expect(s.model.requestedConversation == s.id)
    }

    @Test func newConversationShortcutOpensANewComposer() async throws {
        let s = try await FlowSession()
        let previous = WidgetRouter.handler
        defer { WidgetRouter.handler = previous }
        WidgetRouter.handler = { s.model.open($0) }
        _ = try await NewConversationIntent().perform()
        let request = try #require(s.model.composeRequest)
        #expect(WireEvent.isId(request.convId))
        #expect(request.convId != s.id)
        #expect(s.model.requestedConversation == request.convId)
        #expect(!request.talk)
    }
}
