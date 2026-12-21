import Foundation
import YorozuWire

enum ConversationRowAction: Equatable, Hashable {
    case archive, unarchive, delete
}

enum ConversationActions {
    static func trailingSwipe(archived: Bool) -> [ConversationRowAction] {
        archived ? [.delete, .unarchive] : [.archive]
    }

    static func menu(archived: Bool) -> [ConversationRowAction] {
        archived ? [.unarchive, .delete] : [.archive]
    }

    static func selectionAfterConfirmedDelete(selection: String?, deletedId: String, succeeded: Bool) -> String? {
        if succeeded, selection == deletedId { return nil }
        return selection
    }
}

enum ThreadViewMode: Equatable {
    case all, sections, devices, only(Set<String>)

    func includes(_ id: String?) -> Bool {
        guard case .only(let selected) = self else { return true }
        return id.map(selected.contains) == true
    }

    mutating func toggle(_ id: String) {
        var ids = Set<String>()
        if case .only(let selected) = self { ids = selected }
        if !ids.insert(id).inserted { ids.remove(id) }
        self = ids.isEmpty ? .all : .only(ids)
    }

    struct Group<Row>: Identifiable {
        let id: String?
        let title: String?
        let rows: [Row]
    }

    func threads(_ rows: [Conversation], devices: [DeviceInfo]) -> [Group<Conversation>] {
        groups(rows, devices: devices, key: { self == .sections ? $0.section : $0.originDeviceId }, name: { $0.originDeviceName })
    }

    func messages(_ rows: [ChatItem], devices: [DeviceInfo]) -> [Group<ChatItem>] {
        groups(rows, devices: devices, key: { $0.senderDeviceId }, name: { $0.senderDeviceName })
    }

    private func groups<Row>(_ rows: [Row], devices: [DeviceInfo], key: (Row) -> String?, name: (Row) -> String?) -> [Group<Row>] {
        guard self == .devices || self == .sections else {
            return [Group(id: nil, title: nil, rows: rows.filter { includes(key($0)) })]
        }
        let grouped = Dictionary(grouping: rows, by: key)
        return grouped.map { id, members in
            let title = id.map { id in
                self == .sections ? id : devices.label(id, fallback: members.compactMap(name).first)
            } ?? "Other / Unattributed"
            return Group(id: id, title: title, rows: members)
        }.sorted { a, b in
            if a.id == nil || b.id == nil { return b.id == nil && a.id != nil }
            return (a.title ?? "", a.id ?? "") < (b.title ?? "", b.id ?? "")
        }
    }
}

extension Array where Element == DeviceInfo {
    func label(_ id: String, fallback: String? = nil) -> String {
        first { $0.id == id }?.name ?? fallback ?? String(id.prefix(8))
    }

    func badge(for item: ChatItem) -> String? {
        guard count > 1, item.kind == .user, let id = item.senderDeviceId else { return nil }
        return label(id, fallback: item.senderDeviceName)
    }
}
