import Testing
import YorozuWire

@MainActor
@Suite struct ChatInteractionTests {
    private let target = ChatItem(id: WireEvent.newId(), kind: .agent, text: "Original answer", ts: 2)

    @Test func togglingMyReactionPreservesTheAgentReaction() async throws {
        let s = try await FlowSession([Reaction.capability], items: [target])
        let mine = Reaction(convId: s.id, messageId: target.id, emoji: "👍")
        var theirs = Reaction(convId: s.id, messageId: target.id, emoji: "🎉")
        theirs.by = .agent
        await s.transport.emit(.event(.reaction(theirs)))
        try #require(await s.harness.settled { s.row(target.id)?.reactions?.agent == "🎉" })

        s.model.react("👍", to: target, in: s.id)
        let both = Reactions(user: "👍", agent: "🎉")
        try #require(await s.harness.settled { s.row(target.id)?.reactions == both })
        let reacted = try #require(s.row(target.id))
        s.model.react("👍", to: reacted, in: s.id)
        let agentOnly = Reactions(agent: "🎉")
        try #require(await s.harness.settled { s.row(target.id)?.reactions == agentOnly })
        let sent = await s.transport.sent.compactMap { event -> Reaction? in
            if case .reaction(let value) = event { return value }
            return nil
        }
        var removal = mine
        removal.remove = true
        #expect(sent == [mine, removal])

        theirs.remove = true
        await s.transport.emit(.event(.reaction(theirs)))
        #expect(await s.harness.settled { s.row(target.id) != nil && s.row(target.id)?.reactions == nil })
    }

    @Test func replyQuotesPointToTheOriginalRowsInBothDirections() async throws {
        let s = try await FlowSession([ReplyTo.capability], items: [target])
        s.model.send("Follow-up", in: s.id, replyingTo: target)
        let sent = try await s.nextMessage()
        let quote = ReplyTo(messageId: target.id, text: "Original answer")
        #expect(sent.convId == s.id)
        #expect(sent.replyTo == quote)
        #expect(s.row(sent.messageId)?.replyTo == quote)

        let back = ReplyTo(messageId: sent.messageId, text: "Follow-up")
        let reply = Reply(convId: s.id, messageId: WireEvent.newId(), text: "Second answer", ts: 4, replyTo: back)
        await s.transport.emit(.event(.reply(reply)))
        try #require(await s.harness.settled { s.row(reply.messageId) != nil })
        #expect(s.row(reply.messageId)?.replyTo == back)
        #expect(s.row(sent.messageId)?.text == back.text)
    }

    @Test func secondDeviceUnreadMarkRestoresTheBadgeOnAReadConversation() async throws {
        let read = ReadCursor(convId: WireEvent.newId(), messageId: target.id, ts: target.ts, unread: false)
        let receiver = try await FlowSession(items: [target], read: read)
        let sender = try await FlowSession(items: [target], read: read)
        func unread() -> Int? { receiver.model.conversations[read.convId]?.unreadCount }
        #expect(unread() == 0)
        sender.model.markUnread(read.convId)
        let cursor: ReadCursor = try await sender.next("second device unread mark") {
            if case .readCursor(let cursor) = $0 { cursor } else { nil }
        }
        var expected = read
        expected.unread = true
        try #require(cursor == expected)
        await receiver.transport.emit(.event(.readCursor(cursor)))
        try #require(await receiver.harness.settled { unread() == 1 })
        #expect(receiver.model.conversations[read.convId]?.read == expected)
    }

    @Test func secondDeviceReadAdvancesCursorAndPreservesManualUnreadMark() async throws {
        let id = WireEvent.newId()
        let read = ReadCursor(convId: id, messageId: target.id, ts: target.ts, unread: true)
        let next = ChatItem(id: WireEvent.newId(), kind: .agent, text: "Next", ts: 3)
        let last = ChatItem(id: WireEvent.newId(), kind: .agent, text: "Last", ts: 4)
        let rows = [target, next, last]
        let receiver = try await FlowSession(items: rows, read: read)
        let sender = try await FlowSession(items: rows, read: read)
        #expect(receiver.model.conversations[id]?.unreadCount == 2)
        sender.model.markRead(id, explicit: false)
        let cursor: ReadCursor = try await sender.next("second device advanced cursor") {
            if case .readCursor(let cursor) = $0 { cursor } else { nil }
        }
        let expected = ReadCursor(convId: id, messageId: last.id, ts: last.ts, unread: true)
        try #require(cursor == expected)
        await receiver.transport.emit(.event(.readCursor(cursor)))
        try #require(await receiver.harness.settled { receiver.model.conversations[id]?.read == expected })
        #expect(receiver.model.conversations[id]?.unreadCount == 1)
    }
}
