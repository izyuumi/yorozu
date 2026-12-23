import Foundation

@MainActor
final class ComposerDraftStore {
    private let file: URL?
    private let debounce: Duration
    private var texts: [String: String] = [:]
    private var pendingWrite: Task<Void, Never>?
    private var dirty = false
    var persists = true

    init(file: URL?, debounce: Duration = .milliseconds(500)) {
        self.file = file
        self.debounce = debounce
        reload()
    }

    var isEmpty: Bool { texts.isEmpty }

    func text(for id: String) -> String { texts[id] ?? "" }

    func set(_ text: String, for id: String) {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            remove(id)
            return
        }
        texts[id] = text
        guard persists, file != nil else { return }
        dirty = true
        pendingWrite?.cancel()
        pendingWrite = Task { [weak self, debounce] in
            guard (try? await Task.sleep(for: debounce)) != nil else { return }
            self?.flush()
        }
    }

    func remove(_ id: String) {
        if texts.removeValue(forKey: id) != nil, persists { dirty = true }
        flush()
    }

    func removeAll() {
        texts.removeAll()
        dirty = persists
        flush()
    }

    func flush() {
        pendingWrite?.cancel()
        pendingWrite = nil
        guard dirty, persists, let file else { return }
        do {
            if texts.isEmpty {
                do { try FileManager.default.removeItem(at: file) }
                catch let error as CocoaError where error.code == .fileNoSuchFile {}
            } else {
                var directory = file.deletingLastPathComponent()
                var options: Data.WritingOptions = [.atomic]
                #if os(iOS)
                let attributes: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
                options.insert(.completeFileProtectionUntilFirstUserAuthentication)
                #else
                let attributes: [FileAttributeKey: Any] = [:]
                #endif
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: attributes)
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try directory.setResourceValues(values)
                try JSONEncoder().encode(texts).write(to: file, options: options)
            }
            dirty = false
        } catch {}
    }

    func reload() {
        flush()
        texts = [:]
        dirty = false
        guard persists, let file, let data = try? Data(contentsOf: file) else { return }
        texts = (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }
}
