import Foundation
import SpeechEngines
import Testing

extension VoiceSessionTests {
    @MainActor
    @Suite struct Streaming {
        private func session(_ engine: any SpeechEngine, limit: Double = VoiceRecorder.maxSeconds) -> VoiceSession {
            let recorder = VoiceRecorder(limit: limit)
            recorder.syntheticAudio = PreviewScene.voiceClip()
            return VoiceSession(recorder: recorder) { Task { engine } }
        }

        @Test func previewRevisesWithoutEditingAndInsertCommitsOnlyTheFinal() async throws {
            let engine = StreamingProbe()
            let voice = session(engine)
            let cursor = ComposerCursor()
            var draft = "Draft"
            await voice.start()
            try #require(await eventually { voice.preview == "a" })
            #expect(voice.phase == .recording)
            draft += " edited"
            await engine.emit("a better")
            #expect(await eventually { voice.preview == "a better" })
            await engine.emit("")
            #expect(await eventually { voice.preview.isEmpty })
            await engine.emit("revised")
            #expect(await eventually { voice.preview == "revised" })
            #expect(draft == "Draft edited")

            voice.finish { cursor.insert($0, into: &draft) }
            voice.finish { cursor.insert($0, into: &draft) }
            #expect(voice.preview.isEmpty)
            #expect(await eventually { voice.phase == .idle })
            #expect(draft == "Draft edited final")
            #expect(await engine.streams == 1)
            #expect(await engine.finishes == 1)
            #expect(await engine.batches == 0)
        }

        @Test func handOffSendsOnceOnlyOnRequestEvenAtTheLimit() async throws {
            let engine = StreamingProbe()
            let voice = session(engine, limit: 0.25)
            let sends = VoiceSends()
            var sent: [String] = []
            await voice.start()
            try #require(await eventually { voice.capped && voice.preview == "a" })
            #expect(voice.phase == .recording)
            #expect(sent.isEmpty)
            let clip = try #require(voice.handOff())
            #expect(voice.handOff() == nil)
            #expect(voice.preview.isEmpty)
            sends.add(clip, in: "conv") { sent.append($0) }
            #expect(await eventually { sent == ["final"] })
            #expect(sends.pending.isEmpty)
            #expect(await engine.audio == Array(PreviewScene.voiceClip().prefix(4_000)))
            #expect(await engine.finishes == 1)
            #expect(await engine.batches == 0)
        }

        @Test func cancelAndInterruptionRejectLateEventsEvenInTheNextRecording() async throws {
            let engine = StreamingProbe()
            let voice = session(engine)
            await voice.start()
            try #require(await eventually { voice.preview == "a" })
            let old = try #require(await engine.callback)
            voice.cancel()
            #expect(voice.preview.isEmpty)
            await voice.start()
            try #require(await eventually { voice.preview == "a" })
            old("stale")
            try await Task.sleep(for: .milliseconds(50))
            #expect(voice.preview == "a")
            voice.interrupt()
            await engine.emit("also stale")
            try await Task.sleep(for: .milliseconds(50))
            #expect(voice.phase == .idle)
            #expect(voice.preview.isEmpty)
            #expect(voice.handOff() == nil)
            #expect(await engine.batches == 0)
        }

        @Test func stopBeforeLoadingCompletesReplaysTheExactClipOnce() async throws {
            let engine = StreamingProbe()
            let recorder = VoiceRecorder()
            recorder.syntheticAudio = PreviewScene.voiceClip()
            let (gate, resume) = AsyncStream<Void>.makeStream()
            defer { resume.finish() }
            let voice = VoiceSession(recorder: recorder) {
                Task {
                    for await _ in gate {}
                    return engine
                }
            }
            await voice.start()
            try #require(await eventually { recorder.levels.count >= 2 })
            let clip = try #require(voice.handOff())
            #expect(await engine.streams == 0)
            resume.finish()
            let text = try await clip.transcribe().get()
            #expect(text == "final")
            #expect(await engine.audio == clip.samples)
            #expect(await engine.finishes == 1)
            #expect(await engine.batches == 0)
        }

        @Test func cancellingWhileAwaitingTheStreamingFinalSuppressesDelivery() async throws {
            let (gate, resume) = AsyncStream<Void>.makeStream()
            defer { resume.finish() }
            let engine = StreamingProbe(gate: gate)
            let voice = session(engine)
            var delivered: [String] = []
            await voice.start()
            try #require(await eventually { voice.preview == "a" })
            voice.finish { delivered.append($0) }
            #expect(voice.phase == .transcribing)
            voice.cancel()
            await voice.start()
            try #require(await eventually { voice.preview == "a" })
            resume.finish()
            try await Task.sleep(for: .milliseconds(50))
            #expect(delivered.isEmpty)
            #expect(voice.phase == .recording)
            #expect(voice.preview == "a")
            voice.cancel()
        }

        @Test func unavailableConfigurationRunsOneBatchOnlyAfterStop() async throws {
            let engine = StreamingProbe(enabled: false)
            let voice = session(engine)
            var inserted: [String] = []
            await voice.start()
            try #require(await eventually { voice.recorder.levels.count >= 2 })
            #expect(voice.preview.isEmpty)
            #expect(await engine.batches == 0)
            voice.finish { inserted.append($0) }
            #expect(await eventually { inserted == ["batch"] })
            #expect(await engine.streams == 0)
            #expect(await engine.batches == 1)
        }

        @Test func failedStreamKeepsTheClipUntilExplicitRetry() async throws {
            let engine = StreamingProbe(fail: true)
            let voice = session(engine)
            var inserted: [String] = []
            await voice.start()
            try #require(await eventually { voice.preview == "a" })
            voice.finish { inserted.append($0) }
            try #require(await eventually { if case .failed = voice.phase { true } else { false } })
            #expect(inserted.isEmpty)
            #expect(await engine.batches == 0)
            voice.retry()
            #expect(await eventually { inserted == ["batch"] })
            #expect(await engine.batches == 1)
        }
    }
}

private actor StreamingProbe: StreamingSpeechEngine {
    nonisolated let supportsStreaming: Bool
    private let fail: Bool
    private let gate: AsyncStream<Void>?
    private(set) var streams = 0
    private(set) var batches = 0
    private(set) var finishes = 0
    private(set) var audio: [Float] = []
    private(set) var callback: (@Sendable (String) -> Void)?

    init(enabled: Bool = true, fail: Bool = false, gate: AsyncStream<Void>? = nil) {
        self.gate = gate
        supportsStreaming = enabled
        self.fail = fail
    }

    func emit(_ text: String) { callback?(text) }

    func transcribe(_ samples: [Float], language: String?, hints: [String]) async throws -> String {
        batches += 1
        return "batch"
    }

    func transcribeStream(_ frames: AsyncStream<[Float]>, language: String?, hints: [String],
                          partial: @escaping @Sendable (String) -> Void) async throws -> String {
        streams += 1
        callback = partial
        var first = true
        for await frame in frames {
            audio += frame
            if first {
                first = false
                partial("a")
            }
        }
        if let gate { for await _ in gate {} }
        finishes += 1
        if fail { throw SpeechEngineError.modelUnavailable }
        return "final"
    }
}
