import CoreGraphics
import Testing

@Suite struct ChatScrollEdgeTests {
    private func edge(_ offset: CGFloat) -> ChatScrollEdge {
        ChatScrollEdge(offset: offset, maxOffset: 5000, minOffset: -100)
    }

    @Test(arguments: [true, false])
    func pastTheEndSettles(following: Bool) {
        #expect(edge(5040).needsSettle(following: following))
    }

    @Test(arguments: [true, false])
    func atTheEndDoesNot(following: Bool) {
        #expect(!edge(5000).needsSettle(following: following))
    }

    @Test func shortOfTheEndSettlesOnlyWhileFollowing() {
        #expect(edge(4960).needsSettle(following: true))
        #expect(!edge(4960).needsSettle(following: false))
    }

    @Test(arguments: [true, false])
    func contentShorterThanTheContainerNeverSettles(following: Bool) {
        #expect(!ChatScrollEdge(offset: -100, maxOffset: -500, minOffset: -100).needsSettle(following: following))
        #expect(!ChatScrollEdge(offset: 0, maxOffset: -400).needsSettle(following: following))
        #expect(!ChatScrollEdge(offset: -100, maxOffset: -100, minOffset: -100).needsSettle(following: following))
    }

    @Test func onePointOfTolerance() {
        #expect(!edge(5001).needsSettle(following: true))
        #expect(edge(5001.5).needsSettle(following: false))
        #expect(!edge(4999).needsSettle(following: true))
        #expect(edge(4998.5).needsSettle(following: true))
        #expect(!edge(4998.5).needsSettle(following: false))
    }

    @Test func openingAlwaysLandsOnTheEndOnce() {
        #expect(edge(5000).openStep(snaps: 0, catchingUp: false) == .snap)
        #expect(edge(4000).openStep(snaps: 0, catchingUp: false) == .snap)
        #expect(edge(5000).openStep(snaps: 0, catchingUp: true) == .snap)
    }

    @Test func openingRevealsOnceTheLastSnapRests() {
        #expect(edge(5000).openStep(snaps: 1, catchingUp: false) == .reveal)
        #expect(edge(5000 - ChatScrollEdge.restingGap).openStep(snaps: 1, catchingUp: false) == .reveal)
        #expect(edge(5001).openStep(snaps: 1, catchingUp: false) == .reveal)
    }

    @Test(arguments: [1, 2, 3, 8])
    func openingKeepsSnappingWhilePastTheEndOrWellShortOfIt(snaps: Int) {
        #expect(edge(5040).openStep(snaps: snaps, catchingUp: false) == .snap)
        #expect(edge(5001.5).openStep(snaps: snaps, catchingUp: false) == .snap)
        #expect(edge(4000).openStep(snaps: snaps, catchingUp: false) == .snap)
        #expect(edge(4980).openStep(snaps: snaps, catchingUp: true) == .snap)
        #expect(edge(4990).openStep(snaps: snaps, catchingUp: false) == .reveal)
    }

    @Test func coldOpeningWaitsForTheHistoryCatchUpBeforeRevealing() {
        #expect(edge(5000).openStep(snaps: 1, catchingUp: true) == .wait)
        #expect(edge(4990).openStep(snaps: 2, catchingUp: true) == .wait)
    }

    @Test func cachedOpeningRevealsAfterSettlingEvenWithCatchUpPending() {
        #expect(edge(5000).openStep(snaps: 0, catchingUp: true, hasCachedTranscript: true) == .snap)
        #expect(edge(5000).openStep(snaps: 1, catchingUp: true, hasCachedTranscript: true) == .reveal)
    }

    @Test func cachedOpeningCorrectsGeometryAfterFreshRowsArrive() {
        let taller = ChatScrollEdge(offset: 5000, maxOffset: 5300, minOffset: -100)
        #expect(taller.openStep(snaps: 1, catchingUp: true, hasCachedTranscript: true) == .snap)
        #expect(taller.needsSettle(following: true))
        #expect(!taller.needsSettle(following: false))
        let atRest = ChatScrollEdge(offset: 5300, maxOffset: 5300, minOffset: -100)
        #expect(atRest.openStep(snaps: 2, catchingUp: true, hasCachedTranscript: true) == .reveal)
    }

    @Test func openingWithShortContentRevealsUnlessCatchingUp() {
        let short = ChatScrollEdge(offset: -100, maxOffset: -500, minOffset: -100)
        #expect(short.openStep(snaps: 0, catchingUp: false) == .reveal)
        #expect(short.openStep(snaps: 0, catchingUp: true) == .wait)
        #expect(short.openStep(snaps: 0, catchingUp: true, hasCachedTranscript: true) == .reveal)
    }

    @Test func openingSettlesSoonerThanARestingList() {
        #expect(ChatScrollEdge.quietPeriod(opening: true) < ChatScrollEdge.quietPeriod(opening: false))
        #expect(ChatScrollEdge.openingLimit > ChatScrollEdge.quietPeriod(opening: true) * 4)
    }
}
