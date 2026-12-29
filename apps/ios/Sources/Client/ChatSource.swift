import Foundation
import YorozuWire

enum ChatSource: Hashable, RawRepresentable {
    case all, unread, automations, downloads, archived
    case section(String)

    static let key = "ChatSource"
    private static let sectionPrefix = "section:"

    init?(rawValue: String) {
        switch rawValue {
        case "all": self = .all
        case "unread": self = .unread
        case "automations": self = .automations
        case "downloads": self = .downloads
        case "archived": self = .archived
        default:
            guard rawValue.hasPrefix(Self.sectionPrefix) else { return nil }
            self = .section(String(rawValue.dropFirst(Self.sectionPrefix.count)))
        }
    }

    var rawValue: String {
        switch self {
        case .all: "all"
        case .unread: "unread"
        case .section(let name): Self.sectionPrefix + name
        case .automations: "automations"
        case .downloads: "downloads"
        case .archived: "archived"
        }
    }

    var isPage: Bool { self == .automations || self == .downloads }

    func resolved(in sections: [String]) -> Self {
        if case .section(let name) = self, !sections.contains(name) { return .all }
        return self
    }

    func includes(_ conversation: Conversation) -> Bool {
        let archived = conversation.archived == true
        return switch self {
        case .all, .automations, .downloads: !archived
        case .unread: !archived && (conversation.unreadCount > 0 || conversation.needsAttention)
        case .section(let name): !archived && conversation.section == name
        case .archived: archived
        }
    }
}

struct ChatScope {
    let source: ChatSource
    let devices: ThreadViewMode
    var kept: String?
    var selection: String?

    func includes(_ conversation: Conversation) -> Bool {
        (source.includes(conversation) || keeps(conversation)) && devices.includes(conversation.originDeviceId)
    }

    static func kept(_ kept: String?, after selection: String?) -> String? { kept == selection ? kept : nil }

    private func keeps(_ conversation: Conversation) -> Bool {
        source == .unread && kept == conversation.id && selection == conversation.id && conversation.archived != true
    }
}

struct DeviceFilter: RawRepresentable, Equatable {
    static let key = "ChatDeviceFilter"

    private var ids: Set<String>

    init(rawValue: String = "") { ids = Set(rawValue.split(separator: "\n").map(String.init)) }

    var rawValue: String { ids.sorted().joined(separator: "\n") }

    static func available(for devices: [DeviceInfo]) -> Bool { devices.count > 1 }

    func mode(for devices: [DeviceInfo]) -> ThreadViewMode {
        let paired = ids.intersection(devices.map(\.id))
        return Self.available(for: devices) && !paired.isEmpty ? .only(paired) : .all
    }

    func contains(_ id: String) -> Bool { ids.contains(id) }

    mutating func set(_ id: String, _ on: Bool) {
        if on { ids.insert(id) } else { ids.remove(id) }
    }
}

extension [Conversation] {
    var pinnedApart: (pinned: [Conversation], rest: [Conversation]) {
        (filter { $0.pinnedAt != nil }.sorted { ($0.pinnedAt ?? 0) > ($1.pinnedAt ?? 0) }, filter { $0.pinnedAt == nil })
    }
}
