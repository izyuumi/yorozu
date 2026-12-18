#if os(iOS)
import UIKit
@preconcurrency import WebRTC
import YorozuWire

@MainActor final class RemoteWebRTCClient: NSObject {
    enum Status: Sendable, Equatable { case connecting, live, closed }

    static let iceServers = ["stun:stun.cloudflare.com:3478"]
    private static let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())
    }()

    let sessionId: String
    let videoView: RTCMTLVideoView
    private(set) var videoSize: CGSize?
    private(set) var status = Status.connecting {
        didSet { if status != oldValue { report(status) } }
    }
    private let signal: (RemoteSignal) -> Void
    private let report: (Status) -> Void
    private var peer: RTCPeerConnection?
    private var channel: RTCDataChannel?
    private var track: RTCVideoTrack?
    private var connected = false
    private var described = false
    private var early: [RTCIceCandidate] = []

    init(sessionId: String, send: @escaping (RemoteSignal) -> Void, status: @escaping (Status) -> Void) {
        self.sessionId = sessionId
        signal = send
        report = status
        videoView = RTCMTLVideoView(frame: .zero)
        videoView.videoContentMode = .scaleAspectFit
        super.init()
        videoView.delegate = self
        let configuration = RTCConfiguration()
        configuration.iceServers = [RTCIceServer(urlStrings: Self.iceServers)]
        configuration.sdpSemantics = .unifiedPlan
        configuration.bundlePolicy = .maxBundle
        configuration.continualGatheringPolicy = .gatherContinually
        peer = Self.factory.peerConnection(with: configuration, constraints: Self.constraints, delegate: self)
    }

    isolated deinit {
        close()
    }

    var inputReady: Bool { status == .live && channel?.readyState == .open }

    func receive(_ signal: RemoteSignal) {
        guard signal.sessionId == sessionId, let peer else { return }
        switch signal.type {
        case .offer:
            guard let sdp = signal.sdp else { return }
            Task { await answer(sdp, on: peer) }
        case .ice:
            guard let sdp = signal.candidate else { return }
            let candidate = RTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32(clamping: signal.sdpMLineIndex ?? 0), sdpMid: signal.sdpMid)
            if described { peer.add(candidate) { _ in } } else if early.count < RemoteControlStore.maxQueued { early.append(candidate) }
        case .answer:
            break
        }
    }

    @discardableResult
    func send(_ input: RemoteInput) -> Bool {
        guard inputReady, let channel, let data = try? input.encoded(), data.count <= RemoteInput.maxMessage else { return false }
        return channel.sendData(RTCDataBuffer(data: data, isBinary: false))
    }

    func close() {
        guard status != .closed else { return }
        track?.remove(videoView)
        track = nil
        channel?.delegate = nil
        channel?.close()
        channel = nil
        peer?.close()
        peer = nil
        early.removeAll()
        status = .closed
    }

    private func current(_ peerConnection: RTCPeerConnection) -> Bool {
        status != .closed && peerConnection === peer
    }

    private func answer(_ sdp: String, on peerConnection: RTCPeerConnection) async {
        do {
            try await peerConnection.setRemoteDescription(RTCSessionDescription(type: .offer, sdp: sdp))
            guard current(peerConnection) else { return }
            described = true
            let queued = early
            early.removeAll()
            for candidate in queued { try? await peerConnection.add(candidate) }
            let answer = try await peerConnection.answer(for: Self.constraints)
            guard current(peerConnection) else { return }
            try await peerConnection.setLocalDescription(answer)
            guard current(peerConnection) else { return }
            signal(RemoteSignal(sessionId: sessionId, type: .answer, sdp: answer.sdp))
        } catch {
            if current(peerConnection) { close() }
        }
    }

    private func refresh() {
        guard status != .closed else { return }
        switch channel?.readyState {
        case .closing, .closed: close()
        case .open where connected: status = .live
        default: status = .connecting
        }
    }

    private func attach(_ next: RTCVideoTrack) {
        guard next !== track else { return }
        track?.remove(videoView)
        track = next
        next.add(videoView)
    }
}

extension RemoteWebRTCClient: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let sdp = candidate.sdp
        let mid = candidate.sdpMid
        let index = Int(candidate.sdpMLineIndex)
        Task { @MainActor in
            guard self.current(peerConnection) else { return }
            self.signal(RemoteSignal(sessionId: self.sessionId, type: .ice, candidate: sdp, sdpMid: mid, sdpMLineIndex: index))
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        guard dataChannel.label == RemoteInput.channel else { return }
        Task { @MainActor in
            guard self.current(peerConnection) else { return dataChannel.close() }
            self.channel?.delegate = nil
            self.channel = dataChannel
            dataChannel.delegate = self
            self.refresh()
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams mediaStreams: [RTCMediaStream]) {
        guard let track = rtpReceiver.track as? RTCVideoTrack else { return }
        Task { @MainActor in
            guard self.current(peerConnection) else { return }
            self.attach(track)
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        Task { @MainActor in
            guard self.current(peerConnection) else { return }
            switch newState {
            case .connected:
                self.connected = true
                self.refresh()
            case .failed, .closed:
                self.close()
            default:
                break
            }
        }
    }
}

extension RemoteWebRTCClient: RTCDataChannelDelegate {
    nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        Task { @MainActor in
            guard dataChannel === self.channel else { return }
            self.refresh()
        }
    }

    nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {}
}

extension RemoteWebRTCClient: RTCVideoViewDelegate {
    nonisolated func videoView(_ videoView: any RTCVideoRenderer, didChangeVideoSize size: CGSize) {
        Task { @MainActor in
            guard self.status != .closed, size.width > 0, size.height > 0 else { return }
            self.videoSize = size
        }
    }
}
#endif
