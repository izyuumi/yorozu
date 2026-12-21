import SwiftUI
#if os(macOS)
import AppKit
#endif

struct AttachmentDrag: ViewModifier {
    let url: URL?
    let name: String

    @ViewBuilder func body(content: Content) -> some View {
        if let url {
            content.onDrag { AttachmentDragItem.provider(for: url, name: name) ?? NSItemProvider() }
        } else {
            content
        }
    }
}

#if os(macOS)
@MainActor
enum AttachmentFileActions {
    static func open(_ url: URL) { NSWorkspace.shared.open(url) }

    static func reveal(_ url: URL) { NSWorkspace.shared.activateFileViewerSelecting([url]) }

    static func copyPath(_ url: URL) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url.path, forType: .string)
    }

    static func saveAs(_ url: URL, name: String) throws -> URL? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let destination = panel.url else { return nil }
        let manager = FileManager.default
        let scratch = try manager.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: destination, create: true)
        defer { try? manager.removeItem(at: scratch) }
        let copy = scratch.appending(path: destination.lastPathComponent)
        try manager.copyItem(at: url, to: copy)
        if manager.fileExists(atPath: destination.path) {
            _ = try manager.replaceItemAt(destination, withItemAt: copy)
        } else {
            try manager.moveItem(at: copy, to: destination)
        }
        return destination
    }
}

struct AttachmentFileMenu: View {
    let model: AppModel
    let attachment: ChatAttachment
    let url: URL
    let failed: (String) -> Void

    var body: some View {
        Button(String(localized: "Reveal in Finder"), systemImage: "folder") { AttachmentFileActions.reveal(url) }
        Button(String(localized: "Save As…"), systemImage: "square.and.arrow.down") {
            do {
                if let saved = try AttachmentFileActions.saveAs(url, name: attachment.name) {
                    model.downloads.recordSave(attachment.id, to: saved)
                }
            } catch {
                failed(String(localized: "Couldn’t save attachment: \(error.localizedDescription)"))
            }
        }
    }
}
#endif

struct DownloadsView: View {
    let model: AppModel
    let open: (_ convId: String, _ messageId: String) -> Void

    @State private var filter = DownloadsFilter()
    @State private var failure: String?
    #if os(iOS)
    private struct Previewed: Identifiable {
        let id: String
        let url: URL
    }

    @State private var previewed: Previewed?
    #endif

    var body: some View {
        let entries = model.downloadEntries
        let valid = filter.available(in: entries)
        let scoped = entries.filter(valid.inScope)
        let shown = valid.apply(entries)
        List {
            ForEach(shown) { row($0) }
        }
        #if os(iOS)
        .listStyle(.insetGrouped)
        #endif
        .searchable(text: $filter.query, prompt: Text("Search Downloads"))
        .onAppear { model.reloadDownloads() }
        .task(id: entries.map(\.id)) { model.downloads.adopt(model.downloadEntries) }
        .onChange(of: valid) { if filter != valid { filter = valid } }
        .safeAreaInset(edge: .top) {
            if let problem = model.downloads.failure {
                Label(problem, systemImage: "exclamationmark.triangle")
                    .textStyle(.caption)
                    .foregroundStyle(YorozuPalette.warning)
                    .frame(maxWidth: .infinity)
                    .padding(LayoutMetrics.inner)
                    .background(.bar)
            }
        }
        .overlay {
            if scoped.isEmpty {
                ContentUnavailableView {
                    Label("No downloads", systemImage: "arrow.down.circle").zoomedFont(.title3)
                } description: {
                    Text("Files the agent sends appear here once they download.").zoomedFont()
                }
            } else if shown.isEmpty {
                ContentUnavailableView {
                    Label("No matching downloads", systemImage: "magnifyingglass").zoomedFont(.title3)
                }
            }
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) { filters(DownloadsFilter.threads(scoped)) }
            ToolbarItem(placement: .primaryAction) {
                Button(String(localized: "Clear List"), systemImage: "trash") { model.downloads.hide(shown.map(\.id)) }
                    .disabled(shown.isEmpty)
                    .help(String(localized: "Clear List"))
                    .accessibilityIdentifier("downloads.clear")
            }
        }
        .navigationTitle("Downloads")
        .navigationBarTitleDisplayMode(.inline)
        .alert(failure ?? "", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button(String(localized: "OK"), role: .cancel) {}
        }
        #if os(iOS)
        .fullScreenCover(item: $previewed) { item in
            QuickLookPreview(url: item.url) { previewed = nil }
                .ignoresSafeArea()
        }
        #endif
    }

    private func filters(_ threads: [DownloadsFilter.Thread]) -> some View {
        Menu {
            Picker(selection: $filter.kind) {
                Text("All Types").tag(DownloadEntry.Kind?.none)
                Text("Images").tag(DownloadEntry.Kind?.some(.images))
                Text("Documents").tag(DownloadEntry.Kind?.some(.documents))
                Text("Other").tag(DownloadEntry.Kind?.some(.other))
            } label: {
                Text("File Type")
            }
            .pickerStyle(.menu)
            Picker(selection: $filter.convId) {
                Text("All Conversations").tag(String?.none)
                ForEach(threads) { thread in Text(verbatim: thread.title).tag(String?.some(thread.id)) }
            } label: {
                Text("Conversation")
            }
            .pickerStyle(.menu)
            Toggle(String(localized: "Include My Files"), isOn: $filter.includeMine)
        } label: {
            Label(String(localized: "Filter"), systemImage: filter == DownloadsFilter(query: filter.query)
                ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
        }
        .help(String(localized: "Filter"))
        .accessibilityIdentifier("downloads.filter")
    }

    private func row(_ entry: DownloadEntry) -> some View {
        Button { openFile(entry) } label: { DownloadRow(model: model, entry: entry).contentShape(.rect) }
            .buttonStyle(.plain)
            .modifier(AttachmentDrag(url: entry.exists ? entry.url : nil, name: entry.name))
            .contextMenu { menu(entry) }
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                Button(String(localized: "Remove from List"), systemImage: "minus.circle", role: .destructive) {
                    model.downloads.hide([entry.id])
                }
            }
            .accessibilityIdentifier("downloads.row.\(entry.id)")
    }

    @ViewBuilder private func menu(_ entry: DownloadEntry) -> some View {
        if entry.exists {
            Button(String(localized: "Open"), systemImage: "doc.text.magnifyingglass") { openFile(entry) }
            #if os(macOS)
            AttachmentFileMenu(model: model, attachment: entry.attachment, url: entry.url) { failure = $0 }
            Button(String(localized: "Copy Path"), systemImage: "doc.on.doc") { AttachmentFileActions.copyPath(entry.url) }
            #else
            ShareLink(item: entry.url) { Label(String(localized: "Share"), systemImage: "square.and.arrow.up") }
            #endif
        } else {
            Button(String(localized: "Download Again"), systemImage: "arrow.down.circle") { model.fetch(entry.attachment) }
                .disabled(!model.attachmentsAvailable)
        }
        Button(String(localized: "Go to Message"), systemImage: "bubble.left") { open(entry.convId, entry.messageId) }
        Divider()
        Button(String(localized: "Remove from List"), systemImage: "minus.circle") { model.downloads.hide([entry.id]) }
    }

    private func openFile(_ entry: DownloadEntry) {
        guard entry.exists else { return }
        #if os(macOS)
        AttachmentFileActions.open(entry.url)
        #else
        previewed = Previewed(id: entry.id, url: entry.url)
        #endif
    }
}

private struct DownloadRow: View {
    let model: AppModel
    let entry: DownloadEntry
    @ScaledMetric(relativeTo: .title2) private var thumbnailSide: CGFloat = 40
    @Environment(\.textZoom) private var zoom

    var body: some View {
        let progress = model.transfers.progress[entry.id]
        HStack(spacing: LayoutMetrics.inner) {
            Group {
                if let progress {
                    ProgressView(value: progress).progressViewStyle(.circular).controlSize(.small)
                } else if entry.exists {
                    FileThumbnail(url: entry.url, side: thumbnailSide * zoom)
                } else {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(YorozuPalette.warning)
                }
            }
            .textStyle(.title2)
            .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: LayoutMetrics.hair) {
                Text(entry.name).lineLimit(1).truncationMode(.middle)
                Text(verbatim: detail).textStyle(.caption).foregroundStyle(.secondary).lineLimit(2)
                if !entry.exists {
                    Text("File missing").textStyle(.caption).foregroundStyle(YorozuPalette.warning)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !entry.exists, progress == nil {
                Button(String(localized: "Download Again")) { model.fetch(entry.attachment) }
                    .buttonStyle(.borderless)
                    .disabled(!model.attachmentsAvailable)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var detail: String {
        var parts = [AttachmentStaging.Failure.format(entry.attachment.size),
            entry.downloadedAt.formatted(date: .abbreviated, time: .shortened), entry.title]
        if entry.sender == .user { parts.append(String(localized: "Sent by you")) }
        return parts.joined(separator: " · ")
    }
}
