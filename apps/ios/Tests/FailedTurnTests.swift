import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct FailedTurnTests {
    private let harness: ModelHarness
    private let original = WireEvent.newId()
    private let quoted = WireEvent.newId()

    init() throws {
        harness = try ModelHarness()
        _ = try harness.store(paired: true)
    }

    private var uploaded: ChatAttachment {
        ChatAttachment(id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", name: "a.png", mime: "image/png", size: 3, uploaded: true)
    }

    private var refused: ChatAttachment {
        ChatAttachment(id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "b.pdf", mime: "application/pdf", size: 4, failure: "too big")
    }

    private var storedReply: ReplyTo { ReplyTo(messageId: quoted, text: "the quote as it was sent") }

    private func seed(_ extra: [ChatItem] = [], original present: Bool = true) {
        var items = [ChatItem(id: quoted, kind: .agent, text: "a different quote now", ts: 1, seq: 1)]
        if present {
            items.append(ChatItem(id: original, kind: .user, text: "Summarise the file", ts: 2, status: .read,
                attachments: [uploaded, refused], replyTo: storedReply))
        }
        harness.seed([Conversation(id: harness.convId, createdAt: 1, updatedAt: 2, items: items + extra)])
    }

    private func open() async throws -> (AppModel, ScriptedTransport) {
        let transport = ScriptedTransport()
        await transport.setSendResult(true)
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: [ErrorInfo.reasonCapability, ReplyTo.capability, Attachment.capability])))
        harness.transports.fails = false
        harness.transports.scripted = transport
        let model = harness.makeModel()
        try #require(await harness.settled { model.hostReady })
        return (model, transport)
    }

    private func fail(_ messageId: String, code: String = ChatItem.runFailed, message: String = "boom", reason: String? = nil,
                      provider: String? = nil, over transport: ScriptedTransport) async {
        await transport.emit(.event(.error(ErrorInfo(code: code, message: message, convId: harness.convId, messageId: messageId,
            reason: reason, provider: provider))))
    }

    private func row(_ model: AppModel, _ messageId: String) -> ChatItem? {
        model.conversations[harness.convId]?.items.first { $0.id == "error:\(messageId)" }
    }

    private func sentMessages(_ transport: ScriptedTransport, id: String) async -> [Message] {
        await transport.messages.filter { $0.messageId == id }
    }

    private func sentEventually(_ transport: ScriptedTransport, id: String) async -> Bool {
        for _ in 0..<100 {
            if await !sentMessages(transport, id: id).isEmpty { return true }
            try? await Task.sleep(for: .milliseconds(10))
        }
        return false
    }

    @Test func eachRecognisedReasonShowsItsSentenceAndOnlySafeCommands() async throws {
        let cases: [(reason: String, provider: String?, command: String?, mentions: String?)] = [
            ("signin_expired", "OpenAI", "openclaw models auth login --provider openai", "command below"),
            ("host_db_damaged", nil, "openclaw doctor --fix", "command below"),
            ("model_unavailable", nil, nil, nil),
            ("timed_out", nil, nil, "check your host"),
            ("interrupted", nil, nil, "restarted during this reply"),
            ("signin_expired", "openai; rm -rf ~", "openclaw configure", "model provider"),
            ("signin_expired", nil, "openclaw configure", "model provider"),
        ]
        let ids = cases.map { _ in WireEvent.newId() }
        seed(ids.enumerated().map { ChatItem(id: $1, kind: .user, text: "q\($0)", ts: 3, status: .read) })
        let (model, transport) = try await open()
        defer { model.unpair() }
        for (id, test) in zip(ids, cases) {
            await fail(id, message: "raw \(test.reason)", reason: test.reason, provider: test.provider, over: transport)
            try #require(await harness.settled { row(model, id) != nil })
            let item = try #require(row(model, id))
            let note = try #require(item.failureNote)
            #expect(item.text == note.sentence)
            if let mentions = test.mentions { #expect(item.text.contains(mentions)) }
            #expect(!item.text.contains("Mac mini") && !item.text.contains("<provider>") && !item.text.contains("openclaw"))
            if test.command != nil { #expect(item.text.contains("command below")) }
            #expect(note.command == test.command)
            #expect(item.rawMessage == "raw \(test.reason)")
            #expect(item.errorCode == ChatItem.runFailed && item.offersResend)
        }
    }

    @Test func anInterruptedTurnShowsTheRestartRowWithResendAndStopsAwaiting() async throws {
        harness.seed([Conversation(id: harness.convId, createdAt: 1, updatedAt: 2, items: [
            ChatItem(id: original, kind: .user, text: "Summarise the file", ts: Int64(Date().timeIntervalSince1970 * 1000), status: .read),
        ])])
        let (model, transport) = try await open()
        defer { model.unpair() }
        #expect(harness.transports.local?.capabilities.contains(ErrorInfo.sessionReportCapability) == true)
        #expect(harness.transports.local?.capabilities.contains(ErrorInfo.reasonCapability) == true)
        #expect(model.awaitingReply.contains(harness.convId))

        await fail(original, message: "interrupted by a host restart", reason: "interrupted", over: transport)
        try #require(await harness.settled { row(model, original) != nil })
        let item = try #require(row(model, original))
        #expect(item.text == String(localized: "The host restarted during this reply."))
        #expect(item.failureNote?.command == nil)
        #expect(!item.text.contains("Mac mini"))
        #expect(item.rawMessage == "interrupted by a host restart")
        #expect(item.offersResend && model.canResend(in: harness.convId, originalMessageId: original))
        #expect(!model.awaitingReply.contains(harness.convId))

        model.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: item.id)
        let derived = WireEvent.resendId(of: original)
        #expect(row(model, original)?.resent == true)
        try #require(await sentEventually(transport, id: derived))
        #expect(await sentMessages(transport, id: derived).count == 1)
    }

    @Test func anOldHostKeepsPlainRunFailedTextAndResendsOnlyOnRequest() async throws {
        let convId = harness.convId, text = "Plain failure"
        let start: Int64 = 10_000
        harness.seed([Conversation(id: convId, createdAt: start, updatedAt: start, items: [
            ChatItem(id: original, kind: .user, text: text, ts: start, status: .delivered),
        ])])
        let model = try await harness.openFirstSession(capabilities: [UnversionedWire.capability])
        defer { model.unpair() }
        let transport = try #require(harness.scripted)
        await transport.setSendResult(true)
        try #require(model.hostInfo?.capabilities == [UnversionedWire.capability])
        model.now = { start + 10 * 60 * 1000 }
        #expect(model.awaitingReply.contains(convId))

        await fail(original, message: "boom", over: transport)
        try #require(await harness.settled { row(model, original) != nil })
        let item = try #require(row(model, original))
        #expect(item.text == String(localized: "The agent run failed: \("boom")"))
        #expect(item.reason == nil && item.failureNote == nil)
        #expect(!model.awaitingReply.contains(convId))
        #expect(item.offersResend && model.canResend(in: convId, originalMessageId: original))
        #expect(await transport.messages.isEmpty)

        model.resendUserMessage(in: convId, originalMessageId: original, collapsing: item.id)
        let derived = WireEvent.resendId(of: original)
        try #require(await sentEventually(transport, id: derived))
        #expect(await transport.messages == [Message(convId: convId, messageId: derived, text: text)])
        #expect(row(model, original)?.resent == true && row(model, original)?.offersResend == false)
    }

    @Test func aSessionReportWithoutAReasonKeepsTheRestartMessagePlainAndAllowsResend() async throws {
        let convId = harness.convId
        let model = try await harness.openFirstSession(capabilities: [ErrorInfo.sessionReportCapability])
        defer { model.unpair() }
        let transport = try #require(harness.scripted)
        await transport.setSendResult(true)
        try #require(model.hostInfo?.capabilities == [ErrorInfo.sessionReportCapability])

        model.send("Wait", in: convId, messageId: original)
        try #require(await sentEventually(transport, id: original))
        await transport.emit(.accepted(messageId: original))
        try #require(await harness.settled { model.conversations[convId]?.items.last?.status == .sent })
        try #require(model.awaitingReply.contains(convId))

        let message = "interrupted by a host restart"
        await fail(original, message: message, over: transport)
        try #require(await harness.settled { row(model, original) != nil })
        let item = try #require(row(model, original))
        #expect(item.text == String(localized: "The agent run failed: \(message)"))
        #expect(item.reason == nil && item.failureNote == nil)
        #expect(!model.awaitingReply.contains(convId) && !model.typing.contains(convId))
        try #require(item.offersResend && model.canResend(in: convId, originalMessageId: original))
        #expect(await transport.messages.map(\.messageId) == [original])

        model.resendUserMessage(in: convId, originalMessageId: original, collapsing: item.id)
        #expect(await sentEventually(transport, id: WireEvent.resendId(of: original)))
    }

    @Test func noRecognisedReasonKeepsTodaysTextAndResendOnlyOnRunFailed() async throws {
        let other = WireEvent.newId()
        let older = ChatItem(id: "error:\(other)", kind: .error, text: "old", ts: 3)
        seed([ChatItem(id: other, kind: .user, text: "x", ts: 3, status: .read), older])
        let (model, transport) = try await open()
        defer { model.unpair() }
        #expect(row(model, other)?.offersResend == false)
        await fail(original, message: "tool crashed", reason: "someday", over: transport)
        try #require(await harness.settled { row(model, original) != nil })
        let item = try #require(row(model, original))
        #expect(item.text == String(localized: "The agent run failed: \("tool crashed")"))
        #expect(item.failureNote == nil && item.offersResend)

        let bad = WireEvent.newId()
        await fail(bad, code: "bad_request", message: "nope", over: transport)
        try #require(await harness.settled { row(model, bad) != nil })
        #expect(row(model, bad)?.offersResend == false)
    }

    @Test func aLaterRunFailedUpdatesTheRowInPlaceButNotOnceResent() async throws {
        seed()
        let (model, transport) = try await open()
        defer { model.unpair() }
        await fail(original, code: "attachment_missing", message: "file gone", over: transport)
        try #require(await harness.settled { row(model, original) != nil })
        #expect(row(model, original)?.offersResend == false)
        await fail(original, message: "SqliteIntegrityError", reason: "host_db_damaged", over: transport)
        try #require(await harness.settled { row(model, original)?.reason == "host_db_damaged" })
        let item = try #require(row(model, original))
        #expect(model.conversations[harness.convId]?.items.count { $0.id == item.id } == 1)
        #expect(item.offersResend && item.failureNote?.command == "openclaw doctor --fix")

        model.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: item.id)
        #expect(row(model, original)?.resent == true)
        await fail(original, message: "again", reason: "timed_out", over: transport)
        try await Task.sleep(for: .milliseconds(100))
        #expect(row(model, original)?.resent == true)
        #expect(row(model, original)?.rawMessage == "SqliteIntegrityError")
    }

    @Test(arguments: [true, false])
    func interruptedErrorOnlyStopsTheMatchingActiveResend(isDuplicate: Bool) async throws {
        seed()
        let (model, transport) = try await open()
        defer { model.unpair() }
        let conv = harness.convId
        await fail(original, message: "interrupted by a host restart", reason: "interrupted", over: transport)
        try #require(await harness.settled { row(model, original)?.offersResend == true })
        model.resendUserMessage(in: conv, originalMessageId: original, collapsing: "error:\(original)")

        let derived = WireEvent.resendId(of: original)
        try #require(await sentEventually(transport, id: derived))
        await transport.emit(.event(.runStarted(MessageRef(convId: conv, messageId: derived))))
        try #require(await harness.settled { model.typing.contains(conv) && model.awaitingReply.contains(conv) })

        await fail(isDuplicate ? original : derived, reason: "interrupted", over: transport)
        let marker = ReadCursor(convId: conv, messageId: derived, ts: 3, unread: true)
        await transport.emit(.event(.readCursor(marker)))
        try #require(await harness.settled { model.conversations[conv]?.read == marker })

        #expect(row(model, original)?.resent == true)
        #expect(row(model, derived)?.offersResend == (isDuplicate ? nil : true))
        #expect(model.typing.contains(conv) == isDuplicate)
        #expect(model.awaitingReply.contains(conv) == isDuplicate)
        #expect(await sentMessages(transport, id: derived).count == 1)
    }

    @Test func resendSendsOneDerivedCopyAndCollapsesTheRow() async throws {
        seed()
        let (model, transport) = try await open()
        defer { model.unpair() }
        await fail(original, over: transport)
        try #require(await harness.settled { row(model, original) != nil })
        #expect(model.canResend(in: harness.convId, originalMessageId: original))

        model.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: "error:\(original)")
        let derived = WireEvent.resendId(of: original)
        #expect(row(model, original)?.resent == true && row(model, original)?.offersResend == false)
        let last = try #require(model.conversations[harness.convId]?.items.last)
        #expect(last.id == derived && last.kind == .user)
        #expect(last.text == "Summarise the file")
        #expect(last.attachments == [uploaded])
        #expect(last.notice == String(localized: "1 attachment wasn’t resent"))
        #expect(last.replyTo == storedReply)
        try #require(await sentEventually(transport, id: derived))
        let sent = await sentMessages(transport, id: derived)
        #expect(sent.count == 1)
        #expect(sent.first?.replyTo == storedReply && sent.first?.attachments == [uploaded.wire])

        model.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: "error:\(original)")
        try await Task.sleep(for: .milliseconds(100))
        #expect(model.conversations[harness.convId]?.items.count { $0.id == derived } == 1)
        #expect(await sentMessages(transport, id: derived).count == 1)

        await fail(derived, over: transport)
        try #require(await harness.settled { row(model, derived) != nil })
        #expect(row(model, derived)?.offersResend == true)
        #expect(row(model, original)?.resent == true)
        #expect(WireEvent.resendId(of: derived) != derived && WireEvent.resendId(of: derived) != original)
    }

    @Test func resendDropsFailedAttachmentsAndSaysSo() async throws {
        let bare = WireEvent.newId()
        seed([ChatItem(id: bare, kind: .user, text: "", ts: 3, status: .read, attachments: [refused])])
        let (model, transport) = try await open()
        defer { model.unpair() }
        model.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: "error:\(original)")
        let derived = WireEvent.resendId(of: original)
        let last = try #require(model.conversations[harness.convId]?.items.last)
        #expect(last.id == derived && last.attachments == [uploaded] && last.rejected == nil)
        #expect(last.notice == String(localized: "1 attachment wasn’t resent"))
        try #require(await sentEventually(transport, id: derived))
        #expect(await sentMessages(transport, id: derived).first?.attachments == [uploaded.wire])

        let items = model.conversations[harness.convId]?.items
        model.resendUserMessage(in: harness.convId, originalMessageId: bare, collapsing: "error:\(bare)")
        #expect(model.conversations[harness.convId]?.items == items)
    }

    @Test func seeingTheDerivedIdCollapsesTheRowAndStopsAResend() async throws {
        let failed = ChatItem(id: "error:\(original)", kind: .error, text: "The agent run failed: boom", ts: 3, errorCode: ChatItem.runFailed)
        seed([failed])
        let (model, transport) = try await open()
        defer { model.unpair() }
        #expect(row(model, original)?.offersResend == true)
        let derived = WireEvent.resendId(of: original)
        let page = History(convId: harness.convId, items: [HistoryItem(kind: .user, id: derived, seq: 5, ts: 4, text: "Summarise the file")],
            more: false, rev: 2)
        await transport.emit(.event(.history(page)))
        try #require(await harness.settled { row(model, original)?.resent == true })
        model.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: failed.id)
        try await Task.sleep(for: .milliseconds(100))
        #expect(model.conversations[harness.convId]?.items.count { $0.id == derived } == 1)
        #expect(await sentMessages(transport, id: derived).isEmpty)
    }

    @Test func resendIsDisabledWithoutASession() async throws {
        let failed = ChatItem(id: "error:\(original)", kind: .error, text: "x", ts: 3, errorCode: ChatItem.runFailed)
        seed([failed])
        let offline = harness.makeModel()
        defer { offline.unpair() }
        #expect(!offline.hostReady)
        #expect(!offline.canResend(in: harness.convId, originalMessageId: original))
        let before = offline.conversations[harness.convId]?.items
        offline.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: failed.id)
        #expect(offline.conversations[harness.convId]?.items == before)
        #expect(offline.conversations[harness.convId]?.items.first { $0.id == failed.id }?.resent == nil)
    }

    @Test func resendIsDisabledWithoutTheOriginal() async throws {
        seed()
        let lost = WireEvent.newId()
        let (model, _) = try await open()
        defer { model.unpair() }
        #expect(!model.canResend(in: harness.convId, originalMessageId: lost))
        let items = model.conversations[harness.convId]?.items
        model.resendUserMessage(in: harness.convId, originalMessageId: lost, collapsing: "error:\(lost)")
        #expect(model.conversations[harness.convId]?.items == items)
    }

    @Test func aResentRowSkipsAttentionAndSurvivesAReload() async throws {
        seed()
        let (model, transport) = try await open()
        await fail(original, reason: "timed_out", over: transport)
        try #require(await harness.settled { row(model, original) != nil })
        #expect(model.conversations[harness.convId]?.needsAttention == true)
        model.resendUserMessage(in: harness.convId, originalMessageId: original, collapsing: "error:\(original)")
        #expect(model.conversations[harness.convId]?.needsAttention == false)

        let reloaded = try #require(harness.cache.loadAll().first { $0.id == harness.convId })
        let item = try #require(reloaded.items.first { $0.id == "error:\(original)" })
        #expect(item.errorCode == ChatItem.runFailed && item.resent == true && item.reason == "timed_out")
        #expect(reloaded.items.contains { $0.id == original })
        #expect(reloaded.items.last?.id == WireEvent.resendId(of: original))
        #expect(!reloaded.needsAttention)
        model.unpair()
    }

    @Test func rowsSavedBeforeThisChangeDecodeWithoutTheNewFields() throws {
        let item = try JSONDecoder().decode(ChatItem.self, from: Data(#"{"id":"error:x","kind":"error","text":"old","ts":1}"#.utf8))
        #expect(item.errorCode == nil && item.reason == nil && item.provider == nil && item.rawMessage == nil && item.resent == nil)
        #expect(!item.offersResend && item.failureNote == nil)
    }
}
