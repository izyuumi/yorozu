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
        let drafts = ComposerDraftStore(file: nil)
        var installs = 0

        var inputs: IdleUpdate.Inputs {
            .init(automatic: automatic, agentIdle: agentIdle, lastInput: lastInput, draft: !drafts.isEmpty, remote: remote.active)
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
        model.drafts.persists = false
        model.drafts.removeAll()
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

    @Test func anUnsentDraftDefersTheInstall() {
        let updater = makeUpdater()
        world.drafts.set("half a thought", for: convId)
        #expect(!settles(updater))
        world.drafts.remove(convId)
        #expect(settles(updater))
        #expect(world.installs == 1)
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
}
