import Darwin
import Foundation

public struct RemoteHostFiles: Sendable {
    public enum Failure: Error, Equatable {
        case unsafeDirectory, system(Int32)
    }

    public let directory: String
    public var socket: String { directory + "/host.sock" }
    public var marker: String { directory + "/enabled" }

    public init(directory: String) {
        self.directory = directory
    }

    public init(support: URL, bundleId: String) {
        directory = support.appending(path: "\(bundleId)/remote-host", directoryHint: .notDirectory).path(percentEncoded: false)
    }

    public func prepare() throws {
        try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(directory, &info) == 0 else { throw Failure.system(errno) }
        guard info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid() else { throw Failure.unsafeDirectory }
        guard info.st_mode & 0o777 == 0o700 || chmod(directory, 0o700) == 0 else { throw Failure.system(errno) }
    }

    public func mark(room: String) throws {
        try prepare()
        let temporary = directory + "/.enabled.\(UUID().uuidString)"
        let fd = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure.system(errno) }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            try handle.write(contentsOf: Data("\(room)\n".utf8))
            try handle.close()
            guard rename(temporary, marker) == 0 else { throw Failure.system(errno) }
        } catch {
            unlink(temporary)
            throw error
        }
    }

    public func unmark() throws {
        guard unlink(marker) == 0 || errno == ENOENT else { throw Failure.system(errno) }
    }
}
