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

    @Test(arguments: [true, false])
    func reconnectSettlesADeliveredTurnWithoutResending(answerFromHistory: Bool) async throws {
        let caps = [ErrorInfo.reasonCapability, ErrorInfo.sessionReportCapability]
        let s = try await FlowSession(caps)
        s.model.send("Finish before reconnect", in: s.id)
        let sent = try await s.nextMessage()
        await s.transport.emit(.accepted(messageId: sent.messageId))
        try #require(await s.harness.settled { s.row(sent.messageId)?.status == .sent })
        await s.transport.emit(.event(.delivered(MessageRef(convId: s.id, messageId: sent.messageId))))
        try #require(await s.harness.settled { s.row(sent.messageId)?.status == .delivered })
        #expect(s.model.awaitingReply.contains(s.id))
        let sentAt = try #require(s.row(sent.messageId)?.ts)

        await s.transport.emit(.state(.offline))
        try #require(await s.harness.settled { s.model.state != .ready })
        let before = s.model.sessionsOpened
        await s.transport.emit(.state(.ready))
        await s.transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: caps)))
        try #require(await s.harness.settled { s.model.sessionsOpened > before })

        let answer = WireEvent.newId()
        if answerFromHistory {
            await s.transport.emit(.event(.history(History(convId: s.id, items: [
                HistoryItem(kind: .user, id: sent.messageId, seq: 1, ts: sentAt, text: sent.text),
                HistoryItem(kind: .agent, id: answer, seq: 2, ts: sentAt + 1, text: "Done"),
            ], more: false, rev: 2))))
        } else {
            let ref = MessageRef(convId: s.id, messageId: sent.messageId)
            await s.transport.emit(.event(.runStarted(ref)))
            try #require(await s.harness.settled { s.row(sent.messageId)?.status == .read })
            #expect(s.model.typing.contains(s.id))
            #expect(s.model.awaitingReply.contains(s.id))
            await s.transport.emit(.event(.reply(Reply(convId: s.id, messageId: answer, text: "Done", ts: sentAt + 1))))
            await s.transport.emit(.event(.typing(Typing(convId: s.id, active: false))))
            try #require(await s.harness.settled { !s.model.hostWorking(s.id) })
        }
        try #require(await s.harness.settled { s.row(answer) != nil })
        #expect(s.model.conversations[s.id]?.transcript.map(\.id) == [sent.messageId, answer])
        #expect(!s.model.awaitingReply.contains(s.id))
        #expect(!s.model.typing.contains(s.id))
        #expect(s.model.conversations[s.id]?.items.contains { $0.kind == .error } == false)

        let followUp = WireEvent.newId()
        s.model.send("Follow-up", in: s.id, messageId: followUp)
        let next = try await s.nextMessage()
        #expect(next.messageId == followUp)
        let sentIDs = await s.transport.all.compactMap { event -> String? in
            if case .message(let value) = event { return value.messageId }
            return nil
        }
        #expect(sentIDs == [sent.messageId, followUp])
    }

    @Test(arguments: [true, false])
    func deliveryAndInterruptionSettleAcrossHostRestarts(interruptedFirst: Bool) async throws {
        let caps = [ErrorInfo.reasonCapability, ErrorInfo.sessionReportCapability]
        let s = try await FlowSession(caps)

        func reconnect() async throws {
            await s.transport.emit(.state(.offline))
            try #require(await s.harness.settled { s.model.state != .ready })
            let before = s.model.sessionsOpened
            await s.transport.emit(.state(.ready))
            await s.transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: caps)))
            try #require(await s.harness.settled { s.model.sessionsOpened > before })
        }

        s.model.send("Run once", in: s.id)
        let sent = try await s.nextMessage()
        await s.transport.emit(.accepted(messageId: sent.messageId))
        try #require(await s.harness.settled { s.row(sent.messageId)?.status == .sent })
        try await reconnect()
        let replay = try await s.nextMessage()
        #expect(replay.messageId == sent.messageId)

        let errorID = "error:\(sent.messageId)"
        func interrupt() async throws {
            await s.transport.emit(.event(.error(ErrorInfo(code: "run_failed", message: "Restarted", convId: s.id,
                messageId: sent.messageId, reason: "interrupted"))))
            try #require(await s.harness.settled { s.row(errorID) != nil })
        }
        if interruptedFirst { try await interrupt() }
        await s.transport.emit(.accepted(messageId: sent.messageId))
        let delivered = RelayConnection.Update.event(.delivered(MessageRef(convId: s.id, messageId: sent.messageId)))
        await s.transport.emit(delivered)
        try #require(await s.harness.settled { s.row(sent.messageId)?.status == .delivered })
        #expect(s.model.awaitingReply.contains(s.id) != interruptedFirst)
        if interruptedFirst {
            #expect(!s.model.typing.contains(s.id))
            await s.transport.emit(delivered)
        }
        try await reconnect()
        if !interruptedFirst { try await interrupt() }
        #expect(!s.model.awaitingReply.contains(s.id))
        #expect(!s.model.typing.contains(s.id))
        #expect(s.model.conversations[s.id]?.items.filter { $0.kind == .error }.map(\.id) == [errorID])
        #expect(s.row(errorID)?.offersResend == true)
        #expect(s.model.canResend(in: s.id, originalMessageId: sent.messageId))

        let followUp = WireEvent.newId()
        s.model.send("New turn", in: s.id, messageId: followUp)
        let next = try await s.nextMessage()
        #expect(next.messageId == followUp)
        #expect(await s.transport.messages.map(\.messageId) == [sent.messageId, sent.messageId, followUp])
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
