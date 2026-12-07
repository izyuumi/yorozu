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
