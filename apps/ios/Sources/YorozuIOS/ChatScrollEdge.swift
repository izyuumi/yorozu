import CoreGraphics

struct ChatScrollEdge: Equatable {
    var offset: CGFloat
    var maxOffset: CGFloat
    var minOffset: CGFloat = 0

    func needsSettle(following: Bool) -> Bool {
        guard maxOffset > minOffset else { return false }
        return offset > maxOffset + 1 || following && offset < maxOffset - 1
    }

    enum OpenStep: Equatable { case snap, reveal }

    static let maxOpenSnaps = 3
    static let restingGap = LayoutMetrics.stack
    static let openingLimit = Duration.milliseconds(700)

    static func quietPeriod(opening: Bool) -> Duration {
        opening ? .milliseconds(80) : .milliseconds(150)
    }

    func openStep(snaps: Int) -> OpenStep {
        guard maxOffset > minOffset, snaps < Self.maxOpenSnaps else { return .reveal }
        if snaps == 0 { return .snap }
        let pastTheEnd = offset > maxOffset + 1
        let shortOfTheEnd = offset < maxOffset - Self.restingGap - 1
        return pastTheEnd || shortOfTheEnd ? .snap : .reveal
    }
}
