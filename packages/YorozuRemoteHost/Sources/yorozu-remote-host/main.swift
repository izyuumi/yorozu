import Foundation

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
    let session = HostSession()
    session.start()
    RunLoop.main.run()
default:
    FileHandle.standardError.write(Data("usage: yorozu-remote-host probe [--thumbnail] | session\n".utf8))
    exit(64)
}
