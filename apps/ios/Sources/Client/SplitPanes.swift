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
    func newConversation(attaching entry: DownloadEntry) throws -> String {
        let file = try AttachmentStaging.stage(file: entry.url, limit: mediaMaxBytes)
        let convId = newConversationId()
        attachmentDrafts[convId] = [file]
        return convId
    }

    func takeAttachments(for convId: String) -> [ChatAttachment] {
        attachmentDrafts.removeValue(forKey: convId) ?? []
    }

    func keepAttachments(_ files: [ChatAttachment], for convId: String, inDemo: Bool) {
        guard !files.isEmpty else { return }
        guard paired, isDemo == inDemo, deleted != convId else { return files.forEach(AttachmentFiles.remove) }
        attachmentDrafts[convId] = files
    }

    func dropUnlistedAttachments(for convId: String) {
        guard conversations[convId] == nil else { return }
        takeAttachments(for: convId).forEach(AttachmentFiles.remove)
    }
}
#endif
