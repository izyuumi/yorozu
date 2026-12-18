import FluidAudio
import Foundation

public actor NemotronSpeechEngine: StreamingSpeechEngine {
    public nonisolated let supportsStreaming = true
    private let manager: StreamingNemotronMultilingualAsrManager

    public init(folder: URL) async throws {
        #if arch(arm64)
        manager = StreamingNemotronMultilingualAsrManager()
        do {
            try await manager.loadModels(from: folder)
        } catch {
            throw SpeechEngineError.modelUnavailable
        }
        #else
        throw SpeechEngineError.unsupportedHardware
        #endif
    }

    public func transcribe(_ samples: [Float], language: String?, hints: [String]) async throws -> String {
        await configure(language: language, hints: hints)
        _ = try await manager.process(samples: samples)
        try Task.checkCancellation()
        return try await manager.finish().trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public func transcribeStream(_ audio: AsyncStream<[Float]>, language: String?, hints: [String],
                                 partial: @escaping @Sendable (String) -> Void) async throws -> String {
        await configure(language: language, hints: hints)
        await manager.setPartialCallback(partial)
        do {
            for await samples in audio {
                try Task.checkCancellation()
                _ = try await manager.process(samples: samples)
            }
            try Task.checkCancellation()
            let text = try await manager.finish()
            await manager.setPartialCallback { _ in }
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        } catch {
            await manager.setPartialCallback { _ in }
            await manager.reset()
            throw error
        }
    }

    private func configure(language: String?, hints: [String]) async {
        await manager.reset()
        await manager.setLanguage(Self.prompt(for: language))
        await manager.setCustomVocabulary(hints.map { CustomVocabularyTerm(text: $0) })
    }

    static func prompt(for language: String?) -> String? {
        switch language {
        case nil: nil
        case "zh": "zh-CN"
        case "ja": "ja-JP"
        case "he": "he-IL"
        case let code?: code
        }
    }
}
