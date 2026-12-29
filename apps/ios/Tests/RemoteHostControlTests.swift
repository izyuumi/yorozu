import AppKit
import Foundation
import RemoteHostCore
import Testing
import YorozuWire

@MainActor
@Suite struct RemoteHostControlTests {
    @MainActor private final class World {
        var screenRecording = false
        var accessibility = false
        var loginItem = false
        var answers = false
        var listenFails = false
        var markFails = false
        var checks = 0
        var prompts: [String] = []
        var probes: [Int] = []
        var ended: [String] = []
        var room: String?
        var turnedOff = 0
        let files = RemoteHostFiles(directory: NSTemporaryDirectory() + "yrh-\(UUID().uuidString.prefix(8))")
        let suite = "RemoteHostControlTests.\(UUID().uuidString)"
        var defaults: UserDefaults { UserDefaults(suiteName: suite)! }

        var system: RemoteHostControl.System {
            .init(
                screenRecording: { self.checks += 1; return self.screenRecording },
                accessibility: { self.checks += 1; return self.accessibility },
                requestScreenRecording: { self.prompts.append("screen") },
                requestAccessibility: { self.prompts.append("accessibility") },
                loginItem: { self.loginItem },
                setLoginItem: { self.loginItem = $0 },
                mark: { room in
                    if self.markFails { throw CocoaError(.fileWriteUnknown) }
                    if let room { try self.files.mark(room: room) } else { try self.files.unmark() }
                },
                listen: { room in
                    if self.listenFails { throw CocoaError(.fileWriteUnknown) }
                    self.room = room
                },
                endSession: { self.ended.append($0) },
                stopListening: { self.room = nil },
                turnedOff: { self.turnedOff += 1 },
                probe: { _, port in
                    self.probes.append(port)
                    return self.answers
                })
        }

        var marker: String? { try? String(contentsOfFile: files.marker, encoding: .utf8) }

        func grant() {
            screenRecording = true
            accessibility = true
        }

        func clean() {
            try? FileManager.default.removeItem(atPath: files.directory)
            defaults.removePersistentDomain(forName: suite)
        }
    }

    private let world = World()

    private func control() -> RemoteHostControl { RemoteHostControl(system: world.system, defaults: world.defaults) }

    private func host(_ room: String? = "room", route: DirectRoute? = .thisMac, direct: Bool? = true, port: Int = 8738) -> RemoteHostControl.Host {
        .init(known: true, room: room, route: route, direct: direct, port: port, ready: true)
    }

    private func settled(_ done: () -> Bool) async -> Bool {
        for _ in 0..<200 where !done() { try? await Task.sleep(for: .milliseconds(5)) }
        return done()
    }

    @Test func onlyLoopbackProvesThisMac() {
        #expect(RemoteHostControl.place(route: .thisMac, direct: true, answered: false) == .thisMac)
        #expect(RemoteHostControl.place(route: .relay, direct: true, answered: true) == .thisMac)
        for route in [DirectRoute.wifi, .localNetwork, .tailscale, .relay] {
            #expect(RemoteHostControl.place(route: route, direct: true, answered: false) == .elsewhere, "\(route)")
        }
        #expect(RemoteHostControl.place(route: .relay, direct: false, answered: false) == .undetectable)
        #expect(RemoteHostControl.place(route: nil, direct: nil, answered: false) == .unknown)
    }

    @Test func aRouteOnThisMacNeedsNoProbeAndAnotherRouteAsksLoopbackAtTheHostsPort() async {
        defer { world.clean() }
        let control = control()
        control.update(host())
        #expect(control.place == .thisMac)
        #expect(world.probes.isEmpty)

        world.answers = true
        control.update(host(route: .relay, port: 9000))
        #expect(await settled { world.probes == [9000] })
        #expect(control.place == .thisMac)

        world.answers = false
        control.update(host(route: .wifi))
        #expect(await settled { control.place == .elsewhere })
        #expect(!control.offersPill)
        #expect(!control.canEnable)

        world.answers = true
        control.detect()
        #expect(await settled { control.place == .thisMac }, "a wake looks again")
    }

    @Test func aHostWithoutDirectConnectionsCannotBeDetected() async {
        defer { world.clean() }
        let control = control()
        control.update(host(route: .relay, direct: false))
        #expect(await settled { control.place == .undetectable })
        #expect(control.status == .undetectable)
        #expect(!control.offersPill)
        #expect(control.canEnable, "the owner may still turn it on")
    }

    @Test func detectionAndLaunchNeitherCheckNorAskForPermission() {
        defer { world.clean() }
        let control = control()
        control.update(host())
        control.check()
        #expect(control.offersPill)
        #expect(control.status == .off)
        #expect(world.checks == 0)
        #expect(world.prompts.isEmpty)
        #expect(world.room == nil)
        #expect(!world.loginItem)
        #expect(world.marker == nil)
    }

    @Test func enablingAsksOnceMarksListensAndRegistersAndDisablingUndoesIt() {
        defer { world.clean() }
        let control = control()
        control.update(host())
        control.enable()
        #expect(world.prompts == ["screen", "accessibility"])
        #expect(world.marker == "room\n")
        #expect(world.room == "room")
        #expect(world.loginItem)
        #expect(control.enabled)
        #expect(!control.offersPill)
        #expect(control.status == .needsScreenRecording)
        world.screenRecording = true
        control.check()
        #expect(control.status == .needsAccessibility)
        world.accessibility = true
        control.check()
        #expect(control.status == .ready)
        world.loginItem = false
        control.check()
        #expect(control.status == .notInBackground)
        #expect(world.prompts.count == 2)

        control.disable()
        #expect(!control.enabled)
        #expect(control.status == .off)
        #expect(world.turnedOff == 1, "the app comes back to the Dock")
        #expect(world.marker == nil)
        #expect(world.room == nil)
        #expect(!world.loginItem)
    }

    @Test func aRevokedPermissionEndsTheSessionAndIsNotAskedForAgain() {
        defer { world.clean() }
        world.grant()
        let first = control()
        first.update(host())
        first.enable()
        #expect(first.status == .ready)
        #expect(world.prompts.isEmpty)
        world.accessibility = false
        first.check()
        #expect(world.ended == ["permission"])
        #expect(first.status == .needsAccessibility)
        first.check()
        #expect(world.ended.count == 1)
        first.stop()

        let relaunched = control()
        relaunched.update(host())
        #expect(relaunched.enabled)
        #expect(relaunched.status == .needsAccessibility)
        #expect(world.room == "room")
        #expect(world.prompts.isEmpty)
        relaunched.stop()
    }

    @Test func aSocketThatFailsIsShownAndTriedAgain() {
        defer { world.clean() }
        world.grant()
        world.listenFails = true
        let control = control()
        control.update(host())
        control.enable()
        #expect(control.status == .notListening)
        world.listenFails = false
        control.check()
        #expect(control.status == .ready)
        control.stop()
    }

    @Test func aMarkerThatCannotBeWrittenIsShownAndTriedAgain() {
        defer { world.clean() }
        world.grant()
        world.markFails = true
        let control = control()
        control.update(host())
        control.enable()
        #expect(control.enabled)
        #expect(world.room == "room", "it still serves while open")
        #expect(control.status == .notWakeable)
        control.check()
        #expect(control.status == .notWakeable)
        world.markFails = false
        control.check()
        #expect(world.marker == "room\n")
        #expect(control.status == .ready)
        control.stop()
    }

    @Test func aMarkerThatCannotBeDeletedIsShownAndTriedAgain() {
        defer { world.clean() }
        world.grant()
        let control = control()
        control.update(host())
        control.enable()
        world.markFails = true
        control.disable()
        #expect(!control.enabled)
        #expect(world.room == nil)
        #expect(!world.loginItem)
        #expect(control.status == .markerLeft)
        #expect(world.marker == "room\n")
        control.enable()
        #expect(control.status == .notWakeable, "a failed delete leaves the marker unknown")
        control.disable()
        world.markFails = false
        control.check()
        #expect(world.marker == nil)
        #expect(control.status == .off)
        control.stop()
    }

    @Test func dismissingHidesThePillForThisHostAndKeepsTheSwitch() {
        defer { world.clean() }
        let first = control()
        first.update(host())
        first.dismiss()
        #expect(!first.offersPill)
        #expect(first.canEnable)
        let relaunched = control()
        relaunched.update(host())
        #expect(!relaunched.offersPill)
        relaunched.enable()
        #expect(relaunched.enabled)
        relaunched.disable()
    }

    @Test func consentIsForOneHost() {
        defer { world.clean() }
        world.grant()
        let control = control()
        control.update(host())
        control.enable()
        control.update(.init())
        #expect(!control.enabled)
        #expect(world.room == nil)
        #expect(world.marker == "room\n", "a pairing that can't be read yet, or the demo, withdraws nothing")
        control.update(host())
        #expect(control.enabled)
        #expect(world.room == "room")
        control.update(host("another"))
        #expect(!control.enabled)
        #expect(world.marker == nil)
        #expect(!world.loginItem)
        control.update(host())
        #expect(!control.enabled)
    }

    @Test func theModelsPairingAndSessionReachTheControl() async throws {
        let harness = try ModelHarness()
        let pairing = try harness.store(paired: true)
        let model = try await harness.openFirstSession(capabilities: [Direct.capability])
        let host = RemoteHostControl.Host(model)
        #expect(host.known)
        #expect(host.room == pairing.pairing.roomId)
        #expect(host.direct == true)
        defer { world.clean() }
        let control = control()
        control.follow(model)
        await harness.scripted?.emit(.route(.thisMac))
        #expect(await settled { control.place == .thisMac })
    }

    @Test func aBackgroundLaunchStaysHiddenOnlyWhileTheHostIsEnabled() {
        #expect(MenuBarMode.requested(["/Applications/Yorozu.app/Contents/MacOS/Yorozu", "--remote-host-background"]))
        #expect(!MenuBarMode.requested(["/Applications/Yorozu.app/Contents/MacOS/Yorozu"]))
        #expect(MenuBarMode.staysHidden(background: true, hostEnabled: true))
        #expect(!MenuBarMode.staysHidden(background: true, hostEnabled: false))
        #expect(!MenuBarMode.staysHidden(background: false, hostEnabled: true))

        defer { world.clean() }
        world.grant()
        world.defaults.set("room", forKey: RemoteHostControl.enabledKey)
        let optedIn = control()
        optedIn.update(host(route: nil, direct: nil))
        #expect(optedIn.enabled)
        #expect(world.room == "room", "it serves before any window or connection")
        optedIn.stop()

        world.defaults.removeObject(forKey: RemoteHostControl.enabledKey)
        let withdrawn = control()
        withdrawn.update(host(route: nil, direct: nil))
        #expect(!withdrawn.enabled)
        #expect(world.room == nil)
        #expect(world.marker == nil, "a leftover marker goes")
    }

    @Test func commandQHidesOnlyWhileTheHostIsEnabled() {
        #expect(QuitPolicy.decide(.user, hostEnabled: true) == .hide)
        #expect(QuitPolicy.decide(.user, hostEnabled: false) == .terminate)
        for request in [QuitPolicy.Request.menuBar, .update, .system] {
            #expect(QuitPolicy.decide(request, hostEnabled: true) == .terminate, "\(request)")
            #expect(QuitPolicy.decide(request, hostEnabled: false) == .terminate, "\(request)")
        }
    }

    @Test func aQuitEventFromTheSystemIsNotTheOwnersCommandQ() {
        let event = { (id: Int) in
            NSAppleEventDescriptor(eventClass: AEEventClass(kCoreEventClass), eventID: AEEventID(id), targetDescriptor: nil,
                returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
        }
        #expect(MenuBarMode.quitRequest(event(Int(kAEQuitApplication))) == .system)
        #expect(MenuBarMode.quitRequest(event(Int(kAEReopenApplication))) == .user)
        #expect(MenuBarMode.quitRequest(nil) == .user)
        MenuBarMode.quitting = .update
        defer { MenuBarMode.quitting = .user }
        #expect(MenuBarMode.quitRequest(nil) == .update)
    }
}
