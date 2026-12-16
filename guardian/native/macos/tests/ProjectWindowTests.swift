import AppKit
import Foundation
import WebKit

@MainActor @main final class ProjectWindowTests: NSObject, NSApplicationDelegate, WKScriptMessageHandlerWithReply {
    struct Failure: Error, CustomStringConvertible { let description: String; init(_ text: String) { description=text } }
    private let arguments = CommandLine.arguments
    private var window: NSWindow!
    private var host: NSView!
    private var mainView: WKWebView!
    private var browsers: ProjectBrowsers!
    private var terminals: ProjectTerminals!
    private var root: URL!
    private var output: URL!
    private var project: URL!

    static func main() {
        let app = NSApplication.shared
        let delegate = ProjectWindowTests()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        root = URL(fileURLWithPath:arguments[1])
        output = URL(fileURLWithPath:arguments[2])
        project = URL(fileURLWithPath:arguments[3])
        window = NSWindow(contentRect:NSRect(x:0,y:0,width:1310,height:860),
                          styleMask:[.titled,.closable,.resizable],backing:.buffered,defer:false)
        window.title = "Agrippa · Project window test"
        host = NSView(frame:window.contentView!.bounds)
        window.contentView = host
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        for channel in ["terminal","browser"] {
            config.userContentController.addScriptMessageHandler(self,contentWorld:.page,name:channel)
        }
        mainView = WKWebView(frame:host.bounds,configuration:config)
        mainView.autoresizingMask = [.width,.height]
        host.addSubview(mainView)
        browsers = ProjectBrowsers(host:host,resources:root)
        terminals = ProjectTerminals(python:URL(fileURLWithPath:arguments[4]),helper:URL(fileURLWithPath:arguments[6]),
            environment:["HOME":project.path,"SHELL":"/bin/sh","PATH":"/bin:/usr/bin","LANG":"en_US.UTF-8"])
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
        mainView.loadFileURL(root.appendingPathComponent("GuardianUI.html"),allowingReadAccessTo:root)
        Task {
            do {
                try await exercise()
                browsers.closeAll();terminals.closeAll()
                print("PASS AppKit, WebKit, project preview, isolated annotation and interactive terminal")
                exit(0)
            } catch {
                print("FAIL \(error)")
                if let content = try? await mainView.evaluateJavaScript("document.body.innerText.slice(-420)") { print(content) }
                try? await shot("failure")
                browsers.closeAll();terminals.closeAll()
                exit(1)
            }
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.webView === mainView, message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true,
              let input = message.body as? [String:Any], input["sessionID"] as? String == "photo" else { replyHandler(nil,"unavailable");return }
        if message.name == "terminal" {
            var result = terminals.request(input,owner:"fixture",session:"photo",root:project.path)
            if result["host"] != nil { result["host"] = "Studio" }
            replyHandler(result,nil)
        } else {
            browsers.request(input,owner:"fixture",session:"photo") { replyHandler($0,nil) }
        }
    }
    private func waitFor(_ code: String, in page: WKWebView? = nil) async throws {
        for _ in 0..<120 {
            if let result = try? await (page ?? mainView).evaluateJavaScript("!!(\(code))") as? Bool, result { return }
            try await Task.sleep(nanoseconds:50_000_000)
        }
        throw Failure("Timeout \(code)")
    }
    private func run(_ code: String) async throws {
        _ = try await mainView.evaluateJavaScript("(()=>{\(code);return true})()")
    }
    private func click(_ handler: String) async throws {
        let node = "document.querySelector('[data-call=\"\(handler)\"]:not(:disabled)')"
        try await waitFor(node)
        try await run("\(node).click()")
    }
    private var guest: WKWebView? { host.subviews.compactMap { $0 as? WKWebView }.first { $0 !== mainView } }
    private func waitForVisibility(_ page: WKWebView, hidden: Bool) async throws {
        for _ in 0..<80 {
            if page.isHidden == hidden { return }
            try await Task.sleep(nanoseconds:40_000_000)
        }
        throw Failure("Menu obscured by WebKit or page not restored")
    }
    private func shot(_ label: String) async throws {
        try await Task.sleep(nanoseconds:240_000_000)
        func write(_ page: WKWebView, suffix: String) async throws {
            let image = try await page.takeSnapshot(configuration:nil)
            let rep = NSBitmapImageRep(data:image.tiffRepresentation!)!
            try rep.representation(using:.png,properties:[:])!.write(to:output.appendingPathComponent("WK-\(label)\(suffix).png"))
        }
        try await write(mainView,suffix:"")
        if let guest, !guest.isHidden {
            try await write(guest,suffix:"-page")
            guard let rect = try await mainView.evaluateJavaScript("document.querySelector('.browser-mount').getBoundingClientRect().toJSON()") as? [String:Double],
                  let expected = ProjectBrowsers.rect(rect,size:host.bounds.size), expected.equalTo(guest.frame) else {
                throw Failure("WebKit page position")
            }
            let placement: [String:Any] = ["rect":rect,"frame":["width":host.bounds.width,"height":host.bounds.height]]
            try JSONSerialization.data(withJSONObject:placement).write(to:output.appendingPathComponent("WK-\(label)-placement.json"))
        }
    }
    private func exercise() async throws {
        try await waitFor("window.guardian?.receive")
        let fixture: [String:Any] = [
          "sessions":[["id":"photo","title":"秋季招新页","workspacePath":project.path,"messages":[
            ["role":"user","text":"帮我给校摄影社做一个报名页。"],
            ["role":"assistant","text":"报名页已写好。[预览页面](\(arguments[5])/home?sample=1)","completion":"complete"]]]],
          "selectedSessionID":"photo","openSessionIDs":["photo"],"sideTasks":[],"preferences":["language":"Chinese","appearance":"light"],
          "providers":[["id":"demo","kind":"api","title":"Studio","models":["atlas"]]],"modelHierarchy":["demo/atlas"],
          "runtimeStatuses":[String:String](),"pendingApprovals":[],"pendingQuestions":[],"conversationIntents":[]]
        let json = String(decoding:try JSONSerialization.data(withJSONObject:fixture),as:UTF8.self)
        try await run("window.guardian.receive(\(json),{mode:'localOnly',runtimeOwner:'fixture',transition:{pending:false}})")
        try await click("openWebPreview")
        try await waitFor("document.querySelector('.browser-mount') && !bench().page.loading")
        guard let page = guest else { throw Failure("No preview") }
        try await waitFor("document.getElementById('join') && !window.guardian && !window.webkit?.messageHandlers?.browser", in:page)
        try await shot("preview")
        try await run("document.querySelector('.session-sync summary').click()")
        try await waitFor("document.querySelector('.session-sync').open")
        try await waitForVisibility(page, hidden:true)
        try await run("document.getElementById('prompt').click()")
        try await waitForVisibility(page, hidden:false)
        try await click("showQuick")
        try await waitForVisibility(page, hidden:true)
        try await click("closeDialog")
        try await waitForVisibility(page, hidden:false)
        try await click("browserNarrow")
        try await waitFor("innerWidth===390",in:page)
        try await click("annotatePage")
        try await waitFor("document.querySelector('.browser-picking')")
        let position = try await page.evaluateJavaScript("(()=>{const r=document.getElementById('join').getBoundingClientRect();return [r.x+24,r.y+17]})()") as! [Double]
        let location = NSPoint(x:page.frame.minX+position[0],y:page.frame.maxY-position[1])
        for kind in [NSEvent.EventType.leftMouseDown,.leftMouseUp] {
            let event = NSEvent.mouseEvent(with:kind, location:location,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,
                windowNumber:window.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)
            if let event { window.sendEvent(event) }
            try await Task.sleep(nanoseconds:60_000_000)
        }
        try await waitFor("document.getElementById('browser-comment')")
        try await run("const f=document.getElementById('browser-comment');f.value='按钮窄一点';f.dispatchEvent(new Event('input',{bubbles:true}))")
        try await shot("note")
        try await click("addBrowserNote")
        try await waitFor("document.getElementById('prompt').value.includes('立即报名') && !document.getElementById('prompt').value.includes('sample=')")
        try await shot("quoted")
        try await click("closePage")
        try await Task.sleep(nanoseconds:200_000_000)
        guard guest == nil else { throw Failure("Preview was not released") }
        try await run("switchBench('terminal')")
        try await waitFor("document.querySelector('.xterm-rows')?.textContent.includes('$')")
        try await run("bench().shell.term.input(\"printf 'ready-%s\\\\n' 终端\\r\",true)")
        try await waitFor("document.querySelector('.xterm-rows')?.textContent.includes('ready-终端')")
        try await shot("terminal")
        try await click("closeTerminal")
        try await click("confirmTerminalClose")
        try await waitFor("!document.querySelector('.terminal-island')")
    }
}
