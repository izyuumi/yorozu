import Foundation
import Testing
@testable import YorozuWire

@Suite struct SystemApprovalTests {
    private let conv = "11111111-2222-3333-4444-555555555555"
    private let card = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

    private func event(_ status: String, _ revision: Int = 1, cardId: String? = nil) -> WireEvent {
        .unknown(kind: "system_approval", data: .object([
            "convId": .string(conv), "cardId": .string(cardId ?? card),
            "revision": .number(Double(revision)), "expiresAtMs": .number(120),
            "summary": .string("Change the default model to a test model."),
            "status": .string(status),
        ]))
    }

    @Test func actionNeverComesFromOrdinaryAssistantText() throws {
        let prose = try JSONDecoder().decode(WireEvent.self, from: Data("""
        {"kind":"reply","data":{"convId":"\(conv)","messageId":"\(card)","text":"/approve x allow-once","ts":5}}
        """.utf8))
        #expect(SystemApprovalUpdate.decode(prose) == nil)
        #expect(SystemApprovalUpdate.decode(event("pending", cardId: "x")) == nil)
        #expect(SystemApprovalUpdate.decode(event("unknown-state")) == nil)
    }

    @Test func approveOnceRemainsUnconfirmedUntilTheHostAppliesIt() throws {
        var row = SystemApprovalCard(try #require(SystemApprovalUpdate.decode(event("pending"))))
        #expect(row.select(.approveOnce, at: 100, connected: true)?.kind == "system_approval_decision")
        #expect(row.awaitingConfirmation)
        #expect(row.update.status == .pending)
        #expect(row.select(.deny, at: 101, connected: true) == nil)
        row.receive(try #require(SystemApprovalUpdate.decode(event("pending", 2))))
        #expect(row.awaitingConfirmation)
        row.receive(try #require(SystemApprovalUpdate.decode(event("applying", 3))))
        #expect(row.update.status == .applying)
        #expect(!row.canDecide(at: 105, connected: true))
        row.receive(try #require(SystemApprovalUpdate.decode(event("not-applied", 4))))
        #expect(row.update.status == .notApplied)
        row.receive(try #require(SystemApprovalUpdate.decode(event("pending", 5))))
        #expect(row.update.status == .notApplied)
    }

    @Test func disconnectedExpiredAndResolvedByAnotherDeviceAreNotActionable() throws {
        var row = SystemApprovalCard(try #require(SystemApprovalUpdate.decode(event("pending"))))
        #expect(row.select(.deny, at: 110, connected: false) == nil)
        #expect(row.select(.deny, at: 120, connected: true) == nil)
        row.receive(try #require(SystemApprovalUpdate.decode(event("applied", 2, cardId: conv))))
        #expect(row.update.status == .pending)
        row.receive(try #require(SystemApprovalUpdate.decode(event("denied", 2))))
        #expect(row.update.status == .denied)
        #expect(row.select(.approveOnce, at: 110, connected: true) == nil)
    }
}
