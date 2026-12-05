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
        #expect(edge(5000).openStep(snaps: 0) == .snap)
        #expect(edge(4000).openStep(snaps: 0) == .snap)
    }

    @Test func openingRevealsOnceTheLastSnapRests() {
        #expect(edge(5000).openStep(snaps: 1) == .reveal)
        #expect(edge(5000 - ChatScrollEdge.restingGap).openStep(snaps: 1) == .reveal)
        #expect(edge(5001).openStep(snaps: 1) == .reveal)
    }

    @Test func openingSnapsWhilePastTheEndOrWellShortOfIt() {
        #expect(edge(5040).openStep(snaps: 0) == .snap)
        #expect(edge(5001.5).openStep(snaps: 1) == .snap)
        #expect(edge(4000).openStep(snaps: 0) == .snap)
        #expect(edge(4990).openStep(snaps: 2) == .reveal)
        #expect(edge(4980).openStep(snaps: 2) == .snap)
    }

    @Test func openingGivesUpSnappingAfterTheLimit() {
        #expect(edge(5040).openStep(snaps: ChatScrollEdge.maxOpenSnaps) == .reveal)
        #expect(edge(4000).openStep(snaps: ChatScrollEdge.maxOpenSnaps) == .reveal)
    }

    @Test func openingIgnoresContentShorterThanTheContainer() {
        let short = ChatScrollEdge(offset: -100, maxOffset: -500, minOffset: -100)
        #expect(short.openStep(snaps: 0) == .reveal)
    }

    @Test func openingSettlesSoonerThanARestingList() {
        #expect(ChatScrollEdge.quietPeriod(opening: true) < ChatScrollEdge.quietPeriod(opening: false))
        #expect(ChatScrollEdge.openingLimit > ChatScrollEdge.quietPeriod(opening: true) * (ChatScrollEdge.maxOpenSnaps + 1))
    }
}
