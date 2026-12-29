import Foundation
import SwiftUI
import Testing
import YorozuWire

@MainActor
@Suite struct ChatSourceTests {
    private func chat(_ id: String, at ts: Int64 = 1, unread: Bool = false, failed: Bool = false, pinnedAt: Int64? = nil,
        section: String? = nil, archived: Bool? = nil, device: String? = nil) -> Conversation {
        let reply = ChatItem(id: "\(id)-reply", kind: .agent, text: "Reply", ts: ts)
        var chat = Conversation(id: id, createdAt: ts, updatedAt: ts, items: [reply], section: section, originDeviceId: device)
        if failed { chat.items.append(ChatItem(id: "error:\(id)", kind: .error, text: "Failed", ts: ts + 1)) }
        chat.read = unread ? nil : ReadCursor(convId: id, messageId: reply.id, ts: ts, unread: false)
        chat.pinnedAt = pinnedAt
        chat.archived = archived
        return chat
    }

    private var chats: [Conversation] {
        [
            chat("new", at: 9, unread: true, section: "Work"),
            chat("failed", at: 8, failed: true),
            chat("read", at: 7, section: "Work"),
            chat("pin-old", at: 6, unread: true, pinnedAt: 1, section: "Work"),
            chat("pin-new", at: 5, unread: true, pinnedAt: 2, section: "Work"),
            chat("gone", at: 4, unread: true, section: "Work", archived: true),
        ]
    }

    private func ids(_ source: ChatSource) -> [String] { chats.filter(source.includes).map(\.id) }

    private func devices(_ ids: String...) throws -> [DeviceInfo] {
        let rows = ids.map { #"{"id":"\#($0)","name":"\#($0)","pairedAt":1,"push":false,"current":false}"# }
        return try JSONDecoder().decode([DeviceInfo].self, from: Data("[\(rows.joined(separator: ","))]".utf8))
    }

    @Test func eachSourceListsItsChats() {
        #expect(ids(.all) == ["new", "failed", "read", "pin-old", "pin-new"])
        #expect(ids(.unread) == ["new", "failed", "pin-old", "pin-new"])
        #expect(ids(.section("Work")) == ["new", "read", "pin-old", "pin-new"])
        #expect(ids(.section("Home")).isEmpty)
        #expect(ids(.archived) == ["gone"])
    }

    @Test(arguments: [ChatSource.all, .unread, .section("Work")])
    func pinnedChatsComeFirstInEverySource(_ source: ChatSource) {
        let (pinned, rest) = chats.filter(source.includes).pinnedApart
        #expect(pinned.map(\.id) == ["pin-new", "pin-old"])
        #expect(rest.map(\.id) == ids(source).filter { !$0.hasPrefix("pin") })
    }

    @Test func deviceFilterNeedsTwoPairedDevices() throws {
        var filter = DeviceFilter()
        filter.set("phone", true)
        let one = try devices("phone"), two = try devices("phone", "mac")
        #expect(!DeviceFilter.available(for: []))
        #expect(!DeviceFilter.available(for: one))
        #expect(DeviceFilter.available(for: two))
        #expect(filter.mode(for: one) == .all)
        #expect(filter.mode(for: two) == .only(["phone"]))
        #expect(filter.mode(for: try devices("mac", "tablet")) == .all)
        filter.set("mac", true)
        #expect(filter.mode(for: two) == .only(["phone", "mac"]))
        filter.set("mac", false)
        filter.set("phone", false)
        #expect(filter.mode(for: two) == .all)
    }

    @Test(arguments: [ChatSource.all, .unread, .section("Work: a\nb"), .automations, .downloads, .archived])
    func sourceSurvivesRelaunch(_ source: ChatSource) throws {
        let defaults = try #require(UserDefaults(suiteName: "YorozuTests-\(UUID().uuidString)"))
        AppStorage(wrappedValue: ChatSource.all, ChatSource.key, store: defaults).wrappedValue = source
        #expect(AppStorage(wrappedValue: ChatSource.all, ChatSource.key, store: defaults).wrappedValue == source)
    }

    @Test func deviceFilterSurvivesRelaunch() throws {
        let defaults = try #require(UserDefaults(suiteName: "YorozuTests-\(UUID().uuidString)"))
        var filter = DeviceFilter()
        filter.set("phone", true)
        filter.set("mac", true)
        AppStorage(wrappedValue: "", DeviceFilter.key, store: defaults).wrappedValue = filter.rawValue
        #expect(DeviceFilter(rawValue: AppStorage(wrappedValue: "", DeviceFilter.key, store: defaults).wrappedValue) == filter)
    }

    @Test func missingSectionFallsBackToAllChats() {
        #expect(ChatSource.section("Work").resolved(in: ["Work"]) == .section("Work"))
        #expect(ChatSource.section("Work").resolved(in: []) == .all)
        #expect(ChatSource.unread.resolved(in: []) == .unread)
    }

    @Test func renamingAndDeletingASectionPatchesItsChats() async throws {
        let s = try await FlowSession(["thread-sections"])
        await s.transport.emit(.event(.convUpdate(ConvUpdate(convId: s.id, section: "Work"))))
        try #require(await s.harness.settled { s.model.sections == ["Work"] })
        #expect(s.model.renameSection("Work", to: "  ") == nil)
        #expect(s.model.renameSection("Work", to: String(repeating: "a", count: 65)) == nil)
        #expect(s.model.renameSection("Work", to: " Office ") == "Office")
        let rename: ConvPatch = try await s.next("rename") { if case .convPatch(let patch) = $0 { patch } else { nil } }
        #expect(rename == ConvPatch(convId: s.id, section: "Office"))
        try #require(await s.harness.settled { s.model.sections == ["Office"] })
        s.model.deleteSection("Office")
        let clear: ConvPatch = try await s.next("clear") { if case .convPatch(let patch) = $0 { patch } else { nil } }
        #expect(clear == ConvPatch(convId: s.id, section: .some(nil)))
        try #require(await s.harness.settled { s.model.sections.isEmpty })
        #expect(s.model.conversations[s.id] != nil)
    }
}
