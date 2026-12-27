import XCTest

final class FlowTests: XCTestCase {
    override func setUpWithError() throws { continueAfterFailure = false }

    func testConversationsAcrossRotations() {
        let device = XCUIDevice.shared
        let previous = device.orientation
        defer {
            if [.landscapeLeft, .landscapeRight, .portrait, .portraitUpsideDown].contains(previous) {
                device.orientation = previous
            } else { device.orientation = .portrait }
        }
        device.orientation = .portrait
        let app = XCUIApplication()
        app.launchArguments = ["-agrippa-test-fixture", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
        app.launch()
        func item(_ id: String) -> XCUIElement {
            app.descendants(matching: .any).matching(identifier: id).firstMatch
        }
        func visible(_ id: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
            let element = item(id)
            XCTAssertTrue(element.waitForExistence(timeout: 9), "missing " + id, file: file, line: line)
            return element
        }
        func screenshot(_ label: String) {
            guard app.state == .runningForeground else {
                XCTFail("Agrippa must be foreground for the fixture screenshots")
                return
            }
            // App screenshots use a portrait coordinate space on some iPadOS versions.
            let landscape = label.hasSuffix("landscape")
            let shot = landscape ? XCUIScreen.main.screenshot() : app.screenshot()
            if landscape { XCTAssertGreaterThan(shot.image.size.width, shot.image.size.height) }
            let artifact = XCTAttachment(screenshot: shot)
            artifact.name = label
            artifact.lifetime = .keepAlways
            add(artifact)
        }
        func fill(_ id: String, _ value: String) {
            let field = visible(id)
            field.tap()
            field.typeText(value)
        }
        func tap(_ id: String) {
            let element = visible(id)
            if !element.isHittable { app.swipeUp() }
            element.tap()
        }
        func closeKeyboard() {
            if app.keyboards.count > 0 {
                let brand = app.staticTexts["Agrippa"].firstMatch
                if brand.isHittable { brand.tap() }
            }
        }
        _ = visible("username")
        screenshot("01-login")
        fill("username", "studio")
        fill("password", "example")
        closeKeyboard()
        tap("sign-in")
        _ = visible("thread-demo")
        screenshot("03-list")
        tap("thread-demo")
        XCTAssertTrue(app.staticTexts["周五只有 15 分钟，演示怎么安排？"].waitForExistence(timeout: 6))
        for id in ["a", "b"] {
            let clock = visible("message-time-" + id)
            XCTAssertFalse(clock.label.isEmpty)
            XCTAssertTrue(clock.isHittable)
        }
        screenshot("04-read-portrait")
        fill("draft", "hello agrippa")
        device.orientation = .landscapeLeft
        let draft = visible("draft")
        XCTAssertTrue((draft.value as? String)?.contains("hello agrippa") == true)
        screenshot("05-draft-landscape")
        let send = visible("send")
        XCTAssertTrue(send.isEnabled)
        // Tap at the actual center after the keyboard and scene rotate.
        let center = send.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        center.tap()
        XCTAssertTrue(app.staticTexts["开场先说清楚今天要解决的一个问题，再直接展示操作。"].waitForExistence(timeout: 8))
        screenshot("06-answer-landscape")
        device.orientation = .portrait
        XCTAssertTrue(app.staticTexts["开场先说清楚今天要解决的一个问题，再直接展示操作。"].waitForExistence(timeout: 8))
        screenshot("07-answer-portrait")
        if item("back").exists { tap("back") }
        tap("new-chat")
        XCTAssertFalse(visible("send").isEnabled)
        if item("back").exists { tap("back") }
        tap("thread-notes")
        tap("earlier")
        XCTAssertTrue(app.staticTexts["Earlier"].waitForExistence(timeout: 6))
        screenshot("08-earlier")
        if item("back").exists { tap("back") }
        tap("disconnect")
        let confirm = app.buttons["断开连接"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        _ = visible("connect")
        tap("connect")
        _ = visible("thread-demo")
    }
    func testDeviceSettingsAndAlertRoute() {
        let app = XCUIApplication()
        app.launchArguments = ["-agrippa-test-fixture", "-multi-device", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        func item(_ id: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
            let result = app.descendants(matching: .any).matching(identifier: id).firstMatch
            XCTAssertTrue(result.waitForExistence(timeout: 10), "Missing " + id, file: file, line: line)
            return result
        }
        func capture(_ name: String) {
            let attachment = XCTAttachment(screenshot: app.screenshot())
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        let username = item("username")
        username.tap()
        username.typeText("studio")
        let password = item("password")
        password.tap()
        password.typeText("example")
        if app.keyboards.count > 0 { app.staticTexts["Agrippa"].firstMatch.tap() }
        item("sign-in").tap()
        _ = item("connect-desktop")
        _ = item("connect-other")
        _ = item("no-settings-other")
        XCTAssertFalse(app.buttons["settings-other"].exists)
        capture("09-device-directory")
        item("settings-desktop").tap()
        _ = item("save-device-settings")
        capture("10-device-settings")
        app.buttons["Close"].firstMatch.tap()
        item("connect-other").tap()
        _ = item("thread-demo")
        app.buttons["Alerts"].firstMatch.tap()
        let notice = item("notice-example")
        capture("11-notice-inbox")
        notice.tap()
        _ = item("message-time-a")
        XCTAssertFalse(item("send").isEnabled)
        XCTAssertTrue(app.staticTexts["Studio · DESK"].firstMatch.exists)
        capture("12-notice-chat")
    }
}
