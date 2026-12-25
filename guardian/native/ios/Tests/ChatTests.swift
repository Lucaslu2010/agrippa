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
}
