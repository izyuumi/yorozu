import Foundation

public protocol SpeechEngine: Sendable {
    func transcribe(_ samples: [Float], language: String?, hints: [String]) async throws -> String
}

public protocol StreamingSpeechEngine: SpeechEngine {
    var supportsStreaming: Bool { get }
    func transcribeStream(_ audio: AsyncStream<[Float]>, language: String?, hints: [String],
                          partial: @escaping @Sendable (String) -> Void) async throws -> String
}

public enum SpeechEngineError: Error, Equatable, Sendable {
    case modelUnavailable
    case languageUnavailable
    case unsupportedHardware
    case transcriptionTruncated
}

public let speechSampleRate = 16_000
