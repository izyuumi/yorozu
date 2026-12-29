import CryptoKit
import Foundation
import Observation
import UniformTypeIdentifiers

struct DownloadEntry: Identifiable, Equatable {
    enum Sender: Equatable { case agent, user }
    enum Kind: String, CaseIterable, Identifiable {
        case images, documents, other
        var id: String { rawValue }
    }

    let attachment: ChatAttachment
    let downloadedAt: Date
    let convId: String
    let title: String
    let messageId: String
    let sender: Sender
    let url: URL
    let exists: Bool
    let savedAs: String?

    var id: String { attachment.id }
    var name: String { attachment.name }
    var kind: Kind { Self.kind(of: attachment.mime) }

    static func kind(of mime: String) -> Kind {
        let type = mime.trimmingCharacters(in: .whitespaces).lowercased()
        if type.hasPrefix("image/") { return .images }
        if let uttype = UTType(mimeType: type), uttype.conforms(to: .text) || uttype.conforms(to: .pdf)
            || uttype.conforms(to: .spreadsheet) || uttype.conforms(to: .presentation) || uttype.conforms(to: .rtf) {
            return .documents
        }
        let office = ["msword", "officedocument", "opendocument", "ms-excel", "ms-powerpoint", "application/json", "application/xml"]
        return office.contains { type.contains($0) } ? .documents : .other
    }
}

struct DownloadsFilter: Equatable {
    var query = ""
    var kind: DownloadEntry.Kind?
    var convId: String?
    var includeMine = false

    func inScope(_ entry: DownloadEntry) -> Bool { includeMine || entry.sender == .agent }

    func available(in entries: [DownloadEntry]) -> DownloadsFilter {
        guard let convId, !entries.contains(where: { inScope($0) && $0.convId == convId }) else { return self }
        var valid = self
        valid.convId = nil
        return valid
    }

    func apply(_ entries: [DownloadEntry]) -> [DownloadEntry] {
        let words = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return entries.filter { entry in
            inScope(entry)
                && (kind.map { entry.kind == $0 } ?? true)
                && (convId.map { entry.convId == $0 } ?? true)
                && (words.isEmpty || entry.name.localizedStandardContains(words) || entry.title.localizedStandardContains(words))
        }
    }

    struct Thread: Identifiable, Equatable {
        let id: String
        let title: String
    }

    static func threads(_ entries: [DownloadEntry]) -> [Thread] {
        var seen = Set<String>()
        return entries.compactMap { entry in seen.insert(entry.convId).inserted ? Thread(id: entry.convId, title: entry.title) : nil }
    }
}

struct DownloadsRecord: Codable, Equatable {
    var pairing: String?
    var hidden: Set<String> = []
    var downloadedAt: [String: Int64] = [:]
    var savedAs: [String: String] = [:]
}

enum DownloadsIndex {
    static func entries(conversations: some Sequence<Conversation>, record: DownloadsRecord,
        locate: (ChatAttachment) -> URL?, fallback: (ChatAttachment) -> URL) -> [DownloadEntry] {
        var seen = Set<String>()
        var entries: [DownloadEntry] = []
        for conversation in conversations {
            for item in conversation.items where item.kind == .agent || item.kind == .user {
                for attachment in item.attachments ?? [] where attachment.failure == nil && !record.hidden.contains(attachment.id) {
                    guard !seen.contains(attachment.id) else { continue }
                    let local = locate(attachment)
                    let stamp = record.downloadedAt[attachment.id].map { Date(timeIntervalSince1970: TimeInterval($0) / 1000) }
                    guard let at = stamp ?? local.flatMap(modified) else { continue }
                    seen.insert(attachment.id)
                    entries.append(DownloadEntry(attachment: attachment, downloadedAt: at, convId: conversation.id,
                        title: conversation.displayTitle, messageId: item.id, sender: item.kind == .user ? .user : .agent,
                        url: local ?? fallback(attachment), exists: local != nil, savedAs: record.savedAs[attachment.id]))
                }
            }
        }
        return entries.sorted { ($0.downloadedAt, $1.id) > ($1.downloadedAt, $0.id) }
    }

    static func modified(_ url: URL) -> Date? {
        (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
    }
}

@MainActor @Observable
final class DownloadsLedger {
    private(set) var record = DownloadsRecord()
    private(set) var failure: String?
    @ObservationIgnored private let file: URL?
    @ObservationIgnored private var unreadable = false
    @ObservationIgnored var persists = true {
        didSet {
            guard persists, !oldValue else { return }
            record = DownloadsRecord()
            load()
        }
    }

    init(file: URL?) {
        self.file = file
        load()
    }

    @discardableResult
    func reload() -> Bool {
        guard unreadable else { return false }
        load()
        return !unreadable
    }

    private func load() {
        guard let file else { return }
        do {
            record = try JSONDecoder().decode(DownloadsRecord.self, from: Data(contentsOf: file))
            unreadable = false
            failure = nil
        } catch CocoaError.fileReadNoSuchFile {
            unreadable = false
            failure = nil
        } catch {
            unreadable = true
            failure = String(localized: "Couldn’t read the downloads list.")
        }
    }

    func bind(to pairing: String?) {
        guard !unreadable, record.pairing != pairing else { return }
        record = DownloadsRecord(pairing: pairing)
        if pairing != nil { save() }
    }

    func adopt(_ entries: [DownloadEntry]) {
        let found = entries.filter { $0.exists && record.downloadedAt[$0.id] == nil }
        guard !found.isEmpty else { return }
        for entry in found {
            record.downloadedAt[entry.id] = Int64(entry.downloadedAt.timeIntervalSince1970 * 1000)
        }
        save()
    }

    func recordDownload(_ id: String, at date: Date = Date()) {
        record.downloadedAt[id] = Int64(date.timeIntervalSince1970 * 1000)
        record.hidden.remove(id)
        save()
    }

    func recordSave(_ id: String, to url: URL) {
        record.savedAs[id] = url.path
        save()
    }

    func hide(_ ids: some Sequence<String>) {
        record.hidden.formUnion(ids)
        save()
    }

    func removeAll() {
        record = DownloadsRecord()
        guard let file else { return }
        do {
            try FileManager.default.removeItem(at: file)
        } catch CocoaError.fileNoSuchFile {
        } catch {
            failure = String(localized: "Couldn’t update the downloads list.")
            return
        }
        unreadable = false
        failure = nil
    }

    private func save() {
        guard persists, let file else { return }
        guard !unreadable else { return }
        do {
            var options: Data.WritingOptions = [.atomic]
            #if os(iOS)
            let attributes: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.complete]
            options.insert(.completeFileProtection)
            #else
            let attributes: [FileAttributeKey: Any] = [:]
            #endif
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true,
                attributes: attributes)
            try JSONEncoder().encode(record).write(to: file, options: options)
            failure = nil
        } catch {
            failure = String(localized: "Couldn’t update the downloads list.")
        }
    }
}

extension Pairing {
    var downloadsKey: String {
        SHA256.hash(data: identity.signingPublicKey + Data(pairing.macPubkey.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

extension AppModel {
    var downloadEntries: [DownloadEntry] {
        DownloadsIndex.entries(conversations: conversations.values, record: downloads.record,
            locate: AttachmentFiles.local, fallback: AttachmentFiles.url)
    }
}

enum AttachmentDragItem {
    static func provider(for url: URL?, name: String) -> NSItemProvider? {
        guard let url, url.isFileURL, (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true,
              let provider = NSItemProvider(contentsOf: url) else { return nil }
        #if os(macOS)
        provider.registerDataRepresentation(forTypeIdentifier: UTType.fileURL.identifier, visibility: .all) { completion in
            completion(url.dataRepresentation, nil)
            return nil
        }
        #endif
        provider.suggestedName = name
        return provider
    }
}
