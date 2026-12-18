import AVFoundation
import SpeechEngines
import SwiftUI
import VoiceText

@MainActor @Observable
final class VoiceSession {
    enum Phase: Equatable {
        case idle, recording, transcribing
        case failed(String)
    }

    private struct Take {
        let samples: [Float]
        let deliver: (String) -> Void
    }

    private struct Recording {
        let loading: Task<any SpeechEngine, Error>?
        let live: Task<String?, Error>?
        let updates: Task<Void, Never>?

        func cancel() {
            updates?.cancel()
            live?.cancel()
            loading?.cancel()
        }
    }

    private enum State {
        case idle
        case recording(Recording)
        case transcribing(attempt: UUID, job: Task<Void, Never>)
        case failed(String, Take?)
    }

    private var state = State.idle
    private(set) var preview = ""
    var micDenied = false
    let recorder: VoiceRecorder
    private let load: @MainActor () -> Task<any SpeechEngine, Error>
    private var permissionRequest: UUID?

    init(recorder: VoiceRecorder? = nil,
         load: @escaping @MainActor () -> Task<any SpeechEngine, Error> = { VoiceSetup.shared.load() }) {
        self.recorder = recorder ?? VoiceRecorder()
        self.load = load
    }

    var phase: Phase {
        switch state {
        case .idle: .idle
        case .recording: .recording
        case .transcribing: .transcribing
        case .failed(let message, _): .failed(message)
        }
    }

    var capped: Bool { phase == .recording && recorder.capture == .capped }

    func start() async {
        guard case .idle = state, permissionRequest == nil else { return }
        var permission = AVAudioApplication.shared.recordPermission
        #if DEBUG
        if recorder.syntheticAudio != nil { permission = .granted }
        #endif
        switch permission {
        case .granted: break
        case .undetermined:
            let request = UUID()
            permissionRequest = request
            let granted = await AVAudioApplication.requestRecordPermission()
            guard permissionRequest == request else { return }
            permissionRequest = nil
            guard granted, !Task.isCancelled else { return }
        default:
            micDenied = true
            return
        }
        do {
            try recorder.start()
            #if DEBUG
            if PreviewScene.transcript != nil {
                state = .recording(Recording(loading: nil, live: nil, updates: nil))
                return
            }
            #endif
            state = .recording(beginRecognition())
        } catch {
            _ = recorder.stop()
            state = .failed(error.localizedDescription, nil)
        }
    }

    private func beginRecognition() -> Recording {
        let loading = load()
        let clip = recorder.clip
        let language = VoiceClip.language
        let dictionary = VoiceDictionary.stored
        let (snapshots, output) = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingNewest(1))
        let live = Task.detached(priority: .userInitiated) { () throws -> String? in
            defer { output.finish() }
            guard let engine = try await loading.value as? any StreamingSpeechEngine,
                  engine.supportsStreaming else { return nil }
            try Task.checkCancellation()
            let final = try await engine.transcribeStream(clip.stream(), language: language, hints: dictionary.hints) {
                output.yield($0)
            }
            try Task.checkCancellation()
            return dictionary.apply(to: final)
        }
        let updates = Task { [weak self] in
            for await text in snapshots {
                guard let self, !Task.isCancelled, self.phase == .recording, self.recorder.clip === clip else { return }
                self.preview = text.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return Recording(loading: loading, live: live, updates: updates)
    }

    func finish(_ deliver: @escaping (String) -> Void) {
        guard let clip = handOff() else { return }
        transcribe(clip, deliver: deliver)
    }

    func handOff() -> VoiceClip? {
        guard case .recording(let recording) = state else { return nil }
        recording.updates?.cancel()
        preview = ""
        let samples = recorder.stop()
        state = .idle
        guard !samples.isEmpty else {
            recording.cancel()
            return nil
        }
        return VoiceClip(samples: samples, loading: recording.loading, live: recording.live)
    }

    func retry() {
        guard case .failed(_, let take) = state else { return }
        guard let take else { return cancel() }
        transcribe(VoiceClip(samples: take.samples, loading: load()), deliver: take.deliver)
    }

    func interrupt() {
        if permissionRequest != nil || (phase == .recording && !capped) { cancel() }
    }

    func cancel() {
        permissionRequest = nil
        preview = ""
        switch state {
        case .recording(let recording):
            recording.cancel()
            _ = recorder.stop()
        case .transcribing(_, let job):
            job.cancel()
        case .idle, .failed:
            break
        }
        state = .idle
    }

    private func transcribe(_ clip: VoiceClip, deliver: @escaping (String) -> Void) {
        let attempt = UUID()
        let job = Task {
            let result = await clip.transcribe()
            guard case .transcribing(let current, _) = state, current == attempt else { return }
            switch result {
            case .success(let text):
                state = .idle
                deliver(text)
            case .failure(let error):
                state = .failed(error.localizedDescription, Take(samples: clip.samples, deliver: deliver))
            }
        }
        state = .transcribing(attempt: attempt, job: job)
    }
}

struct VoiceClip {
    let samples: [Float]
    var loading: Task<any SpeechEngine, Error>?
    var live: Task<String?, Error>?

    static var language: String? {
        VoiceLanguage(rawValue: UserDefaults.standard.string(forKey: VoiceModel.languageKey) ?? "")?.code
    }

    @MainActor func transcribe() async -> Result<String, Error> {
        #if DEBUG
        if let transcript = PreviewScene.transcript {
            try? await Task.sleep(for: .milliseconds(600))
            return .success(transcript)
        }
        #endif
        let language = Self.language
        let dictionary = VoiceDictionary.stored
        let loading = loading ?? VoiceSetup.shared.load()
        let samples = samples
        let work = Task.detached(priority: .userInitiated) { () -> Result<String, Error> in
            do {
                if let text = try await live?.value { return .success(text) }
                try Task.checkCancellation()
                let text = try await loading.value.transcribe(samples, language: language, hints: dictionary.hints)
                return .success(dictionary.apply(to: text))
            } catch {
                return .failure(error)
            }
        }
        let result = await withTaskCancellationHandler { await work.value } onCancel: {
            work.cancel()
            live?.cancel()
            loading.cancel()
        }
        if case .success(let text) = result, text.isEmpty { return .failure(VoiceModel.Failure(String(localized: "No speech was recognized."))) }
        return result
    }
}

@MainActor @Observable
final class VoiceSends {
    static let shared = VoiceSends()

    struct Pending: Identifiable {
        let id: UUID
        var failure: String?
    }

    private enum Step {
        case transcribing(attempt: UUID, job: Task<Void, Never>)
        case failed(String)
    }

    private struct Item {
        let id: UUID
        let samples: [Float]
        var loading: Task<any SpeechEngine, Error>?
        let send: (String) -> Void
        var step: Step
    }

    private var items: [String: [Item]] = [:]

    var pending: [String: [Pending]] {
        items.mapValues { list in
            list.map { item in
                guard case .failed(let failure) = item.step else { return Pending(id: item.id) }
                return Pending(id: item.id, failure: failure)
            }
        }
    }

    func add(_ clip: VoiceClip, in convId: String, send: @escaping (String) -> Void) {
        let id = UUID()
        let (loading, step) = transcribe(id, samples: clip.samples, loading: clip.loading, live: clip.live, in: convId)
        items[convId, default: []].append(Item(id: id, samples: clip.samples, loading: loading, send: send, step: step))
    }

    func retry(_ id: UUID, in convId: String) {
        guard let item = find(id, in: convId), case .failed = item.step else { return }
        let (loading, step) = transcribe(id, samples: item.samples, loading: item.loading, in: convId)
        update(id, in: convId) {
            $0.loading = loading
            $0.step = step
        }
    }

    func discard(_ id: UUID, in convId: String) {
        guard let item = remove(id, in: convId), case .transcribing(_, let job) = item.step else { return }
        job.cancel()
        item.loading?.cancel()
    }

    private func transcribe(_ id: UUID, samples: [Float], loading: Task<any SpeechEngine, Error>?,
                            live: Task<String?, Error>? = nil, in convId: String)
        -> (Task<any SpeechEngine, Error>, Step) {
        let loading = loading ?? VoiceSetup.shared.load()
        let clip = VoiceClip(samples: samples, loading: loading, live: live)
        let attempt = UUID()
        let job = Task {
            let result = await clip.transcribe()
            let loaded = (try? await loading.value) != nil
            guard let item = find(id, in: convId), case .transcribing(let current, _) = item.step, current == attempt else { return }
            switch result {
            case .success(let text):
                remove(id, in: convId)
                item.send(text)
            case .failure(let error):
                update(id, in: convId) {
                    $0.step = .failed(error.localizedDescription)
                    $0.loading = loaded ? loading : nil
                }
            }
        }
        return (loading, .transcribing(attempt: attempt, job: job))
    }

    @discardableResult private func remove(_ id: UUID, in convId: String) -> Item? {
        guard let index = items[convId]?.firstIndex(where: { $0.id == id }), let item = items[convId]?.remove(at: index) else { return nil }
        if items[convId]?.isEmpty == true { items[convId] = nil }
        return item
    }

    private func find(_ id: UUID, in convId: String) -> Item? {
        items[convId]?.first { $0.id == id }
    }

    private func update(_ id: UUID, in convId: String, _ change: (inout Item) -> Void) {
        guard let index = items[convId]?.firstIndex(where: { $0.id == id }) else { return }
        change(&items[convId]![index])
    }
}

struct PendingVoiceBubble: View {
    let item: VoiceSends.Pending
    let convId: String
    @Environment(\.accent) private var accent

    var body: some View {
        VStack(alignment: .trailing, spacing: LayoutMetrics.tight) {
            HStack(spacing: LayoutMetrics.inner) {
                if item.failure == nil {
                    ProgressView().controlSize(.small).tint(.white)
                    Text("Transcribing…")
                } else {
                    Image(systemName: "waveform")
                    Text("Voice message")
                }
            }
            .foregroundStyle(.white)
            .padding(.horizontal, LayoutMetrics.stack)
            .padding(.vertical, LayoutMetrics.inner)
            .background(accent.bubble.opacity(item.failure == nil ? 0.7 : 0.5),
                in: RoundedRectangle(cornerRadius: LayoutMetrics.bubbleRadius, style: .continuous))
            if let failure = item.failure {
                HStack(spacing: LayoutMetrics.inner) {
                    Text(failure).foregroundStyle(YorozuPalette.warning)
                    Button(String(localized: "Retry")) { VoiceSends.shared.retry(item.id, in: convId) }
                    Button(String(localized: "Delete"), role: .destructive) { VoiceSends.shared.discard(item.id, in: convId) }
                }
                .textStyle(.caption)
                .buttonStyle(.borderless)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .contain)
    }
}

struct VoiceBar: View {
    let session: VoiceSession
    let onInsert: (String) -> Void
    let onSend: () -> Void
    @Environment(\.accent) private var accent

    private let sendCircle = LayoutMetrics.controlCircle

    var body: some View {
        VStack(spacing: 0) {
            if !session.preview.isEmpty {
                Text(verbatim: session.preview)
                    .textStyle(.body)
                    .lineLimit(3)
                    .truncationMode(.head)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, LayoutMetrics.stack)
                    .padding(.top, LayoutMetrics.inner)
                    .accessibilityIdentifier("composer.voice.preview")
            }
            controls
        }
    }

    private var controls: some View {
        HStack(spacing: 0) {
            icon("xmark", label: String(localized: "Cancel")) { session.cancel() }
                .keyboardShortcut(.cancelAction)
            Group {
                switch session.phase {
                case .recording, .idle:
                    HStack(spacing: LayoutMetrics.inner) {
                        if session.capped {
                            Text("Recording limit reached")
                                .textStyle(.caption)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } else {
                            Waveform(levels: session.recorder.levels)
                        }
                        Text(Duration.seconds(session.recorder.seconds).formatted(.time(pattern: .minuteSecond)))
                            .textStyle(.body)
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(session.capped ? Text("Recording limit reached") : Text("Recording"))
                case .transcribing:
                    HStack(spacing: LayoutMetrics.inner) {
                        ProgressView().controlSize(.small)
                        Text("Transcribing…").textStyle(.body).foregroundStyle(.secondary)
                        Spacer(minLength: 0)
                    }
                case .failed(let message):
                    HStack(spacing: LayoutMetrics.inner) {
                        Text(message).textStyle(.callout).foregroundStyle(YorozuPalette.warning).lineLimit(2)
                        Spacer(minLength: 0)
                        icon("arrow.clockwise", label: String(localized: "Retry")) { session.retry() }
                    }
                }
            }
            .frame(maxWidth: .infinity)
            if session.phase == .recording {
                icon("stop.fill", label: String(localized: "Insert Transcript")) { session.finish(onInsert) }
                    .keyboardShortcut(.defaultAction)
                Button(action: onSend) {
                    Image(systemName: "arrow.up")
                        .textStyle(.body, weight: .bold)
                        .foregroundStyle(Color.white)
                        .frame(width: sendCircle, height: sendCircle)
                        .background(accent.bubble, in: Circle())
                }
                .buttonStyle(.plain)
                .frame(width: controlTarget, height: controlTarget)
                .keyboardShortcut(.return, modifiers: .command)
                .help(String(localized: "Transcribe and Send"))
                .accessibilityLabel(Text("Transcribe and Send"))
            }
        }
        .frame(minHeight: controlTarget)
        .padding(.vertical, LayoutMetrics.tight)
        .padding(.horizontal, LayoutMetrics.tight)
    }

    private func icon(_ symbol: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).textStyle(.body, weight: .semibold).composerControl()
        }
        .buttonStyle(.plain)
        .help(label)
        .accessibilityLabel(Text(label))
    }
}

struct VoiceSetupSheet: View {
    @Environment(\.dismiss) private var dismiss
    private let setup = VoiceSetup.shared

    var body: some View {
        NavigationStack {
            Form { VoiceInputSection() }
                .formStyle(.grouped)
                .navigationTitle(String(localized: "Voice Input"))
                #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(String(localized: "Done")) { dismiss() }
                    }
                }
        }
        #if os(iOS)
        .presentationDetents([.medium, .large])
        #else
        .frame(width: LayoutMetrics.settingsWidth, height: 480)
        #endif
        .onChange(of: setup.ready) { _, ready in if ready { dismiss() } }
    }
}

private struct Waveform: View {
    let levels: [Float]
    @Environment(\.accent) private var accent
    private let bar: CGFloat = 3
    private let gap: CGFloat = 2

    var body: some View {
        Canvas { context, size in
            let fit = Int(size.width / (bar + gap))
            for (index, level) in levels.suffix(fit).reversed().enumerated() {
                let height = max(bar, size.height * CGFloat(level))
                let rect = CGRect(x: size.width - CGFloat(index + 1) * (bar + gap), y: (size.height - height) / 2, width: bar, height: height)
                context.fill(Path(roundedRect: rect, cornerRadius: bar / 2), with: .color(accent.tint))
            }
        }
        .frame(height: controlTarget / 2)
        .accessibilityHidden(true)
    }
}
