import Foundation
import SpeechEngines
import Testing
import YorozuWire

extension VoiceSessionTests {
    @MainActor
    @Suite struct Sends {
        private let conv = "conv-a"

        @Test func discardingWhileTranscribingNeverSends() async throws {
            PreviewScene.transcript = nil
            let engine = HeldEngine()
            let sends = VoiceSends()
            var sent: [String] = []

            sends.add(clip(engine), in: conv) { sent.append($0) }
            #expect(await engine.reaches(1))
            let id = try #require(sends.pending[conv]?.first?.id)
            sends.discard(id, in: conv)
            await engine.answer(.success("hello"))

            try? await Task.sleep(for: .milliseconds(200))
            #expect(sent.isEmpty)
            #expect((sends.pending[conv] ?? []).isEmpty)
        }

        @Test func aDemoVoiceSendFinishedAfterLeavingTheDemoReachesNoHost() async throws {
            PreviewScene.transcript = nil
            let harness = try ModelHarness()
            _ = try harness.store(paired: true)
            let model = harness.makeModel(demo: true)
            let file = try AttachmentStaging.stage(data: Data([1]), name: "demo.png", mime: "image/png", limit: 1)
            defer { AttachmentFiles.remove(file) }
            let convId = WireEvent.newId(), engine = HeldEngine(), sends = VoiceSends()
            let inDemo = model.isDemo
            var finished = false
            sends.add(clip(engine), in: convId) { text in
                finished = true
                guard model.keepsVoiceSend(startedInDemo: inDemo, attachments: [file]) else { return }
                model.send(text, attachments: [file], in: convId)
            }
            #expect(await engine.reaches(1))
            model.exitDemo()
            #expect(!model.isDemo)
            await engine.answer(.success("hello"))
            #expect(await eventually { finished })
            #expect(model.conversations[convId] == nil)
            #expect(AttachmentFiles.local(file) == nil)
        }

        @Test func retryWhileTranscribingSendsOnce() async throws {
            PreviewScene.transcript = nil
            defer { PreviewScene.transcript = nil }
            let engine = HeldEngine()
            let sends = VoiceSends()
            var sent: [String] = []

            sends.add(clip(engine), in: conv) { sent.append($0) }
            #expect(await engine.reaches(1))
            let id = try #require(sends.pending[conv]?.first?.id)
            PreviewScene.transcript = "hello"
            sends.retry(id, in: conv)
            #expect(sends.pending[conv]?.first?.failure == nil)
            await engine.answer(.success("hello"))

            #expect(await eventually { !sent.isEmpty })
            try? await Task.sleep(for: .milliseconds(800))
            await engine.answer(.success("hello"))
            #expect(sent == ["hello"])
            #expect(await engine.calls == 1)
            #expect((sends.pending[conv] ?? []).isEmpty)
        }

        @Test(arguments: [SpeechEngineError.modelUnavailable, .transcriptionTruncated])
        func aFailureThenRetrySendsOnceAndClearsTheRow(_ error: SpeechEngineError) async throws {
            PreviewScene.transcript = nil
            let engine = HeldEngine()
            let sends = VoiceSends()
            var sent: [String] = []

            sends.add(clip(engine), in: conv) { sent.append($0) }
            #expect(await engine.reaches(1))
            await engine.answer(.failure(error))
            #expect(await eventually { sends.pending[conv]?.first?.failure != nil })
            if error == .transcriptionTruncated {
                #expect(sends.pending[conv]?.first?.failure == String(localized: "The model couldn’t finish transcribing this recording. Try a shorter recording or choose another model."))
            }
            #expect(sent.isEmpty)

            let id = try #require(sends.pending[conv]?.first?.id)
            sends.retry(id, in: conv)
            #expect(sends.pending[conv]?.first?.failure == nil)
            #expect(await engine.reaches(2))
            await engine.answer(.success("hi"))

            #expect(await eventually { (sends.pending[conv] ?? []).isEmpty })
            try? await Task.sleep(for: .milliseconds(100))
            #expect(sent == ["hi"])
        }

        @Test func successSendsOnceAndRemovesTheRow() async {
            PreviewScene.transcript = nil
            let engine = HeldEngine()
            let sends = VoiceSends()
            var sent: [String] = []

            sends.add(clip(engine), in: conv) { sent.append($0) }
            #expect(sends.pending[conv]?.count == 1)
            #expect(sends.pending[conv]?.first?.failure == nil)
            #expect(await engine.reaches(1))
            await engine.answer(.success("hello"))

            #expect(await eventually { (sends.pending[conv] ?? []).isEmpty })
            try? await Task.sleep(for: .milliseconds(100))
            #expect(sent == ["hello"])
        }

        @Test func aClipKeptForRetryHoldsTheIdleUpdateUntilDiscarded() async throws {
            PreviewScene.transcript = nil
            let harness = try ModelHarness()
            _ = try harness.store(paired: true)
            let model = try await harness.openFirstSession()
            let engine = HeldEngine()
            let sends = VoiceSends()
            var installs = 0
            let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
            let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput, voice: sends) })
            updater.ready { installs += 1 }
            let conv = harness.convId

            sends.add(clip(engine), in: conv) { _ in }
            #expect(!updater.poll())
            #expect(!updater.poll(), "a clip being transcribed holds the update")
            #expect(await engine.reaches(1))
            await engine.answer(.failure(SpeechEngineError.modelUnavailable))
            #expect(await eventually { sends.pending[conv]?.first?.failure != nil })
            #expect(!updater.poll())
            #expect(!updater.poll(), "a clip kept for Retry holds the update")
            #expect(installs == 0)

            let id = try #require(sends.pending[conv]?.first?.id)
            sends.discard(id, in: conv)
            #expect(!updater.poll())
            #expect(updater.poll())
            #expect(installs == 1)
        }

        @Test func aFailedClipInAConversationWithNoRowDoesNotHoldTheIdleUpdate() async throws {
            PreviewScene.transcript = nil
            let harness = try ModelHarness()
            _ = try harness.store(paired: true)
            let model = try await harness.openFirstSession()
            let engine = HeldEngine()
            let sends = VoiceSends()
            func held() -> Bool { model.idleUpdateInputs(automatic: true, lastInput: .distantPast, voice: sends).draft }

            sends.add(clip(engine), in: conv) { _ in }
            #expect(held(), "a clip being transcribed holds the update wherever it is")
            #expect(await engine.reaches(1))
            await engine.answer(.failure(SpeechEngineError.modelUnavailable))
            #expect(await eventually { sends.pending[conv]?.first?.failure != nil })
            #expect(!held(), "nothing on screen can retry or delete it")

            model.setOnScreen(conv, true)
            #expect(held(), "the new chat is still open, with Retry on screen and the draft only in memory")
            model.setOnScreen(conv, false)
            #expect(!held(), "closing the chat leaves nothing to retry it from")
        }

        private func clip(_ engine: HeldEngine) -> VoiceClip {
            VoiceClip(samples: [0.1, 0.2, 0.1], loading: Task<any SpeechEngine, Error> { engine })
        }
    }
}

private actor HeldEngine: SpeechEngine {
    private(set) var calls = 0
    private var waiting: [CheckedContinuation<String, Error>] = []

    func transcribe(_ samples: [Float], language: String?, hints: [String]) async throws -> String {
        calls += 1
        return try await withCheckedThrowingContinuation { waiting.append($0) }
    }

    func answer(_ result: Result<String, Error>) {
        for call in waiting { call.resume(with: result) }
        waiting = []
    }

    func reaches(_ count: Int) async -> Bool {
        let deadline = ContinuousClock.now + .seconds(2)
        while calls < count, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(10)) }
        return calls >= count
    }
}
