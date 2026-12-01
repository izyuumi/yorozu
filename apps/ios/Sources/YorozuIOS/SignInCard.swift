import SwiftUI

struct SignInCard: View {
    let model: AppModel
    let item: ChatItem
    let convId: String
    @Environment(\.openURL) private var openURL

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            if let code = item.signIn, let state = model.signInCard(item, in: convId) {
                card(code, state)
            }
        }
    }

    private func card(_ code: ChatItem.SignInCode, _ state: SignInHealth.Card) -> some View {
        let waiting = state.waiting
        return VStack(alignment: .leading, spacing: LayoutMetrics.inner) {
            Text("Sign in to ChatGPT").textStyle(.headline)
            HStack(spacing: LayoutMetrics.inner) {
                Text(verbatim: code.code)
                    .textStyle(.title2, weight: .semibold, monospaced: true)
                    .textSelection(.enabled)
                    .strikethrough(!waiting)
                if waiting {
                    Button(String(localized: "Copy the sign-in code"), systemImage: "doc.on.doc") { UIPasteboard.general.string = code.code }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                }
            }
            switch state {
            case .waiting(let left):
                Button(String(localized: "Copy code and open")) {
                    model.copyCodeAndOpen(item, copy: { UIPasteboard.general.string = $0 }, open: { openURL($0) })
                }
                .buttonStyle(.borderedProminent)
                if model.signInCopied.contains(item.id) {
                    Label(SignInHealth.copiedHint, systemImage: "checkmark").foregroundStyle(.secondary)
                }
                Text(SignInHealth.countdown(left)).monospacedDigit().foregroundStyle(.secondary)
                Text("Approve only if you started this sign-in, on your own account.").textStyle(.footnote)
                Button(String(localized: "Cancel"), role: .cancel) { model.cancelSignIn(item, in: convId) }
                    .buttonStyle(.borderless)
            case .expired:
                Text("Code expired. Try again.").foregroundStyle(.secondary)
                Button(String(localized: "Sign in again")) { model.signInAgain(item, in: convId) }
                    .buttonStyle(.borderless)
                    .disabled(!model.hostReady)
            case .cancelled:
                Text("Sign-in cancelled.").foregroundStyle(.secondary)
            case .ended:
                Text("Sign-in ended.").foregroundStyle(.secondary)
            }
        }
        .foregroundStyle(waiting ? .primary : .secondary)
        .padding(LayoutMetrics.stack)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: LayoutMetrics.cardRadius, style: .continuous))
    }
}
