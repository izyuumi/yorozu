import AVFoundation
import Observation
import Synchronization

@MainActor @Observable
final class VoiceRecorder {
    nonisolated static let maxSeconds: Double = 300
    static let trail = 120

    enum Capture { case idle, running, capped }

    private(set) var capture = Capture.idle
    private(set) var levels: [Float] = []
    private(set) var seconds: Double = 0
    @ObservationIgnored private lazy var engine = AVAudioEngine()
    @ObservationIgnored private(set) var clip = Clip()
    private let cap: Int

    init(limit: Double = VoiceRecorder.maxSeconds) {
        cap = Int((limit * Double(Transcriber.sampleRate)).rounded())
    }

    func start() throws {
        let clip = Clip()
        self.clip = clip
        levels = []
        seconds = 0
        #if DEBUG
        if let syntheticAudio {
            capture = .running
            return play(syntheticAudio)
        }
        #endif
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .default)
        try session.setActive(true)
        #endif
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0,
              let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(Transcriber.sampleRate), channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: format, to: target)
        else { throw VoiceModel.Failure(String(localized: "No microphone is available.")) }
        converter.downmix = true
        input.installTap(onBus: 0, bufferSize: 4_096, format: format,
            block: Self.tap(converter: converter, target: target, clip: clip, limit: cap) { [weak self] level, total in
                Task { @MainActor in self?.update(clip, level: level, total: total) }
            })
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            throw error
        }
        capture = .running
    }

    func stop() -> [Float] {
        let running = capture == .running
        capture = .idle
        #if DEBUG
        if let player {
            player.cancel()
            self.player = nil
            return clip.finish()
        }
        #endif
        if running {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
        return clip.finish()
    }

    private func update(_ clip: Clip, level: Float, total: Int) {
        guard clip === self.clip, capture == .running else { return }
        show(level: level, total: total)
        if total >= cap {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            capture = .capped
        }
    }

    private func show(level: Float, total: Int) {
        seconds = Double(total) / Double(Transcriber.sampleRate)
        levels.append(level)
        if levels.count > Self.trail { levels.removeFirst(levels.count - Self.trail) }
    }

    nonisolated private static func level(_ samples: UnsafeBufferPointer<Float>) -> Float {
        let rms = (samples.reduce(0) { $0 + $1 * $1 } / Float(samples.count)).squareRoot()
        return max(0, min(1, (20 * log10(max(rms, 1e-6)) + 50) / 50))
    }

    #if DEBUG
    @ObservationIgnored var syntheticAudio: [Float]? = PreviewScene.transcript == nil ? nil : PreviewScene.voiceClip()
    @ObservationIgnored private var player: Task<Void, Never>?

    private func play(_ source: [Float]) {
        let chunk = Transcriber.sampleRate / 10
        player = Task { [weak self] in
            var offset = 0
            while !Task.isCancelled, let self {
                let part = (offset..<offset + chunk).map { $0 < source.count ? source[$0] : 0 }
                offset += chunk
                let total = part.withUnsafeBufferPointer { self.clip.append($0, limit: self.cap) }
                show(level: part.withUnsafeBufferPointer(Self.level), total: total)
                if total >= cap {
                    capture = .capped
                    return
                }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }
    #endif

    nonisolated private static func tap(converter: AVAudioConverter, target: AVAudioFormat, clip: Clip, limit: Int,
                                        report: @escaping @Sendable (Float, Int) -> Void) -> AVAudioNodeTapBlock {
        { buffer, _ in
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * target.sampleRate / buffer.format.sampleRate) + 1
            guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
            nonisolated(unsafe) var fed = false
            converter.convert(to: out, error: nil) { _, status in
                if fed {
                    status.pointee = .noDataNow
                    return nil
                }
                fed = true
                status.pointee = .haveData
                return buffer
            }
            guard let channel = out.floatChannelData?[0], out.frameLength > 0 else { return }
            let samples = UnsafeBufferPointer(start: channel, count: Int(out.frameLength))
            report(level(samples), clip.append(samples, limit: limit))
        }
    }

    final class Clip: Sendable {
        private struct State {
            var samples: [Float] = []
            var feed: AsyncStream<[Float]>.Continuation?
            var finished = false
        }

        private let buffer = Mutex(State())

        func stream() -> AsyncStream<[Float]> {
            let (audio, feed) = AsyncStream<[Float]>.makeStream()
            buffer.withLock {
                if !$0.samples.isEmpty { feed.yield($0.samples) }
                if $0.finished { feed.finish() } else { $0.feed = feed }
            }
            return audio
        }

        func finish() -> [Float] {
            buffer.withLock {
                $0.finished = true
                $0.feed?.finish()
                $0.feed = nil
                return $0.samples
            }
        }

        func append(_ samples: UnsafeBufferPointer<Float>, limit: Int) -> Int {
            buffer.withLock {
                guard !$0.finished else { return $0.samples.count }
                let accepted = samples.prefix(max(0, limit - $0.samples.count))
                $0.samples.append(contentsOf: accepted)
                if !accepted.isEmpty { $0.feed?.yield(Array(accepted)) }
                if $0.samples.count >= limit {
                    $0.finished = true
                    $0.feed?.finish()
                    $0.feed = nil
                }
                return $0.samples.count
            }
        }
    }
}
