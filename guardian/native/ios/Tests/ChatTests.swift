import XCTest
import WebKit
@testable import Agrippa

@MainActor
final class ChatTests: XCTestCase {
    private func setupModel(_ desktop: PreviewDesktop = PreviewDesktop(), _ cache: PreviewStorage = PreviewStorage()) async -> ChatModel {
        let model = ChatModel(transport: desktop, storage: cache)
        await model.start()
        XCTAssertEqual(model.stage, .login)
        await model.login(" studio ", password: "example")
        XCTAssertEqual(model.stage, .inbox)
        return model
    }

    func testMathResourcesAndDelimiterDetection() throws {
        XCTAssertTrue(MathMessage.containsMath(#"\[\text{MSB} = \text{MPB}\]"#))
        XCTAssertTrue(MathMessage.containsMath("Inline $x_i^2$"))
        XCTAssertFalse(MathMessage.containsMath("Costs $5.00 today and $10.00 tomorrow"))
        for (name, ext) in [("math-mobile", "html"), ("math-mobile", "js"), ("math-mobile", "css"),
                            ("math", "js"), ("katex.min", "js"), ("LICENSE", "katex")] {
            let url = try XCTUnwrap(Bundle.main.url(forResource: name, withExtension: ext))
            XCTAssertFalse(try Data(contentsOf: url).isEmpty)
        }
    }

    private final class MathPageDelegate: NSObject, WKNavigationDelegate {
        let loaded: XCTestExpectation
        init(_ loaded: XCTestExpectation) { self.loaded = loaded }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded.fulfill() }
    }

    func testOfflineMathActuallyRendersInWebKitAtPhoneAndTabletWidths() async throws {
        let page = try XCTUnwrap(Bundle.main.url(forResource: "math-mobile", withExtension: "html"))
        for width in [320.0, 1024.0] {
            let view = WKWebView(frame: CGRect(x: 0, y: 0, width: width, height: 600))
            let loaded = expectation(description: "Bundled math loaded at \(width)")
            let delegate = MathPageDelegate(loaded)
            view.navigationDelegate = delegate
            view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
            await fulfillment(of: [loaded], timeout: 20)
            let source = #"\[\text{MSB} = \text{MPB} + \text{marginal external benefit}\] Inline $x_i^2 + \frac{1}{2}$ <img src=https://example.invalid/tracker>"#
            let raw = try await view.callAsyncJavaScript("""
                window.renderMessage(source, 17);
                return {count: document.querySelectorAll('math').length,
                        label: document.querySelector('mtext').textContent,
                        images: document.querySelectorAll('img').length,
                        fits: document.documentElement.scrollWidth <= window.innerWidth};
                """, arguments: ["source": source], in: nil, contentWorld: .page)
            let result = try XCTUnwrap(raw as? [String: Any])
            XCTAssertEqual(result["count"] as? Int, 2)
            XCTAssertEqual(result["label"] as? String, "MSB")
            XCTAssertEqual(result["images"] as? Int, 0)
            XCTAssertEqual(result["fits"] as? Bool, true)
            withExtendedLifetime(delegate) {}
        }
    }

    func testSignInOpensTheOnlyDesktop() async {
        XCTAssertEqual(AgrippaSite.register.host, "agrippa.wh1spered.com")
        XCTAssertEqual(AgrippaSite.register.fragment, "register")
        let model = ChatModel(transport: PreviewDesktop(), storage: PreviewStorage())
        await model.start()
        await model.login("studio", password: "other")
        XCTAssertEqual(model.stage, .login)
        XCTAssertNotNil(model.warning)
        await model.login("studio", password: "example")
        XCTAssertEqual(model.stage, .inbox)
        XCTAssertEqual(model.host?.name, "Studio")
        model.disconnect()
        await model.findDevices()
        XCTAssertEqual(model.stage, .devices)
        guard let desktop = model.shareable.first else { return XCTFail("Missing desktop") }
        await model.connect(desktop)
        XCTAssertEqual(model.threads.count, 2)
        XCTAssertNil(model.warning)
    }

    func testMultipleDesktopsRequireAChoiceAndInvalidAdvertisementsAreHidden() async throws {
        let desktop = PreviewDesktop()
        let other = CompanionHostKey(deviceID: "other")
        await desktop.addDevice(MobileDevice(id: "other", name: "Laptop", online: true,
                                             chat_available: true, chat_public_key: other.publicKey))
        for (online, available, key) in [(false, true, other.publicKey), (true, false, other.publicKey),
                                         (true, true, ""), (true, true, String(repeating: "A", count: 87))] {
            await desktop.addDevice(MobileDevice(id: "hidden", name: "Hidden", online: online,
                                                 chat_available: available, chat_public_key: key))
        }
        let model = ChatModel(transport: desktop, storage: PreviewStorage())
        await model.start()
        await model.login("studio", password: "example")
        XCTAssertEqual(model.stage, .devices)
        XCTAssertEqual(model.shareable.map(\.id), ["desktop", "other"])
        await model.connect(try XCTUnwrap(model.shareable.first))
        XCTAssertEqual(model.host?.name, "Studio")
        XCTAssertEqual(model.threads.count, 2)
    }

    func testReconnectAndStopSharing() async {
        let desktop = PreviewDesktop()
        let model = await setupModel(desktop)
        let oldKey = model.host?.chat_public_key
        await desktop.setSharing(false)
        await desktop.setSharing(true)
        await model.refresh()
        XCTAssertEqual(model.stage, .inbox)
        XCTAssertNotEqual(model.host?.chat_public_key, oldKey)
        XCTAssertEqual(model.threads.count, 2)
        await desktop.setSharing(false)
        await model.refresh()
        XCTAssertEqual(model.stage, .devices)
        XCTAssertTrue(model.threads.isEmpty)
        XCTAssertTrue(model.shareable.isEmpty)
        XCTAssertNil(model.host)
    }

    func testReadContinueAndIdempotentRetry() async {
        let peer = PreviewDesktop()
        let model = await setupModel(peer)
        await model.select(model.threads.first)
        XCTAssertEqual(model.current?.chat, false)
        let original = model.lines
        model.draft = "brief intro"
        await model.select(nil)
        XCTAssertTrue(model.draft.isEmpty)
        model.draft = "separate"
        await model.select(model.threads.first)
        XCTAssertEqual(model.draft, "brief intro")
        await peer.dropReply()
        await model.send()
        XCTAssertEqual(model.draft, "brief intro")
        XCTAssertTrue(model.retry)
        XCTAssertNotNil(model.warning)
        await model.send()
        let attempts = await peer.repeatedIDs
        XCTAssertEqual(attempts.count, 2)
        XCTAssertEqual(Set(attempts).count, 1)
        XCTAssertEqual(model.lines.filter { $0.text == "brief intro" }.count, 1)
        XCTAssertEqual(model.current?.chat, true)
        XCTAssertEqual(model.draft, "")
        await model.select(model.threads.first { $0.id == "demo" })
        XCTAssertEqual(model.lines, original)
        await model.select(nil)
        XCTAssertEqual(model.draft, "separate")
        model.disconnect()
        XCTAssertTrue(model.draft.isEmpty)
        XCTAssertTrue(model.threads.isEmpty)
        XCTAssertNil(model.host)
    }

    func testRefreshKeepsEarlierMessagesAndListPosition() async {
        let peer = PreviewDesktop()
        await peer.useSmallPages()
        let model = await setupModel(peer)
        XCTAssertEqual(model.threads.count, 1)
        XCTAssertTrue(model.more)
        await model.refresh(moreThreads: true)
        XCTAssertFalse(model.more)
        await model.select(model.threads.last)
        await model.earlier()
        XCTAssertEqual(model.lines.first?.text, "Earlier")
        model.draft = "Keep this draft"
        await model.refresh()
        XCTAssertEqual(model.lines.first?.text, "Earlier")
        XCTAssertNil(model.before)
        XCTAssertEqual(model.threads.count, 2)
        XCTAssertFalse(model.more)
        XCTAssertEqual(model.draft, "Keep this draft")
    }

    func testDesktopUpdatesCanShiftPageBoundaries() async {
        let peer = PreviewDesktop()
        await peer.useSmallPages()
        let model = await setupModel(peer)
        await model.refresh(moreThreads: true)
        await model.select(model.threads.last)
        await model.earlier()
        model.draft = "keep during a desktop edit"
        await peer.openDesktopConversation()
        await model.refresh()
        XCTAssertEqual(model.threads.map(\.id), ["new", "demo", "notes"])
        XCTAssertFalse(model.more)
        XCTAssertEqual(model.current?.id, "notes")
        await peer.removeFirstConversation()
        await model.refresh()
        XCTAssertEqual(model.threads.map(\.id), ["demo", "notes"])
        XCTAssertEqual(model.lines.first?.text, "Earlier")
        XCTAssertEqual(model.draft, "keep during a desktop edit")
        XCTAssertFalse(model.more)
    }

    func testPaginationAndLengthLimit() async {
        let model = await setupModel()
        await model.select(model.threads.last)
        XCTAssertNotNil(model.before)
        await model.earlier()
        XCTAssertNil(model.before)
        XCTAssertEqual(model.lines.count, 3)
        XCTAssertEqual(model.lines.first?.text, "Earlier")
        XCTAssertTrue(model.lines[1].text.hasPrefix("Part 1 · "))
        model.draft = String(repeating: "家", count: 5600)
        await model.send()
        XCTAssertNotNil(model.warning)
        XCTAssertFalse(model.sending)
        XCTAssertFalse(model.retry)
        XCTAssertEqual(model.draft.count, 5600)
    }

    func testStaleReadAndExpirationClearPrivateState() async throws {
        let peer = PreviewDesktop(), cache = PreviewStorage()
        let model = await setupModel(peer, cache)
        XCTAssertNotNil(try cache.read())
        await peer.slowRead()
        let obsolete = Task { await model.select(model.threads.first) }
        try await Task.sleep(for: .milliseconds(20))
        await model.select(nil)
        await obsolete.value
        XCTAssertNil(model.current)
        XCTAssertTrue(model.lines.isEmpty)
        model.draft = "private draft"
        await peer.expire()
        await model.refresh()
        XCTAssertNil(try cache.read())
        XCTAssertEqual(model.stage, .login)
        XCTAssertNil(model.account)
        XCTAssertTrue(model.draft.isEmpty)
        XCTAssertTrue(model.threads.isEmpty)
    }

    func testSessionRestoresAndReopensDesktopWithoutDrafts() async throws {
        let peer = PreviewDesktop(), cache = PreviewStorage()
        let previous = await setupModel(peer, cache)
        previous.draft = "unsent"
        let model = ChatModel(transport: peer, storage: cache)
        await model.start()
        XCTAssertEqual(model.stage, .inbox)
        XCTAssertTrue(model.draft.isEmpty)
        XCTAssertEqual(model.host?.name, "Studio")
        await model.logout()
        let loggedOut = await peer.didLogout
        XCTAssertTrue(loggedOut)
        XCTAssertNil(try cache.read())
    }

    func testJoinExistingAgentTask() async {
        let desktop = PreviewDesktop()
        let q = CompanionQuestion(qid:"q0",question:"Where?",choices:["Here","There"],multi_select:false)
        await desktop.present(CompanionInteraction(kind:"question",id:"q",questions:[q]))
        let model = await setupModel(desktop)
        await model.select(model.threads.first)
        XCTAssertTrue(model.agentMode)
        XCTAssertEqual(model.interaction?.questions,[q])
        await model.respond("answer",id:"q",answers:["q0":"Here"])
        XCTAssertNil(model.interaction)
        await desktop.present(CompanionInteraction(kind:"approval",id:"a",command:"pwd"))
        await model.refresh()
        XCTAssertEqual(model.interaction?.command,"pwd")
        await model.respond("deny",id:"q")
        XCTAssertEqual(model.interaction?.id,"a")
        await model.respond("deny",id:"a")
        XCTAssertNil(model.interaction)
    }

    func testGeometryForWindowsAndLargeText() {
        XCTAssertTrue(Inbox.showsBoth(width: 820, height: 1180, compact: false, accessibility: false))
        XCTAssertTrue(Inbox.showsBoth(width: 1180, height: 380, compact: false, accessibility: false))
        XCTAssertFalse(Inbox.showsBoth(width: 820, height: 1180, compact: false, accessibility: true))
        XCTAssertFalse(Inbox.showsBoth(width: 393, height: 852, compact: true, accessibility: false))
        XCTAssertFalse(Inbox.showsBoth(width: 932, height: 430, compact: true, accessibility: false))
        XCTAssertFalse(Inbox.showsBoth(width: 580, height: 885, compact: false, accessibility: false))
    }

    func testIdenticalNamesKeepDraftsReceiptsAndLateRepliesSeparate() async throws {
        let a = PreviewDesktop(), b = PreviewDesktop()
        await a.addPeer(b)
        await a.addDevice(MobileDevice(id: "off", name: "Studio", online: false, chat_available: false,
                                       chat_public_key: nil, platform: "Linux", last_seen_ms: 1000))
        let model = ChatModel(transport: a, storage: PreviewStorage())
        await model.start()
        await model.login("studio", password: "example")
        let computers = model.devices
        XCTAssertEqual(computers.count, 3)
        XCTAssertNotEqual(model.deviceLabel(computers[0]), model.deviceLabel(computers[1]))
        await model.connect(computers[2])
        XCTAssertNil(model.host)
        await model.connect(computers[0])
        await model.select(nil)
        model.draft = "A only"
        await a.dropReply()
        await model.send()
        XCTAssertTrue(model.retry)
        await a.slowRead()
        let pending = Task { await model.select(model.threads.first) }
        try await Task.sleep(for: .milliseconds(15))
        model.switchTab(.devices)
        await model.connect(computers[1])
        await model.select(nil)
        XCTAssertEqual(model.draft, "")
        XCTAssertFalse(model.retry)
        model.draft = "B only"
        await pending.value
        XCTAssertTrue(model.lines.isEmpty)
        XCTAssertEqual(model.host?.id, "other")
        await model.send()
        let bHistory = await b.history
        XCTAssertEqual(bHistory.filter { $0.text == "B only" }.count, 1)
        XCTAssertFalse(bHistory.contains { $0.text == "A only" })
        model.switchTab(.devices)
        await model.connect(computers[0])
        await model.select(nil)
        XCTAssertEqual(model.draft, "A only")
        XCTAssertTrue(model.retry)
        await model.send()
        let ids = await a.repeatedIDs
        XCTAssertEqual(ids.count, 2)
        XCTAssertEqual(Set(ids).count, 1)
    }

    func testDirectoryRenameAndRemovalDoNotRetargetChat() async throws {
        let a = PreviewDesktop(), b = PreviewDesktop()
        await a.addPeer(b)
        let model = ChatModel(transport: a, storage: PreviewStorage())
        await model.start()
        await model.login("studio", password: "example")
        let device = try XCTUnwrap(model.devices.last)
        await model.connect(device)
        model.draft = "private"
        model.switchTab(.devices)
        await model.manage(device, newName: "Renamed")
        XCTAssertEqual(model.host?.id, "other")
        XCTAssertEqual(model.host?.name, "Renamed")
        await model.manage(try XCTUnwrap(model.host), newName: nil)
        XCTAssertNil(model.host)
        XCTAssertEqual(model.devices.map(\.id), ["desktop"])
        await model.connect(device)
        XCTAssertNil(model.host)
        XCTAssertTrue(model.draft.isEmpty)
    }

    func testSettingsReadAfterLostReplyConflictAndRevokedCapability() async throws {
        let a = PreviewDesktop(), b = PreviewDesktop()
        await a.addPeer(b)
        let config = CompanionSettings(revision: "1", values: ["autoMode":"false"], models: [:], editable: ["autoMode"])
        await a.configure(config)
        await b.configure(config)
        let model = ChatModel(transport: a, storage: PreviewStorage())
        await model.start()
        await model.login("studio", password: "example")
        let device = try XCTUnwrap(model.devices.first)
        let original = try await model.loadSettings(on: device)
        await a.dropSettingsReceipt()
        let updated = try await model.saveSettings(on: device, current: original, changes: ["autoMode":"true"])
        XCTAssertEqual(updated.values["autoMode"], "true")
        XCTAssertEqual(updated.revision, "updated")
        let other = try await model.loadSettings(on: model.devices[1])
        XCTAssertEqual(other.values["autoMode"], "false")
        do {
            _ = try await model.saveSettings(on: device, current: original, changes: ["autoMode":"false"])
            XCTFail("stale settings should fail")
        } catch { XCTAssertEqual(error as? ServiceIssue, ServiceIssue("conflict")) }
        do {
            _ = try await model.saveSettings(on: device, current: updated, changes: ["secret":"hidden"])
            XCTFail("unsupported setting should fail")
        } catch { XCTAssertEqual(error as? ServiceIssue, ServiceIssue("forbidden")) }
        let writes = await a.writes
        XCTAssertEqual(writes, 1)
        await model.manage(device, newName: nil)
        do {
            _ = try await model.loadSettings(on: device)
            XCTFail("removed device should fail")
        } catch { XCTAssertEqual(error as? ServiceIssue, ServiceIssue("offline")) }
    }

    private func alert(_ seq: Int64 = 1, holder: String = "other") -> MobileNotice {
        MobileNotice(notice_id: "id", issue_id: "issue", origin_device_id: "desktop", origin_name: "Studio",
                     device_code: "DESK", executor_device_id: holder, logical_session_id: "logical", epoch: 2,
                     status: "open", seq: seq, created_at_ms: 1, updated_at_ms: seq, read_at_ms: 0, online: !holder.isEmpty)
    }

    func testNotificationOpensCurrentOwnerAndNeverCopiesThread() async throws {
        let a = PreviewDesktop(), b = PreviewDesktop()
        await a.addPeer(b)
        await a.setNotices([alert()])
        let model = ChatModel(transport: a, storage: PreviewStorage())
        await model.receiveNotice("id")
        await model.start()
        await model.login("studio", password: "example")
        XCTAssertEqual(model.stage, .inbox)
        XCTAssertEqual(model.host?.id, "other")
        XCTAssertEqual(model.current?.id, "demo")
        XCTAssertTrue(model.isNotice)
        XCTAssertFalse(model.lines.isEmpty)
        model.draft = "never make a copy"
        XCTAssertFalse(model.canSend)
        await model.send()
        let attempts = await b.repeatedIDs
        XCTAssertTrue(attempts.isEmpty)
        await b.setAgentAccess(true)
        await model.refresh()
        XCTAssertTrue(model.agentMode)
        await b.setAgentAccess(false)
        await model.refresh()
        XCTAssertFalse(model.canSend)
        await model.receiveNotice("id")
        XCTAssertEqual(model.current?.id, "demo")
        await model.refreshNotices()
        XCTAssertEqual(model.notices.first?.unread, false)
        await a.setNotices([alert(2, holder: "")])
        await model.receiveNotice("id")
        XCTAssertEqual(model.stage, .alerts)
        XCTAssertNotNil(model.warning)
        await a.setNotices([])
        await model.receiveNotice("id")
        XCTAssertTrue(model.notices.isEmpty)
        XCTAssertFalse(model.canSend)
    }

    func testAlertMergeAndInstallationUpdate() async throws {
        let desktop = PreviewDesktop()
        let model = await setupModel(desktop)
        await desktop.setNotices([alert(3), alert(1), alert(2)])
        await model.refreshNotices()
        XCTAssertEqual(model.notices.map(\.seq), [3])
        var preferences = PushPreferences()
        preferences.enabled = true
        preferences.muted = ["B"]
        preferences.criticalOnly = true
        preferences.aliases = ["A":"Test"]
        preferences.quietHours = true
        let id = UUID().uuidString
        for token in ["one", "two"] {
            let registration = PushRegistration(token: token, environment: "sandbox", preferences: preferences)
            try await model.updatePush(id, registration: registration)
            let received = await desktop.pushRegistration
            XCTAssertEqual(received?.token, token)
            XCTAssertEqual(received?.muted_device_ids, ["B"])
            XCTAssertEqual(received?.aliases["A"], "Test")
            XCTAssertEqual(received?.quiet_start, 22 * 60)
        }
        try await model.updatePush(id, registration: nil)
        let removed = await desktop.pushRegistration
        XCTAssertNil(removed)
    }
    func testSnoozeIgnoreAndSignOutClearPersonalData() async throws {
        let peer = PreviewDesktop()
        var event = alert(1, holder: "desktop")
        event.ignored = false
        event.snoozed_until_ms = 0
        await peer.setNotices([event])
        let model = await setupModel(peer)
        await model.refreshNotices()
        await model.markRead(event, action: .snooze)
        let snoozed = try XCTUnwrap(model.notices.first)
        XCTAssertGreaterThan(snoozed.snoozed_until_ms ?? 0, Int64(Date().timeIntervalSince1970 * 1000))
        XCTAssertFalse(snoozed.unread)
        await model.markRead(snoozed, action: .ignore)
        XCTAssertEqual(model.notices.first?.ignored, true)
        XCTAssertEqual(model.notices.first?.status, "open")
        try await model.updatePush(UUID().uuidString, registration: PushRegistration(token: "fixture",
            environment: "sandbox", preferences: PushPreferences()))
        await model.logout()
        let registration = await peer.pushRegistration
        XCTAssertNil(registration)
        XCTAssertTrue(model.notices.isEmpty)
        XCTAssertNil(model.host)
        XCTAssertTrue(model.devices.isEmpty)
        XCTAssertEqual(model.stage, .login)
    }

    func testSettingsUnsupportedAndStaleAfterSwitch() async throws {
        let peer = PreviewDesktop()
        let model = await setupModel(peer)
        let device = try XCTUnwrap(model.host)
        do {
            _ = try await model.loadSettings(on: device)
            XCTFail("Chat access alone must not grant settings")
        } catch { XCTAssertEqual(error as? ServiceIssue, ServiceIssue("unsupported")) }
        await peer.configure(CompanionSettings(revision: "1", values: ["notifications":"true"], models: [:],
                                               editable: ["notifications"]))
        var displayUpdate = device
        displayUpdate.last_seen_ms = 1234
        let canRead = try await model.settingsAvailable(on: displayUpdate)
        XCTAssertTrue(canRead)
        let old = try await model.loadSettings(on: displayUpdate)
        await peer.setSharing(false)
        await model.refresh()
        do {
            _ = try await model.saveSettings(on: device, current: old, changes: ["notifications":"false"])
            XCTFail("Cannot save after sharing is off")
        } catch { XCTAssertEqual(error as? ServiceIssue, ServiceIssue("forbidden")) }
        let writes = await peer.writes
        XCTAssertEqual(writes, 0)
    }
}
