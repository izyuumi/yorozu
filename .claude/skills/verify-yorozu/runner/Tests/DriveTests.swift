import XCTest

private struct Step: Decodable {
    var action: String
    var target: String?
    var text: String?
    var seconds: Double?
}

final class DriveTests: XCTestCase {
    private let bundleID = "to.yumi.yorozu.ios"

    private struct DriveError: LocalizedError {
        let detail: String
        var errorDescription: String? { detail }
    }

    @MainActor
    func testDrive() throws {
        continueAfterFailure = false
        let command = try XCTUnwrap(ProcessInfo.processInfo.environment["YOROZU_VERIFY_STEPS"])
        let steps = try JSONDecoder().decode([Step].self, from: Data(command.utf8))
        let app = XCUIApplication(bundleIdentifier: bundleID)
        defer { attachState(app) }
        for step in steps { try perform(step, in: app) }
    }

    @MainActor
    private func perform(_ step: Step, in app: XCUIApplication) throws {
        switch step.action {
        case "observe":
            break
        case "foreground":
            app.activate()
            try expect(app.wait(for: .runningForeground, timeout: 10), "App did not enter the foreground")
        case "background":
            try background(app)
        case "fast-flips":
            let start = ContinuousClock.now
            for _ in 0..<2 {
                try background(app)
                app.activate()
            }
            let elapsed = start.duration(to: .now)
            try expect(elapsed <= .seconds(1), "Two scene cycles took \(elapsed), beyond the one-second window")
            let banners = ["Can’t reach the relay. Retrying…", "OpenClaw Gateway is offline. Messages will send when it’s back."]
            try expect(!matching(banners, in: app).firstMatch.exists, "Outage banner after two scene cycles")
        case "ready":
            try wait("pairing.scan", "pairing.code", in: app, seconds: 15)
        case "pair":
            dismissOpenConfirmation(titled: "Open in", button: "Cancel", seconds: 2)
            signalReady()
            try confirmOpenConfirmation(in: app)
            let alert = app.alerts["Pair with this host?"]
            try expect(alert.waitForExistence(timeout: 15), "Pairing prompt did not appear")
            let fingerprint = try XCTUnwrap(step.text)
            let host = try XCTUnwrap(step.target)
            let body = alert.staticTexts.matching(NSPredicate(
                format: "label CONTAINS %@ AND label CONTAINS %@", "Host fingerprint: " + fingerprint, "Relay: " + host
            ))
            try expect(body.count == 1, "Pairing prompt fingerprint or relay host differs from the CLI")
            attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "pairing-prompt")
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
                    if !element("conversations.new", in: app).isHittable {
                        let back = app.navigationBars.buttons["Chats"]
                        if back.exists && back.isHittable { back.tap() }
                    }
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

    private func expect(_ condition: Bool, _ detail: String) throws {
        guard condition else { throw DriveError(detail: detail) }
    }

    @MainActor
    private func background(_ app: XCUIApplication) throws {
        try expect(app.state == .runningForeground, "App must be in front before pressing Home")
        XCUIDevice.shared.press(.home)
        let state = app.state
        try expect(state == .runningBackground || state == .runningBackgroundSuspended, "App did not enter the background")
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
        let foreground = app.state == .runningForeground
        let visible = foreground ? app : XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let snapshot = ["appState": String(describing: app.state), "tree": visible.debugDescription]
        if let data = try? JSONEncoder().encode(snapshot) {
            attach(XCTAttachment(data: data, uniformTypeIdentifier: "public.json"), named: "ui")
        }
        attach(XCTAttachment(screenshot: XCUIScreen.main.screenshot()), named: "screen")
    }

    @MainActor
    private func attach(_ attachment: XCTAttachment, named name: String) {
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
