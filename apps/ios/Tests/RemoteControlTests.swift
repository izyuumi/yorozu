import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
import YorozuWire

let remoteJPEG: Data = {
    let context = CGContext(data: nil, width: 4, height: 2, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, context.makeImage()!, nil)
    CGImageDestinationFinalize(destination)
    return data as Data
}()

struct RemoteControlStoreTests {
    let convId = "11111111-1111-4111-8111-111111111111"
    let sessionId = "44444444-4444-4444-8444-444444444444"
    let token = String(repeating: "A", count: 43)

    func pending(expiresAt: Int64 = 120_000, thumbnail: String? = remoteJPEG.base64EncodedString()) -> RemoteSession {
        RemoteSession(convId: convId, sessionId: sessionId, state: .pending, token: token, expiresAt: expiresAt,
            thumbnail: thumbnail, width: 854, height: 480)
    }

    func state(_ state: RemoteSession.State, _ reason: String? = nil) -> RemoteSession {
        RemoteSession(convId: convId, sessionId: sessionId, state: state, reason: reason)
    }

    @Test func aPendingBubbleHoldsItsThumbnailAndNoMedia() {
        var store = RemoteControlStore()
        let step1 = store.receive(pending(), now: 1)
        #expect(step1)
        let bubble = store.bubbles(in: convId).first
        #expect(bubble?.phase == .pending)
        #expect(bubble?.tappable == true)
        #expect(bubble?.thumbnail == remoteJPEG)
        let aspect = bubble?.videoAspect ?? 0
        #expect(abs(aspect - 854 / 480) < 0.0001)
        #expect(store.viewing == nil)
        #expect(!store.mediaAllowed(sessionId), "no media before the tap")
        let step2 = store.queue(RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0"))
        #expect(!step2, "signals before the tap are dropped")
        let step3 = store.drain(sessionId)
        #expect(step3.isEmpty)
        #expect(store.bubbles(in: "22222222-2222-4222-8222-222222222222").isEmpty)
        let step4 = store.receive(RemoteSession(convId: convId, sessionId: sessionId, action: .start, token: token), now: 2)
        #expect(!step4, "a request is not a state")
    }

    @Test func theTapSpendsTheTokenOnceAndAllowsMedia() {
        var store = RemoteControlStore()
        store.receive(pending(), now: 1)
        let step5 = store.tap(sessionId, now: 2)
        #expect(step5 == .start(convId: convId, sessionId: sessionId, token: token))
        let step6 = store.tap(sessionId, now: 3)
        #expect(step6 == nil, "one tap per token")
        #expect(store.viewed?.phase == .connecting)
        #expect(store.viewed?.token == nil)
        #expect(store.mediaAllowed(sessionId))
        let step7 = store.queue(RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0"))
        #expect(step7)
        let step8 = store.queue(RemoteSignal(sessionId: "22222222-2222-4222-8222-222222222222", type: .offer, sdp: "v=0"))
        #expect(!step8)
        let step9 = store.drain(sessionId)
        #expect(step9 == [RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0")])
        let step10 = store.drain(sessionId)
        #expect(step10.isEmpty)
        store.confirm(sessionId)
        let step11 = store.receive(state(.failed, "token_replayed"), now: 4)
        #expect(!step11, "another device's replay leaves this session alone")
        let step12 = store.receive(state(.live), now: 5)
        #expect(step12)
        #expect(store.viewed?.phase == .live)
        let step13 = store.receive(pending(), now: 6)
        #expect(!step13, "a late pending never reopens a tapped bubble")
    }

    @Test func statesMoveForwardAndEndTheViewer() {
        for (final, reason) in [(RemoteSession.State.ended, "user"), (.failed, "connect_timeout"), (.locked, "locked")] {
            var store = RemoteControlStore()
            store.receive(pending(), now: 1)
            _ = store.tap(sessionId, now: 2)
            store.receive(state(.live), now: 3)
            let step14 = store.receive(state(final, reason), now: 4)
            #expect(step14)
            let bubble = store.bubbles(in: convId).first
            #expect(bubble?.reason == reason)
            #expect(bubble?.running == false)
            #expect(store.viewing == nil, "the viewer closes with the session")
            #expect(!store.mediaAllowed(sessionId))
            let step15 = store.receive(state(.live), now: 5)
            #expect(!step15, "an ended session never comes back")
            #expect(store.bubbles(in: convId).first?.phase == bubble?.phase)
        }
    }

    @Test func aLockedStallShowsMacLockedWithNothingToTap() {
        var store = RemoteControlStore()
        store.receive(state(.locked, "locked"), now: 1)
        let bubble = store.bubbles(in: convId).first
        #expect(bubble?.phase == .locked)
        #expect(bubble?.tappable == false)
        #expect(bubble?.thumbnail == nil)
        let step16 = store.tap(sessionId, now: 2)
        #expect(step16 == nil)
    }

    @Test func aPendingBubbleWithoutADecodableThumbnailCannotBeTapped() {
        for thumbnail in [nil, Data([0xff, 0xd8]).base64EncodedString(), "not base64", ""] as [String?] {
            var store = RemoteControlStore()
            store.receive(pending(thumbnail: thumbnail), now: 1)
            let bubble = store.bubbles(in: convId).first
            #expect(bubble?.phase == .pending)
            #expect(bubble?.thumbnail == nil, "\(thumbnail ?? "nil")")
            #expect(bubble?.tappable == false, "\(thumbnail ?? "nil")")
            let start = store.tap(sessionId, now: 2)
            #expect(start == nil, "no start without a picture to consent to")
            #expect(store.viewing == nil)
        }
        var failed = RemoteControlStore()
        failed.receive(state(.failed, "capture_failed"), now: 1)
        #expect(failed.bubbles(in: convId).first?.tappable == false)
        #expect(failed.bubbles(in: convId).first?.phase == .failed)
    }

    @Test func theOfferIsKeptApartFromABoundedIceQueue() {
        var store = RemoteControlStore()
        store.receive(pending(), now: 1)
        _ = store.tap(sessionId, now: 2)
        let candidates = (0..<RemoteControlStore.maxQueued).map { RemoteSignal(sessionId: sessionId, type: .ice, candidate: "candidate:\($0)") }
        let accepted = candidates.map { store.queue($0) }
        #expect(accepted.allSatisfy { $0 })
        let extra = store.queue(RemoteSignal(sessionId: sessionId, type: .ice, candidate: "candidate:extra"))
        #expect(!extra, "ICE stops at 64")
        let offer = RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0")
        let held = store.queue(offer)
        #expect(held, "the offer is never dropped behind candidates")
        let drained = store.drain(sessionId)
        #expect(drained == [offer] + candidates)
        let again = store.drain(sessionId)
        #expect(again.isEmpty)
        let late = RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=1")
        store.queue(offer)
        store.queue(late)
        let replaced = store.drain(sessionId)
        #expect(replaced == [late], "a newer offer replaces the older one")
        store.queue(offer)
        store.stopViewing()
        store.view(sessionId)
        let cleared = store.drain(sessionId)
        #expect(cleared.isEmpty, "closing the viewer clears the held offer")
    }

    @Test func aScrollKeepsTheVideoPointWhereItStarted() {
        var scroller = RemoteScroller()
        let idle = scroller.change(CGPoint(x: 0, y: 10))
        #expect(idle == nil, "no scroll before a gesture starts")
        scroller.begin(at: nil)
        let outside = scroller.change(CGPoint(x: 0, y: 10))
        #expect(outside == nil, "a scroll that starts on the letterbox is ignored")
        scroller.begin(at: CGPoint(x: 0.25, y: 0.75))
        let first = scroller.change(CGPoint(x: 2, y: 10))
        #expect(first == .scroll(x: 0.25, y: 0.75, dx: 2, dy: 10))
        let second = scroller.change(CGPoint(x: 2, y: 25))
        #expect(second == .scroll(x: 0.25, y: 0.75, dx: 0, dy: 15))
        scroller.end()
        let ended = scroller.change(CGPoint(x: 2, y: 30))
        #expect(ended == nil)
        let start = RemoteGeometry.normalized(CGPoint(x: 200, y: 100), video: 16.0 / 10.0, in: CGSize(width: 400, height: 800))
        scroller.begin(at: start)
        let letterbox = scroller.change(CGPoint(x: 0, y: 5))
        #expect(letterbox == nil, "the letterbox above the video")
    }

    @Test func expiredTokensCannotBeTapped() {
        var store = RemoteControlStore()
        store.receive(pending(expiresAt: 100), now: 1)
        let step17 = store.tap(sessionId, now: 100)
        #expect(step17 == nil)
        #expect(store.bubbles(in: convId).first?.phase == .ended)
        #expect(store.bubbles(in: convId).first?.reason == "expired")

        var offline = RemoteControlStore()
        offline.receive(pending(expiresAt: 100), now: 1)
        let step18 = offline.expire(now: 99)
        #expect(!step18)
        let step19 = offline.expire(now: 100)
        #expect(step19)
        #expect(offline.bubbles(in: convId).first?.phase == .ended)
    }

    @Test func endingSendsOneEndAndDismissing() {
        var store = RemoteControlStore()
        store.receive(pending(), now: 1)
        let step20 = store.end(sessionId)
        #expect(step20 == .end(convId: convId, sessionId: sessionId), "dismisses a pending bubble")
        let step21 = store.end(sessionId)
        #expect(step21 == nil)

        var live = RemoteControlStore()
        live.receive(pending(), now: 1)
        _ = live.tap(sessionId, now: 2)
        live.stopViewing()
        #expect(!live.mediaAllowed(sessionId))
        live.view(sessionId)
        #expect(live.mediaAllowed(sessionId), "the tapping device may view again")
        let step22 = live.end(sessionId)
        #expect(step22 == .end(convId: convId, sessionId: sessionId))
        #expect(live.viewing == nil)
    }

    @Test func theLoserOfASimultaneousTapFailsAndCannotEndTheWinner() {
        var loser = RemoteControlStore()
        loser.receive(pending(), now: 1)
        _ = loser.tap(sessionId, now: 2)
        loser.receive(state(.live), now: 3)
        #expect(loser.viewed?.owned == false, "a broadcast live is no proof of ownership")
        let failed = loser.receive(state(.failed, "token_replayed"), now: 4)
        #expect(failed)
        #expect(loser.bubbles(in: convId).first?.phase == .failed)
        #expect(loser.bubbles(in: convId).first?.reason == "token_replayed")
        #expect(loser.viewing == nil)
        #expect(!loser.mediaAllowed(sessionId))
        #expect(loser.end(sessionId) == nil, "a failed tap sends no end")

        var watcher = RemoteControlStore()
        watcher.receive(pending(), now: 1)
        watcher.receive(state(.live), now: 2)
        #expect(watcher.end(sessionId) == nil, "a device that never tapped cannot end a running session")
        #expect(watcher.bubbles(in: convId).first?.phase == .live)
        watcher.confirm(sessionId)
        #expect(watcher.bubbles(in: convId).first?.owned == false)
    }

    @Test func aLostSessionClosesTheViewerAndEndsEveryRunningBubble() {
        var store = RemoteControlStore()
        store.receive(pending(), now: 1)
        _ = store.tap(sessionId, now: 2)
        let other = "55555555-5555-4555-8555-555555555555"
        store.receive(RemoteSession(convId: convId, sessionId: other, state: .pending, token: token, expiresAt: 120_000), now: 3)
        store.sessionLost()
        #expect(store.viewing == nil)
        #expect(!store.mediaAllowed(sessionId))
        #expect(store.bubbles[sessionId]?.phase == .failed)
        #expect(store.bubbles[sessionId]?.reason == "disconnected")
        #expect(store.bubbles[other]?.phase == .ended)
        #expect(store.bubbles[other]?.tappable == false, "a device-bound token dies with the session")
    }

    @Test func aStartThatNeverConnectsFails() {
        var store = RemoteControlStore()
        store.receive(pending(), now: 1)
        _ = store.tap(sessionId, now: 2)
        store.connectFailed(sessionId, reason: "connect_timeout")
        #expect(store.bubbles[sessionId]?.phase == .failed)
        #expect(store.bubbles[sessionId]?.reason == "connect_timeout")
        #expect(store.viewing == nil)

        var live = RemoteControlStore()
        live.receive(pending(), now: 1)
        _ = live.tap(sessionId, now: 2)
        live.receive(state(.live), now: 3)
        live.connectFailed(sessionId, reason: "connect_timeout")
        #expect(live.bubbles[sessionId]?.phase == .live, "a live session outlasts the connect timeout")
    }

    @Test func aDoubleTapCountsOneThenTwo() {
        var counter = RemoteClickCounter()
        let point = CGPoint(x: 0.5, y: 0.5)
        #expect(counter.count(at: point, time: 10) == 1)
        #expect(counter.count(at: CGPoint(x: 0.505, y: 0.5), time: 10.2) == 2)
        #expect(counter.count(at: point, time: 10.3) == 3)
        #expect(counter.count(at: point, time: 10.4) == 3)
        #expect(counter.count(at: point, time: 11) == 1, "too slow")
        #expect(counter.count(at: CGPoint(x: 0.9, y: 0.5), time: 11.1) == 1, "too far")
    }

    @Test func bubblesAreBoundedAndForgottenWithTheirConversation() {
        var store = RemoteControlStore()
        for index in 0..<(RemoteControlStore.maxBubbles + 4) {
            let id = String(format: "44444444-4444-4444-8444-%012d", index)
            store.receive(RemoteSession(convId: convId, sessionId: id, state: .ended, reason: "expired"), now: Int64(index))
        }
        #expect(store.bubbles.count == RemoteControlStore.maxBubbles)
        #expect(store.bubbles(in: convId).first?.receivedAt == 4)
        store.forget(convId: convId)
        #expect(store.bubbles.isEmpty)
    }

    @Test func touchesMapIntoTheLetterboxedVideo() {
        let aspect: CGFloat = 16.0 / 10.0
        let size = CGSize(width: 400, height: 800)
        #expect(RemoteGeometry.fitted(video: aspect, in: size) == CGRect(x: 0, y: 275, width: 400, height: 250))
        #expect(RemoteGeometry.normalized(CGPoint(x: 200, y: 400), video: aspect, in: size) == CGPoint(x: 0.5, y: 0.5))
        #expect(RemoteGeometry.normalized(CGPoint(x: 0, y: 275), video: aspect, in: size) == CGPoint(x: 0, y: 0))
        #expect(RemoteGeometry.normalized(CGPoint(x: 400, y: 525), video: aspect, in: size) == CGPoint(x: 1, y: 1))
        #expect(RemoteGeometry.normalized(CGPoint(x: 200, y: 100), video: aspect, in: size) == nil, "a touch on the letterbox is no click")
        #expect(RemoteGeometry.fitted(video: aspect, in: CGSize(width: 1000, height: 250)) == CGRect(x: 300, y: 0, width: 400, height: 250))
        #expect(RemoteGeometry.normalized(.zero, video: 0, in: size) == nil)
    }

    @Test func inputPayloadsAreTheWireShapes() throws {
        #expect(String(decoding: try RemoteInput.click(x: 0.5, y: 0.5, button: .left, count: 1).encoded(), as: UTF8.self)
            == #"{"button":"left","count":1,"type":"click","x":0.5,"y":0.5}"#)
        #expect(String(decoding: try RemoteInput.key(.delete, down: true, modifiers: [.option]).encoded(), as: UTF8.self)
            == #"{"down":true,"key":"delete","modifiers":["option"],"type":"key"}"#)
        #expect(String(decoding: try RemoteInput.text("é").encoded(), as: UTF8.self) == #"{"text":"é","type":"text"}"#)
    }
}

@MainActor @Suite struct RemoteControlFlowTests {
    @Test func stallTapSignalAndEndOverThePairedChannel() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let host = PeerInfo(app: "test", capabilities: [RemoteSession.capability])
        let transport = ScriptedTransport(trackConsumption: true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        await transport.setSendResult(true)
        let model = harness.makeModel()
        model.now = { 1_000 }
        let convId = harness.convId
        let sessionId = WireEvent.newId()
        let token = String(repeating: "B", count: 43)
        func remote(_ session: RemoteSession) -> RelayConnection.Update { .event(.remoteSession(session)) }
        func sent() async -> [WireEvent] {
            await transport.sent.filter { $0.kind == "remote_session" || $0.kind == "remote_signal" }
        }

        try #require(await transport.emitAndWait(.state(.ready)))
        try #require(await transport.emitAndWait(.sessionOpen(host)))
        #expect(model.remoteAvailable)
        try #require(await transport.emitAndWait(remote(RemoteSession(convId: convId, sessionId: sessionId, state: .pending,
            token: token, expiresAt: 121_000, thumbnail: remoteJPEG.base64EncodedString(), width: 854, height: 480))))
        #expect(model.remoteBubbles(in: convId).map(\.phase) == [.pending])
        try #require(await transport.emitAndWait(.event(.remoteSignal(RemoteSignal(sessionId: sessionId, type: .offer, sdp: "early")))))
        #expect(model.attachRemote(sessionId) { _ in } .isEmpty, "nothing reaches a peer before the tap")
        #expect(await sent().isEmpty, "the bubble alone sends nothing")

        model.startRemote(sessionId)
        model.startRemote(sessionId)
        #expect(await harness.settled { model.remote.viewing == sessionId })
        try await Task.sleep(for: .milliseconds(50))
        #expect(await sent() == [.remoteSession(.start(convId: convId, sessionId: sessionId, token: token))], "one start per token")

        try #require(await transport.emitAndWait(.event(.remoteSignal(RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0 offer")))))
        var received: [RemoteSignal] = []
        #expect(model.attachRemote(sessionId) { received.append($0) } == [RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0 offer")])
        try #require(await transport.emitAndWait(.event(.remoteSignal(RemoteSignal(sessionId: sessionId, type: .ice, candidate: "candidate:1")))))
        #expect(received == [RemoteSignal(sessionId: sessionId, type: .ice, candidate: "candidate:1")])
        model.sendRemoteSignal(RemoteSignal(sessionId: sessionId, type: .answer, sdp: "v=0 answer"))

        try #require(await transport.emitAndWait(remote(RemoteSession(convId: convId, sessionId: sessionId, state: .failed, reason: "token_replayed"))))
        try #require(await transport.emitAndWait(remote(RemoteSession(convId: convId, sessionId: sessionId, state: .live))))
        #expect(model.remoteBubbles(in: convId).map(\.phase) == [.live])

        model.endRemote(sessionId)
        #expect(model.remote.viewing == nil)
        try await Task.sleep(for: .milliseconds(50))
        #expect(await sent() == [
            .remoteSession(.start(convId: convId, sessionId: sessionId, token: token)),
            .remoteSignal(RemoteSignal(sessionId: sessionId, type: .answer, sdp: "v=0 answer")),
            .remoteSession(.end(convId: convId, sessionId: sessionId)),
        ])
        model.sendRemoteSignal(RemoteSignal(sessionId: sessionId, type: .ice, candidate: "late"))
        try #require(await transport.emitAndWait(remote(RemoteSession(convId: convId, sessionId: sessionId, state: .ended, reason: "user"))))
        try await Task.sleep(for: .milliseconds(50))
        #expect(await sent().count == 3, "nothing goes out after the end")
        #expect(model.remoteBubbles(in: convId).first?.reason == "user")
    }

    private func tapped(sendResult: Bool, timeout: Duration = .seconds(35)) async throws -> (ModelHarness, AppModel, ScriptedTransport, String) {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let transport = ScriptedTransport(trackConsumption: true)
        harness.transports.fails = false
        harness.transports.scripted = transport
        await transport.setSendResult(sendResult)
        let model = harness.makeModel()
        model.now = { 1_000 }
        model.remoteConnectTimeout = timeout
        let sessionId = WireEvent.newId()
        try #require(await transport.emitAndWait(.state(.ready)))
        try #require(await transport.emitAndWait(.sessionOpen(PeerInfo(app: "test", capabilities: [RemoteSession.capability]))))
        try #require(await transport.emitAndWait(.event(.remoteSession(RemoteSession(convId: harness.convId, sessionId: sessionId,
            state: .pending, token: String(repeating: "C", count: 43), expiresAt: 121_000, thumbnail: remoteJPEG.base64EncodedString())))))
        model.startRemote(sessionId)
        #expect(model.remote.viewing == sessionId)
        return (harness, model, transport, sessionId)
    }

    @Test func aLateDismissalOfAnOldViewerLeavesTheNewOneAlone() async throws {
        let (harness, model, transport, old) = try await tapped(sendResult: true)
        try #require(await transport.emitAndWait(.event(.remoteSession(RemoteSession(convId: harness.convId, sessionId: old,
            state: .failed, reason: "connect_timeout")))))
        #expect(model.remote.viewing == nil)
        let fresh = WireEvent.newId()
        try #require(await transport.emitAndWait(.event(.remoteSession(RemoteSession(convId: harness.convId, sessionId: fresh,
            state: .pending, token: String(repeating: "D", count: 43), expiresAt: 121_000, thumbnail: remoteJPEG.base64EncodedString())))))
        model.startRemote(fresh)
        #expect(model.remote.viewing == fresh)
        var received: [RemoteSignal] = []
        #expect(model.attachRemote(fresh) { received.append($0) }.isEmpty)
        model.endRemote(old)
        #expect(model.remote.viewing == fresh, "the old viewer's dismissal keeps the new viewer")
        let ice = RemoteSignal(sessionId: fresh, type: .ice, candidate: "candidate:1")
        try #require(await transport.emitAndWait(.event(.remoteSignal(ice))))
        #expect(received == [ice], "the new viewer's signaling stays attached")
    }

    @Test func losingTheSessionClosesTheViewerAndItsSignaling() async throws {
        let (harness, model, transport, sessionId) = try await tapped(sendResult: true)
        try #require(await transport.emitAndWait(.event(.remoteSignal(RemoteSignal(sessionId: sessionId, type: .offer, sdp: "v=0")))))
        var received: [RemoteSignal] = []
        #expect(model.attachRemote(sessionId) { received.append($0) }.count == 1)
        try #require(await transport.emitAndWait(.state(.connecting)))
        #expect(model.remote.viewing == nil)
        #expect(model.remoteBubbles(in: harness.convId).map(\.phase) == [.failed])
        #expect(model.remoteBubbles(in: harness.convId).first?.reason == "disconnected")
        try #require(await transport.emitAndWait(.event(.remoteSignal(RemoteSignal(sessionId: sessionId, type: .ice, candidate: "late")))))
        #expect(received.isEmpty, "no signal reaches the closed viewer")
        #expect(model.attachRemote(sessionId) { _ in }.isEmpty)
    }

    @Test func aStartThatCannotBeSentFails() async throws {
        let (harness, model, _, sessionId) = try await tapped(sendResult: false)
        #expect(await harness.settled { model.remoteBubbles(in: harness.convId).first?.phase == .failed })
        #expect(model.remoteBubbles(in: harness.convId).first?.reason == "disconnected")
        #expect(model.remote.viewing == nil)
        #expect(!model.remote.mediaAllowed(sessionId))
    }

    @Test func aStartThatNeverGoesLiveTimesOut() async throws {
        let (harness, model, _, _) = try await tapped(sendResult: true, timeout: .milliseconds(50))
        #expect(await harness.settled { model.remoteBubbles(in: harness.convId).first?.phase == .failed })
        #expect(model.remoteBubbles(in: harness.convId).first?.reason == "connect_timeout")
        #expect(model.remote.viewing == nil)

        let (other, live, transport, sessionId) = try await tapped(sendResult: true, timeout: .milliseconds(50))
        try #require(await transport.emitAndWait(.event(.remoteSession(RemoteSession(convId: other.convId, sessionId: sessionId, state: .live)))))
        try await Task.sleep(for: .milliseconds(150))
        #expect(live.remoteBubbles(in: other.convId).first?.phase == .live)
        #expect(live.remote.viewing == sessionId)
    }

    @Test func aHostWithoutRemoteControlShowsNoBubbleAndLockedShowsMacLocked() async throws {
        let harness = try ModelHarness()
        _ = try harness.store(paired: true)
        let plain = try await harness.openFirstSession()
        await harness.scripted?.emit(.event(.remoteSession(RemoteSession(convId: harness.convId, sessionId: WireEvent.newId(), state: .locked))))
        try await Task.sleep(for: .milliseconds(50))
        #expect(plain.remoteBubbles(in: harness.convId).isEmpty)

        let other = try ModelHarness()
        _ = try other.store(paired: true)
        let model = try await other.openFirstSession(capabilities: [RemoteSession.capability])
        await other.scripted?.emit(.event(.remoteSession(RemoteSession(convId: other.convId, sessionId: WireEvent.newId(), state: .locked, reason: "locked"))))
        #expect(await other.settled { model.remoteBubbles(in: other.convId).first?.phase == .locked })
        #expect(model.remote.viewing == nil)
    }
}
