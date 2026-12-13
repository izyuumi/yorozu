import FluidAudio
import Foundation

public actor CohereNanoSpeechEngine: SpeechEngine {
    private let pipeline = CoherePipeline()
    private let models: CoherePipeline.LoadedModels

    public init(folder: URL) async throws {
        #if arch(arm64)
        do {
            models = try await CoherePipeline.loadModels(
                encoderDir: folder, decoderDir: folder, vocabDir: folder, model: .transcribe2Nano)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw SpeechEngineError.modelUnavailable
        }
        #else
        throw SpeechEngineError.unsupportedHardware
        #endif
    }

    public func transcribe(_ samples: [Float], language: String?, hints: [String]) async throws -> String {
        let language = language.flatMap(CohereAsrConfig.Language.init(rawValue:))
        try Task.checkCancellation()
        let result = try await pipeline.transcribeLong(
            audio: samples, models: models, language: language, skipSilentWindows: true)
        try Task.checkCancellation()
        guard result.cappedWindows == 0 else { throw SpeechEngineError.transcriptionTruncated }
        return result.text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
