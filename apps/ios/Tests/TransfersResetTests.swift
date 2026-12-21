import Foundation
import XCTest
import YorozuWire

@MainActor
final class TransfersResetTests: XCTestCase {
    private var requested: [Download] = []

    private func attachment() -> ChatAttachment {
        ChatAttachment(id: WireEvent.newId(), name: "report.pdf", mime: "application/pdf", size: 3)
    }

    private func transfers(delivering: Bool) -> Transfers {
        let transfers = Transfers()
        transfers.send = { [weak self] event in
            if case .download(let request) = event { self?.requested.append(request) }
            return delivering
        }
        return transfers
    }

    private func settled(_ condition: () -> Bool) async -> Bool {
        for _ in 0..<100 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
        return condition()
    }

    func testReconnectResumesAQueuedDownload() async {
        let transfers = transfers(delivering: false)
        let file = attachment()
        defer { AttachmentFiles.remove(file) }
        transfers.fetch(file)
        let tried = await settled { requested.count == 1 }
        XCTAssertTrue(tried)
        transfers.resumeDownloads()
        let resumed = await settled { requested.count == 2 }
        XCTAssertTrue(resumed)
        XCTAssertEqual(requested.last?.attachmentId, file.id)
    }

    func testPairingResetDropsQueuedDownloadsAndProgress() async {
        let transfers = transfers(delivering: false)
        let file = attachment()
        defer { AttachmentFiles.remove(file) }
        transfers.fetch(file)
        let tried = await settled { requested.count == 1 }
        XCTAssertTrue(tried)
        transfers.pairingReset()
        XCTAssertTrue(transfers.progress.isEmpty)
        XCTAssertTrue(transfers.failures.isEmpty)
        transfers.resumeDownloads()
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(requested.count, 1)
    }

    func testSuspendedDownloadLeavesStateAloneAfterPairingReset() async {
        let transfers = transfers(delivering: true)
        let old = attachment()
        let fresh = attachment()
        defer { AttachmentFiles.remove(old); AttachmentFiles.remove(fresh) }
        transfers.fetch(old)
        let waiting = await settled { requested.count == 1 }
        XCTAssertTrue(waiting)
        transfers.pairingReset()
        AttachmentFiles.remove(old)
        transfers.fetch(fresh)
        let started = await settled { requested.contains { $0.attachmentId == fresh.id } }
        XCTAssertTrue(started)
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(transfers.progress[old.id])
        XCTAssertNil(transfers.failures[old.id])
        XCTAssertEqual(transfers.progress[fresh.id], 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: AttachmentFiles.sidecar(Transfers.downloadLedger, of: old).path))
        XCTAssertEqual(requested.filter { $0.attachmentId == old.id }.count, 1)
    }

    private var uploaded: [Upload] = []

    private func uploading() throws -> (Transfers, ChatAttachment) {
        let file = try AttachmentStaging.stage(data: Data("abc".utf8), name: "report.pdf", mime: "application/pdf", limit: 1024)
        let transfers = Transfers()
        transfers.resumable = true
        transfers.send = { [weak self, weak transfers] event in
            switch event {
            case .uploadStatus(let status):
                transfers?.receive(.uploadState(UploadState(attachmentId: status.attachmentId, done: false)))
            case .upload(let upload): self?.uploaded.append(upload)
            default: break
            }
            return true
        }
        return (transfers, file)
    }

    private func ledgerExists(_ file: ChatAttachment) -> Bool {
        FileManager.default.fileExists(atPath: AttachmentFiles.sidecar(Transfers.uploadLedger, of: file).path)
    }

    func testPairingResetDuringUploadLeavesNoLedgerAfterWipe() async throws {
        let (transfers, file) = try uploading()
        defer { AttachmentFiles.remove(file) }
        let task = Task { await transfers.upload(file) }
        let sending = await settled { !uploaded.isEmpty }
        XCTAssertTrue(sending)
        transfers.pairingReset()
        AttachmentFiles.remove(file)
        guard case .interrupted = await task.value else { return XCTFail("expected interrupted") }
        XCTAssertFalse(ledgerExists(file))
    }

    func testSessionLostDuringUploadPersistsLedger() async throws {
        let (transfers, file) = try uploading()
        defer { AttachmentFiles.remove(file) }
        let task = Task { await transfers.upload(file) }
        let sending = await settled { !uploaded.isEmpty }
        XCTAssertTrue(sending)
        AttachmentFiles.discard(Transfers.uploadLedger, of: file)
        transfers.sessionLost()
        guard case .interrupted = await task.value else { return XCTFail("expected interrupted") }
        XCTAssertTrue(ledgerExists(file))
    }
}
