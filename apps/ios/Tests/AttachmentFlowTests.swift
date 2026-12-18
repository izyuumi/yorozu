import Foundation
import XCTest
import YorozuWire

@MainActor
final class AttachmentFlowTests: XCTestCase {
    private let capabilities = [Attachment.capability, Attachment.resumeCapability]

    private func stage(_ bytes: Data) throws -> ChatAttachment {
        try AttachmentStaging.stage(data: bytes, name: "payload.bin", mime: "application/octet-stream", limit: bytes.count)
    }

    private func status(_ s: FlowSession, for file: ChatAttachment, have: ChunkRanges = ChunkRanges()) async throws {
        let status: UploadStatus = try await s.next("upload status") {
            if case .uploadStatus(let value) = $0 { value } else { nil }
        }
        XCTAssertEqual(status.attachmentId, file.id)
        XCTAssertEqual(status.size, file.size)
        let state = UploadState(attachmentId: file.id, done: false, have: have)
        await s.transport.emit(.event(.uploadState(state)))
    }

    private func chunk(_ s: FlowSession) async throws -> Upload {
        try await s.next("upload chunk") { if case .upload(let value) = $0 { value } else { nil } }
    }

    func testInterruptedUploadResendsOnlyTheMissingChunkBeforeSendingMessage() async throws {
        let s = try await FlowSession(capabilities)
        let prefix = Data(repeating: 0x41, count: Attachment.chunkBytes)
        let tail = Data([0x42])
        let file = try stage(prefix + tail)
        defer { AttachmentFiles.remove(file) }
        let messageID = WireEvent.newId()
        s.model.send("", attachments: [file], in: s.id, messageId: messageID)
        try await status(s, for: file)
        let first = try await chunk(s)
        let second = try await chunk(s)
        XCTAssertEqual([first.index, second.index], [0, 1])
        XCTAssertEqual(Data(base64Encoded: first.data), prefix)
        await s.transport.emit(.state(.offline))
        let stopped = await s.harness.settled { s.model.state == .offline && s.model.transfers.progress[file.id] == nil }
        XCTAssertTrue(stopped)
        let early = await s.transport.messages
        XCTAssertTrue(early.isEmpty)

        await s.transport.emit(.state(.ready))
        await s.transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: capabilities)))
        try await status(s, for: file, have: ChunkRanges([0..<1]))
        let resumed = try await chunk(s)
        XCTAssertEqual(resumed.index, 1)
        XCTAssertEqual(resumed.count, 2)
        XCTAssertEqual(resumed.attachmentId, file.id)
        XCTAssertEqual(Data(base64Encoded: resumed.data), tail)
        let ack = UploadAck(attachmentId: file.id, index: 1, done: true)
        await s.transport.emit(.event(.uploadAck(ack)))
        let message = try await s.nextMessage()
        XCTAssertEqual(message.messageId, messageID)
        XCTAssertEqual(message.attachments, [file.wire])
        XCTAssertEqual(s.row(messageID)?.attachments?.first?.uploaded, true)
        let indices = await s.transport.all.compactMap { event -> Int? in
            if case .upload(let value) = event { return value.index }
            return nil
        }
        XCTAssertEqual(indices, [0, 1, 1])
    }

    func testTooLargeKeepsRefusalOnAttachmentAndSendsCaptionWithoutStoppingTheActiveTurn() async throws {
        let s = try await FlowSession([Attachment.capability])
        s.model.send("First request", in: s.id)
        let active = try await s.nextMessage()
        await s.transport.emit(.event(.runStarted(MessageRef(convId: s.id, messageId: active.messageId))))
        let started = await s.harness.settled { s.model.typing.contains(s.id) && s.model.hostWorking(s.id) }
        XCTAssertTrue(started)
        let typingTimer = try XCTUnwrap(s.model.typingTimers[s.id])

        let file = try stage(Data([1, 2]))
        defer { AttachmentFiles.remove(file) }
        let id = WireEvent.newId()
        s.model.send("Caption", attachments: [file], in: s.id, messageId: id)
        let upload = try await chunk(s)
        XCTAssertEqual(upload.attachmentId, file.id)
        let error = ErrorInfo(code: "too_large", message: "Over host limit", convId: s.id, attachmentId: file.id)
        await s.transport.emit(.event(.error(error)))
        let message = try await s.nextMessage()
        XCTAssertEqual(message.messageId, id)
        XCTAssertEqual(message.text, "Caption")
        XCTAssertNil(message.attachments)
        XCTAssertEqual(s.row(id)?.attachments?.first?.failure, "Over host limit")
        XCTAssertTrue(s.model.typing.contains(s.id))
        XCTAssertTrue(s.model.hostWorking(s.id))
        XCTAssertTrue(s.model.awaitingReply.contains(s.id))
        XCTAssertEqual(s.model.typingTimers[s.id], typingTimer)
        XCTAssertFalse(s.model.conversations[s.id]?.transcript.contains { $0.kind == .error } ?? true)
    }

    func testHashMismatchRestartsFromZeroOnceThenShowsSecondRefusal() async throws {
        let s = try await FlowSession(capabilities)
        let file = try stage(Data(repeating: 0x43, count: Attachment.chunkBytes + 1))
        defer { AttachmentFiles.remove(file) }
        let id = WireEvent.newId()
        s.model.send("", attachments: [file], in: s.id, messageId: id)
        try await status(s, for: file, have: ChunkRanges([0..<1]))
        let initial = try await chunk(s)
        XCTAssertEqual(initial.index, 1)
        let first = ErrorInfo(code: "hash_mismatch", message: "Retry", attachmentId: file.id)
        await s.transport.emit(.event(.error(first)))
        let restart = try await chunk(s)
        let last = try await chunk(s)
        XCTAssertEqual([restart.index, last.index], [0, 1])
        let second = ErrorInfo(code: "hash_mismatch", message: "Still damaged", attachmentId: file.id)
        await s.transport.emit(.event(.error(second)))
        let refused = await s.harness.settled { s.row(id)?.attachments?.first?.failure == "Still damaged" }
        XCTAssertTrue(refused)
        let sent = await s.transport.messages
        XCTAssertTrue(sent.isEmpty)
    }

    func testAgentVideoBecomesReadableOnlyAfterTheCompleteDownload() async throws {
        let s = try await FlowSession([Attachment.capability])
        let head = Data(repeating: 0x44, count: Attachment.chunkBytes)
        let tail = Data([0x45, 0x46])
        let bytes = head + tail
        let wire = Attachment(id: WireEvent.newId(), name: "agent-video.mp4", mime: "video/mp4", size: bytes.count)
        let reply = Reply(convId: s.id, messageId: WireEvent.newId(), text: "Result", ts: 2, attachments: [wire])
        await s.transport.emit(.event(.reply(reply)))
        let arrived = await s.harness.settled { s.row(reply.messageId)?.attachments?.first != nil }
        XCTAssertTrue(arrived)
        let file = try XCTUnwrap(s.row(reply.messageId)?.attachments?.first)
        defer { AttachmentFiles.remove(file) }
        s.model.fetch(file)
        for (index, data) in [head, tail].enumerated() {
            let request: Download = try await s.next("download chunk") {
                if case .download(let value) = $0 { value } else { nil }
            }
            XCTAssertEqual(request, Download(attachmentId: wire.id, index: index))
            XCTAssertNil(AttachmentFiles.local(file))
            let chunk = Chunk(attachmentId: wire.id, index: index, count: 2, data: data.base64EncodedString())
            await s.transport.emit(.event(.chunk(chunk)))
        }
        let finished = await s.harness.settled { AttachmentFiles.local(file) != nil }
        XCTAssertTrue(finished)
        let url = try XCTUnwrap(AttachmentFiles.local(file))
        XCTAssertTrue(file.isVideo)
        XCTAssertFalse(file.isImage)
        XCTAssertEqual(url.lastPathComponent, "agent-video.mp4")
        XCTAssertEqual(try Data(contentsOf: url), bytes)
        XCTAssertNil(s.model.transfers.failures[file.id])
    }
}
