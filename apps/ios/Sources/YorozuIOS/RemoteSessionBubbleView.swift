import SwiftUI

struct RemoteSessionRows: View {
    let model: AppModel
    let bubbles: [RemoteBubble]

    var body: some View {
        ForEach(bubbles) { bubble in
            RemoteSessionBubbleView(bubble: bubble, connected: model.state == .ready) {
                model.startRemote(bubble.sessionId)
            } view: {
                model.viewRemote(bubble.sessionId)
            } end: {
                model.endRemote(bubble.sessionId)
            }
            .readableRow()
        }
    }
}

struct RemoteViewerPresenter: ViewModifier {
    let model: AppModel
    let convId: String
    let arrived: () -> Void

    func body(content: Content) -> some View {
        let shown = content.onChange(of: model.remoteBubbles(in: convId).map(\.sessionId)) { arrived() }
        #if os(iOS)
        shown.fullScreenCover(item: viewed) { bubble in
            RemoteSessionViewerSheet(model: model, bubble: bubble)
        }
        #else
        shown
        #endif
    }

    private var viewed: Binding<RemoteBubble?> {
        Binding(get: { model.remote.viewed.flatMap { $0.convId == convId ? $0 : nil } },
            set: { if $0 == nil, let id = model.remote.viewing { model.endRemote(id) } })
    }
}

struct RemoteSessionBubbleView: View {
    private static let borderWidth: CGFloat = 3
    private static let dotSide: CGFloat = 8

    let bubble: RemoteBubble
    let connected: Bool
    let start: () -> Void
    let view: () -> Void
    let end: () -> Void
    private let thumbnail: CGImage?

    init(bubble: RemoteBubble, connected: Bool, start: @escaping () -> Void, view: @escaping () -> Void, end: @escaping () -> Void) {
        self.bubble = bubble
        self.connected = connected
        self.start = start
        self.view = view
        self.end = end
        thumbnail = RemoteBubble.image(bubble.thumbnail)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: LayoutMetrics.inner) {
            if bubble.phase == .locked {
                Label("Mac locked", systemImage: "lock.fill")
                    .textStyle(.subheadline, weight: .semibold)
                Text("Unlock your Mac, then ask again.")
                    .textStyle(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                screen
                status
                if bubble.mine, bubble.phase == .connecting || bubble.phase == .live {
                    HStack {
                        Button("View screen", action: view)
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("remote.view")
                        Button("End", role: .destructive, action: end)
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("remote.end")
                    }
                }
            }
        }
        .padding(LayoutMetrics.stack)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: LayoutMetrics.cardRadius, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.remote-session")
    }

    @ViewBuilder private var screen: some View {
        let shape = RoundedRectangle(cornerRadius: LayoutMetrics.cardRadius, style: .continuous)
        let picture = Group {
            if let thumbnail {
                Image(decorative: thumbnail, scale: 1)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
            } else {
                Image(systemName: "display")
                    .textStyle(.largeTitle)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .aspectRatio(bubble.videoAspect ?? 16 / 10, contentMode: .fit)
            }
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(bubble.phase == .pending ? Color.red : .clear, lineWidth: Self.borderWidth))
        .opacity(bubble.running ? 1 : 0.5)
        if bubble.tappable, thumbnail != nil {
            Button(action: start) { picture }
                .buttonStyle(.plain)
                .disabled(!connected)
                .accessibilityLabel(Text("Your Mac’s screen"))
                .accessibilityHint(Text("Starts a remote session"))
                .accessibilityIdentifier("remote.thumbnail")
        } else {
            picture.accessibilityHidden(true)
        }
    }

    private var status: some View {
        HStack(spacing: LayoutMetrics.tight) {
            Circle()
                .fill(dotColor)
                .frame(width: Self.dotSide, height: Self.dotSide)
                .accessibilityHidden(true)
            Text(title)
                .textStyle(.subheadline, weight: .semibold)
            if let detail {
                Text(detail)
                    .textStyle(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var dotColor: Color {
        switch bubble.phase {
        case .pending: .red
        case .connecting: .orange
        case .live: .green
        case .ended, .failed, .locked: .secondary
        }
    }

    private var title: LocalizedStringKey {
        switch bubble.phase {
        case .pending: "Your Mac needs you. Tap to take over."
        case .connecting: "Connecting…"
        case .live: "Live"
        case .ended: "Ended"
        case .failed: "Couldn’t connect"
        case .locked: "Mac locked"
        }
    }

    private var detail: LocalizedStringKey? {
        switch bubble.reason {
        case "expired", "token_expired": "The offer expired."
        case "token_replayed": "This offer was already used."
        case "token_invalid": "The host refused this offer."
        case "busy": "Another remote session is running."
        case "host_unavailable", "error", "capture_failed": "The Mac couldn’t run the session."
        case "connect_timeout", "disconnected": "The connection was lost."
        case "timeout": "Sessions end after 30 minutes."
        default: nil
        }
    }
}
