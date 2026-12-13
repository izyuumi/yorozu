import CoreGraphics

@main
enum AttachmentTranscriptTests {
    static func main() throws {
        let fileName = "report.txt"
        let fileLabel = "report.txt, 42 bytes · Tap to download"
        let reply = "See attached."
        let viewport = CGRect(x: 0, y: 0, width: 440, height: 956)
        func node(_ role: AttachmentAXNode.Role, _ label: String, x: CGFloat = 20, y: CGFloat) -> AttachmentAXNode {
            AttachmentAXNode(role: role, label: label, frame: CGRect(x: x, y: y, width: 35, height: 20))
        }
        let text = node(.text, reply, y: 100)
        var file = node(.button, fileLabel, y: 135)
        file.children = [node(.text, fileName, y: 135), node(.text, "42 bytes · Tap to download", y: 145)]
        let actions = [node(.button, "Reply", y: 170), node(.button, "Copy as Markdown", x: 57, y: 170),
                       node(.button, "React", x: 94, y: 170)]
        func transcript(_ children: [AttachmentAXNode]) -> AttachmentAXNode {
            AttachmentAXNode(role: .scrollView, label: "", frame: viewport, children: children)
        }
        func scroll(_ children: [AttachmentAXNode]) -> AttachmentAXNode {
            transcript([AttachmentAXNode(role: .container, label: "", frame: viewport, children: children)])
        }
        func check(_ scrolls: [AttachmentAXNode]) throws -> AttachmentCheckpoint {
            let app = AttachmentAXNode(role: .container, label: "", frame: viewport, children: scrolls)
            return try attachmentTranscript(in: app, reply: reply, fileName: fileName, fileLabel: fileLabel)
        }
        func rejects(_ description: String, _ scrolls: [AttachmentAXNode]) throws {
            do {
                _ = try check(scrolls)
                preconditionFailure("Accepted " + description)
            } catch AttachmentTranscriptError.ambiguous {}
        }

        // run-r5SqyM / 01-turn-ui.json, including both scrollbar nodes and empty Other wrappers.
        func ax(_ role: AttachmentAXNode.Role = .container, _ label: String = "",
                _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, id: String = "",
                _ children: [AttachmentAXNode] = []) -> AttachmentAXNode {
            AttachmentAXNode(role: role, label: label, frame: CGRect(x: x, y: y, width: w, height: h),
                             identifier: id, children: children)
        }
        let observedText = ax(.container, "", 28, 256, 105.3, 20.3, [
            ax(.text, reply, 28, 256, 105.3, 20.3),
        ])
        let observedFile = ax(.button, fileLabel, 16, 293, 203, 50.7, [
            ax(.image, "Arrow Down Circle", 26, 307.3, 22, 22, id: "arrow.down.circle"),
            ax(.text, fileName, 58, 301, 71, 20.3),
            ax(.text, "42 bytes · Tap to download", 58, 321.3, 153, 14.3),
        ])
        let observedActions = [
            ax(.button, "Reply", 20, 347.7, 32, 44, id: "arrowshape.turn.up.left"),
            ax(.button, "Copy as Markdown", 52, 347.7, 32, 44, id: "doc.on.doc"),
            ax(.container, "", 84, 347.7, 32, 44),
            ax(.button, "React", 84, 347.7, 32, 44, [
                ax(.button, "", 84, 347.7, 32, 44, [
                    ax(.image, "Smiling Face", 84, 347.7, 32, 44, id: "face.smiling"),
                ]),
            ]),
        ]
        let scrollbar = ax(.container, "Vertical scroll bar, 1 page", 407, 116, 30, 746, [
            ax(.container, "", 434, 119, 3, 624),
        ])
        func observed(_ rowContent: [AttachmentAXNode], neighbors: [AttachmentAXNode] = [],
                      chrome: [AttachmentAXNode]? = nil) -> AttachmentAXNode {
            transcript([
                ax(.container, "", 0, 0, 440, 956, [
                    ax(.container, "", 0, 0, 440, 156), ax(.container, "", 0, 822, 440, 134),
                ]),
                ax(.container, "", 0, 0, 440, 956),
                ax(.container, "", 0, 232, 440, 185, [
                    ax(.container, "", 16, 256, 203, 135.7, rowContent),
                ] + neighbors),
            ] + (chrome ?? [scrollbar, scrollbar]))
        }
        let captured = try check([observed([observedText, observedFile] + observedActions)])
        precondition(captured.missing == nil)
        let capturedWithoutFile = try check([observed([observedText] + observedActions)])
        precondition(capturedWithoutFile.missing == "Missing attachment report.txt")
        let neighboringFile = ax(.container, "", 16, 293, 203, 50.7, [observedFile])
        try rejects("same-frame file belonging to a neighboring row under the shared wrapper", [
            observed([observedText] + observedActions, neighbors: [neighboringFile]),
        ])
        let neighboringReply = ax(.container, "", 0, 232, 440, 60, [observedText])
        try rejects("matching reply wrapped as a neighboring row", [
            observed([neighboringReply, observedFile] + observedActions),
        ])
        var misleadingScrollbar = scrollbar
        misleadingScrollbar.children.append(observedFile)
        try rejects("scrollbar label hiding an attachment", [
            observed([observedText, observedFile] + observedActions, chrome: [misleadingScrollbar]),
        ])
        var misleadingActions = observedActions
        misleadingActions[3].children[0].label = "Other action"
        try rejects("React wrapping a separate button", [observed([observedText, observedFile] + misleadingActions)])

        // AX traversal order can differ from vertical visual order.
        let present = try check([scroll(actions + [file, text])])
        precondition(present.missing == nil)
        let absent = try check([scroll([text] + actions)])
        precondition(absent.missing == "Missing attachment report.txt")

        try rejects("earlier attachment-only row", [scroll([node(.button, fileLabel, y: 70), text] + actions)])
        try rejects("later attachment-only row without latest-reply actions", [scroll([text, file])])
        try rejects("later attachment-only row with stale actions", [scroll([text, node(.button, fileLabel, y: 200)] + actions)])
        try rejects("offscreen attachment", [scroll([text, node(.button, fileLabel, y: 960)] + actions)])
        try rejects("filename mimicking a button", [scroll([text, node(.text, fileLabel, y: 135)] + actions)])
        try rejects("action mimicked by static text", [scroll([text, file, actions[0], actions[1], node(.text, "React", x: 94, y: 170)])])
        try rejects("duplicate file", [scroll([text, file, file] + actions)])
        try rejects("wrong size", [scroll([text, node(.button, "report.txt, 43 bytes · Tap to download", y: 135)] + actions)])
        try rejects("unrelated transcript error", [scroll([text, node(.text, "The agent run failed", y: 200)] + actions)])
        try rejects("missing reply", [scroll(actions)])
        try rejects("missing action", [scroll([text] + actions.dropLast())])
        try rejects("duplicate transcript", [scroll([text, file] + actions), scroll([text])])
        try rejects("nested transcript", [scroll([scroll([text, file] + actions)])])
        try rejects("overlapping actions", [scroll([text, file, actions[0], actions[1], node(.button, "React", x: 70, y: 170)])])
        var disabled = file
        disabled.enabled = false
        try rejects("disabled attachment", [scroll([text, disabled] + actions)])
        print("Attachment transcript tests passed (23 cases)")
    }
}
