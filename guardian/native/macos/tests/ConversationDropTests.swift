import AppKit
import WebKit

// Feed a private drag pasteboard to the real WebKit drag destination. This never
// changes the general clipboard, synthesizes mouse input or starts an account.
@MainActor
private final class FileDrag: NSObject, @preconcurrency NSDraggingInfo {
    let draggingPasteboard = NSPasteboard.withUniqueName()
    let draggingDestinationWindow: NSWindow?
    let draggingLocation: NSPoint
    let draggingSequenceNumber: Int
    let draggingSourceOperationMask: NSDragOperation = .copy
    var draggedImageLocation: NSPoint { draggingLocation }
    var draggedImage: NSImage? { nil }
    var draggingSource: Any? { nil }
    var draggingFormation: NSDraggingFormation = .none
    var animatesToDestination = false
    var numberOfValidItemsForDrop = 0
    var springLoadingHighlight: NSSpringLoadingHighlight = .none

    init(view: NSView, point: NSPoint, urls: [URL], sequence: Int) {
        draggingDestinationWindow = view.window
        draggingLocation = view.convert(point, to: nil)
        draggingSequenceNumber = sequence
        super.init()
        draggingPasteboard.clearContents()
        precondition(draggingPasteboard.writeObjects(urls as [NSURL]))
    }

    func slideDraggedImage(to screenPoint: NSPoint) {}
    override func namesOfPromisedFilesDropped(atDestination dropDestination: URL) -> [String]? { nil }
    func resetSpringLoading() {}
    func enumerateDraggingItems(options: NSDraggingItemEnumerationOptions, for view: NSView?,
                                classes: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any],
                                using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {
        var stop: ObjCBool = false
        for (index, item) in (draggingPasteboard.pasteboardItems ?? []).enumerated() {
            block(NSDraggingItem(pasteboardWriter: item), index, &stop)
            if stop.boolValue { break }
        }
    }
}

@main @MainActor
final class ConversationDropTests: NSObject, WKScriptMessageHandlerWithReply {
    private let files = PastedFiles()
    private var received = 0

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.name == "droppedFiles", let view = message.webView as? ConversationWebView else {
            preconditionFailure("A drop unexpectedly invoked \(message.name)")
        }
        received += 1
        files.read(view.takeDrop()) { result in
            guard case .success(let rows) = result else { preconditionFailure("Could not preview dropped files") }
            replyHandler(rows, nil)
        }
        guard case .failure = view.takeDrop() else { preconditionFailure("The same drag was reusable") }
    }

    private static func drop(_ urls: [URL], on selector: String, into view: ConversationWebView,
                             sequence: Int, expectedCount: Int) async throws {
        let center = try await view.evaluateJavaScript("""
            (() => { const r = document.querySelector('\(selector)').getBoundingClientRect();
                     return [r.left + r.width / 2, r.top + r.height / 2]; })()
            """) as! [Double]
        let drag = FileDrag(view: view, point: NSPoint(x: center[0], y: center[1]), urls: urls, sequence: sequence)
        defer { drag.draggingPasteboard.releaseGlobally() }
        _ = view.draggingEntered(drag)
        for _ in 0..<100 {
            try await Task.sleep(nanoseconds: 30_000_000)
            let operation = view.draggingUpdated(drag)
            if operation.contains(.copy),
               try await view.evaluateJavaScript("!!document.querySelector('.chat[data-file-drop]')") as? Bool == true {
                break
            }
        }
        precondition(view.prepareForDragOperation(drag))
        precondition(view.performDragOperation(drag))
        view.concludeDragOperation(drag)
        for _ in 0..<100 {
            try await Task.sleep(nanoseconds: 30_000_000)
            if try await view.evaluateJavaScript("document.querySelectorAll('.composer-file').length") as? Int == expectedCount {
                return
            }
        }
        preconditionFailure("Missing file cards after a native drop on \(selector)")
    }

    static func main() async throws {
        _ = NSApplication.shared
        let test = ConversationDropTests()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        for key in ["guardian", "droppedFiles", "pastedFiles"] {
            config.userContentController.addScriptMessageHandler(test, contentWorld: .page, name: key)
        }
        let rect = NSRect(x: 0, y: 0, width: 1040, height: 680)
        let window = NSWindow(contentRect: rect, styleMask: [.titled], backing: .buffered, defer: false)
        let view = ConversationWebView(frame: rect, configuration: config)
        window.contentView = view
        let ui = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
        view.loadFileURL(ui, allowingReadAccessTo: ui.deletingLastPathComponent())
        for _ in 0..<150 {
            if !view.isLoading && view.url != nil { break }
            try await Task.sleep(nanoseconds: 40_000_000)
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root); test.files.clear() }
        let names = ["损坏的图片 #1.png", "资料 👩‍💻.unknown", "README"]
        let urls = names.map { root.appendingPathComponent($0) }
        for url in urls { try Data("sample".utf8).write(to: url) }
        _ = try await view.evaluateJavaScript("""
            window.guardian.receive({
              sessions:[{id:'qa',title:'Test',messages:[{id:'a',role:'assistant',text:'Drop here',completion:'complete'}]}],
              selectedSessionID:'qa',openSessionIDs:['qa'],providers:[],modelHierarchy:['p/m'],sideTasks:[],
              preferences:{language:'Chinese'},pendingApprovals:[],conversationIntents:[],runtimeStatuses:{},hatchReceipts:[]
            },{mode:'localOnly',runtimeOwner:'QA'});
            document.getElementById('prompt').value = 'original draft';
            """)
        try await drop(Array(urls.prefix(2)), on: ".thread .message", into: view, sequence: 1, expectedCount: 2)
        try await drop([urls[2]], on: "#prompt", into: view, sequence: 2, expectedCount: 3)
        let result = try await view.evaluateJavaScript("""
            ({names:Array.from(document.querySelectorAll('.composer-file .name'), e=>e.textContent),
              text:document.getElementById('prompt').value, icons:document.querySelectorAll('.composer-file svg').length,
              highlighted:!!document.querySelector('[data-file-drop]')})
            """) as! [String: Any]
        precondition(test.received == 2 && result["names"] as? [String] == names)
        precondition(result["text"] as? String == "original draft" && result["icons"] as? Int == 3)
        precondition(result["highlighted"] as? Bool == false)
        print("PASS macOS native drops on messages and input, intact draft and three fallback icons")
    }
}
