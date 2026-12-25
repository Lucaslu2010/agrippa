import SwiftUI
import UIKit
import WebKit

/// Only assistant messages with explicit math delimiters use this offline view.
/// User text stays verbatim and the copy action retains the original source.
struct MathMessage: View {
    let text: String
    @State private var height: CGFloat = 32
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    static func containsMath(_ text: String) -> Bool {
        text.range(of: #"\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([^\n]+?\\\)|(?<![\\$])\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\$)"#,
                   options: .regularExpression) != nil
    }

    var body: some View {
        MathWebView(text: text, height: $height,
                    fontSize: UIFont.preferredFont(forTextStyle: .body).pointSize)
            .frame(height: height)
            .id(dynamicTypeSize)
    }
}

private struct MathWebView: UIViewRepresentable {
    let text: String
    @Binding var height: CGFloat
    let fontSize: CGFloat

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "mathHeight")
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        if let page = Bundle.main.url(forResource: "math-mobile", withExtension: "html") {
            view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
        }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.render(view)
    }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "mathHeight")
        view.navigationDelegate = nil
        view.stopLoading()
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var parent: MathWebView
        private var ready = false
        private var renderedText: String?
        private var renderedSize: CGFloat?
        init(_ parent: MathWebView) { self.parent = parent }
        func render(_ view: WKWebView) {
            guard ready, renderedText != parent.text || renderedSize != parent.fontSize else { return }
            renderedText = parent.text
            renderedSize = parent.fontSize
            view.callAsyncJavaScript("window.renderMessage(source, fontSize)",
                arguments: ["source": parent.text, "fontSize": parent.fontSize],
                in: nil, in: .page, completionHandler: nil)
        }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            ready = true
            render(webView)
        }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            // Message content is inert. Only the bundled entry page may navigate.
            let page = Bundle.main.url(forResource: "math-mobile", withExtension: "html")
            decisionHandler(action.request.url == page ? .allow : .cancel)
        }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let number = message.body as? NSNumber else { return }
            let value = number.doubleValue
            guard value.isFinite, value > 0 else { return }
            let height = CGFloat(value.rounded(.up))
            if parent.height != height { parent.height = height }
        }
    }
}
