import SwiftUI
import YorozuWire

struct ApprovalCardView: View {
    let card: SystemApprovalCard
    let connected: Bool
    let decide: (SystemApprovalDecision) -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let now = Int64(context.date.timeIntervalSince1970 * 1_000)
            VStack(alignment: .leading, spacing: 8) {
                Label("Approval required", systemImage: "lock.shield")
                    .font(.subheadline.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                Text(verbatim: card.update.summary)
                    .textSelection(.enabled)
                if card.canDecide(at: now, connected: connected) {
                    ViewThatFits(in: .horizontal) {
                        HStack { actions }
                        VStack(alignment: .leading) { actions }
                    }
                } else {
                    Text(status(at: now))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(12)
            .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat.system-approval")
        }
    }

    @ViewBuilder private var actions: some View {
        Button("Approve once") { decide(.approveOnce) }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("approval.allow-once")
        Button("Deny") { decide(.deny) }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("approval.deny")
    }

    private func status(at now: Int64) -> LocalizedStringKey {
        switch card.update.status {
        case .pending where card.awaitingConfirmation:
            connected ? "Waiting for OpenClaw to confirm…" : "Connection lost. The decision is unconfirmed."
        case .pending where now >= card.update.expiresAtMs: "This request expired."
        case .pending: "Waiting for OpenClaw to confirm this request…"
        case .applying: "Approved. Applying…"
        case .applied: "Applied"
        case .notApplied: "Approved, but not applied."
        case .denied: "Denied"
        case .expired: "Expired"
        case .cancelled: "Cancelled"
        }
    }
}
