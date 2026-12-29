import Foundation
import YorozuWire

protocol ClientTransport: Sendable {
    func updates() async -> AsyncStream<RelayConnection.Update>
    func start() async
    func reconnect() async
    func stop() async
    func registerPush(deviceToken: String) async
    @discardableResult func send(_ event: WireEvent) async -> Bool
    @discardableResult func send(_ message: Message) async -> Bool
    func raceAgain() async
}

extension RelayConnection: ClientTransport {
    func raceAgain() {}
}
extension RacingConnection: ClientTransport {}

actor DemoTransport: ClientTransport {
    private var continuation: AsyncStream<RelayConnection.Update>.Continuation?
    private var running = false
    private var replies: [String: Task<Void, Never>] = [:]
    private var pending: [String: (convID: String, task: Task<Void, Never>)] = [:]
    private var histories = DemoData.histories
    private var titles = DemoData.titles
    private var archived: Set<String> = [DemoData.archiveID]
    private var pins = Dictionary(uniqueKeysWithValues: DemoData.samples.filter(\.pinned).map { ($0.id, DemoTransport.now - $0.minutesAgo) })
    private var sections = Dictionary(uniqueKeysWithValues: DemoData.samples.compactMap { sample in sample.section.map { (sample.id, $0) } })
    private let origins = Dictionary(uniqueKeysWithValues: DemoData.samples.map { ($0.id, $0.device) })
    private var seen: Set<String> = []

    func updates() -> AsyncStream<RelayConnection.Update> {
        let (stream, continuation) = AsyncStream<RelayConnection.Update>.makeStream()
        self.continuation = continuation
        return stream
    }

    func start() {
        guard !running else { return }
        running = true
        continuation?.yield(.state(.ready))
        continuation?.yield(.route(.wifi))
        continuation?.yield(.sessionOpen(PeerInfo(app: "Demo", name: "Demo",
            capabilities: [Devices.capability] + (DemoData.samples.isEmpty ? [] : ["thread-sections"]))))
    }

    func reconnect() { start() }
    func registerPush(deviceToken: String) {}
    func raceAgain() {}

    func stop() {
        running = false
        for reply in pending.values { reply.task.cancel() }
        pending = [:]
        replies = [:]
        continuation?.yield(.state(.offline))
    }

    func send(_ message: Message) -> Bool { send(.message(message)) }

    func send(_ event: WireEvent) -> Bool {
        guard running else { return false }
        switch event {
        case .convList:
            emit(.convList(ConvList(conversations: histories.map { id, items in
                ConvSummary(convId: id, updatedAt: items.last?.ts ?? Self.now, rev: items.last?.seq ?? 0,
                    title: titles[id], archived: archived.contains(id) ? true : nil, pinnedAt: pins[id],
                    section: sections[id], originDeviceId: origins[id])
            })))
            for sample in DemoData.samples where !sample.unread {
                guard let last = histories[sample.id]?.last else { continue }
                emit(.readCursor(ReadCursor(convId: sample.id, messageId: last.id, ts: last.ts, unread: false)))
            }
        case .historyRequest(let request):
            let all = histories[request.convId] ?? []
            #if DEBUG
            if let late = DemoData.lateTail, request.convId == DemoData.longChatID, request.before == nil, all.count > late {
                let head = Array(all.dropLast(late))
                let after = request.after ?? 0
                if request.after == nil || after < (head.last?.seq ?? 0) {
                    emit(.history(History(convId: request.convId, before: nil, after: request.after,
                        items: head.filter { ($0.seq ?? 0) > after }, more: false, rev: head.last?.seq ?? 0)))
                } else {
                    let tail = all.filter { ($0.seq ?? 0) > after }
                    Task { [weak self] in
                        try? await Task.sleep(for: .milliseconds(450))
                        await self?.emit(.history(History(convId: request.convId, before: nil, after: request.after,
                            items: tail, more: false, rev: all.last?.seq ?? 0)))
                    }
                }
                return true
            }
            #endif
            let items = all.filter { item in
                (request.after.map { item.seq > $0 } ?? true) && (request.before.map { item.seq < $0 } ?? true)
            }
            emit(.history(History(convId: request.convId, before: request.before, after: request.after,
                items: items, more: false, rev: all.last?.seq ?? 0)))
        case .deviceList:
            emit(.deviceList(DeviceList(devices: DemoData.devices)))
        case .cronList:
            emit(.cronList(CronList(jobs: DemoData.crons)))
        case .readCursor(let cursor):
            emit(.readCursor(cursor))
        case .convPatch(let patch):
            if patch.deleted == true {
                histories[patch.convId] = nil
                titles[patch.convId] = nil
                for reply in pending.values where reply.convID == patch.convId { reply.task.cancel() }
                replies[patch.convId] = nil
            } else {
                if let title = patch.title {
                    titles[patch.convId] = title.isEmpty
                        ? DemoData.titles[patch.convId] ?? histories[patch.convId]?.first(where: { $0.kind == .user })?.text.map { String($0.prefix(60)) }
                        : title
                }
                if let value = patch.archived {
                    if value { archived.insert(patch.convId); pins[patch.convId] = nil } else { archived.remove(patch.convId) }
                }
                if let value = patch.section { sections[patch.convId] = value }
                if let value = patch.pinned, !archived.contains(patch.convId) { pins[patch.convId] = value ? pins[patch.convId] ?? Self.now : nil }
            }
            emit(.convUpdate(ConvUpdate(convId: patch.convId, title: titles[patch.convId],
                archived: archived.contains(patch.convId) ? true : nil, pinnedAt: pins[patch.convId], deleted: patch.deleted,
                section: sections[patch.convId], originDeviceId: origins[patch.convId])))
        case .message(let message):
            guard seen.insert(message.messageId).inserted else { return true }
            append(.user, id: message.messageId, text: message.text, attachments: message.attachments, to: message.convId)
            if titles[message.convId] == nil {
                titles[message.convId] = String(message.text.prefix(60))
                emit(.convUpdate(ConvUpdate(convId: message.convId, title: titles[message.convId], pinnedAt: pins[message.convId],
                    section: sections[message.convId], originDeviceId: origins[message.convId])))
            }
            let previous = replies[message.convId]
            let task = Task { [weak self] in
                await previous?.value
                if !Task.isCancelled { await self?.answer(message) }
                await self?.finished(message.messageId)
            }
            replies[message.convId] = task
            pending[message.messageId] = (message.convId, task)
        default: break
        }
        return true
    }

    private func finished(_ messageID: String) { pending[messageID] = nil }

    private static let pauses: [Duration] = {
        #if DEBUG
        if let scene = PreviewScene.current { return scene.pauses }
        #endif
        return [.milliseconds(180), .milliseconds(250), .milliseconds(850), .zero]
    }()

    private func answer(_ message: Message) async {
        let pauses = Self.pauses
        continuation?.yield(.accepted(messageId: message.messageId))
        guard await pause(pauses[0]) else { return }
        let ref = MessageRef(convId: message.convId, messageId: message.messageId)
        emit(.delivered(ref))
        guard await pause(pauses[1]) else { return }
        emit(.runStarted(ref))
        let reset = ["/new", "/reset"].contains(message.text.lowercased())
        let callID = "demo-\(message.messageId)"
        if !reset {
            emit(.tool(Tool(convId: message.convId, messageId: message.messageId, callId: callID,
                name: "demo_sample", status: .running)))
        }
        guard await pause(pauses[2]) else { return }
        if reset {
            append(.reset, id: WireEvent.newId(), text: nil, to: message.convId)
            emit(.history(History(convId: message.convId, items: histories[message.convId] ?? [],
                more: false, rev: histories[message.convId]?.last?.seq ?? 0)))
        } else {
            emit(.tool(Tool(convId: message.convId, messageId: message.messageId, callId: callID,
                name: "demo_sample", status: .done)))
        }
        if pauses[3] > .zero { guard await pause(pauses[3]) else { return } }
        let text = reset ? DemoData.resetReply
            : DemoData.reply(to: message.text)
        let id = WireEvent.newId()
        append(.agent, id: id, text: text, to: message.convId)
        emit(.reply(Reply(convId: message.convId, messageId: id, text: text, ts: Self.now)))
        emit(.typing(Typing(convId: message.convId, active: false)))
    }

    private func pause(_ duration: Duration) async -> Bool {
        do { try await Task.sleep(for: duration) } catch { return false }
        return running && !Task.isCancelled
    }

    private func append(_ kind: HistoryItem.Kind, id: String, text: String?, attachments: [Attachment]? = nil, to convID: String) {
        var items = histories[convID] ?? []
        items.append(HistoryItem(kind: kind, id: id, seq: (items.last?.seq ?? 0) + 1, ts: Self.now, text: text, attachments: attachments))
        histories[convID] = items
    }

    private func emit(_ event: WireEvent) { continuation?.yield(.event(event)) }
    private static var now: Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }
}
