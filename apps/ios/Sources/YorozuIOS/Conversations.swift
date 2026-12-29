import SwiftUI
import TipKit
import YorozuWire

struct ConversationsView: View {
    private enum Pane: Hashable { case chat(String), crons, downloads }

    let model: AppModel
    @Binding var selection: String?
    #if os(macOS)
    @Binding var source: ChatSource
    var shown = true
    #else
    @Binding var section: HomeView.Section
    #endif
    let showsCrons: Bool
    var openBeside: ((String) -> Void)?
    var side: (String) -> PaneSide? = { _ in nil }
    var dragStarted: () -> Void = {}
    @State private var showingSettings = false
    @AppStorage(VoiceModel.enabledKey) private var voiceEnabled = false
    #if os(iOS)
    @State private var showingArchived = false
    #endif
    #if os(macOS)
    @AppStorage(DeviceFilter.key) private var storedFilter = ""
    @State private var kept: String?
    #else
    @State private var mode = ThreadViewMode.all
    #endif
    @State private var organizing: Conversation?
    @State private var sectionName = ""
    @State private var renaming: Conversation?
    @State private var newTitle = ""
    @State private var deleting: Conversation?
    #if DEBUG
    @State private var query = PreviewScene.searchQuery ?? ""
    #else
    @State private var query = ""
    #endif
    @State private var found: ConversationSearch.Result?
    @State private var foundQuery = ""

    private struct SearchInput: Equatable {
        let query: String
        let revision: Int?
        let active: Bool
    }

    private var active: Bool {
        #if os(macOS)
        shown
        #else
        true
        #endif
    }

    var body: some View {
        #if os(iOS)
        list.sheet(isPresented: $showingSettings) { SettingsSheet(model: model) }
            .task { await AppStoreUpdate.shared.check(isDemo: model.isDemo) }
        #else
        list
        #endif
    }

    #if os(macOS)
    private var filter: Binding<DeviceFilter> {
        Binding { DeviceFilter(rawValue: storedFilter) } set: { storedFilter = $0.rawValue }
    }

    private var mode: ThreadViewMode { filter.wrappedValue.mode(for: model.devices ?? []) }

    private var listed: [Conversation] {
        (source == .archived ? model.archivedList : model.list).filter(shows)
    }

    private var shows: (Conversation) -> Bool {
        ChatScope(source: source, devices: mode, kept: kept, selection: selection).includes
    }

    private var searched: [Conversation] { model.conversations.values.filter(shows) }

    private var pane: Binding<Pane?> {
        Binding { selection.map(Pane.chat) } set: { pane in
            guard case .chat(let convId) = pane else { return }
            kept = convId
            selection = convId
        }
    }
    #else
    private var listed: [Conversation] { model.list.filter(shows) }

    private var shows: (Conversation) -> Bool {
        let mode = mode
        return { mode.includes($0.originDeviceId) }
    }

    private var searched: [Conversation] { Array(model.conversations.values) }

    private var pane: Binding<Pane?> {
        Binding {
            guard showsCrons else { return selection.map(Pane.chat) }
            switch section {
            case .crons: return .crons
            case .downloads: return .downloads
            case .chats: return selection.map(Pane.chat)
            }
        } set: { pane in
            switch pane {
            case .crons: section = .crons
            case .downloads: section = .downloads
            case .chat(let convId):
                section = .chats
                selection = convId
            case nil:
                section = .chats
                selection = nil
            }
        }
    }
    #endif

    private var usesListSelection: Bool { showsCrons || openBeside != nil }

    private var list: some View {
        let conversations = listed
        let shows = shows
        return List(selection: usesListSelection ? pane : nil) {
            #if os(iOS)
            if model.isDemo {
                Label(String(localized: "Demo"), systemImage: "play.rectangle")
                    .textStyle(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("demo.indicator")
            }
            if let update = AppStoreUpdate.shared.available {
                Section {
                    HStack {
                        Link(destination: update.url) {
                            Label(String(localized: "Yorozu \(update.version) is available"), systemImage: "arrow.down.circle")
                        }
                        Spacer()
                        Button(String(localized: "Dismiss"), systemImage: "xmark") { AppStoreUpdate.shared.dismiss() }
                            .labelStyle(.iconOnly)
                            .buttonStyle(.borderless)
                            .foregroundStyle(.secondary)
                    }
                    .textStyle(.subheadline)
                }
            }
            #endif
            if let problem {
                Section {
                    Label { Text(problem) } icon: {
                        Image(systemName: "exclamationmark.triangle").foregroundStyle(YorozuPalette.warning)
                    }
                    .zoomedFont()
                    Button(String(localized: "Pair Again")) { model.unpair() }
                        .zoomedFont()
                }
            }
            if let found {
                ForEach(found.groups.filter { model.conversations[$0.convId].map(shows) == true }) { group in
                    Section {
                        ForEach(group.hits) { hit in
                            Button {
                                model.requestedMessage = hit.messageId.map { AppModel.MessageRequest(convId: hit.convId, messageId: $0) }
                                pane.wrappedValue = .chat(hit.convId)
                            } label: {
                                SearchHitRow(hit: hit)
                            }
                            .foregroundStyle(.primary)
                            #if os(macOS)
                            .buttonStyle(.plain)
                            #endif
                            .accessibilityIdentifier("search.result.\(hit.id)")
                        }
                    } header: {
                        HStack(alignment: .firstTextBaseline) {
                            Text(group.title).lineLimit(1)
                            if group.archived {
                                Spacer(minLength: LayoutMetrics.inner)
                                Label(String(localized: "Archived"), systemImage: "archivebox").textStyle(.caption)
                            }
                        }
                        .zoomedFont(.subheadline)
                    }
                }
            } else {
                #if os(macOS)
                threadRows(conversations)
                #else
                if showsCrons {
                    Label(String(localized: "Automations"), systemImage: "clock").zoomedFont().tag(Pane.crons)
                    Label(String(localized: "Downloads"), systemImage: "arrow.down.circle").zoomedFont().tag(Pane.downloads)
                }
                threadRows(conversations)
                let archived = model.archivedList.filter { mode.includes($0.originDeviceId) }
                if !archived.isEmpty {
                    Section {
                        Button {
                            withAnimation { showingArchived.toggle() }
                        } label: {
                            Label {
                                Text("Archived")
                            } icon: {
                                Image(systemName: "archivebox")
                            }
                            .badge(archived.count)
                        }
                        .zoomedFont()
                        .foregroundStyle(.primary)
                        .accessibilityValue(showingArchived ? Text("Shown") : Text("Hidden"))
                        .accessibilityIdentifier("conversations.archived")
                        if showingArchived, mode != .sections, mode != .devices { ForEach(archived, content: row) }
                    }
                    if showingArchived, mode == .sections || mode == .devices {
                        threadRows(archived)
                    }
                }
                #endif
            }
        }
        .font(nil)
        #if os(macOS)
        .safeAreaInset(edge: .top, spacing: 0) {
            SearchField(text: $query, prompt: String(localized: "Search Conversations"))
                .padding(.horizontal, LayoutMetrics.stack)
                .padding(.vertical, LayoutMetrics.inner)
                .background(.background)
        }
        #else
        .searchable(text: $query, prompt: Text("Search Conversations"))
        #endif
        .task(id: SearchInput(query: query, revision: !active || ConversationSearch(query).isEmpty ? nil : ConversationSearch.revision(searched), active: active)) {
            guard active else { return }
            let search = ConversationSearch(query)
            guard !search.isEmpty else {
                found = nil
                return
            }
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            let conversations = searched
            let worker = Task.detached(priority: .userInitiated) { search.run(conversations) }
            let result = await withTaskCancellationHandler { await worker.value } onCancel: { worker.cancel() }
            guard !Task.isCancelled else { return }
            found = result
            foundQuery = query
        }
        .alert(Self.newSectionTitle, isPresented: Binding(get: { organizing != nil }, set: { if !$0 { organizing = nil } }), presenting: organizing) { conversation in
            TextField(String(localized: "Section name"), text: $sectionName)
            Button(String(localized: "Save")) { model.setSection(conversation.id, to: sectionName) }
            Button(String(localized: "Cancel"), role: .cancel) {}
        }
        .alert(String(localized: "Rename Conversation"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
            presenting: renaming) { conversation in
            TextField(String(localized: "Title"), text: $newTitle)
                .accessibilityIdentifier("conversations.rename.field")
            Button(String(localized: "Rename")) { model.rename(conversation.id, to: newTitle) }
            Button(String(localized: "Cancel"), role: .cancel) {}
        } message: { _ in
            Text("Leave it empty to use the automatic title.")
        }
        .confirmationDialog(String(localized: "Delete this conversation?"),
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible, presenting: deleting) { conversation in
            Button(String(localized: "Delete"), role: .destructive) {
                let succeeded = model.delete(conversation.id)
                selection = ConversationActions.selectionAfterConfirmedDelete(
                    selection: selection, deletedId: conversation.id, succeeded: succeeded)
            }
        } message: { _ in
            Text("It is deleted on the host and on every device, with its history.")
        }
        .overlay {
            if let found {
                #if os(macOS)
                let empty = !found.groups.contains { model.conversations[$0.convId].map(shows) == true }
                #else
                let empty = found.groups.isEmpty
                #endif
                if empty { ContentUnavailableView.search(text: foundQuery).zoomedFont() }
            } else if emptySource {
                ContentUnavailableView(String(localized: "No Chats"), systemImage: "bubble.left.and.bubble.right").zoomedFont()
            } else if conversations.isEmpty && model.archivedList.isEmpty {
                ContentUnavailableView {
                    Label("No conversations yet", systemImage: "bubble.left.and.bubble.right").zoomedFont(.title3)
                } description: {
                    Text("Start one with the compose button.").zoomedFont()
                }
            }
        }
        #if os(macOS)
        .background { if shown { Color.clear.navigationTitle(source.title).navigationSubtitleIfAvailable(subtitle) } }
        .onChange(of: source) { kept = nil }
        .onChange(of: selection) { kept = ChatScope.kept(kept, after: selection) }
        #else
        .navigationTitle("Chats")
        #endif
        .navigationBarTitleDisplayMode(.inline)
        .statusBanner(StatusBanner(model: model, convId: nil), model: model, announces: active)
        #if os(iOS)
        .navigationSubtitleIfAvailable(subtitle)
        #endif
        .toolbar {
            #if os(iOS)
            ToolbarItem(placement: .topBarLeading) {
                Button(String(localized: "Settings"), systemImage: "gearshape") { showingSettings = true; VoiceSetupTip().invalidate(reason: .actionPerformed) }
                    .accessibilityIdentifier("conversations.settings")
                    .popoverTip(VoiceSetup.supported && !voiceEnabled ? VoiceSetupTip() : nil)
            }
            #endif
            #if os(macOS)
            if shown, let devices = model.devices, DeviceFilter.available(for: devices) {
                ToolbarItem { DeviceFilterButton(filter: filter, devices: devices) }
            }
            #else
            ToolbarItem(placement: .primaryAction) {
                ThreadFilter(mode: $mode, devices: model.devices ?? [])
                    .labelStyle(.iconOnly)
            }
            ToolbarItem(placement: .primaryAction) { compose }
            #endif
        }
    }

    @ViewBuilder private func threadRows(_ conversations: [Conversation]) -> some View {
        let (pinned, rest) = conversations.pinnedApart
        if mode == .sections || mode == .devices {
            ForEach(mode.threads(pinned + rest, devices: model.devices ?? [])) { group in
                Section {
                    ForEach(group.rows, content: row)
                } header: {
                    Text(group.title ?? "").zoomedFont(.subheadline)
                }
            }
        } else {
            if !pinned.isEmpty {
                Section {
                    ForEach(pinned, content: row)
                } header: {
                    Text("Pinned").zoomedFont(.subheadline)
                }
            }
            Section {
                ForEach(rest, content: row)
            } header: {
                #if os(iOS)
                if showsCrons || !pinned.isEmpty { Text("Chats").zoomedFont(.subheadline) }
                #endif
            }
        }
    }

    private var subtitle: String {
        #if os(macOS)
        if model.isDemo { return String(localized: "Demo") }
        #endif
        return model.outage != nil ? "" : model.state.label
    }

    private var emptySource: Bool {
        #if os(macOS)
        listed.isEmpty && !(model.list.isEmpty && model.archivedList.isEmpty)
        #else
        false
        #endif
    }

    #if os(macOS)
    private static let sectionMenuTitle = String(localized: "Move to Section")
    private static let newSectionTitle = String(localized: "New Section")
    #else
    private static let sectionMenuTitle = "Thread Section"
    private static let newSectionTitle = "Thread Section"
    #endif

    private func sectionMenu(_ conversation: Conversation) -> some View {
        Menu(Self.sectionMenuTitle, systemImage: "folder") {
            Button(String(localized: "New Section…")) {
                sectionName = ""
                organizing = conversation
            }
            if conversation.section != nil {
                Button(String(localized: "Remove from Section")) { model.setSection(conversation.id, to: "") }
            }
            ForEach(model.sections, id: \.self) { name in
                Button(name, systemImage: conversation.section == name ? "checkmark" : "folder") {
                    model.setSection(conversation.id, to: name)
                }
            }
        }
    }

    #if os(iOS)
    private var compose: some View {
        Button(String(localized: "New Conversation"), systemImage: "square.and.pencil") { pane.wrappedValue = .chat(model.newConversationId()) }
            .keyboardShortcut("n")
            .help(String(localized: "New Conversation"))
            .accessibilityIdentifier("conversations.new")
    }
    #endif

    private func row(_ conversation: Conversation) -> some View {
        let archived = conversation.archived == true
        let archive = Button(archived ? String(localized: "Unarchive") : String(localized: "Archive"),
            systemImage: archived ? "tray.and.arrow.up" : "archivebox") {
            if !archived, selection == conversation.id { selection = nil }
            model.setArchived(conversation.id, !archived)
        }
        let pinned = conversation.pinnedAt != nil
        let pin = Button(pinned ? String(localized: "Unpin") : String(localized: "Pin"), systemImage: pinned ? "pin.slash" : "pin") {
            withAnimation { model.setPinned(conversation.id, !pinned) }
        }
        let delete = { (title: String) in Button(title, systemImage: "trash", role: .destructive) { deleting = conversation } }
        let label = ConversationRow(conversation: conversation, typing: model.typing.contains(conversation.id), side: side(conversation.id))
        return Group {
            if usesListSelection {
                #if os(iOS)
                if openBeside != nil { label.conversationDrag(conversation.id, started: dragStarted) } else { label }
                #else
                label.conversationDrag(conversation.id, started: dragStarted)
                #endif
            } else {
                Button { selection = conversation.id } label: { label }
                    .foregroundStyle(.primary)
            }
        }
            .tag(Pane.chat(conversation.id))
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                ReadMarkButton(model: model, conversation: conversation)
                if !archived { pin.tint(.orange).disabled(!model.canPatch) }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                ForEach(ConversationActions.trailingSwipe(archived: archived), id: \.self) { action in
                    switch action {
                    case .archive, .unarchive: archive.tint(.indigo).disabled(!model.canPatch)
                    case .delete: delete(String(localized: "Delete")).disabled(!model.canPatch)
                    }
                }
            }
            .contextMenu {
                if let openBeside, side(conversation.id) == nil {
                    Button(String(localized: "Open Beside"), systemImage: "rectangle.split.2x1") { openBeside(conversation.id) }
                    Divider()
                }
                ReadMarkButton(model: model, conversation: conversation)
                Group {
                    if !archived { pin }
                    sectionMenu(conversation).disabled(!model.canOrganize)
                    Button(String(localized: "Rename…"), systemImage: "pencil") {
                        newTitle = conversation.title ?? ""
                        renaming = conversation
                    }
                    ForEach(ConversationActions.menu(archived: archived), id: \.self) { action in
                        switch action {
                        case .archive, .unarchive: archive
                        case .delete:
                            Divider()
                            delete(String(localized: "Delete…"))
                        }
                    }
                }
                .disabled(!model.canPatch)
            }
    }

    private var problem: String? {
        switch model.state {
        case .unpaired: String(localized: "The host removed this device. Pair again to keep chatting.")
        case .updateRequired: String(localized: "The host speaks a newer version. Update Yorozu.")
        default: nil
        }
    }
}

private struct ReadMarkButton: View {
    let model: AppModel
    let conversation: Conversation

    var body: some View {
        if conversation.latestReply != nil {
            let unread = conversation.unreadCount > 0
            Button(unread ? String(localized: "Mark as Read") : String(localized: "Mark as Unread"),
                systemImage: unread ? "envelope.open" : "envelope.badge") {
                if unread { model.markRead(conversation.id, explicit: true) } else { model.markUnread(conversation.id) }
            }
            .tint(.blue)
        }
    }
}

private struct ConversationRow: View {
    let conversation: Conversation
    let typing: Bool
    let side: PaneSide?

    var body: some View {
        #if os(macOS)
        let pinned = conversation.pinnedAt != nil
        HStack(alignment: .firstTextBaseline, spacing: LayoutMetrics.inner) {
            Image(systemName: "circle.fill")
                .textStyle(.caption2)
                .foregroundStyle(dot ?? .clear)
                .accessibilityLabel(Text("Pinned"))
                .accessibilityHidden(!pinned)
            VStack(alignment: .leading, spacing: LayoutMetrics.hair) {
                HStack(alignment: .firstTextBaseline, spacing: LayoutMetrics.inner) {
                    Text(conversation.displayTitle)
                        .bold(conversation.unreadCount > 0)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    Text(Self.relativeTime(conversation.updatedAt))
                        .textStyle(.caption)
                        .foregroundStyle(.secondary)
                }
                preview
            }
        }
        .padding(.vertical, LayoutMetrics.tight)
        .zoomedFont()
        .accessibilityElement(children: .combine)
        .accessibilityValue(status)
        #else
        VStack(alignment: .leading, spacing: LayoutMetrics.hair) {
            HStack(alignment: .firstTextBaseline) {
                Text(conversation.displayTitle)
                    .bold(conversation.unreadCount > 0)
                    .lineLimit(1)
                Spacer(minLength: LayoutMetrics.inner)
                Text(Self.time(conversation.updatedAt))
                    .textStyle(.caption)
                    .foregroundStyle(.secondary)
                if let dot { Image(systemName: "circle.fill").textStyle(.caption2).foregroundStyle(dot) }
                if let side {
                    Image(systemName: side == .left ? "rectangle.lefthalf.filled" : "rectangle.righthalf.filled")
                        .textStyle(.caption)
                        .foregroundStyle(.tint)
                        .accessibilityLabel(side == .left ? Text("Open on the left") : Text("Open on the right"))
                }
            }
            preview
        }
        .zoomedFont()
        .accessibilityElement(children: .combine)
        .accessibilityValue(status)
        #endif
    }

    private var preview: some View {
        Group {
            if typing {
                Text("Typing…").foregroundStyle(.tint)
            } else {
                Text(conversation.lastText)
            }
        }
        .textStyle(.subheadline)
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }

    private var status: Text {
        conversation.needsAttention ? Text("Needs attention") : conversation.unreadCount > 0 ? Text("Unread") : Text("")
    }

    #if os(macOS)
    static func relativeTime(_ ms: Int64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
        let calendar = Calendar.current
        if calendar.isDateInYesterday(date) {
            let formatter = DateFormatter()
            formatter.dateStyle = .medium
            formatter.doesRelativeDateFormatting = true
            return formatter.string(from: date)
        }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: .now)).day ?? 0
        return (2...6).contains(days) ? date.formatted(.dateTime.weekday(.wide)) : time(ms)
    }
    #endif

    private var dot: Color? {
        if conversation.needsAttention { return .orange }
        return conversation.unreadCount > 0 ? .blue : nil
    }

    static func time(_ ms: Int64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
        return Calendar.current.isDateInToday(date) ? date.formatted(date: .omitted, time: .shortened) : date.formatted(date: .abbreviated, time: .omitted)
    }
}

private struct SearchHitRow: View {
    let hit: ConversationSearch.Hit
    @Environment(\.accent) private var accent

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(snippet).lineLimit(2)
            Spacer(minLength: LayoutMetrics.inner)
            Text(ConversationRow.time(hit.ts))
                .textStyle(.caption)
                .foregroundStyle(.secondary)
        }
        .zoomedFont()
        .accessibilityElement(children: .combine)
    }

    private var snippet: AttributedString {
        var text = AttributedString(hit.snippet)
        for range in hit.highlights {
            guard let range = Range(range, in: text) else { continue }
            text[range].inlinePresentationIntent = .stronglyEmphasized
            text[range].foregroundColor = accent.tint
        }
        return text
    }
}

#if os(iOS)
struct ThreadFilter: View {
    @Binding var mode: ThreadViewMode
    let devices: [DeviceInfo]

    private var label: String {
        switch mode {
        case .all: "All chats"
        case .sections: "Sectioned by folder"
        case .devices: "Sectioned by device"
        case .only(let ids): ids.sorted().map { devices.label($0) }.joined(separator: ", ")
        }
    }

    var body: some View {
        Menu {
            Button("All") { mode = .all }
            Button("Sectioned by folder") { mode = .sections }
            Button("Sectioned by device") { mode = .devices }
            Section("Started on") {
                ForEach(devices) { device in
                    Toggle(isOn: Binding(get: { mode != .all && mode != .sections && mode != .devices && mode.includes(device.id) },
                                         set: { _ in mode.toggle(device.id) })) {
                        Text(devices.label(device.id) + (device.current ? " (This Device)" : ""))
                    }
                }
            }
        } label: {
            Label(label, systemImage: mode == .all ? "line.3.horizontal.decrease.circle" : "line.3.horizontal.decrease.circle.fill")
                .lineLimit(1)
        }
        .help(label)
    }
}
#endif
