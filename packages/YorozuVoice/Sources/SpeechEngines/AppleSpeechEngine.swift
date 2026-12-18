#if canImport(Speech)
import AVFoundation
import Foundation
import Speech

@available(iOS 26, macOS 26, *)
public final class AppleSpeechEngine: StreamingSpeechEngine {
    public let supportsStreaming: Bool
    private let locale: Locale

    public init(locale: Locale) async throws {
        guard await AppleSpeech.status(for: locale) == .installed else { throw SpeechEngineError.languageUnavailable }
        self.locale = locale
        let live = SpeechTranscriber(locale: locale, preset: .timeIndexedProgressiveTranscription)
        let status = await AssetInventory.status(forModules: [live])
        supportsStreaming = SpeechTranscriber.isAvailable && status == .installed
    }

    public func transcribe(_ samples: [Float], language: String?, hints: [String]) async throws -> String {
        let (audio, source) = AsyncStream<[Float]>.makeStream()
        source.yield(samples)
        source.finish()
        return try await recognize(audio, hints: hints, partial: nil)
    }

    public func transcribeStream(_ audio: AsyncStream<[Float]>, language: String?, hints: [String],
                                 partial: @escaping @Sendable (String) -> Void) async throws -> String {
        guard supportsStreaming else { throw SpeechEngineError.languageUnavailable }
        return try await recognize(audio, hints: hints, partial: partial)
    }

    private func recognize(_ audio: AsyncStream<[Float]>, hints: [String],
                           partial: (@Sendable (String) -> Void)?) async throws -> String {
        let transcriber = SpeechTranscriber(locale: locale, preset: partial == nil ? .transcription : .timeIndexedProgressiveTranscription)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        if !hints.isEmpty {
            let context = AnalysisContext()
            context.contextualStrings[.general] = hints
            try await analyzer.setContext(context)
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw SpeechEngineError.modelUnavailable
        }
        let collected = Task {
            var finalized = ""
            var preview = AttributedString()
            for try await result in transcriber.results {
                try Task.checkCancellation()
                if result.isFinal { finalized += String(result.text.characters) }
                guard let partial else { continue }
                if let range = preview.rangeOfAudioTimeRangeAttributes(intersecting: result.range) {
                    preview.replaceSubrange(range, with: result.text)
                } else {
                    preview.append(result.text)
                }
                partial(String(preview.characters))
            }
            return finalized
        }
        let (input, feed) = AsyncStream<AnalyzerInput>.makeStream()
        do {
            try await analyzer.start(inputSequence: input)
            for await samples in audio {
                try Task.checkCancellation()
                guard let buffer = Self.buffer(samples, in: format) else { throw SpeechEngineError.modelUnavailable }
                feed.yield(AnalyzerInput(buffer: buffer))
            }
            feed.finish()
            try Task.checkCancellation()
            try await analyzer.finalizeAndFinishThroughEndOfInput()
            return try await collected.value.trimmingCharacters(in: .whitespacesAndNewlines)
        } catch {
            feed.finish()
            collected.cancel()
            await analyzer.cancelAndFinishNow()
            throw error
        }
    }

    private static func buffer(_ samples: [Float], in format: AVAudioFormat) -> AVAudioPCMBuffer? {
        guard !samples.isEmpty, let source = AVAudioFormat(standardFormatWithSampleRate: Double(speechSampleRate), channels: 1),
              let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(samples.count)) else { return nil }
        input.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { input.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        if format == source { return input }
        guard let converter = AVAudioConverter(from: source, to: format) else { return nil }
        let capacity = AVAudioFrameCount((Double(samples.count) * format.sampleRate / source.sampleRate).rounded(.up)) + 1_024
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var consumed = false
        var error: NSError?
        converter.convert(to: output, error: &error) { _, status in
            if consumed {
                status.pointee = .endOfStream
                return nil
            }
            consumed = true
            status.pointee = .haveData
            return input
        }
        return error == nil ? output : nil
    }
}

@available(iOS 26, macOS 26, *)
public enum AppleSpeech {
    public enum Status: Equatable, Sendable {
        case unsupported, notInstalled, downloading, installed
    }

    public static var isAvailable: Bool { SpeechTranscriber.isAvailable }

    public static func locale(for code: String?) async -> Locale? {
        await SpeechTranscriber.supportedLocale(equivalentTo: code.map { Locale(identifier: $0) } ?? Locale.current)
    }

    public static func languageCodes() async -> Set<String> {
        Set(await SpeechTranscriber.supportedLocales.compactMap { $0.language.languageCode?.identifier })
    }

    public static func status(for locale: Locale) async -> Status {
        switch await AssetInventory.status(forModules: [SpeechTranscriber(locale: locale, preset: .transcription)]) {
        case .installed: .installed
        case .downloading: .downloading
        case .supported: .notInstalled
        default: .unsupported
        }
    }

    public static func install(_ locale: Locale, progress: @escaping @Sendable (Double) -> Void) async throws {
        let modules = [SpeechTranscriber(locale: locale, preset: .transcription)]
        guard let request = try await AssetInventory.assetInstallationRequest(supporting: modules) else { return }
        let observation = request.progress.observe(\.fractionCompleted, options: [.initial, .new]) { item, _ in
            progress(item.fractionCompleted)
        }
        defer { observation.invalidate() }
        try await request.downloadAndInstall()
    }
}
#endif
