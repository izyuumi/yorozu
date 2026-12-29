import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct SplitPanesTests {
    private let window = UUID()

    private func panes(_ source: ChatSource, item: String? = nil) -> SplitPanes { SplitPanes(source: source, chat: "chat", item: item) }

    @Test func pagesFillTheMiddlePane() {
        #expect(panes(.downloads).list == .downloads)
        #expect(panes(.automations).list == .automations)
    }

    @Test(arguments: [ChatSource.all, .unread, .section("Work"), .archived])
    func chatSourcesKeepTheChatListAndTheChat(_ source: ChatSource) {
        #expect(panes(source, item: "left over").list == .chats)
        #expect(panes(source, item: "left over").detail == .chat("chat"))
    }

    @Test func aPickedItemFillsTheRightPane() {
        #expect(panes(.downloads, item: "file").detail == .download("file"))
        #expect(panes(.automations, item: "job").detail == .automation("job"))
    }

    @Test(arguments: [ChatSource.downloads, .automations])
    func aPageWithNothingPickedShowsNoChat(_ source: ChatSource) {
        #expect(panes(source).detail == .empty)
    }

    @Test(arguments: [ChatSource.downloads, .automations])
    func theHiddenChatListKeepsItsSource(_ page: ChatSource) {
        #expect(panes(page).chatSource(last: .section("Work")) == .section("Work"))
        #expect(panes(.unread).chatSource(last: .section("Work")) == .unread)
    }

    private func download(_ name: String, _ data: Data) throws -> DownloadEntry {
        let file = try AttachmentStaging.stage(data: data, name: name, mime: "image/png", limit: data.count)
        return DownloadEntry(attachment: file, downloadedAt: Date(), convId: WireEvent.newId(), title: "Trip", messageId: WireEvent.newId(),
            sender: .agent, url: AttachmentFiles.url(file), exists: true, savedAs: nil)
    }

    @Test func newChatStagesACopyOfTheDownloadAndSendsNothing() async throws {
        let s = try await FlowSession([Attachment.capability])
        #expect(!s.model.isDemo)
        #expect(s.model.attachmentsAvailable)
        let bytes = Data("picture".utf8), entry = try download("beach.png", bytes)
        defer { AttachmentFiles.remove(entry.attachment) }
        let before = s.model.conversations

        let convId = try s.model.newConversation(attaching: entry, in: window)

        let staged = try #require(s.model.attachmentDrafts[window]?[convId])
        defer { staged.forEach(AttachmentFiles.remove) }
        #expect(staged.map(\.name) == ["beach.png"])
        #expect(staged.first?.isImage == true)
        #expect(staged.first?.id != entry.id)
        let copy = try #require(staged.first.flatMap(AttachmentFiles.local))
        #expect(try Data(contentsOf: copy) == bytes)
        #expect(s.model.composeRequest?.convId == convId)
        #expect(s.model.conversations == before)
        try await Task.sleep(for: .milliseconds(50))
        #expect(await s.transport.messages.isEmpty)
        #expect(await !s.transport.all.contains { if case .upload = $0 { true } else { false } })
    }

    @Test func anUnsentAttachmentSurvivesLeavingTheChatAndIsThenSent() async throws {
        let s = try await FlowSession([Attachment.capability])
        let entry = try download("beach.png", Data("picture".utf8))
        defer { AttachmentFiles.remove(entry.attachment) }
        let convId = try s.model.newConversation(attaching: entry, in: window)
        let composed = s.model.takeAttachments(for: convId, in: window)
        defer { composed.forEach(AttachmentFiles.remove) }
        #expect(composed.count == 1)
        #expect(s.model.attachmentDrafts.isEmpty)

        s.model.keepAttachments(composed, for: convId, in: window, inDemo: false)
        #expect(s.model.idleUpdateInputs(automatic: true, lastInput: Date()).draft)
        let restored = s.model.takeAttachments(for: convId, in: window)
        #expect(restored == composed)
        #expect(restored.allSatisfy { AttachmentFiles.local($0) != nil })

        s.model.send("Look", attachments: restored, in: convId)
        s.model.keepAttachments([], for: convId, in: window, inDemo: false)
        #expect(s.model.conversations[convId]?.items.first?.attachments?.map(\.id) == composed.map(\.id))
        #expect(s.model.attachmentDrafts.isEmpty)
        #expect(!s.model.idleUpdateInputs(automatic: true, lastInput: Date()).draft)
    }

    @Test func twoWindowsOnOneChatKeepTheirOwnUnsentFiles() async throws {
        let s = try await FlowSession([Attachment.capability])
        let other = UUID()
        func stage(_ name: String) throws -> ChatAttachment {
            try AttachmentStaging.stage(data: Data([1]), name: name, mime: "image/png", limit: 1)
        }
        let left = try stage("left.png"), right = try stage("right.png")
        defer { [left, right].forEach(AttachmentFiles.remove) }
        s.model.keepAttachments([left], for: s.id, in: window, inDemo: false)
        s.model.keepAttachments([right], for: s.id, in: other, inDemo: false)
        #expect(s.model.takeAttachments(for: s.id, in: window) == [left])
        #expect(s.model.takeAttachments(for: s.id, in: window).isEmpty)

        s.model.send("Look", attachments: [left], in: s.id)
        #expect(s.model.attachmentDrafts[other]?[s.id] == [right])

        s.model.dropAttachments(in: window)
        #expect(s.model.takeAttachments(for: s.id, in: other) == [right])
        s.model.keepAttachments([right], for: s.id, in: other, inDemo: false)
        s.model.dropAttachments(in: other)
        #expect(s.model.attachmentDrafts.isEmpty)
        #expect(AttachmentFiles.local(right) == nil)
        #expect(s.model.conversations[s.id]?.items.first?.attachments?.map(\.id) == [left.id])
    }

    @Test func demoSendKeepsTheAttachmentInTheChatAndReachesNoHost() async throws {
        let harness = try ModelHarness()
        let model = harness.makeModel(demo: true)
        model.demoAttachments = true
        let entry = try download("beach.png", Data("picture".utf8))
        defer { AttachmentFiles.remove(entry.attachment) }
        let convId = try model.newConversation(attaching: entry, in: window)
        let files = model.takeAttachments(for: convId, in: window)
        model.send("Look", attachments: files, in: convId)
        #expect(model.conversations[convId]?.items.first?.attachments?.map(\.id) == files.map(\.id))
        #expect(harness.transports.asked == 0)
        model.exitDemo()
        #expect(files.allSatisfy { AttachmentFiles.local($0) == nil })
    }

    @Test func leavingAnUnlistedNewChatForGoodRemovesItsFile() async throws {
        let s = try await FlowSession([Attachment.capability])
        let entry = try download("beach.png", Data("picture".utf8))
        defer { AttachmentFiles.remove(entry.attachment) }
        let convId = try s.model.newConversation(attaching: entry, in: window)
        let staged = try #require(s.model.attachmentDrafts[window]?[convId])
        s.model.dropUnlistedAttachments(for: convId, in: window)
        #expect(s.model.attachmentDrafts.isEmpty)
        #expect(staged.allSatisfy { AttachmentFiles.local($0) == nil })
        #expect(AttachmentFiles.local(entry.attachment) != nil)

        let kept = try AttachmentStaging.stage(data: Data([1]), name: "kept.png", mime: "image/png", limit: 1)
        defer { AttachmentFiles.remove(kept) }
        s.model.keepAttachments([kept], for: s.id, in: window, inDemo: false)
        s.model.dropUnlistedAttachments(for: s.id, in: window)
        #expect(s.model.attachmentDrafts[window]?[s.id] == [kept])
    }

    @Test func deletingTheChatOrUnpairingRemovesUnsentFiles() async throws {
        let s = try await FlowSession([Attachment.capability])
        func stage() throws -> ChatAttachment {
            try AttachmentStaging.stage(data: Data([1]), name: "unsent.png", mime: "image/png", limit: 1)
        }
        let first = try stage()
        s.model.keepAttachments([first], for: s.id, in: window, inDemo: false)
        await s.transport.emit(.event(.convUpdate(ConvUpdate(convId: s.id, deleted: true))))
        try #require(await s.harness.settled { s.model.conversations[s.id] == nil })
        #expect(s.model.attachmentDrafts.isEmpty)
        #expect(AttachmentFiles.local(first) == nil)

        let late = try stage()
        s.model.keepAttachments([late], for: s.id, in: window, inDemo: false)
        #expect(s.model.attachmentDrafts.isEmpty)
        #expect(AttachmentFiles.local(late) == nil)

        let other = try stage()
        s.model.keepAttachments([other], for: WireEvent.newId(), in: window, inDemo: false)
        s.model.unpair()
        #expect(s.model.attachmentDrafts.isEmpty)
        #expect(AttachmentFiles.local(other) == nil)
    }

    @Test func newChatRefusesAFileOverTheHostLimitOrGone() async throws {
        let s = try await FlowSession([Attachment.capability])
        let entry = try download("gone.png", Data("picture".utf8))
        AttachmentFiles.remove(entry.attachment)
        #expect(throws: AttachmentStaging.Failure.self) { try s.model.newConversation(attaching: entry, in: window) }
        #expect(s.model.attachmentDrafts.isEmpty)

        let large = try download("large.png", Data([1]))
        defer { AttachmentFiles.remove(large.attachment) }
        let handle = try FileHandle(forWritingTo: large.url)
        try handle.truncate(atOffset: UInt64(s.model.mediaMaxBytes) + 1)
        try handle.close()
        #expect(throws: AttachmentStaging.Failure.self) { try s.model.newConversation(attaching: large, in: window) }
        #expect(s.model.attachmentDrafts.isEmpty)
    }
}
