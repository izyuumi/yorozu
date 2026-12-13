import CoreGraphics

struct ChatScrollEdge: Equatable {
    var offset: CGFloat
    var maxOffset: CGFloat
    var minOffset: CGFloat = 0

    func needsSettle(following: Bool) -> Bool {
        guard maxOffset > minOffset else { return false }
        return offset > maxOffset + 1 || following && offset < maxOffset - 1
    }

    enum OpenStep: Equatable { case snap, wait, reveal }

    static let restingGap = LayoutMetrics.stack
    static let openingLimit = Duration.milliseconds(700)

    static func quietPeriod(opening: Bool) -> Duration {
        opening ? .milliseconds(80) : .milliseconds(150)
    }

    func openStep(snaps: Int, catchingUp: Bool, hasCachedTranscript: Bool = false) -> OpenStep {
        let hold = catchingUp && !hasCachedTranscript ? OpenStep.wait : .reveal
        guard maxOffset > minOffset else { return hold }
        if snaps == 0 { return .snap }
        let pastTheEnd = offset > maxOffset + 1
        let shortOfTheEnd = offset < maxOffset - Self.restingGap - 1
        return pastTheEnd || shortOfTheEnd ? .snap : hold
    }
}
