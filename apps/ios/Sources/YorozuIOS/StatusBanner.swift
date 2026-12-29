import SwiftUI
import YorozuWire

enum StatusBanner: Equatable {
    case relay, gateway, stalled

    @MainActor init?(model: AppModel, convId: String?) {
        switch model.outage {
        case .offline: self = .relay
        case .hostOffline: self = .gateway
        default:
            guard let convId, model.stalled.contains(convId) else { return nil }
            self = .stalled
        }
    }

    var text: String {
        switch self {
        case .relay: String(localized: "Can’t reach the relay. Retrying…")
        case .gateway: String(localized: "OpenClaw Gateway is offline. Messages will send when it’s back.")
        case .stalled: String(localized: "The agent hasn’t responded in 5 minutes.")
        }
    }

    var symbol: String {
        switch self {
        case .relay: "wifi.slash"
        case .gateway: "bolt.horizontal.circle"
        case .stalled: "hourglass"
        }
    }

    @MainActor private static var announced: (text: String, at: Date)?

    @MainActor static func announce(_ text: String) {
        if let announced, announced.text == text, announced.at.timeIntervalSinceNow > -2 { return }
        announced = (text, .now)
        AccessibilityNotification.Announcement(text).post()
    }
}

extension View {
    func statusBanner(_ banner: StatusBanner?, model: AppModel, announces: Bool = true) -> some View {
        modifier(TopBanners(banner: banner, model: model, announces: announces))
    }
}

private struct TopBanners: ViewModifier {
    let banner: StatusBanner?
    let model: AppModel
    let announces: Bool
    private var signIn: [AuthHealth.Provider] { model.signInBanner }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        Group {
            if #available(iOS 26, macOS 26, *) {
                content.safeAreaBar(edge: .top, spacing: 0) { bars }
            } else {
                content.safeAreaInset(edge: .top, spacing: 0) { bars.background(.bar) }
            }
        }
        .animation(.snappy, value: banner)
        .animation(.snappy, value: signIn)
        .onChange(of: banner) { _, new in
            if announces, let new { StatusBanner.announce(new.text) }
        }
        .onChange(of: signIn) { _, new in
            if announces, !new.isEmpty { StatusBanner.announce(SignInHealth.sentence(new)) }
        }
    }

    @ViewBuilder private var bars: some View {
        VStack(spacing: 0) {
            if let banner {
                Label {
                    Text(banner.text)
                } icon: {
                    Image(systemName: banner.symbol).foregroundStyle(YorozuPalette.warning)
                }
                .bannerChrome()
                .accessibilityElement(children: .combine)
                .transition(.fromTop(reduceMotion: reduceMotion))
            }
            if !signIn.isEmpty {
                SignInBar(model: model, providers: signIn)
                    .bannerChrome()
                    .transition(.fromTop(reduceMotion: reduceMotion))
            }
        }
    }
}

private struct SignInBar: View {
    let model: AppModel
    let providers: [AuthHealth.Provider]

    var body: some View {
        VStack(alignment: .leading, spacing: LayoutMetrics.tight) {
            HStack(alignment: .firstTextBaseline, spacing: LayoutMetrics.inner) {
                Label {
                    Text(SignInHealth.sentence(providers))
                } icon: {
                    Image(systemName: "person.badge.key").foregroundStyle(YorozuPalette.warning)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                Button(String(localized: "Dismiss for 24 hours"), systemImage: "xmark", action: model.dismissSignIn)
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
            }
            ForEach(providers, id: \.id) { SignInProviderRow(model: model, provider: $0) }
        }
    }
}

struct SignInProviderRow: View {
    let model: AppModel
    let provider: AuthHealth.Provider
    var named = false

    var body: some View {
        let action = model.signInAction(provider)
        VStack(alignment: .leading, spacing: LayoutMetrics.hair) {
            switch action {
            case .signIn: EmptyView()
            default: if named { name.textStyle(.body).foregroundStyle(.primary) }
            }
            switch action {
            case .signIn:
                HStack(spacing: LayoutMetrics.inner) {
                    name.frame(maxWidth: .infinity, alignment: .leading)
                    Button(String(localized: "Sign in")) { model.startSignIn(provider) }
                        .buttonStyle(.borderless)
                        .disabled(!model.canStartSignIn)
                        .accessibilityLabel(String(localized: "Sign in to \(SignInHealth.name(provider))"))
                }
            case .hostStep(let text):
                Text(text).frame(maxWidth: .infinity, alignment: .leading)
            case .hint(let hint):
                copyLine(hint)
                if let advice = SignInHealth.hintAdvice(for: hint) {
                    Text(advice).frame(maxWidth: .infinity, alignment: .leading)
                }
            case .command(let command):
                copyLine(command)
            }
        }
    }

    private var name: Text { Text(verbatim: SignInHealth.name(provider)) }

    private func copyLine(_ command: String) -> some View {
        HStack(spacing: LayoutMetrics.inner) {
            Text(verbatim: command)
                .textStyle(.footnote, monospaced: true)
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(command)
            Button(String(localized: "Copy")) { UIPasteboard.general.string = command }
                .buttonStyle(.borderless)
                .accessibilityLabel(String(localized: "Copy the sign-in command for \(provider.id)"))
        }
    }
}

private extension View {
    func bannerChrome() -> some View {
        textStyle(.footnote)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, LayoutMetrics.gutter)
            .padding(.vertical, LayoutMetrics.inner)
    }
}
