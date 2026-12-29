import Foundation
import Testing
import UniformTypeIdentifiers

@MainActor @Suite struct DownloadsTests {
    private let root: URL

    init() throws {
        root = FileManager.default.temporaryDirectory.appending(path: "DownloadsTests-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    private func url(_ attachment: ChatAttachment) -> URL {
        root.appending(path: attachment.id, directoryHint: .isDirectory).appending(path: attachment.name)
    }

    private func locate(_ attachment: ChatAttachment) -> URL? {
        let file = url(attachment)
        return FileManager.default.fileExists(atPath: file.path) ? file : nil
    }

    @discardableResult
    private func store(_ attachment: ChatAttachment, modified: Date) throws -> URL {
        let file = url(attachment)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("contents".utf8).write(to: file)
        try FileManager.default.setAttributes([.modificationDate: modified], ofItemAtPath: file.path)
        return file
    }

    private func entries(_ conversations: [Conversation], _ record: DownloadsRecord = DownloadsRecord()) -> [DownloadEntry] {
        DownloadsIndex.entries(conversations: conversations, record: record, locate: locate, fallback: url)
    }

    private static let report = ChatAttachment(id: "a-report", name: "report.pdf", mime: "application/pdf", size: 8)
    private static let photo = ChatAttachment(id: "a-photo", name: "beach.png", mime: "image/png", size: 8)
    private static let remote = ChatAttachment(id: "a-remote", name: "later.zip", mime: "application/zip", size: 8)
    private static let mine = ChatAttachment(id: "u-mine", name: "notes.txt", mime: "text/plain", size: 8)
    private static let refused = ChatAttachment(id: "a-refused", name: "big.bin", mime: "application/octet-stream", size: 8,
        failure: "Too large")

    private var conversations: [Conversation] {
        [
            Conversation(id: "c-work", createdAt: 0, updatedAt: 0, items: [
                ChatItem(id: "m-user", kind: .user, text: "Here", ts: 1, attachments: [Self.mine]),
                ChatItem(id: "m-agent", kind: .agent, text: "Done", ts: 2, attachments: [Self.report, Self.remote, Self.refused]),
            ], title: "Quarterly"),
            Conversation(id: "c-trip", createdAt: 0, updatedAt: 0, items: [
                ChatItem(id: "m-photo", kind: .agent, text: "", ts: 3, attachments: [Self.photo]),
            ], title: "Holiday"),
        ]
    }

    @Test func derivesEntriesFromConversationsAndFilesNewestFirst() throws {
        try store(Self.report, modified: Date(timeIntervalSince1970: 1_000))
        try store(Self.mine, modified: Date(timeIntervalSince1970: 500))
        try store(Self.photo, modified: Date(timeIntervalSince1970: 100))
        var record = DownloadsRecord()
        record.downloadedAt[Self.photo.id] = 2_000_000

        let found = entries(conversations, record)
        #expect(found.map(\.id) == [Self.photo.id, Self.report.id, Self.mine.id])
        #expect(found[0].downloadedAt == Date(timeIntervalSince1970: 2_000))
        #expect(found[1].downloadedAt == Date(timeIntervalSince1970: 1_000))
        #expect(found[1].convId == "c-work")
        #expect(found[1].title == "Quarterly")
        #expect(found[1].messageId == "m-agent")
        #expect(found[1].sender == .agent)
        #expect(found[1].exists)
        #expect(found[1].url == url(Self.report))
        #expect(found[2].sender == .user)
    }

    @Test func recordedDownloadWithoutAFileIsMissing() throws {
        let stored = try store(Self.report, modified: Date(timeIntervalSince1970: 1_000))
        var record = DownloadsRecord()
        record.downloadedAt[Self.report.id] = 3_000_000
        #expect(entries(conversations, record).first { $0.id == Self.report.id }?.exists == true)

        try FileManager.default.removeItem(at: stored)
        let missing = try #require(entries(conversations, record).first { $0.id == Self.report.id })
        #expect(!missing.exists)
        #expect(missing.downloadedAt == Date(timeIntervalSince1970: 3_000))
        #expect(missing.url == url(Self.report))
        #expect(!entries(conversations).contains { $0.id == Self.report.id })
    }

    @Test func aDemoLeavesTheSavedListAlone() throws {
        let ledger = DownloadsLedger(file: root.appending(path: "downloads.json"))
        ledger.hide(["live"])
        ledger.persists = false
        ledger.hide(["demo"])
        #expect(ledger.record.hidden == ["live", "demo"])
        #expect(DownloadsLedger(file: root.appending(path: "downloads.json")).record.hidden == ["live"])
        ledger.persists = true
        #expect(ledger.record.hidden == ["live"])
    }

    @Test func filtersBySearchTypeThreadAndScope() throws {
        try store(Self.report, modified: Date(timeIntervalSince1970: 300))
        try store(Self.photo, modified: Date(timeIntervalSince1970: 200))
        try store(Self.mine, modified: Date(timeIntervalSince1970: 400))
        let all = entries(conversations)

        #expect(DownloadsFilter().apply(all).map(\.id) == [Self.report.id, Self.photo.id])
        #expect(DownloadsFilter(includeMine: true).apply(all).map(\.id) == [Self.mine.id, Self.report.id, Self.photo.id])
        #expect(DownloadsFilter(query: "BEACH").apply(all).map(\.id) == [Self.photo.id])
        #expect(DownloadsFilter(query: "quarter").apply(all).map(\.id) == [Self.report.id])
        #expect(DownloadsFilter(query: "quarter", includeMine: true).apply(all).map(\.id) == [Self.mine.id, Self.report.id])
        #expect(DownloadsFilter(kind: .images).apply(all).map(\.id) == [Self.photo.id])
        #expect(DownloadsFilter(kind: .documents).apply(all).map(\.id) == [Self.report.id])
        #expect(DownloadsFilter(kind: .documents, includeMine: true).apply(all).map(\.id) == [Self.mine.id, Self.report.id])
        #expect(DownloadsFilter(kind: .other).apply(all).isEmpty)
        #expect(DownloadsFilter(convId: "c-trip").apply(all).map(\.id) == [Self.photo.id])
        #expect(DownloadsFilter.threads(all).map(\.id) == ["c-work", "c-trip"])
    }

    @Test func conversationFilterResetsOnceItsConversationHasNoVisibleEntries() throws {
        try store(Self.photo, modified: Date(timeIntervalSince1970: 200))
        try store(Self.mine, modified: Date(timeIntervalSince1970: 400))
        let all = entries(conversations)
        let chosen = DownloadsFilter(convId: "c-work", includeMine: true)

        #expect(chosen.available(in: all) == chosen)
        #expect(DownloadsFilter(convId: "c-work").available(in: all).convId == nil)
        #expect(chosen.available(in: all.filter { $0.id != Self.mine.id }).convId == nil)
        #expect(DownloadsFilter(convId: "c-trip").available(in: all).convId == "c-trip")
    }

    @Test func kindsGroupImagesDocumentsAndOther() {
        #expect(DownloadEntry.kind(of: "image/heic") == .images)
        #expect(DownloadEntry.kind(of: "application/pdf") == .documents)
        #expect(DownloadEntry.kind(of: "text/csv") == .documents)
        #expect(DownloadEntry.kind(of: "application/vnd.openxmlformats-officedocument.wordprocessingml.document") == .documents)
        #expect(DownloadEntry.kind(of: "application/zip") == .other)
    }

    @Test func removingAndClearingHidesEntriesButKeepsTheFiles() throws {
        let reportFile = try store(Self.report, modified: Date(timeIntervalSince1970: 300))
        let photoFile = try store(Self.photo, modified: Date(timeIntervalSince1970: 200))
        let file = root.appending(path: "ledger/downloads.json")
        let ledger = DownloadsLedger(file: file)

        ledger.hide([Self.report.id])
        #expect(entries(conversations, ledger.record).map(\.id) == [Self.photo.id])
        #expect(FileManager.default.fileExists(atPath: reportFile.path))

        ledger.hide(entries(conversations, ledger.record).map(\.id))
        #expect(entries(conversations, ledger.record).isEmpty)
        #expect(FileManager.default.fileExists(atPath: photoFile.path))

        let reloaded = DownloadsLedger(file: file)
        #expect(reloaded.record.hidden == [Self.report.id, Self.photo.id])
        #expect(entries(conversations, reloaded.record).isEmpty)
    }

    @Test func aRedownloadStampsAndUnhidesTheEntry() throws {
        try store(Self.report, modified: Date(timeIntervalSince1970: 300))
        let file = root.appending(path: "ledger/downloads.json")
        let ledger = DownloadsLedger(file: file)
        ledger.hide([Self.report.id])
        ledger.recordDownload(Self.report.id, at: Date(timeIntervalSince1970: 5_000))
        ledger.recordSave(Self.report.id, to: URL(filePath: "/tmp/copy.pdf"))

        let reloaded = DownloadsLedger(file: file)
        let entry = try #require(entries(conversations, reloaded.record).first { $0.id == Self.report.id })
        #expect(entry.downloadedAt == Date(timeIntervalSince1970: 5_000))
        #expect(entry.savedAs == "/tmp/copy.pdf")

        reloaded.removeAll()
        #expect(!FileManager.default.fileExists(atPath: file.path))
        #expect(DownloadsLedger(file: file).record == DownloadsRecord())
    }

    @Test func aDiscoveredLegacyFileStaysListedAsMissingOnceDeleted() throws {
        let stored = try store(Self.report, modified: Date(timeIntervalSince1970: 1_000))
        let file = root.appending(path: "ledger/downloads.json")
        let ledger = DownloadsLedger(file: file)
        ledger.adopt(entries(conversations, ledger.record))
        try FileManager.default.removeItem(at: stored)

        let reloaded = DownloadsLedger(file: file)
        let missing = try #require(entries(conversations, reloaded.record).first { $0.id == Self.report.id })
        #expect(!missing.exists)
        #expect(missing.downloadedAt == Date(timeIntervalSince1970: 1_000))
        #expect(reloaded.failure == nil)
    }

    @Test func anUnreadableLedgerIsReportedAndNeverOverwritten() throws {
        let file = root.appending(path: "ledger/downloads.json")
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let damaged = Data("{not json".utf8)
        try damaged.write(to: file)

        let ledger = DownloadsLedger(file: file)
        #expect(ledger.failure != nil)
        ledger.recordDownload(Self.report.id)
        ledger.hide([Self.photo.id])
        #expect(try Data(contentsOf: file) == damaged)

        let missing = DownloadsLedger(file: root.appending(path: "absent/downloads.json"))
        #expect(missing.failure == nil)
        #expect(missing.record == DownloadsRecord())

        let folder = root.appending(path: "folder/downloads.json", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let blocked = DownloadsLedger(file: folder)
        #expect(blocked.failure != nil)
        blocked.recordDownload(Self.report.id)
        var isFolder: ObjCBool = false
        #expect(FileManager.default.fileExists(atPath: folder.path, isDirectory: &isFolder) && isFolder.boolValue)

        ledger.removeAll()
        #expect(ledger.failure == nil)
        ledger.recordDownload(Self.report.id)
        #expect(DownloadsLedger(file: file).record.downloadedAt[Self.report.id] != nil)
    }

    @Test func anUnreadableLedgerIsReadAgainOnceItBecomesReadable() throws {
        let file = root.appending(path: "locked/downloads.json")
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{not json".utf8).write(to: file)
        let ledger = DownloadsLedger(file: file)
        #expect(ledger.failure != nil)
        #expect(!ledger.reload())

        let saved = DownloadsRecord(pairing: "paired", downloadedAt: [Self.report.id: 7])
        try JSONEncoder().encode(saved).write(to: file)
        #expect(ledger.reload())
        #expect(ledger.failure == nil)
        #expect(ledger.record == saved)
        ledger.bind(to: "paired")
        #expect(ledger.record == saved)
        #expect(!ledger.reload())
    }

    @Test func aLedgerFromAnotherPairingIsNeverShown() throws {
        let file = root.appending(path: "bound/downloads.json")
        let old = DownloadsLedger(file: file)
        old.bind(to: "old")
        old.recordDownload(Self.report.id, at: Date(timeIntervalSince1970: 5))
        old.hide([Self.photo.id])

        let folder = file.deletingLastPathComponent()
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
        old.removeAll()
        let replaced = DownloadsLedger(file: file)
        replaced.bind(to: "new")
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path)
        #expect(old.failure != nil && replaced.failure != nil)
        #expect(FileManager.default.fileExists(atPath: file.path))

        let same = DownloadsLedger(file: file)
        same.bind(to: "old")
        #expect(same.record.downloadedAt[Self.report.id] != nil)
        #expect(same.record.hidden == [Self.photo.id])

        let unpaired = DownloadsLedger(file: file)
        unpaired.bind(to: nil)
        #expect(unpaired.record == DownloadsRecord())

        let restarted = DownloadsLedger(file: file)
        restarted.bind(to: "new")
        #expect(restarted.record == DownloadsRecord(pairing: "new"))
        #expect(DownloadsLedger(file: file).record == DownloadsRecord(pairing: "new"))
    }

    @Test func aFailedWriteIsReported() throws {
        let file = root.appending(path: "taken/downloads.json")
        let ledger = DownloadsLedger(file: file)
        #expect(ledger.failure == nil)
        try FileManager.default.createDirectory(at: file.appending(path: "inside"), withIntermediateDirectories: true)
        ledger.recordDownload(Self.report.id)
        #expect(ledger.failure != nil)
    }

    @Test func dragProviderCarriesAnExistingFileOnly() throws {
        let stored = try store(Self.mine, modified: Date(timeIntervalSince1970: 1))
        let provider = try #require(AttachmentDragItem.provider(for: stored, name: Self.mine.name))
        #expect(provider.suggestedName == Self.mine.name)
        #expect(provider.registeredTypeIdentifiers.contains(UTType.plainText.identifier))
        #expect(provider.registeredTypeIdentifiers.contains(UTType.fileURL.identifier))

        #expect(AttachmentDragItem.provider(for: nil, name: "x") == nil)
        #expect(AttachmentDragItem.provider(for: url(Self.remote), name: Self.remote.name) == nil)
        #expect(AttachmentDragItem.provider(for: root, name: "folder") == nil)
    }
}
