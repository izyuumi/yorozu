#if os(macOS)
import ImageIO
import Quartz
import QuickLookThumbnailing
import SwiftUI
import UniformTypeIdentifiers
import YorozuWire

extension EnvironmentValues {
    @Entry var composerWindow = UUID()
}

struct PageDetail: View {
    let model: AppModel
    let detail: SplitPanes.Detail
    let width: CGFloat
    let open: (_ convId: String, _ automation: CronJob?) -> Void

    var body: some View {
        switch detail {
        case .download(let id):
            if let entry = model.downloadEntries.first(where: { $0.id == id }) {
                DownloadDetail(model: model, entry: entry, width: width, open: open).id(id)
            } else {
                empty
            }
        case .automation(let id):
            if let job = model.crons?.first(where: { $0.id == id }) {
                AutomationDetail(model: model, job: job, width: width, open: open)
            } else {
                empty
            }
        case .chat, .empty:
            empty
        }
    }

    private var empty: some View {
        Text("No Selection")
            .textStyle(.title3)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityIdentifier("page.empty")
            .toolbar {
                DetailTitle(text: "", columnWidth: width)
                ToolbarItem(placement: .primaryAction) { NewConversationButton { open(model.newConversationId(), nil) } }
            }
    }
}

struct GrayRowSelection: ViewModifier {
    let selected: Bool

    func body(content: Content) -> some View {
        content
            .background { TableHighlightOff() }
            .listRowBackground(
                RoundedRectangle(cornerRadius: LayoutMetrics.rowSelectionRadius, style: .continuous)
                    .fill(selected ? Color(nsColor: .unemphasizedSelectedContentBackgroundColor) : .clear)
                    .padding(.horizontal, LayoutMetrics.rowSelectionInset))
    }
}

private struct TableHighlightOff: NSViewRepresentable {
    final class Probe: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            apply()
        }

        func apply() {
            var view = superview
            while let current = view, !(current is NSTableView) { view = current.superview }
            guard let table = view as? NSTableView, table.selectionHighlightStyle != .none else { return }
            table.selectionHighlightStyle = .none
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeNSView(context: Context) -> Probe { Probe() }

    func updateNSView(_ probe: Probe, context: Context) { probe.apply() }
}

struct NewConversationButton: View {
    let action: () -> Void

    var body: some View {
        Button(String(localized: "New Conversation"), systemImage: "square.and.pencil", action: action)
            .keyboardShortcut("n")
            .help(String(localized: "New Conversation"))
            .accessibilityIdentifier("conversations.new")
    }
}

private extension View {
    func newConversationShortcut(_ action: @escaping () -> Void) -> some View {
        background {
            Button(String(localized: "New Conversation"), action: action)
                .keyboardShortcut("n")
                .opacity(0)
                .accessibilityHidden(true)
        }
    }
}

private struct DownloadDetail: View {
    let model: AppModel
    let entry: DownloadEntry
    let width: CGFloat
    let open: (_ convId: String, _ automation: CronJob?) -> Void

    @State private var refusal: String?
    @Environment(\.composerWindow) private var window

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .toolbar {
                DetailTitle(text: entry.name, columnWidth: width, buttons: entry.exists ? 3 : 1)
                if entry.exists {
                    ToolbarItemGroup(placement: .primaryAction) {
                        Button(String(localized: "Open"), systemImage: "arrow.up.forward.app") { AttachmentFileActions.open(entry.url) }
                            .help(String(localized: "Open"))
                            .accessibilityIdentifier("downloads.open")
                        ShareLink(item: entry.url) { Label(String(localized: "Share"), systemImage: "square.and.arrow.up") }
                            .help(String(localized: "Share"))
                            .accessibilityIdentifier("downloads.share")
                        Button(String(localized: "New Chat with This File"), systemImage: "square.and.pencil", action: newChat)
                            .disabled(!model.attachmentsAvailable)
                            .help(String(localized: "New Chat with This File"))
                            .accessibilityIdentifier("downloads.newChat")
                    }
                } else {
                    ToolbarItem(placement: .primaryAction) { NewConversationButton(action: newConversation) }
                }
            }
            .background { if entry.exists { Color.clear.newConversationShortcut(newConversation) } }
            .alert(String(localized: "Can’t attach"), isPresented: Binding(get: { refusal != nil }, set: { if !$0 { refusal = nil } })) {
                Button(String(localized: "OK"), role: .cancel) {}
            } message: {
                Text(refusal ?? "")
            }
    }

    @ViewBuilder private var content: some View {
        if let progress = model.transfers.progress[entry.id] {
            ProgressView(value: progress).progressViewStyle(.circular)
        } else if entry.exists {
            FilePreview(entry: entry)
        } else {
            ContentUnavailableView {
                Label("File missing", systemImage: "exclamationmark.triangle").zoomedFont(.title3)
            } description: {
                if let failure = model.transfers.failures[entry.id] { Text(failure).zoomedFont() }
            } actions: {
                Button(String(localized: "Download Again")) { model.fetch(entry.attachment) }
                    .disabled(!model.attachmentsAvailable)
            }
        }
    }

    private func newConversation() { open(model.newConversationId(), nil) }

    private func newChat() {
        do { open(try model.newConversation(attaching: entry, in: window), nil) } catch { refusal = error.localizedDescription }
    }
}

private struct FilePreview: View {
    private enum Content { case image(CGImage), quickLook, info }

    let entry: DownloadEntry
    @State private var content: Content?
    @Environment(\.displayScale) private var scale

    var body: some View {
        Group {
            switch content {
            case .image(let image):
                Image(image, scale: scale, label: Text(entry.name))
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: CGFloat(image.width) / scale, maxHeight: CGFloat(image.height) / scale)
                    .modifier(AttachmentDrag(url: entry.url, name: entry.name))
                    .padding(LayoutMetrics.gutter)
            case .quickLook:
                QuickLookView(url: entry.url)
            case .info:
                FileInfo(entry: entry)
            case nil:
                Color.clear
            }
        }
        .task(id: entry.url) {
            let url = entry.url
            if entry.kind == .images, let image = await Task.detached(operation: { Self.still(url) }).value {
                content = .image(image)
            } else {
                content = await Self.rendersInQuickLook(url) ? .quickLook : .info
            }
        }
    }

    nonisolated private static func still(_ url: URL) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(source) == 1 else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 4096,
        ] as CFDictionary)
    }

    private static func rendersInQuickLook(_ url: URL) async -> Bool {
        if let type = (try? url.resourceValues(forKeys: [.contentTypeKey]))?.contentType,
           [UTType.text, .pdf, .audiovisualContent, .image].contains(where: type.conforms) { return true }
        let request = QLThumbnailGenerator.Request(fileAt: url, size: CGSize(width: 128, height: 128), scale: 1, representationTypes: .thumbnail)
        return (try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request)) != nil
    }
}

private struct QuickLookView: NSViewRepresentable {
    let url: URL

    func makeNSView(context: Context) -> QLPreviewView {
        let view = QLPreviewView(frame: .zero, style: .normal) ?? QLPreviewView()
        view.shouldCloseWithWindow = false
        view.previewItem = url as NSURL
        return view
    }

    func updateNSView(_ view: QLPreviewView, context: Context) {
        if view.previewItem?.previewItemURL != url { view.previewItem = url as NSURL }
    }

    static func dismantleNSView(_ view: QLPreviewView, coordinator: ()) { view.close() }
}

private struct FileInfo: View {
    let entry: DownloadEntry
    @ScaledMetric(relativeTo: .title2) private var iconSide: CGFloat = 72
    @Environment(\.textZoom) private var zoom

    var body: some View {
        VStack(spacing: LayoutMetrics.stack) {
            Image(nsImage: NSWorkspace.shared.icon(forFile: entry.url.path))
                .resizable()
                .frame(width: iconSide * zoom, height: iconSide * zoom)
                .accessibilityHidden(true)
            Text(entry.name).textStyle(.headline).multilineTextAlignment(.center)
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: LayoutMetrics.stack, verticalSpacing: LayoutMetrics.tight) {
                row(String(localized: "Size"), AttachmentStaging.Failure.format(entry.attachment.size))
                row(String(localized: "File Type"), type)
                row(String(localized: "Downloaded"), entry.downloadedAt.formatted(date: .abbreviated, time: .shortened))
                row(String(localized: "Conversation"), entry.title)
            }
        }
        .padding(LayoutMetrics.section)
        .modifier(AttachmentDrag(url: entry.url, name: entry.name))
    }

    private var type: String {
        (try? entry.url.resourceValues(forKeys: [.localizedTypeDescriptionKey]))?.localizedTypeDescription ?? entry.attachment.mime
    }

    private func row(_ label: String, _ value: String) -> some View {
        GridRow {
            Text(label).foregroundStyle(.secondary).gridColumnAlignment(.trailing)
            Text(value).textSelection(.enabled)
        }
        .zoomedFont()
    }
}

private struct AutomationDetail: View {
    let model: AppModel
    let job: CronJob
    let width: CGFloat
    let open: (_ convId: String, _ automation: CronJob?) -> Void

    var body: some View {
        Form {
            Section {
                row(String(localized: "Schedule"), job.localizedScheduleText)
                row(String(localized: "Status"), job.enabled ? String(localized: "Enabled") : String(localized: "Disabled"))
                if job.enabled, let next = job.nextRunAt { row(String(localized: "Next Run"), Self.date(next)) }
                if let lastRun { row(String(localized: "Last Run"), lastRun) }
                if let convId = job.convId {
                    LabeledContent(String(localized: "Conversation")) {
                        Button(model.conversations[convId]?.displayTitle ?? String(localized: "Open Conversation")) { open(convId, nil) }
                            .buttonStyle(.link)
                            .accessibilityIdentifier("crons.conversation")
                    }
                }
            }
            if job.lastStatus == "error" {
                Section {
                    Text(job.lastError ?? String(localized: "No error message.")).textSelection(.enabled)
                } header: {
                    Text("Last Error").zoomedFont(.headline)
                }
            }
        }
        .formStyle(.grouped)
        .zoomedFont()
        .toolbar {
            DetailTitle(text: job.name, columnWidth: width, buttons: job.convId == nil ? 1 : 2)
            ToolbarItemGroup(placement: .primaryAction) {
                if let convId = job.convId {
                    Button(String(localized: "Open Conversation"), systemImage: "bubble.left") { open(convId, nil) }
                        .help(String(localized: "Open Conversation"))
                        .accessibilityIdentifier("crons.open")
                }
                Button(String(localized: "Edit in Chat"), systemImage: "square.and.pencil") { open(model.newConversationId(), job) }
                    .help(String(localized: "Edit in Chat"))
                    .accessibilityIdentifier("crons.edit")
            }
        }
        .newConversationShortcut { open(model.newConversationId(), nil) }
    }

    private var lastRun: String? {
        let status: String? = switch job.lastStatus {
        case "ok": String(localized: "Succeeded")
        case "error": String(localized: "Failed")
        case "skipped": String(localized: "Skipped")
        default: nil
        }
        let parts = [status, job.lastRunAt.map(Self.date)].compactMap(\.self)
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func row(_ label: String, _ value: String) -> some View {
        LabeledContent(label) { Text(value).textSelection(.enabled) }
    }

    private static func date(_ ms: Int64) -> String {
        Date(timeIntervalSince1970: TimeInterval(ms) / 1000).formatted(date: .abbreviated, time: .shortened)
    }
}
#endif
