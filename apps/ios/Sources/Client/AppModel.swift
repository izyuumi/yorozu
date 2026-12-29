import Foundation
import Observation
import OSLog
import UserNotifications
import YorozuWire
#if os(macOS)
import AppKit
#endif

@MainActor @Observable
final class AppModel {
    private(set) var pairing: Pairing?
    var isDemo: Bool { if case .demo = runtime { true } else { false } }
    private(set) var state = RelayConnection.State.offline
    private(set) var conversations: [String: Conversation] = [:]
    private(set) var typing: Set<String> = []
    private var approvalCards: [String: SystemApprovalCard] = [:]
    private var confirmedApprovalCards: Set<String> = []
    private static let approvalsCapability = "system_approval_v1"
    private(set) var remote = RemoteControlStore()
    @ObservationIgnored private var remoteSignals: ((RemoteSignal) -> Void)?
    private var outageMemory = OutageMemory()
    var outage: RelayConnection.State? { outageMemory.outage }
    private(set) var stalled: Set<String> = []
    private var olderRequests: [String: Int] = [:]
    var loadingOlder: Set<String> { Set(olderRequests.keys) }
    private(set) var catchingUp: Set<String> = []
    var pairingEntry = PairingEntry()
    var pendingPairing: QrPayload? {
        get { pairingEntry.pendingPairing }
        set { pairingEntry.pendingPairing = newValue }
    }
    var pairingError: String?
    private var pairingSaveError: String?
    var requestedConversation: String?
    struct MessageRequest: Equatable {
        let convId: String
        let messageId: String
    }

    var requestedMessage: MessageRequest?
    var composeRequest: ComposeRequest?
    private(set) var foreground: String?
    private(set) var crons: [CronJob]?
    private(set) var cronsError: String?
    var automationDrafts: [String: CronJob] = [:]
    var attachmentDrafts: [UUID: [String: [ChatAttachment]]] = [:]
    @ObservationIgnored var demoAttachments = DemoData.hasDownloads
    @ObservationIgnored let drafts: ComposerDraftStore
    @ObservationIgnored var chatReadingAnchors: [String: String] = [:]
    @ObservationIgnored private(set) var onScreen: Set<String> = []
    #if os(macOS)
    @ObservationIgnored private(set) var unsentComposers: Set<UUID> = []
    @ObservationIgnored private(set) var remoteUnseenUntil: Int64 = 0
    @ObservationIgnored private var remoteUnseenSince = Int64(Date().timeIntervalSince1970 * 1000)
    @ObservationIgnored private(set) var sessionLive = false
    @ObservationIgnored private(set) var hostState: HostState?
    #endif
    private(set) var devices: [DeviceInfo]?
    private(set) var devicesError: String?
    private(set) var invite: PairInvite?
    var notice: InAppNotice?
    var pendingDevice: DeviceCode?
    var deviceAdding: DeviceAdding?
    var deviceCode: DeviceCode?
    var deviceCodeSpent = false
    var showsDeviceCode: Bool {
        DeviceCodeOffer(code: deviceCode, spent: deviceCodeSpent)
            .isVisible(pendingHostPairing: pendingPairing != nil, connecting: connecting)
    }

    @ObservationIgnored private var connection: (any ClientTransport)?
    @ObservationIgnored private var listener: Task<Void, Never>?
    @ObservationIgnored private var transportEffects: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private(set) var typingTimers: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private(set) var stallTimers: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var runStarts: [String: (current: String, previous: String?)] = [:]
    private var typingDeadlines: [String: ContinuousClock.Instant] = [:]
    @ObservationIgnored private let cache: ConversationCache
    @ObservationIgnored private let storage: any PairingStorage
    @ObservationIgnored private let migration: PairingMigration.State
    @ObservationIgnored private let makeTransport: Transport
    @ObservationIgnored private let pendingShares: () -> [(share: ShareInbox.Share, folder: URL)]
    @ObservationIgnored private let authorizeNotifications: NotificationAuthorizer
    @ObservationIgnored private let removeDelivered: @MainActor (String, Int64?) -> Void
    @ObservationIgnored private var queue = RequestQueue() {
        didSet {
            if olderRequests != queue.olderRequests { olderRequests = queue.olderRequests }
            if catchingUp != queue.catchingUp { catchingUp = queue.catchingUp }
        }
    }
    @ObservationIgnored private var historyRepairEnabled = false
    @ObservationIgnored private var historyRepairs: [String: HistoryRequest] = [:]
    @ObservationIgnored private var historyRepaired: Set<String> = []
    @ObservationIgnored private var inFlightTimer: Task<Void, Never>?
    @ObservationIgnored private var unplacedReads: [String: ReadCursor] = [:]
    @ObservationIgnored private var badge: Int?
    private(set) var hostInfo: PeerInfo?
    private(set) var signInBanner: [AuthHealth.Provider] = []
    private(set) var signInSettings: [AuthHealth.Provider]?
    private(set) var signInCopied: Set<String> = []
    private(set) var signInCancelled: Set<String> = []
    @ObservationIgnored private var signInTitlePending = false
    @ObservationIgnored private var signIn: SignInHealth
    @ObservationIgnored private let dateNow: @MainActor () -> Date
    @ObservationIgnored private var signInRecheck: Task<Void, Never>?
    @ObservationIgnored private var signInExpiry: Task<Void, Never>?
    private var signInExpired = 0
    @ObservationIgnored var signInAfter: @MainActor @Sendable (TimeInterval) async -> Void = { try? await Task.sleep(for: .seconds($0)) }
    private(set) var route: DirectRoute?
    private(set) var routeChangedAt: Date?
    private(set) var localNetworkAllowed = LocalNetwork.allowed
    private(set) var localNetworkExplained = LocalNetwork.explained
    private(set) var localNetworkDenied = LocalNetwork.denied
    private(set) var pairingRelayUnreachable = false
    private(set) var pairingLANHints = false
    private(set) var sessionsOpened = 0
    let transfers = Transfers()
    let downloads: DownloadsLedger
    @ObservationIgnored private var outboxPumping = false
    @ObservationIgnored private var outboxAgain = false
    @ObservationIgnored private var outboxResend = false
    @ObservationIgnored private var visible: String?
    @ObservationIgnored private var lifecycle = SceneLifecycle()
    var active: Bool { lifecycle.isActive }
    @ObservationIgnored private var activeSent = false
    @ObservationIgnored private var pushToken: String?
    @ObservationIgnored private var cronWaiters: [CheckedContinuation<Void, Never>] = []

    @ObservationIgnored private var connectionGeneration = 0
    @ObservationIgnored private(set) var pairingUnread = false
    private var runtime = Runtime.live
    private enum Runtime { case live, demo(saved: LiveSnapshot?) }
    private struct LiveSnapshot {
        var pairing: Pairing?
        var conversations: [String: Conversation]
        var crons: [CronJob]?
        var hostInfo: PeerInfo?
    }
    private static let logger = Logger(subsystem: "to.yumi.yorozu", category: "Demo")
    private static let connectionLog = Logger(subsystem: "to.yumi.yorozu", category: "Connection")

    @ObservationIgnored var typingTimeout: Duration = .seconds(30)
    @ObservationIgnored var remoteConnectTimeout: Duration = .seconds(35)
    @ObservationIgnored var stallTimeout: Duration = .seconds(5 * 60)
    @ObservationIgnored var awaitingWindow: Int64 = 10 * 60 * 1000
    @ObservationIgnored var now: () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
    @ObservationIgnored var clock: () -> ContinuousClock.Instant = { .now }
    static let requestTimeout: Duration = .seconds(30)

    typealias Transport = @MainActor (Pairing, PeerInfo) throws -> any ClientTransport
    typealias NotificationAuthorizer = @MainActor () async -> Void

    init(demo: Bool = ProcessInfo.processInfo.arguments.contains("--demo"), storage: any PairingStorage = KeychainPairingStorage(),
        migration: PairingMigration.State = .shared, cache: ConversationCache = ConversationCache(), drafts: ComposerDraftStore? = nil,
        downloads: DownloadsLedger? = nil, transport: @escaping Transport = AppModel.race,
        shares: @escaping () -> [(share: ShareInbox.Share, folder: URL)] = { ShareInbox.pending() },
        notifications: @escaping NotificationAuthorizer = {
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        }, removeDelivered: @escaping @MainActor (String, Int64?) -> Void = Notices.removeDelivered(convId:readUpTo:),
        defaults: UserDefaults = .standard, dateNow: @escaping @MainActor () -> Date = { Date() }) {
        self.storage = storage
        signIn = SignInHealth(defaults: defaults)
        self.dateNow = dateNow
        self.migration = migration
        self.cache = cache
        self.drafts = drafts ?? ComposerDraftStore(file: clientDirectory("Drafts").appending(path: "composer.json"))
        let downloads = downloads ?? DownloadsLedger(file: clientDirectory("Downloads").appending(path: "downloads.json"))
        self.downloads = downloads
        makeTransport = transport
        pendingShares = shares
        authorizeNotifications = notifications
        self.removeDelivered = removeDelivered
        transfers.send = { [weak self] event in
            guard let self, !self.isDemo, let connection = self.connection else { return false }
            return await connection.send(event)
        }
        transfers.downloaded = { downloads.recordDownload($0.id) }
        #if os(iOS)
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                let model = Unmanaged<AppModel>.fromOpaque(observer).takeUnretainedValue()
                Task { @MainActor in model.shareSent() }
            }, ShareInbox.sentNotification as CFString, nil, .deliverImmediately)
        #endif
        var demo = demo
        #if DEBUG
        demo = demo || PreviewScene.current != nil
        #endif
        if demo {
            enterDemo(saved: nil)
            #if DEBUG
            PreviewScene.current?.play(model: self)
            #endif
            return
        }
        bootLive()
    }

    private func bootLive() {
        PairingMigration.run(storage: storage, state: migration)
        loadPairing()
        Task.detached(priority: .utility) {
            StoredNames.shared.migrate(.conversations)
            StoredNames.shared.migrate(.attachments)
        }
        guard pairing != nil else { return }
        updateBadge()
        publishWidgets()
        connect()
        takeShares()
    }

    var paired: Bool { isDemo || pairing?.paired == true }
    var connecting: Bool { pairing != nil && !paired }

    var list: [Conversation] { sorted.filter { $0.archived != true } }

    var archivedList: [Conversation] { sorted.filter { $0.archived == true } }

    private var sorted: [Conversation] {
        conversations.values.sorted { ($0.updatedAt, $0.id) > ($1.updatedAt, $1.id) }
    }

    var fingerprint: String? { pairing?.pairing.fingerprint }

    var showLocalNetworkExplainer: Bool {
        ConnectionRoute.explainerDue(paired: paired, isDemo: isDemo, explained: localNetworkExplained, state: state)
            || ConnectionRoute.pairingExplainerDue(pairing: connecting, relayUnreachable: pairingRelayUnreachable,
                lanHints: pairingLANHints, explained: localNetworkExplained, denied: localNetworkDenied)
    }

    func allowLocalNetwork() async {
        LocalNetwork.allowed = true
        localNetworkAllowed = true
        explainLocalNetwork()
        localNetworkDenied = await LocalNetwork.refresh()
        localNetworkChanged()
    }

    func explainLocalNetwork() {
        LocalNetwork.explained = true
        localNetworkExplained = true
    }

    func disallowLocalNetwork() {
        LocalNetwork.allowed = false
        localNetworkAllowed = false
        localNetworkChanged()
    }

    func readLocalNetwork() { localNetworkDenied = LocalNetwork.denied }

    func recheckLocalNetwork() async {
        readLocalNetwork()
        guard LocalNetwork.allowed, LocalNetwork.denied else { return }
        localNetworkDenied = await LocalNetwork.refresh()
        if !localNetworkDenied { localNetworkChanged() }
    }

    func localNetworkChanged() {
        guard !isDemo, let connection else { return }
        Task { await connection.raceAgain() }
    }

    func submit(_ text: String) -> String? {
        if text.trimmingCharacters(in: .whitespacesAndNewlines) == "YOROZU-DEMO" {
            enterDemo()
            return nil
        }
        guard !isDemo else { return String(localized: "Exit demo mode before pairing with a host.") }
        if let code = DeviceCode.decode(text) {
            guard paired else {
                return String(localized: "Scan this code with Yorozu on an iPhone or iPad that is already paired.")
            }
            guard hostReady else { return Self.stillConnecting }
            guard inviteAvailable else {
                return String(localized: "Your host’s Yorozu plugin can’t add devices. Update it on your host first.")
            }
            if code.target == .browser {
                guard hostInfo?.capabilities.contains(Invite.browserCapability) == true else {
                    return String(localized: "Your host’s Yorozu plugin is older than this browser, or browser pairing is off. Update the plugin and set YOROZU_BROWSER_EPHEMERAL=1 on the host.")
                }
                guard let relay = pairing?.pairing.relayUrl, code.matchesRelay(relay) else {
                    return String(localized: "This browser code does not use your host’s relay.")
                }
            }
            pendingDevice = code
            return nil
        }
        guard let payload = try? QrPayload.decode(text), payload.v == 3, payload.roomId != nil, payload.secret != nil,
              (Data(base64URLEncoded: payload.macPubkey)?.count ?? 0) == 32 else {
            return String(localized: "This isn’t a Yorozu pairing code. Run `openclaw yorozu pair` on the host and use the code it prints.")
        }
        pairingError = nil
        pendingPairing = payload
        return nil
    }

    func confirm(_ payload: QrPayload) {
        guard !isDemo else { return }
        pendingPairing = nil
        disconnect()
        clearTurns()
        if let room = pairing?.pairing.roomId { forgetDirectPath(room: room) }
        drafts.removeAll()
        chatReadingAnchors = [:]
        cache.wipe()
        transfers.pairingReset()
        dropAttachmentDrafts()
        AttachmentFiles.wipe()
        downloads.removeAll()
        conversations = [:]
        #if os(iOS)
        PreviewKeychain.clear()
        #endif
        var payload = payload
        let hints = payload.hints
        payload.hints = nil
        let new = Pairing(pairing: payload, identity: .generate())
        do {
            try new.save(storage: storage)
        } catch {
            pairingError = String(localized: "Couldn’t save the pairing: \(error.localizedDescription)")
            return
        }
        pairingEntry.text = ""
        if let hints, let room = payload.roomId { DirectHintStore().save(hints, room: room) }
        pairingRelayUnreachable = false
        pairing = new
        downloads.bind(to: new.downloadsKey)
        pairingSaveError = nil
        publishWidgets()
        connect()
    }

    func dismissPendingPairing() {
        pairingEntry.cancel()
    }

    func cancelPairing() {
        pairingEntry.cancel()
        if connecting { unpair() }
    }

    func unpair() {
        if isDemo { return exitDemo() }
        disconnect()
        if let room = pairing?.pairing.roomId { forgetDirectPath(room: room) }
        try? Pairing.remove(storage: storage)
        migration.legacyFallback = false
        #if os(iOS)
        PreviewKeychain.clear()
        #endif
        drafts.removeAll()
        chatReadingAnchors = [:]
        cache.wipe()
        transfers.pairingReset()
        dropAttachmentDrafts()
        AttachmentFiles.wipe()
        downloads.removeAll()
        ShareInbox.clear()
        WidgetPublisher.clear()
        pairing = nil
        pairingSaveError = nil
        conversations = [:]
        clearTurns()
        unplacedReads = [:]
        updateBadge()
        crons = nil
        cronsError = nil
        devices = nil
        devicesError = nil
        notice = nil
        signIn.forget()
        signInCopied = []
        signInCancelled = []
        signInTitlePending = false
        refreshSignIn()
    }

    func dismissSignIn() {
        signIn.dismiss(now: dateNow())
        refreshSignIn()
    }

    private func refreshSignIn() {
        signInRecheck?.cancel()
        signInRecheck = nil
        let capable = state == .ready && hostInfo?.capabilities.contains(AuthHealth.capability) == true
        let now = dateNow()
        let next = capable ? signIn.visible(now: now) : []
        if next != signInBanner { signInBanner = next }
        let listed = capable ? signIn.providers ?? [] : nil
        if listed != signInSettings { signInSettings = listed }
        guard capable, let until = signIn.hiddenUntil(now: now) else { return }
        let after = signInAfter
        signInRecheck = Task { [weak self] in
            await after(until.timeIntervalSince(now))
            guard !Task.isCancelled else { return }
            self?.refreshSignIn()
        }
    }

    var hostSignInId: String? { pairing.map { SignInHealth.conversationId(hostKey: $0.pairing.macPubkey) } }

    var loginAvailable: Bool { hostInfo?.capabilities.contains(AuthHealth.loginCapability) == true }

    func signInAction(_ provider: AuthHealth.Provider) -> SignInHealth.Action {
        SignInHealth.action(provider, canLogin: loginAvailable)
    }

    private var signInWaiting: Bool {
        _ = signInExpired
        guard let id = hostSignInId else { return false }
        return conversations[id]?.items.contains { signInCard($0, in: id)?.waiting == true } == true
    }

    private func scheduleSignInExpiry() {
        guard let id = hostSignInId, let expiresAt = conversations[id]?.items.compactMap(\.signIn?.expiresAt).max() else { return }
        let left = expiresAt - now()
        guard left > 0 else { return }
        signInExpiry?.cancel()
        let after = signInAfter
        signInExpiry = Task { [weak self] in
            await after(TimeInterval(left) / 1000)
            guard !Task.isCancelled else { return }
            self?.signInExpired += 1
        }
    }

    var canStartSignIn: Bool { hostReady && hostSignInId != nil && !signInWaiting }

    func startSignIn(_ provider: AuthHealth.Provider) {
        guard case .signIn(let command) = signInAction(provider), canStartSignIn, let id = hostSignInId else { return }
        send(command, in: id)
        signInTitlePending = true
        requestedConversation = id
    }

    func signInCard(_ item: ChatItem, in convId: String) -> SignInHealth.Card? {
        SignInHealth.card(item, in: conversations[convId], now: now(), cancelled: signInCancelled.contains(item.id))
    }

    func copyCodeAndOpen(_ item: ChatItem, copy: (String) -> Void, open: (URL) -> Void) {
        guard let code = item.signIn, let url = URL(string: code.url) else { return }
        copy(code.code)
        open(url)
        signInCopied.insert(item.id)
    }

    func cancelSignIn(_ item: ChatItem, in convId: String) {
        guard item.signIn != nil, !signInCancelled.contains(item.id) else { return }
        signInCancelled.insert(item.id)
        send("/stop", in: convId)
    }

    func signInAgain(_ item: ChatItem, in convId: String) {
        guard let items = conversations[convId]?.items, let index = items.firstIndex(where: { $0.id == item.id }) else { return }
        let typed = items[..<index].last { $0.kind == .user && SignInHealth.isSignInTurn($0.text) }?.text
        let listed = signInSettings?.lazy.compactMap { if case .signIn(let command) = self.signInAction($0) { command } else { nil } }.first
        guard let command = typed ?? listed, hostReady else { return }
        if signInCard(item, in: convId) == .expired { send("/stop", in: convId) }
        send(command, in: convId)
        signInTitlePending = true
    }

    private func forgetDirectPath(room: String) {
        RacingConnection.forgetRaceWinners(room: room)
        DirectHintStore().forget(room: room)
    }

    func enterDemo() {
        enterDemo(saved: LiveSnapshot(pairing: pairing, conversations: conversations, crons: crons, hostInfo: hostInfo))
    }

    private func enterDemo(saved: LiveSnapshot?) {
        guard !isDemo else { return }
        disconnect()
        drafts.flush()
        drafts.persists = false
        if demoAttachments { downloads.persists = false }
        resetTransientState()
        runtime = .demo(saved: saved)
        pairing = nil
        conversations = [:]
        crons = DemoData.crons
        hostInfo = nil
        Self.logger.debug("Entering memory-only demo mode")
        listen(to: DemoTransport())
    }

    func exitDemo() {
        guard case .demo(let saved) = runtime else { return }
        disconnect()
        if demoAttachments {
            for item in conversations.values.flatMap(\.items) { item.attachments?.forEach(AttachmentFiles.remove) }
        }
        resetTransientState()
        runtime = .live
        drafts.persists = true
        downloads.persists = true
        drafts.reload()
        pairing = saved?.pairing
        conversations = saved?.conversations ?? [:]
        crons = saved?.crons
        hostInfo = saved?.hostInfo
        Self.logger.debug("Leaving memory-only demo mode")
        guard saved != nil else { return bootLive() }
        updateBadge()
        publishWidgets()
        connect()
    }

    private func loadPairing() {
        do {
            pairing = try Pairing.load(storage: storage, state: migration)
            if pairingUnread { pairingError = nil }
            pairingUnread = false
        } catch {
            pairingUnread = true
            pairingError = String(localized: "Couldn’t read this device’s pairing: \(error.localizedDescription)")
        }
        if !pairingUnread { downloads.bind(to: pairing?.downloadsKey) }
        guard pairing != nil else { return }
        for conversation in cache.loadAll() { conversations[conversation.id] = conversation }
        scheduleSignInExpiry()
    }

    func reloadDownloads() {
        guard downloads.reload(), !pairingUnread else { return }
        downloads.bind(to: pairing?.downloadsKey)
    }

    private func dropAttachmentDrafts() {
        attachmentDrafts.values.flatMap { $0.values.joined() }.forEach(AttachmentFiles.remove)
        attachmentDrafts = [:]
    }

    private func clearTurns() {
        runStarts.removeAll()
        for timer in typingTimers.values { timer.cancel() }
        typingTimers = [:]
        typing = []
        typingDeadlines = [:]
        for timer in stallTimers.values { timer.cancel() }
        stallTimers = [:]
        stalled = []
    }

    private func resetTransientState() {
        remote = RemoteControlStore()
        remoteSignals = nil
        approvalCards.removeAll()
        confirmedApprovalCards.removeAll()
        clearTurns()
        inFlightTimer?.cancel()
        inFlightTimer = nil
        queue = RequestQueue()
        clearHistoryRepair()
        unplacedReads = [:]
        transfers.sessionLost()
        finishCronWait()
        pendingPairing = nil
        pairingError = nil
        requestedConversation = nil
        requestedMessage = nil
        composeRequest = nil
        visible = nil
        onScreen = []
        drafts.reload()
        chatReadingAnchors = [:]
        foreground = nil
        activeSent = false
        automationDrafts = [:]
        dropAttachmentDrafts()
        devices = nil
        devicesError = nil
        invite = nil
        pendingDevice = nil
        deviceAdding = nil
        notice = nil
        deleted = nil
        cronsError = nil
    }

    private func connect() {
        guard !isDemo, let pairing else { return }
        #if os(iOS)
        let platformCapabilities = [Self.approvalsCapability, RemoteSession.capability]
        #else
        let platformCapabilities = [RemoteSession.capability, HostState.capability]
        #endif
        let local = PeerInfo(app: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0",
            name: DeviceModel.name, capabilities: [Attachment.capability, Devices.capability, ReplyTo.capability, Reaction.capability,
                Attachment.resumeCapability, Direct.capability, UnversionedWire.capability, Presentation.capability,
                AuthHealth.capability, AuthHealth.loginCapability, ErrorInfo.reasonCapability, ErrorInfo.sessionReportCapability, HistoryRequest.repairCapability] + platformCapabilities,
            minPluginVersion: PeerInfo.requiredPluginVersion)
        let connection: any ClientTransport
        do {
            connection = try makeTransport(pairing, local)
        } catch {
            Self.connectionLog.error("connect failed, pairing kept: \(String(describing: error), privacy: .public)")
            pairingError = pairing.paired ? String(localized: "Couldn’t connect with this device’s pairing.")
                : String(localized: "This pairing code can’t be used.")
            return
        }
        pairingError = nil
        self.connection = connection
        outageMemory.appRuns()
        #if os(iOS)
        if let hostKey = Data(base64URLEncoded: pairing.pairing.macPubkey),
           let key = try? PushPreview.key(myPriv: pairing.identity.sessionPrivateKey, theirPub: hostKey) {
            PreviewKeychain.save(key)
        }
        #endif
        listen(to: connection)
    }

    static func race(pairing: Pairing, local: PeerInfo) throws -> any ClientTransport {
        #if os(iOS)
        let previewKeys: (@Sendable (Data) -> Bool)? = { PreviewKeychain.rotatePQ(to: $0) }
        #else
        let previewKeys: (@Sendable (Data) -> Bool)? = nil
        #endif
        return try RacingConnection(pairing: pairing.pairing, identity: pairing.identity, relayKnows: pairing.relayKnows, local: local,
            unversionedWire: pairing.unversionedWire == true, pinPQ: { [identity = pairing.identity] in
                guard var stored = try? Pairing.load(), stored.identity == identity, stored.pairing.pq != true else { return }
                stored.pairing.pq = true
                do { try stored.save() } catch {
                    AppModel.connectionLog.error("pq1 pin save failed: \(String(describing: error), privacy: .public)")
                }
            }, previewKeys: previewKeys)
    }

    private func listen(to connection: any ClientTransport) {
        self.connection = connection
        let generation = connectionGeneration
        let pushToken = isDemo ? nil : pushToken
        listener = Task { [weak self] in
            let updates = await connection.updates()
            guard !Task.isCancelled else { return }
            if let pushToken { await connection.registerPush(deviceToken: pushToken) }
            guard !Task.isCancelled else { return }
            await connection.start()
            guard !Task.isCancelled else {
                await connection.stop()
                return
            }
            for await update in updates {
                guard !Task.isCancelled, let self, generation == self.connectionGeneration else { return }
                self.apply(update)
            }
        }
    }

    private func disconnect() {
        connectionGeneration += 1
        clearHistoryRepair()
        listener?.cancel()
        listener = nil
        if let connection { Task { await connection.stop() } }
        connection = nil
        state = .offline
        remoteLost()
        outageMemory.reset()
        route = nil
        routeChangedAt = nil
        signIn.sessionLost()
        refreshSignIn()
    }

    func resume() {
        if !isDemo, pairing == nil, pairingUnread {
            loadPairing()
            updateBadge()
        }
        setActive(true)
        takeShares()
        if pairingSaveError != nil { updatePairing { _ in } }
        guard let connection else { return connect() }
        outageMemory.appRuns()
        Task { await connection.reconnect() }
    }

    func prewarm() {
        lifecycle.becomeInactive()
        expireTyping()
        guard !isDemo else { return }
        guard let connection else { return connect() }
        outageMemory.appRuns()
        Task { await connection.reconnect() }
    }

    private func shareSent() {
        guard active, !isDemo, let connection else { return }
        outageMemory.appRuns()
        Task { await connection.reconnect() }
    }

    var hasUnsent: Bool {
        !isDemo && conversations.values.contains { $0.items.contains { $0.kind == .user && ($0.status ?? .queued) < .sent } }
    }

    func waitUntilSent(limit: Duration) async -> Bool {
        let deadline = ContinuousClock.now + limit
        while hasUnsent {
            guard ContinuousClock.now < deadline else { return false }
            try? await Task.sleep(for: .milliseconds(200))
        }
        return true
    }

    func enterBackground() -> SceneLifecycle.Visit {
        let visit = lifecycle.enterBackground()
        updateForeground()
        publishWidgets()
        return visit
    }

    @discardableResult
    func suspend(visit: SceneLifecycle.Visit) -> Task<Void, Never>? {
        guard lifecycle.suspend(visit: visit) else { return nil }
        updateForeground()
        publishWidgets()
        guard !isDemo, let connection else { return nil }
        return Task {
            try? await Task.sleep(for: .milliseconds(500))
            guard lifecycle.stillSuspended(visit: visit) else { return }
            outageMemory.appStops()
            await connection.stop()
        }
    }

    func setActive(_ active: Bool) {
        if active { lifecycle.becomeActive() } else { lifecycle.becomeInactive() }
        updateForeground()
        publishWidgets()
        guard active else { return }
        expireTyping(answered: state != .ready)
        refreshSignIn()
        if signInWaiting, let id = hostSignInId { open(id) }
    }

    func setVisible(_ convId: String?, leaving: String? = nil) {
        if convId == nil, let leaving, visible != leaving { return }
        visible = convId
        syncApprovals(in: convId)
        updateForeground()
        if !isDemo, let convId { removeDelivered(convId, nil) }
    }

    func setOnScreen(_ convId: String, _ shown: Bool) {
        if shown { onScreen.insert(convId) } else { onScreen.remove(convId) }
    }

    private func inView(_ convId: String) -> Bool {
        convId == foreground || (active && onScreen.contains(convId))
    }

    private func updateForeground() {
        let next = active ? visible : nil
        guard next != foreground || active != activeSent else { return }
        foreground = next
        activeSent = active
        transmit(.foreground(Foreground(convId: next, active: active)))
    }

    func backgroundWake() async {
        guard !isDemo, paired, !active else { return }
        let lifecycle = self.lifecycle
        let generation = connectionGeneration
        if let connection {
            outageMemory.appRuns()
            await connection.reconnect()
        } else { connect() }
        for _ in 0..<40 where state != .ready {
            guard generation == connectionGeneration, !isDemo, self.lifecycle == lifecycle else { return }
            try? await Task.sleep(for: .milliseconds(250))
        }
        try? await Task.sleep(for: .seconds(2))
        guard generation == connectionGeneration, !isDemo, self.lifecycle == lifecycle, !active, let connection else { return }
        outageMemory.appStops()
        await connection.stop()
    }

    private func showNotice(convId: String, title: String, text: String) {
        let line = text.split(whereSeparator: \.isNewline).lazy.map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty }
        guard let line, notice?.convId != convId else { return }
        notice = InAppNotice(convId: convId, title: noticeTitle(convId, hint: title), text: line)
    }

    private func noticeTitle(_ convId: String, hint: String) -> String {
        if let conversation = conversations[convId] { return conversation.displayTitle }
        let generic: Set = ["", "Yorozu", "Yorozu replied.", String(localized: "Yorozu replied.")]
        return generic.contains(hint) ? String(localized: "New Conversation") : hint
    }

    func showNotice(for convId: String, title: String, body: String) {
        guard !isDemo else { return }
        guard !inView(convId) else { return }
        showNotice(convId: convId, title: title, text: body)
    }

    func registerPush(_ token: String) {
        pushToken = token
        guard !isDemo, let connection else { return }
        let generation = connectionGeneration
        Task {
            guard generation == connectionGeneration, !isDemo else { return }
            await connection.registerPush(deviceToken: token)
        }
    }

    func conversation(convId: String?, ref: String?) -> String? {
        if let convId, WireEvent.isId(convId) { return convId }
        guard let ref else { return nil }
        return conversations.keys.first { YorozuCrypto.threadRef($0) == ref }
    }

    func requestNotifications() {
        guard !isDemo, paired else { return }
        Task {
            await authorizeNotifications()
            guard !isDemo else { return }
            badge = nil
            updateBadge()
        }
    }

    private func apply(_ update: RelayConnection.Update) {
        switch update {
        case .state(let new):
            Self.connectionLog.info("state \(String(describing: new), privacy: .public)")
            state = new
            if new != .ready {
                remoteLost()
                runStarts.removeAll()
                confirmedApprovalCards.removeAll()
                clearHistoryRepair()
                transfers.sessionLost()
                signIn.sessionLost()
            }
            refreshSignIn()
            outageMemory.apply(new)
            switch new {
            case .pairingFailed:
                if !paired { failPairing(String(localized: "The host refused this pairing code. It may have expired or been used. Run `openclaw yorozu pair` again.")) }
            case .unpaired:
                if !paired { failPairing(String(localized: "The host doesn’t know this device. Run `openclaw yorozu pair` again.")) }
            case .ready, .offline, .connecting, .hostOffline, .handshaking, .updateRequired:
                break
            }
        case .route(let next):
            Self.connectionLog.info("route \(next.rawValue, privacy: .public)")
            routeChangedAt = ConnectionRoute.switchedAt(previous: route, next: next, since: routeChangedAt, now: Date())
            route = next
        case .relayJoined:
            updatePairing { $0.relayKnows = true; $0.pairing.token = "" }
        case .relayUnreachable:
            Self.connectionLog.info("pairing: relay unreachable")
            pairingLANHints = pairing?.pairing.roomId.flatMap(DirectHintStore().load(room:))?.lan.isEmpty == false
            pairingRelayUnreachable = true
        case .sessionOpen(let host):
            Self.connectionLog.info("session open, host \(host.app, privacy: .public) OpenClaw \(host.hostVersion ?? "?", privacy: .public)")
            let unversionedWire = host.capabilities.contains(UnversionedWire.capability)
            if pairing?.unversionedWire != unversionedWire { updatePairing { $0.unversionedWire = unversionedWire } }
            if host.capabilities.contains(PQKex.capability), pairing?.pairing.pq != true { updatePairing { $0.pairing.pq = true } }
            hostInfo = host
            refreshDevices()
            remote.expire(now: now())
            #if os(macOS)
            sessionLive = true
            hostState = nil
            if remoteAvailable { remoteUnseenUntil = remoteUnseenSince + IdleUpdate.unseenRemote }
            #endif
            confirmedApprovalCards.removeAll()
            syncApprovals(in: visible)
            signIn.sessionLost()
            refreshSignIn()
            sessionsOpened += 1
            runStarts.removeAll()
            expireTyping()
            transfers.resumable = host.capabilities.contains(Attachment.resumeCapability)
            if !paired { updatePairing { $0.paired = true; $0.pairedAt = Date(); $0.pairing.secret = nil } }
            requestNotifications()
            publishShareDirectory()
            takeShares()
            pumpOutbox(resend: true)
            if !isDemo { transfers.resumeDownloads() }
            if active { transmit(.foreground(Foreground(convId: foreground, active: true))) }
            startSync()
            clearHistoryRepair()
            historyRepairEnabled = host.capabilities.contains(HistoryRequest.repairCapability)
            for id in onScreen { if let conversation = conversations[id] { repairHistory(conversation) } }
            for conversation in conversations.values where conversation.readPending == true {
                if let cursor = conversation.read { transmit(.readCursor(cursor)) }
            }
        case .accepted(let id):
            mark(id, .sent)
        case .event(let event):
            receive(event)
        }
    }

    private func failPairing(_ message: String) {
        Self.connectionLog.error("pairing failed: \(message, privacy: .public)")
        unpair()
        pairingError = message
    }

    private func updatePairing(_ change: (inout Pairing) -> Void) {
        guard !isDemo, var pairing else { return }
        change(&pairing)
        self.pairing = pairing
        do {
            try pairing.save(storage: storage)
            if pairingSaveError != nil, pairingError == pairingSaveError { pairingError = nil }
            pairingSaveError = nil
        } catch {
            Self.connectionLog.error("pairing save failed: \(String(describing: error), privacy: .public)")
            pairingSaveError = String(localized: "Couldn’t save the pairing: \(error.localizedDescription)")
            pairingError = pairingSaveError
        }
    }

    func flushDrafts() { drafts.flush() }

    func send(_ text: String, attachments: [ChatAttachment] = [], in convId: String, messageId: String = WireEvent.newId(),
        replyingTo target: ChatItem? = nil) {
        send(text, attachments: attachments, in: convId, messageId: messageId,
            storedReplyTo: target.map { ReplyTo(messageId: $0.id, text: $0.summary) })
    }

    func canResend(in convId: String, originalMessageId: String) -> Bool {
        hostReady && conversations[convId]?.items.contains { $0.id == originalMessageId && $0.kind == .user } == true
    }

    func resendUserMessage(in convId: String, originalMessageId: String, collapsing itemId: String) {
        guard canResend(in: convId, originalMessageId: originalMessageId), var conversation = conversations[convId],
              let original = conversation.items.first(where: { $0.id == originalMessageId && $0.kind == .user }) else { return }
        let files = (original.attachments ?? []).filter { $0.failure == nil }
        guard !original.text.isEmpty || !files.isEmpty else { return }
        let messageId = WireEvent.resendId(of: originalMessageId)
        if let index = conversation.items.firstIndex(where: { $0.id == itemId }) {
            conversation.items[index].resent = true
            store(conversation)
        }
        guard !conversation.items.contains(where: { $0.id == messageId }) else { return }
        let dropped = (original.attachments?.count ?? 0) - files.count
        send(original.text, attachments: files, in: convId, messageId: messageId, storedReplyTo: original.replyTo,
            notice: dropped == 0 ? nil : dropped == 1 ? String(localized: "1 attachment wasn’t resent")
                : String(localized: "\(dropped) attachments weren’t resent"))
    }

    private func send(_ text: String, attachments: [ChatAttachment], in convId: String, messageId: String, storedReplyTo: ReplyTo?,
        notice: String? = nil) {
        guard !isDemo || attachments.isEmpty || demoAttachments else { return }
        var attachments = attachments
        if isDemo { for index in attachments.indices { attachments[index].uploaded = true } }
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !attachments.isEmpty, WireEvent.isId(convId), WireEvent.isId(messageId) else { return }
        var item = ChatItem(id: messageId, kind: .user, text: text, ts: now(), status: .queued,
            attachments: attachments.isEmpty ? nil : attachments, replyTo: storedReplyTo, notice: notice)
        let sender = devices?.first(where: \.current)
        item.senderDeviceId = sender?.id ?? pairing.flatMap {
            $0.identity.signingPublicKey.isEmpty ? nil : $0.identity.signingPublicKey.base64URLEncodedString()
        }
        item.senderDeviceName = sender?.name
        if attachments.count > Attachment.maxPerMessage {
            item.rejected = String(localized: "A message can carry up to \(Attachment.maxPerMessage) attachments.")
        }
        append(item, to: convId)
        pumpOutbox(resend: false)
    }

    var attachmentsAvailable: Bool { isDemo ? demoAttachments : (hostInfo.map { $0.capabilities.contains(Attachment.capability) } ?? true) }
    var mediaMaxBytes: Int { hostInfo?.mediaMaxBytes ?? Attachment.defaultMaxBytes }
    var repliesAvailable: Bool { !isDemo && (hostInfo.map { $0.capabilities.contains(ReplyTo.capability) } ?? true) }
    var reactionsAvailable: Bool { !isDemo && hostInfo?.capabilities.contains(Reaction.capability) == true }
    var liveActivityPushAvailable: Bool { !isDemo && hostInfo?.capabilities.contains(ActivityReport.capability) == true }

    func report(_ report: ActivityReport) async -> Bool {
        guard let connection, liveActivityPushAvailable else { return false }
        return await connection.send(.liveActivity(report))
    }

    func react(_ emoji: String, to item: ChatItem, in convId: String) {
        guard let connection, reactionsAvailable, WireEvent.isId(convId), WireEvent.isId(item.id) else { return }
        let reaction = Reaction(convId: convId, messageId: item.id, emoji: emoji, remove: item.reactions?.user == emoji)
        let generation = connectionGeneration
        Task {
            guard await connection.send(.reaction(reaction)), generation == connectionGeneration else { return }
            var mine = reaction
            mine.by = .user
            receive(mine)
        }
    }

    private func receive(_ reaction: Reaction) {
        guard let by = reaction.by, var conversation = conversations[reaction.convId],
              let index = conversation.items.firstIndex(where: { $0.id == reaction.messageId }) else { return }
        var reactions = conversation.items[index].reactions ?? Reactions()
        let slot: WritableKeyPath<Reactions, String?> = by == .user ? \.user : \.agent
        if reaction.remove != true { reactions[keyPath: slot] = reaction.emoji }
        else if reactions[keyPath: slot] == reaction.emoji { reactions[keyPath: slot] = nil }
        else { return }
        conversation.items[index].reactions = reactions.user == nil && reactions.agent == nil ? nil : reactions
        store(conversation)
    }

    private func pumpOutbox(resend: Bool) {
        if resend { outboxResend = true }
        outboxAgain = true
        guard !outboxPumping else { return }
        outboxPumping = true
        Task {
            while outboxAgain {
                outboxAgain = false
                let all = outboxResend
                outboxResend = false
                guard await sendOutbox(all: all) else { break }
            }
            outboxPumping = false
            if outboxAgain { pumpOutbox(resend: false) }
        }
    }

    private func sendOutbox(all: Bool) async -> Bool {
        let generation = connectionGeneration
        let pending = conversations.values.flatMap { conversation in
            conversation.items.filter { item in
                guard item.kind == .user, item.rejected == nil, let status = item.status,
                      all ? status < .delivered : status == .queued else { return false }
                return !item.text.isEmpty || item.attachments?.contains { $0.failure == nil } == true
            }.map { (conversation.id, $0) }
        }
        for (convId, queued) in pending.sorted(by: { $0.1.ts < $1.1.ts }) {
            guard generation == connectionGeneration, let connection, state == .ready else { return false }
            for attachment in queued.attachments ?? [] where attachment.uploaded != true && attachment.failure == nil {
                switch await transfers.upload(attachment) {
                case .stored: updateAttachment(attachment.id, of: queued.id, in: convId) { $0.uploaded = true }
                case .refused(let why): updateAttachment(attachment.id, of: queued.id, in: convId) { $0.failure = why }
                case .interrupted: return false
                }
            }
            guard let item = conversations[convId]?.items.first(where: { $0.id == queued.id }) else { continue }
            let files = (item.attachments ?? []).filter { $0.uploaded == true && $0.failure == nil }.map(\.wire)
            guard !item.text.isEmpty || !files.isEmpty else { continue }
            let message = Message(convId: convId, messageId: item.id, text: item.text, attachments: files.isEmpty ? nil : files,
                replyTo: repliesAvailable ? item.replyTo : nil)
            guard await connection.send(message), generation == connectionGeneration else { return false }
            mark(item.id, .sending, in: convId)
        }
        return true
    }

    private func updateAttachment(_ id: String, of itemId: String, in convId: String, _ change: (inout ChatAttachment) -> Void) {
        guard var conversation = conversations[convId], let index = conversation.items.firstIndex(where: { $0.id == itemId }),
              let file = conversation.items[index].attachments?.firstIndex(where: { $0.id == id }) else { return }
        change(&conversation.items[index].attachments![file])
        store(conversation)
    }

    func fetch(_ attachment: ChatAttachment) {
        guard !isDemo else { return }
        transfers.fetch(attachment)
    }

    func approvals(in convId: String) -> [SystemApprovalCard] {
        approvalCards.values.filter { $0.update.convId == convId }.sorted {
            ($0.update.expiresAtMs, $0.update.cardId) < ($1.update.expiresAtMs, $1.update.cardId)
        }
    }

    func approvalConnected(_ cardId: String) -> Bool {
        state == .ready && confirmedApprovalCards.contains(cardId)
            && hostInfo?.capabilities.contains(Self.approvalsCapability) == true
    }

    func decideApproval(_ decision: SystemApprovalDecision, cardId: String, in convId: String) {
        guard visible == convId, var card = approvalCards[cardId], card.update.convId == convId,
              let event = card.select(decision, at: now(), connected: approvalConnected(cardId))
        else { return }
        approvalCards[cardId] = card
        transmit(event)
    }

    private func syncApprovals(in convId: String?) {
        guard !isDemo, let convId, WireEvent.isId(convId),
              hostInfo?.capabilities.contains(Self.approvalsCapability) == true
        else { return }
        transmit(.unknown(kind: "system_approval_sync", data: .object(["convId": .string(convId)])))
    }

    private func receiveApproval(_ event: WireEvent) {
        guard hostInfo?.capabilities.contains(Self.approvalsCapability) == true,
              let update = SystemApprovalUpdate.decode(event)
        else { return }
        if var previous = approvalCards[update.cardId] {
            guard update.convId == previous.update.convId, update.revision >= previous.update.revision else { return }
            previous.receive(update)
            approvalCards[update.cardId] = previous
        } else {
            if approvalCards.count >= 64 {
                guard let oldest = approvalCards.values.filter({
                    ![.pending, .applying].contains($0.update.status)
                }).min(by: { $0.update.expiresAtMs < $1.update.expiresAtMs }) else { return }
                approvalCards.removeValue(forKey: oldest.update.cardId)
                confirmedApprovalCards.remove(oldest.update.cardId)
            }
            approvalCards[update.cardId] = SystemApprovalCard(update)
        }
        confirmedApprovalCards.insert(update.cardId)
    }

    private func receive(_ event: WireEvent) {
        if case .unknown("system_approval", _) = event {
            receiveApproval(event)
            return
        }
        switch event {
        case .delivered(let ref):
            mark(ref.messageId, .delivered, in: ref.convId)
            ShareInbox.finish(messageId: ref.messageId)
        case .runStarted(let ref):
            if conversations[ref.convId]?.items.contains(where: { $0.id == ref.messageId }) != true {
                enqueue(.historyRequest(HistoryRequest(convId: ref.convId, after: conversations[ref.convId]?.newestSeq)))
            }
            mark(ref.messageId, .read, in: ref.convId)
            ShareInbox.finish(messageId: ref.messageId)
            let current = runStarts[ref.convId]?.current
            if current != ref.messageId { runStarts[ref.convId] = (ref.messageId, current) }
            setTyping(ref.convId, true)
            progressed(ref.convId)
        case .typing(let t):
            setTyping(t.convId, t.active)
        case .reply(let reply):
            let hostSignIn = reply.convId == hostSignInId
            guard hostSignIn || conversations[reply.convId]?.items.contains(where: { $0.id == reply.messageId }) != true else { return }
            if !hostSignIn, !inView(reply.convId) {
                let title = noticeTitle(reply.convId, hint: "")
                let text = reply.text.isEmpty ? (reply.attachments?.first.map { "📎 \($0.name)" } ?? "") : reply.text
                if active {
                    showNotice(convId: reply.convId, title: title, text: text)
                } else {
                    #if os(macOS)
                    if !isDemo { Notices.reply(convId: reply.convId, title: title, text: text) }
                    #endif
                }
            }
            let files = ChatAttachment.list(reply.attachments)
            let receivedAt = now()
            append(ChatItem(id: reply.messageId, kind: .agent, text: reply.text, ts: reply.ts, attachments: files, replyTo: reply.replyTo,
                presentation: reply.presentation, signIn: reply.signIn.map {
                    ChatItem.SignInCode(url: $0.url, code: $0.code, expiresAt: receivedAt + Int64($0.expiresIn) * 1000)
                }), to: reply.convId)
            if hostSignIn, reply.signIn != nil { scheduleSignInExpiry() }
            hideTyping(reply.convId)
            if hostSignIn, signInTitlePending {
                signInTitlePending = false
                if conversations[reply.convId]?.title?.isEmpty != false { rename(reply.convId, to: SignInHealth.conversationTitle) }
            }
        case .reaction(let reaction):
            receive(reaction)
        case .uploadAck, .uploadState, .chunk:
            transfers.receive(event)
        case .tool(let tool):
            let items = conversations[tool.convId]?.items ?? []
            let stored = items.first { $0.id == "tools:\(tool.messageId)" }?.tools?.first { $0.id == tool.callId }?.status
            let earlier = isEarlierTurn(tool.messageId, in: tool.convId)
            self.tool(tool)
            if stored ?? .running == .running, stored != tool.status, !earlier { progressed(tool.convId) }
        case .readCursor(let cursor):
            receive(cursor)
        case .error(let error) where error.attachmentId != nil:
            transfers.receive(event)
        case .error(let error):
            if let requestId = error.requestId {
                if let id = historyRepairs.first(where: { $0.value.requestId == requestId })?.key,
                    error.convId == nil || error.convId == id { historyRepairs[id] = nil }
                return
            }
            if ["internal", "bad_request", "unsupported"].contains(error.code),
                error.messageId.map({ queue.fail(messageId: $0) }) ?? queue.fail() { settle() }
            guard let convId = error.convId, WireEvent.isId(convId), let messageId = error.messageId else { return }
            if error.code == ChatItem.runFailed, error.reason == "interrupted",
               runStarts[convId]?.current == WireEvent.resendId(of: messageId),
               conversations[convId]?.items.contains(where: { $0.id == "error:\(messageId)" && $0.resent == true }) == true {
                return
            }
            reject(messageId, in: convId, error.message)
            if error.code == ChatItem.runFailed {
                upsertFailure(ChatItem.failedRow(error, messageId: messageId, ts: now()), in: convId)
            } else {
                append(ChatItem(id: "error:\(messageId)", kind: .error, text: String(localized: "The host couldn’t handle this: \(error.message)"),
                    ts: now(), errorCode: error.code, rawMessage: error.message), to: convId)
            }
            let running = runStarts[convId].map { $0.current == messageId } ?? !isEarlierTurn(messageId, in: convId)
            if error.code != "attachment_missing", running { setTyping(convId, false) }
        case .convList(let list):
            guard let summaries = list.conversations else { return }
            if queue.finish(answering: event) { settle() }
            let listed = Set(summaries.map(\.convId))
            if summaries.count < 2000 {
                for gone in conversations.values where !listed.contains(gone.id) && (gone.rev != nil || gone.items.isEmpty)
                    && !gone.items.contains(where: { $0.kind == .user && ($0.status ?? .queued) < .delivered }) {
                    forget(gone.id)
                }
            }
            for summary in summaries {
                var conversation = conversations[summary.convId]
                    ?? Conversation(id: summary.convId, createdAt: summary.updatedAt, updatedAt: summary.updatedAt,
                        read: unplacedReads.removeValue(forKey: summary.convId))
                let isNew = conversations[summary.convId] == nil
                let changed = conversation.title != summary.title || (conversation.archived == true) != (summary.archived == true)
                    || conversation.pinnedAt != summary.pinnedAt || conversation.section != summary.section
                    || conversation.originDeviceId != summary.originDeviceId || conversation.originDeviceName != summary.originDeviceName
                conversation.title = summary.title
                conversation.archived = summary.archived == true ? true : nil
                conversation.pinnedAt = summary.pinnedAt
                conversation.section = summary.section
                conversation.originDeviceId = summary.originDeviceId
                conversation.originDeviceName = summary.originDeviceName
                let sending = conversation.items.filter { $0.kind == .user && ($0.status ?? .queued) < .delivered }.map(\.ts).max()
                let time = max(summary.updatedAt, sending ?? .min)
                if isNew || changed || time != conversation.updatedAt {
                    conversation.updatedAt = time
                    store(conversation)
                }
                if conversation.rev != summary.rev { enqueue(catchUp(conversation)) }
            }
        case .history(let page):
            if let requestId = page.requestId {
                receiveHistoryRepair(page, requestId: requestId)
                return
            }
            let request = queue.inFlight
            if queue.finish(answering: event) {
                if case .historyRequest(let historyRequest) = request, historyRequest.before != nil {
                    queue.loadedOlder(page.convId)
                }
                settle()
            }
            history(page)
        case .cronList(let list):
            guard list.jobs != nil || list.error != nil else { return }
            if let jobs = list.jobs, list.error == nil { crons = jobs }
            cronsError = list.error
            finishCronWait()
        case .convUpdate(let update):
            apply(update)
        case .deviceList(let list):
            guard list.devices != nil || list.error != nil else { return }
            if let devices = list.devices { self.devices = devices }
            devicesError = list.error
        case .pairInvite(let answer):
            guard answer.link != nil || answer.error != nil else { return }
            if answer.target == nil { invite = answer }
            if case .asking(let code) = deviceAdding, answer.target == code.target,
               code.target == nil || answer.requestId == code.box { deliver(answer, to: code) }
        case .authHealth(let health):
            guard hostInfo?.capabilities.contains(AuthHealth.capability) == true else { return }
            signIn.receive(health)
            refreshSignIn()
        case .remoteSession(let session):
            guard remoteAvailable else { return }
            remote.receive(session, now: now())
            if remote.viewing == nil { remoteSignals = nil }
        case .remoteSignal(let signal):
            remote.confirm(signal.sessionId)
            guard remote.mediaAllowed(signal.sessionId) else { return }
            if let remoteSignals { remoteSignals(signal) } else { remote.queue(signal) }
        case .hostState(let reported):
            #if os(macOS)
            if hostReports { hostState = reported }
            #else
            _ = reported
            #endif
        case .peerInfo, .message, .upload, .uploadStatus, .download, .foreground, .historyRequest, .convPatch, .devicePatch, .liveActivity, .pushToken,
             .pushPreviewKey, .directHints, .unknown:
            break
        }
    }

    #if os(macOS)
    func setUnsent(_ composer: UUID, _ unsent: Bool) {
        if unsent { unsentComposers.insert(composer) } else { unsentComposers.remove(composer) }
    }

    var hostReports: Bool { !isDemo && hostInfo?.capabilities.contains(HostState.capability) == true }
    #endif

    var remoteAvailable: Bool { !isDemo && hostInfo?.capabilities.contains(RemoteSession.capability) == true }

    func remoteBubbles(in convId: String) -> [RemoteBubble] { remote.bubbles(in: convId) }

    func startRemote(_ sessionId: String) {
        guard state == .ready, remoteAvailable, let connection, let event = remote.tap(sessionId, now: now()) else { return }
        let generation = connectionGeneration
        let timeout = remoteConnectTimeout
        Task { [weak self] in
            let sent = generation == self?.connectionGeneration ? await connection.send(.remoteSession(event)) : false
            guard let self else { return }
            guard sent else { return self.remoteFailed(sessionId, reason: "disconnected") }
            try? await Task.sleep(for: timeout)
            self.remoteFailed(sessionId, reason: "connect_timeout")
        }
    }

    private func remoteFailed(_ sessionId: String, reason: String) {
        guard remote.bubbles[sessionId]?.phase == .connecting else { return }
        if remote.viewing == sessionId { remoteSignals = nil }
        remote.connectFailed(sessionId, reason: reason)
    }

    private func remoteLost() {
        #if os(macOS)
        hostState = nil
        if sessionLive {
            sessionLive = false
            remoteUnseenSince = now()
        }
        #endif
        remote.sessionLost()
        remoteSignals = nil
    }

    func viewRemote(_ sessionId: String) {
        remote.view(sessionId)
    }

    func endRemote(_ sessionId: String) {
        if remote.viewing == sessionId {
            remoteSignals = nil
            remote.stopViewing()
        }
        guard let event = remote.end(sessionId) else { return }
        transmit(.remoteSession(event))
    }

    func sendRemoteSignal(_ signal: RemoteSignal) {
        guard remote.mediaAllowed(signal.sessionId) else { return }
        transmit(.remoteSignal(signal))
    }

    func attachRemote(_ sessionId: String, signals: @escaping (RemoteSignal) -> Void) -> [RemoteSignal] {
        guard remote.mediaAllowed(sessionId) else { return [] }
        remoteSignals = signals
        return remote.drain(sessionId)
    }

    func open(_ convId: String) {
        guard WireEvent.isId(convId), let conversation = conversations[convId] else { return }
        enqueue(catchUp(conversation), first: true)
        repairHistory(conversation)
    }

    func olderHistoryTrigger(_ convId: String) -> Int? {
        olderRequests[convId] ?? conversations[convId]?.olderHistoryCursor
    }

    func loadOlder(_ convId: String) {
        guard let conversation = conversations[convId], conversation.complete != true, olderRequests[convId] == nil else { return }
        guard let cursor = conversation.olderHistoryCursor else { return enqueue(catchUp(conversation), first: true) }
        queue.loadOlder(convId, before: cursor)
        pump()
    }

    private func catchUp(_ conversation: Conversation) -> WireEvent {
        .historyRequest(HistoryRequest(convId: conversation.id, after: conversation.newestSeq))
    }

    private func clearHistoryRepair() {
        historyRepairEnabled = false
        historyRepairs.removeAll()
        historyRepaired.removeAll()
    }

    private func repairHistory(_ conversation: Conversation) {
        let id = conversation.id
        guard !isDemo, state == .ready, let connection, historyRepairEnabled,
            !historyRepaired.contains(id), historyRepairs[id] == nil,
            let newest = conversation.newestSeq, newest < Int.max else { return }
        var uuid = UUID().uuid
        let requestId = withUnsafeBytes(of: &uuid) { Data($0) }.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let request = HistoryRequest(convId: id, before: newest + 1, requestId: requestId)
        historyRepairs[id] = request
        scheduleTransportEffect { [weak self] in
            guard self?.historyRepairs[id] == request else { return }
            if await connection.send(.historyRequest(request)) {
                Task { [weak self] in
                    try? await Task.sleep(for: Self.requestTimeout)
                    if let self, self.historyRepairs[id] == request { self.historyRepairs[id] = nil }
                }
            } else if let self, self.historyRepairs[id] == request {
                self.historyRepairs[id] = nil
            }
        }
    }

    private func receiveHistoryRepair(_ page: History, requestId: String) {
        let id = page.convId
        guard let request = historyRepairs[id], request.requestId == requestId, page.after == nil,
            let before = page.before, request.before == before,
            var conversation = conversations[id], let oldest = conversation.oldestSeq else { return }
        historyRepairs[id] = nil
        historyRepaired.insert(id)
        let held = conversation.items.count
        conversation.insertMissing(page.items.filter { $0.seq >= oldest && $0.seq < before }.map(ChatItem.init))
        if conversation.items.count > held { store(conversation) }
    }

    private func startSync() {
        queue.restart()
        inFlightTimer?.cancel()
        inFlightTimer = nil
        pump()
    }

    private func enqueue(_ request: WireEvent, first: Bool = false) {
        queue.enqueue(request, first: first)
        pump()
    }

    private func settle() {
        inFlightTimer?.cancel()
        inFlightTimer = nil
        pump()
    }

    private func pump() {
        guard state == .ready, let connection, let request = queue.take() else { return }
        inFlightTimer = Task { [weak self] in
            try? await Task.sleep(for: Self.requestTimeout)
            guard !Task.isCancelled, let self, self.queue.fail(request) else { return }
            self.settle()
        }
        scheduleTransportEffect { [self] in
            let sent = await connection.send(request)
            if !sent, queue.fail(request) { inFlightTimer?.cancel() }
        }
    }

    var devicesAvailable: Bool { isDemo || hostInfo?.capabilities.contains(Devices.capability) == true }

    func refreshDevices() {
        guard devicesAvailable else { return }
        transmit(.deviceList(DeviceList()))
    }

    var inviteAvailable: Bool { !isDemo && hostInfo?.capabilities.contains(Invite.capability) == true }

    var hostReady: Bool { connection != nil && state == .ready && hostInfo != nil }

    static var stillConnecting: String {
        String(localized: "Yorozu is still connecting to your host. Try again once it’s connected.")
    }

    func requestInvite(target: PairInvite.Target? = nil, requestId: String? = nil) {
        guard !isDemo else { return }
        if target == nil { invite = nil }
        var request = PairInvite()
        request.target = target
        request.requestId = requestId
        transmit(.pairInvite(request))
    }

    func setPush(_ on: Bool, for id: String) {
        guard !isDemo else { return }
        transmit(.devicePatch(DevicePatch(id: id, push: on)))
    }

    func renameDevice(_ id: String, to name: String) {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.utf16.count <= 64, devices?.contains(where: { $0.id == id }) == true else { return }
        transmit(.devicePatch(DevicePatch(id: id, name: name)))
    }

    func removeDevice(_ id: String) {
        guard !isDemo else { return }
        transmit(.devicePatch(DevicePatch(id: id, removed: true)))
    }

    func unpairEverywhere() async {
        if isDemo { return exitDemo() }
        if let me = devices?.first(where: \.current), let connection {
            _ = await connection.send(.devicePatch(DevicePatch(id: me.id, removed: true)))
            try? await Task.sleep(for: .milliseconds(500))
        }
        unpair()
    }

    func refreshCrons() async {
        if isDemo {
            crons = DemoData.crons
            return
        }
        guard let connection, await connection.send(.cronList(CronList())) else { return }
        await withCheckedContinuation { continuation in
            cronWaiters.append(continuation)
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(10))
                self?.finishCronWait()
            }
        }
    }

    private func history(_ page: History) {
        guard WireEvent.isId(page.convId) else { return }
        let now = self.now()
        var conversation = conversations[page.convId] ?? Conversation(id: page.convId, createdAt: now, updatedAt: 0,
            read: unplacedReads.removeValue(forKey: page.convId))
        let answers = { (items: [ChatItem]) in items.filter { $0.kind == .agent }.count }
        let answered = answers(conversation.items)
        conversation.merge(page.items.map(ChatItem.init))
        if page.before == nil, answers(conversation.items) > answered, conversation.answered { hideTyping(page.convId) }
        let seqs = page.items.map(\.seq)
        let low = seqs.min(), high = seqs.max()
        if page.after == nil {
            let cursor = conversation.olderHistoryCursor
            conversation.historyBefore = cursor
            if let before = page.before {
                if before == cursor, conversation.complete != true {
                    conversation.historyBefore = low ?? before
                    conversation.complete = !page.more
                }
            } else if cursor == nil || low.map({ $0 > (conversation.newestSeq ?? .min) }) == true {
                conversation.historyBefore = low
                conversation.complete = !page.more
            } else if let cursor, let low, let high, low <= cursor, cursor <= high {
                conversation.historyBefore = low
                if !page.more { conversation.complete = true }
            }
            if let low { conversation.oldestSeq = min(conversation.oldestSeq ?? low, low) }
        }
        if let high, page.before == nil { conversation.newestSeq = max(conversation.newestSeq ?? high, high) }
        if page.before == nil {
            if page.after != nil && page.more {
                enqueue(.historyRequest(HistoryRequest(convId: page.convId, after: conversation.newestSeq)), first: true)
            } else if page.rev > 0 || !page.items.isEmpty {
                conversation.rev = page.rev
            }
        }
        if conversation.createdAt > (conversation.items.first?.ts ?? .max) { conversation.createdAt = conversation.items[0].ts }
        store(conversation)
    }

    private func finishCronWait() {
        for waiter in cronWaiters { waiter.resume() }
        cronWaiters = []
    }

    private func mark(_ messageId: String, _ status: SendStatus, in convId: String? = nil) {
        guard let convId = convId ?? conversations.first(where: { $0.value.items.contains { $0.id == messageId } })?.key,
              var conversation = conversations[convId],
              let index = conversation.items.firstIndex(where: { $0.id == messageId && $0.kind == .user }),
              (conversation.items[index].status ?? .queued) < status else { return }
        conversation.items[index].status = status
        store(conversation)
    }

    func discard(_ messageId: String) {
        guard var conversation = conversations.values.first(where: { $0.items.contains { $0.id == messageId } }),
              let index = conversation.items.firstIndex(where: { $0.id == messageId && $0.kind == .user && $0.status == .queued }) else { return }
        let item = conversation.items.remove(at: index)
        conversation.items.removeAll { $0.id == "error:\(messageId)" }
        store(conversation)
        if !isDemo { for file in item.attachments ?? [] { AttachmentFiles.remove(file) } }
        ShareInbox.finish(messageId: messageId)
    }

    private func reject(_ messageId: String, in convId: String, _ reason: String) {
        guard var conversation = conversations[convId],
              let index = conversation.items.firstIndex(where: { $0.id == messageId && $0.kind == .user }),
              (conversation.items[index].status ?? .queued) < .delivered else { return }
        conversation.items[index].rejected = reason
        store(conversation)
        ShareInbox.finish(messageId: messageId)
    }

    private func append(_ item: ChatItem, to convId: String) {
        guard WireEvent.isId(convId) else { return }
        let now = self.now()
        var conversation = conversations[convId]
            ?? Conversation(id: convId, createdAt: now, updatedAt: now, read: unplacedReads.removeValue(forKey: convId))
        guard !conversation.items.contains(where: { $0.id == item.id }) else { return }
        if item.kind == .user, conversations[convId] == nil {
            conversation.originDeviceId = item.senderDeviceId
            conversation.originDeviceName = item.senderDeviceName
        }
        conversation.items.append(item)
        conversation.updatedAt = now
        store(conversation)
    }

    private func upsertFailure(_ item: ChatItem, in convId: String) {
        guard var conversation = conversations[convId], let index = conversation.items.firstIndex(where: { $0.id == item.id }) else {
            return append(item, to: convId)
        }
        guard conversation.items[index].resent != true else { return }
        conversation.items[index].text = item.text
        conversation.items[index].errorCode = item.errorCode
        conversation.items[index].reason = item.reason
        conversation.items[index].provider = item.provider
        conversation.items[index].rawMessage = item.rawMessage
        store(conversation)
    }

    private func tool(_ tool: Tool) {
        let id = "tools:\(tool.messageId)"
        var conversation = conversations[tool.convId]
        if conversation?.items.contains(where: { $0.id == id }) != true {
            append(ChatItem(id: id, kind: .tools, text: "", ts: now(), tools: []), to: tool.convId)
            conversation = conversations[tool.convId]
        }
        guard var conversation, let index = conversation.items.firstIndex(where: { $0.id == id }) else { return }
        var calls = conversation.items[index].tools ?? []
        if let call = calls.firstIndex(where: { $0.id == tool.callId }) {
            if calls[call].status == .running { calls[call].status = tool.status }
            calls[call].name = tool.name
        } else {
            calls.append(ToolCall(id: tool.callId, name: tool.name, status: tool.status))
        }
        conversation.items[index].tools = calls
        store(conversation)
    }

    private func store(_ conversation: Conversation) {
        let conversation = conversation.withResentMarked
        conversations[conversation.id] = conversation
        if !isDemo { cache.save(conversation) }
        updateBadge()
        publishShareDirectory()
        publishWidgets()
    }

    func takeShares() {
        guard !isDemo, paired else { return }
        for (share, folder) in pendingShares() {
            let messageId = folder.lastPathComponent.lowercased()
            guard WireEvent.isId(messageId) else { continue }
            if let existing = conversations.values.flatMap(\.items).first(where: { $0.id == messageId && $0.kind == .user }) {
                if (existing.status ?? .queued) >= .delivered { ShareInbox.finish(messageId: messageId) }
                else { pumpOutbox(resend: state == .ready) }
                continue
            }
            let convId = share.convId.flatMap { WireEvent.isId($0) && conversations[$0] != nil ? $0 : nil } ?? messageId
            var files: [ChatAttachment] = []
            if let name = share.fileName {
                do {
                    files.append(try AttachmentStaging.stage(file: folder.appending(path: name), limit: mediaMaxBytes))
                } catch {
                    append(ChatItem(id: "error:\(messageId)", kind: .error, text: error.localizedDescription, ts: now()), to: convId)
                    continue
                }
            }
            if var conversation = conversations[convId], conversation.items.contains(where: { $0.id == "error:\(messageId)" }) {
                conversation.items.removeAll { $0.id == "error:\(messageId)" }
                store(conversation)
            }
            send(share.text, attachments: files, in: convId, messageId: messageId)
        }
    }

    private func publishShareDirectory() {
        guard !isDemo, paired else { return }
        let rows = list.prefix(30).map { conversation in
            let title = conversation.displayTitle
            return ShareInbox.Conversation(id: conversation.id, title: String(title.prefix(80)))
        }
        ShareInbox.publish(.init(conversations: Array(rows), maxBytes: mediaMaxBytes))
    }

    var awaitingReply: [String] {
        let since = now() - awaitingWindow
        return conversations.values.filter { conversation in
            if hostWorking(conversation.id) { return true }
            guard let last = conversation.items.last(where: { $0.kind != .tools }), last.kind == .user, last.rejected == nil else { return false }
            return (last.status ?? .queued) >= .sending && last.ts >= since
        }.map(\.id)
    }

    func publishWidgets() {
        guard !isDemo, pairing != nil else { return }
        WidgetPublisher.publish(WidgetSnapshot(conversations: Array(conversations.values), previews: WidgetStore.previews,
            accent: UserDefaults.standard.string(forKey: Accent.key), live: active, hiding: hostSignInId))
    }

    func newConversationId() -> String {
        let id = WireEvent.newId()
        composeRequest = ComposeRequest(convId: id, talk: false)
        return id
    }

    func open(_ link: WidgetLink) {
        guard isDemo || pairing != nil else { return }
        switch link {
        case .conversation(let convId):
            guard !isDemo, WireEvent.isId(convId) else { return }
            requestedConversation = convId
        case .new, .ask, .talk:
            let convId = WireEvent.newId()
            composeRequest = ComposeRequest(convId: convId, talk: link == .talk)
            requestedConversation = convId
        }
    }

    func rename(_ convId: String, to title: String) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        patch(ConvPatch(convId: convId, title: title)) { $0.title = title.isEmpty ? $0.title : title }
    }

    func setArchived(_ convId: String, _ archived: Bool) {
        patch(ConvPatch(convId: convId, archived: archived)) {
            $0.archived = archived ? true : nil
            if archived { $0.pinnedAt = nil }
        }
    }

    func setSection(_ convId: String, to value: String) {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.utf16.count <= 64 else { return }
        let section = value.isEmpty ? nil : value
        patch(ConvPatch(convId: convId, section: .some(section))) { $0.section = section }
    }

    var sections: [String] { Set(conversations.values.compactMap(\.section)).sorted() }

    func renameSection(_ name: String, to value: String) -> String? {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.utf16.count <= 64 else { return nil }
        if value != name { moveSection(name, to: value) }
        return value
    }

    func deleteSection(_ name: String) { moveSection(name, to: "") }

    private func moveSection(_ name: String, to value: String) {
        for conversation in conversations.values where conversation.section == name { setSection(conversation.id, to: value) }
    }

    func setPinned(_ convId: String, _ pinned: Bool) {
        patch(ConvPatch(convId: convId, pinned: pinned)) { $0.pinnedAt = pinned ? $0.pinnedAt ?? self.now() : nil }
    }

    @discardableResult
    func delete(_ convId: String) -> Bool {
        guard conversations[convId]?.archived == true else { return false }
        patch(ConvPatch(convId: convId, deleted: true)) { _ in }
        return true
    }

    var canOrganize: Bool { canPatch && hostInfo?.capabilities.contains("thread-sections") == true }
    var canPatch: Bool { state == .ready }

    private func patch(_ patch: ConvPatch, local: @escaping (inout Conversation) -> Void) {
        guard let connection, WireEvent.isId(patch.convId) else { return }
        let generation = connectionGeneration
        scheduleTransportEffect { [self] in
            guard await connection.send(.convPatch(patch)), generation == connectionGeneration else { return }
            if patch.deleted == true { return forget(patch.convId) }
            guard var conversation = conversations[patch.convId] else { return }
            local(&conversation)
            store(conversation)
        }
    }

    private func apply(_ update: ConvUpdate) {
        if update.deleted == true { return forget(update.convId) }
        var conversation = conversations[update.convId]
            ?? Conversation(id: update.convId, createdAt: now(), updatedAt: now(), read: unplacedReads.removeValue(forKey: update.convId))
        conversation.title = update.title
        conversation.archived = update.archived == true ? true : nil
        conversation.pinnedAt = update.pinnedAt
        conversation.section = update.section
        conversation.originDeviceId = update.originDeviceId
        conversation.originDeviceName = update.originDeviceName
        guard conversation != conversations[update.convId] else { return }
        store(conversation)
    }

    private(set) var deleted: String?

    private func forget(_ convId: String) {
        drafts.remove(convId)
        remote.forget(convId: convId)
        runStarts[convId] = nil
        historyRepairs[convId] = nil
        historyRepaired.remove(convId)
        guard let gone = conversations.removeValue(forKey: convId) else { return }
        deleted = convId
        chatReadingAnchors[convId] = nil
        if !isDemo { cache.remove(convId) }
        let waiting = Set(ShareInbox.pending().map { $0.folder.lastPathComponent.lowercased() })
        let retained = gone.items.filter { $0.kind == .user && ($0.status ?? .queued) < .delivered && waiting.contains($0.id) }
        for item in retained { append(item, to: WireEvent.newId()) }
        if !retained.isEmpty { pumpOutbox(resend: true) }
        if !isDemo || demoAttachments {
            for file in gone.items.filter({ item in !retained.contains(where: { $0.id == item.id }) })
                .flatMap({ $0.attachments ?? [] }) { AttachmentFiles.remove(file) }
        }
        setTyping(convId, false)
        automationDrafts[convId] = nil
        for window in attachmentDrafts.keys {
            attachmentDrafts[window]?.removeValue(forKey: convId)?.forEach(AttachmentFiles.remove)
        }
        attachmentDrafts = attachmentDrafts.filter { !$0.value.isEmpty }
        updateBadge()
        publishShareDirectory()
        publishWidgets()
    }

    func markRead(_ convId: String, explicit: Bool) {
        guard let conversation = conversations[convId], let latest = conversation.latestReply else { return }
        let held = conversation.read
        let unread = explicit ? false : held?.unread == true
        let ahead = latest.ts > conversation.readUpTo
        guard ahead || held?.unread != unread else { return }
        setRead(ReadCursor(convId: convId, messageId: ahead ? latest.id : held!.messageId,
            ts: ahead ? latest.ts : held!.ts, unread: unread), in: conversation)
    }

    func markUnread(_ convId: String) {
        guard let conversation = conversations[convId], var cursor = conversation.read, !cursor.unread else { return }
        cursor.unread = true
        setRead(cursor, in: conversation)
    }

    private func setRead(_ cursor: ReadCursor, in conversation: Conversation) {
        var conversation = conversation
        conversation.read = cursor
        conversation.readPending = true
        store(conversation)
        transmit(.readCursor(cursor))
        if !isDemo, !cursor.unread { removeDelivered(cursor.convId, cursor.ts) }
    }

    private func receive(_ cursor: ReadCursor) {
        if !isDemo, !cursor.unread { removeDelivered(cursor.convId, cursor.ts) }
        guard var conversation = conversations[cursor.convId] else {
            unplacedReads[cursor.convId] = cursor
            return
        }
        if conversation.readPending == true, let mine = conversation.read {
            if cursor.ts >= mine.ts && cursor.unread == mine.unread {
                conversation.readPending = nil
                conversation.read = cursor
            } else if cursor.ts > mine.ts {
                conversation.read = ReadCursor(convId: cursor.convId, messageId: cursor.messageId, ts: cursor.ts, unread: mine.unread)
            }
        } else {
            conversation.read = cursor
        }
        guard conversation != conversations[cursor.convId] else { return }
        store(conversation)
    }

    private func scheduleTransportEffect(_ effect: @escaping @MainActor () async -> Void) {
        let id = UUID()
        transportEffects[id] = Task { [weak self] in
            await effect()
            self?.transportEffects[id] = nil
        }
    }

    func waitForTransportEffects() async {
        while let pending = transportEffects.values.first { await pending.value }
    }

    private func transmit(_ event: WireEvent) {
        guard let connection else { return }
        let generation = connectionGeneration
        Task {
            guard generation == connectionGeneration else { return }
            await connection.send(event)
        }
    }

    private func updateBadge() {
        guard !isDemo else { return }
        let total = conversations.values.reduce(0) { $0 + $1.unreadCount }
        guard total != badge else { return }
        badge = total
        #if os(iOS)
        Task { try? await UNUserNotificationCenter.current().setBadgeCount(total) }
        #else
        NSApplication.shared.dockTile.badgeLabel = total > 0 ? String(total) : nil
        #endif
    }

    private func typingLeft(_ convId: String) -> Duration? { typingDeadlines[convId].map { $0 - clock() } }

    func hostWorking(_ convId: String) -> Bool { typingLeft(convId).map { $0 > .zero } ?? false }

    private func setTyping(_ convId: String, _ active: Bool) {
        guard active else {
            typingDeadlines[convId] = nil
            runStarts[convId] = nil
            return hideTyping(convId)
        }
        typing.insert(convId)
        typingDeadlines[convId] = clock() + typingTimeout
        if stallTimers[convId] == nil { progressed(convId) }
        armTypingTimer(convId)
    }

    private func hideTyping(_ convId: String) {
        typingTimers.removeValue(forKey: convId)?.cancel()
        typing.remove(convId)
        stallTimers.removeValue(forKey: convId)?.cancel()
        stalled.remove(convId)
    }

    private func armTypingTimer(_ convId: String) {
        typingTimers[convId]?.cancel()
        typingTimers[convId] = Task { [weak self] in
            if let left = self?.typingLeft(convId) { try? await Task.sleep(for: left) }
            guard !Task.isCancelled else { return }
            self?.typingTimerFired(convId)
        }
    }

    func typingTimerFired(_ convId: String) {
        guard typing.contains(convId) else { return }
        if hostWorking(convId) { armTypingTimer(convId) } else { setTyping(convId, false) }
    }

    private func isEarlierTurn(_ messageId: String, in convId: String) -> Bool {
        if let run = runStarts[convId] {
            if run.current == messageId { return false }
            if run.previous == messageId { return true }
        }
        let items = conversations[convId]?.items ?? []
        guard let started = items.lastIndex(where: { $0.kind == .user && $0.status == .read }),
              let turn = items.firstIndex(where: { $0.id == messageId || $0.id == "tools:\(messageId)" }) else { return false }
        return turn < started
    }

    private func expireTyping(answered: Bool = false) {
        let now = clock()
        for (convId, deadline) in typingDeadlines {
            if deadline <= now { setTyping(convId, false) } else if answered, conversations[convId]?.answered == true { hideTyping(convId) }
        }
    }

    private func progressed(_ convId: String) {
        guard typing.contains(convId) else { return }
        stallTimers[convId]?.cancel()
        stalled.remove(convId)
        let timeout = stallTimeout
        stallTimers[convId] = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            self?.stallTimerFired(convId)
        }
    }

    func stallTimerFired(_ convId: String) {
        guard typing.contains(convId) else { return }
        stalled.insert(convId)
    }
}

extension RelayConnection.State {
    var label: String {
        switch self {
        case .ready: String(localized: "Connected")
        case .connecting, .handshaking: String(localized: "Connecting…")
        case .hostOffline: String(localized: "Host offline")
        case .offline: String(localized: "Offline")
        case .updateRequired: String(localized: "Update required")
        case .pairingFailed: String(localized: "Couldn’t pair")
        case .unpaired: String(localized: "Removed from the host")
        }
    }
}

struct ComposeRequest: Equatable {
    let convId: String
    let talk: Bool
}

struct InAppNotice: Equatable, Identifiable {
    let id = UUID()
    let convId: String
    let title: String
    let text: String
}
