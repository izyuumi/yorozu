import CoreMedia
import Foundation
import RemoteHostCore
import ScreenCaptureKit
import WebRTC

final class HostSession: NSObject {
    static let iceServers = ["stun:stun.cloudflare.com:3478"]
    static let maxBitrate = 8_000_000
    static let disconnectGrace: TimeInterval = 5

    private let factory: RTCPeerConnectionFactory
    private var peer: RTCPeerConnection?
    private var source: RTCVideoSource?
    private var capturer: RTCVideoCapturer?
    private var channel: RTCDataChannel?
    private var stream: SCStream?
    private let frames = DispatchQueue(label: "yorozu.remote.frames")
    static let maxEarlyCandidates = 64

    private var injector: Injector?
    private var described = false
    private var early: [RTCIceCandidate] = []
    private var stdin = LineBuffer()
    private var observers: [NSObjectProtocol] = []
    private var lockPoll: Timer?
    private var disconnectTimer: Timer?
    private var gate = LiveGate()
    private var ended = false

    override init() {
        RTCInitializeSSL()
        factory = RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())
        super.init()
    }

    func start() {
        guard Screen.lockState() == .unlocked else { return end("locked") }
        readInput()
        watchLock()
        Task { @MainActor in
            do {
                try await self.open()
            } catch {
                self.log("start failed: \(error.localizedDescription)")
                self.end("error")
            }
        }
    }

    @MainActor private func open() async throws {
        let display = try await Screen.mainDisplay()
        guard !ended else { return }
        injector = Injector(display: display.displayID)
        let size = Screen.pixelSize(of: display).stream
        let configuration = RTCConfiguration()
        configuration.iceServers = [RTCIceServer(urlStrings: Self.iceServers)]
        configuration.sdpSemantics = .unifiedPlan
        configuration.bundlePolicy = .maxBundle
        configuration.continualGatheringPolicy = .gatherContinually
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard !ended, let peer = factory.peerConnection(with: configuration, constraints: constraints, delegate: self) else { return }
        self.peer = peer

        let source = factory.videoSource()
        source.adaptOutputFormat(toWidth: Int32(size.width), height: Int32(size.height), fps: 30)
        self.source = source
        capturer = RTCVideoCapturer(delegate: source)
        let sender = peer.add(factory.videoTrack(with: source, trackId: "screen"), streamIds: ["screen"])
        if let sender {
            let parameters = sender.parameters
            for encoding in parameters.encodings {
                encoding.maxFramerate = 30
                encoding.maxBitrateBps = NSNumber(value: Self.maxBitrate)
            }
            parameters.degradationPreference = NSNumber(value: RTCDegradationPreference.maintainResolution.rawValue)
            sender.parameters = parameters
        }

        let channelConfiguration = RTCDataChannelConfiguration()
        channelConfiguration.isOrdered = true
        channel = peer.dataChannel(forLabel: "input", configuration: channelConfiguration)
        channel?.delegate = self

        let streamConfiguration = Screen.configuration(size)
        streamConfiguration.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        streamConfiguration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        streamConfiguration.queueDepth = 5
        let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: streamConfiguration, delegate: self)
        try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: frames)
        self.stream = stream
        try await stream.startCapture()

        let offer = try await peer.offer(for: constraints)
        try await peer.setLocalDescription(offer)
        guard !ended else { return }
        emit(.offer(offer.sdp))
    }

    private func readInput() {
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            DispatchQueue.main.async {
                guard let self else { return }
                if data.isEmpty { return self.end("ended") }
                for line in self.stdin.append(data) {
                    if let signal = Signal(line: line) { self.receive(signal) }
                }
            }
        }
    }

    private func receive(_ signal: Signal) {
        switch signal {
        case .answer(let sdp):
            peer?.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] error in
                DispatchQueue.main.async {
                    guard let self, !self.ended else { return }
                    if let error {
                        self.log("answer refused: \(error.localizedDescription)")
                        return self.end("error")
                    }
                    self.described = true
                    for candidate in self.early { self.add(candidate) }
                    self.early.removeAll()
                }
            }
        case .ice(let candidate, let mid, let index):
            let candidate = RTCIceCandidate(sdp: candidate, sdpMLineIndex: index ?? 0, sdpMid: mid)
            if described { add(candidate) } else if early.count < Self.maxEarlyCandidates { early.append(candidate) }
        case .end(let reason):
            end(reason ?? "user")
        case .offer, .live:
            break
        }
    }

    private func add(_ candidate: RTCIceCandidate) {
        peer?.add(candidate) { [weak self] error in
            if let error { self?.log("candidate refused: \(error.localizedDescription)") }
        }
    }

    private func watchLock() {
        let center = DistributedNotificationCenter.default()
        observers.append(center.addObserver(forName: Notification.Name(LockState.lockedNotification), object: nil, queue: .main) { [weak self] _ in
            self?.end("locked")
        })
        lockPoll = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            if Screen.lockState() == .locked { self?.end("locked") }
            if self?.injector?.bound == false { self?.end("display_changed") }
        }
    }

    private func connectionChanged(_ state: RTCPeerConnectionState) {
        switch state {
        case .connected:
            disconnectTimer?.invalidate()
            disconnectTimer = nil
            apply(gate.peerConnected())
        case .disconnected:
            guard disconnectTimer == nil else { return }
            disconnectTimer = Timer.scheduledTimer(withTimeInterval: Self.disconnectGrace, repeats: false) { [weak self] _ in
                self?.end("disconnected")
            }
        case .failed, .closed:
            end("disconnected")
        default:
            break
        }
    }

    private func apply(_ change: LiveGate.Change?) {
        switch change {
        case .live: emit(.live)
        case .end: end("disconnected")
        case nil: break
        }
    }

    func end(_ reason: String) {
        guard !ended else { return }
        ended = true
        FileHandle.standardInput.readabilityHandler = nil
        lockPoll?.invalidate()
        disconnectTimer?.invalidate()
        for observer in observers { DistributedNotificationCenter.default().removeObserver(observer) }
        injector?.releaseAll()
        emit(.end(reason))
        let stream = stream
        self.stream = nil
        channel?.close()
        peer?.close()
        Task {
            try? await stream?.stopCapture()
            RTCCleanupSSL()
            exit(0)
        }
    }

    private func emit(_ signal: Signal) {
        FileHandle.standardOutput.write(signal.line())
    }

    private func log(_ message: String) {
        FileHandle.standardError.write(Data("yorozu-remote-host: \(message)\n".utf8))
    }
}

extension HostSession: RTCPeerConnectionDelegate {
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let signal = Signal.ice(candidate: candidate.sdp, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex)
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.ended else { return }
            self.emit(signal)
        }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        DispatchQueue.main.async { [weak self] in self?.connectionChanged(newState) }
    }
}

extension HostSession: RTCDataChannelDelegate {
    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        let state: LiveGate.Channel = switch dataChannel.readyState {
        case .connecting: .connecting
        case .open: .open
        case .closing: .closing
        default: .closed
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, !self.ended, dataChannel === self.channel else { return }
            self.apply(self.gate.channel(state))
        }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard !buffer.isBinary, buffer.data.count <= 16 * 1024 else { return }
        let data = buffer.data
        DispatchQueue.main.async { [weak self] in
            guard let self, self.gate.live, !self.ended, let injector = self.injector else { return }
            guard Screen.lockState() == .unlocked else { return self.end("locked") }
            guard injector.bound else { return self.end("display_changed") }
            injector.handle(data)
        }
    }
}

extension HostSession: SCStreamOutput, SCStreamDelegate {
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid, let pixels = sampleBuffer.imageBuffer, let source, let capturer,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        let time = CMTimeGetSeconds(sampleBuffer.presentationTimeStamp)
        let frame = RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: pixels), rotation: ._0, timeStampNs: Int64(time * 1_000_000_000))
        source.capturer(capturer, didCapture: frame)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        DispatchQueue.main.async { [weak self] in
            self?.log("capture stopped: \(error.localizedDescription)")
            self?.end("error")
        }
    }
}
