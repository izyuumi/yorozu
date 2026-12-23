import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct DeviceManagementTests {
    private func list() throws -> [DeviceInfo] {
        let json = """
        [
          {"id":"tablet","name":"Tablet","pairedAt":1,"push":true,"current":false},
          {"id":"desktop","name":"Desktop","pairedAt":2,"push":false,"current":true}
        ]
        """
        return try JSONDecoder().decode([DeviceInfo].self, from: Data(json.utf8))
    }

    @Test func sectionsAndLabelsUseOnlyThreadOrigins() throws {
        let devices = try list()
        let a = ChatItem(HistoryItem(kind: .user, id: "a", seq: 1, ts: 1, senderDeviceId: "tablet", senderDeviceName: "Old"))
        let b = ChatItem(HistoryItem(kind: .user, id: "b", seq: 2, ts: 2, senderDeviceId: "desktop"))
        let legacy = ChatItem(id: "c", kind: .user, text: "", ts: 3)
        let thread = Conversation(id: "1", createdAt: 1, updatedAt: 3, items: [a, b, legacy], section: "Work", originDeviceId: "tablet")
        let other = Conversation(id: "2", createdAt: 2, updatedAt: 2)
        let rows = [thread, other]
        #expect(devices.originLabel(for: thread) == "Tablet")
        #expect([devices[0]].originLabel(for: thread) == "Tablet")
        #expect(devices.originLabel(for: other) == nil)
        var removed = thread
        removed.originDeviceId = "removed"
        removed.originDeviceName = "Retired tablet"
        #expect(devices.originLabel(for: removed) == "Retired tablet")
        #expect(ThreadViewMode.all.threads(rows, devices: devices).first?.rows == rows)
        #expect(ThreadViewMode.sections.threads(rows, devices: devices).compactMap(\.title) == ["Work", "Other / Unattributed"])
        #expect(ThreadViewMode.devices.threads(rows, devices: devices).compactMap(\.title) == ["Tablet", "Other / Unattributed"])
        #expect(thread.transcript == [a, b, legacy])
        var mode = ThreadViewMode.only(["desktop"])
        #expect(mode.threads(rows, devices: devices).first?.rows.isEmpty == true)
        mode.toggle("tablet")
        #expect(mode.threads(rows, devices: devices).first?.rows == [thread])
        #expect(mode.threads(rows, devices: devices).first?.rows.first?.transcript == [a, b, legacy])
    }

    @Test func renameAndOrganize() async throws {
        let s = try await FlowSession([Devices.capability, "thread-sections"])
        #expect(s.model.canOrganize)
        let devices = try list()
        await s.transport.emit(.event(.deviceList(DeviceList(devices: devices))))
        try #require(await s.harness.settled { s.model.devices == devices })
        let id = s.model.newConversationId()
        s.model.send("Start", in: id)
        #expect(s.model.conversations[id]?.originDeviceId == "desktop")
        #expect(s.model.conversations[id]?.items.first?.senderDeviceName == "Desktop")
        s.model.renameDevice("tablet", to: "  New  ")
        let rename: DevicePatch = try await s.next("rename") {
            if case .devicePatch(let patch) = $0 { patch } else { nil }
        }
        #expect(rename.name == "New")
        s.model.setSection(s.id, to: " Work ")
        let section: ConvPatch = try await s.next("section") {
            if case .convPatch(let patch) = $0 { patch } else { nil }
        }
        #expect(section == ConvPatch(convId: s.id, section: "Work"))
        await s.transport.emit(.event(.convUpdate(ConvUpdate(convId: s.id, section: "Home", originDeviceId: "tablet"))))
        try #require(await s.harness.settled { s.model.conversations[s.id]?.section == "Home" })
        s.model.send("Follow up", in: s.id)
        #expect(s.model.conversations[s.id]?.originDeviceId == "tablet")
        #expect(s.model.conversations[s.id]?.items.last?.senderDeviceId == "desktop")
        s.model.setSection(s.id, to: " ")
        let clear: ConvPatch = try await s.next("clear") {
            if case .convPatch(let patch) = $0 { patch } else { nil }
        }
        #expect(clear == ConvPatch(convId: s.id, section: .some(nil)))
    }

    @Test func revokeAnotherDeviceUpdatesTheListAndKeepsThisPairing() async throws {
        let s = try await FlowSession([Devices.capability])
        s.model.refreshDevices()
        let request: DeviceList = try await s.next("device list") {
            if case .deviceList(let list) = $0 { list } else { nil }
        }
        #expect(request == DeviceList())
        let devices = try list()
        await s.transport.emit(.event(.deviceList(DeviceList(devices: devices))))
        try #require(await s.harness.settled { s.model.devices == devices })

        s.model.removeDevice("tablet")
        let patch: DevicePatch = try await s.next("revoke tablet") {
            if case .devicePatch(let value) = $0 { value } else { nil }
        }
        #expect(patch == DevicePatch(id: "tablet", removed: true))
        let remaining = devices.filter(\.current)
        await s.transport.emit(.event(.deviceList(DeviceList(devices: remaining))))
        try #require(await s.harness.settled { s.model.devices == remaining })
        #expect(s.harness.stored()?.paired == true)
    }

    @Test func revokingThisDeviceNamesTheCurrentDeviceAndClearsPairing() async throws {
        let s = try await FlowSession([Devices.capability])
        let devices = try list()
        await s.transport.emit(.event(.deviceList(DeviceList(devices: devices))))
        try #require(await s.harness.settled { s.model.devices == devices })
        await s.model.unpairEverywhere()
        let patches = await s.transport.sent.compactMap { event -> DevicePatch? in
            if case .devicePatch(let value) = event { return value }
            return nil
        }
        #expect(patches == [DevicePatch(id: "desktop", removed: true)])
        #expect(s.harness.stored() == nil)
        #expect(s.model.devices == nil)
    }

    @Test func forgettingLocallyErasesCachedChatsWithoutRevokingHostAccess() async throws {
        let s = try await FlowSession([Devices.capability])
        try #require(s.harness.cache.loadAll().contains { $0.id == s.id })
        s.model.unpair()
        try #require(s.harness.stored() == nil)
        #expect(s.harness.cache.loadAll().isEmpty)
        #expect(s.model.conversations.isEmpty)
        let sent = await s.transport.sent
        #expect(!sent.contains { if case .devicePatch = $0 { true } else { false } })
    }
}
