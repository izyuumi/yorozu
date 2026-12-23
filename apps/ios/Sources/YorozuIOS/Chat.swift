#if os(iOS)
import AVFoundation
#endif
import SwiftUI
import TipKit
import YorozuWire

struct ChatView: View {
    enum Focus { case only, focused, unfocused }
    private enum Opening { case cached, cold }

    let model: AppModel
    let convId: String
    let focus: Focus

    @State private var mode = ThreadViewMode.all
    @State private var draft: String
    @State private var files: [ChatAttachment] = []
    @State private var automation: CronJob?
    #if os(macOS)
    @State private var composerId = UUID()
    @State private var voiceActive = false
    #endif
    @State private var replyingTo: ChatItem?
    @State private var highlighted: String?
    @State private var dropFailure: String?
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var atBottom = true
    @State private var following = true
    @State private var opening: Opening?
    @State private var restoringAnchor = false
    @State private var phase: ScrollPhase = .idle
    @State private var edge: ChatScrollEdge?
    @State private var settling: Task<Void, Never>?
    @State private var openSnaps = 0
    @State private var reveal = TimesReveal()
    @ScaledMetric(relativeTo: .caption2) private var timesWidth: CGFloat = 64
    @Environment(\.textZoom) private var zoom
    @Environment(\.scenePhase) private var scenePhase

    init(model: AppModel, convId: String, focus: Focus = .only) {
        self.model = model
        self.convId = convId
        self.focus = focus
        _draft = State(initialValue: model.drafts.text(for: convId))
    }

    private var catchingUp: Bool { model.state == .ready && model.catchingUp.contains(convId) }
    private var isOpening: Bool { opening != nil }

    var body: some View {
        let conversation = model.conversations[convId]
        let visible = visibleTranscript(for: conversation)
        let items = visible.items
        let headings = visible.headings
        let typing = model.typing.contains(convId)
        let approvals = model.approvals(in: convId)
        let remotes = remoteBubbles
        let latestReply = typing ? nil : items.last(where: { $0.kind == .agent })?.id
        transcriptScroll(conversation: conversation, items: items, headings: headings, typing: typing, latestReply: latestReply)
        .overlay {
            if items.isEmpty && !typing && approvals.isEmpty && remotes.isEmpty {
                ContentUnavailableView {
                    Label("New conversation", systemImage: "bubble.left.and.bubble.right").zoomedFont(.title3)
                } description: {
                    Text("Your first message starts a new session on the host.").zoomedFont()
                }
            }
        }
        .yorozuBottomBar { composer }
        .modifier(RemoteViewerPresenter(model: model, convId: convId) { if following && !restoringAnchor { scrollToEnd() } })
        .dropDestination(for: URL.self) { urls, _ in
            guard model.attachmentsAvailable else { return false }
            return attach(urls)
        }
        .alert(String(localized: "Can’t attach"), isPresented: Binding(get: { dropFailure != nil }, set: { if !$0 { dropFailure = nil } })) {
            Button(String(localized: "OK"), role: .cancel) {}
        } message: {
            Text(dropFailure ?? "")
        }
        .onChange(of: model.automationDrafts[convId], initial: true) { _, seed in
            guard let seed else { return }
            automation = seed
            model.automationDrafts[convId] = nil
        }
        .navigationTitle(model.conversations[convId]?.displayTitle ?? String(localized: "New Conversation"))
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarStaysVisible()
        .statusBanner(StatusBanner(model: model, convId: convId), model: model)
        .navigationSubtitleIfAvailable(model.state == .ready || model.outage != nil ? "" : model.state.label)
    }
}

extension ChatView {
    @ViewBuilder
    private func transcriptScroll(
        conversation: Conversation?,
        items: [ChatItem],
        headings: [String: String],
        typing: Bool,
        latestReply: String?
    ) -> some View {
        let approvals = model.approvals(in: convId)
        let remotes = remoteBubbles
        ScrollView {
            LazyVStack(alignment: .leading, spacing: LayoutMetrics.stack) {
                if let conversation, conversation.complete != true {
                    ProgressView()
                        .frame(maxWidth: .infinity)
                        .opacity(model.loadingOlder.contains(convId) ? 1 : 0)
                        .task(id: model.olderHistoryTrigger(convId)) { model.loadOlder(convId) }
                }
                ForEach(items) { item in
                    transcriptRow(item, items: items, headings: headings, latestReply: latestReply)
                }
                ForEach(approvals, id: \.update.cardId) { card in
                    ApprovalCardView(card: card, connected: model.approvalConnected(card.update.cardId)) { decision in
                        model.decideApproval(decision, cardId: card.update.cardId, in: convId)
                    }
                    .readableRow()
                }
                RemoteSessionRows(model: model, bubbles: remotes)
                pendingVoice
                if typing {
                    TypingIndicator().readableRow().id("typing")
                }
                Color.clear.frame(height: 1).id(Self.endId)
            }
            .scrollTargetLayout()
            .padding(.vertical, LayoutMetrics.stack)
        }
        .safeAreaInset(edge: .top) {
            filterBar
        }
        .scrollPosition($position)
        #if os(iOS)
        .gesture(LeftwardPan { dx in reveal.shown = min(max(-dx, 0), timesWidth * zoom) } ended: {
            withAnimation(.snappy) { reveal.shown = 0 }
        })
        #endif
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: ChatScrollGeometry.self) { geometry in
            ChatScrollGeometry(
                edge: ChatScrollEdge(offset: geometry.contentOffset.y,
                    maxOffset: geometry.contentSize.height - geometry.containerSize.height - geometry.contentInsets.top,
                    minOffset: -geometry.contentInsets.top),
                atBottom: geometry.contentSize.height - geometry.visibleRect.maxY <= LayoutMetrics.section * 2,
                contentHeight: geometry.contentSize.height)
        } action: { old, new in
            edge = new.edge
            atBottom = new.atBottom
            if new.atBottom || new.contentHeight == old.contentHeight { following = new.atBottom }
            scheduleSettle()
        }
        .onScrollPhaseChange { _, new in
            phase = new
            if new == .interacting {
                following = false
                opening = nil
                restoringAnchor = false
            }
            scheduleSettle()
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .opacity(isOpening ? 0 : 1)
        .allowsHitTesting(!isOpening)
        .onChange(of: catchingUp) { if opening == .cold { scheduleSettle() } }
        .task(id: isOpening) {
            guard isOpening else { return }
            openSnaps = 0
            guard (try? await Task.sleep(for: ChatScrollEdge.openingLimit)) != nil else { return }
            opening = nil
        }
        .onChange(of: items.last?.id) { old, _ in
            if old == nil, restoreReadingAnchor(in: items) { return }
            guard !restoringAnchor else { return }
            if old == nil { opening = .cold }
            if old == nil || following { scrollToEnd() }
        }
        .task(id: model.state == .ready) { model.open(convId) }
        .task(id: highlighted) {
            guard highlighted != nil else { return }
            guard (try? await Task.sleep(for: .seconds(1.5))) != nil else { return }
            withAnimation { highlighted = nil }
        }
        .task(id: model.requestedMessage) {
            guard let request = model.requestedMessage, request.convId == convId else { return }
            model.requestedMessage = nil
            if items.contains(where: { $0.id == request.messageId }) { show(request.messageId) }
        }
        .onChange(of: typing) { if following && !restoringAnchor { scrollToEnd() } }
        .onChange(of: approvals) { if following && !restoringAnchor { scrollToEnd() } }
        .onAppear {
            model.markRead(convId, explicit: true)
            model.setOnScreen(convId, true)
            if focus != .unfocused { model.setVisible(convId) }
            if draft.isEmpty { draft = model.drafts.text(for: convId) }
            if items.isEmpty {
                opening = nil
            } else if !restoreReadingAnchor(in: items) {
                opening = .cached
                scheduleSettle()
            }
        }
        .modifier(DraftPersistence(model: model, convId: convId, draft: draft))
        #if os(macOS)
        .onChange(of: unsent, initial: true) { model.setUnsent(composerId, unsent) }
        .onDisappear { model.setUnsent(composerId, false) }
        #endif
        .onDisappear {
            model.setOnScreen(convId, false)
            model.setVisible(nil, leaving: convId)
            if model.paired, !restoringAnchor, opening != .cached {
                let anchor = atBottom ? nil : position.viewID(type: String.self)
                model.chatReadingAnchors[convId] = anchor.flatMap { candidate in
                    items.contains { $0.id == candidate } ? candidate : nil
                }
            }
            settling?.cancel()
        }
        .onChange(of: focus) { if focus != .unfocused { model.setVisible(convId) } }
        .onChange(of: model.conversations[convId]?.latestReply?.id) { readIfActive() }
        .onChange(of: scenePhase) { readIfActive() }
        .overlay(alignment: .bottom) {
            ZStack {
                if !atBottom && !isOpening {
                    JumpToLatestButton { withAnimation { scrollToEnd() } }
                        .padding(.bottom, LayoutMetrics.inner)
                        .transition(.opacity)
                }
            }
            .animation(.easeOut(duration: 0.15), value: atBottom && !isOpening)
        }
    }

    @ViewBuilder
    private func transcriptRow(_ item: ChatItem, items: [ChatItem], headings: [String: String], latestReply: String?) -> some View {
        if let title = headings[item.id] {
            Text(title).textStyle(.subheadline, weight: .semibold).foregroundStyle(.secondary).readableRow()
        }
        ItemRow(model: model, item: item, latest: item.id == latestReply, quote: quote(of: item, in: items),
            onReply: model.repliesAvailable ? { replyingTo = $0 } : nil,
            onReact: model.reactionsAvailable ? { model.react($0, to: item, in: convId) } : nil, onQuote: show,
            onResend: resend(item), resendEnabled: item.failedMessageId.map { model.canResend(in: convId, originalMessageId: $0) } ?? false,
            convId: convId)
            .background(.tint.opacity(highlighted == item.id ? 0.15 : 0),
                in: RoundedRectangle(cornerRadius: LayoutMetrics.cardRadius, style: .continuous))
            .modifier(MessageTimeBelow(item: item))
            .readableRow()
            .modifier(MessageTime(item: item, reveal: reveal, width: timesWidth * zoom))
    }

    private var filterBar: some View {
        ThreadFilter(mode: $mode, devices: model.devices ?? [], sidebar: false)
            .textStyle(.subheadline)
            .padding(.horizontal)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.bar)
    }

    private func visibleTranscript(for conversation: Conversation?) -> (items: [ChatItem], headings: [String: String]) {
        let groups = mode.messages(conversation?.transcript ?? [], devices: model.devices ?? [])
        let items = groups.flatMap(\.rows)
        var headings: [String: String] = [:]
        for group in groups {
            if let title = group.title, let first = group.rows.first {
                headings[first.id] = title
            }
        }
        return (items, headings)
    }

    @discardableResult
    private func attach(_ urls: [URL]) -> Bool {
        guard model.attachmentsAvailable else { return false }
        let fileURLs = urls.filter(\.isFileURL)
        guard !fileURLs.isEmpty else { return false }
        var refused: [String] = []
        for url in fileURLs {
            do { files.append(try AttachmentStaging.stage(file: url, limit: model.mediaMaxBytes)) } catch { refused.append(error.localizedDescription) }
        }
        if !refused.isEmpty { dropFailure = refused.joined(separator: "\n") }
        return true
    }

    @discardableResult
    private func attachImages(_ images: [Data]) -> Bool {
        guard model.attachmentsAvailable, !images.isEmpty else { return false }
        var refused: [String] = []
        for (index, data) in images.enumerated() {
            do { files.append(try AttachmentStaging.stage(image: data, name: "\(String(localized: "Pasted image")) \(index + 1)", limit: model.mediaMaxBytes)) }
            catch { refused.append(error.localizedDescription) }
        }
        if !refused.isEmpty { dropFailure = refused.joined(separator: "\n") }
        return true
    }

    @discardableResult
    private func attachPasteData(_ data: Data, name: String, mime: String) -> Bool {
        guard model.attachmentsAvailable else { return false }
        do { files.append(try AttachmentStaging.stage(data: data, name: name, mime: mime, limit: model.mediaMaxBytes)) }
        catch { dropFailure = error.localizedDescription }
        return true
    }

    #if os(macOS)
    private var unsent: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty || automation != nil || voiceActive
    }
    #endif

    private var remoteBubbles: [RemoteBubble] {
        #if os(iOS)
        model.remoteBubbles(in: convId)
        #else
        []
        #endif
    }

    private var composer: some View {
        Composer(text: $draft, files: $files, automation: $automation, replyingTo: $replyingTo,
            attachLimit: model.attachmentsAvailable ? model.mediaMaxBytes : nil,
            focus: focus, focusKey: Self.focusKey(convId, focus: focus),
            request: model.composeRequest?.convId == convId ? model.composeRequest : nil,
            onRequestHandled: { model.composeRequest = nil }, voiceActive: voiceBinding,
            onFiles: attach, onImages: attachImages, onPasteData: attachPasteData) {
            model.send(Self.message(draft, automation: automation), attachments: files, in: convId, replyingTo: replyingTo)
            scrollToEnd()
            draft = ""
            model.drafts.remove(convId)
            files = []
            automation = nil
            replyingTo = nil
        } onVoiceSend: { sendVoice($0) }
    }

    private var voiceBinding: Binding<Bool> {
        #if os(macOS)
        $voiceActive
        #else
        .constant(false)
        #endif
    }

    private var pendingVoice: some View {
        ForEach(VoiceSends.shared.pending[convId] ?? []) { PendingVoiceBubble(item: $0, convId: convId).readableRow() }
            .onChange(of: VoiceSends.shared.pending[convId]?.count) { scrollToEnd() }
    }

    private func sendVoice(_ clip: VoiceClip) {
        let (typed, staged, cron, target) = (draft.trimmingCharacters(in: .whitespacesAndNewlines), files, automation, replyingTo)
        draft = ""
        model.drafts.remove(convId)
        files = []
        automation = nil
        replyingTo = nil
        VoiceSends.shared.add(clip, in: convId) { [model, convId] transcript in
            let text = typed.isEmpty ? transcript : typed + " " + transcript
            model.send(Self.message(text, automation: cron), attachments: staged, in: convId, replyingTo: target)
        }
    }

    static func focusKey(_ convId: String, focus: Focus) -> String? {
        #if os(macOS)
        focus != .unfocused ? convId : nil
        #else
        nil
        #endif
    }

    static func message(_ text: String, automation: CronJob?) -> String {
        guard let automation else { return text }
        let reference = "Cron job \"\(automation.name)\" (id \(automation.id))"
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return typed.isEmpty ? reference : "\(reference): \(typed)"
    }

    private func readIfActive() {
        if scenePhase == .active { model.markRead(convId, explicit: false) }
    }

    private func quote(of item: ChatItem, in items: [ChatItem]) -> Quote? {
        guard let to = item.replyTo else { return nil }
        if let target = items.first(where: { $0.id == to.messageId }) { return Quote(id: target.id, text: target.firstLine, loaded: true) }
        return Quote(id: to.messageId, text: ChatItem.firstLine(to.text ?? ""), loaded: false)
    }

    private func resend(_ item: ChatItem) -> (() -> Void)? {
        guard item.offersResend, let original = item.failedMessageId else { return nil }
        return { model.resendUserMessage(in: convId, originalMessageId: original, collapsing: item.id) }
    }

    private func show(_ id: String) {
        following = false
        withAnimation { position.scrollTo(id: id, anchor: .center) }
        highlighted = id
    }

    static let endId = "chat.end"

    private func scrollToEnd() {
        following = true
        restoringAnchor = false
        model.chatReadingAnchors[convId] = nil
        position.scrollTo(id: Self.endId, anchor: .bottom)
    }

    private func restoreReadingAnchor(in items: [ChatItem]) -> Bool {
        guard let anchor = model.chatReadingAnchors[convId], items.contains(where: { $0.id == anchor }) else { return false }
        opening = nil
        following = false
        restoringAnchor = true
        position.scrollTo(id: anchor, anchor: .top)
        return true
    }

    private func settle() {
        guard phase == .idle, let edge else { return }
        if restoringAnchor {
            restoringAnchor = false
            return
        }
        if let opening {
            switch edge.openStep(snaps: openSnaps, catchingUp: catchingUp, hasCachedTranscript: opening == .cached) {
            case .snap:
                openSnaps += 1
                scrollToEnd()
                scheduleSettle()
            case .wait:
                break
            case .reveal:
                openSnaps = 0
                self.opening = nil
            }
        } else if edge.needsSettle(following: following) {
            scrollToEnd()
        }
    }

    private func scheduleSettle() {
        settling?.cancel()
        let quiet = ChatScrollEdge.quietPeriod(opening: isOpening)
        settling = Task {
            try? await Task.sleep(for: quiet)
            if !Task.isCancelled { settle() }
        }
    }
}

private struct ChatScrollGeometry: Equatable {
    var edge: ChatScrollEdge
    var atBottom: Bool
    var contentHeight: CGFloat
}

struct Quote {
    let id: String
    let text: String
    let loaded: Bool
}

private struct QuoteHeader: View {
    let text: String

    var body: some View {
        Label {
            Text(text.isEmpty ? String(localized: "Message") : text).lineLimit(1)
        } icon: {
            Image(systemName: "arrowshape.turn.up.left")
        }
        .textStyle(.footnote)
        .foregroundStyle(.secondary)
    }
}

struct ItemRow: View {
    let model: AppModel
    let item: ChatItem
    var latest = false
    var quote: Quote?
    var onReply: ((ChatItem) -> Void)?
    var onReact: ((String) -> Void)?
    var onQuote: (String) -> Void = { _ in }
    var onResend: (() -> Void)?
    var resendEnabled = false
    var convId = ""
    @State private var selecting = false
    @State private var choosingEmoji = false
    @State private var hovering = false
    @Environment(\.accent) private var accent

    var body: some View {
        Group {
            switch item.kind {
            case .user: user
            case .agent: agent
            case .error: error
            case .tools: EmptyView()
            case .reset: reset
            }
        }
        .sheet(isPresented: $selecting) { SelectTextSheet(text: item.text) }
        .sheet(isPresented: $choosingEmoji) { EmojiSheet { onReact?($0) } }
    }

    private var reset: some View {
        HStack(spacing: LayoutMetrics.inner) {
            VStack { Divider() }
            Text("New session").textStyle(.caption).foregroundStyle(.secondary).lineLimit(1).layoutPriority(1)
            VStack { Divider() }
        }
        .accessibilityElement(children: .combine)
    }

    private var user: some View {
        HStack(spacing: 0) {
            Spacer(minLength: LayoutMetrics.section * 2)
            VStack(alignment: .trailing, spacing: LayoutMetrics.tight) {
                quoteHeader
                if let files = item.attachments, !files.isEmpty {
                    AttachmentList(model: model, attachments: files, alignment: .trailing)
                }
                if !item.text.isEmpty {
                    Text(item.text)
                        .foregroundStyle(.white)
                        .tint(.white)
                        .padding(.horizontal, LayoutMetrics.stack)
                        .padding(.vertical, LayoutMetrics.inner)
                        .background(accent.bubble, in: RoundedRectangle(cornerRadius: LayoutMetrics.bubbleRadius, style: .continuous))
                        #if os(macOS)
                        .textSelection(.enabled)
                        #endif
                        .contextMenu { reply; react; copy; selectText; discard }
                        .accessibilityLabel(Text("You: \(item.text)"))
                }
                chips
                if let badge = model.devices?.badge(for: item) {
                    Text(badge).textStyle(.caption).foregroundStyle(.secondary)
                }
                DeliveryMark(delivery: delivery)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(delivery.word))
                ForEach([item.rejected, item.notice].compactMap(\.self), id: \.self) { line in
                    Text(line)
                        .textStyle(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.trailing)
                }
            }
        }
    }

    private var delivery: Delivery {
        let status = item.status ?? .queued
        return Delivery(state: item.rejected != nil ? .notDelivered : status == .read ? .read : status >= .sent ? .delivered : .sending,
            inFlight: status == .sending, sent: status >= .sending, sentAt: Int(item.ts), onHost: status >= .delivered)
    }

    private var agent: some View {
        VStack(alignment: .leading, spacing: LayoutMetrics.tight) {
            quoteHeader
            let parts = Presentation.parts(text: item.text, card: item.presentation)
            if item.signIn != nil {
                SignInCard(model: model, item: item, convId: convId).contextMenu { reply; react; copy; selectText }
            } else if parts.contains(.text) {
                MarkdownBlocks(item.text)
                    .padding(LayoutMetrics.stack)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: LayoutMetrics.cardRadius, style: .continuous))
                    .contextMenu { reply; react; copy; selectText }
            }
            if parts.contains(.card), let card = item.presentation {
                PresentationView(card: card).contextMenu { reply; react; copy; selectText }
            }
            if let files = item.attachments, !files.isEmpty {
                AttachmentList(model: model, attachments: files, alignment: .leading)
            }
            chips
            #if os(macOS)
            if !item.text.isEmpty { actions.opacity(latest || hovering ? 1 : 0) }
            #else
            if latest, !item.text.isEmpty { actions }
            #endif
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onHover { hovering = $0 }
        .onAppear { if let card = item.presentation { Diagnostics.count(card, id: item.id) } }
    }

    @ViewBuilder private var error: some View {
        if item.resent == true {
            Label("Resent", systemImage: "arrow.clockwise")
                .textStyle(.footnote)
                .foregroundStyle(.secondary)
        } else {
            let note = item.failureNote
            VStack(alignment: .leading, spacing: LayoutMetrics.tight) {
                Label {
                    if let note {
                        Text((try? AttributedString(markdown: note.sentence)) ?? AttributedString(note.sentence))
                    } else {
                        Text(item.text)
                    }
                } icon: {
                    Image(systemName: "exclamationmark.triangle").foregroundStyle(YorozuPalette.warning)
                }
                if let command = note?.command {
                    HStack(spacing: LayoutMetrics.inner) {
                        Text(verbatim: command).monospaced().textSelection(.enabled)
                        Button(String(localized: "Copy"), systemImage: "doc.on.doc") { UIPasteboard.general.string = command }
                            .buttonStyle(.borderless)
                    }
                }
                if note != nil, let raw = item.rawMessage {
                    DisclosureGroup(String(localized: "Details")) {
                        Text(verbatim: raw).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                if let onResend {
                    Button(String(localized: "Resend"), systemImage: "arrow.clockwise", action: onResend)
                        .buttonStyle(.borderless)
                        .disabled(!resendEnabled)
                }
            }
            .textStyle(.footnote)
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
        }
    }

    @ViewBuilder private var quoteHeader: some View {
        if let quote {
            Button { onQuote(quote.id) } label: { QuoteHeader(text: quote.text) }
                .buttonStyle(.plain)
                .disabled(!quote.loaded)
        }
    }

    private var actions: some View {
        ReplyActions(text: item.text, tips: latest, onReply: onReply.map { f in { f(item) } }, react: onReact.map { f in
            ReactionChoices(current: item.reactions?.user, onReact: f) { choosingEmoji = true }
        })
    }

    @ViewBuilder private var chips: some View {
        if let reactions = item.reactions { ReactionChips(reactions: reactions, onReact: onReact) }
    }

    @ViewBuilder private var react: some View {
        if let onReact {
            Menu(String(localized: "React"), systemImage: "face.smiling") {
                ReactionChoices(current: item.reactions?.user, onReact: onReact) { choosingEmoji = true }
            }
        }
    }

    @ViewBuilder private var reply: some View {
        if let onReply {
            Button(String(localized: "Reply"), systemImage: "arrowshape.turn.up.left") { onReply(item) }
        }
    }

    private var copy: some View {
        Button(String(localized: "Copy"), systemImage: "doc.on.doc") { UIPasteboard.general.string = item.text }
    }

    @ViewBuilder private var discard: some View {
        if item.status == .queued {
            Divider()
            Button(String(localized: "Delete"), systemImage: "trash", role: .destructive) { model.discard(item.id) }
        }
    }

    private var selectText: some View {
        Button(String(localized: "Select Text"), systemImage: "selection.pin.in.out") { selecting = true }
    }
}

private struct ReplyActions: View {
    let text: String
    var tips = false
    let onReply: (() -> Void)?
    let react: ReactionChoices?
    @State private var copied = false

    #if os(macOS)
    private let iconWidth: CGFloat = 24
    #else
    private let iconWidth: CGFloat = 32
    #endif
    private let pull: CGFloat = LayoutMetrics.tight

    var body: some View {
        HStack(spacing: 0) {
            if let onReply {
                Button(action: onReply) { icon("arrowshape.turn.up.left") }
                    .help(String(localized: "Reply"))
                    .accessibilityLabel(Text("Reply"))
            }
            Button {
                UIPasteboard.general.string = text
                copied = true
            } label: {
                icon(copied ? "checkmark" : "doc.on.doc")
            }
            .help(String(localized: "Copy as Markdown"))
            .accessibilityLabel(Text(copied ? "Copied" : "Copy as Markdown"))
            if let react {
                Menu { react } label: { icon("face.smiling") }
                    .menuStyle(.button)
                    .menuIndicator(.hidden)
                    .help(String(localized: "React"))
                    .accessibilityLabel(Text("React"))
                    .popoverTip(tips ? ReactTip() : nil)
            }
        }
        .buttonStyle(.borderless)
        .tint(.secondary)
        .textStyle(.subheadline)
        .foregroundStyle(.secondary)
        .padding(.leading, pull)
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(2))
            copied = false
        }
    }

    private func icon(_ name: String) -> some View {
        Image(systemName: name)
            .frame(width: iconWidth, height: controlTarget)
            .contentShape(Rectangle())
    }
}

@MainActor @Observable private final class TimesReveal {
    var shown: CGFloat = 0
}

private struct MessageTime: ViewModifier {
    let item: ChatItem
    let reveal: TimesReveal
    let width: CGFloat

    func body(content: Content) -> some View {
        let shown = reveal.shown
        return content
            .offset(x: -shown)
            .overlay(alignment: .trailing) {
                if shown > 0, Self.isTimed(item) {
                    Self.time(item)
                        .frame(width: width, alignment: .leading)
                        .offset(x: width - shown)
                        .opacity(shown / width)
                        .accessibilityHidden(true)
                }
            }
    }

    static func isTimed(_ item: ChatItem) -> Bool { item.kind == .user || item.kind == .agent || item.kind == .error }

    static func time(_ item: ChatItem) -> some View {
        Text(Date(timeIntervalSince1970: TimeInterval(item.ts) / 1000), format: .dateTime.hour().minute())
            .textStyle(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(1)
    }
}

private struct MessageTimeBelow: ViewModifier {
    let item: ChatItem

    func body(content: Content) -> some View {
        #if os(macOS)
        if MessageTime.isTimed(item) {
            let alignment: HorizontalAlignment = item.kind == .user ? .trailing : .leading
            VStack(alignment: alignment, spacing: LayoutMetrics.hair) {
                content
                MessageTime.time(item)
                    .frame(maxWidth: .infinity, alignment: Alignment(horizontal: alignment, vertical: .center))
            }
        } else {
            content
        }
        #else
        content
        #endif
    }
}

private struct JumpToLatestButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "arrow.down")
                .textStyle(.body, weight: .semibold)
                .frame(width: controlTarget, height: controlTarget)
                .yorozuGlass(in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .help(String(localized: "Jump to Latest"))
        .accessibilityLabel(Text("Jump to Latest"))
    }
}

private struct TypingIndicator: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Image(systemName: "ellipsis")
            .textStyle(.title3, weight: .bold)
            .symbolEffect(.variableColor.iterative, isActive: !reduceMotion)
            .foregroundStyle(.secondary)
            .padding(.horizontal, LayoutMetrics.stack)
            .padding(.vertical, LayoutMetrics.inner)
            .background(Color(.secondarySystemBackground), in: Capsule())
            .accessibilityLabel(Text("The agent is typing"))
    }
}

private struct Composer: View {
    @Binding var text: String
    @Binding var files: [ChatAttachment]
    @Binding var automation: CronJob?
    @Binding var replyingTo: ChatItem?
    let attachLimit: Int?
    let focus: ChatView.Focus
    var focusKey: String? = nil
    var request: ComposeRequest? = nil
    var onRequestHandled: () -> Void = {}
    var voiceActive: Binding<Bool> = .constant(false)
    let onFiles: ([URL]) -> Bool
    let onImages: ([Data]) -> Bool
    let onPasteData: (Data, String, String) -> Bool
    let onSend: () -> Void
    var onVoiceSend: (VoiceClip) -> Void = { _ in }
    @Environment(\.accent) private var accent
    @AppStorage(VoiceModel.enabledKey) private var voiceEnabled = false
    @State private var voice = VoiceSession()
    @State private var cursor = ComposerCursor()
    @State private var settingUpVoice = false
    @State private var requestedFocus: String?
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private let sendCircle = LayoutMetrics.controlCircle
    private let radius: CGFloat = 22

    var body: some View {
        VStack(spacing: LayoutMetrics.tight) {
            if let replyingTo {
                HStack(spacing: LayoutMetrics.inner) {
                    QuoteHeader(text: replyingTo.firstLine).frame(maxWidth: .infinity, alignment: .leading)
                    Button { self.replyingTo = nil } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .help(String(localized: "Cancel Reply"))
                    .accessibilityLabel(Text("Cancel Reply"))
                }
                .padding(.horizontal, LayoutMetrics.stack)
            }
            if !files.isEmpty || automation != nil {
                StagedFiles(files: files, automation: automation, onRemoveAutomation: { automation = nil }) { file in
                    files.removeAll { $0.id == file.id }
                    AttachmentFiles.remove(file)
                }
            }
            if files.count > Attachment.maxPerMessage {
                Text("A message can carry up to \(Attachment.maxPerMessage) attachments.")
                    .textStyle(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, LayoutMetrics.stack)
            }
            if voice.phase == .idle {
                row
            } else {
                VoiceBar(session: voice, onInsert: { cursor.insert($0, into: &text) }, onSend: sendVoice)
            }
        }
        #if DEBUG
        .onReceive(NotificationCenter.default.publisher(for: PreviewScene.tapMic)) { _ in tapMic() }
        .onReceive(NotificationCenter.default.publisher(for: PreviewScene.tapSend)) { _ in
            if voice.phase == .recording { sendVoice() } else { send() }
        }
        #endif
        .sheet(isPresented: $settingUpVoice) { VoiceSetupSheet() }
        .task(id: request) {
            guard let request else { return }
            onRequestHandled()
            guard request.talk else {
                if focus != .unfocused { requestedFocus = request.convId }
                return
            }
            if voiceAvailable, VoiceSetup.shared.ready { await voice.start() } else { settingUpVoice = true }
        }
        .onDisappear { voice.interrupt() }
        #if os(iOS)
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { notification in
            if notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                voice.interrupt()
            }
        }
        #endif
        .onChange(of: voice.phase) { _, phase in
            if phase != .idle { requestedFocus = nil }
            #if os(macOS)
            voiceActive.wrappedValue = phase != .idle
            #endif
        }
        .alert(String(localized: "Microphone access is off"), isPresented: $voice.micDenied) {
            Button(String(localized: "Open Settings")) { openMicrophoneSettings() }
            Button(String(localized: "Cancel"), role: .cancel) {}
        } message: {
            Text("To speak a message, allow Yorozu to use the microphone in Privacy & Security › Microphone.")
        }
        .padding(.top, files.isEmpty && automation == nil && replyingTo == nil ? 0 : LayoutMetrics.inner)
        .yorozuGlass(in: RoundedRectangle(cornerRadius: radius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .strokeBorder(.tint, lineWidth: 1.5)
                .opacity(focus == .focused ? 1 : 0)
                .allowsHitTesting(false)
        }
        .padding(.horizontal, LayoutMetrics.stack)
        .padding(.vertical, LayoutMetrics.inner)
        .frame(maxWidth: LayoutMetrics.composerWidth)
        .frame(maxWidth: .infinity)
    }

    private var rowHeight: CGFloat { max(sendCircle, controlTarget) }
    private var inset: CGFloat { max(radius - rowHeight / 2, 0) }

    private var row: some View {
        HStack(alignment: .bottom, spacing: LayoutMetrics.tight) {
            if let attachLimit {
                AttachMenu(limit: attachLimit) { files.append(contentsOf: $0) }
                    .frame(height: rowHeight)
            }
            ComposerTextView(text: $text, placeholder: focus == .unfocused ? String(localized: "Tap to reply here") : String(localized: "Message"), onSubmit: send, onFiles: onFiles, onImages: onImages,
                onPasteData: onPasteData, cursor: cursor, focusKey: focusKey ?? requestedFocus)
                .frame(minHeight: rowHeight)
                .padding(.leading, attachLimit == nil ? LayoutMetrics.inner : 0)
                .accessibilityLabel(Text("Message"))
                .accessibilityIdentifier("composer.text")
            if voiceAvailable {
                mic
            }
            if showsSend {
                sendButton.transition(.controlSwap(reduceMotion: reduceMotion))
            }
        }
        .animation(.easeOut(duration: 0.15), value: showsSend)
        .padding(inset)
    }

    private func tapMic() {
        if VoiceSetup.shared.ready {
            VoiceInputTip().invalidate(reason: .actionPerformed)
            Task { await voice.start() }
        } else {
            settingUpVoice = true
        }
    }

    private func sendVoice() {
        if let clip = voice.handOff() { onVoiceSend(clip) }
    }

    private var mic: some View {
        Button(action: tapMic) {
            Image(systemName: "mic").textStyle(.body, weight: .semibold).foregroundStyle(.secondary).composerControl()
        }
        .buttonStyle(.plain)
        .help(String(localized: "Voice Input"))
        .accessibilityLabel(Text("Voice Input"))
        .accessibilityIdentifier("composer.mic")
        .popoverTip(VoiceSetup.shared.ready ? VoiceInputTip() : nil)
    }

    private var sendButton: some View {
        Button(action: send) {
            Image(systemName: "arrow.up")
                .textStyle(.body, weight: .bold)
                .foregroundStyle(canSend ? Color.white : Color.secondary)
                .frame(width: sendCircle, height: sendCircle)
                .background(canSend ? AnyShapeStyle(accent.bubble) : AnyShapeStyle(.fill.tertiary), in: Circle())
        }
        .buttonStyle(.plain)
        .frame(width: rowHeight, height: rowHeight)
        .keyboardShortcut(.return, modifiers: .command)
        .disabled(!canSend)
        .help(String(localized: "Send"))
        .accessibilityLabel(Text("Send"))
        .accessibilityIdentifier("composer.send")
    }

    private var hasContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty || automation != nil
    }

    private var voiceAvailable: Bool { voiceEnabled && VoiceSetup.supported }

    private var showsSend: Bool { hasContent || !voiceAvailable }

    private var canSend: Bool { files.count <= Attachment.maxPerMessage && hasContent }

    private func send() {
        guard canSend else { return }
        onSend()
    }

    private func openMicrophoneSettings() {
        #if os(iOS)
        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
        #else
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") { openURL(url) }
        #endif
    }
}

#if os(iOS)
private struct LeftwardPan: UIGestureRecognizerRepresentable {
    let changed: (CGFloat) -> Void
    let ended: () -> Void

    init(changed: @escaping (CGFloat) -> Void, ended: @escaping () -> Void) {
        self.changed = changed
        self.ended = ended
    }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        switch pan.state {
        case .changed: changed(pan.translation(in: pan.view).x)
        case .ended, .cancelled, .failed: ended()
        default: break
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            guard let pan = recognizer as? UIPanGestureRecognizer else { return false }
            let velocity = pan.velocity(in: pan.view)
            return velocity.x < 0 && abs(velocity.x) > abs(velocity.y) * 2
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            !(other.view is UIScrollView)
        }
    }
}
#endif

private struct DraftPersistence: ViewModifier {
    let model: AppModel
    let convId: String
    let draft: String
    @State private var inDemo: Bool

    init(model: AppModel, convId: String, draft: String) {
        self.model = model
        self.convId = convId
        self.draft = draft
        _inDemo = State(initialValue: model.isDemo)
    }

    private var active: Bool { model.paired && model.isDemo == inDemo && model.deleted != convId }

    func body(content: Content) -> some View {
        content
            .onChange(of: draft) { if active { model.drafts.set(draft, for: convId) } }
            .onDisappear {
                guard active else { return }
                model.drafts.set(draft, for: convId)
                model.flushDrafts()
            }
    }
}
