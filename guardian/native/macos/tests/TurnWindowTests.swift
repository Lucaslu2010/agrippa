import AppKit
import Foundation
import WebKit

#if GUARDIAN_UI_ACCEPTANCE
@main @MainActor final class TurnWindowTests {
    struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ text: String) { description = text }
    }

    private let gateway = AgrippaGateway()
    private let home: URL
    private let evidence: URL
    private let endpoint: String
    private var page: WKWebView!
    private var saved: DesktopStore?
    private var actions = [String]()

    init() throws {
        let args = CommandLine.arguments
        guard args.count == 4, let url = URL(string: args[1]), url.scheme == "http", url.host == "127.0.0.1",
              url.port != nil, url.path == "/v1" else { throw Failure("Requires local model, test home and output") }
        home = URL(fileURLWithPath: args[2]).resolvingSymlinksInPath()
        guard home.lastPathComponent.hasPrefix("agrippa-mac-turn-"),
              home.path == FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath().path,
              FileManager.default.fileExists(atPath: home.appendingPathComponent(".guardian/harness-local/config.yaml").path)
        else { throw Failure("An isolated test home is required") }
        endpoint = args[1]
        evidence = URL(fileURLWithPath: args[3])
    }

    static func main() throws {
        let test = try TurnWindowTests()
        let application = NSApplication.shared
        let delegate = test.delegate()
        application.delegate = delegate
        application.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { application.run() }
    }

    private func delegate() -> AppDelegate {
        let project = home.appendingPathComponent("摄影社")
        let session = Session(id: "main", title: "摄影社招新", pinned: true, archived: false, messages: [],
                              workspacePath: project.path, runtimeOwner: "local")
        let model = ProviderConfig(id: "studio", kind: "local", adapter: "openai_compatible", title: "Studio",
                                   endpoint: endpoint, paused: false, models: ["fixture-small"], lastRefresh: "test")
        var preferences = AppPreferences()
        preferences.language = "Chinese"
        preferences.appearance = "light"
        preferences.notifications = false
        let store = DesktopStore(sessions: [session], selectedSessionID: session.id, openSessionIDs: [session.id],
                                 sideTasks: [], selectedSideTaskID: nil, providers: [model],
                                 modelHierarchy: ["studio/fixture-small"], preferences: preferences)
        let vault = CredentialVault(directory: home.appendingPathComponent("unused-vault"),
                                    rootKeyRead: { _ in fatalError("Unexpected credential read") },
                                    rootKeyCreate: { _ in fatalError("Unexpected credential write") })
        let transport = AgrippaConnection(boundaries: .init(
            readCredential: { fatalError("Unexpected transport read") },
            saveCredential: { _ in fatalError("Unexpected transport write") },
            launch: { _, _ in fatalError("Unexpected transport launch") }, stop: {},
            selectedDevice: { _ in nil }, saveSelectedDevice: { _, _ in fatalError("Device selection") }), credentialVault: vault)
        let app = AppDelegate(store: store, gateway: gateway, agrippa: transport, credentialVault: vault,
                              persist: { self.saved = $0 }, modelCredential: { _ in nil },
                              modelNetwork: { _, _ in fatalError("Unexpected external model discovery") })
        app.acceptanceActionGate = { action in
            self.actions.append(action)
            return ["message.send", "clarify.answer", "conversation.revise", "session.select"].contains(action)
        }
        app.acceptanceDidLoad = {
            Task { await self.run() }
        }
        return app
    }

    private func waitFor(_ expression: String) async throws {
        for _ in 0..<650 {
            if try await page.evaluateJavaScript("!!(\(expression))") as? Bool == true { return }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw Failure("Timeout \(expression)")
    }

    private func click(_ selector: String) async throws {
        let item = "document.querySelector('\(selector)')"
        try await waitFor("\(item) && !\(item).disabled")
        _ = try await page.evaluateJavaScript("\(item).click()")
    }

    private func typeDraft(_ text: String, into selector: String = "#prompt") async throws {
        let value = String(decoding: try JSONEncoder().encode(text), as: UTF8.self)
        _ = try await page.evaluateJavaScript("""
        (() => {
          const field = document.querySelector('\(selector)');
          field.focus();
          field.value = \(value);
          field.dispatchEvent(new InputEvent('input',{bubbles:true}));
        })()
        """)
    }

    private func capture(_ name: String) async throws {
        try await Task.sleep(nanoseconds: 160_000_000)
        let image = try await page.takeSnapshot(configuration: nil)
        guard let tiff = image.tiffRepresentation,
              let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:])
        else { throw Failure("Snapshot unavailable") }
        try png.write(to: evidence.appendingPathComponent("Mac-\(name).png"))
    }

    private func revisions() async throws {
        func revise(_ name: String, result: String) async throws {
            try await click("[data-call=\"\(name)\"]")
            if name == "editPast" {
                try await typeDraft("换个说法，描述底部的按钮。", into: "#revision-prompt")
                try await capture("edit")
            }
            try await click("[data-call=\"commitRevision\"]")
            try await waitFor("document.querySelector('.thread')?.innerText.includes('\(result)') && !document.querySelector('.turn-progress.active')")
        }
        try await revise("editPast", result: "页脚有一枚报名按钮")
        try await revise("regeneratePast", result: "网页最下面有个报名入口")
        try await revise("resendPast", result: "再次确认，按钮在最下方")
        try await waitFor("document.querySelectorAll('.version-link').length === 3")
        try await capture("resend")
        try await revise("rewindPast", result: "已退回草稿")
        try await waitFor("document.querySelector('#prompt')?.value === '换个说法，描述底部的按钮。'")
        try await click(".versions summary")
        try await waitFor("document.querySelectorAll('.version-link').length === 4")
        guard let labels = try await page.evaluateJavaScript("Array.from(document.querySelectorAll('.tab-label'), e => e.textContent)") as? [String],
              labels == (1...4).map({ "V\($0) · 摄影社招新" })
        else { throw Failure("Tab titles need one consistent version label") }
        try await capture("versions")
        try await click(".version-link")
        try await waitFor("document.querySelector('#prompt')?.value === '请保留这条草稿。' && document.querySelector('.thread').innerText.includes('招新页已经写好')")
        guard saved?.sessions.count == 4, saved?.pendingApprovals.isEmpty == true,
              actions.filter({ $0 == "conversation.revise" }).count == 4,
              actions.filter({ $0 == "message.send" }).count == 1,
              actions.filter({ $0 == "clarify.answer" }).count == 1
        else { throw Failure("History or action counts changed \(actions)") }
        print("PASS native edit, regenerate, resend, unsent rewind, four versions and original draft")
    }

    private func run() async {
        let status: Int32
        do {
            guard let web = NSApp.windows.compactMap({ $0.contentView?.subviews.compactMap { $0 as? WKWebView }.first }).first
                else { throw Failure("Main view missing") }
            page = web
            try await waitFor("document.querySelector('#prompt')")
            try await typeDraft("给校摄影社做个招新页，先确定报名按钮的位置。")
            try await click("[data-call=\"sendMain\"]")
            try await waitFor("document.querySelector('.question-card')?.innerText.includes('报名按钮放在哪里')")
            try await typeDraft("请保留这条草稿。")
            try await click(".answer-choice:nth-child(2)")
            try await waitFor("document.querySelector('.answer-choice[aria-pressed=true]')?.innerText.includes('底部')")
            try await capture("question")
            try await click("[data-call=\"submitQuestion\"]")
            try await waitFor("document.querySelector('.answer-receipt')?.innerText.includes('底部') && document.querySelector('.turn-progress.active summary')")
            try await click(".turn-progress.active summary")
            try await waitFor("document.querySelector('.plan-list [aria-current=step]')?.innerText.includes('更新招新页')")
            try await capture("executing")
            print("EXECUTING")
            fflush(stdout)
            try await waitFor("document.querySelector('.thread')?.innerText.includes('招新页已经写好') && !document.querySelector('.turn-progress.active')")
            try await waitFor("document.querySelector('#prompt')?.value === '请保留这条草稿。'")
            try await capture("complete")
            guard actions.filter({ $0 == "message.send" }).count == 1,
                  actions.filter({ $0 == "clarify.answer" }).count == 1,
                  saved?.sessions.first?.messages.map(\.role) == ["user", "assistant"],
                  saved?.pendingApprovals.isEmpty == true
            else { throw Failure("Unexpected dispatch or conversation state \(actions)") }
            print("PASS native AppKit and WebKit, original question, visible answer, automatic execution, one user message and retained draft")
            try await revisions()
            status = 0
        } catch {
            print("FAIL \(error), actions \(actions)")
            if let page, let text = try? await page.evaluateJavaScript("document.body.innerText.slice(-400)") {
                print(text)
                try? await capture("turn-failure")
            }
            status = 1
        }
        gateway.stop()
        try? await Task.sleep(nanoseconds: 650_000_000)
        exit(status)
    }
}
#endif
