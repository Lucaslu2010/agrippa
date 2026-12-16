import AppKit
import Foundation
import WebKit

@MainActor final class ProjectBrowsers {
    typealias Response = ([String:Any]) -> Void
    private weak var host: NSView?
    private let script: String
    private var pages = [String:ProjectPage]()

    init(host: NSView, resources: URL? = Bundle.main.resourceURL) {
        self.host = host
        let url = resources?.appendingPathComponent("GuardianUI/inspect-page.js")
        script = url.flatMap { try? String(contentsOf:$0,encoding:.utf8) } ?? ""
    }

    static func address(_ value: String?) -> URL? {
        guard let value, value.utf8.count <= 4096, !value.contains("\\"),
              !value.unicodeScalars.contains(where:{ $0.value <= 32 || $0.value == 127 }),
              let url = URL(string:value), let scheme = url.scheme?.lowercased(),
              ["http","https"].contains(scheme), let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil else { return nil }
        return url
    }

    static func rect(_ fields: [String:Double], size: CGSize) -> CGRect? {
        guard let x = fields["x"]?.rounded(), let y = fields["y"]?.rounded(),
              let w = fields["width"]?.rounded(), let h = fields["height"]?.rounded(),
              x >= 0, y >= 44, w >= 100, h >= 50, x+w <= size.width+1, y+h <= size.height+1 else { return nil }
        return CGRect(x:x,y:size.height-h-y,width:w,height:h)
    }

    func request(_ input: [String:Any], owner: String, session: String, reply: @escaping Response) {
        guard let host, let op = input["op"] as? String else { reply(["error":"unavailable"]);return }
        if op == "open" {
            guard let url = Self.address(input["url"] as? String) else { reply(["error":"invalid"]);return }
            guard pages.count < 8 else { reply(["error":"limit"]);return }
            let page = ProjectPage(host:host,owner:owner,session:session,url:url,script:script)
            pages[page.id] = page
            reply(page.status())
            return
        }
        guard let id = input["id"] as? String, let page = pages[id],
              page.owner == owner, page.session == session else { reply(["error":"changed"]);return }
        if op == "close" {
            pages.removeValue(forKey:id)?.close()
            reply(["id":id])
            return
        }
        if op == "show" {
            for other in pages.values where other !== page { other.hide() }
        }
        page.perform(op,input:input,reply:reply)
    }

    func prune(owner: String, sessions: Set<String>, selected: String?) {
        for (id,page) in pages {
            if owner != page.owner || !sessions.contains(page.session) {
                pages.removeValue(forKey:id)?.close()
            } else if selected != page.session { page.hide() }
        }
    }

    func closeAll() {
        for page in pages.values { page.close() }
        pages.removeAll()
    }
}

@MainActor private final class ProjectPage: NSObject, WKNavigationDelegate, WKUIDelegate {
    typealias Response = ProjectBrowsers.Response
    let id = UUID().uuidString
    let owner: String
    let session: String
    private let view: WKWebView
    private let script: String
    private let world = WKContentWorld.world(name:"dev.agrippa.preview")
    private var address: URL
    private var source: URL?
    private var record: [String:Any]?
    private var problem = ""
    private var blocked = ""
    private var version = 0
    private var marking = false
    private var closed = false

    init(host: NSView, owner: String, session: String, url: URL, script: String) {
        self.owner = owner
        self.session = session
        self.address = url
        self.script = script
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController = WKUserContentController()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.preferences.isElementFullscreenEnabled = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        view = WKWebView(frame:.zero,configuration:config)
        super.init()
        view.navigationDelegate = self
        view.uiDelegate = self
        view.isHidden = true
        host.addSubview(view)
        load(url)
    }

    private func load(_ url: URL) {
        address = url
        problem = ""
        blocked = ""
        view.load(URLRequest(url:url))
    }

    func status() -> [String:Any] {
        ["id":id,"url":address.absoluteString,"version":version,"loading":view.isLoading,
         "back":view.canGoBack,"forward":view.canGoForward,"problem":problem,"blocked":blocked]
    }

    func hide() {
        view.isHidden = true
        if marking {
            marking = false
            inspect("cancel") { _ in }
        }
    }

    func close() {
        closed = true
        view.stopLoading()
        view.uiDelegate = nil
        view.navigationDelegate = nil
        view.removeFromSuperview()
    }

    private func inspect(_ op: String, completion: @escaping Response) {
        guard !script.isEmpty else { completion(["error":"unavailable"]);return }
        var arguments: [String:Any] = ["op":op,"original":NSNull()]
        if op == "check" { arguments["original"] = record }
        let originalVersion = version
        view.callAsyncJavaScript("return " + script + "(op, original)", arguments:arguments, in:nil, in:world) { result in
            guard !self.closed, originalVersion == self.version else { completion(["cancelled":true]);return }
            if case .success(let result) = result, let fields = result as? [String:Any] { completion(fields) }
            else { completion(["error":"unavailable"]) }
        }
    }

    func perform(_ op: String, input: [String:Any], reply: @escaping Response) {
        switch op {
        case "show":
            guard let parent = view.superview, let bounds = input["bounds"] as? [String:Double],
                  let rect = ProjectBrowsers.rect(bounds,size:parent.bounds.size) else {
                hide()
                reply(["error":"invalid"])
                return
            }
            view.frame = rect
            view.isHidden = false
        case "hide": hide()
        case "navigate":
            guard let url = ProjectBrowsers.address(input["url"] as? String) else { reply(["error":"invalid"]);return }
            load(url)
        case "back": view.goBack()
        case "forward": view.goForward()
        case "reload":
            if problem.isEmpty { view.reload() }
            else { load(address) }
        case "external": NSWorkspace.shared.open(address)
        case "dismiss": blocked = ""
        case "start":
            guard problem.isEmpty, !view.isLoading else { reply(["error":"busy"]);return }
            inspect("start") { [self] data in
                if data["error"] != nil { reply(data);return }
                marking = data["active"] as? Bool == true
                var result = status()
                result["marking"] = marking
                reply(result)
            }
            return
        case "cancel":
            marking = false
            inspect("cancel") { [self] _ in
                var result = status()
                result["marking"] = false
                reply(result)
            }
            return
        case "check":
            guard record != nil, address == source, !view.isLoading, problem.isEmpty else {
                reply(["id":id,"valid":false]);return
            }
            inspect("check") { [self] data in
                var result = data
                result["id"] = id
                reply(result)
            }
            return
        case "state":
            if !view.isLoading && problem.isEmpty, let url = ProjectBrowsers.address(view.url?.absoluteString) {
                address = url
            }
            guard marking else {
                var result = status()
                result["marking"] = false
                reply(result)
                return
            }
            inspect("poll") { [self] data in
                marking = data["active"] as? Bool == true
                if let selected = data["record"] as? [String:Any] {
                    record = selected
                    source = address
                }
                var result = status()
                result["marking"] = marking
                result["selection"] = data["record"]
                result["markError"] = data["error"]
                reply(result)
            }
            return
        default: reply(["error":"invalid"]);return
        }
        reply(status())
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame != nil else { blocked = "popup";decisionHandler(.cancel);return }
        guard !action.shouldPerformDownload, let target = ProjectBrowsers.address(action.request.url?.absoluteString)
        else { blocked = "link";decisionHandler(.cancel);return }
        if action.targetFrame?.isMainFrame == true { address = target }
        decisionHandler(.allow)
    }
    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField:"Content-Disposition")
        guard response.canShowMIMEType, disposition?.lowercased().hasPrefix("attachment") != true,
              ProjectBrowsers.address(response.response.url?.absoluteString) != nil else {
            blocked = "link"
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        version += 1
        problem = ""
        blocked = ""
        marking = false
    }
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if let url = ProjectBrowsers.address(view.url?.absoluteString) { address = url }
    }
    private func failed(_ error: Error) {
        let code = (error as NSError).code
        if code == NSURLErrorCancelled || !blocked.isEmpty { return }
        marking = false
        problem = code == NSURLErrorCannotConnectToHost ? "connect" : "load"
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { problem = "load";marking = false }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) { completionHandler(nil) }
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
}
