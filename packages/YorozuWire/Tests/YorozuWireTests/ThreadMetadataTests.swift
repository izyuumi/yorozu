import Foundation
import Testing
import YorozuWire

@Test func threadMetadataAndLegacyPayloads() throws {
    let decoder = JSONDecoder()
    let encoder = JSONEncoder()
    let legacy = try decoder.decode(HistoryItem.self, from: Data(#"{"id":"m","kind":"user","seq":1,"ts":1}"#.utf8))
    #expect(legacy.senderDeviceId == nil)
    let summary = try decoder.decode(ConvSummary.self, from: Data(#"{"convId":"c","updatedAt":1,"rev":1}"#.utf8))
    #expect(summary.section == nil && summary.originDeviceId == nil)
    func roundTrip<T: Codable & Equatable>(_ value: T) throws {
        let decoded = try decoder.decode(T.self, from: encoder.encode(value))
        #expect(decoded == value)
    }
    try roundTrip(HistoryItem(kind: .user, id: "m", seq: 1, ts: 1, senderDeviceId: "a", senderDeviceName: "Phone"))
    try roundTrip(ConvSummary(convId: "c", updatedAt: 1, rev: 1, section: "Work", originDeviceId: "a", originDeviceName: "Phone"))
    try roundTrip(ConvUpdate(convId: "c", section: "Work", originDeviceId: "a", originDeviceName: "Phone"))
    try roundTrip(DevicePatch(id: "a", name: "Tablet"))
    try roundTrip(ConvPatch(convId: "c", section: "Work"))
    try roundTrip(ConvPatch(convId: "c"))
    let clear = ConvPatch(convId: "c", section: .some(nil))
    try roundTrip(clear)
    let json = try JSONSerialization.jsonObject(with: encoder.encode(clear)) as? [String: Any]
    #expect(json?["section"] is NSNull)
}
