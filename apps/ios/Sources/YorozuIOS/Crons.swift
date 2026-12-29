import SwiftUI
import YorozuWire

struct HomeView: View {
    typealias Section = HomeRoute.Section

    let model: AppModel
    #if os(macOS)
    let remoteHost: RemoteHostControl
    #endif

    @State private var route = HomeRoute()
    @State private var pair = ChatPair()
    @State private var blank: String?
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var windowWidth: CGFloat = 0
    @State private var dragging = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #else
    @AppStorage(ChatSource.key) private var storedSource = ChatSource.all
    @State private var detailWidth: CGFloat = 0
    @State private var pageItem: String?
    @State private var chatSource = ChatSource.all
    @State private var window = UUID()
    #endif

    var body: some View {
        Group {
            #if os(iOS)
            if showsSidebarPages { split } else { tabs }
            #else
            split
            #endif
        }
        .onChange(of: model.requestedConversation, initial: true) { _, convId in
            guard let convId else { return }
            #if os(iOS)
            route.openRequested(convId)
            #else
            open(convId, automation: nil)
            #endif
            model.requestedConversation = nil
        }
        .inAppNotices(model) { open($0, automation: nil) }
        .onChange(of: route.selection == nil && besideList, initial: true) { _, empty in
            guard empty else { return }
            Task { @MainActor in
                guard route.selection == nil, besideList, pair.partner == nil else { return }
                let convId = WireEvent.newId()
                blank = convId
                route.selection = convId
            }
        }
        .onChange(of: model.deleted) { _, convId in
            if convId != nil, pair.partner == convId { pair.close(pair.focusedSide == .left ? .right : .left, selection: &route.selection) }
            if convId != nil, route.selection == convId { route.selection = nil }
        }
        #if os(iOS)
        .onChange(of: route.selection) { old, new in
            dragging = false
            pair.selectionChanged(from: old, to: new, compact: sizeClass == .compact, selection: &route.selection)
        }
        .onChange(of: sizeClass) { _, size in
            if size == .compact, let blank, route.selection == blank, model.conversations[blank]?.items.isEmpty ?? true { route.selection = nil }
            pair.selectionChanged(from: nil, to: route.selection, compact: size == .compact, selection: &route.selection)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { windowWidth = $0 }
        #endif
    }

    private func side(_ convId: String) -> PaneSide? { pair.side(of: convId, selection: route.selection) }

    private var besideList: Bool {
        #if os(iOS)
        sizeClass != .compact
        #else
        true
        #endif
    }

    private var split: some View {
        #if os(iOS)
        NavigationSplitView(columnVisibility: $route.columns) {
            ConversationsView(model: model, selection: $route.selection, section: $route.section, showsCrons: showsSidebarPages,
                openBeside: { convId in withAnimation(reduceMotion ? nil : .snappy) { pair.openBeside(convId, selection: &route.selection) } }, side: side,
                dragStarted: { dragging = true })
                .toolbar(removing: route.ownsSidebarToggle ? .sidebarToggle : nil)
        } detail: {
            if showsSidebarPages, route.section == .crons {
                CronsView(model: model, open: open)
                    .modifier(SidebarToggleBar(columns: $route.columns, windowWidth: windowWidth))
            } else if showsSidebarPages, route.section == .downloads {
                DownloadsView(model: model, open: openMessage)
                    .modifier(SidebarToggleBar(columns: $route.columns, windowWidth: windowWidth))
            } else if route.selection != nil {
                ChatPairView(model: model, selection: $route.selection, pair: $pair, columns: $route.columns, dragging: $dragging,
                    windowWidth: windowWidth)
            } else {
                Color.clear
            }
        }
        #else
        NavigationSplitView(columnVisibility: $route.columns) {
            SourceList(model: model, source: source)
                .navigationSplitViewColumnWidth(min: LayoutMetrics.sourceMinWidth, ideal: LayoutMetrics.sourceIdealWidth,
                    max: LayoutMetrics.sourceMaxWidth)
        } content: {
            ZStack {
                ConversationsView(model: model, selection: $route.selection, source: listedSource, shown: panes.list == .chats, showsCrons: true)
                    .opacity(panes.list == .chats ? 1 : 0)
                    .disabled(panes.list != .chats)
                    .accessibilityHidden(panes.list != .chats)
                switch panes.list {
                case .automations: CronsView(model: model, selection: $pageItem, open: open)
                case .downloads: DownloadsView(model: model, selection: $pageItem, open: openMessage)
                case .chats: EmptyView()
                }
            }
            .navigationSplitViewColumnWidth(min: LayoutMetrics.sidebarMinWidth, ideal: LayoutMetrics.sidebarIdealWidth,
                max: LayoutMetrics.sidebarMaxWidth)
        } detail: {
            Group {
                if storedSource.isPage {
                    PageDetail(model: model, detail: panes.detail, width: detailWidth, open: open)
                } else {
                    Group {
                        if case .chat(let convId) = panes.detail {
                            ChatView(model: model, convId: convId).id(convId)
                        } else {
                            Color.clear
                        }
                    }
                    .toolbar {
                        DetailTitle(text: detailTitle, columnWidth: detailWidth)
                        ToolbarItem(placement: .primaryAction) { NewConversationButton { show(model.newConversationId()) } }
                    }
                }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { detailWidth = $0 }
            .remoteHostPill(remoteHost)
        }
        .environment(\.composerWindow, window)
        .onDisappear {
            Task { @MainActor in model.dropAttachments(in: window) }
        }
        .onChange(of: route.selection) { old, _ in
            guard let old else { return }
            Task { @MainActor in
                if route.selection != old { model.dropUnlistedAttachments(for: old, in: window) }
            }
        }
        .onChange(of: storedSource, initial: true) { _, new in
            pageItem = nil
            if !new.isPage { chatSource = new }
        }
        #endif
    }

    #if os(iOS)
    private var showsSidebarPages: Bool {
        HomeRoute.showsSidebarPages(phone: UIDevice.current.userInterfaceIdiom == .phone, compact: sizeClass == .compact)
    }

    private var compactChats: some View {
        NavigationStack {
            ConversationsView(model: model, selection: $route.selection, section: $route.section, showsCrons: false, side: side)
                .navigationDestination(item: $route.selection) { convId in
                    ChatView(model: model, convId: convId)
                        .id(convId)
                        .safeAreaInset(edge: .top, spacing: 0) { PairSwitcher(model: model, selection: $route.selection, pair: $pair) }
                        .toolbar {
                            if model.conversations[convId]?.items.isEmpty == false {
                                ToolbarItem(placement: .pinnedAction) {
                                    Button(String(localized: "New Conversation"), systemImage: "square.and.pencil") { route.selection = model.newConversationId() }
                                        .accessibilityIdentifier("chat.new")
                                }
                            }
                        }
                }
                .toolbar(route.selection == nil ? .visible : .hidden, for: .tabBar)
        }
    }

    private var tabs: some View {
        TabView(selection: $route.section) {
            Tab(String(localized: "Chats"), systemImage: "bubble.left.and.bubble.right", value: Section.chats) {
                if besideList { split } else { compactChats }
            }
            Tab(String(localized: "Automations"), systemImage: "clock", value: Section.crons) {
                NavigationStack { CronsView(model: model, open: open) }
            }
            Tab(String(localized: "Downloads"), systemImage: "arrow.down.circle", value: Section.downloads) {
                NavigationStack { DownloadsView(model: model, open: openMessage) }
            }
        }
    }
    #else
    private var detailTitle: String {
        route.selection.flatMap { model.conversations[$0] }?.displayTitle ?? String(localized: "New Conversation")
    }

    private var panes: SplitPanes { SplitPanes(source: storedSource, chat: route.selection, item: pageItem) }

    private var listedSource: Binding<ChatSource> {
        Binding(get: { panes.chatSource(last: chatSource).resolved(in: model.sections) }, set: { storedSource = $0 })
    }

    private var source: Binding<ChatSource> {
        Binding(get: { storedSource.resolved(in: model.sections) }, set: { storedSource = $0 })
    }
    #endif

    private func show(_ convId: String) {
        #if os(macOS)
        if storedSource.isPage { storedSource = .all }
        #endif
        route.open(convId)
    }

    private func open(_ convId: String, automation: CronJob?) {
        if let automation { model.automationDrafts[convId] = automation }
        show(convId)
    }

    private func openMessage(_ convId: String, messageId: String) {
        model.requestedMessage = messageId.isEmpty ? nil : AppModel.MessageRequest(convId: convId, messageId: messageId)
        show(convId)
    }
}

struct CronsView: View {
    let model: AppModel
    #if os(macOS)
    @Binding var selection: String?
    #endif
    let open: (_ convId: String, _ automation: CronJob?) -> Void

    @State private var failure: CronJob?

    var body: some View {
        let jobs = model.crons ?? []
        list {
            if let error = model.cronsError {
                Section {
                    Label { Text("Couldn’t read the automations: \(error)") } icon: {
                        Image(systemName: "exclamationmark.triangle").foregroundStyle(YorozuPalette.warning)
                    }
                }
            }
            Section {
                ForEach(jobs) { row($0) }
            } footer: {
                if !jobs.isEmpty {
                    Text("To add or change an automation, use Edit in Chat: the agent makes the change.")
                        #if os(macOS)
                        .textStyle(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, LayoutMetrics.tight)
                        #endif
                }
            }
        }
        #if os(iOS)
        .listStyle(.insetGrouped)
        #endif
        .overlay {
            if model.crons == nil, model.state == .ready {
                ProgressView()
            } else if jobs.isEmpty {
                ContentUnavailableView {
                    Label("No automations", systemImage: "clock").zoomedFont(.title3)
                } description: {
                    Text(model.state == .ready ? "Ask the agent in a chat to schedule something." : model.state.label).zoomedFont()
                }
            }
        }
        .refreshable { await model.refreshCrons() }
        .task(id: model.state == .ready) {
            if model.state == .ready { await model.refreshCrons() }
        }
        .navigationTitle("Automations")
        .navigationBarTitleDisplayMode(.inline)
        .navigationSubtitleIfAvailable(model.state == .ready ? "" : model.state.label)
        .alert(String(localized: "Last run failed"), isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } }),
            presenting: failure) { _ in
            Button(String(localized: "OK"), role: .cancel) {}
        } message: { job in
            Text(job.lastError ?? String(localized: "No error message."))
        }
    }

    private func list(@ViewBuilder _ rows: () -> some View) -> some View {
        #if os(macOS)
        List(selection: $selection, content: rows)
        #else
        List(content: rows)
        #endif
    }

    private func row(_ job: CronJob) -> some View {
        HStack(spacing: LayoutMetrics.stack) {
            #if os(macOS)
            CronRow(job: job)
            #else
            if let convId = job.convId {
                Button { open(convId, nil) } label: { CronRow(job: job).contentShape(Rectangle()) }
                    .buttonStyle(.plain)
            } else {
                CronRow(job: job)
            }
            #endif
            if job.lastStatus == "error" {
                Button { failure = job } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(YorozuPalette.warning)
                        .frame(minWidth: controlTarget, minHeight: controlTarget)
                }
                .buttonStyle(.borderless)
                .help(String(localized: "Last run failed. Show the error"))
                .accessibilityLabel(Text("Last run failed. Show the error"))
            }
            #if os(iOS)
            Button { editInChat(job) } label: {
                Image(systemName: "square.and.pencil").frame(minWidth: controlTarget, minHeight: controlTarget)
            }
            .buttonStyle(.borderless)
            .help(String(localized: "Edit in Chat"))
            .accessibilityLabel(Text("Edit in Chat"))
            .accessibilityIdentifier("crons.edit.\(job.id)")
            #endif
        }
        #if os(macOS)
        .modifier(GrayRowSelection(selected: selection == job.id))
        #endif
        .contextMenu {
            #if os(macOS)
            if let convId = job.convId {
                Button(String(localized: "Open Conversation"), systemImage: "bubble.left") { open(convId, nil) }
            }
            #endif
            Button(String(localized: "Edit in Chat"), systemImage: "square.and.pencil") { editInChat(job) }
            if job.lastStatus == "error" {
                Button(String(localized: "Show Error"), systemImage: "xmark.circle") { failure = job }
            }
        }
    }

    private func editInChat(_ job: CronJob) {
        open(model.newConversationId(), job)
    }
}

private struct CronRow: View {
    let job: CronJob

    var body: some View {
        VStack(alignment: .leading, spacing: LayoutMetrics.hair) {
            HStack(spacing: LayoutMetrics.inner) {
                Text(job.name).textStyle(.headline).lineLimit(1)
                status.layoutPriority(1)
            }
            Text(job.localizedScheduleText).textStyle(.subheadline)
            Group {
                if !job.enabled {
                    Text("Disabled")
                } else if let next = job.nextRunAt {
                    Text("Next run \(Self.date(next), format: .relative(presentation: .named))")
                }
            }
            .textStyle(.caption)
            .foregroundStyle(.secondary)
            if job.convId != nil {
                Label(String(localized: "Delivers to a conversation"), systemImage: "bubble.left")
                    .textStyle(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .foregroundStyle(job.enabled ? .primary : .secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var status: some View {
        switch job.lastStatus {
        case "ok":
            Image(systemName: "checkmark.circle").foregroundStyle(.green).accessibilityLabel(Text("Last run succeeded")).help(String(localized: "Last run succeeded"))
        case "skipped":
            Image(systemName: "forward.circle").foregroundStyle(.secondary).accessibilityLabel(Text("Last run skipped")).help(String(localized: "Last run skipped"))
        default:
            EmptyView()
        }
    }

    private static func date(_ ms: Int64) -> Date { Date(timeIntervalSince1970: TimeInterval(ms) / 1000) }
}
