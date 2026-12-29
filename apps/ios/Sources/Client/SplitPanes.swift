#if os(macOS)
import Foundation

struct SplitPanes: Equatable {
    enum List: Equatable { case chats, automations, downloads }
    enum Detail: Equatable { case chat(String), automation(String), download(String), empty }

    let source: ChatSource
    var chat: String?
    var item: String?

    var list: List {
        switch source {
        case .automations: .automations
        case .downloads: .downloads
        case .all, .unread, .section, .archived: .chats
        }
    }

    func chatSource(last: ChatSource) -> ChatSource { list == .chats ? source : last }

    var detail: Detail {
        switch list {
        case .chats: chat.map(Detail.chat) ?? .empty
        case .automations: item.map(Detail.automation) ?? .empty
        case .downloads: item.map(Detail.download) ?? .empty
        }
    }
}

extension AppModel {
    func newConversation(attaching entry: DownloadEntry, in window: UUID) throws -> String {
        let file = try AttachmentStaging.stage(file: entry.url, limit: mediaMaxBytes)
        let convId = newConversationId()
        attachmentDrafts[window, default: [:]][convId] = [file]
        return convId
    }

    func takeAttachments(for convId: String, in window: UUID) -> [ChatAttachment] {
        let files = attachmentDrafts[window]?.removeValue(forKey: convId) ?? []
        if attachmentDrafts[window]?.isEmpty == true { attachmentDrafts[window] = nil }
        return files
    }

    func keepAttachments(_ files: [ChatAttachment], for convId: String, in window: UUID, inDemo: Bool) {
        guard !files.isEmpty else { return }
        guard paired, isDemo == inDemo, deleted != convId else { return files.forEach(AttachmentFiles.remove) }
        attachmentDrafts[window, default: [:]][convId, default: []] += files
    }

    func dropUnlistedAttachments(for convId: String, in window: UUID) {
        guard conversations[convId] == nil else { return }
        takeAttachments(for: convId, in: window).forEach(AttachmentFiles.remove)
    }

    func keepsVoiceSend(startedInDemo: Bool, attachments: [ChatAttachment]) -> Bool {
        guard startedInDemo, !isDemo else { return true }
        attachments.forEach(AttachmentFiles.remove)
        return false
    }

    func dropAttachments(in window: UUID) {
        attachmentDrafts.removeValue(forKey: window)?.values.joined().forEach(AttachmentFiles.remove)
    }
}
#endif
