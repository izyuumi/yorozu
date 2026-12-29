import Foundation
import RemoteHostCore
import RemoteHostKit

signal(SIGPIPE, SIG_IGN)
let arguments = Array(CommandLine.arguments.dropFirst())

switch arguments.first {
case "probe":
    Task {
        let line = await Probe.run(thumbnail: arguments.contains("--thumbnail"))
        FileHandle.standardOutput.write(line)
        exit(0)
    }
    dispatchMain()
case "session":
    var input = LineBuffer()
    let session = HostSession(output: { FileHandle.standardOutput.write($0.line()) }, finished: { exit(0) })
    FileHandle.standardInput.readabilityHandler = { handle in
        let data = handle.availableData
        if data.isEmpty { handle.readabilityHandler = nil }
        DispatchQueue.main.async {
            if data.isEmpty { return session.end("ended") }
            for line in input.append(data) {
                if let signal = Signal(line: line) { session.receive(signal) }
            }
            if input.overflowed { session.end("error") }
        }
    }
    session.start()
    RunLoop.main.run()
default:
    FileHandle.standardError.write(Data("usage: yorozu-remote-host probe [--thumbnail] | session\n".utf8))
    exit(64)
}
