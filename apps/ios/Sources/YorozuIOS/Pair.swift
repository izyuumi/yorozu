import SwiftUI
import UniformTypeIdentifiers
import YorozuWire

extension UTType {
    static let yorozuConversation = UTType(exportedAs: "to.yumi.yorozu.conversation")
}

#if os(iOS)
extension View {
    func conversationDrag(_ convId: String, started: @escaping () -> Void) -> some View {
        onDrag {
            started()
            let provider = NSItemProvider()
            provider.registerDataRepresentation(forTypeIdentifier: UTType.yorozuConversation.identifier, visibility: .ownProcess) { done in
                done(Data(convId.utf8), nil)
                return nil
            }
            return provider
        }
    }
}

struct SidebarToggle: View {
    let shown: Bool
    @Binding var columns: NavigationSplitViewVisibility

    var body: some View {
        Button(shown ? String(localized: "Hide Sidebar") : String(localized: "Show Sidebar"), systemImage: "sidebar.left") {
            withAnimation { columns = shown ? .detailOnly : .all }
        }
    }
}

struct SidebarToggleBar: ViewModifier {
    @Binding var columns: NavigationSplitViewVisibility
    let windowWidth: CGFloat
    @State private var width: CGFloat = 0

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .toolbar {
                ToolbarItem(placement: .primaryAction) { SidebarToggle(shown: width < windowWidth - 1, columns: $columns) }
            }
    }
}

struct ChatPairView: View {
    let model: AppModel
    @Binding var selection: String?
    @Binding var pair: ChatPair
    @Binding var columns: NavigationSplitViewVisibility
    @Binding var dragging: Bool
    let windowWidth: CGFloat

    private static let comfortablePane: CGFloat = 360
    @State private var width: CGFloat = 0
    @State private var dropSide: PaneSide?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var paneMotion: Animation? { reduceMotion ? nil : .snappy }

    var body: some View {
        Group {
            if pair.isOpen {
                panes.toolbar(.hidden, for: .navigationBar)
            } else if let selection {
                ChatView(model: model, convId: selection)
                    .id(selection)
                    .toolbar {
                        ToolbarItem(placement: .primaryAction) { sidebarToggle }
                        ToolbarItem(placement: .primaryAction) {
                            Button(String(localized: "Open Beside"), systemImage: "rectangle.split.2x1") { pair.choosing = true }
                                .keyboardShortcut("\\", modifiers: .command)
                                .accessibilityIdentifier("pair.openBeside")
                        }
                        if model.conversations[selection]?.items.isEmpty == false {
                            ToolbarItem(placement: .pinnedAction) {
                                Menu {
                                    Button(String(localized: "New Conversation Beside"), systemImage: "rectangle.split.2x1") { newBeside() }
                                        .keyboardShortcut("n", modifiers: [.command, .option])
                                } label: {
                                    Label(String(localized: "New Conversation"), systemImage: "square.and.pencil")
                                } primaryAction: {
                                    self.selection = model.newConversationId()
                                }
                                .accessibilityIdentifier("chat.new")
                            }
                        }
                    }
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onChange(of: pair.isOpen) { _, open in
            if open {
                let sidebarBeside = width < windowWidth - 1
                columns = !sidebarBeside || width < Self.comfortablePane * 2 ? .detailOnly : .all
            } else {
                columns = .automatic
            }
        }
        .overlay {
            if dragging {
                Color.clear
                    .contentShape(Rectangle())
                    .onTapGesture { finishDrag() }
                    .onDrop(of: [.yorozuConversation], delegate: PaneDrop(width: width, side: $dropSide, drop: drop, done: finishDrag))
                    .overlay { if let dropSide { dropHint(dropSide) } }
            }
        }
        .onChange(of: dragging) { _, dragging in
            if dragging, width >= windowWidth - 1 { withAnimation { columns = .detailOnly } }
        }
    }

    private func drop(_ convId: String, on side: PaneSide) {
        withAnimation(paneMotion) { pair.drop(convId, on: side, selection: &selection) }
    }

    private func newBeside() {
        pair.openBeside(model.newConversationId(), selection: &selection)
    }

    private func finishDrag() {
        dragging = false
        dropSide = nil
        if !pair.isOpen, columns == .detailOnly { withAnimation { columns = .automatic } }
    }

    private var panes: some View {
        let focused = pair.focusedSide
        let other = pair.choosing ? nil : pair.partner
        let left = pair.partnerOnLeft ? other : selection
        let right = pair.partnerOnLeft ? selection : other
        let leftWidth = max(0, (width - 1) * pair.fraction)
        return HStack(spacing: 0) {
            pane(left, side: .left, focused: focused == .left)
                .frame(width: leftWidth)
            PaneDivider(fraction: $pair.fraction, width: width) { side in
                withAnimation(paneMotion) { pair.close(side, selection: &selection) }
            }
            .zIndex(1)
            pane(right, side: .right, focused: focused == .right)
                .frame(maxWidth: .infinity)
        }
        .coordinateSpace(.named(PaneDivider.space))
    }

    @ViewBuilder private func pane(_ convId: String?, side: PaneSide, focused: Bool) -> some View {
        NavigationStack {
            Group {
                if let convId {
                    ChatView(model: model, convId: convId, focus: pair.choosing ? .only : focused ? .focused : .unfocused)
                } else {
                    BesidePicker(model: model, excluding: selection) { convId in
                        withAnimation(paneMotion) { pair.openBeside(convId, selection: &selection) }
                    } cancel: {
                        withAnimation(paneMotion) { pair.choosing = false }
                    }
                }
            }
            .toolbar { paneToolbar(side: side, convId: convId) }
        }
        .id(convId ?? "beside")
        .simultaneousGesture(TapGesture().onEnded {
            guard !pair.choosing, side != pair.focusedSide else { return }
            pair.focus(side, selection: &selection)
        }, including: convId == nil ? .subviews : .all)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(side == .left ? Text("Left pane") : Text("Right pane"))
    }

    private var sidebarToggle: some View { SidebarToggle(shown: width < windowWidth - 1, columns: $columns) }

    @ToolbarContentBuilder private func paneToolbar(side: PaneSide, convId: String?) -> some ToolbarContent {
        let isChat = convId != nil
        if side == .left {
            ToolbarItem(placement: .topBarLeading) { sidebarToggle }
        }
        if let convId, model.conversations[convId]?.items.isEmpty == false {
            ToolbarItem(placement: .pinnedAction) {
                Button(String(localized: "New Conversation"), systemImage: "square.and.pencil") {
                    withAnimation(paneMotion) { pair.show(model.newConversationId(), on: side, selection: &selection) }
                }
                .accessibilityIdentifier("chat.new")
            }
        }
        if isChat {
            ToolbarItem(placement: .primaryAction) {
                Menu(String(localized: "Pane Options"), systemImage: "ellipsis") {
                    if !pair.choosing {
                        Button(String(localized: "Swap Sides"), systemImage: "arrow.left.arrow.right") { withAnimation(paneMotion) { pair.swapSides() } }
                        Button(String(localized: "Full Screen"), systemImage: "arrow.up.left.and.arrow.down.right") {
                            withAnimation(paneMotion) { pair.close(side == .left ? .right : .left, selection: &selection) }
                        }
                    }
                    Button(String(localized: "Close"), systemImage: "xmark") { withAnimation(paneMotion) { pair.close(side, selection: &selection) } }
                }
                .accessibilityIdentifier("pair.options")
            }
        }
    }

    private func dropHint(_ side: PaneSide) -> some View {
        let label = String(localized: "Open Here")
        return HStack(spacing: 0) {
            if side == .right { Color.clear }
            RoundedRectangle(cornerRadius: LayoutMetrics.cardRadius, style: .continuous)
                .fill(.tint.opacity(0.12))
                .strokeBorder(.tint, lineWidth: 2)
                .overlay {
                    Label(label, systemImage: side == .right ? "rectangle.righthalf.filled" : "rectangle.lefthalf.filled")
                        .textStyle(.headline)
                        .padding(.horizontal, LayoutMetrics.gutter)
                        .padding(.vertical, LayoutMetrics.inner)
                        .yorozuGlass(in: Capsule())
                }
                .padding(LayoutMetrics.inner)
            if side == .left { Color.clear }
        }
        .allowsHitTesting(false)
        .transition(.opacity)
    }
}

private struct PaneDrop: DropDelegate {
    let width: CGFloat
    @Binding var side: PaneSide?
    let drop: (String, PaneSide) -> Void
    let done: () -> Void

    private func side(_ info: DropInfo) -> PaneSide { info.location.x < width / 2 ? .left : .right }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        let next = side(info)
        if side != next { withAnimation(.snappy) { side = next } }
        return DropProposal(operation: .move)
    }

    func dropExited(info: DropInfo) { withAnimation(.snappy) { side = nil } }

    func performDrop(info: DropInfo) -> Bool {
        let target = side(info)
        done()
        guard let provider = info.itemProviders(for: [.yorozuConversation]).first else { return false }
        _ = provider.loadDataRepresentation(forTypeIdentifier: UTType.yorozuConversation.identifier) { data, _ in
            guard let data, let convId = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor in drop(convId, target) }
        }
        return true
    }
}

private struct PaneDivider: View {
    static let space = "pair"
    private static let stops: [CGFloat] = [1.0 / 3, 0.5, 2.0 / 3]
    private static let grabber = CGSize(width: 5, height: 36)

    @Binding var fraction: CGFloat
    let width: CGFloat
    let close: (PaneSide) -> Void
    @GestureState private var dragging = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var paneMotion: Animation? { reduceMotion ? nil : .snappy }

    var body: some View {
        Rectangle()
            .fill(.separator)
            .frame(width: 1)
            .overlay {
                Capsule()
                    .fill(dragging ? AnyShapeStyle(.tint) : AnyShapeStyle(.tertiary))
                    .frame(width: Self.grabber.width, height: Self.grabber.height)
                    .frame(width: controlTarget, height: controlTarget * 2)
                    .contentShape(Rectangle())
                    .gesture(drag)
                    .onTapGesture(count: 2) { withAnimation(paneMotion) { fraction = 0.5 } }
                    #if os(iOS)
                    .hoverEffect(.highlight)
                    #endif
            }
            .accessibilityElement()
            .accessibilityLabel(Text("Divider"))
            .accessibilityValue(Text(Double(fraction), format: .percent.precision(.fractionLength(0))))
            .accessibilityAdjustableAction { direction in
                let index = Self.stops.firstIndex { abs($0 - fraction) < 0.01 } ?? 1
                let next = direction == .increment ? min(index + 1, Self.stops.count - 1) : max(index - 1, 0)
                withAnimation(paneMotion) { fraction = Self.stops[next] }
            }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .named(Self.space))
            .updating($dragging) { _, state, _ in state = true }
            .onChanged { value in
                guard width > 0 else { return }
                fraction = min(max(value.location.x / width, 0.2), 0.8)
            }
            .onEnded { value in
                guard width > 0 else { return }
                let landing = value.predictedEndLocation.x / width
                if landing < 0.1 { return close(.left) }
                if landing > 0.9 { return close(.right) }
                let nearest = Self.stops.min { abs($0 - fraction) < abs($1 - fraction) } ?? 0.5
                withAnimation(paneMotion) { fraction = nearest }
            }
    }
}

private struct BesidePicker: View {
    let model: AppModel
    let excluding: String?
    let pick: (String) -> Void
    let cancel: () -> Void
    @State private var query = ""

    var body: some View {
        let matches = model.list.filter { $0.id != excluding && (query.isEmpty || $0.displayTitle.localizedCaseInsensitiveContains(query)) }
        List {
            Section {
                Button(String(localized: "New Conversation"), systemImage: "square.and.pencil") { pick(model.newConversationId()) }
            }
            Section {
                ForEach(matches) { conversation in
                    Button { pick(conversation.id) } label: {
                        VStack(alignment: .leading, spacing: LayoutMetrics.hair) {
                            Text(conversation.displayTitle).lineLimit(1)
                            Text(conversation.lastText).textStyle(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    .foregroundStyle(.primary)
                }
            } header: {
                Text("Recent")
            } footer: {
                Text("Or drag a conversation from the list onto this side.")
            }
        }
        .listStyle(.insetGrouped)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: Text("Search"))
        .navigationTitle("Open Beside")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button(String(localized: "Cancel"), systemImage: "xmark", action: cancel)
            }
        }
    }
}

struct PairSwitcher: View {
    let model: AppModel
    @Binding var selection: String?
    @Binding var pair: ChatPair

    var body: some View {
        if let partner = pair.partner, let current = selection {
            let order = pair.partnerOnLeft ? [partner, current] : [current, partner]
            Picker(String(localized: "Conversation"), selection: Binding(get: { current }, set: { picked in
                guard picked != current else { return }
                pair.focus(pair.focusedSide == .left ? .right : .left, selection: &selection)
            })) {
                ForEach(order, id: \.self) { convId in
                    Text(model.conversations[convId]?.displayTitle ?? String(localized: "New Conversation")).tag(convId)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, LayoutMetrics.gutter)
            .padding(.vertical, LayoutMetrics.tight)
            .accessibilityIdentifier("pair.switcher")
        }
    }
}
#endif
