import SwiftUI

struct HomeRoute: Equatable {
    enum Section: Hashable { case chats, crons, downloads }

    static func showsSidebarPages(phone: Bool, compact: Bool) -> Bool {
        !phone && !compact
    }

    var section = Section.chats
    var selection: String?
    var columns = LaunchColumns.initial

    var ownsSidebarToggle: Bool { section != .chats || selection != nil }

    mutating func openRequested(_ convId: String) {
        open(convId)
        columns = LaunchColumns.afterRequestedOpen(columns)
    }

    mutating func open(_ convId: String) {
        section = .chats
        selection = convId
    }
}
