import XCTest
import UIKit

private struct Step: Decodable {
    var action: String
    var target: String?
    var text: String?
    var seconds: Double?
    var index: Int?
    var afterAdvance: Bool?
    var typingAnchor: Bool?
    var typingAtMs: UInt64?
    var labels: [String]?
    var resendButtons: Int?
    var typing: Bool?
    var stalled: Bool?
    var archived: Bool?
    var chips: [String]?
    var fileName: String?
    var fileLabel: String?
    var dropReplyAttachment: Bool?
}

final class DriveTests: XCTestCase {
    private let bundleID = "to.yumi.yorozu.ios"

    private struct TypingSample: Encodable {
        let index: Int
        let expected: Bool
        let visible: Bool
        let earliestMs: Double
        let latestMs: Double
    }
    private var typingRequest: (start: UInt64, end: UInt64)?
    private var samples: [TypingSample] = []

    private struct DriveError: LocalizedError {
        let detail: String
        var errorDescription: String? { detail }
    }

    @MainActor
    func testDrive() async throws {
        continueAfterFailure = false
        let command = try XCTUnwrap(ProcessInfo.processInfo.environment["YOROZU_VERIFY_STEPS"])
        let steps = try JSONDecoder().decode([Step].self, from: Data(command.utf8))
        let app = XCUIApplication(bundleIdentifier: bundleID)
        let paste = steps.first?.action == "pair-paste-code"
        defer {
            if !samples.isEmpty, let data = try? JSONEncoder().encode(samples) {
                attach(XCTAttachment(data: data, uniformTypeIdentifier: "public.json"), named: "typing-samples")
            }
        }
        do {
            for step in steps { try await perform(step, in: app) }
        } catch {
            if !paste {
                attachState(app)
                attach(XCTAttachment(string: error.localizedDescription), named: "drive-failure")
            }
            throw error
        }
        attachState(app)
    }

    @MainActor
    private func perform(_ step: Step, in app: XCUIApplication) async throws {
        switch step.action {
        case "observe":
            break
        case "foreground":
            app.activate()
            try expect(app.wait(for: .runningForeground, timeout: 10), "App did not enter the foreground")
        case "background":
            try await background(app)
        case "fast-flips":
            let start = ContinuousClock.now
            for _ in 0..<2 {
                try await background(app, deadline: start + .seconds(1))
                app.activate()
            }
            let elapsed = start.duration(to: .now)
            try expect(elapsed <= .seconds(1), "Two scene cycles took \(elapsed), beyond the one-second window")
            let banners = ["Can’t reach the relay. Retrying…", "OpenClaw Gateway is offline. Messages will send when it’s back."]
            try expect(!matching(banners, in: app).firstMatch.exists, "Outage banner after two scene cycles")
        case "ready":
            try wait("pairing.scan", "pairing.code", in: app, seconds: 15)
        case "pair", "pair-paste-code":
            if step.action == "pair-paste-code" {
                try tap("pairing.paste", in: app)
            } else {
                dismissOpenConfirmation(titled: "Open in", button: "Cancel", seconds: 2)
                signalReady()
                try confirmOpenConfirmation(in: app)
            }
            let alert = app.alerts["Pair with this host?"]
            try expect(alert.waitForExistence(timeout: 15), "Pairing prompt did not appear")
            let fingerprint = try XCTUnwrap(step.text)
            let host = try XCTUnwrap(step.target)
            let body = alert.staticTexts.matching(NSPredicate(
                format: "label CONTAINS %@ AND label CONTAINS %@", "Host fingerprint: " + fingerprint, "Relay: " + host
            ))
            try expect(body.count == 1, "Pairing prompt fingerprint or relay host differs from the CLI")
            if step.action == "pair" { attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "pairing-prompt") }
            alert.buttons["Pair"].tap()
            try wait("conversations.new", in: app, seconds: 30)
            dismissNotificationPrompt()
            dismissLocalNetworkExplainer(in: app)
        case "send", "queue", "turn":
            dismissLocalNetworkExplainer(in: app)
            let text = try XCTUnwrap(step.text)
            if step.action != "queue" {
                let newChat = element("chat.new", in: app)
                if newChat.exists && newChat.isHittable {
                    newChat.tap()
                } else {
                    try list(app)
                    try tap("conversations.new", in: app)
                }
            }
            let marks = matching(["Delivered", "Read"], in: app)
            let previousMarks = step.action == "queue" ? marks.count : 0
            try type(text, into: "composer.text", in: app)
            try tap("composer.send", in: app)
            try wait("You: " + text, in: app, seconds: 10)
            if step.action != "queue" {
                let reply = try XCTUnwrap(step.target)
                let typing = element("The agent is typing", in: app)
                try wait("Delivered", "Read", in: app, seconds: 30)
                attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "delivered")
                try wait("The agent is typing", in: app, seconds: 15)
                attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "typing")
                try wait(reply, in: app, seconds: 60)
                if step.action == "turn" {
                    let typingWithReply = typing.exists
                    attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "reply")
                    try expect(!typingWithReply, "Typing indicator still visible with the final reply")
                    attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "typing-gone")
                    try expect(!typing.waitForExistence(timeout: step.seconds ?? 0), "Typing indicator came back after the final reply")
                    let stalled = element("The agent hasn’t responded in 5 minutes.", in: app)
                    try expect(element(reply, in: app).exists && !stalled.exists, "Final reply missing or stall banner shown after the quiet period")
                    attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "quiet")
                }
            } else {
                try expect(marks.count == previousMarks, "Queued message showed a delivered or read mark")
            }
        case "open-trace", "trace-relaunch":
            if step.action == "open-trace" {
                app.activate()
                try await host(step, "/open")
            }
            if step.action == "trace-relaunch" {
                app.terminate()
                app.launch()
            }
            try list(app)
            try row(try XCTUnwrap(step.text), in: app).tap()
            try wait("composer.text", in: app, seconds: 10)
        case "trace-upload":
            dismissNotificationPrompt()
            let file = URL(fileURLWithPath: try XCTUnwrap(step.target))
            let name = try XCTUnwrap(step.fileName)
            try expect(file.lastPathComponent == name, "Unexpected upload name")
            UIPasteboard.general.setItems([["public.url": file as NSURL]],
                                          options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(60)])
            let composer = try control("composer.text", in: app)
            composer.tap()
            composer.press(forDuration: 1)
            try tap("Paste", in: app)
            try wait("Remove " + name, in: app, seconds: 10)
            try type(try XCTUnwrap(step.text), into: "composer.text", in: app)
            shot()
            try tap("composer.send", in: app)
        case "trace-send":
            try type(try XCTUnwrap(step.text), into: "composer.text", in: app)
            try tap("composer.send", in: app)
        case "trace-retired":
            try list(app)
            let title = try XCTUnwrap(step.target)
            try expect(exactRow(title, in: app).waitForNonExistence(timeout: 10), "Retired trace conversation still listed: " + title)
        case "trace-react":
            let reply = try XCTUnwrap(step.target)
            let transcript = try reactionTranscript(reply, in: app)
            let menu = app.buttons.matching(NSPredicate(format: "label == %@", "React")).firstMatch
            try expect(menu.waitForExistence(timeout: 10), "Missing React button for " + reply)
            try dismissTip(in: app)
            try expect(menu.wait(for: \.isHittable, toEqual: true, timeout: 5), "React button exists but is not hittable for " + reply)
            let frame = menu.frame
            func containsMenu(_ node: any XCUIElementSnapshot) -> Bool {
                (node.elementType == .button && node.label == "React" && node.frame == frame)
                    || node.children.contains(where: containsMenu)
            }
            try expect(containsMenu(try transcript.snapshot()), "React button is outside the transcript for " + reply)
            menu.tap()
            let emoji = try XCTUnwrap(step.text)
            let choice = element(emoji, in: app)
            try expect(choice.wait(for: \.isHittable, toEqual: true, timeout: 5), "React tap did not open a hittable choice for " + emoji)
            choice.tap()
        case "trace-rename":
            try list(app)
            let source = try XCTUnwrap(step.target)
            let title = try XCTUnwrap(step.text)
            try rename(try conversationRow(source, in: app), to: title, in: app)
        case "trace-archive":
            let title = try XCTUnwrap(step.target)
            let archived = try XCTUnwrap(step.archived)
            try conversationRow(title, archived: !archived, in: app).press(forDuration: 1)
            try tap(archived ? "Archive" : "Unarchive", in: app)
        case "trace-conversation":
            let title = try XCTUnwrap(step.text)
            let archived = try XCTUnwrap(step.archived)
            let checkpoint = step.index.map { "step \($0)" } ?? "end"
            let shown = app.descendants(matching: .any).matching(NSPredicate(
                format: "identifier == %@ AND value == %@", "conversations.archived", "Shown"
            )).firstMatch
            if shown.exists { try setArchived(shown: false, in: app) }
            if archived {
                try expect(exactRow(title, in: app).waitForNonExistence(timeout: 10),
                           "Trace \(checkpoint): archived conversation still in the active list")
                shot()
                try showArchived(in: app)
                try expect(shown.waitForExistence(timeout: 5), "Archived section did not open")
            }
            _ = try conversationRow(title, archived: archived, in: app)
            shot()
        case "trace-reopen":
            try conversationRow(try XCTUnwrap(step.text), in: app).tap()
            try wait("composer.text", in: app, seconds: 10)
        case "delivery":
            let mark = matching(["Delivered", "Read"], in: app).element(boundBy: (step.index ?? 1) - 1)
            try expect(mark.waitForExistence(timeout: 10), "Missing delivery mark")
        case "host-step":
            let anchor = step.typingAnchor == true ? DispatchTime.now().uptimeNanoseconds : nil
            async let played: Void = host(step, "/step", index: step.index)
            if let seconds = step.seconds {
                try expect(!element("The agent is typing", in: app).waitForExistence(timeout: seconds),
                           "Typing returned during the quiet period")
            }
            try await played
            if let anchor { typingRequest = (anchor, DispatchTime.now().uptimeNanoseconds) }
        case "trace-attachment-state":
            try attachmentState(step, in: app)
        case "trace-state", "trace-reaction-state":
            if let target = step.typingAtMs {
                let anchor = try XCTUnwrap(typingRequest)
                let floor = anchor.end + target * 1_000_000
                let now = DispatchTime.now().uptimeNanoseconds
                if now < floor { try await Task.sleep(nanoseconds: floor - now) }
            }
            if step.afterAdvance != true, let last = step.labels?.last {
                if step.typingAtMs != nil {
                    try expect(element(last, in: app).exists, "Missing \(last)")
                } else {
                    try wait(last, in: app, seconds: 5)
                }
            }
            if step.fileLabel != nil {
                let title = try XCTUnwrap(step.target)
                if step.index == nil { try dismissTip(in: app, seconds: 2) }
                try expect(app.navigationBars[title].exists && !app.alerts.firstMatch.exists && !app.otherElements["TipView"].exists,
                           "Expected unobscured upload conversation " + title)
                attachUI(app, named: "upload-ui")
            }
            for (selector, expected) in [("The agent is typing", step.typing), ("The agent hasn’t responded in 5 minutes.", step.stalled)] {
                if let expected {
                    let start = Date()
                    let began = typingRequest == nil ? nil : DispatchTime.now().uptimeNanoseconds
                    let visible = element(selector, in: app).exists
                    if let began, let anchor = typingRequest, let index = step.index, selector == "The agent is typing" {
                        let ended = DispatchTime.now().uptimeNanoseconds
                        samples.append(.init(index: index, expected: expected, visible: visible,
                                             earliestMs: Double(began - anchor.end) / 1_000_000,
                                             latestMs: Double(ended - anchor.start) / 1_000_000))
                    }
                    if visible != expected {
                        let finish = Date()
                        let checkpoint = step.index.map { "step \($0)" } ?? "end"
                        let format = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
                        throw DriveError(detail: "Trace \(checkpoint) expected \(selector) visible=\(expected), saw \(visible); query \(start.formatted(format)) to \(finish.formatted(format))")
                    }
                }
            }
            if step.action == "trace-reaction-state" {
                if let title = step.target { try wait(title, in: app, seconds: 5) }
                try reactionState(try XCTUnwrap(step.text), chips: try XCTUnwrap(step.chips), in: app)
                attachUI(app, named: "reaction-ui")
            }
            if let labels = step.labels {
                let transcript = if let first = labels.first {
                    app.scrollViews.containing(.staticText, identifier: first).firstMatch
                } else {
                    app.scrollViews.firstMatch
                }
                let present = step.typingAtMs != nil ? transcript.exists : transcript.waitForExistence(timeout: 5)
                try expect(present, "Trace transcript unavailable")
                var actual: [String] = []
                var resendButtons = 0
                func visit(_ node: any XCUIElementSnapshot) {
                    if let file = step.fileLabel, node.elementType == .button {
                        if node.label == file && node.isEnabled && !node.frame.isEmpty {
                            actual.append(file)
                            return
                        }
                        if step.index == nil && ["Reply", "Copy as Markdown", "React"].contains(node.label) { return }
                        actual.append("Unexpected button " + node.label)
                    }
                    let isResend = node.elementType == .button && node.label == "Resend"
                    if isResend { resendButtons += 1 }
                    if node.elementType == .staticText { actual.append(node.label) }
                    for child in node.children {
                        if isResend && child.elementType == .staticText && child.label == node.label { continue }
                        visit(child)
                    }
                }
                visit(try transcript.snapshot())
                let expected = (step.fileLabel.map { [$0] } ?? []) + labels
                try expect(actual == expected, "Expected transcript " + String(describing: expected) + ", saw " + String(describing: actual))
                let expectedButtons = try XCTUnwrap(step.resendButtons)
                try expect(resendButtons == expectedButtons, "Expected \(expectedButtons) Resend buttons, saw \(resendButtons)")
            }
            shot()
        case "offline-banner":
            try list(app)
            let banner = "Can’t reach the relay. Retrying…"
            try await host(step, "/relay-down")
            try wait(banner, in: app, seconds: 30)
            shot()
            try await host(step, "/relay-up")
            try expect(element(banner, in: app).waitForNonExistence(timeout: 30), "Offline banner stayed after reconnect")
            shot()
            try await background(app)
            try await Task.sleep(for: .seconds(2))
            app.activate()
            let banners = matching([banner, "OpenClaw Gateway is offline. Messages will send when it’s back."], in: app)
            try expect(!banners.firstMatch.waitForExistence(timeout: 2), "False offline banner on foreground")
            shot()
        case "resend-after-reconnect":
            try list(app)
            try tap("conversations.new", in: app)
            try type("Verify resend", into: "composer.text", in: app)
            try tap("composer.send", in: app)
            try wait("OpenClaw Gateway is offline. Messages will send when it’s back.", in: app, seconds: 30)
            try wait("You: Verify resend", in: app, seconds: 5)
            try expect(!matching(["Delivered", "Read"], in: app).firstMatch.exists, "Message already delivered")
            shot()
            try await host(step, "/connect")
            try wait("Delivered", "Read", in: app, seconds: 30)
            let reply = try XCTUnwrap(step.text)
            try wait(reply, in: app, seconds: 15)
            try await host(step, "/disconnect")
            try wait("OpenClaw Gateway is offline. Messages will send when it’s back.", in: app, seconds: 30)
            try await host(step, "/connect")
            try expect(element("OpenClaw Gateway is offline. Messages will send when it’s back.", in: app).waitForNonExistence(timeout: 30), "Session did not recover")
            try expect(matching([reply], in: app).count == 1 && matching(["You: Verify resend"], in: app).count == 1, "Expected one message and one reply")
        case "conversations":
            let text = try XCTUnwrap(step.text)
            try list(app)
            try tap("conversations.new", in: app)
            try type(text, into: "composer.text", in: app)
            try tap("composer.send", in: app)
            try wait("The report looks complete.", in: app, seconds: 30)
            try list(app)
            let title = "Archived verification " + String(try XCTUnwrap(step.index))
            try rename(try row(text, in: app), to: title, in: app)
            let renamed = try row(title, in: app)
            try expect(exactRow(title, in: app).isHittable, "Renamed row did not have the exact title " + title)
            shot()
            renamed.press(forDuration: 1)
            try tap("Archive", in: app)
            try setArchived(shown: false, in: app)
            try expect(exactRow(title, in: app).waitForNonExistence(timeout: 5), "Archived row still in the active chat list")
            try showArchived(in: app)
            _ = try conversationRow(title, archived: true, in: app)
            shot()
            app.terminate()
            app.launch()
            try list(app)
            try showArchived(in: app)
            _ = try conversationRow(title, archived: true, in: app)
            let search = app.searchFields.firstMatch
            for _ in 0..<12 where !search.isHittable { app.swipeDown() }
            try expect(search.waitForExistence(timeout: 5), "Conversation search field missing")
            search.tap()
            search.typeText(text)
            let hit = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "search.result.", text)).firstMatch
            try expect(hit.waitForExistence(timeout: 10), "No search hit for archived message")
            shot()
            hit.tap()
            try wait("You: " + text, in: app, seconds: 10)
        case "tap":
            try tap(try XCTUnwrap(step.target), in: app)
        case "type":
            try type(try XCTUnwrap(step.text), into: try XCTUnwrap(step.target), in: app)
        case "press":
            let control = try control(try XCTUnwrap(step.target), in: app)
            control.press(forDuration: 1)
        case "wait":
            try wait(try XCTUnwrap(step.target), in: app, seconds: step.seconds ?? 15)
        case "absent":
            let control = element(try XCTUnwrap(step.target), in: app)
            try expect(control.waitForNonExistence(timeout: step.seconds ?? 15), "Still present: \(step.target ?? "")")
        case "clipboard-code":
            let identifier = try XCTUnwrap(step.target)
            let code = app.descendants(matching: .any)
                .matching(NSPredicate(format: "identifier == %@", identifier)).firstMatch
            try expect(app.state == .runningForeground && code.waitForExistence(timeout: 10), "Sign-in code element missing")
            let text = (code.value as? String) ?? code.label
            attach(XCTAttachment(data: Data(text.utf8), uniformTypeIdentifier: "public.plain-text"), named: "clipboard-code")
        default:
            throw DriveError(detail: "Unknown drive action \(step.action)")
        }
    }

    @MainActor
    private func attachmentState(_ step: Step, in app: XCUIApplication) throws {
        let title = try XCTUnwrap(step.target)
        let reply = try XCTUnwrap(step.text)
        let fileName = try XCTUnwrap(step.fileName)
        let fileLabel = try XCTUnwrap(step.fileLabel)
        try expect(app.navigationBars[title].waitForExistence(timeout: 5), "Missing attachment conversation " + title)
        let text = NSPredicate(format: "label == %@", reply)
        try expect(app.staticTexts.matching(text).firstMatch.waitForExistence(timeout: 5), "Missing reply " + reply)
        try dismissTip(in: app, seconds: 2)
        try expect(!app.otherElements["TipView"].exists, "TipKit popover obscures attachment checkpoint")
        try expect(app.state == .runningForeground && !app.alerts.firstMatch.exists, "Attachment conversation is obscured")

        func node(_ snapshot: any XCUIElementSnapshot) -> AttachmentAXNode {
            let role: AttachmentAXNode.Role = switch snapshot.elementType {
            case .scrollView: .scrollView
            case .staticText: .text
            case .button: .button
            case .image: .image
            case .other, .group, .cell: .container
            default: .unexpected
            }
            return AttachmentAXNode(role: role, label: snapshot.label, frame: snapshot.frame, identifier: snapshot.identifier,
                                    enabled: snapshot.isEnabled, children: snapshot.children.map(node))
        }
        let checkpoint = try attachmentTranscript(in: node(app.snapshot()), reply: reply, fileName: fileName, fileLabel: fileLabel)
        let expected = step.dropReplyAttachment == true ? "Missing attachment " + fileName : nil
        try expect(checkpoint.missing == expected, checkpoint.missing ?? "Unexpected attachment " + fileName)
        let data = try JSONEncoder().encode(checkpoint)
        attach(XCTAttachment(data: data, uniformTypeIdentifier: "public.json"), named: "attachment-ui")
        attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "attachment-screen")
    }

    @MainActor
    private func reactionTranscript(_ reply: String, in app: XCUIApplication) throws -> XCUIElement {
        let transcript = app.scrollViews.containing(.staticText, identifier: reply).firstMatch
        try expect(transcript.waitForExistence(timeout: 5), "Missing reply " + reply)
        return transcript
    }

    @MainActor
    private func reactionState(_ reply: String, chips: [String], in app: XCUIApplication) throws {
        let transcript = try reactionTranscript(reply, in: app)
        if chips.isEmpty { try dismissTip(in: app, seconds: 2) }
        for chip in chips {
            let query = chip.hasPrefix("You reacted ") ? transcript.buttons : transcript.staticTexts
            let element = query[chip]
            try expect(element.waitForExistence(timeout: 5), "Missing " + chip)
            try expect(!element.frame.isEmpty && transcript.frame.intersects(element.frame), "Offscreen " + chip)
        }
        var text: [String] = []
        var actualChips: [String] = []
        var extraControls: [String] = []
        func visit(_ node: any XCUIElementSnapshot) {
            if (node.elementType == .button && node.label.hasPrefix("You reacted "))
                || (node.elementType == .staticText && node.label.hasPrefix("Agent reacted ")) {
                actualChips.append(node.label)
                return
            }
            if node.elementType == .button && ["React", "Reply", "Copy as Markdown"].contains(node.label) { return }
            if node.elementType == .button || node.elementType == .image { extraControls.append(node.label) }
            if node.elementType == .staticText { text.append(node.label) }
            for child in node.children { visit(child) }
        }
        visit(try transcript.snapshot())
        try expect(text == [reply], "Expected one reply \(reply), saw \(text)")
        try expect(actualChips.sorted() == chips.sorted(), "Expected reaction chips \(chips), saw \(actualChips)")
        try expect(extraControls.isEmpty, "Unexpected transcript controls \(extraControls)")
    }

    @MainActor
    private func shot() {
        attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "screen")
    }

    @MainActor
    private func showArchived(in app: XCUIApplication) throws {
        try setArchived(shown: true, in: app)
    }

    @MainActor
    private func setArchived(shown: Bool, in app: XCUIApplication) throws {
        let value = shown ? "Shown" : "Hidden"
        let archived = element("conversations.archived", in: app)
        for _ in 0..<12 where !archived.isHittable { app.swipeUp() }
        try expect(archived.isHittable, "Archived section toggle unavailable")
        if archived.value as? String != value { archived.tap() }
        let matchingState = app.buttons.matching(NSPredicate(
            format: "identifier == %@ AND value == %@", "conversations.archived", value
        )).firstMatch
        try expect(matchingState.waitForExistence(timeout: 5), "Archived section did not become " + value)
    }

    @MainActor
    private func rename(_ row: XCUIElement, to title: String, in app: XCUIApplication) throws {
        row.press(forDuration: 1)
        try tap("Rename…", in: app)
        let alert = app.alerts["Rename Conversation"]
        try expect(alert.waitForExistence(timeout: 10), "Rename Conversation alert missing")
        let identified = alert.textFields["conversations.rename.field"]
        let field = identified.exists ? identified : alert.textFields.matching(NSPredicate(format: "placeholderValue == %@", "Title")).element
        try expect(field.isHittable, "Rename title field unavailable")
        field.tap()
        field.typeKey("a", modifierFlags: .command)
        field.typeText(title)
        let submit = alert.buttons["Rename"]
        try expect(submit.wait(for: \.isEnabled, toEqual: true, timeout: 5)
                   && submit.wait(for: \.isHittable, toEqual: true, timeout: 5),
                   "Rename button was not enabled and hittable before submission")
        try expect(field.value as? String == title, "Rename field did not contain the exact title")
        submit.tap()
        try expect(alert.waitForNonExistence(timeout: 5), "Rename Conversation alert stayed open after one Rename tap")
    }

    @MainActor
    private func exactRow(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ OR label BEGINSWITH %@ OR label BEGINSWITH %@", title, title + ", ", title + "\n"
        )).firstMatch
    }

    @MainActor
    private func conversationRow(_ title: String, archived: Bool = false, in app: XCUIApplication) throws -> XCUIElement {
        let row = exactRow(title, in: app)
        if !row.wait(for: \.isHittable, toEqual: true, timeout: 2) {
            for _ in 0..<12 where !row.isHittable {
                if archived { app.swipeUp() } else { app.swipeDown() }
            }
        }
        try expect(row.wait(for: \.isHittable, toEqual: true, timeout: 10), "Missing conversation with title " + title)
        return row
    }

    @MainActor
    private func dismissTip(in app: XCUIApplication, seconds: Double = 0) throws {
        let tip = app.otherElements["TipView"]
        let close = tip.buttons["xmark.circle.fill"]
        if (seconds > 0 ? close.waitForExistence(timeout: seconds) : close.exists) && close.isHittable {
            close.tap()
            try expect(tip.waitForNonExistence(timeout: 3), "TipKit popover stayed open")
        }
    }

    @MainActor
    private func list(_ app: XCUIApplication) throws {
        let new = element("conversations.new", in: app)
        if !new.isHittable {
            try dismissTip(in: app)
            if !new.isHittable {
                let buttons = app.navigationBars.buttons
                let identified = buttons["BackButton"]
                let back = identified.waitForExistence(timeout: 3) ? identified : buttons["Chats"]
                if back.wait(for: \.isHittable, toEqual: true, timeout: 3) { back.tap() }
            }
        }
        try expect(new.wait(for: \.isHittable, toEqual: true, timeout: 10), "Conversation list unavailable")
    }

    @MainActor
    private func row(_ title: String, in app: XCUIApplication) throws -> XCUIElement {
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
        try expect(row.waitForExistence(timeout: 10) && row.isHittable, "Missing conversation " + title)
        return row
    }

    private func host(_ step: Step, _ path: String, index: Int? = nil) async throws {
        let base = try XCTUnwrap(step.target)
        let url = try XCTUnwrap(URL(string: base + path))
        var request = URLRequest(url: url, timeoutInterval: 160)
        request.httpMethod = "POST"
        request.httpBody = try JSONEncoder().encode(index.map { ["index": $0] } ?? [:])
        let (data, response) = try await URLSession.shared.data(for: request)
        try expect((response as? HTTPURLResponse)?.statusCode == 200, "Fake host " + path + ": " + String(decoding: data, as: UTF8.self))
    }

    private func expect(_ condition: Bool, _ detail: String) throws {
        guard condition else { throw DriveError(detail: detail) }
    }

    @MainActor
    private func background(_ app: XCUIApplication, deadline: ContinuousClock.Instant = .now + .seconds(10)) async throws {
        try expect(app.state == .runningForeground, "App must be in front before pressing Home")
        XCUIDevice.shared.press(.home)
        while true {
            let state = app.state
            if state == .runningBackground || state == .runningBackgroundSuspended { return }
            let now = ContinuousClock.now
            guard now < deadline else { throw DriveError(detail: "App did not enter the background (last state: \(state))") }
            try await Task.sleep(until: min(deadline, now + .milliseconds(50)), clock: .continuous)
        }
    }

    @MainActor
    private func signalReady() {
        if let ready = ProcessInfo.processInfo.environment["YOROZU_VERIFY_UI_READY"], !ready.isEmpty {
            FileManager.default.createFile(atPath: ready, contents: Data())
        }
    }

    @MainActor
    private func systemAlert(containing text: String) -> XCUIElement {
        XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.containing(
            NSPredicate(format: "label CONTAINS[c] %@", text)
        ).firstMatch
    }

    @MainActor
    private func dismissOpenConfirmation(titled text: String, button: String, seconds: Double) {
        let prompt = systemAlert(containing: text)
        if prompt.waitForExistence(timeout: seconds) {
            let control = prompt.buttons[button]
            if control.exists { control.tap() }
        }
    }

    @MainActor
    private func confirmOpenConfirmation(in app: XCUIApplication) throws {
        let prompt = systemAlert(containing: "Open in")
        if !prompt.waitForExistence(timeout: 15) {
            let appPrompt = app.alerts.containing(NSPredicate(format: "label CONTAINS[c] %@", "Open in")).firstMatch
            try expect(appPrompt.waitForExistence(timeout: 2), "System open confirmation did not appear")
            let open = appPrompt.buttons["Open"]
            try expect(open.exists && open.isHittable, "Open button missing")
            open.tap()
            return
        }
        let open = prompt.buttons["Open"]
        try expect(open.waitForExistence(timeout: 5) && open.isHittable, "Open button missing")
        open.tap()
    }

    @MainActor
    private func dismissLocalNetworkExplainer(in app: XCUIApplication) {
        let button = element("localNetwork.notNow", in: app)
        if button.waitForExistence(timeout: 3) && button.isHittable { button.tap() }
    }

    @MainActor
        private func dismissNotificationPrompt() {
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let prompt = system.alerts.containing(NSPredicate(format: "label CONTAINS[c] %@", "send you notifications")).firstMatch
        if prompt.waitForExistence(timeout: 3) {
            let button = prompt.buttons.matching(NSPredicate(format: "label IN %@", ["Don’t Allow", "Don't Allow"])).firstMatch
            if button.exists { button.tap() }
        }
    }

    @MainActor
    private func element(_ selector: String, in app: XCUIApplication) -> XCUIElement {
        matching([selector], in: app).firstMatch
    }

    @MainActor
    private func control(_ selector: String, in app: XCUIApplication) throws -> XCUIElement {
        let element = element(selector, in: app)
        try expect(element.waitForExistence(timeout: 10) && element.isHittable, "Could not interact with \(selector)")
        return element
    }

    @MainActor
    private func tap(_ selector: String, in app: XCUIApplication) throws {
        try control(selector, in: app).tap()
    }

    @MainActor
    private func type(_ text: String, into selector: String, in app: XCUIApplication) throws {
        let control = try control(selector, in: app)
        control.tap()
        control.typeText(text)
    }

    @MainActor
    private func wait(_ selectors: String..., in app: XCUIApplication, seconds: Double) throws {
        try expect(matching(selectors, in: app).firstMatch.waitForExistence(timeout: seconds), "Missing \(selectors)")
    }

    @MainActor
    private func matching(_ selectors: [String], in app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier IN %@ OR label IN %@", selectors, selectors))
    }

    @MainActor
    private func attachState(_ app: XCUIApplication) {
        attachUI(app, named: "ui")
        shot()
    }

    @MainActor
    private func attachUI(_ app: XCUIApplication, named name: String) {
        let foreground = app.state == .runningForeground
        let visible = foreground ? app : XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let snapshot = ["appState": String(describing: app.state), "tree": visible.debugDescription]
        if let data = try? JSONEncoder().encode(snapshot) {
            attach(XCTAttachment(data: data, uniformTypeIdentifier: "public.json"), named: name)
        }
    }

    @MainActor
    private func attach(_ attachment: XCTAttachment, named name: String) {
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
