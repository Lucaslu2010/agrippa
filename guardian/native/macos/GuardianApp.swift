import AppKit
import Foundation
import WebKit
import UserNotifications

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, UNUserNotificationCenterDelegate {
    private let credentialVault: CredentialVault
    private var window: NSWindow!
    private var webView: WKWebView!
    private var bundledUIURL: URL?
    private var store = DesktopStore.defaultValue
    private var storeLoadingFailed = false
    private var codexSignInOperations: [String: UUID] = [:]
    private var codexDeviceSessions: [String: (deviceAuthID: String, userCode: String, interval: TimeInterval)] = [:]
    // Filled only after durable vault writes or successful silent reads. Never
    // prompt for system authorization on a send/refresh/background path.
    private var providerSecrets: [String: String] = [:]
    private var providerCredentialEpochs: [String: String] = [:]
    private let hermesGateway: HermesGateway
    private let agrippaConnection: AgrippaConnection
    private let companion = CompanionHost()
    private var pairingTimer: Timer?
    private let persistBoundary: ((DesktopStore) throws -> Void)?
    private let modelCredentialBoundary: ((String) -> String?)?
    private let modelNetworkBoundary: (URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void
    private var modelRefreshOperations: [String: UUID] = [:]
    private var modelRefreshState: [String: [String: String]] = [:]
    private var modelComparisonOperations: [String: UUID] = [:]
    private var modelComparisonState: [String: [String: Any]] = [:]
    private let codexVersionNetworkBoundary: (URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void
    private var codexVersionOperation: UUID?
    private var codexVersionWaiters: [(String?) -> Void] = []
    private var codexVersionState: [String: String] = [:]
    private let modePolicy = GuardianModePolicy()
    private let transportFence = GuardianCallbackFence()
    private var turnOperations: [String: UUID] = [:]
    private var transportWasOnline = false
    private var transportIdentity = ""
    private var actionErrors: [(String, String)] = []
    private lazy var conversations = ManagedConversationCoordinator(
        read: { [unowned self] in self.store },
        publish: { [unowned self] in self.store = $0 },
        persist: { [unowned self] in
            let ok = self.persistStore($0)
            if !ok { self.storeLoadingFailed = true }
            return ok
        }, owner: { [unowned self] in self.runtimeOwner },
        allowed: { [unowned self] action in self.mayStartTurn(action) },
        call: { [unowned self] method, params, completion in
            guard let environment = self.secretEnvironment(action: "conversation") else { completion(["error": "Credentials unavailable.", "not_dispatched": true]); return }
            let targets = Set(["conversation_id", "parent_conversation_id", "child_conversation_id"].compactMap { params[$0] as? String })
            let synchronized = self.store.sessions.contains { targets.contains($0.id) && $0.syncAccountID != nil }
            self.hermesGateway.conversationCall(method, params: params,
                configuration: HermesHarnessConfiguration.yaml(store: self.store), environment: environment,
                requiresConfiguration: synchronized, completion: completion)
        }, bind: { [unowned self] in self.hermesGateway.bind(localID: $0, runtimeID: $1) },
        busy: { [unowned self] in self.sessionHasWork($0) },
        stateChanged: { [unowned self] in self.pushState() },
        error: { [unowned self] in self.reportActionError(action: $0, message: $1) },
        turnStarted: { [unowned self] id in
            self.trackTurn(id); self.setRuntimeStatus(sessionID: id, phase: "thinking", detail: "Thinking")
            self.pushState()
        }, turnFinished: { [unowned self] id in
            self.hermesGateway.endManagedTurn(id)
            self.finishTurn(id); self.setRuntimeStatus(sessionID: id, phase: "ready", detail: "Operation ended; see saved result", active: false)
            self.saveStore(); self.pushState(); self.accountChanged()
        }, queueContext: { [unowned self] in
            guard self.activeModel() != nil, !self.storeLoadingFailed else { return nil }
            if self.store.preferences.connectionMode == .connected && !self.connectionReady { return nil }
            return self.runtimeOwner + "\n" + HermesHarnessConfiguration.yaml(store: self.store)
        })
    init(store: DesktopStore = .defaultValue, gateway: HermesGateway = HermesGateway(),
         agrippa: AgrippaConnection? = nil, credentialVault: CredentialVault = .shared,
         persist: ((DesktopStore) throws -> Void)? = nil,
         modelCredential: ((String) -> String?)? = nil,
         modelNetwork: @escaping (URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void = { request, completion in
             let configuration = URLSessionConfiguration.ephemeral
             configuration.urlCache = nil
             configuration.httpCookieStorage = nil
             configuration.urlCredentialStorage = nil
             configuration.timeoutIntervalForResource = 25
             let session = URLSession(configuration: configuration)
             session.dataTask(with: request) { data, response, error in
                 completion(data, response, error)
                 session.finishTasksAndInvalidate()
             }.resume()
         }, codexVersionNetwork: ((URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void)? = nil) {
        self.store = store; self.hermesGateway = gateway
        self.credentialVault = credentialVault
        self.agrippaConnection = agrippa ?? AgrippaConnection(credentialVault: credentialVault)
        self.persistBoundary = persist
        self.modelCredentialBoundary = modelCredential; self.modelNetworkBoundary = modelNetwork
        self.codexVersionNetworkBoundary = codexVersionNetwork ?? modelNetwork
        super.init()
    }
    private var guardianAccount: String?
    private var guardianDevice: String?
    private var recoveryPhase = ""
    private var syncMetadata: [String: Any] = ["sessions": [], "issues": [], "extensions": [:], "status": "offline"]
    private var notifiedTickets = Set<String>()
    private var syncTimer: Timer?

    #if GUARDIAN_UI_ACCEPTANCE
    // Compiled only into the separate synthetic acceptance target, never release.
    var acceptanceActionGate: ((String) -> Bool)?
    var acceptanceDidLoad: (() -> Void)?
    var acceptanceFocusObserverSource: String?
    var acceptanceFocusEvent: (([String: Any]) -> Void)?
    private var acceptanceEventMonitor: Any?
    private var acceptanceWindowObservers: [NSObjectProtocol] = []

    func acceptanceNativeFocusState() -> [String: Any] {
        let responder = window?.firstResponder
        let responderView = responder as? NSView
        return ["applicationActive": NSApp.isActive,
                "windowKey": window?.isKeyWindow ?? false,
                "windowMain": window?.isMainWindow ?? false,
                "windowVisible": window?.isVisible ?? false,
                "windowMiniaturized": window?.isMiniaturized ?? false,
                "windowOcclusionVisible": window?.occlusionState.contains(.visible) ?? false,
                "windowNumber": window?.windowNumber ?? -1,
                "backingScale": window?.backingScaleFactor ?? 0,
                "firstResponder": responder.map { NSStringFromClass(type(of: $0)) } ?? "none",
                "responderInWebView": responder === webView || (responderView?.isDescendant(of: webView) ?? false)]
    }

    func acceptanceFocusSnapshot(_ source: String, completion: @escaping ([String: Any]) -> Void) {
        let before = acceptanceNativeFocusState()
        webView.evaluateJavaScript(source) { [weak self] result, error in
            guard let self else { return }
            var record: [String: Any] = ["nativeBefore": before, "nativeAfter": self.acceptanceNativeFocusState()]
            if let text = result as? String, let data = text.data(using: .utf8),
               let dom = try? JSONSerialization.jsonObject(with: data) { record["dom"] = dom }
            if let error { record["error"] = error.localizedDescription }
            completion(record)
        }
    }

    private func acceptanceInstallFocusDiagnostics() {
        guard acceptanceFocusEvent != nil else { return }
        // App-local observation only: no global input capture, text, or event changes.
        acceptanceEventMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown]) { [weak self] event in
            if let self, event.window === self.window {
                self.acceptanceFocusEvent?(["source": "appkit-input", "type": String(describing: event.type),
                    "native": self.acceptanceNativeFocusState()])
            }
            return event
        }
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification,
                     NSWindow.didBecomeMainNotification, NSWindow.didResignMainNotification] {
            acceptanceWindowObservers.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] note in
                guard let self else { return }
                self.acceptanceFocusEvent?(["source": "appkit-window", "type": note.name.rawValue,
                    "native": self.acceptanceNativeFocusState()])
            })
        }
    }

    func acceptanceSnapshot(_ completion: @escaping (Any?, Error?) -> Void) {
        // Read-only smoke evidence, not user-interaction or computer-use proof.
        webView.evaluateJavaScript("JSON.stringify({title:document.title,prompt:!!document.getElementById('prompt'),sendDisabled:document.querySelector('button.send')?.disabled,guidance:document.querySelector('.composer-block')?.textContent,sessionCount:state.sessions.length})", completionHandler: completion)
    }
    #endif

    func applicationDidFinishLaunching(_ notification: Notification) {
        #if GUARDIAN_UI_ACCEPTANCE
        precondition(persistBoundary != nil && acceptanceActionGate != nil,
                     "Acceptance requires injected persistence and an action allowlist")
        #else
        guard loadStore() else {
            let alert = NSAlert()
            alert.messageText = localized("Cannot safely open desktop conversations", "无法安全打开本机对话")
            alert.informativeText = localized("The session file could not be read or migrated. It has not been replaced with an empty store. Check local storage or reopen it with a compatible Agrippa version.", "无法读取或迁移会话文件。原文件仍然保留。请检查本机存储，或使用兼容的 Agrippa 版本打开。")
            alert.addButton(withTitle: localized("Quit", "退出"))
            alert.runModal(); NSApp.terminate(nil); return
        }
        prepareSavedProviderCredentials()
        #endif
        configureHermesGateway()
        normalizeSelection()
        installMainMenu()
        let controller = WKUserContentController()
        controller.add(self, name: "guardian")
        let config = WKWebViewConfiguration()
        #if GUARDIAN_UI_ACCEPTANCE
        config.websiteDataStore = .nonPersistent()
        if let source = acceptanceFocusObserverSource, acceptanceFocusEvent != nil {
            controller.add(self, name: "guardianAcceptanceFocus")
            controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        #endif
        config.userContentController = controller
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        // WebKit defaults JavaScript confirm/prompt to cancellation without a
        // UI delegate. Session deletion and renaming use these dialogs.
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        #if GUARDIAN_UI_ACCEPTANCE
        window.title = "Agrippa Acceptance — SYNTHETIC / OFFLINE"
        #else
        window.title = "Agrippa"
        #endif
        window.minSize = NSSize(width: 720, height: 500)
        window.contentView = webView
        window.center()
        window.makeKeyAndOrderFront(nil)
        #if GUARDIAN_UI_ACCEPTANCE
        acceptanceInstallFocusDiagnostics()
        #endif
        guard let url = Bundle.main.url(forResource: "GuardianUI", withExtension: "html") else { return }
        bundledUIURL = url.standardizedFileURL
        webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        #if !GUARDIAN_UI_ACCEPTANCE
        UNUserNotificationCenter.current().delegate = self
        syncTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in self?.refreshGuardian(start: false) }
        startConnectionServices()
        #endif
    }

    func applicationWillTerminate(_ notification: Notification) {
        #if GUARDIAN_UI_ACCEPTANCE
        if let monitor = acceptanceEventMonitor { NSEvent.removeMonitor(monitor) }
        acceptanceWindowObservers.forEach { NotificationCenter.default.removeObserver($0) }
        #endif
        agrippaConnection.stop()
        hermesGateway.stop()
    }

    private func isBundledUIURL(_ url: URL?) -> Bool {
        guard let url, let bundled = bundledUIURL, url.isFileURL else { return false }
        return url.standardizedFileURL.path == bundled.path
    }

    private func openExternalIfAllowed(_ url: URL?) {
        #if GUARDIAN_UI_ACCEPTANCE
        return // Acceptance never launches another application or an external URL.
        #else
        guard let url, let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
        NSWorkspace.shared.open(url)
        #endif
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        if isBundledUIURL(url) {
            decisionHandler(.allow)
            return
        }
        if navigationAction.navigationType == .linkActivated {
            openExternalIfAllowed(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil {
            openExternalIfAllowed(navigationAction.request.url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pushState()
        #if GUARDIAN_UI_ACCEPTANCE
        acceptanceDidLoad?()
        #endif
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "Agrippa"
        alert.informativeText = message
        alert.addButton(withTitle: localized("Confirm", "确认"))
        alert.addButton(withTitle: localized("Cancel", "取消"))
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = "Agrippa"
        alert.informativeText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: localized("Save", "保存"))
        alert.addButton(withTitle: localized("Cancel", "取消"))
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        #if GUARDIAN_UI_ACCEPTANCE
        if message.name == "guardianAcceptanceFocus" {
            guard message.frameInfo.isMainFrame, isBundledUIURL(message.frameInfo.request.url),
                  let body = message.body as? [String: Any], acceptanceFocusObserverSource != nil else { return }
            // Diagnostic messages cannot dispatch actions or alter focus/state.
            acceptanceFocusEvent?(["source": "dom", "observation": body, "native": acceptanceNativeFocusState()])
            return
        }
        #endif
        guard message.name == "guardian",
              message.frameInfo.isMainFrame,
              isBundledUIURL(message.frameInfo.request.url),
              let raw = message.body as? [String: Any],
              let action = raw["action"] as? String else { return }
        let payload = raw["payload"] as? [String: Any] ?? [:]
        handleAction(action, payload: payload)
    }

    // The WebKit origin/frame gate stays above this shared production dispatcher.
    func handleAction(_ action: String, payload: [String: Any] = [:]) {
        dispatchPrecondition(condition: .onQueue(.main))
        #if GUARDIAN_UI_ACCEPTANCE
        guard acceptanceActionGate?(action) == true else {
            reportActionError(action: action, message: "Disabled in the synthetic offline acceptance build.")
            return
        }
        #endif
        guard !storeLoadingFailed else {
            reportActionError(action: action, message: "Desktop storage is unavailable. Restart after resolving the session-file error; no further changes will be saved."); return
        }
        if action == "connection.setMode" { setConnectionMode(payload["mode"] as? String); return }
        if action.hasPrefix("agrippa.") {
            performTransportAction(String(action.dropFirst("agrippa.".count)), payload: payload); return
        }
        if action.hasPrefix("guardian."), action != "guardian.notifications", !requireConnected(action) { return }
        if modePolicy.transition != nil, ["message.send", "task.start", "task.message", "task.end", "session.new", "session.duplicate"].contains(action) {
            reportActionError(action: action, message: modePolicy.busyReason ?? "Connection change in progress."); return
        }
        switch action {
        case "companion.pair":
            presentPairing(); return
        case "companion.stop":
            stopPairing(); return
        case "credentialVault.authorize":
            do { try credentialVault.authorize() }
            catch { reportActionError(action: action, message: CredentialVault.message(for: error)) }
            pushState()
            return
        case "guardian.enableSync":
            enableSync()
        case "guardian.notifications":
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        case "guardian.refresh":
            refreshGuardian(start: true)
        case "guardian.extensions.rescan":
            rescanGuardianExtensions()
        case "guardian.takeover":
            takeOver(string(payload, "logical_session_id"))
        case "guardian.repair":
            openRepair(string(payload, "ticket_id"))
        case "guardian.enroll":
            enrollDevice(string(payload, "device_id"))
        case "session.export":
            exportConversation(string(payload, "id"))
            return
        case "session.new":
            createNewSession()
        case "session.select":
            if let id = payload["id"] as? String, store.sessions.contains(where: { $0.id == id && !$0.archived && mayUseRuntime($0) }) {
                if !store.openSessionIDs.contains(id) { store.openSessionIDs.append(id) }
                store.selectedSessionID = id; store.selectedSideTaskID = nil
            }
        case "session.closeTab":
            closeSessionTab(string(payload, "id"))
        case "session.rename":
            updateSession(payload) { session in session.title = string(payload, "title", fallback: session.title) }
        case "session.pin":
            updateSession(payload) { $0.pinned.toggle() }
        case "session.archive":
            updateSession(payload) {
                $0.archived.toggle()
                $0.followUps?.after = nil
            }
            if let id = payload["id"] as? String,
               store.sessions.first(where: { $0.id == id })?.archived == true {
                closeSessionTab(id)
                if !store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived && mayUseRuntime($0) }) {
                    if let next = store.sessions.first(where: { !$0.archived && mayUseRuntime($0) }) {
                        store.selectedSessionID = next.id
                        if !store.openSessionIDs.contains(next.id) { store.openSessionIDs.append(next.id) }
                    } else { createNewSession() }
                }
                if !store.sideTasks.contains(where: { $0.id == store.selectedSideTaskID && $0.sessionID == store.selectedSessionID }) {
                    store.selectedSideTaskID = nil
                }
            }
        case "session.delete":
            deleteSession(payload["id"] as? String)
        case "session.duplicate":
            duplicateSession(string(payload, "id"))
        case "app.quit":
            NSApp.terminate(nil)
        case "message.queue", "queue.remove", "queue.pause", "queue.resume", "queue.edit":
            let id = string(payload, "sessionID")
            guard id == store.selectedSessionID, modePolicy.transition == nil else {
                reportActionError(action: action, message: localized("Select the original conversation first.", "请先选中原对话。")); return
            }
            let item = string(payload, "itemID")
            if action == "message.queue" {
                conversations.enqueue(id, predecessor: string(payload, "after"), itemID: item, text: string(payload, "text"))
            } else {
                conversations.changeQueue(id, action: action, itemID: item, text: string(payload, "text"))
            }
            return
        case "message.send":
            let id = string(payload, "sessionID", fallback: store.selectedSessionID)
            guard let session = store.sessions.first(where: { $0.id == id && mayUseRuntime($0) && !$0.archived }), id == store.selectedSessionID else {
                reportActionError(action: action, message: "The conversation changed. Check the selected conversation before sending.")
                return
            }
            if session.textOnly == true {
                let request = CompanionRequest(action: "send", session: session.id, revision: session.transcriptRevision,
                                               text: string(payload, "text"), messageID: UUID().uuidString)
                if let error = textRequest(request).error {
                    reportActionError(action: action, message: error == "invalid_text"
                        ? localized("Enter up to 16 KB of text.", "请输入不超过 16 KB 的文字。")
                        : localized("Chat unavailable. Check the model and try again.", "暂时无法聊天，请检查模型后重试。"))
                }
                return
            }
            if session.repairTicketID != nil || (session.logicalSessionID != nil && session.canonicalBinding == nil) {
                sendMainMessage(string(payload, "text")); return
            } else if activeModel() == nil {
                reportActionError(action: action, message: "Configure an execution model in Settings before sending.")
            } else { conversations.submit(id, text: string(payload, "text")) }
        case "conversation.workspace":
            chooseConversationWorkspace(string(payload, "sessionID")); return
        case "conversation.hatch":
            conversations.hatch(HatchRequest(operationID: string(payload, "operationID"), parentSessionID: string(payload, "parentSessionID"),
                parentMessageID: string(payload, "parentMessageID"), expectedRevision: string(payload, "expectedRevision"), title: string(payload, "title")))
            return
        case "conversation.reconcile":
            conversations.reconcile(string(payload, "operationID")); return
        case "conversation.cancel":
            conversations.cancel(string(payload, "sessionID"), operationID: string(payload, "operationID")); return
        case "conversation.summary.generate":
            guard activeModel() != nil else { return }
            conversations.generateSummary(string(payload, "sessionID")); return
        case "conversation.summary.attach":
            let childID = string(payload, "sessionID")
            guard let child = store.sessions.first(where: { $0.id == childID && mayUseRuntime($0) }),
                  let parentID = child.fork?.parentSessionID ?? child.canonicalParentID,
                  parentID == string(payload, "parentID"),
                  let target = store.sessions.first(where: { $0.id == parentID && !$0.archived && mayUseRuntime($0) }),
                  target.transcriptRevision == string(payload, "targetRevision") else {
                reportActionError(action: action, message: "The parent changed. Close this preview and review it again."); return
            }
            conversations.attachSummary(childID: string(payload, "sessionID"), summaryID: string(payload, "summaryOperationID"), operationID: string(payload, "operationID")); return

        case "command.approve":
            resolveCommandApproval(id: string(payload, "id"), approved: true)
        case "command.reject":
            resolveCommandApproval(id: string(payload, "id"), approved: false)
        case "memory.add":
            let text = string(payload, "text").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { remember(text) }
        case "memory.delete":
            store.memories.removeAll { $0.id == string(payload, "id") && ($0.owner ?? "local") == runtimeOwner }
        case "memory.update":
            let text = string(payload, "text").trimmingCharacters(in: .whitespacesAndNewlines)
            if let index = store.memories.firstIndex(where: { $0.id == string(payload, "id") && ($0.owner ?? "local") == runtimeOwner }), !text.isEmpty {
                store.memories[index].owner = runtimeOwner
                store.memories[index].text = String(text.prefix(2_000))
                store.memories[index].createdAt = ISO8601DateFormatter().string(from: Date())
            }
        case "skill.save":
            saveSkill(payload)
        case "skill.toggle":
            if let index = store.skills.firstIndex(where: { $0.id == string(payload, "id") && ($0.owner ?? "local") == runtimeOwner }) {
                store.skills[index].enabled.toggle()
                if store.skills[index].enabled { store.skills[index].owner = runtimeOwner }
            }
        case "skill.delete":
            store.skills.removeAll { $0.id == string(payload, "id") && ($0.owner ?? "local") == runtimeOwner }
        case "capability.toggle":
            editRoutes(action, payload); return
        case "task.start":
            startSideTask(string(payload, "title"), sessionID: string(payload, "sessionID")); return
        case "task.select":
            if let id = payload["id"] as? String,
               let task = store.sideTasks.first(where: { $0.id == id }),
               let parent = store.sessions.first(where: { $0.id == task.sessionID && !$0.archived && mayUseRuntime($0) }) {
                store.selectedSessionID = parent.id
                if !store.openSessionIDs.contains(parent.id) { store.openSessionIDs.append(parent.id) }
                store.selectedSideTaskID = id
            }
        case "task.closePane":
            store.selectedSideTaskID = nil
        case "task.message":
            sendTaskMessage(id: string(payload, "id"), text: string(payload, "text"))
        case "task.intervene":
            interveneTask(string(payload, "id"))
        case "task.end":
            endAndMergeTask(string(payload, "id"))
        case "provider.create":
            if let provider = createProvider(payload) {
                if provider.adapter == "openai_codex" { startCodexDeviceCode(providerID: provider.id) }
                else { refresh(provider: provider) }
            }
        case "provider.rename":
            updateProvider(payload) { $0.title = string(payload, "title", fallback: $0.title) }
        case "provider.pause":
            let id = string(payload, "id")
            updateProvider(payload) { $0.paused.toggle() }
            invalidateModelRefresh(id)
            codexSignInOperations[id] = nil; codexDeviceSessions[id] = nil
            updateProvider(payload) { $0.authCode = nil; $0.authURL = nil }
        case "provider.delete":
            deleteProvider(string(payload, "id"))
        case "provider.refresh":
            refreshLocalModels(id: string(payload, "id"))
        case "models.refresh":
            refreshLocalModels()
        case "codex.version.refresh":
            if codexVersionOperation == nil { resolveLatestCodexVersion { _ in } }
            return
        case "provider.compareModels":
            compareModelCatalogs(id: string(payload, "id"), version: string(payload, "version"))
            pushState()
            return
        case "provider.credentials":
            guard connectionBusyReason == nil else {
                reportActionError(action: action, message: "Finish running work before replacing model credentials."); return
            }
            let id = string(payload, "id"), secret = string(payload, "apiKey")
            guard let provider = store.providers.first(where: { $0.id == id && $0.adapter != "openai_codex" }),
                  !secret.isEmpty, secret.utf8.count <= 131_072,
                  prepareCredentialStorage(action: action) else { return }
            do {
                try saveProviderSecret(id: id, secret: secret)
                updateProvider(payload) { $0.hasCredential = true }
                hermesGateway.stop() // The next turn must launch with the replacement key.
                invalidateModelRefresh(id)
                refresh(provider: provider)
            } catch { reportActionError(action: action, message: CredentialVault.message(for: error)) }
        case "provider.connect":
            startCodexDeviceCode(providerID: string(payload, "id"))
        case "model.select", "model.enable", "model.disable", "model.reorder",
             "approvalReviewer.enable", "approvalReviewer.disable", "approvalReviewer.reorder":
            editRoutes(action, payload); return
        case "preference.update":
            if payload["commandReviewerModel"] is String || payload["autoMode"] is Bool {
                editRoutes(action, payload); return
            }
            updatePreferences(payload, in: &store.preferences)
            if payload["language"] != nil, window != nil { installMainMenu() }
        default:
            if !action.isEmpty { reportActionError(action: action, message: "Unsupported action") }
        }
        saveStore()
        pushState()
    }

    private func localized(_ english: String, _ chinese: String) -> String {
        store.preferences.usesChinese ? chinese : english
    }

    private func installMainMenu() {
        let menuBar = NSMenu()

        let appItem = NSMenuItem()
        menuBar.addItem(appItem)
        let appMenu = NSMenu(title: "Agrippa")
        appMenu.addItem(withTitle: localized("Quit Agrippa", "退出 Agrippa"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let fileItem = NSMenuItem()
        menuBar.addItem(fileItem)
        let fileMenu = NSMenu(title: localized("File", "文件"))
        let newSession = NSMenuItem(title: localized("New Session", "新建对话"), action: #selector(createNewSessionFromMenu(_:)), keyEquivalent: "n")
        newSession.target = self
        fileMenu.addItem(newSession)
        fileMenu.addItem(withTitle: localized("Close Window", "关闭窗口"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu

        let editItem = NSMenuItem()
        menuBar.addItem(editItem)
        let editMenu = NSMenu(title: localized("Edit", "编辑"))
        editMenu.addItem(withTitle: localized("Cut", "剪切"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: localized("Copy", "复制"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: localized("Paste", "粘贴"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: localized("Select All", "全选"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        NSApp.mainMenu = menuBar
    }

    private func reportActionError(action: String, message: String) {
        actionErrors.append((action, message))
        if actionErrors.count > 20 { actionErrors.removeFirst() }
        let payload: [String: String] = ["action": action, "message": message]
        guard let data = try? JSONSerialization.data(withJSONObject: payload), let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.guardian?.actionError(\(json));")
    }

    @objc private func createNewSessionFromMenu(_ sender: Any?) {
        createNewSession()
        saveStore()
        pushState()
    }

    private func exportConversation(_ id: String) {
        guard let window, let session = store.sessions.first(where: { $0.id == id && mayUseRuntime($0) }) else { return }
        let owner = runtimeOwner, chinese = store.preferences.usesChinese
        let panel = NSSavePanel()
        panel.title = chinese ? "导出对话" : "Export conversation"
        let title = session.title.components(separatedBy: CharacterSet(charactersIn: "/:").union(.controlCharacters)).joined(separator: "-")
        panel.nameFieldStringValue = String(title.prefix(60)) + ".md"
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self, response == .OK, let url = panel.url, self.runtimeOwner == owner else { return }
            do {
                try session.markdownExport(chinese: chinese).write(to: url, atomically: true, encoding: .utf8)
            } catch {
                self.reportActionError(action: "session.export", message: chinese ? "无法保存对话，请检查文件夹权限和剩余空间。" : "Could not save the conversation. Check folder permissions and free space.")
            }
        }
    }

    private func createNewSession() {
        guard !storeLoadingFailed, modePolicy.transition == nil else { return }
        // One blank, non-archived conversation is enough: New session and ⌘N
        // both return to it instead of accumulating empty tabs.
        if let empty = store.sessions.first(where: { !$0.archived && $0.messages.isEmpty && $0.fork == nil && $0.syncAccountID == nil && $0.repairTicketID == nil && mayUseRuntime($0) }) {
            store.selectedSessionID = empty.id
            if !store.openSessionIDs.contains(empty.id) { store.openSessionIDs.append(empty.id) }
            store.selectedSideTaskID = nil
            return
        }
        let id = shortID()
        store.sessions.insert(Session(id: id, title: "Untitled", pinned: false, archived: false, messages: [], runtimeOwner: runtimeOwner), at: 0)
        if let selected = store.openSessionIDs.firstIndex(of: store.selectedSessionID) { store.openSessionIDs.insert(id, at: selected + 1) }
        else { store.openSessionIDs.append(id) }
        store.selectedSessionID = id
        store.selectedSideTaskID = nil
    }

    private var runtimeOwner: String {
        if store.preferences.connectionMode == .localOnly { return "local" }
        return guardianAccount.map { "https://agrippa.wh1spered.com|" + $0 } ?? "connected:signed-out"
    }

    private func mayUseRuntime(_ session: Session) -> Bool {
        let owner = session.runtimeOwner ?? session.syncAccountID.map { "https://agrippa.wh1spered.com|" + $0 } ?? "local"
        return owner == runtimeOwner
    }

    @discardableResult private func commitDesktopChange(_ candidate: DesktopStore) -> Bool {
        guard persistStore(candidate) else { pushState(); return false }
        store = candidate
        pushState()
        return true
    }

    private func sendMainMessage(_ text: String) {
        guard mayStartTurn("message.send"), let environment = secretEnvironment(action: "message.send") else { return }
        guard !text.isEmpty, let index = selectedSessionIndex else { return }
        guard mayUseRuntime(store.sessions[index]) else {
            reportActionError(action: "message.send", message: "This conversation belongs to another runtime profile. Switch accounts or start a new conversation."); return
        }
        guard store.runtimeStatuses[store.sessions[index].id]?.active != true else {
            reportActionError(action: "message.send", message: "Wait for this conversation's current turn to finish."); return
        }
        if let owner = store.sessions[index].syncAccountID, owner != guardianAccount {
            reportActionError(action: "message.send", message: "Sign in to the account that owns this session."); return
        }
        var candidate = store
        candidate.sessions[index].runtimeOwner = runtimeOwner
        candidate.sessions[index].messages.append(ChatMessage(role: "user", text: text))
        guard activeModel() != nil else {
            candidate.sessions[index].messages.append(ChatMessage(role: "assistant", text: "Add a provider account or API endpoint in Settings → Providers, refresh its models, then add one to the model hierarchy."))
            commitDesktopChange(candidate)
            return
        }
        let selected = candidate.sessions[index]
        let sessionID = selected.id
        let history = Array(selected.messages.dropLast())
        let sync: HermesGateway.SyncSession? = {
            guard selected.repairTicketID == nil, let account = selected.syncAccountID,
                  let logical = selected.logicalSessionID, let cwd = selected.workspacePath else { return nil }
            return HermesGateway.SyncSession(accountID: account, logicalID: logical, cwd: cwd, workspaceID: selected.workspaceID)
        }()
        guard selected.syncAccountID == nil || selected.repairTicketID != nil || sync != nil else {
            candidate.runtimeStatuses[sessionID] = runtimeStatus(sessionID: sessionID, phase: "error", detail: "Synchronized workspace mapping is incomplete; recovery is required.", active: false)
            commitDesktopChange(candidate); return
        }
        candidate.runtimeStatuses[sessionID] = runtimeStatus(sessionID: sessionID, phase: "thinking", detail: "Thinking")
        guard commitDesktopChange(candidate) else { return }
        trackTurn(sessionID)
        hermesGateway.submit(localSessionID: sessionID, title: selected.title, priorMessages: history, prompt: text,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: environment,
                            sync: sync, requiresExistingRuntime: selected.repairTicketID != nil)
    }

    private func generateSessionTitleIfNeeded(sessionID: String, provider: ProviderConfig, model: String, prompt: String) {
        guard let index = store.sessions.firstIndex(where: { $0.id == sessionID }), ["Untitled", "New session"].contains(store.sessions[index].title) else { return }
        let titleMessages = [
            ChatMessage(role: "system", text: "Create a concise 3 to 7 word title for this conversation. Return only the title, without quotes or punctuation."),
            ChatMessage(role: "user", text: prompt)
        ]
        // Hermes maintains a session title itself. Agrippa deliberately avoids a
        // second direct provider request here, which used to bypass the harness.
        _ = (provider, model, titleMessages, sessionID)
    }

    private func startSideTask(_ title: String, sessionID: String) {
        guard mayStartTurn("task.start"), let environment = secretEnvironment(action: "task.start") else { return }
        guard !title.isEmpty, sessionID == store.selectedSessionID,
              store.sessions.first(where: { $0.id == sessionID })?.textOnly != true,
              let session = store.sessions.first(where: { $0.id == sessionID && !$0.archived }), mayUseRuntime(session) else {
            reportActionError(action: "task.start", message: "The conversation changed. Check the selected conversation before sending.")
            return
        }
        guard session.fork == nil else {
            reportActionError(action: "task.start", message: "Use Continue in hatched conversation to preserve this child's canonical context; legacy Side tasks cannot branch a canonical hatch."); return
        }
        var candidate = store
        if let index = candidate.sessions.firstIndex(where: { $0.id == sessionID }) {
            candidate.sessions[index].runtimeOwner = runtimeOwner
        }
        // A side task is independent at execution time, but it starts with a
        // bounded snapshot of the main conversation so it can use the current
        // goals, decisions and constraints without mutating the main turn.
        let recentContext = boundedSideTaskContext(from: session.messages)
        let task = SideTask(id: shortID(), sessionID: session.id, title: title, state: "running", transcript: [
            ChatMessage(role: "system", text: "You are a focused side task branched from the main conversation. Use the supplied main-context snapshot for goals, decisions, and constraints. Your intermediate work remains isolated until the user chooses End & Merge."),
            ChatMessage(role: "system", text: "Main-conversation context snapshot:\n\(recentContext.isEmpty ? "No prior messages." : recentContext)"),
            ChatMessage(role: "user", text: title)
        ])
        candidate.sideTasks.insert(task, at: 0)
        candidate.selectedSideTaskID = task.id
        guard activeModel() != nil else {
            candidate.sideTasks[0].state = "needs model"
            candidate.runtimeStatuses[task.id] = runtimeStatus(sessionID: task.id, phase: "needs model", detail: "Configure a model to continue", active: false)
            candidate.sideTasks[0].transcript.append(ChatMessage(role: "system", text: "No active model is available. Add a provider model to the hierarchy, then message this side task to continue."))
            commitDesktopChange(candidate)
            return
        }
        candidate.runtimeStatuses[task.id] = runtimeStatus(sessionID: task.id, phase: "thinking", detail: "Thinking")
        guard commitDesktopChange(candidate) else { return }
        trackTurn(task.id)
        hermesGateway.submit(localSessionID: task.id, title: task.title, priorMessages: Array(task.transcript.dropLast()), prompt: task.transcript.last?.text ?? task.title,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: environment, isolatedToConversation: true)
    }

    private func sendTaskMessage(id: String, text: String) {
        guard mayStartTurn("task.message"), let environment = secretEnvironment(action: "task.message") else { return }
        guard !text.isEmpty, let index = store.sideTasks.firstIndex(where: { $0.id == id }),
              store.sideTasks[index].sessionID == store.selectedSessionID,
              store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived && mayUseRuntime($0) }),
              !["running", "intervened", "ending", "summarizing", "merged"].contains(store.sideTasks[index].state) else {
            reportActionError(action: "task.message", message: "This task cannot accept a message right now. Check its status.")
            return
        }
        store.sideTasks[index].transcript.append(ChatMessage(role: "user", text: text))
        store.sideTasks[index].state = "running"
        setRuntimeStatus(sessionID: id, phase: "thinking", detail: "Thinking")
        guard activeModel() != nil else {
            store.sideTasks[index].state = "needs model"
            setRuntimeStatus(sessionID: id, phase: "needs model", detail: "Configure a model to continue", active: false)
            store.sideTasks[index].transcript.append(ChatMessage(role: "system", text: "No active model is available. Configure a provider and add one of its models to the hierarchy."))
            return
        }
        trackTurn(id)
        hermesGateway.submit(localSessionID: id, title: store.sideTasks[index].title, priorMessages: Array(store.sideTasks[index].transcript.dropLast()), prompt: text,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: environment, isolatedToConversation: true)
    }

    private func interveneTask(_ id: String) {
        guard let index = store.sideTasks.firstIndex(where: { $0.id == id }) else { return }
        guard store.sideTasks[index].state == "running", store.sessions.contains(where: { $0.id == store.sideTasks[index].sessionID && mayUseRuntime($0) }) else { return }
        store.sideTasks[index].state = "intervened"
        store.sideTasks[index].transcript.append(ChatMessage(role: "system", text: "Intervened by you"))
    }

    /// Ends a branch through the harness, rather than copying a potentially
    /// partial last reply. The resulting handoff is durable main-session
    /// context and therefore participates in the next main-agent submission.
    private func endAndMergeTask(_ id: String) {
        guard let taskIndex = store.sideTasks.firstIndex(where: { $0.id == id }) else { return }
        let task = store.sideTasks[taskIndex]
        guard task.sessionID == store.selectedSessionID else { return }
        guard store.sessions.contains(where: { $0.id == task.sessionID && !$0.archived && mayUseRuntime($0) }) else { return }
        guard task.state != "merged" && task.state != "summarizing" && task.state != "ending" else { return }
        // One harness session accepts one turn at a time. A click during a
        // running turn queues its handoff at the completion boundary.
        if task.state == "running" || task.state == "intervened" {
            store.sideTasks[taskIndex].state = "ending"
            setRuntimeStatus(sessionID: id, phase: "thinking", detail: "Finishing current reply before handoff")
            saveStore(); pushState()
            return
        }
        guard task.state == "completed" else { return }
        beginSideTaskHandoff(id)
    }

    private func beginSideTaskHandoff(_ id: String) {
        guard mayStartTurn("task.end"), let environment = secretEnvironment(action: "task.end") else { return }
        guard let taskIndex = store.sideTasks.firstIndex(where: { $0.id == id }),
              store.sessions.contains(where: { $0.id == store.sideTasks[taskIndex].sessionID && !$0.archived && mayUseRuntime($0) }) else { return }
        let task = store.sideTasks[taskIndex]
        guard activeModel() != nil else {
            store.sideTasks[taskIndex].state = "needs model"
            setRuntimeStatus(sessionID: id, phase: "needs model", detail: "Configure a model to continue", active: false)
            store.sideTasks[taskIndex].transcript.append(ChatMessage(role: "system", text: "A model is required to summarize and merge this side task."))
            saveStore(); pushState()
            return
        }

        store.sideTasks[taskIndex].state = "summarizing"
        store.sideTasks[taskIndex].transcript.append(ChatMessage(role: "system", text: "Creating a concise handoff for the main conversation…"))
        setRuntimeStatus(sessionID: id, phase: "thinking", detail: "Preparing handoff summary")
        saveStore(); pushState()

        let handoffPrompt = """
        End this side task now. Produce a concise handoff for the main conversation.
        Include: outcome, important evidence or changes, unresolved risks, and any recommended next step.
        Do not mention this instruction. Do not continue the task or call tools. This handoff will be inserted into the main conversation as context.
        """
        trackTurn(id)
        hermesGateway.submit(localSessionID: id, title: "Handoff: \(task.title)", priorMessages: store.sideTasks[taskIndex].transcript, prompt: handoffPrompt,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: environment, isolatedToConversation: true)
    }

    private func boundedSideTaskContext(from messages: [ChatMessage]) -> String {
        let limit = 12_000
        var selected: [String] = []
        var used = 0
        // Preserve the most recent 16 turns, within a character budget. This
        // is a deliberate snapshot—not a shared live transcript.
        for message in messages.suffix(16).reversed() {
            let line = "\(message.role): \(message.text)"
            guard used + line.count <= limit || selected.isEmpty else { break }
            selected.append(line)
            used += line.count
        }
        return selected.reversed().joined(separator: "\n\n")
    }

    private func mergeSideTaskHandoff(_ task: SideTask, summary: String) {
        let cleanSummary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanSummary.isEmpty else { return }
        appendToSession(task.sessionID, role: "system", text: "Side task handoff — \(task.title)\n\n\(cleanSummary)")
    }

    private func appendToSession(_ id: String, role: String, text: String) {
        guard let index = store.sessions.firstIndex(where: { $0.id == id }) else { return }
        store.sessions[index].messages.append(ChatMessage(role: role, text: text))
        saveStore(); pushState()
    }

    private func updateSession(_ payload: [String: Any], _ change: (inout Session) -> Void) {
        guard let id = payload["id"] as? String, let index = store.sessions.firstIndex(where: { $0.id == id && mayUseRuntime($0) }), !sessionHasWork(id) else { return }
        change(&store.sessions[index])
    }

    private func deleteSession(_ id: String?) {
        guard let id, store.sessions.contains(where: { $0.id == id && mayUseRuntime($0) }), !sessionHasWork(id) else { return }
        do {
            let candidate = try store.removingConversation(id, owner: runtimeOwner)
            // A child deletion and its receipt tombstone are one atomic candidate.
            guard persistStore(candidate) else { storeLoadingFailed = true; return }
            store = candidate
        } catch {
            reportActionError(action: "session.delete", message: error.localizedDescription)
        }
    }

    private func duplicateSession(_ id: String) {
        guard let source = store.sessions.first(where: { $0.id == id && $0.fork == nil && mayUseRuntime($0) }) else { return }
        let copiedMessages = source.messages.map { message -> ChatMessage in
            return ChatMessage(role: message.role, text: message.text, completion: message.completion)
        }
        var copy = Session(id: shortID(), title: source.title + localized(" copy", " 副本"), pinned: false, archived: false, messages: copiedMessages, runtimeOwner: source.runtimeOwner ?? source.syncAccountID.map { "https://agrippa.wh1spered.com|" + $0 } ?? "local")
        copy.textOnly = source.textOnly
        store.sessions.insert(copy, at: 0)
        store.openSessionIDs.append(copy.id)
        store.selectedSessionID = copy.id
        store.selectedSideTaskID = nil
    }

    private func closeSessionTab(_ id: String) {
        guard store.openSessionIDs.contains(id) else { return }
        store.openSessionIDs.removeAll { $0 == id }
        if store.selectedSessionID == id {
            store.selectedSessionID = store.openSessionIDs.last
                ?? store.sessions.first(where: { $0.id != id && !$0.archived && mayUseRuntime($0) })?.id
                ?? store.selectedSessionID
        }
        if store.openSessionIDs.isEmpty, let selected = store.sessions.first(where: { $0.id == store.selectedSessionID && !$0.archived && mayUseRuntime($0) }) {
            store.openSessionIDs = [selected.id]
        }
    }

    private func createProvider(_ payload: [String: Any]) -> ProviderConfig? {
        let kind = string(payload, "kind", fallback: "local")
        let adapter = string(payload, "adapter", fallback: "openai_compatible")
        let title = string(payload, "title", fallback: "Local runtime")
        let endpoint = string(payload, "endpoint")
        let id = shortID()
        if adapter == "openai_codex", !prepareCredentialStorage(action: "provider.create") { return nil }
        if let apiKey = payload["apiKey"] as? String, !apiKey.isEmpty {
            guard apiKey.utf8.count <= 131_072, prepareCredentialStorage(action: "provider.create") else { return nil }
            do { try saveProviderSecret(id: id, secret: apiKey) }
            catch { reportActionError(action: "provider.create", message: CredentialVault.message(for: error)); return nil }
        }
        let provider = ProviderConfig(id: id, kind: kind, adapter: adapter, title: title, endpoint: endpoint, paused: false, models: [], lastRefresh: kind == "subscription" ? "Awaiting sign-in" : "Not refreshed", hasCredential: (payload["apiKey"] as? String)?.isEmpty == false ? true : nil)
        store.providers.append(provider)
        return provider
    }

    private func updateProvider(_ payload: [String: Any], _ change: (inout ProviderConfig) -> Void) {
        guard let index = store.providers.firstIndex(where: { $0.id == string(payload, "id") }) else { return }
        change(&store.providers[index])
    }

    private func deleteProvider(_ id: String) {
        guard let provider = store.providers.first(where: { $0.id == id }) else { return }
        guard connectionBusyReason == nil else {
            reportActionError(action: "provider.delete", message: "Finish running work before removing a model account."); return
        }
        if modelCredentialBoundary == nil && (provider.kind != "local" || provider.hasCredential == true) {
            do { try deleteProviderSecret(id: id) }
            catch { reportActionError(action: "provider.delete", message: CredentialVault.message(for: error)); return }
        }
        invalidateModelRefresh(id)
        codexDeviceSessions[id] = nil
        codexSignInOperations[id] = nil
        providerCredentialEpochs[id] = nil
        providerSecrets[id] = nil
        store.providers.removeAll { $0.id == id }
        hermesGateway.stop()
        if store.preferences.singleModel?.hasPrefix("\(id)/") == true { store.preferences.singleModel = nil }
        store.modelHierarchy.removeAll { $0.hasPrefix("\(id)/") }
        store.preferences.approvalReviewerHierarchy.removeAll { $0.hasPrefix("\(id)/") }
    }

    private func invalidateModelRefresh(_ id: String) {
        modelRefreshOperations[id] = nil
        modelRefreshState[id] = nil
        modelComparisonOperations[id] = nil
        modelComparisonState[id] = nil
    }

    private func codexAccessToken(_ secret: String?) -> String? {
        guard let secret, !secret.isEmpty else { return nil }
        let token: String?
        if let data = secret.data(using: .utf8), let json = try? JSONSerialization.jsonObject(with: data) {
            token = (json as? [String: Any])?["access_token"] as? String
        } else if secret.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{") {
            token = nil
        } else { token = secret }
        guard let token, !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return token
    }

    private static func visibleCodexModels(_ entries: [[String: Any]]) -> [String]? {
        guard entries.allSatisfy({ ($0["slug"] as? String)?.isEmpty == false }) else { return nil }
        let selected = entries.filter { !["hide", "hidden"].contains(($0["visibility"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }
            .sorted { (($0["priority"] as? NSNumber)?.intValue ?? 10_000) < (($1["priority"] as? NSNumber)?.intValue ?? 10_000) }
        var seen = Set<String>()
        return selected.compactMap { $0["slug"] as? String }.filter { seen.insert($0).inserted }
    }

    private static func validCodexVersion(_ version: String) -> Bool {
        version.count <= 11 && version.split(separator: ".").contains(where: { (Int($0) ?? 0) != 0 }) &&
            version.range(of: #"\A[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\z"#, options: .regularExpression) != nil
    }

    private func resolveLatestCodexVersion(_ completion: @escaping (String?) -> Void) {
        codexVersionWaiters.append(completion)
        guard codexVersionOperation == nil else { return }
        let operation = UUID()
        codexVersionOperation = operation
        codexVersionState = ["status": "pending", "message": "Checking the official Codex stable release…"]
        pushState()
        let url = URL(string: "https://api.github.com/repos/openai/codex/releases/latest")!
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("ModelCatalogClient", forHTTPHeaderField: "User-Agent")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        codexVersionNetworkBoundary(request) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode
            var version: String?
            var message = "Could not retrieve the official Codex version. Try again."
            if status == 403 || status == 429 {
                message = "Official Codex version lookup was rate-limited. Try again later."
            } else if error == nil, let status, (200..<300).contains(status) {
                message = "Invalid official Codex release metadata. Try again."
                if let data, data.count <= 2_000_000,
                   let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   ["draft", "prerelease"].allSatisfy({ key in
                       guard let flag = object[key] as? NSNumber else { return false }
                       return CFGetTypeID(flag) == CFBooleanGetTypeID() && !flag.boolValue
                   }),
                   let tag = object["tag_name"] as? String, tag.hasPrefix("rust-v"), tag.count <= 17 {
                    let candidate = String(tag.dropFirst(6))
                    if Self.validCodexVersion(candidate) {
                        version = candidate
                        message = "Latest official stable Codex version: \(candidate)."
                    }
                }
            }
            DispatchQueue.main.async {
                guard let self, self.codexVersionOperation == operation else { return }
                self.codexVersionOperation = nil
                self.codexVersionState = ["status": version == nil ? "error" : "success", "message": message]
                if let version { self.codexVersionState["version"] = version }
                let waiters = self.codexVersionWaiters
                self.codexVersionWaiters.removeAll()
                self.pushState()
                waiters.forEach { $0(version) }
            }
        }
    }

    private func compareModelCatalogs(id: String, version: String) {
        guard let provider = store.providers.first(where: { $0.id == id && !$0.paused && $0.adapter == "openai_codex" }),
              modelComparisonOperations[id] == nil else { return }
        guard Self.validCodexVersion(version) else {
            modelComparisonState[id] = ["status": "error", "message": "Enter the Codex client's version as major.minor.patch (not 0.0.0)."]
            return
        }
        let secret: String?
        do { secret = try loadProviderSecret(id: id) }
        catch {
            modelComparisonState[id] = ["status": "error", "message": CredentialVault.message(for: error)]
            return
        }
        guard let token = codexAccessToken(secret) else {
            modelComparisonState[id] = ["status": "error", "message": "Reconnect your account to compare models."]
            return
        }
        let operation = UUID()
        modelComparisonOperations[id] = operation
        modelComparisonState[id] = ["status": "pending",
            "baseline": ["version": "0.0.0", "status": "pending", "message": "Requesting catalog…"],
            "candidate": ["version": version, "status": "pending", "message": "Requesting catalog…"]]
        pushState()
        let accountID = codexAccountID(from: token)
        var sensitive = [token]
        if let accountID { sensitive.append(accountID) }
        if let data = secret?.data(using: .utf8), let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            sensitive.append(contentsOf: object.values.compactMap { $0 as? String }.filter { !$0.isEmpty })
        }
        for (side, clientVersion) in [("baseline", "0.0.0"), ("candidate", version)] {
            let url = URL(string: "https://chatgpt.com/backend-api/codex/models?client_version=\(clientVersion)")!
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
            request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let accountID { request.setValue(accountID, forHTTPHeaderField: "ChatGPT-Account-Id") }
            modelNetworkBoundary(request) { [weak self] data, response, error in
                let status = (response as? HTTPURLResponse)?.statusCode
                var models: [String]?
                var message = "Catalog request failed. Try again."
                if status == 401 || status == 403 {
                    message = "Authorization failed. Reconnect your account."
                } else if error != nil {
                    message = "Catalog request could not connect or timed out. Try again."
                } else if let status, !(200..<300).contains(status) {
                    message = "Catalog request failed (HTTP \(status)). Try again."
                } else if let status, (200..<300).contains(status) {
                    message = "Invalid model catalog response."
                    if let data, data.count <= 2_000_000,
                       let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let entries = object["models"] as? [[String: Any]], entries.count <= 2_000,
                       let slugs = Self.visibleCodexModels(entries), slugs.allSatisfy({ slug in
                           slug.count <= 200 && slug.range(of: #"\A[A-Za-z0-9][A-Za-z0-9._:/-]*\z"#, options: .regularExpression) != nil &&
                           !sensitive.contains(where: { slug.contains($0) })
                       }) {
                        models = slugs
                        message = slugs.isEmpty ? "No visible models returned." : "Catalog received."
                    }
                }
                DispatchQueue.main.async {
                    guard let self, self.modelComparisonOperations[id] == operation,
                          self.store.providers.contains(where: { $0.id == id && !$0.paused && $0.adapter == provider.adapter && $0.endpoint == provider.endpoint }),
                          var comparison = self.modelComparisonState[id] else { return }
                    comparison[side] = ["version": clientVersion, "status": models == nil ? "error" : "success", "message": message, "models": models ?? []] as [String: Any]
                    let sides = ["baseline", "candidate"].compactMap { comparison[$0] as? [String: Any] }
                    let pending = sides.contains { $0["status"] as? String == "pending" }
                    comparison["status"] = pending ? "pending" : (sides.allSatisfy { $0["status"] as? String == "success" } ? "success" : "error")
                    self.modelComparisonState[id] = comparison
                    if !pending { self.modelComparisonOperations[id] = nil }
                    self.pushState()
                }
            }
        }
    }

    private func refreshLocalModels(id: String? = nil) {
        for provider in store.providers where !provider.paused && (id == nil || provider.id == id) { refresh(provider: provider) }
    }

    private func refresh(provider: ProviderConfig) {
        guard !provider.paused, modelRefreshOperations[provider.id] == nil else { return }
        let operation = UUID()
        modelRefreshOperations[provider.id] = operation
        modelRefreshState[provider.id] = ["status": "pending", "message": "Refreshing models…"]
        pushState()

        if provider.adapter == "openai_codex" {
            resolveLatestCodexVersion { [weak self] version in
                guard let self, self.isCurrentModelRefresh(provider: provider, operation: operation) else { return }
                guard let version else {
                    self.finishModelRefresh(provider: provider, operation: operation, models: nil, message: "Could not determine the latest Codex version. Existing models were kept. Retry the refresh.")
                    return
                }
                self.requestModelCatalog(provider: provider, operation: operation, codexVersion: version)
            }
        } else { requestModelCatalog(provider: provider, operation: operation) }
    }

    private func isCurrentModelRefresh(provider: ProviderConfig, operation: UUID) -> Bool {
        modelRefreshOperations[provider.id] == operation && store.providers.contains {
            $0.id == provider.id && !$0.paused && $0.adapter == provider.adapter && $0.endpoint == provider.endpoint
        }
    }

    private func requestModelCatalog(provider: ProviderConfig, operation: UUID, codexVersion: String = "") {
        guard isCurrentModelRefresh(provider: provider, operation: operation) else { return }
        let secret: String?
        do { secret = provider.kind == "local" && provider.hasCredential != true ? nil : try loadProviderSecret(id: provider.id) }
        catch {
            finishModelRefresh(provider: provider, operation: operation, models: nil, message: CredentialVault.message(for: error))
            return
        }
        let isCodex = provider.adapter == "openai_codex"
        let address = isCodex ? "https://chatgpt.com/backend-api/codex/models?client_version=\(codexVersion)" :
            provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + (provider.adapter == "ollama" ? "/api/tags" : "/models")
        guard let url = URL(string: address), let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme), url.host != nil else {
            finishModelRefresh(provider: provider, operation: operation, models: nil, message: "Invalid provider endpoint.")
            return
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        if isCodex {
            guard let token = codexAccessToken(secret) else {
                finishModelRefresh(provider: provider, operation: operation, models: nil, message: "Reconnect your account to refresh models.")
                return
            }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            if let accountID = codexAccountID(from: token) { request.setValue(accountID, forHTTPHeaderField: "ChatGPT-Account-Id") }
        } else if let secret, !secret.isEmpty {
            if provider.adapter == "anthropic" {
                request.setValue(secret, forHTTPHeaderField: "x-api-key")
                request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
            } else if provider.adapter != "ollama" { request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization") }
        }
        modelNetworkBoundary(request) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode
            var models: [String]?
            var message = "Could not refresh models. Try again."
            if status == 401 || status == 403 {
                message = "Authorization failed. Reconnect your account or check your credentials."
            } else if error == nil, let status, (200..<300).contains(status), let data,
                      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                let key = isCodex || provider.adapter == "ollama" ? "models" : "data"
                let name = isCodex ? "slug" : (provider.adapter == "ollama" ? "name" : "id")
                if let entries = object[key] as? [[String: Any]],
                   entries.allSatisfy({ ($0[name] as? String)?.isEmpty == false }) {
                    if isCodex { models = Self.visibleCodexModels(entries) }
                    else {
                        var seen = Set<String>()
                        models = entries.compactMap { $0[name] as? String }.filter { seen.insert($0).inserted }
                    }
                    message = models!.isEmpty ? "No models returned." : "Models refreshed."
                    if isCodex { message += " Codex client version: \(codexVersion)." }
                } else { message = "Invalid model catalog response." }
            }
            DispatchQueue.main.async {
                self?.finishModelRefresh(provider: provider, operation: operation, models: models, message: message)
            }
        }
    }

    private func finishModelRefresh(provider: ProviderConfig, operation: UUID, models: [String]?, message: String) {
        guard modelRefreshOperations[provider.id] == operation,
              let index = store.providers.firstIndex(where: { $0.id == provider.id && !$0.paused && $0.adapter == provider.adapter && $0.endpoint == provider.endpoint }) else { return }
        modelRefreshOperations[provider.id] = nil
        modelRefreshState[provider.id] = ["status": models == nil ? "error" : "success", "message": message]
        if let models {
            store.providers[index].models = models
            store.providers[index].lastRefresh = models.isEmpty ? "No models returned" : "Models refreshed"
            saveStore()
        }
        pushState()
    }

    private func activeModel() -> (provider: ProviderConfig, model: String)? {
        guard let route = HermesHarnessConfiguration.executionRoutes(store: store).first else { return nil }
        return (route.provider, route.model)
    }

    private func remember(_ text: String) {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return }
        if let index = store.memories.firstIndex(where: { ($0.owner ?? "local") == runtimeOwner && $0.text.caseInsensitiveCompare(normalized) == .orderedSame }) {
            store.memories[index].owner = runtimeOwner
            store.memories[index].createdAt = ISO8601DateFormatter().string(from: Date())
        } else {
            store.memories.insert(AgentMemory(owner: runtimeOwner, id: shortID(), text: String(normalized.prefix(2_000)), createdAt: ISO8601DateFormatter().string(from: Date())), at: 0)
            if store.memories.filter({ $0.owner == runtimeOwner }).count > 200,
               let last = store.memories.lastIndex(where: { $0.owner == runtimeOwner }) { store.memories.remove(at: last) }
        }
    }

    private func saveSkill(_ payload: [String: Any]) {
        let name = string(payload, "name").trimmingCharacters(in: .whitespacesAndNewlines)
        let content = string(payload, "content").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !content.isEmpty else { return }
        let now = ISO8601DateFormatter().string(from: Date())
        if let id = payload["id"] as? String {
            guard let index = store.skills.firstIndex(where: { $0.id == id && ($0.owner ?? "local") == runtimeOwner }) else { return }
            store.skills[index].owner = runtimeOwner
            store.skills[index].name = String(name.prefix(80)); store.skills[index].content = String(content.prefix(20_000)); store.skills[index].updatedAt = now
        } else {
            store.skills.insert(AgentSkill(owner: runtimeOwner, id: shortID(), name: String(name.prefix(80)), content: String(content.prefix(20_000)), enabled: true, usageCount: 0, updatedAt: now), at: 0)
        }
    }

    private func recordActivity(tool: String, summary: String, state: String) {
        store.activities.insert(AgentActivity(id: shortID(), tool: tool, summary: String(summary.prefix(240)), state: state, createdAt: ISO8601DateFormatter().string(from: Date())), at: 0)
        if store.activities.count > 120 { store.activities.removeLast(store.activities.count - 120) }
        saveStore(); pushState()
    }

    private func setRuntimeStatus(sessionID: String, phase: String, detail: String, active: Bool = true) {
        store.runtimeStatuses[sessionID] = runtimeStatus(sessionID: sessionID, phase: phase, detail: detail, active: active)
    }

    private func runtimeStatus(sessionID: String, phase: String, detail: String, active: Bool = true) -> ModelRuntimeStatus {
        let now = ISO8601DateFormatter().string(from: Date())
        let clipped = String(detail.prefix(1_200))
        let prior = store.runtimeStatuses[sessionID]
        var steps = prior?.steps ?? []
        if let last = steps.indices.last, steps[last].phase == phase,
           (steps[last].detail == clipped || phase == "thinking" || phase == "writing") {
            // Thinking/status streams may arrive token-by-token. Keep their
            // current line fresh instead of producing a noisy row per chunk.
            steps[last].detail = clipped
            steps[last].active = active
        } else {
            if let last = steps.indices.last { steps[last].active = false }
            steps.append(ModelProcessStep(id: shortID(), phase: phase, detail: clipped, active: active, createdAt: now))
            if steps.count > 16 { steps.removeFirst(steps.count - 16) }
        }
        return ModelRuntimeStatus(
            phase: phase, detail: clipped, active: active, updatedAt: now,
            startedAt: prior?.startedAt ?? now, steps: steps
        )
    }

    private func toolStatusDetail(name: String, payload: [String: Any]) -> (phase: String, detail: String) {
        let args = payload["args"] as? [String: Any] ?? [:]
        let context = payload["context"] as? String ?? ""
        func value(_ key: String) -> String? { args[key] as? String }
        switch name {
        case "run_command", "terminal", "shell": return ("running", value("command") ?? (context.isEmpty ? "Running a command" : context))
        case "read_file", "read", "cat": return ("reading", value("path") ?? (context.isEmpty ? "Reading a file" : context))
        case "list_files", "list_directory", "ls": return ("reading", value("path") ?? (context.isEmpty ? "Listing files" : context))
        case "search_files", "search", "grep": return ("searching", value("query") ?? (context.isEmpty ? "Searching files" : context))
        case "write_file", "edit_file", "apply_patch": return ("writing", value("path") ?? (context.isEmpty ? "Editing files" : context))
        default: return ("tool", context.isEmpty ? "Using \(name)" : context)
        }
    }

    private func resolveCommandApproval(id: String, approved: Bool) {
        if let index = store.pendingApprovals.firstIndex(where: { $0.id == id }),
           let rpcID = store.pendingApprovals[index].gatewayRPCID {
            let pending = store.pendingApprovals.remove(at: index)
            let request = HermesGateway.Approval(rpcID: rpcID, sessionID: pending.gatewaySessionID ?? "", requestID: pending.gatewayRequestID ?? "", command: pending.command, description: pending.reason)
            hermesGateway.respond(to: request, choice: approved ? "once" : "deny")
            saveStore(); pushState()
            return
        }
    }

    // A fresh Agrippa-owned grant; never reads another application's credentials.
    private func startCodexDeviceCode(providerID: String) {
        guard store.providers.contains(where: { $0.id == providerID && !$0.paused && $0.adapter == "openai_codex" }) else { return }
        invalidateModelRefresh(providerID)
        codexSignInOperations[providerID] = nil
        codexDeviceSessions[providerID] = nil
        if let index = store.providers.firstIndex(where: { $0.id == providerID }) {
            store.providers[index].authCode = nil; store.providers[index].authURL = nil
        }
        #if GUARDIAN_MODE_TESTS
        if suppressCodexSignInForTesting { return }
        #endif
        guard prepareCredentialStorage(action: "provider.connect") else { return }
        let operation = UUID()
        codexSignInOperations[providerID] = operation
        var request = URLRequest(url: URL(string: "https://auth.openai.com/api/accounts/deviceauth/usercode")!)
        request.httpMethod = "POST"; request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["client_id": "app_EMoamEEZ73f0CkXaXp7hrann"])
        modelNetworkBoundary(request) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self, self.currentCodexSignIn(providerID, operation) else { return }
                guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200,
                      let data, data.count <= 131_072,
                      let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let userCode = body["user_code"] as? String, !userCode.isEmpty, userCode.count <= 100,
                      let deviceAuthID = body["device_auth_id"] as? String, !deviceAuthID.isEmpty else {
                    self.finishCodexDeviceCode(providerID: providerID, operation: operation, error: "Could not start Codex sign-in."); return
                }
                let interval = (body["interval"] as? NSNumber)?.doubleValue ?? Double(body["interval"] as? String ?? "") ?? 5
                let seconds = interval.isFinite ? min(60, max(3, interval)) : 5
                self.codexDeviceSessions[providerID] = (deviceAuthID, userCode, seconds)
                if let index = self.store.providers.firstIndex(where: { $0.id == providerID }) {
                    self.store.providers[index].lastRefresh = "Waiting for approval"
                    self.store.providers[index].authCode = userCode
                    self.store.providers[index].authURL = "https://auth.openai.com/codex/device"
                }
                self.saveStore(); self.pushState()
                NSWorkspace.shared.open(URL(string: "https://auth.openai.com/codex/device")!)
                self.pollCodexDeviceCode(providerID: providerID, operation: operation)
            }
        }
    }

    private func currentCodexSignIn(_ id: String, _ operation: UUID) -> Bool {
        codexSignInOperations[id] == operation && store.providers.contains { $0.id == id && !$0.paused && $0.adapter == "openai_codex" }
    }

    private func pollCodexDeviceCode(providerID: String, operation: UUID) {
        guard currentCodexSignIn(providerID, operation), let session = codexDeviceSessions[providerID] else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + session.interval) { [weak self] in
            guard let self, self.currentCodexSignIn(providerID, operation), let current = self.codexDeviceSessions[providerID] else { return }
            var request = URLRequest(url: URL(string: "https://auth.openai.com/api/accounts/deviceauth/token")!)
            request.httpMethod = "POST"; request.timeoutInterval = 20
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: ["device_auth_id": current.deviceAuthID, "user_code": current.userCode])
            self.modelNetworkBoundary(request) { [weak self] data, response, _ in
                DispatchQueue.main.async {
                    guard let self, self.currentCodexSignIn(providerID, operation) else { return }
                    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                    if status == 403 || status == 404 { self.pollCodexDeviceCode(providerID: providerID, operation: operation); return }
                    guard status == 200, let data, data.count <= 131_072,
                          let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let code = body["authorization_code"] as? String,
                          let verifier = body["code_verifier"] as? String else {
                        self.finishCodexDeviceCode(providerID: providerID, operation: operation, error: "Sign-in expired or was rejected."); return
                    }
                    self.exchangeCodexCode(providerID: providerID, operation: operation, authorizationCode: code, verifier: verifier)
                }
            }
        }
    }

    private func exchangeCodexCode(providerID: String, operation: UUID, authorizationCode: String, verifier: String) {
        guard currentCodexSignIn(providerID, operation) else { return }
        var request = URLRequest(url: URL(string: "https://auth.openai.com/oauth/token")!)
        request.httpMethod = "POST"; request.timeoutInterval = 20
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let fields = ["grant_type": "authorization_code", "code": authorizationCode, "redirect_uri": "https://auth.openai.com/deviceauth/callback", "client_id": "app_EMoamEEZ73f0CkXaXp7hrann", "code_verifier": verifier]
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        request.httpBody = fields.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }.joined(separator: "&").data(using: .utf8)
        modelNetworkBoundary(request) { [weak self] data, response, _ in
            DispatchQueue.main.async {
                guard let self, self.currentCodexSignIn(providerID, operation) else { return }
                guard let data, data.count <= 131_072, (response as? HTTPURLResponse)?.statusCode == 200,
                      let tokens = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let access = tokens["access_token"] as? String, !access.isEmpty,
                      let secret = String(data: data, encoding: .utf8) else {
                    self.finishCodexDeviceCode(providerID: providerID, operation: operation, error: "Token exchange failed."); return
                }
                do {
                    guard self.connectionBusyReason == nil else {
                        self.finishCodexDeviceCode(providerID: providerID, operation: operation, error: "Finish running work before reconnecting this account, then retry sign-in."); return
                    }
                    try self.saveProviderSecret(id: providerID, secret: secret)
                    self.hermesGateway.stop()
                    if let index = self.store.providers.firstIndex(where: { $0.id == providerID }) { self.store.providers[index].hasCredential = true }
                    self.invalidateModelRefresh(providerID)
                    self.finishCodexDeviceCode(providerID: providerID, operation: operation, error: nil)
                    self.refreshLocalModels(id: providerID)
                } catch {
                    self.finishCodexDeviceCode(providerID: providerID, operation: operation, error: CredentialVault.message(for: error))
                }
            }
        }
    }

    private func finishCodexDeviceCode(providerID: String, operation: UUID, error: String?) {
        guard currentCodexSignIn(providerID, operation) else { return }
        codexDeviceSessions[providerID] = nil
        codexSignInOperations[providerID] = nil
        guard let index = store.providers.firstIndex(where: { $0.id == providerID }) else { return }
        store.providers[index].lastRefresh = error ?? "Connected"
        store.providers[index].authCode = nil
        store.providers[index].authURL = nil
        if let error { reportActionError(action: "provider.connect", message: error) }
        saveStore(); pushState()
    }

    private func codexAccountID(from token: String) -> String? {
        let parts = token.split(separator: ".")
        guard parts.count > 1 else { return nil }
        var encoded = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        encoded += String(repeating: "=", count: (4 - encoded.count % 4) % 4)
        guard let data = Data(base64Encoded: encoded),
              let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let auth = payload["https://api.openai.com/auth"] as? [String: Any] else { return nil }
        return auth["chatgpt_account_id"] as? String
    }

    private func editRoutes(_ action: String, _ payload: [String: Any]) {
        let busy = "Wait for active work and approvals to finish and reconcile pending operations before changing model routes."
        guard connectionBusyReason == nil, let token = modePolicy.reserveTransition() else {
            reportActionError(action: action, message: busy); pushState(); return
        }
        let execution = store.modelHierarchy, reviewers = store.preferences.approvalReviewerHierarchy
        hermesGateway.checkIdle(forRouteChange: true) { [weak self] idle in
            guard let self, self.modePolicy.transition == token else { return }
            defer { self.modePolicy.finishTransition(token); self.accountChanged() }
            guard idle, self.runtimeBusyReason == nil, self.store.modelHierarchy == execution,
                  self.store.preferences.approvalReviewerHierarchy == reviewers else {
                self.reportActionError(action: action, message: busy); return
            }
            var candidate = self.store
            if action == "model.select" {
                guard let single = payload["single"] as? Bool else { return }
                let previous = candidate.preferences.singleModel
                let first = HermesHarnessConfiguration.executionRoutes(store: candidate).first?.key
                candidate.preferences.singleModelMode = single
                if single {
                    let requested = payload["model"] as? String
                    candidate.preferences.singleModel = requested ?? previous ?? first
                    if HermesHarnessConfiguration.executionRoutes(store: candidate).isEmpty {
                        if requested != nil {
                            self.reportActionError(action: action, message: "This model is unavailable. Refresh the model list.")
                            return
                        }
                        candidate.preferences.singleModel = first
                    }
                }
            } else if action == "capability.toggle" {
                switch self.string(payload, "name") {
                case "files": candidate.capabilities.files.toggle()
                case "terminal": candidate.capabilities.terminal.toggle()
                case "memory": candidate.capabilities.memory.toggle()
                case "skills": candidate.capabilities.skills.toggle()
                default: return
                }
            } else if action == "preference.update" {
                self.updatePreferences(payload, in: &candidate.preferences)
            } else {
                let reviewer = action.hasPrefix("approvalReviewer.")
                var routes = reviewer ? reviewers : execution
                let model = self.string(payload, "model")
                switch action {
                case "model.enable", "approvalReviewer.enable":
                    guard !model.isEmpty, !routes.contains(model) else { return }
                    let index = payload["index"] as? Int ?? routes.count
                    routes.insert(model, at: routes.indices.contains(index) ? index : routes.count)
                case "model.disable", "approvalReviewer.disable": routes.removeAll { $0 == model }
                case "model.reorder", "approvalReviewer.reorder":
                    guard let from = payload["from"] as? Int, let to = payload["to"] as? Int,
                          routes.indices.contains(from), routes.indices.contains(to) else { return }
                    let moved = routes.remove(at: from); routes.insert(moved, at: to)
                default: return
                }
                if reviewer { candidate.preferences.approvalReviewerHierarchy = routes }
                else { candidate.modelHierarchy = routes }
            }
            let changed = HermesHarnessConfiguration.yaml(store: candidate) != HermesHarnessConfiguration.yaml(store: self.store)
            guard self.persistStore(candidate) else { return }
            self.store = candidate
            if changed { self.hermesGateway.stop() }
        }
    }

    private func updatePreferences(_ payload: [String: Any], in preferences: inout AppPreferences) {
        if let value = payload["appearance"] as? String { preferences.appearance = value }
        if let value = payload["language"] as? String { preferences.language = value }
        if let value = payload["density"] as? String { preferences.density = value }
        if let value = payload["reducedMotion"] as? Bool { preferences.reducedMotion = value }
        if let value = payload["notifications"] as? Bool { preferences.notifications = value }
        if let value = payload["autoMode"] as? Bool { preferences.autoMode = value }
        if let value = payload["commandReviewerModel"] as? String {
            // Compatibility with the old picker. New UI uses the ordered list.
            preferences.commandReviewerModel = value.isEmpty ? nil : value
            preferences.approvalReviewerHierarchy = value.isEmpty ? [] : [value]
        }
    }

    private var selectedSessionIndex: Int? { store.sessions.firstIndex(where: { $0.id == store.selectedSessionID }) }
    private func shortID() -> String { String(UUID().uuidString.prefix(8)).lowercased() }
    private func string(_ payload: [String: Any], _ key: String, fallback: String = "") -> String { payload[key] as? String ?? fallback }
    private var storeURL: URL {
        #if GUARDIAN_UI_ACCEPTANCE
        preconditionFailure("Real profile storage is unavailable in the acceptance target")
        #else
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".guardian/desktop-sessions.json")
        #endif
    }
    private func loadStore() -> Bool {
        do { return installStoreData(try Data(contentsOf: storeURL)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return true }
        catch { storeLoadingFailed = true; return false }
    }

    private func installStoreData(_ data: Data) -> Bool {
        guard !storeLoadingFailed else { return false }
        do {
            let loaded = try DesktopStore.loading(data)
            // Persist assigned identities/recovery before any UI or runtime can
            // observe them. A failed migration must not expose a fresh identity
            // on each launch, or allow a later save to clobber unreadable data.
            if loaded.requiresWriteback, !persistStore(loaded.value) { storeLoadingFailed = true; return false }
            restoreLoadedStore(loaded.value)
            return true
        } catch {
            storeLoadingFailed = true
            reportActionError(action: "store.load", message: "Desktop conversations could not be safely decoded. The saved file was not replaced.")
            return false
        }
    }

    private func restoreLoadedStore(_ decoded: DesktopStore) {
        store = decoded
        store.recoverAfterRestart()
        normalizeSelection()
    }
    private func saveStore() { _ = persistStore(store) }
    @discardableResult private func persistStore(_ value: DesktopStore) -> Bool {
        guard !storeLoadingFailed else { return false }
        do {
            let data = try JSONEncoder().encode(value)
            if let persistBoundary { try persistBoundary(value); return true }
            let manager = FileManager.default
            let directory = storeURL.deletingLastPathComponent()
            try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                        attributes: [.posixPermissions: 0o700])
            // Restrict an existing directory too, before Foundation creates its
            // atomic-write temporary file containing conversation history.
            try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
            try data.write(to: storeURL, options: .atomic)
            try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: storeURL.path)
            return true
        } catch {
            reportActionError(action: "store.save", message: "Could not persist desktop sessions. Check local storage permissions and free space; connection mode is unchanged if its save failed.")
            return false
        }
        // The live generated config is written by HermesGateway to
        // ~/.guardian/harness immediately before each submit. Do not retain a
        // second legacy ~/.guardian/hermes config: Agrippa has one private
        // runtime home and no external Hermes state.
    }

    private var connectionBusyReason: String? {
        modePolicy.busyReason ?? runtimeBusyReason
    }

    private var runtimeBusyReason: String? {
        if store.conversationIntents.contains(where: { $0.owner == runtimeOwner && $0.unresolved }) { return "Reconcile saved conversation operations before changing profiles." }
        if !store.pendingApprovals.isEmpty { return "Resolve pending approvals before changing connection mode." }
        if store.runtimeStatuses.values.contains(where: { $0.active }) ||
            store.sideTasks.contains(where: { ["running", "intervened", "ending", "summarizing"].contains($0.state) }) {
            return "Wait for all conversations and side tasks to finish before changing connection mode."
        }
        return nil
    }

    private func sessionHasWork(_ id: String) -> Bool {
        let ids = Set([id] + store.sideTasks.filter { $0.sessionID == id }.map(\.id))
        return store.conversationIntents.contains(where: { $0.owner == runtimeOwner && $0.unresolved && ($0.conversationID == id || $0.parentID == id) }) || ids.contains(where: { turnOperations[$0] != nil || store.runtimeStatuses[$0]?.active == true }) ||
            store.pendingApprovals.contains(where: { ids.contains($0.gatewaySessionID ?? "") })
    }

    private func normalizeSelection() {
        let available = store.sessions.filter { !$0.archived && mayUseRuntime($0) }
        let ids = Set(available.map(\.id))
        store.openSessionIDs = store.openSessionIDs.filter { ids.contains($0) }
        if !ids.contains(store.selectedSessionID) {
            store.selectedSessionID = store.openSessionIDs.first ?? available.first?.id ?? ""
            store.selectedSideTaskID = nil
        }
        if store.selectedSessionID.isEmpty, store.preferences.connectionMode == .localOnly || guardianAccount != nil {
            let id = shortID()
            store.sessions.insert(Session(id: id, title: "Untitled", pinned: false, archived: false, messages: [], runtimeOwner: runtimeOwner), at: 0)
            store.selectedSessionID = id
        }
        if !store.selectedSessionID.isEmpty, !store.openSessionIDs.contains(store.selectedSessionID) {
            store.openSessionIDs.append(store.selectedSessionID)
        }
        if !store.sideTasks.contains(where: { $0.id == store.selectedSideTaskID && $0.sessionID == store.selectedSessionID }) {
            store.selectedSideTaskID = nil
        }
    }

    private func presentPairing() {
        guard requireConnected("companion.pair"), let device = guardianDevice else { return }
        let epoch = transportFence.current
        let wasEnabled = companion.active
        let alert = NSAlert()
        alert.messageText = localized("Pair a browser or mobile device", "配对浏览器或移动设备")
        alert.informativeText = localized(
            "Anyone signed into this account with the code can read unarchived conversations and chat using this Mac’s model. No tools or file controls are available. Sharing ends after 8 hours or on disconnect.",
            "登录同一账户并持有配对码的人，可以查看未归档对话，使用这台 Mac 的模型聊天。无法调用工具或操作文件。8 小时后或断开连接时自动停止共享。")
        let code = wasEnabled ? companion.pairingCode : nil
        if let code { alert.informativeText += "\n\n" + code }
        alert.addButton(withTitle: wasEnabled ? localized("Copy code", "复制配对码")
                                              : localized("Enable and copy code", "开启并复制配对码"))
        alert.addButton(withTitle: localized("Cancel", "取消"))
        guard alert.runModal() == .alertFirstButtonReturn, transportFence.current == epoch,
              connectionReady, guardianDevice == device else { return }
        if wasEnabled {
            if let code, companion.active { copyPairingCode(code) }
            return
        }
        companion.enable(deviceID: device)
        agrippaConnection.advertiseChat(true) { [weak self] success in
            guard let self, self.transportFence.current == epoch else { return }
            guard success, let activeCode = self.companion.pairingCode else {
                self.companion.disable()
                self.reportActionError(action: "companion.pair", message: self.localized("Reconnect and try pairing again.", "请重新连接后再次配对。"))
                return
            }
            self.copyPairingCode(activeCode)
            self.pairingTimer?.invalidate()
            self.pairingTimer = Timer.scheduledTimer(withTimeInterval: 8 * 3600, repeats: false) { [weak self] _ in
                self?.stopPairing()
            }
            self.pushState()
        }
    }

    private func copyPairingCode(_ code: String) {
        let board = NSPasteboard.general
        board.clearContents()
        board.setString(code, forType: .string)
        let revision = board.changeCount
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) {
            if board.changeCount == revision { board.clearContents() }
        }
    }

    private func stopPairing() {
        companion.disable()
        pairingTimer?.invalidate()
        if connectionReady { agrippaConnection.advertiseChat(false) { _ in } }
        pushState()
    }

    private func textRequest(_ request: CompanionRequest) -> CompanionReply {
        guard !storeLoadingFailed, guardianAccount != nil, !modePolicy.blocksNewTurns else {
            return CompanionReply(error: "busy")
        }
        let owner = runtimeOwner
        if ["list", "read"].contains(request.action) {
            return CompanionTranscript.page(store, owner: owner, request: request, busy: sessionHasWork)
        }
        let (receipt, prepared) = CompanionTranscript.prepare(request, store: store, owner: owner, busy: sessionHasWork)
        guard var session = prepared else { return receipt }
        guard activeModel() != nil, let environment = secretEnvironment(action: "message.send") else {
            return CompanionReply(error: "model")
        }
        guard let question = session.messages.last else { return CompanionReply(error: "invalid_text") }
        let messages = (CompanionTranscript.history(session) + [question]).map { ["role": $0.role, "content": $0.text] }
        let placeholder = ChatMessage(role: "assistant", text: "", completion: .streaming)
        session.messages.append(placeholder)
        let id = session.id
        var candidate = store
        if let position = candidate.sessions.firstIndex(where: { $0.id == id }) {
            candidate.sessions[position] = session
        } else {
            candidate.sessions.insert(session, at: 0)
        }
        candidate.runtimeStatuses[id] = runtimeStatus(sessionID: id, phase: "thinking", detail: "Thinking")
        guard commitDesktopChange(candidate) else { return CompanionReply(error: "storage") }
        trackTurn(id)
        hermesGateway.conversationCall("agrippa.conversation.chat", params: ["messages": messages],
            configuration: HermesHarnessConfiguration.yaml(store: store), environment: environment) { [weak self] result in
            guard let self else { return }
            defer { self.finishTurn(id); self.pushState(); self.accountChanged() }
            guard self.runtimeOwner == owner, let index = self.store.sessions.firstIndex(where: { $0.id == id }),
                  self.store.sessions[index].messages.last?.id == placeholder.id else { return }
            let answer = result["text"] as? String
            let ok = answer?.isEmpty == false && result["error"] == nil
            let message = ok ? (answer ?? "") : self.localized(
                "Could not finish this reply. Check the model on the desktop.", "未能完成回复。请检查桌面端的模型设置。")
            DesktopTranscript.receive(&self.store.sessions[index].messages, text: message, delta: !ok)
            if !ok { DesktopTranscript.interrupt(&self.store.sessions[index].messages) }
            self.setRuntimeStatus(sessionID: id, phase: ok ? "ready" : "error",
                                  detail: ok ? "Ready" : message, active: false)
            self.saveStore()
        }
        return CompanionReply(thread: CompanionTranscript.thread(session, busy: true))
    }


    private func startConnectionServices() {
        agrippaConnection.onCompanionRequest = { [weak self] id, payload in
            guard let self, self.connectionReady, !self.storeLoadingFailed, let device = self.guardianDevice else { return "" }
            return self.companion.receive(deviceID: device, id: id, payload: payload) { request in
                self.textRequest(request)
            }
        }
        agrippaConnection.onChange = { [weak self] in self?.accountChanged() }
        agrippaConnection.onError = { [weak self] message in self?.reportActionError(action: "agrippa", message: message) }
        guard store.preferences.connectionMode == .connected else { return }
        agrippaConnection.activate()
        performTransportAction("restore", payload: [:])
    }

    private func setConnectionMode(_ raw: String?) {
        guard let raw, let requested = GuardianMode(rawValue: raw) else {
            reportActionError(action: "connection.setMode", message: "Unknown connection mode."); return
        }
        if requested == store.preferences.connectionMode { pushState(); return }
        guard connectionBusyReason == nil, let token = modePolicy.reserveTransition() else {
            reportActionError(action: "connection.setMode", message: connectionBusyReason ?? "Connection is busy."); pushState(); return
        }
        // Reserve on main BEFORE querying the serial gateway. All work-starting
        // entry points see the reservation while the idle answer is in flight.
        pushState()
        hermesGateway.checkIdle { [weak self] idle in
            guard let self, self.modePolicy.transition == token else { return }
            guard idle else {
                self.modePolicy.finishTransition(token)
                self.reportActionError(action: "connection.setMode", message: "The runtime is busy. Wait for its work to finish.")
                self.pushState(); return
            }
            var candidate = self.store
            candidate.preferences.connectionMode = requested
            guard self.persistStore(candidate) else {
                self.modePolicy.finishTransition(token); self.pushState(); return
            }
            self.store.preferences.connectionMode = requested
            self.invalidateConnection()
            self.agrippaConnection.suspend()
            self.guardianAccount = nil; self.guardianDevice = nil
            self.clearConnectionMetadata()
            self.store.pendingApprovals.removeAll()
            self.hermesGateway.setAccount(nil, device: nil, force: true) { [weak self] in
                guard let self, self.modePolicy.transition == token else { return }
                if requested == .connected {
                    self.agrippaConnection.activate()
                    self.agrippaConnection.restore { [weak self] _ in self?.completeIdentityChange(token, clearAccount: false) }
                } else {
                    self.modePolicy.finishTransition(token)
                    self.normalizeSelection(); self.saveStore(); self.pushState()
                }
            }
        }
    }

    private func performTransportAction(_ command: String, payload: [String: Any]) {
        let action = "agrippa." + command
        guard store.preferences.connectionMode == .connected else {
            reportActionError(action: action, message: "Choose Connected to use Agrippa. Model providers are configured independently."); return
        }
        if ["login", "restore", "logout"].contains(command) {
            guard connectionBusyReason == nil, let token = modePolicy.reserveTransition() else {
                reportActionError(action: action, message: connectionBusyReason ?? "Connection is busy."); return
            }
            pushState()
            hermesGateway.checkIdle { [weak self] idle in
                guard let self, self.modePolicy.transition == token else { return }
                guard idle else {
                    self.modePolicy.finishTransition(token)
                    self.reportActionError(action: action, message: "Wait for runtime work before changing accounts."); self.pushState(); return
                }
                let finish: ([String: Any]) -> Void = { [weak self] result in
                    guard let self else { return }
                    let locallySignedOut = self.agrippaConnection.snapshot["status"] as? String == "signed_out"
                    self.completeIdentityChange(token, clearAccount: command == "logout" && (result["ok"] as? Bool == true || locallySignedOut))
                }
                if command == "restore" { self.agrippaConnection.restore(completion: finish) }
                else { self.agrippaConnection.perform(command: command, payload: payload, completion: finish) }
            }
        } else {
            guard requireConnected(action), let token = modePolicy.begin("Wait for the Agrippa operation to finish.") else { return }
            agrippaConnection.perform(command: command, payload: payload) { [weak self] _ in
                self?.modePolicy.finish(token); self?.pushState(); self?.accountChanged()
            }
        }
    }

    private func completeIdentityChange(_ token: UUID, clearAccount: Bool) {
        guard modePolicy.transition == token else { return }
        let snapshot = agrippaConnection.snapshot
        let online = snapshot["status"] as? String == "online"
        let account = online ? (snapshot["account"] as? [String: Any])?["id"] as? String : (clearAccount ? nil : guardianAccount)
        let device = online ? snapshot["device_id"] as? String : (clearAccount ? nil : guardianDevice)
        if let account, (try? HermesGateway.runtimeHome(base: URL(fileURLWithPath: "/unused"), namespace: "https://agrippa.wh1spered.com", accountID: account)) == nil {
            modePolicy.finishTransition(token)
            reportActionError(action: "agrippa", message: "Invalid account identity."); pushState(); return
        }
        invalidateConnection()
        guardianAccount = account; guardianDevice = device
        clearConnectionMetadata()
        // No turn can start during this asynchronous rebind. Offline changes
        // never reach this path unless the user explicitly requested identity work.
        hermesGateway.setAccount(account, device: device) { [weak self] in
            guard let self, self.modePolicy.transition == token else { return }
            self.modePolicy.finishTransition(token)
            self.normalizeSelection(); self.saveStore(); self.pushState()
            self.accountChanged()
            self.refreshGuardian(start: false)
        }
    }

    private func invalidateConnection() {
        companion.disable(); pairingTimer?.invalidate()
        modePolicy.invalidate(); transportFence.advance()
    }

    private func clearConnectionMetadata() {
        syncMetadata = ["sessions": [], "issues": [], "extensions": [:], "status": "offline"]
        notifiedTickets.removeAll()
    }

    private func accountChanged() {
        let online = store.preferences.connectionMode == .connected && agrippaConnection.snapshot["status"] as? String == "online"
        let identity = ((agrippaConnection.snapshot["account"] as? [String: Any])?["id"] as? String ?? "") + "|" + (agrippaConnection.snapshot["device_id"] as? String ?? "")
        if online != transportWasOnline || identity != transportIdentity {
            transportIdentity = identity
            invalidateConnection(); transportWasOnline = online
            clearConnectionMetadata()
        }
        // A transport outage is NOT a runtime identity change. Account work can
        // finish in its existing profile; sync calls are immediately gated off.
        guard online else { pushState(); return }
        let account = (agrippaConnection.snapshot["account"] as? [String: Any])?["id"] as? String
        let device = agrippaConnection.snapshot["device_id"] as? String
        guard account != guardianAccount || device != guardianDevice else { pushState(); return }
        // Unsolicited identity changes defer until every turn/approval/operation
        // is done. Terminal callbacks retry reconciliation, never cancel a turn.
        guard connectionBusyReason == nil, let token = modePolicy.reserveTransition() else { pushState(); return }
        hermesGateway.checkIdle { [weak self] idle in
            guard let self, self.modePolicy.transition == token else { return }
            if idle { self.completeIdentityChange(token, clearAccount: false) }
            else { self.modePolicy.finishTransition(token); self.pushState() }
        }
    }

    private var connectionReady: Bool {
        store.preferences.connectionMode == .connected && modePolicy.transition == nil &&
            agrippaConnection.snapshot["status"] as? String == "online" && guardianAccount != nil && guardianDevice != nil &&
            (agrippaConnection.snapshot["account"] as? [String: Any])?["id"] as? String == guardianAccount &&
            agrippaConnection.snapshot["device_id"] as? String == guardianDevice
    }

    private func requireConnected(_ action: String) -> Bool {
        guard connectionReady else {
            reportActionError(action: action, message: modePolicy.busyReason ?? "Connect and sign in to Agrippa before using synchronization."); return false
        }
        return true
    }

    private func mayStartTurn(_ action: String) -> Bool {
        guard !storeLoadingFailed else { return false }
        if let selected = store.sessions.first(where: { $0.id == store.selectedSessionID }), selected.fork != nil && selected.canonicalBinding == nil {
            reportActionError(action: action, message: "This hatch contains display provenance only. An Agrippa runtime must attach its execution context before it can run."); return false
        }
        guard !modePolicy.blocksNewTurns else {
            reportActionError(action: action, message: modePolicy.busyReason ?? "Connection change in progress."); return false
        }
        if store.preferences.connectionMode == .connected {
            guard guardianAccount != nil else {
                reportActionError(action: action, message: "Sign in to use the connected profile, or choose Local only. Histories stay in their original profile."); return false
            }
            if agrippaConnection.snapshot["status"] as? String == "online",
               ((agrippaConnection.snapshot["account"] as? [String: Any])?["id"] as? String != guardianAccount || agrippaConnection.snapshot["device_id"] as? String != guardianDevice) {
                reportActionError(action: action, message: "Wait for the account change to finish."); return false
            }
        }
        return true
    }

    private func mayReceiveRuntimeEvent(_ id: String) -> Bool {
        guard turnOperations[id] != nil else { return false }
        if let session = store.sessions.first(where: { $0.id == id }) { return mayUseRuntime(session) }
        guard let task = store.sideTasks.first(where: { $0.id == id }),
              let parent = store.sessions.first(where: { $0.id == task.sessionID }) else { return false }
        return mayUseRuntime(parent)
    }

    private func trackTurn(_ id: String) {
        guard turnOperations[id] == nil else { return }
        turnOperations[id] = modePolicy.begin("Wait for all conversations and side tasks to finish before changing connection mode.")
    }
    private func finishTurn(_ id: String) {
        if let token = turnOperations.removeValue(forKey: id) { modePolicy.finish(token) }
        store.pendingApprovals.removeAll { $0.gatewaySessionID == id }
    }

    private func chooseConversationWorkspace(_ id: String) {
        guard mayStartTurn("conversation.workspace"), id == store.selectedSessionID,
              store.sessions.first(where: { $0.id == id })?.textOnly != true,
              let selected = store.sessions.first(where: { $0.id == id && mayUseRuntime($0) && !$0.archived }),
              selected.messages.isEmpty, selected.fork == nil, selected.canonicalBinding == nil,
              selected.logicalSessionID == nil, !sessionHasWork(id),
              let token = modePolicy.begin("Finish workspace selection before changing profiles.", blocksTurns: true) else { return }
        defer { modePolicy.finish(token); accountChanged() }
        let expectedOwner = runtimeOwner
        let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false; panel.message = localized("Choose a project folder before the first turn. Your home folder and its ancestors cannot be synchronized.", "请在首次发送前选择项目文件夹。不能同步个人目录或其上级目录。")
        guard panel.runModal() == .OK, let url = panel.url?.resolvingSymlinksInPath().standardizedFileURL,
              expectedOwner == runtimeOwner, let index = store.sessions.firstIndex(where: { $0.id == id && mayUseRuntime($0) && $0.messages.isEmpty && $0.canonicalBinding == nil }) else { return }
        guard ManagedConversationCoordinator.scopedWorkspace(url.path) else {
            reportActionError(action: "conversation.workspace", message: "Choose a scoped project folder, not your home folder or one of its ancestors."); return
        }
        var candidate = store
        candidate.sessions[index].workspacePath = url.path
        candidate.sessions[index].workspaceID = UUID().uuidString
        guard persistStore(candidate) else { storeLoadingFailed = true; return }
        store = candidate; pushState()
    }

    private func enableSync() {
        guard store.sessions.first(where: { $0.id == store.selectedSessionID })?.textOnly != true else { return }
        if let selected = store.sessions.first(where: { $0.id == store.selectedSessionID }), selected.canonicalBinding != nil {
            guard let workspace = selected.workspacePath, ManagedConversationCoordinator.scopedWorkspace(workspace) else {
                reportActionError(action: "guardian.enableSync", message: "This conversation began without an explicitly selected project workspace. Home-directory synchronization is blocked. Choose a workspace before the first turn of a new conversation."); return
            }
            guard requireConnected("guardian.enableSync"), let account = guardianAccount else { return }
            conversations.synchronize(selected.id, account: account); return
        }
        guard requireConnected("guardian.enableSync"), connectionBusyReason == nil,
              let operation = modePolicy.begin("Finish choosing a workspace before changing connection mode.", blocksTurns: true) else { return }
        defer { modePolicy.finish(operation); accountChanged() }
        guard let account = guardianAccount, guardianDevice != nil, let index = selectedSessionIndex else {
            reportActionError(action: "guardian", message: "Sign in to Agrippa before enabling sync."); return
        }
        guard mayUseRuntime(store.sessions[index]), store.sessions[index].fork == nil, store.sessions[index].syncAccountID == nil, store.sessions[index].repairTicketID == nil,
              store.runtimeStatuses[store.sessions[index].id]?.active != true else {
            reportActionError(action: "guardian", message: "Choose an idle local conversation without sync enabled."); return
        }
        let sessionID = store.sessions[index].id
        let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false; panel.message = localized("Select the one local workspace to synchronize.", "选择要同步的本地工作区。")
        guard panel.runModal() == .OK, let url = panel.url, guardianAccount == account, connectionReady,
              let index = store.sessions.firstIndex(where: { $0.id == sessionID && mayUseRuntime($0) && !$0.archived && $0.syncAccountID == nil }) else { return }
        store.sessions[index].syncAccountID = account
        store.sessions[index].logicalSessionID = UUID().uuidString
        store.sessions[index].workspacePath = url.standardizedFileURL.path
        store.sessions[index].workspaceID = UUID().uuidString
        hermesGateway.unbind(localID: store.sessions[index].id)
        if store.preferences.notifications {
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        }
        saveStore(); pushState()
    }

    private func refreshGuardian(start: Bool) {
        guard connectionReady, let account = guardianAccount else { return }
        if start {
            guardianRequest("guardian.status", params: [:]) { [weak self] result in
                guard let self else { return }
                if result["error"] == nil { self.acceptGuardianMetadata(result) }
                else { self.reportActionError(action: "guardian", message: "Sync status is unavailable.") }
            }
            return
        }
        let epoch = modePolicy.generation
        hermesGateway.guardianCall("guardian.status") { [weak self] result in
            self?.hermesGateway.deliverToMain {
                guard let self, self.modePolicy.isCurrent(epoch), self.guardianAccount == account,
                      self.store.preferences.connectionMode == .connected, self.modePolicy.transition == nil,
                      self.agrippaConnection.snapshot["status"] as? String == "online" else { return }
                if result["error"] == nil { self.acceptGuardianMetadata(result) }
            }
        }
    }

    private func rescanGuardianExtensions() {
        guard let account = guardianAccount,
              let metadata = syncMetadata["extensions"] as? [String: Any],
              let revision = (metadata["pending_revision"] as? String) ?? (metadata["revision"] as? String),
              revision.count == 64,
              revision.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
            reportActionError(action: "guardian.extensions.rescan", message: "Refresh sync to load the current extension revision first."); return
        }
        guardianRequest("guardian.extensions.rescan", params: ["revision": revision, "retry_incomplete": true]) { [weak self] result in
            guard let self, self.guardianAccount == account else { return }
            if result["error"] != nil {
                self.reportActionError(action: "guardian.extensions.rescan", message: "Extension rescan could not complete. Existing tools are unchanged.")
            }
            self.refreshGuardian(start: false)
        }
    }

    // Never pass unknown backend fields, blobs, paths, or credentials into WebKit.
    private func safeFields(_ object: [String: Any], keys: [String]) -> [String: Any] {
        var safe: [String: Any] = [:]
        for key in keys {
            if let value = object[key] as? String { safe[key] = String(value.prefix(500)) }
            else if let value = object[key] as? NSNumber { safe[key] = value }
        }
        return safe
    }

    private func acceptGuardianMetadata(_ data: [String: Any]) {
        let sessions = ((data["sessions"] as? [[String: Any]]) ?? []).prefix(500).map {
            safeFields($0, keys: ["logical_session_id", "workspace_id", "title", "owner_device", "epoch", "revision", "status", "lease_expires_at_ms", "executor", "runtime_version"])
        }
        let issues = ((data["issues"] as? [[String: Any]]) ?? []).prefix(500).map {
            safeFields($0, keys: ["ticket_id", "title", "device_id", "component", "revision", "status", "summary"])
        }
        let extensions = safeFields(data["extensions"] as? [String: Any] ?? [:], keys: ["revision", "status", "pending_revision", "detail"])
        syncMetadata = ["sessions": Array(sessions), "issues": Array(issues), "extensions": extensions, "status": data["status"] as? String ?? "unknown"]
        for issue in issues {
            guard let id = issue["ticket_id"] as? String, !id.isEmpty, notifiedTickets.insert(id).inserted,
                  store.preferences.notifications, let account = guardianAccount else { continue }
            let content = UNMutableNotificationContent()
            content.title = "Agrippa sync issue"
            content.body = "An extension needs attention. Open Agrippa to review it."
            content.userInfo = ["account_id": account, "ticket_id": id]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "guardian.\(account).\(id)", content: content, trigger: nil))
            UserDefaults.standard.set(Array(notifiedTickets.prefix(500)), forKey: "guardian.notified.\(account)")
        }
        pushState()
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        DispatchQueue.main.async { [weak self] in
            if let self, let account = info["account_id"] as? String, account == self.guardianAccount,
               let ticket = info["ticket_id"] as? String {
                self.guardianRequest("guardian.status", params: [:]) { [weak self] result in
                    guard let self, self.guardianAccount == account, result["error"] == nil else { return }
                    self.acceptGuardianMetadata(result); self.openRepair(ticket)
                }
            }
            completionHandler()
        }
    }

    private func guardianRequest(_ method: String, params: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard requireConnected(method), let environment = secretEnvironment(action: method),
              let token = modePolicy.begin("Wait for the synchronization operation to finish.", blocksTurns: ["guardian.takeover", "guardian.repair", "agrippa.recovery.preview"].contains(method)) else { return }
        let recovery = ["agrippa.recovery.preview", "guardian.takeover"].contains(method)
        if recovery {
            recoveryPhase = method == "guardian.takeover" ? "restoring" : "checking"
            pushState()
        }
        let epoch = modePolicy.generation
        hermesGateway.guardianCall(method, params: params, start: true, configuration: HermesHarnessConfiguration.yaml(store: store), environment: environment) { [weak self] result in
            let valid = self?.hermesGateway.currentCallbackValidator() ?? { false }
            DispatchQueue.main.async {
                guard let self else { return }
                self.modePolicy.finish(token) // Even stale, failed or timed-out requests own this release.
                if recovery { self.recoveryPhase = "" }
                defer { self.pushState(); self.accountChanged() }
                guard valid(), self.modePolicy.isCurrent(epoch), self.store.preferences.connectionMode == .connected,
                      self.agrippaConnection.snapshot["status"] as? String == "online" else { return }
                completion(result)
            }
        }
    }

    private func loadRecoveredTranscript(id: String, runtime: String, account: String, revision: String) {
        guardianRequest("session.history", params: ["session_id": runtime]) { [weak self] result in
            guard let self, self.guardianAccount == account,
                  let i = self.store.sessions.firstIndex(where: { $0.id == id && $0.syncAccountID == account }),
                  self.store.sessions[i].transcriptRevision == revision else { return }
            let existing = self.store.sessions[i]
            let prefix = (existing.fork?.inheritedMessages ?? []) + existing.messages
            let restored = (result["messages"] as? [[String: Any]])?.compactMap { item -> ChatMessage? in
                guard let role = item["role"] as? String, ["user", "assistant"].contains(role),
                      let text = item["text"] as? String,
                      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
                return ChatMessage(role: role, text: text)
            }
            guard let restored, restored.count >= prefix.count,
                  zip(prefix, restored).allSatisfy({ $0.role == $1.role && $0.text == $1.text }) else {
                self.reportActionError(action: "guardian.takeover", message: self.localized(
                    "Project restored. Some earlier messages could not be displayed. You can continue the conversation.",
                    "项目已恢复，部分历史消息暂时无法显示。可以继续对话。"))
                return
            }
            guard restored.count > prefix.count else { return }
            var candidate = self.store
            candidate.sessions[i].messages.append(contentsOf: restored.dropFirst(prefix.count))
            guard self.persistStore(candidate) else { self.storeLoadingFailed = true; return }
            self.store = candidate
            self.pushState()
        }
    }

    private func recoveryAdvice(_ reason: String?) -> String {
        switch reason {
        case "destination":
            return localized("Choose a new folder name in a writable location.", "请在可写位置填写一个尚未使用的新文件夹名称。")
        case "catalog", "snapshot_changed":
            return localized("Refresh the workspace list and check the latest snapshot.", "请刷新工作区列表，核对最新快照后再试。")
        case "no_snapshot":
            return localized("No snapshot is saved yet. Finish syncing on the source device.", "还没有已提交的快照。请先在原设备上完成同步。")
        case "enrollment":
            return localized("Approve this device on a computer that has access to this workspace.", "请在已能访问该工作区的电脑上授权此设备。")
        case "incompatible", "runtime_build":
            return localized("This snapshot requires a compatible Agrippa runtime. Use the same build as the source device.",
                             "此快照需要匹配的 Agrippa 运行环境。请使用与原设备一致的构建版本。")
        case "extensions":
            return localized("The required extension version is not active. Check extension sync first.",
                             "所需的扩展版本尚未启用。请先查看扩展同步状态。")
        case "model_route":
            return localized("Match the original model, provider and endpoint, then try again.",
                             "请核对原会话的模型、服务商和接口地址，确保一致后再试。")
        case "verification", "history":
            return localized("The snapshot could not be verified. Check the connection and sync again on the source device.",
                             "无法核验快照。请检查网络，在原设备上重新同步后再试。")
        case "pending_tools", "nonportable":
            return localized("Some work is still in progress or cannot transfer. Check the last action on the source device before syncing again.",
                             "快照中有未确认或无法迁移的操作。请先在原设备核对最后一次操作，再重新同步。")
        case "lease":
            return localized("Another device still owns this task. Finish work there, wait for it to release the task, then refresh.",
                             "其他设备仍在运行此任务。请先在原设备结束工作，等待释放后刷新。")
        case "claim":
            return localized("Could not confirm ownership. Check whether another device is still working, then refresh.",
                             "未能确认接管。请查看其他设备是否仍在运行此任务，再刷新状态。")
        case "files":
            return localized("File recovery was interrupted. Keep the destination and check disk space before retrying in a new folder.",
                             "文件恢复中断。请保留目标目录，检查可用空间，再使用新目录重试。")
        case "database", "resume":
            return localized("Files were restored but the conversation did not finish opening. Keep the folder and refresh the workspace status.",
                             "文件已恢复，会话尚未成功打开。请保留目录并刷新工作区状态。")
        default:
            return localized("Recovery has no confirmed result. Check the destination and refresh the workspace status before trying again.",
                             "尚未确认恢复结果。请先检查目标目录并刷新工作区状态，再决定是否重试。")
        }
    }

    private func takeOver(_ logicalID: String) {
        guard requireConnected("guardian.takeover"), connectionBusyReason == nil, recoveryPhase.isEmpty,
              let account = guardianAccount,
              let metadata = (syncMetadata["sessions"] as? [[String: Any]])?.first(where: { $0["logical_session_id"] as? String == logicalID }),
              metadata["executor"] as? String == "hermes", metadata["runtime_version"] as? String == "guardian-hermes-snapshot-1",
              let revision = metadata["revision"] as? String, !revision.isEmpty else {
            reportActionError(action: "guardian.takeover", message: recoveryAdvice("catalog")); return
        }
        if let existing = store.sessions.first(where: { $0.id == logicalID }),
           !mayUseRuntime(existing) || existing.followUps != nil || existing.syncAccountID != account {
            reportActionError(action: "guardian.takeover", message: localized(
                "This conversation has a different owner or unsent messages. Check the local conversation first.",
                "本地对话属于其他账户或还有未发送的消息。请先查看本地对话。"))
            return
        }
        guardianRequest("agrippa.recovery.preview", params: ["logical_session_id": logicalID,
                                                              "expected_revision": revision]) { [weak self] result in
            guard let self, self.guardianAccount == account else { return }
            guard let preview = RecoveryPreview.checked(result, session: logicalID, revision: revision) else {
                self.reportActionError(action: "guardian.takeover", message: self.recoveryAdvice(result["recoveryReason"] as? String))
                return
            }
            self.reviewRecovery(preview, metadata: metadata, account: account)
        }
    }

    private func reviewRecovery(_ preview: RecoveryPreview, metadata: [String: Any], account: String) {
        guard connectionReady, guardianAccount == account,
              let operation = modePolicy.begin("Finish workspace recovery before changing connection mode.", blocksTurns: true) else { return }
        defer { modePolicy.finish(operation); accountChanged() }
        let logicalID = preview.logicalSessionId
        let alert = NSAlert()
        let size = ByteCountFormatter.string(fromByteCount: preview.totalBytes, countStyle: .file)
        let ready = preview.blockers.isEmpty
        alert.messageText = ready ? localized("Review this snapshot", "确认要恢复的快照") :
            localized("This snapshot needs attention", "此快照暂时无法恢复")
        let scope = preview.isBranch ? localized("Branch", "分支对话") : localized("Conversation", "对话")
        var lines = [
            "\(scope) · \(preview.revision.prefix(12))",
            localized("\(preview.fileCount) files in \(preview.directoryCount) folders · \(size) · \(preview.excludedCount) excluded",
                      "\(preview.fileCount) 个文件 · \(preview.directoryCount) 个目录 · \(size) · 已排除 \(preview.excludedCount) 项"),
            localized("\(preview.messageCount) stored messages across \(preview.segmentCount) history segments",
                      "\(preview.messageCount) 条存档消息 · \(preview.segmentCount) 段历史"),
        ]
        if ready {
            lines.append(localized("Files, model and runtime checked. New local folder required. Unsaved edits and running processes stay on the source device.",
                                   "文件、模型和运行环境已核对。必须恢复到新目录，未同步的编辑和运行中的进程仍留在原设备。"))
            if preview.requiresExtensions { lines.append(localized("Required extensions match.", "所需扩展版本一致。")) }
        } else { lines += preview.blockers.map { recoveryAdvice($0) } }
        if preview.fileNames.count < preview.fileCount {
            lines.append(localized("Showing the first \(preview.fileNames.count) files below.", "下方展示前 \(preview.fileNames.count) 个文件。"))
        }
        alert.informativeText = lines.joined(separator: "\n\n")
        if !preview.fileNames.isEmpty {
            let list = NSScrollView(frame: NSRect(x: 0, y: 0, width: 384, height: 125))
            list.hasVerticalScroller = true
            list.borderType = .bezelBorder
            let text = NSTextView(frame: list.contentView.bounds)
            text.isEditable = false
            text.isSelectable = true
            text.isVerticallyResizable = true
            text.autoresizingMask = [.width]
            text.textContainer?.widthTracksTextView = true
            text.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
            text.string = preview.fileNames.joined(separator: "\n")
            list.documentView = text
            alert.accessoryView = list
        }
        if ready {
            alert.addButton(withTitle: localized("Choose new folder…", "选取新目录…"))
            alert.addButton(withTitle: localized("Cancel", "取消")).keyEquivalent = "\u{1b}"
        } else { alert.addButton(withTitle: localized("Close", "关闭")) }
        guard alert.runModal() == .alertFirstButtonReturn, ready, connectionReady, guardianAccount == account else { return }
        let panel = NSSavePanel(); panel.message = localized("Choose a new, non-existing destination folder for recovery.", "请为恢复的文件指定一个尚不存在的新文件夹。")
        panel.nameFieldStringValue = "Agrippa Recovery"
        guard panel.runModal() == .OK, let destination = panel.url?.standardizedFileURL,
              guardianAccount == account else { return }
        guard !FileManager.default.fileExists(atPath: destination.path) else {
            reportActionError(action: "guardian.takeover", message: recoveryAdvice("destination"))
            return
        }
        guardianRequest("guardian.takeover", params: ["logical_session_id": logicalID, "cwd": destination.path,
                                                         "expected_revision": preview.revision]) { [weak self] result in
            guard let self, self.guardianAccount == account else { return }
            guard let runtime = result["session_id"] as? String, !runtime.isEmpty else {
                self.reportActionError(action: "guardian.takeover", message: self.recoveryAdvice(result["recoveryReason"] as? String)); return
            }
            // Takeover adopts a canonical mapping under its logical identity.
            // Do not invent a frozen display prefix on another device.
            let id = logicalID
            guard !self.store.sessions.contains(where: { $0.id == id && !self.mayUseRuntime($0) }) else {
                self.reportActionError(action: "guardian.takeover", message: "This canonical identity conflicts with another local profile. No local history was replaced."); return
            }
            let old = self.store.sessions.first(where: { $0.id == id && $0.syncAccountID == account })
            let session = Session(id: id, title: metadata["title"] as? String ?? "Recovered session", pinned: old?.pinned ?? false, archived: false, messages: old?.messages ?? [], syncAccountID: account, logicalSessionID: logicalID, workspacePath: destination.path, workspaceID: metadata["workspace_id"] as? String, runtimeOwner: self.runtimeOwner,
                fork: old?.fork, canonicalBinding: CanonicalBinding(storedSessionID: nil), canonicalParentID: result["parent_conversation_id"] as? String)
            var candidate = self.store
            if let index = candidate.sessions.firstIndex(where: { $0.id == id }) { candidate.sessions[index] = session }
            else { candidate.sessions.insert(session, at: 0) }
            guard self.persistStore(candidate) else { self.storeLoadingFailed = true; return }
            self.store = candidate
            self.hermesGateway.bind(localID: id, runtimeID: runtime)
            self.showSession(id); self.saveStore(); self.pushState(); self.refreshGuardian(start: false)
            self.loadRecoveredTranscript(id: id, runtime: runtime, account: account, revision: session.transcriptRevision)
        }
    }

    private func openRepair(_ ticketID: String) {
        guard requireConnected("guardian.repair"), connectionBusyReason == nil else { return }
        guard let account = guardianAccount,
              (syncMetadata["issues"] as? [[String: Any]])?.contains(where: { $0["ticket_id"] as? String == ticketID }) == true else {
            reportActionError(action: "guardian.repair", message: "This issue is unavailable for the current account. Refresh issues first."); return
        }
        guardianRequest("guardian.repair", params: ["ticket_id": ticketID]) { [weak self] result in
            guard let self, self.guardianAccount == account else { return }
            guard let runtime = result["session_id"] as? String, !runtime.isEmpty else {
                self.reportActionError(action: "guardian.repair", message: "Could not open this isolated repair session."); return
            }
            let id = self.store.sessions.first(where: { $0.repairTicketID == ticketID && $0.syncAccountID == account })?.id ?? self.shortID()
            if !self.store.sessions.contains(where: { $0.id == id }) {
                self.store.sessions.insert(Session(id: id, title: result["title"] as? String ?? "Repair issue", pinned: false, archived: false, messages: [], syncAccountID: account, repairTicketID: ticketID), at: 0)
            }
            self.hermesGateway.bind(localID: id, runtimeID: runtime)
            self.showSession(id); self.saveStore(); self.pushState()
        }
    }

    private func showSession(_ id: String) {
        guard store.sessions.contains(where: { $0.id == id && !$0.archived && mayUseRuntime($0) }) else { return }
        store.selectedSessionID = id; store.selectedSideTaskID = nil
        if !store.openSessionIDs.contains(id) { store.openSessionIDs.append(id) }
        NSApp.activate(ignoringOtherApps: true); window?.makeKeyAndOrderFront(nil)
    }

    private func enrollDevice(_ id: String) {
        guard requireConnected("guardian.enroll"), let operation = modePolicy.begin("Finish device enrollment before changing connection mode.") else { return }
        defer { modePolicy.finish(operation); accountChanged() }
        guard let account = guardianAccount, let devices = agrippaConnection.snapshot["devices"] as? [[String: Any]],
              devices.contains(where: { $0["id"] as? String == id }), id != guardianDevice else { return }
        let alert = NSAlert(); alert.messageText = localized("Approve device recovery keys?", "批准此设备的恢复密钥？")
        alert.informativeText = localized("This authorizes the selected account device to recover encrypted Agrippa data.", "允许选中的账户设备恢复加密的 Agrippa 数据。")
        alert.addButton(withTitle: localized("Approve", "批准")); alert.addButton(withTitle: localized("Cancel", "取消"))
        guard alert.runModal() == .alertFirstButtonReturn, guardianAccount == account else { return }
        guardianRequest("guardian.enroll", params: ["device_id": id]) { [weak self] result in
            guard let self, self.guardianAccount == account else { return }
            if result["error"] != nil { self.reportActionError(action: "guardian.enroll", message: "Device enrollment failed.") }
            self.refreshGuardian(start: false)
        }
    }

    private func configureHermesGateway() {
        hermesGateway.onManagedComplete = { [weak self] metadata, text in self?.hermesGateway.deliverToMain {
            self?.conversations.completed(metadata, text: text)
        }}
        hermesGateway.onRequestCancelled = { [weak self] sessionID, rpcID in self?.hermesGateway.deliverToMain {
            guard let self else { return }
            self.store.pendingApprovals.removeAll { $0.gatewaySessionID == sessionID && $0.gatewayRPCID == rpcID }
            self.saveStore(); self.pushState()
        }}
        hermesGateway.onPrivateCredentials = { [weak self] id, epoch, tokens in
            self?.hermesGateway.deliverToMain { [weak self] in
                self?.acceptRuntimeCredentials(id: id, epoch: epoch, tokens: tokens)
            }
        }
        hermesGateway.onSyncRequest = { [weak self] account, device, operation, payload, completion in
            let epoch = self?.transportFence.current
            self?.hermesGateway.deliverToMain {
                guard let self, epoch == self.transportFence.current, self.connectionReady, self.guardianAccount == account, self.guardianDevice == device else { completion(["ok": false, "result": [:], "error": "Account changed"]); return }
                self.agrippaConnection.performSync(operation: operation, payload: payload, completion: completion)
            }
        }
        hermesGateway.onGuardianUpdate = { [weak self] account, payload in
            let epoch = self?.transportFence.current
            self?.hermesGateway.deliverToMain {
                guard let self, epoch == self.transportFence.current, self.connectionReady, self.guardianAccount == account else { return }
                self.acceptGuardianMetadata(payload)
            }
        }
        hermesGateway.onStatus = { [weak self] sessionID, kind, text in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(sessionID) else { return }
            let normalizedKind: String
            switch kind {
            case "process", "goal", "loop", "lifecycle", "status": normalizedKind = "thinking"
            default: normalizedKind = kind
            }
            self.setRuntimeStatus(sessionID: sessionID, phase: normalizedKind, detail: text)
            self.pushState()
        }}
        hermesGateway.onDelta = { [weak self] sessionID, text in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(sessionID) else { return }
            self.setRuntimeStatus(sessionID: sessionID, phase: "writing", detail: "Writing response")
            if let index = self.store.sessions.firstIndex(where: { $0.id == sessionID }) {
                DesktopTranscript.receive(&self.store.sessions[index].messages, text: text, delta: true)
            } else if let index = self.store.sideTasks.firstIndex(where: { $0.id == sessionID }) {
                DesktopTranscript.receive(&self.store.sideTasks[index].transcript, text: text, delta: true)
            }
            self.pushState()
        }}
        hermesGateway.onComplete = { [weak self] sessionID, text in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(sessionID) else { return }
            if self.conversations.isManagedTurn(sessionID) { self.conversations.unknownTurn(sessionID); return }
            self.finishTurn(sessionID)
            self.setRuntimeStatus(sessionID: sessionID, phase: "ready", detail: "Response complete", active: false)
            if let index = self.store.sessions.firstIndex(where: { $0.id == sessionID }) {
                DesktopTranscript.receive(&self.store.sessions[index].messages, text: text, delta: false)
            } else if let index = self.store.sideTasks.firstIndex(where: { $0.id == sessionID }) {
                DesktopTranscript.receive(&self.store.sideTasks[index].transcript, text: text, delta: false)
                if self.store.sideTasks[index].state == "summarizing" {
                    if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                       self.store.sessions.contains(where: { $0.id == self.store.sideTasks[index].sessionID && !$0.archived }) {
                        let completedTask = self.store.sideTasks[index]
                        self.store.sideTasks[index].state = "merged"
                        self.store.sideTasks[index].transcript.append(ChatMessage(role: "system", text: "Handoff merged into the main conversation."))
                        self.mergeSideTaskHandoff(completedTask, summary: text)
                        if self.store.selectedSideTaskID == sessionID { self.store.selectedSideTaskID = nil }
                    } else {
                        self.store.sideTasks[index].state = "completed"
                        self.store.sideTasks[index].transcript.append(ChatMessage(role: "system", text: "Handoff was empty or its parent conversation is unavailable. Retry after checking the conversation."))
                    }
                } else if self.store.sideTasks[index].state == "ending" {
                    // The just-finished turn is no longer live, even when a
                    // deferred identity change prevents starting its handoff.
                    self.store.sideTasks[index].state = "completed"
                    self.beginSideTaskHandoff(sessionID)
                } else {
                    self.store.sideTasks[index].state = "completed"
                }
            }
            self.saveStore(); self.pushState(); self.accountChanged()
        }}
        hermesGateway.onTool = { [weak self] sessionID, type, name, payload in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(sessionID) else { return }
            let status = self.toolStatusDetail(name: name, payload: payload)
            if type == "tool.complete" {
                self.setRuntimeStatus(sessionID: sessionID, phase: "thinking", detail: "Thinking after \(name)")
                self.recordActivity(tool: name, summary: payload["summary"] as? String ?? status.detail, state: "completed")
            } else {
                self.setRuntimeStatus(sessionID: sessionID, phase: status.phase, detail: status.detail)
                self.recordActivity(tool: name, summary: status.detail, state: "running")
            }
            self.saveStore(); self.pushState()
        }}
        hermesGateway.onFailure = { [weak self] sessionID, message in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(sessionID) else { return }
            if self.conversations.isManagedTurn(sessionID) {
                self.conversations.unknownTurn(sessionID)
                self.setRuntimeStatus(sessionID: sessionID, phase: "error", detail: "Outcome unresolved. Check saved operation status; do not resend.", active: false)
                self.pushState(); return
            }
            self.finishTurn(sessionID)
            self.setRuntimeStatus(sessionID: sessionID, phase: "error", detail: message, active: false)
            if let index = self.store.sessions.firstIndex(where: { $0.id == sessionID }) {
                DesktopTranscript.interrupt(&self.store.sessions[index].messages)
            }
            if let taskIndex = self.store.sideTasks.firstIndex(where: { $0.id == sessionID }) {
                DesktopTranscript.interrupt(&self.store.sideTasks[taskIndex].transcript)
                // A failed handoff remains retryable rather than stranding the
                // side task in its disabled “summarizing” state.
                if self.store.sideTasks[taskIndex].state == "summarizing",
                   self.store.sideTasks[taskIndex].transcript.last?.role == "assistant" {
                    self.store.sideTasks[taskIndex].transcript.removeLast()
                }
                if ["summarizing", "ending", "running", "intervened"].contains(self.store.sideTasks[taskIndex].state) { self.store.sideTasks[taskIndex].state = "completed" }
                self.store.sideTasks[taskIndex].transcript.append(ChatMessage(role: "system", text: "Agrippa Harness: \(message)"))
                self.saveStore(); self.pushState()
            } else {
                self.appendToSession(sessionID, role: "system", text: "Agrippa Harness: \(message)")
            }
            self.accountChanged()
        }}
        hermesGateway.onApproval = { [weak self] approval in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(approval.sessionID) else { return }
            let id = self.shortID()
            self.setRuntimeStatus(sessionID: approval.sessionID, phase: "waiting", detail: approval.command.isEmpty ? "Waiting for your approval" : approval.command)
            self.store.pendingApprovals.append(PendingCommandApproval(id: id, command: approval.command, context: "Requested by Agrippa session \(approval.sessionID).", reason: approval.description, reviewerFailure: nil, gatewaySessionID: approval.sessionID, gatewayRequestID: approval.requestID, gatewayRPCID: approval.rpcID))
            self.recordActivity(tool: "approval", summary: "Agrippa requires approval: \(approval.command)", state: "waiting")
            self.saveStore(); self.pushState()
        }}
    }

    private func secretEnvironment(action: String) -> [String: String]? {
        do { return try hermesSecretEnvironment() }
        catch {
            let message: String
            if error is ConflictingCodexAccounts {
                message = "This runtime supports one Codex account at a time. Use the same Codex account across execution and approval-reviewer routes. Your saved routing was not changed."
            } else if error is MissingProviderCredential {
                message = "Reconnect the model account or re-enter its API key in Settings → Providers. Existing models and routing were kept."
            } else { message = CredentialVault.message(for: error) }
            reportActionError(action: action, message: message)
            pushState(); return nil
        }
    }

    private func hermesSecretEnvironment() throws -> [String: String] {
        var environment: [String: String] = [:]
        let routes = HermesHarnessConfiguration.executionRoutes(store: store) + HermesHarnessConfiguration.approvalRoutes(store: store)
        // One Codex auth context per child. Never silently run another account's
        // fallback/reviewer with the first account's credentials.
        let codexIDs = Set(routes.filter { $0.provider.adapter == "openai_codex" }.map { $0.provider.id })
        guard codexIDs.count <= 1 else { throw ConflictingCodexAccounts() }
        var seen = Set<String>()
        for provider in routes.map(\.provider) where (provider.kind != "local" || provider.hasCredential == true) && seen.insert(provider.id).inserted {
            if let secret = try loadProviderSecret(id: provider.id), !secret.isEmpty {
                if provider.adapter == "openai_codex" {
                    let epoch = providerCredentialEpochs[provider.id] ?? UUID().uuidString
                    providerCredentialEpochs[provider.id] = epoch
                    environment["GUARDIAN_HARNESS_CODEX_TOKENS"] = secret
                    environment["GUARDIAN_HARNESS_CODEX_PROVIDER_ID"] = provider.id
                    environment["GUARDIAN_HARNESS_CODEX_CREDENTIAL_EPOCH"] = epoch
                } else {
                    environment[HermesHarnessConfiguration.keyEnvironmentName(for: provider.id)] = secret
                }
            } else if provider.adapter == "openai_codex" || provider.hasCredential == true {
                throw MissingProviderCredential()
            }
        }
        return environment
    }
    private struct MissingProviderCredential: Error {}
    private struct ConflictingCodexAccounts: Error {}

    private func acceptRuntimeCredentials(id: String, epoch: String, tokens: [String: Any]) {
        guard providerCredentialEpochs[id] == epoch,
              store.providers.contains(where: { $0.id == id && $0.adapter == "openai_codex" }),
              let access = tokens["access_token"] as? String, !access.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: tokens), data.count <= 65_536,
              let secret = String(data: data, encoding: .utf8) else { return }
        do {
            // Retain this process's epoch across rotations, but publish cache
            // only after the encrypted atomic write succeeds.
            try credentialVault.saveProvider(id, secret: secret)
            providerSecrets[id] = secret
        } catch {
            providerCredentialEpochs[id] = nil
            hermesGateway.stop()
            reportActionError(action: "provider.credentials", message: "Refreshed model credentials could not be saved securely. The runtime was stopped. Check secure storage and reconnect the account before continuing.")
            pushState()
        }
    }
    private func visibleStore() -> DesktopStore {
        var visible = store
        visible.sessions = store.sessions.filter { mayUseRuntime($0) }
        visible.memories = store.memories.filter { ($0.owner ?? "local") == runtimeOwner }
        visible.skills = store.skills.filter { ($0.owner ?? "local") == runtimeOwner }
        visible.hatchReceipts = store.hatchReceipts.filter { $0.owner == runtimeOwner }
        visible.conversationIntents = store.conversationIntents.filter { $0.owner == runtimeOwner }
        let visibleIDs = Set(visible.sessions.map(\.id))
        visible.sideTasks = store.sideTasks.filter { visibleIDs.contains($0.sessionID) }
        let allowedIDs = visibleIDs.union(visible.sideTasks.map(\.id))
        visible.runtimeStatuses = store.runtimeStatuses.filter { allowedIDs.contains($0.key) }
        visible.pendingApprovals = store.pendingApprovals.filter { approval in
            guard let id = approval.gatewaySessionID else { return false }
            return allowedIDs.contains(id)
        }
        visible.openSessionIDs = visible.openSessionIDs.filter { visibleIDs.contains($0) }
        if !visibleIDs.contains(visible.selectedSessionID) { visible.selectedSessionID = "" }
        if !visible.sideTasks.contains(where: { $0.id == visible.selectedSideTaskID }) { visible.selectedSideTaskID = nil }
        return visible
    }

    private var connectionState: [String: Any] {
        var transition: [String: Any] = ["pending": modePolicy.transition != nil]
        if let reason = connectionBusyReason { transition["busyReason"] = reason }
        return ["mode": store.preferences.connectionMode.rawValue, "transition": transition,
                "runtimeOwner": runtimeOwner, "pairedChat": companion.active, "recoveryPhase": recoveryPhase, "agrippa": agrippaConnection.snapshot, "guardian": syncMetadata,
                "credentialVault": credentialVault.snapshot,
                "modelRefresh": modelRefreshState, "modelComparison": modelComparisonState, "codexVersion": codexVersionState]
    }

    private func pushState() {
        let encoder = JSONEncoder(); guard let data = try? encoder.encode(visibleStore()), let state = String(data: data, encoding: .utf8) else { return }
        let connection = connectionState
        let connectionData = (try? JSONSerialization.data(withJSONObject: connection)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        webView?.evaluateJavaScript("window.guardian?.receive(\(state), \(connectionData));")
    }

    #if GUARDIAN_MODE_TESTS
    // Tests instantiate the actual AppDelegate without NSApplication/WKWebView,
    // injecting storage and OS boundaries, never launching the user's profile.
    func startForTesting() {
        precondition(persistBoundary != nil)
        restoreLoadedStore(store); configureHermesGateway(); startConnectionServices()
    }
    var suppressCodexSignInForTesting = false
    var stateForTesting: DesktopStore { store }
    var visibleForTesting: DesktopStore { visibleStore() }
    var connectionForTesting: [String: Any] { connectionState }
    var errorsForTesting: [(String, String)] { actionErrors }
    func textForTesting(_ request: CompanionRequest) -> CompanionReply {
        precondition(persistBoundary != nil)
        return textRequest(request)
    }
    func refreshForTesting() { refreshGuardian(start: false) }
    func seedProviderSecretForTesting(_ id: String) { providerSecrets[id] = "synthetic-provider-secret" }
    func prepareCredentialsForTesting() { precondition(persistBoundary != nil); prepareSavedProviderCredentials() }
    func runtimeSecretsForTesting() -> [String: String]? { precondition(persistBoundary != nil); return secretEnvironment(action: "test.runtime") }
    func configureRuntimeCallbacksForTesting() { precondition(persistBoundary != nil); configureHermesGateway() }
    func loadStoreDataForTesting(_ data: Data) -> Bool {
        precondition(persistBoundary != nil)
        return installStoreData(data)
    }
    func exchangeCodexForTesting(_ id: String) {
        precondition(persistBoundary != nil)
        let operation = UUID(); codexSignInOperations[id] = operation
        exchangeCodexCode(providerID: id, operation: operation, authorizationCode: "synthetic-code", verifier: "synthetic-verifier")
    }
    #endif

    private func saveProviderSecret(id: String, secret: String) throws {
        try credentialVault.saveProvider(id, secret: secret)
        providerSecrets[id] = secret
        providerCredentialEpochs[id] = UUID().uuidString
    }
    private func deleteProviderSecret(id: String) throws {
        try credentialVault.deleteProvider(id)
        providerSecrets[id] = nil
        providerCredentialEpochs[id] = nil
    }
    private func loadProviderSecret(id: String) throws -> String? {
        if let boundary = modelCredentialBoundary { return boundary(id) }
        if let secret = providerSecrets[id] { return secret }
        let secret = try credentialVault.readProvider(id)
        if let secret { providerSecrets[id] = secret }
        return secret
    }
    private func prepareSavedProviderCredentials() {
        guard store.providers.contains(where: { $0.kind != "local" || $0.hasCredential == true }) else { return }
        // Silent probe only: first-use creation/interactive consent is exclusively
        // the explicit authorize action. Failure is shown in the settings notice.
        do { try credentialVault.prepare() } catch { }
    }

    private func prepareCredentialStorage(action: String) -> Bool {
        do { try credentialVault.prepare(); return true }
        catch {
            reportActionError(action: action, message: CredentialVault.message(for: error))
            pushState(); return false
        }
    }
}
