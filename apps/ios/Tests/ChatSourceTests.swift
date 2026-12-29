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

    @Test(arguments: [
        ChatScope(source: .section("Work"), devices: .all),
        ChatScope(source: .all, devices: .only(["phone"])),
        ChatScope(source: .archived, devices: .all),
        ChatScope(source: .unread, devices: .all, kept: "wanted", selection: "wanted"),
    ])
    func searchFindsAnOlderMatchBehindACapFullOfOtherChats(_ scope: ChatScope) {
        func matching(_ id: String, at ts: Int64, count: Int) -> [ChatItem] {
            (0..<count).map { ChatItem(id: "\(id)-\($0)", kind: .user, text: "tick", ts: ts + Int64($0)) }
        }
        var wanted = chat("wanted", section: "Work", device: "phone")
        wanted.items = matching("wanted", at: 1, count: 1)
        if scope.source == .archived { wanted.archived = true }
        let others = (0..<11).map { index in
            let id = "other-\(index)", ts = Int64(1_000 * (index + 1))
            return Conversation(id: id, createdAt: ts, updatedAt: ts, items: matching(id, at: ts, count: 20), section: "Home", originDeviceId: "mac")
        }
        let all = others + [wanted], search = ConversationSearch("tick")
        let unscoped = search.run(all)
        #expect(unscoped.truncated)
        #expect(!unscoped.groups.contains { $0.convId == "wanted" })

        let eligible = all.filter(scope.includes)
        let scoped = search.run(eligible)
        #expect(scoped.groups.map(\.convId) == ["wanted"])
        #expect(!scoped.truncated)
        #expect(ConversationSearch.revision(eligible) != ConversationSearch.revision(all))
    }

    @Test func aChatOpenedFromUnreadStaysListedOnlyThere() {
        let read = chat("read", section: "Work", device: "phone")
        #expect(ChatScope(source: .unread, devices: .all, kept: "read", selection: "read").includes(read))
        #expect(!ChatScope(source: .unread, devices: .all, selection: "read").includes(read))
        #expect(!ChatScope(source: .unread, devices: .only(["mac"]), kept: "read", selection: "read").includes(read))
        #expect(!ChatScope(source: .section("Home"), devices: .all, kept: "read", selection: "read").includes(read))
    }

    @Test func archivingAChatOpenedFromUnreadDropsItFromListAndSearch() {
        var opened = chat("opened")
        let scope = ChatScope(source: .unread, devices: .all, kept: "opened", selection: "opened")
        #expect(ConversationSearch("reply").run([opened].filter(scope.includes)).groups.map(\.convId) == ["opened"])
        opened.archived = true
        #expect(!scope.includes(opened))
        #expect(ConversationSearch("reply").run([opened].filter(scope.includes)).groups.isEmpty)
    }

    @Test(arguments: ["new-chat", "chat-from-notice", nil])
    func leavingAChatOpenedFromUnreadDropsIt(_ selection: String?) {
        let opened = chat("opened"), other = chat("chat-from-notice")
        let scope = ChatScope(source: .unread, devices: .all, kept: "opened", selection: selection)
        #expect(![opened, other].contains(where: scope.includes))
    }

    @Test func reopeningAChatFromOutsideTheListDoesNotKeepItAgain() {
        let opened = chat("opened")
        var kept: String? = "opened"
        func listed(_ selection: String) -> Bool {
            kept = ChatScope.kept(kept, after: selection)
            return ChatScope(source: .unread, devices: .all, kept: kept, selection: selection).includes(opened)
        }
        #expect(listed("opened"))
        #expect(!listed("new-chat"))
        #expect(!listed("opened"))
    }

    @Test func renamingAndDeletingASectionPatchesEveryMemberOnly() async throws {
        let s = try await FlowSession(["thread-sections"])
        let second = WireEvent.newId(), unrelated = WireEvent.newId()
        for (id, section) in [(s.id, "Work"), (second, "Work"), (unrelated, "Home")] {
            await s.transport.emit(.event(.convUpdate(ConvUpdate(convId: id, section: section))))
        }
        try #require(await s.harness.settled { s.model.conversations[unrelated]?.section == "Home" })
        #expect(s.model.sections == ["Home", "Work"])
        #expect(s.model.renameSection("Work", to: "  ") == nil)
        #expect(s.model.renameSection("Work", to: String(repeating: "a", count: 65)) == nil)

        func patches() async -> [String: ConvPatch] {
            var latest: [String: ConvPatch] = [:]
            for event in await s.transport.all { if case .convPatch(let patch) = event { latest[patch.convId] = patch } }
            return latest
        }
        #expect(s.model.renameSection("Work", to: " Office ") == "Office")
        try #require(await s.harness.settled { [s.id, second].allSatisfy { s.model.conversations[$0]?.section == "Office" } })
        #expect(await patches() == [s.id: ConvPatch(convId: s.id, section: "Office"), second: ConvPatch(convId: second, section: "Office")])

        s.model.deleteSection("Office")
        try #require(await s.harness.settled { s.model.sections == ["Home"] })
        #expect(await patches() == [s.id: ConvPatch(convId: s.id, section: .some(nil)), second: ConvPatch(convId: second, section: .some(nil))])
        #expect(Set([s.id, second, unrelated]).isSubset(of: s.model.conversations.keys))
        #expect(s.model.conversations[unrelated]?.section == "Home")
    }
}
