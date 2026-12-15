import Foundation
import Testing
import YorozuWire

@MainActor @Suite struct SystemApprovalFlowTests {
    @Test func activeChatSendsOneDecisionAndReconcilesWithoutResending() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let host = PeerInfo(app: "test", capabilities: ["system_approval_v1"])
        let transport = ScriptedTransport(trackConsumption: true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        await transport.setSendResult(true)
        let model = harness.makeModel()
        let convId = harness.convId
        let cardId = WireEvent.newId()
        let expiry = harness.clock.timeIntervalSince1970 * 1_000 + 60_000

        func approval(_ status: String, revision: Int) -> RelayConnection.Update {
            .event(.unknown(kind: "system_approval", data: .object([
                "convId": .string(convId), "cardId": .string(cardId), "revision": .number(Double(revision)),
                "summary": .string("Change a test model"), "expiresAtMs": .number(expiry), "status": .string(status),
            ])))
        }

        try #require(await transport.emitAndWait(.state(.ready)))
        try #require(await transport.emitAndWait(.sessionOpen(host)))
        model.setVisible(convId)
        try #require(await transport.emitAndWait(approval("pending", revision: 1)))
        #expect(model.approvalConnected(cardId))
        model.decideApproval(.deny, cardId: cardId, in: WireEvent.newId())
        model.decideApproval(.approveOnce, cardId: cardId, in: convId)
        model.decideApproval(.deny, cardId: cardId, in: convId)
        try #require(await transport.emitAndWait(.state(.offline)))
        #expect(model.approvalConnected(cardId) == false)
        try #require(await transport.emitAndWait(.state(.ready)))
        try #require(await transport.emitAndWait(.sessionOpen(host)))
        try #require(await transport.emitAndWait(approval("pending", revision: 1)))
        #expect(model.approvals(in: convId).first?.awaitingConfirmation == true)
        model.decideApproval(.approveOnce, cardId: cardId, in: convId)
        try #require(await transport.emitAndWait(approval("not-applied", revision: 3)))
        #expect(model.approvals(in: convId).first?.update.status == .notApplied)
        let decisions = await transport.sent.filter { $0.kind == "system_approval_decision" }
        #expect(decisions == [.unknown(kind: "system_approval_decision", data: .object([
            "convId": .string(convId), "cardId": .string(cardId), "decision": .string("allow-once"),
        ]))])
    }
}
