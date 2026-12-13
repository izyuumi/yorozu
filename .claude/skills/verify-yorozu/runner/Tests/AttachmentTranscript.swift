import CoreGraphics
import Foundation

struct AttachmentAXNode: Encodable {
    enum Role: String, Encodable {
        case scrollView, text, button, image, container, unexpected
    }

    var role: Role
    var label: String
    var frame: CGRect
    var identifier = ""
    var enabled = true
    var children: [Self] = []

    var descendants: [Self] { children.flatMap { [$0] + $0.descendants } }
}

enum AttachmentTranscriptError: LocalizedError, Equatable {
    case ambiguous

    var errorDescription: String? { "Unexpected or ambiguous attachment reply transcript" }
}

struct AttachmentCheckpoint: Encodable {
    let tree: AttachmentAXNode
    let missing: String?
}

func attachmentTranscript(in app: AttachmentAXNode, reply: String, fileName: String, fileLabel: String) throws -> AttachmentCheckpoint {
    let nodes = app.descendants
    let matches = nodes.filter { $0.role == .text && $0.label == reply }
    let scrolls = nodes.filter { node in
        node.role == .scrollView && node.descendants.contains { $0.role == .text && $0.label == reply }
    }
    guard matches.count == 1, scrolls.count == 1, let scroll = scrolls.first else {
        throw AttachmentTranscriptError.ambiguous
    }
    let viewport = app.frame.intersection(scroll.frame)
    let actionLabels = ["Reply", "Copy as Markdown", "React"]

    func anonymous(_ node: AttachmentAXNode) -> Bool {
        node.role == .container && node.label.isEmpty && node.identifier.isEmpty
    }

    func scrollbar(_ node: AttachmentAXNode) -> Bool {
        node.role == .container && node.identifier.isEmpty && node.label == "Vertical scroll bar, 1 page"
            && !node.frame.isEmpty && viewport.contains(node.frame) && node.frame.minX >= viewport.midX
            && node.descendants.allSatisfy(anonymous)
    }

    func content(_ node: AttachmentAXNode) throws -> [AttachmentAXNode] {
        if node.role == .button {
            // SwiftUI's React menu exposes an unlabeled button for its label.
            if node.label == "React", node.children.count == 1, let menuLabel = node.children.first,
               menuLabel.role == .button, menuLabel.label.isEmpty, menuLabel.identifier.isEmpty,
               menuLabel.frame == node.frame, menuLabel.children.count == 1, let icon = menuLabel.children.first,
               icon.role == .image, icon.identifier == "face.smiling", icon.frame == node.frame, icon.children.isEmpty {
                return [node]
            }
            // A SwiftUI label can expose its own icon and text inside the button.
            let labels = node.label == fileLabel ? [fileName, String(fileLabel.dropFirst(fileName.count + 2)), fileLabel] : [node.label]
            guard node.descendants.allSatisfy({ child in
                switch child.role {
                case .text: labels.contains(child.label)
                case .image: true
                case .container: child.label.isEmpty || labels.contains(child.label)
                default: false
                }
            }) else { throw AttachmentTranscriptError.ambiguous }
            return [node]
        }
        if anonymous(node) {
            return try node.children.flatMap(content)
        }
        return [node] + (try node.children.flatMap(content))
    }

    let elements = try scroll.children.filter { !scrollbar($0) }.flatMap(content)
    let replies = elements.filter { $0.role == .text && $0.label == reply }
    let files = elements.filter { $0.role == .button && $0.label == fileLabel }
    let actions = actionLabels.flatMap { label in elements.filter { $0.role == .button && $0.label == label } }
    guard replies.count == 1, let replyFrame = replies.first?.frame else {
        throw AttachmentTranscriptError.ambiguous
    }
    func replyContent(_ node: AttachmentAXNode, frame: CGRect) -> Bool {
        guard node.frame == frame else { return false }
        if node.role == .text { return node.label == reply }
        return anonymous(node) && node.children.contains { replyContent($0, frame: frame) }
    }
    let buttonLabels = (actionLabels + files.map(\.label)).sorted()
    // Text-sized wrappers are transparent; the controls must be siblings in the message content.
    let rows = scroll.descendants.filter { row in
        anonymous(row) && row.children.filter { $0.role == .button }.map(\.label).sorted() == buttonLabels
            && row.children.contains { replyContent($0, frame: replyFrame) }
    }
    guard files.count <= 1, actions.map(\.label) == actionLabels, rows.count == 1, elements.count == 4 + files.count,
          elements.allSatisfy({ !$0.frame.isEmpty && viewport.contains($0.frame) && ($0.role != .button || $0.enabled) }),
          let actionTop = actions.map(\.frame.minY).max(),
          let actionBottom = actions.map(\.frame.maxY).min(),
          actionTop < actionBottom,
          zip(actions, actions.dropFirst()).allSatisfy({ $0.frame.maxX <= $1.frame.minX }),
          let firstActionY = actions.map(\.frame.minY).min(),
          replyFrame.maxY <= firstActionY else {
        throw AttachmentTranscriptError.ambiguous
    }
    guard let file = files.first else {
        return AttachmentCheckpoint(tree: scroll, missing: "Missing attachment " + fileName)
    }
    guard replyFrame.maxY <= file.frame.minY, file.frame.maxY <= firstActionY else {
        throw AttachmentTranscriptError.ambiguous
    }
    return AttachmentCheckpoint(tree: scroll, missing: nil)
}
