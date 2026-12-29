#if os(macOS)
import SwiftUI
import UniformTypeIdentifiers
import YorozuWire

struct SourceList: View {
    let model: AppModel
    @Binding var source: ChatSource
    @State private var renaming: String?
    @State private var newName = ""
    @State private var deleting: String?
    @State private var dropTarget: String?

    var body: some View {
        List(selection: Binding<ChatSource?>(get: { source }, set: { if let picked = $0 { source = picked } })) {
            row(.all)
            row(.unread)
            let sections = model.sections
            if !sections.isEmpty {
                Section {
                    ForEach(sections, id: \.self, content: sectionRow)
                } header: {
                    Text("Sections").zoomedFont(.subheadline)
                }
            }
            Section {
                row(.automations)
                row(.downloads)
                row(.archived)
            }
        }
        .listStyle(.sidebar)
        .alert(String(localized: "Rename Section"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
            presenting: renaming) { name in
            TextField(String(localized: "Section name"), text: $newName)
            Button(String(localized: "Rename")) {
                if let renamed = model.renameSection(name, to: newName), source == .section(name) { source = .section(renamed) }
            }
            Button(String(localized: "Cancel"), role: .cancel) {}
        }
        .confirmationDialog(String(localized: "Delete this section?"),
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible, presenting: deleting) { name in
            Button(String(localized: "Delete Section"), role: .destructive) { model.deleteSection(name) }
        } message: { _ in
            Text("Its chats are not deleted.")
        }
    }

    private func row(_ item: ChatSource) -> some View {
        Label {
            Text(item.title).lineLimit(1)
        } icon: {
            Image(systemName: item.symbol).foregroundStyle(item == source ? AnyShapeStyle(.tint) : AnyShapeStyle(.secondary))
        }
        .zoomedFont()
        .tag(item)
        .accessibilityIdentifier("source.\(item.rawValue)")
    }

    private func sectionRow(_ name: String) -> some View {
        row(.section(name))
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .background(.tint.opacity(dropTarget == name ? 0.2 : 0), in: RoundedRectangle(cornerRadius: LayoutMetrics.tight))
            .onDrop(of: [.yorozuConversation], isTargeted: Binding(get: { dropTarget == name }, set: { over in
                if over { dropTarget = name } else if dropTarget == name { dropTarget = nil }
            })) { drop($0, on: name) }
            .contextMenu {
                Group {
                    Button(String(localized: "Rename Section…"), systemImage: "pencil") {
                        newName = name
                        renaming = name
                    }
                    Button(String(localized: "Delete Section"), systemImage: "trash", role: .destructive) { deleting = name }
                }
                .disabled(!model.canOrganize)
            }
    }

    private func drop(_ providers: [NSItemProvider], on name: String) -> Bool {
        guard model.canOrganize, let provider = providers.first else { return false }
        _ = provider.loadDataRepresentation(forTypeIdentifier: UTType.yorozuConversation.identifier) { data, _ in
            guard let data, let convId = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor in model.setSection(convId, to: name) }
        }
        return true
    }
}

extension ChatSource {
    var title: String {
        switch self {
        case .all: String(localized: "All Chats")
        case .unread: String(localized: "Unread")
        case .section(let name): name
        case .automations: String(localized: "Automations")
        case .downloads: String(localized: "Downloads")
        case .archived: String(localized: "Archived")
        }
    }

    var symbol: String {
        switch self {
        case .all: "ellipsis.bubble"
        case .unread: "circle"
        case .section: "folder"
        case .automations: "clock"
        case .downloads: "arrow.down.circle"
        case .archived: "archivebox"
        }
    }
}

struct DetailTitle: ToolbarContent {
    let text: String
    let columnWidth: CGFloat
    var buttons = 1

    private var width: CGFloat {
        max(1, columnWidth - 2 * LayoutMetrics.gutter - CGFloat(buttons) * LayoutMetrics.detailToolbarButton)
    }

    var body: some ToolbarContent {
        if #available(macOS 26, *) {
            ToolbarItem { title }.sharedBackgroundVisibility(.hidden)
            ToolbarSpacer(.flexible)
        } else {
            ToolbarItem { title }
        }
    }

    private var title: some View {
        Text(text)
            .textStyle(.headline)
            .lineLimit(1)
            .padding(.leading, LayoutMetrics.inner)
            .frame(width: width, alignment: .leading)
            .help(text)
            .accessibilityAddTraits(.isHeader)
    }
}

struct SearchField: NSViewRepresentable {
    @Binding var text: String
    let prompt: String
    var identifier = "conversations.search"
    @Environment(\.textZoom) private var zoom

    final class Field: NSSearchField {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            refusesFirstResponder = true
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(500))
                self?.refusesFirstResponder = false
            }
        }

        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            guard isEnabled, event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command, event.charactersIgnoringModifiers == "f" else {
                return super.performKeyEquivalent(with: event)
            }
            return window?.makeFirstResponder(self) ?? false
        }
    }

    final class Coordinator: NSObject, NSSearchFieldDelegate {
        var text: Binding<String>
        init(text: Binding<String>) { self.text = text }
        func controlTextDidChange(_ notification: Notification) {
            if let field = notification.object as? NSSearchField { text.wrappedValue = field.stringValue }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(text: $text) }

    func makeNSView(context: Context) -> NSSearchField {
        let field = Field()
        field.delegate = context.coordinator
        field.placeholderString = prompt
        field.setAccessibilityIdentifier(identifier)
        return field
    }

    func updateNSView(_ field: NSSearchField, context: Context) {
        context.coordinator.text = $text
        field.font = .preferred(.body, zoom: zoom)
        if field.stringValue != text { field.stringValue = text }
        let enabled = context.environment.isEnabled
        if !enabled, field.currentEditor() != nil { field.window?.makeFirstResponder(nil) }
        field.isEnabled = enabled
    }
}

struct DeviceFilterButton: View {
    @Binding var filter: DeviceFilter
    let devices: [DeviceInfo]
    @State private var showing = false

    var body: some View {
        let on = filter.mode(for: devices) != .all
        Button(String(localized: "Filter"), systemImage: on ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle") {
            showing.toggle()
        }
        .labelStyle(.iconOnly)
        .help(String(localized: "Filter"))
        .accessibilityValue(on ? Text("On") : Text("Off"))
        .accessibilityIdentifier("conversations.filter")
        .popover(isPresented: $showing, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: LayoutMetrics.inner) {
                Text("Started on").textStyle(.subheadline).foregroundStyle(.secondary)
                ForEach(devices) { device in
                    Toggle(isOn: Binding(get: { filter.contains(device.id) }, set: { filter.set(device.id, $0) })) {
                        Text(device.current ? String(localized: "\(devices.label(device.id)) (This Device)") : devices.label(device.id))
                    }
                    .zoomedFont()
                }
            }
            .padding()
        }
    }
}
#endif
