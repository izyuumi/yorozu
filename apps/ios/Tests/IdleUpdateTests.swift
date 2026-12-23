import Foundation
import Testing
import YorozuWire

@MainActor
@Suite struct IdleUpdateTests {
    @MainActor private final class World {
        var now = Date(timeIntervalSince1970: 1_800_000_000)
        var automatic = true
        var agentIdle = true
        var lastInput = Date(timeIntervalSince1970: 1_800_000_000 - IdleUpdate.quietInput)
        var remote = RemoteControlStore()
        var installs = 0

        var inputs: IdleUpdate.Inputs {
            .init(automatic: automatic, agentIdle: agentIdle, lastInput: lastInput, draft: false, remote: remote.active)
        }
    }

    private let world = World()
    private let convId = WireEvent.newId()

    private func makeUpdater(ready: Bool = true) -> IdleUpdate {
        let updater = IdleUpdate(now: { [world] in world.now }, inputs: { [world] in world.inputs })
        if ready { updater.ready { [world] in world.installs += 1 } }
        return updater
    }

    private func settles(_ updater: IdleUpdate) -> Bool {
        updater.poll()
        return updater.poll()
    }

    @Test func aReadyUpdateWaitsForTheAgentTurnThenInstalls() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession()
        let transport = try #require(harness.scripted)
        var installs = 0
        let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
        let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput) })
        updater.ready { installs += 1 }

        await transport.emit(.event(.typing(Typing(convId: harness.convId, active: true))))
        try #require(await harness.settled { model.typing.contains(harness.convId) })
        #expect(!model.agentIdle)
        #expect(!settles(updater))
        #expect(installs == 0)

        await transport.emit(.event(.typing(Typing(convId: harness.convId, active: false))))
        try #require(await harness.settled { model.typing.isEmpty })
        #expect(!updater.poll(), "one idle poll is not enough")
        #expect(updater.poll())
        #expect(installs == 1)
    }

    @Test func aLostConnectionDoesNotCountAsAnIdleAgent() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession()
        #expect(model.agentIdle)
        await harness.scripted?.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        #expect(!model.agentIdle)
    }

    @Test func aReadyConnectionIsNotIdleBeforeItsSessionOpens() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession()
        let transport = try #require(harness.scripted)
        #expect(model.agentIdle)
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        await transport.emit(.state(.ready))
        try #require(await harness.settled { model.state == .ready })
        #expect(!model.agentIdle, "the last host's capabilities say nothing about the session about to open")

        await transport.emit(.sessionOpen(PeerInfo(app: "test", capabilities: [HostState.capability])))
        try #require(await harness.settled { model.hostReports })
        #expect(!model.agentIdle, "the host has not said yet")
        await transport.emit(.event(.hostState(HostState())))
        try #require(await harness.settled { model.agentIdle })
    }

    @Test func anUnreadablePairingDoesNotCountAsUnpaired() throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        harness.storage.failLoad = true
        let model = harness.makeModel()
        #expect(model.pairing == nil)
        #expect(!model.agentIdle)
        #expect(try ModelHarness().makeModel().agentIdle, "read, and there is none")
    }

    @Test func nothingInstallsBeforeAnUpdateIsReady() {
        #expect(!settles(makeUpdater(ready: false)))
        #expect(world.installs == 0)
    }

    @Test func recentInputDefersTheInstall() {
        let updater = makeUpdater()
        world.lastInput = world.now.addingTimeInterval(-IdleUpdate.quietInput + 1)
        #expect(!settles(updater))
        world.now += 1
        #expect(settles(updater))
        #expect(world.installs == 1)
    }

    @Test func inputBetweenPollsStartsTheWaitAgain() {
        let updater = makeUpdater()
        #expect(!updater.poll())
        world.lastInput = world.now
        #expect(!settles(updater))
        world.now += IdleUpdate.quietInput
        #expect(settles(updater))
        #expect(world.installs == 1)
    }

    @Test func unsentContentInAnOpenComposerDefersTheInstall() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession()
        var installs = 0
        let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
        let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput) })
        updater.ready { installs += 1 }
        let composer = UUID()

        model.setUnsent(composer, true)
        #expect(!settles(updater))
        model.setUnsent(composer, false)
        #expect(settles(updater))
        #expect(installs == 1)
    }

    @Test func aSavedDraftWithNoOpenComposerDoesNotBlockTheInstall() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession()
        model.drafts.persists = false
        model.drafts.set("left behind", for: harness.convId)
        model.drafts.set("in a conversation never created", for: WireEvent.newId())
        var installs = 0
        let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
        let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput) })
        updater.ready { installs += 1 }

        #expect(settles(updater))
        #expect(installs == 1)
    }

    @Test func theMacHearsOfARemoteSessionAndWaitsForItToEnd() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession(capabilities: [RemoteSession.capability])
        #expect(harness.transports.local?.capabilities.contains(RemoteSession.capability) == true)
        let transport = try #require(harness.scripted)
        var clock = model.remoteUnseenUntil - 1
        model.now = { clock }
        var installs = 0
        let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
        let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput) })
        updater.ready { installs += 1 }
        let sessionId = WireEvent.newId()
        func remote(_ state: RemoteSession.State, token: String? = nil) -> RelayConnection.Update {
            .event(.remoteSession(RemoteSession(convId: harness.convId, sessionId: sessionId, state: state, token: token,
                expiresAt: token.map { _ in clock + 120_000 })))
        }

        #expect(!settles(updater), "a session from before this connection may still be running")
        clock += 1
        await transport.emit(remote(.pending, token: String(repeating: "A", count: 43)))
        try #require(await harness.settled { model.remote.active })
        #expect(!settles(updater))
        await transport.emit(remote(.live))
        try #require(await harness.settled { model.remote.bubbles[sessionId]?.phase == .live })
        #expect(!settles(updater))
        #expect(installs == 0)
        await transport.emit(remote(.ended))
        try #require(await harness.settled { !model.remote.active })
        #expect(settles(updater))
        #expect(installs == 1)
    }

    @Test func aReconnectWaitsOutASessionItCouldHaveMissed() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let host = PeerInfo(app: "test", capabilities: [RemoteSession.capability])
        let model = try await harness.openFirstSession(capabilities: host.capabilities)
        let transport = try #require(harness.scripted)
        var clock = model.remoteUnseenUntil
        model.now = { clock }
        func held() -> Bool { model.idleUpdateInputs(automatic: true, lastInput: .distantPast).remote }
        #expect(!held())

        let dropped = clock
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        clock += 1000
        await transport.emit(.state(.connecting))
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(host))
        try #require(await harness.settled { model.remoteUnseenUntil == dropped + IdleUpdate.unseenRemote })
        #expect(held())
        clock = dropped + IdleUpdate.unseenRemote - 1
        #expect(held())
        clock += 1
        #expect(!held(), "a brief disconnect long ago no longer holds")
    }

    private func reconnect(_ harness: ModelHarness, _ model: AppModel, to host: PeerInfo) async throws {
        let transport = try #require(harness.scripted)
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.state != .ready })
        await transport.emit(.state(.connecting))
        await transport.emit(.state(.ready))
        await transport.emit(.sessionOpen(host))
        try #require(await harness.settled { model.state == .ready })
    }

    @Test func aTurnLongerThanTheTypingCapHoldsTheInstallUntilItEnds() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession(capabilities: [HostState.capability])
        #expect(harness.transports.local?.capabilities.contains(HostState.capability) == true)
        let transport = try #require(harness.scripted)
        var installs = 0
        let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
        let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput) })
        updater.ready { installs += 1 }
        #expect(!model.agentIdle, "the host has not said yet")

        await transport.emit(.event(.typing(Typing(convId: harness.convId, active: true))))
        await transport.emit(.event(.hostState(HostState(turns: [harness.convId]))))
        try #require(await harness.settled { model.hostState?.turns == [harness.convId] })
        await transport.emit(.event(.typing(Typing(convId: harness.convId, active: false))))
        try #require(await harness.settled { model.typing.isEmpty })
        #expect(!model.agentIdle, "typing capped off, the turn still runs")
        #expect(!settles(updater))
        #expect(!settles(updater))
        #expect(installs == 0)

        await transport.emit(.event(.hostState(HostState())))
        try #require(await harness.settled { model.agentIdle })
        #expect(settles(updater))
        #expect(installs == 1)
    }

    @Test func aReconnectToAHostReportingNoRemoteSessionDoesNotWait() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let host = PeerInfo(app: "test", capabilities: [RemoteSession.capability, HostState.capability])
        let model = try await harness.openFirstSession(capabilities: host.capabilities)
        let transport = try #require(harness.scripted)
        try await reconnect(harness, model, to: host)
        var installs = 0
        let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
        let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput) })
        updater.ready { installs += 1 }
        #expect(!settles(updater), "the host has not said yet")

        await transport.emit(.event(.hostState(HostState())))
        try #require(await harness.settled { model.hostState != nil })
        #expect(settles(updater))
        #expect(installs == 1)
    }

    @Test func aSessionAlreadyRunningAtReconnectHoldsTheInstallUntilTheHostSaysItEnded() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let host = PeerInfo(app: "test", capabilities: [RemoteSession.capability, HostState.capability])
        let model = try await harness.openFirstSession(capabilities: host.capabilities)
        let transport = try #require(harness.scripted)
        try await reconnect(harness, model, to: host)
        var installs = 0
        let lastInput = Date(timeIntervalSinceNow: -IdleUpdate.quietInput)
        let updater = IdleUpdate(inputs: { model.idleUpdateInputs(automatic: true, lastInput: lastInput) })
        updater.ready { installs += 1 }

        await transport.emit(.event(.hostState(HostState(remote: "live"))))
        try #require(await harness.settled { model.hostState?.remote == "live" })
        #expect(!model.remote.active, "the session was never replayed")
        #expect(!settles(updater))
        let later = model.remoteUnseenUntil + 1
        model.now = { later }
        #expect(!settles(updater), "held for as long as the host reports it")
        #expect(installs == 0)

        await transport.emit(.event(.hostState(HostState())))
        try #require(await harness.settled { model.hostState?.remote == nil })
        #expect(settles(updater))
        #expect(installs == 1)

        updater.ready { installs += 1 }
        await transport.emit(.event(.hostState(HostState(remote: "live"))))
        try #require(await harness.settled { model.hostState?.remote == "live" })
        await transport.emit(.state(.offline))
        try #require(await harness.settled { model.hostState == nil })
        #expect(!model.idleUpdateInputs(automatic: true, lastInput: lastInput).remote, "a lost connection drops the report")
    }

    @Test func aHostThatMustBeUpdatedForDoesNotBlockTheUpdate() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let model = try await harness.openFirstSession(capabilities: [HostState.capability])
        await harness.scripted?.emit(.state(.updateRequired))
        try #require(await harness.settled { model.state == .updateRequired })
        #expect(model.agentIdle)
        #expect(!model.idleUpdateInputs(automatic: true, lastInput: .distantPast).remote)
    }

    @Test func anOlderHostsMissedSessionHoldEndsWithItsConnection() async throws {
        for unpairs in [false, true] {
            let harness = try ModelHarness()
            _ = try harness.store(paired: true)
            let model = try await harness.openFirstSession(capabilities: [RemoteSession.capability])
            let clock = model.remoteUnseenUntil - 1
            model.now = { clock }
            func held() -> Bool { model.idleUpdateInputs(automatic: true, lastInput: .distantPast).remote }
            #expect(held(), "an older host could have a session this app missed")

            if unpairs {
                model.unpair()
            } else {
                await harness.scripted?.emit(.state(.updateRequired))
                try #require(await harness.settled { model.state == .updateRequired })
            }
            #expect(!held(), "no host is connected to run one")
        }
    }

    @Test func anOlderHostWithoutRemoteControlHasNoMissedSessionToWaitFor() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let remote = PeerInfo(app: "test", capabilities: [RemoteSession.capability])
        let model = try await harness.openFirstSession(capabilities: remote.capabilities)
        let clock = model.remoteUnseenUntil - 1
        model.now = { clock }
        func held() -> Bool { model.idleUpdateInputs(automatic: true, lastInput: .distantPast).remote }
        #expect(held())
        try await reconnect(harness, model, to: PeerInfo(app: "test"))
        try #require(await harness.settled { !model.remoteAvailable })
        #expect(!held())
    }

    @Test func aForgottenConversationsLiveSessionStillDefersTheInstall() {
        let updater = makeUpdater()
        let sessionId = WireEvent.newId()
        world.remote.receive(RemoteSession(convId: convId, sessionId: sessionId, state: .pending, token: String(repeating: "A", count: 43),
            expiresAt: 120_000), now: 1)
        world.remote.receive(RemoteSession(convId: convId, sessionId: sessionId, state: .live), now: 2)
        world.remote.forget(convId: convId)
        #expect(world.remote.bubbles.isEmpty)
        #expect(world.remote.active)
        #expect(!settles(updater))
        world.remote.receive(RemoteSession(convId: convId, sessionId: sessionId, state: .ended), now: 3)
        #expect(!world.remote.active)
        #expect(settles(updater))
        #expect(world.installs == 1)
    }

    @Test func aLostConnectionReleasesAForgottenConversationsSession() {
        let sessionId = WireEvent.newId()
        world.remote.receive(RemoteSession(convId: convId, sessionId: sessionId, state: .live), now: 1)
        world.remote.forget(convId: convId)
        #expect(world.remote.active)
        world.remote.sessionLost()
        #expect(!world.remote.active)
    }

    @Test func anInstallRunsOnceUntilSparkleOffersItAgain() {
        let updater = makeUpdater()
        #expect(settles(updater))
        #expect(!updater.poll())
        #expect(!updater.poll())
        #expect(world.installs == 1)
        updater.ready { [world] in world.installs += 1 }
        #expect(settles(updater))
        #expect(world.installs == 2)
    }

    @Test func aRemoteControlSessionDefersTheInstall() {
        let updater = makeUpdater()
        let sessionId = WireEvent.newId()
        world.remote.receive(RemoteSession(convId: convId, sessionId: sessionId, state: .pending, token: String(repeating: "A", count: 43),
            expiresAt: 120_000), now: 1)
        #expect(world.remote.active)
        #expect(!settles(updater))
        world.remote.receive(RemoteSession(convId: convId, sessionId: sessionId, state: .live), now: 2)
        #expect(!settles(updater))
        world.remote.receive(RemoteSession(convId: convId, sessionId: sessionId, state: .ended), now: 3)
        #expect(!world.remote.active)
        #expect(settles(updater))
        #expect(world.installs == 1)
    }

    @Test func nothingInstallsWithInstallUpdatesAutomaticallyOff() {
        let updater = makeUpdater()
        world.automatic = false
        #expect(!settles(updater))
        #expect(!settles(updater))
        #expect(world.installs == 0)
    }

    @Test func turningAutomaticInstallsOffDropsTheHeldInstall() {
        let updater = makeUpdater()
        #expect(updater.waiting)
        world.automatic = false
        #expect(!updater.poll())
        #expect(!updater.waiting)
        world.automatic = true
        #expect(!settles(updater))
        #expect(world.installs == 0)
        updater.ready { [world] in world.installs += 1 }
        #expect(settles(updater))
        #expect(world.installs == 1)
    }
}
