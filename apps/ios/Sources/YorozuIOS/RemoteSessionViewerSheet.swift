#if os(iOS)
import SwiftUI
import UIKit
import WebRTC
import YorozuWire

struct RemoteSessionViewerSheet: View {
    let model: AppModel
    let bubble: RemoteBubble

    @State private var client: RemoteWebRTCClient?
    @State private var status = RemoteWebRTCClient.Status.connecting
    @State private var typed = ""
    @FocusState private var typing: Bool

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if let client {
                    RemoteSurface(client: client, aspect: bubble.videoAspect ?? 16 / 10)
                        .ignoresSafeArea(edges: .horizontal)
                }
                if status == .connecting {
                    ProgressView("Connecting…")
                        .tint(.white)
                        .foregroundStyle(.white)
                }
            }
            .safeAreaInset(edge: .bottom) { keyboard }
            .navigationTitle("Your Mac")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { pill }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("End", role: .destructive) { model.endRemote(bubble.sessionId) }
                        .accessibilityIdentifier("remote.viewer.end")
                }
            }
        }
        .task(id: bubble.sessionId) { open() }
        .onDisappear {
            client?.close()
            client = nil
            model.endRemote(bubble.sessionId)
        }
        .onChange(of: status) { if status == .closed { model.endRemote(bubble.sessionId) } }
    }

    private var pill: some View {
        HStack(spacing: LayoutMetrics.tight) {
            Circle().fill(status == .live ? Color.green : .orange)
                .frame(width: LayoutMetrics.inner, height: LayoutMetrics.inner)
                .accessibilityHidden(true)
            Text(status == .live ? "Live" : "Connecting…")
                .textStyle(.footnote, weight: .semibold)
        }
        .padding(.horizontal, LayoutMetrics.inner)
        .padding(.vertical, LayoutMetrics.hair)
        .background(.thinMaterial, in: Capsule())
    }

    private var keyboard: some View {
        VStack(spacing: LayoutMetrics.tight) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack {
                    key(.escape, "Escape", "escape")
                    key(.tab, "Tab", "arrow.right.to.line")
                    key(.left, "Left", "arrow.left")
                    key(.up, "Up", "arrow.up")
                    key(.down, "Down", "arrow.down")
                    key(.right, "Right", "arrow.right")
                    key(.delete, "Delete", "delete.left")
                    key(.return, "Return", "return")
                }
                .padding(.horizontal, LayoutMetrics.stack)
            }
            HStack {
                TextField("Type on your Mac", text: $typed)
                    .textFieldStyle(.roundedBorder)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .focused($typing)
                    .submitLabel(.send)
                    .onSubmit(sendText)
                Button("Send", action: sendText)
                    .disabled(!RemoteInput.fits(typed))
            }
            .padding(.horizontal, LayoutMetrics.stack)
            if !typed.isEmpty, !RemoteInput.fits(typed) {
                Text("Too long for your Mac")
                    .textStyle(.footnote)
                    .foregroundStyle(.red)
            }
        }
        .padding(.vertical, LayoutMetrics.inner)
        .background(.bar)
        .disabled(status != .live)
    }

    private func key(_ key: RemoteInput.Key, _ label: LocalizedStringKey, _ symbol: String) -> some View {
        Button {
            guard client?.send(.key(key, down: true, modifiers: [])) == true else { return }
            client?.send(.key(key, down: false, modifiers: []))
        } label: {
            Label(label, systemImage: symbol).labelStyle(.iconOnly)
        }
        .buttonStyle(.bordered)
    }

    private func sendText() {
        guard RemoteInput.fits(typed), client?.send(.text(typed)) == true else { return }
        typed = ""
        typing = true
    }

    private func open() {
        guard client == nil, model.remote.mediaAllowed(bubble.sessionId) else { return }
        let sessionId = bubble.sessionId
        let client = RemoteWebRTCClient(sessionId: sessionId,
            send: { [model] signal in model.sendRemoteSignal(signal) },
            status: { next in status = next })
        self.client = client
        for signal in model.attachRemote(sessionId, signals: { [weak client] in client?.receive($0) }) { client.receive(signal) }
    }
}

private struct RemoteSurface: UIViewRepresentable {
    let client: RemoteWebRTCClient
    let aspect: CGFloat

    func makeUIView(context: Context) -> SurfaceView {
        let view = SurfaceView(client: client)
        view.fallbackAspect = aspect
        return view
    }

    func updateUIView(_ view: SurfaceView, context: Context) {
        view.fallbackAspect = aspect
    }

    final class SurfaceView: UIView {
        let client: RemoteWebRTCClient
        var fallbackAspect: CGFloat = 16 / 10
        private var clicks = RemoteClickCounter()
        private var dragging = false
        private var scroller = RemoteScroller()

        private var aspect: CGFloat {
            guard let size = client.videoSize, size.height > 0 else { return fallbackAspect }
            return size.width / size.height
        }

        init(client: RemoteWebRTCClient) {
            self.client = client
            super.init(frame: .zero)
            backgroundColor = .black
            client.videoView.translatesAutoresizingMaskIntoConstraints = false
            addSubview(client.videoView)
            NSLayoutConstraint.activate([
                client.videoView.leadingAnchor.constraint(equalTo: leadingAnchor),
                client.videoView.trailingAnchor.constraint(equalTo: trailingAnchor),
                client.videoView.topAnchor.constraint(equalTo: topAnchor),
                client.videoView.bottomAnchor.constraint(equalTo: bottomAnchor),
            ])
            let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
            let secondary = UITapGestureRecognizer(target: self, action: #selector(secondaryTapped))
            secondary.numberOfTouchesRequired = 2
            let drag = UIPanGestureRecognizer(target: self, action: #selector(dragged))
            drag.maximumNumberOfTouches = 1
            let scroll = UIPanGestureRecognizer(target: self, action: #selector(scrolling))
            scroll.minimumNumberOfTouches = 2
            scroll.maximumNumberOfTouches = 2
            for recognizer in [tap, secondary, drag, scroll] { addGestureRecognizer(recognizer) }
            isAccessibilityElement = true
            accessibilityLabel = String(localized: "Your Mac’s screen")
            accessibilityTraits = .allowsDirectInteraction
        }

        required init?(coder: NSCoder) { nil }

        private func point(_ recognizer: UIGestureRecognizer) -> CGPoint? {
            RemoteGeometry.normalized(recognizer.location(in: self), video: aspect, in: bounds.size)
        }

        @objc private func tapped(_ recognizer: UITapGestureRecognizer) {
            guard let at = point(recognizer) else { return }
            let count = clicks.count(at: at, time: ProcessInfo.processInfo.systemUptime)
            client.send(.click(x: at.x, y: at.y, button: .left, count: count))
        }

        @objc private func secondaryTapped(_ recognizer: UITapGestureRecognizer) {
            guard let at = point(recognizer) else { return }
            client.send(.click(x: at.x, y: at.y, button: .right, count: 1))
        }

        @objc private func dragged(_ recognizer: UIPanGestureRecognizer) {
            if recognizer.state == .began {
                guard let at = point(recognizer) else { return }
                dragging = client.send(.down(x: at.x, y: at.y, button: .left))
                return
            }
            guard dragging else { return }
            let at = clampedPoint(recognizer.location(in: self), in: bounds.size)
            switch recognizer.state {
            case .changed:
                client.send(.move(x: at.x, y: at.y))
            case .ended, .cancelled, .failed:
                dragging = false
                client.send(.up(x: at.x, y: at.y, button: .left))
            default:
                break
            }
        }

        @objc private func scrolling(_ recognizer: UIPanGestureRecognizer) {
            switch recognizer.state {
            case .began:
                scroller.begin(at: point(recognizer))
            case .changed:
                if let input = scroller.change(recognizer.translation(in: self)) { client.send(input) }
            default:
                scroller.end()
            }
        }

        private func clampedPoint(_ location: CGPoint, in size: CGSize) -> CGPoint {
            let frame = RemoteGeometry.fitted(video: aspect, in: size)
            guard frame.width > 0, frame.height > 0 else { return .zero }
            return CGPoint(x: min(max((location.x - frame.minX) / frame.width, 0), 1), y: min(max((location.y - frame.minY) / frame.height, 0), 1))
        }
    }
}
#endif
