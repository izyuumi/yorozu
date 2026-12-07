import Foundation
import YorozuWire

actor IdleTransport: ClientTransport {
    func updates() -> AsyncStream<RelayConnection.Update> { AsyncStream { $0.finish() } }
    func start() {}
    func reconnect() {}
    func stop() {}
    func registerPush(deviceToken: String) {}
    func send(_ event: WireEvent) -> Bool { false }
    func send(_ message: Message) -> Bool { false }
    func raceAgain() {}
}

actor ScriptedTransport: ClientTransport {
    private let trackConsumption: Bool
    private var emitted = 0
    private var pulls = 0
    private var continuation: AsyncStream<RelayConnection.Update>.Continuation?
    private var waiting: [RelayConnection.Update] = []
    private(set) var sent: [WireEvent] = []
    private(set) var sendResult = false
    private(set) var stops = 0

    init(trackConsumption: Bool = false) { self.trackConsumption = trackConsumption }

    func finishUpdates() { continuation?.finish() }

    func setSendResult(_ result: Bool) { sendResult = result }

    func emit(_ update: RelayConnection.Update) {
        emitted += 1
        if let continuation { continuation.yield(update) } else { waiting.append(update) }
    }

    func emitAndWait(_ update: RelayConnection.Update) async -> Bool {
        precondition(trackConsumption)
        emit(update)
        let sequence = emitted
        let deadline = ContinuousClock.now + .seconds(5)
        while pulls <= sequence {
            guard !Task.isCancelled, ContinuousClock.now < deadline else { return false }
            await Task.yield()
        }
        return true
    }

    private func nextPull() { pulls += 1 }

    func updates() -> AsyncStream<RelayConnection.Update> {
        let (stream, continuation) = AsyncStream<RelayConnection.Update>.makeStream()
        for update in waiting { continuation.yield(update) }
        waiting = []
        self.continuation = continuation
        guard trackConsumption else { return stream }
        return AsyncStream(unfolding: {
            await self.nextPull()
            var iterator = stream.makeAsyncIterator()
            return await iterator.next()
        })
    }

    func start() {}
    func reconnect() {}

    func stop() {
        stops += 1
        emit(.state(.offline))
    }

    func registerPush(deviceToken: String) {}

    private(set) var all: [WireEvent] = []

    func send(_ event: WireEvent) -> Bool {
        sent.append(event)
        all.append(event)
        return sendResult
    }

    private(set) var messages: [Message] = []

    func send(_ message: Message) -> Bool {
        messages.append(message)
        all.append(.message(message))
        return sendResult
    }

    func raceAgain() {}
}
