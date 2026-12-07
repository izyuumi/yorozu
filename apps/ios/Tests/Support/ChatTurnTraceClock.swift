import Foundation

@MainActor
final class ChatTurnTraceClock {
    private struct Timer {
        var task: Task<Void, Never>?
        var due: ContinuousClock.Instant?

        mutating func observe(_ current: Task<Void, Never>?, due deadline: ContinuousClock.Instant) {
            guard current != task else { return }
            current?.cancel()
            task = current
            due = current == nil ? nil : deadline
        }
    }

    private var typing = Timer()
    private var stall = Timer()
    private let origin = ContinuousClock.now
    private let epochMs: Int64
    private(set) var instant: ContinuousClock.Instant

    init(epochMs: Int64) {
        self.epochMs = epochMs
        instant = origin
    }

    var wallMs: Int64 {
        let elapsed = (instant - origin).components
        let wholeMs: Int64 = elapsed.seconds * 1000
        let fractionalMs: Int64 = elapsed.attoseconds / 1_000_000_000_000_000
        return epochMs + wholeMs + fractionalMs
    }

    var date: Date { Date(timeIntervalSince1970: Double(wallMs) / 1000) }

    func observe(_ model: AppModel, in id: String) {
        typing.observe(model.typingTimers[id], due: instant + model.typingTimeout)
        stall.observe(model.stallTimers[id], due: instant + model.stallTimeout)
    }

    private var nextDeadline: ContinuousClock.Instant? {
        let deadlines: [ContinuousClock.Instant?] = [typing.due, stall.due]
        let scheduled: [ContinuousClock.Instant] = deadlines.compactMap { $0 }
        return scheduled.min()
    }

    func advance(_ ms: Int64, model: AppModel, in id: String, check: () throws -> Void) rethrows {
        let target = instant + .milliseconds(ms)
        while let next = nextDeadline, next <= target {
            instant = next
            if typing.due == next {
                typing.due = nil
                model.typingTimerFired(id)
            } else {
                stall.due = nil
                model.stallTimerFired(id)
            }
            observe(model, in: id)
            try check()
        }
        instant = target
        try check()
    }
}
