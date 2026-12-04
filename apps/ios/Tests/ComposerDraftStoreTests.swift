import Foundation
import Testing

@MainActor
@Suite
final class ComposerDraftStoreTests {
    private let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    private var file: URL { directory.appending(path: "composer.json") }

    deinit { try? FileManager.default.removeItem(at: directory) }

    @Test func flushRestoresExactTextAndReplacementsByConversation() {
        let store = ComposerDraftStore(file: file)
        #expect(store.text(for: "missing") == "")
        store.set(" first\n", for: "one")
        store.set("second", for: "two")
        #expect(store.text(for: "one") == " first\n")
        store.flush()

        let relaunched = ComposerDraftStore(file: file)
        #expect(relaunched.text(for: "one") == " first\n")
        #expect(relaunched.text(for: "two") == "second")
        relaunched.set("replacement", for: "one")
        relaunched.flush()

        let updated = ComposerDraftStore(file: file)
        #expect(updated.text(for: "one") == "replacement")
        #expect(updated.text(for: "two") == "second")
    }

    @Test(arguments: ["", " \t\n"]) func clearingTextDeletesOnlyItsEntry(_ blank: String) {
        let store = ComposerDraftStore(file: file)
        store.set("first", for: "one")
        store.set("second", for: "two")
        store.flush()
        store.set(blank, for: "one")

        let relaunched = ComposerDraftStore(file: file)
        #expect(store.text(for: "one") == "")
        #expect(relaunched.text(for: "one") == "")
        #expect(relaunched.text(for: "two") == "second")
        relaunched.set(blank, for: "two")
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test func removeClearsSentDraftAndKeepsOtherDrafts() {
        let store = ComposerDraftStore(file: file)
        store.set("first", for: "one")
        store.flush()
        store.set("second", for: "two")
        store.remove("one")

        let relaunched = ComposerDraftStore(file: file)
        #expect(store.text(for: "one") == "")
        #expect(relaunched.text(for: "one") == "")
        #expect(relaunched.text(for: "two") == "second")
    }

    @Test func rapidEditsWriteFinalTextAfterDebounce() async throws {
        let store = ComposerDraftStore(file: file, debounce: .milliseconds(50))
        store.set("first", for: "one")
        #expect(!FileManager.default.fileExists(atPath: file.path))
        store.set("final", for: "one")
        #expect(!FileManager.default.fileExists(atPath: file.path))

        let deadline = ContinuousClock.now + .seconds(1)
        while !FileManager.default.fileExists(atPath: file.path), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(ComposerDraftStore(file: file).text(for: "one") == "final")
    }

    @Test func removeAllDeletesSavedAndPendingEntries() async throws {
        let store = ComposerDraftStore(file: file, debounce: .milliseconds(50))
        store.set("saved", for: "one")
        store.flush()
        store.set("pending", for: "two")
        store.removeAll()

        #expect(!FileManager.default.fileExists(atPath: file.path))
        #expect(store.text(for: "one") == "")
        #expect(store.text(for: "two") == "")
        try await Task.sleep(for: .milliseconds(100))
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test func disabledPersistenceLeavesSavedTextIntact() {
        let store = ComposerDraftStore(file: file)
        store.set("live", for: "one")
        store.flush()
        store.persists = false
        store.reload()
        #expect(store.text(for: "one") == "")
        store.removeAll()
        store.set("demo", for: "one")
        store.flush()
        #expect(store.text(for: "one") == "demo")
        #expect(ComposerDraftStore(file: file).text(for: "one") == "live")

        store.persists = true
        store.reload()
        #expect(store.text(for: "one") == "live")
    }

    @Test func reloadFlushesPendingEdits() {
        let store = ComposerDraftStore(file: file)
        store.set("pending", for: "one")
        store.reload()
        #expect(store.text(for: "one") == "pending")
        #expect(ComposerDraftStore(file: file).text(for: "one") == "pending")
    }

    @Test func corruptFileLoadsAsEmpty() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data("broken JSON".utf8).write(to: file)
        #expect(ComposerDraftStore(file: file).text(for: "one") == "")
    }
}
