import AppKit
import Foundation
import LocalAuthentication
import Security
import WebKit
import UserNotifications

struct ChatMessage: Codable { let role: String; let text: String }

struct Session: Codable, Identifiable {
    var id: String
    var title: String
    var pinned: Bool
    var archived: Bool
    var messages: [ChatMessage]
    var syncAccountID: String? = nil
    var logicalSessionID: String? = nil
    var workspacePath: String? = nil
    var workspaceID: String? = nil
    var repairTicketID: String? = nil
    // Legacy unsynchronized conversations belong to the signed-out local profile.
    var runtimeOwner: String? = nil
}

struct SideTask: Codable, Identifiable {
    var id: String
    var sessionID: String
    var title: String
    var state: String
    var transcript: [ChatMessage]
}

struct ProviderConfig: Codable, Identifiable {
    var id: String
    var kind: String
    var adapter: String
    var title: String
    var endpoint: String
    var paused: Bool
    var models: [String]
    var lastRefresh: String
    var authCode: String?
    var authURL: String?
}

struct PendingCommandApproval: Codable, Identifiable {
    var id: String
    var command: String
    var context: String
    var reason: String
    var reviewerFailure: String?
    var gatewaySessionID: String?
    var gatewayRequestID: String?
    var gatewayRPCID: String?
}

struct AgentMemory: Codable, Identifiable {
    var id: String
    var text: String
    var createdAt: String
}

/// A durable, human-editable instruction. Skills are data, never executable code:
/// they only become model context when enabled and still cannot bypass approvals.
struct AgentSkill: Codable, Identifiable {
    var id: String
    var name: String
    var content: String
    var enabled: Bool
    var usageCount: Int
    var updatedAt: String
}

struct AgentCapabilities: Codable {
    var files: Bool = true
    var terminal: Bool = true
    var memory: Bool = true
    var skills: Bool = true
}

struct AgentActivity: Codable, Identifiable {
    var id: String
    var tool: String
    var summary: String
    var state: String
    var createdAt: String
}

/// A session-local harness status rendered beneath the latest model output.
/// It is keyed by Guardian's local session/side-task ID, never a runtime ID.
struct ModelRuntimeStatus: Codable {
    var phase: String
    var detail: String
    var active: Bool
    var updatedAt: String
    var startedAt: String? = nil
    var steps: [ModelProcessStep]? = nil
}

struct ModelProcessStep: Codable, Identifiable {
    var id: String
    var phase: String
    var detail: String
    var active: Bool
    var createdAt: String
}

struct DesktopStore: Codable {
    var sessions: [Session]
    var selectedSessionID: String
    var openSessionIDs: [String]
    var sideTasks: [SideTask]
    var selectedSideTaskID: String?
    var providers: [ProviderConfig]
    var modelHierarchy: [String]
    var preferences: AppPreferences
    var memories: [AgentMemory]
    var skills: [AgentSkill]
    var capabilities: AgentCapabilities
    var activities: [AgentActivity]
    var pendingApprovals: [PendingCommandApproval]
    var runtimeStatuses: [String: ModelRuntimeStatus]

    private enum CodingKeys: String, CodingKey { case sessions, selectedSessionID, openSessionIDs, sideTasks, selectedSideTaskID, providers, modelHierarchy, preferences, memories, skills, capabilities, activities, pendingApprovals, runtimeStatuses }
    init(sessions: [Session], selectedSessionID: String, openSessionIDs: [String], sideTasks: [SideTask], selectedSideTaskID: String?, providers: [ProviderConfig], modelHierarchy: [String], preferences: AppPreferences, memories: [AgentMemory] = [], skills: [AgentSkill] = [], capabilities: AgentCapabilities = AgentCapabilities(), activities: [AgentActivity] = [], pendingApprovals: [PendingCommandApproval] = [], runtimeStatuses: [String: ModelRuntimeStatus] = [:]) {
        self.sessions = sessions; self.selectedSessionID = selectedSessionID; self.openSessionIDs = openSessionIDs; self.sideTasks = sideTasks; self.selectedSideTaskID = selectedSideTaskID; self.providers = providers; self.modelHierarchy = modelHierarchy; self.preferences = preferences; self.memories = memories; self.skills = skills; self.capabilities = capabilities; self.activities = activities; self.pendingApprovals = pendingApprovals; self.runtimeStatuses = runtimeStatuses
    }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let decodedSessions = try values.decodeIfPresent([Session].self, forKey: .sessions) ?? DesktopStore.defaultValue.sessions
        sessions = decodedSessions
        selectedSessionID = try values.decodeIfPresent(String.self, forKey: .selectedSessionID) ?? decodedSessions.first?.id ?? "main"
        openSessionIDs = try values.decodeIfPresent([String].self, forKey: .openSessionIDs) ?? [selectedSessionID]
        let availableSessionIDs = Set(decodedSessions.filter { !$0.archived }.map(\.id))
        openSessionIDs = openSessionIDs.filter { availableSessionIDs.contains($0) }
        if openSessionIDs.isEmpty { openSessionIDs = [selectedSessionID] }
        sideTasks = try values.decodeIfPresent([SideTask].self, forKey: .sideTasks) ?? []
        selectedSideTaskID = try values.decodeIfPresent(String.self, forKey: .selectedSideTaskID)
        providers = try values.decodeIfPresent([ProviderConfig].self, forKey: .providers) ?? []
        modelHierarchy = try values.decodeIfPresent([String].self, forKey: .modelHierarchy) ?? []
        preferences = try values.decodeIfPresent(AppPreferences.self, forKey: .preferences) ?? AppPreferences()
        if preferences.approvalReviewerHierarchy.isEmpty,
           let legacyReviewer = preferences.commandReviewerModel,
           !legacyReviewer.isEmpty {
            preferences.approvalReviewerHierarchy = [legacyReviewer]
        }
        memories = try values.decodeIfPresent([AgentMemory].self, forKey: .memories) ?? []
        skills = try values.decodeIfPresent([AgentSkill].self, forKey: .skills) ?? []
        capabilities = try values.decodeIfPresent(AgentCapabilities.self, forKey: .capabilities) ?? AgentCapabilities()
        activities = try values.decodeIfPresent([AgentActivity].self, forKey: .activities) ?? []
        pendingApprovals = try values.decodeIfPresent([PendingCommandApproval].self, forKey: .pendingApprovals) ?? []
        runtimeStatuses = try values.decodeIfPresent([String: ModelRuntimeStatus].self, forKey: .runtimeStatuses) ?? [:]
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, UNUserNotificationCenterDelegate {
    private let keychainService = "dev.guardian.desktop"
    private var window: NSWindow!
    private var webView: WKWebView!
    private var bundledUIURL: URL?
    private var store = DesktopStore.defaultValue
    private var codexDeviceSessions: [String: (deviceAuthID: String, userCode: String, interval: TimeInterval)] = [:]
    // Keychain access is deliberately kept off the send path. Unsigned development
    // builds can otherwise trigger an authorization sheet for every message.
    private var providerSecrets: [String: String] = [:]
    private let hermesGateway: HermesGateway
    private let agrippaConnection: AgrippaConnection
    private let persistBoundary: ((DesktopStore) throws -> Void)?
    private let modelCredentialBoundary: ((String) -> String?)?
    private let modelNetworkBoundary: (URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void
    private var modelRefreshOperations: [String: UUID] = [:]
    private var modelRefreshState: [String: [String: String]] = [:]
    private let modePolicy = GuardianModePolicy()
    private let transportFence = GuardianCallbackFence()
    private var turnOperations: [String: UUID] = [:]
    private var transportWasOnline = false
    private var transportIdentity = ""
    private var actionErrors: [(String, String)] = []
    init(store: DesktopStore = .defaultValue, gateway: HermesGateway = HermesGateway(),
         agrippa: AgrippaConnection = AgrippaConnection(), persist: ((DesktopStore) throws -> Void)? = nil,
         modelCredential: ((String) -> String?)? = nil,
         modelNetwork: @escaping (URLRequest, @escaping (Data?, URLResponse?, Error?) -> Void) -> Void = { request, completion in
             URLSession.shared.dataTask(with: request, completionHandler: completion).resume()
         }) {
        self.store = store; self.hermesGateway = gateway; self.agrippaConnection = agrippa
        self.persistBoundary = persist
        self.modelCredentialBoundary = modelCredential; self.modelNetworkBoundary = modelNetwork
        super.init()
    }
    private var guardianAccount: String?
    private var guardianDevice: String?
    private var syncMetadata: [String: Any] = ["sessions": [], "issues": [], "extensions": [:], "status": "offline"]
    private var notifiedTickets = Set<String>()
    private var syncTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        loadStore()
        configureHermesGateway()
        normalizeSelection()
        installMainMenu()
        let controller = WKUserContentController()
        controller.add(self, name: "guardian")
        let config = WKWebViewConfiguration()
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
        window.title = "Guardian"
        window.minSize = NSSize(width: 720, height: 500)
        window.contentView = webView
        window.center()
        window.makeKeyAndOrderFront(nil)
        guard let url = Bundle.main.url(forResource: "GuardianUI", withExtension: "html") else { return }
        bundledUIURL = url.standardizedFileURL
        webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        UNUserNotificationCenter.current().delegate = self
        syncTimer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in self?.refreshGuardian(start: false) }
        startConnectionServices()
    }

    func applicationWillTerminate(_ notification: Notification) {
        agrippaConnection.stop()
        hermesGateway.stop()
    }

    private func isBundledUIURL(_ url: URL?) -> Bool {
        guard let url, let bundled = bundledUIURL, url.isFileURL else { return false }
        return url.standardizedFileURL.path == bundled.path
    }

    private func openExternalIfAllowed(_ url: URL?) {
        guard let url, let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) else { return }
        NSWorkspace.shared.open(url)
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

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { pushState() }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = "Guardian"
        alert.informativeText = message
        alert.addButton(withTitle: "Confirm")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = "Guardian"
        alert.informativeText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn ? field.stringValue : nil)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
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
        if action == "connection.setMode" { setConnectionMode(payload["mode"] as? String); return }
        if action.hasPrefix("agrippa.") {
            performTransportAction(String(action.dropFirst("agrippa.".count)), payload: payload); return
        }
        if action.hasPrefix("guardian."), action != "guardian.notifications", !requireConnected(action) { return }
        if modePolicy.transition != nil, ["message.send", "task.start", "task.message", "task.end", "session.new", "session.duplicate"].contains(action) {
            reportActionError(action: action, message: modePolicy.busyReason ?? "Connection change in progress."); return
        }
        switch action {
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
            updateSession(payload) { $0.archived.toggle() }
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
        case "message.send":
            sendMainMessage(string(payload, "text"))
        case "command.approve":
            resolveCommandApproval(id: string(payload, "id"), approved: true)
        case "command.reject":
            resolveCommandApproval(id: string(payload, "id"), approved: false)
        case "memory.add":
            let text = string(payload, "text").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { remember(text) }
        case "memory.delete":
            store.memories.removeAll { $0.id == string(payload, "id") }
        case "memory.update":
            let text = string(payload, "text").trimmingCharacters(in: .whitespacesAndNewlines)
            if let index = store.memories.firstIndex(where: { $0.id == string(payload, "id") }), !text.isEmpty {
                store.memories[index].text = String(text.prefix(2_000))
                store.memories[index].createdAt = ISO8601DateFormatter().string(from: Date())
            }
        case "skill.save":
            saveSkill(payload)
        case "skill.toggle":
            if let index = store.skills.firstIndex(where: { $0.id == string(payload, "id") }) { store.skills[index].enabled.toggle() }
        case "skill.delete":
            store.skills.removeAll { $0.id == string(payload, "id") }
        case "capability.toggle":
            switch string(payload, "name") {
            case "files": store.capabilities.files.toggle()
            case "terminal": store.capabilities.terminal.toggle()
            case "memory": store.capabilities.memory.toggle()
            case "skills": store.capabilities.skills.toggle()
            default: break
            }
        case "task.start":
            startSideTask(string(payload, "title"), sessionID: string(payload, "sessionID"))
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
        case "provider.delete":
            deleteProvider(string(payload, "id"))
        case "provider.refresh":
            refreshLocalModels(id: string(payload, "id"))
        case "models.refresh":
            refreshLocalModels()
        case "provider.connect":
            startCodexDeviceCode(providerID: string(payload, "id"))
        case "model.enable":
            enableModel(string(payload, "model"), at: payload["index"] as? Int)
        case "model.disable":
            store.modelHierarchy.removeAll { $0 == string(payload, "model") }
        case "model.reorder":
            reorderModel(from: payload["from"] as? Int, to: payload["to"] as? Int)
        case "approvalReviewer.enable":
            enableApprovalReviewer(string(payload, "model"), at: payload["index"] as? Int)
        case "approvalReviewer.disable":
            store.preferences.approvalReviewerHierarchy.removeAll { $0 == string(payload, "model") }
        case "approvalReviewer.reorder":
            reorderApprovalReviewer(from: payload["from"] as? Int, to: payload["to"] as? Int)
        case "preference.update":
            updatePreferences(payload)
        default:
            if !action.isEmpty { reportActionError(action: action, message: "Unsupported action") }
        }
        saveStore()
        pushState()
    }

    private func installMainMenu() {
        let menuBar = NSMenu()

        let appItem = NSMenuItem()
        menuBar.addItem(appItem)
        let appMenu = NSMenu(title: "Guardian")
        appMenu.addItem(withTitle: "Quit Guardian", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let fileItem = NSMenuItem()
        menuBar.addItem(fileItem)
        let fileMenu = NSMenu(title: "File")
        let newSession = NSMenuItem(title: "New Session", action: #selector(createNewSessionFromMenu(_:)), keyEquivalent: "n")
        newSession.target = self
        fileMenu.addItem(newSession)
        fileMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        fileItem.submenu = fileMenu

        let editItem = NSMenuItem()
        menuBar.addItem(editItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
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

    private func createNewSession() {
        guard modePolicy.transition == nil else { return }
        // One blank, non-archived conversation is enough: New session and ⌘N
        // both return to it instead of accumulating empty tabs.
        if let empty = store.sessions.first(where: { !$0.archived && $0.messages.isEmpty && $0.syncAccountID == nil && $0.repairTicketID == nil && mayUseRuntime($0) }) {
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

    private func sendMainMessage(_ text: String) {
        guard mayStartTurn("message.send") else { return }
        guard !text.isEmpty, let index = selectedSessionIndex else { return }
        guard mayUseRuntime(store.sessions[index]) else {
            reportActionError(action: "message.send", message: "This conversation belongs to another runtime profile. Switch accounts or start a new conversation."); return
        }
        guard store.runtimeStatuses[store.sessions[index].id]?.active != true else {
            reportActionError(action: "message.send", message: "Wait for this conversation's current turn to finish."); return
        }
        store.sessions[index].runtimeOwner = runtimeOwner
        if let owner = store.sessions[index].syncAccountID, owner != guardianAccount {
            reportActionError(action: "message.send", message: "Sign in to the account that owns this session."); return
        }
        store.sessions[index].messages.append(ChatMessage(role: "user", text: text))
        guard activeModel() != nil else {
            store.sessions[index].messages.append(ChatMessage(role: "assistant", text: "Add a provider account or API endpoint in Settings → Providers, refresh its models, then add one to the model hierarchy."))
            return
        }
        let sessionID = store.sessions[index].id
        setRuntimeStatus(sessionID: sessionID, phase: "thinking", detail: "Thinking")
        saveStore(); pushState()
        let history = Array(store.sessions[index].messages.dropLast())
        let selected = store.sessions[index]
        let sync: HermesGateway.SyncSession? = {
            guard selected.repairTicketID == nil, let account = selected.syncAccountID,
                  let logical = selected.logicalSessionID, let cwd = selected.workspacePath else { return nil }
            return HermesGateway.SyncSession(accountID: account, logicalID: logical, cwd: cwd, workspaceID: selected.workspaceID)
        }()
        guard selected.syncAccountID == nil || selected.repairTicketID != nil || sync != nil else {
            setRuntimeStatus(sessionID: sessionID, phase: "error", detail: "Synchronized workspace mapping is incomplete; recovery is required.", active: false)
            saveStore(); pushState(); return
        }
        trackTurn(sessionID)
        hermesGateway.submit(localSessionID: sessionID, title: selected.title, priorMessages: history, prompt: text,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment(),
                            sync: sync, requiresExistingRuntime: selected.repairTicketID != nil)
    }

    private func generateSessionTitleIfNeeded(sessionID: String, provider: ProviderConfig, model: String, prompt: String) {
        guard let index = store.sessions.firstIndex(where: { $0.id == sessionID }), ["Untitled", "New session"].contains(store.sessions[index].title) else { return }
        let titleMessages = [
            ChatMessage(role: "system", text: "Create a concise 3 to 7 word title for this conversation. Return only the title, without quotes or punctuation."),
            ChatMessage(role: "user", text: prompt)
        ]
        // Hermes maintains a session title itself. Guardian deliberately avoids a
        // second direct provider request here, which used to bypass the harness.
        _ = (provider, model, titleMessages, sessionID)
    }

    private func startSideTask(_ title: String, sessionID: String) {
        guard mayStartTurn("task.start") else { return }
        guard !title.isEmpty, sessionID == store.selectedSessionID,
              let session = store.sessions.first(where: { $0.id == sessionID && !$0.archived }), mayUseRuntime(session) else { return }
        if let index = store.sessions.firstIndex(where: { $0.id == sessionID }) {
            store.sessions[index].runtimeOwner = runtimeOwner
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
        store.sideTasks.insert(task, at: 0)
        store.selectedSideTaskID = task.id
        setRuntimeStatus(sessionID: task.id, phase: "thinking", detail: "Thinking")
        guard activeModel() != nil else {
            if let index = store.sideTasks.firstIndex(where: { $0.id == task.id }) {
                store.sideTasks[index].state = "needs model"
                setRuntimeStatus(sessionID: task.id, phase: "needs model", detail: "Configure a model to continue", active: false)
                store.sideTasks[index].transcript.append(ChatMessage(role: "system", text: "No active model is available. Add a provider model to the hierarchy, then message this side task to continue."))
            }
            return
        }
        trackTurn(task.id)
        hermesGateway.submit(localSessionID: task.id, title: task.title, priorMessages: Array(task.transcript.dropLast()), prompt: task.transcript.last?.text ?? task.title,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment(), isolatedToConversation: true)
    }

    private func sendTaskMessage(id: String, text: String) {
        guard mayStartTurn("task.message") else { return }
        guard !text.isEmpty, let index = store.sideTasks.firstIndex(where: { $0.id == id }) else { return }
        guard store.sideTasks[index].sessionID == store.selectedSessionID,
              store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived && mayUseRuntime($0) }),
              !["running", "intervened", "ending", "summarizing", "merged"].contains(store.sideTasks[index].state) else { return }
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
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment(), isolatedToConversation: true)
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
        guard mayStartTurn("task.end") else { return }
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
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment(), isolatedToConversation: true)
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
        store.sessions.removeAll { $0.id == id }
        store.sideTasks.removeAll { $0.sessionID == id }
        if !store.sideTasks.contains(where: { $0.id == store.selectedSideTaskID }) { store.selectedSideTaskID = nil }
        store.openSessionIDs.removeAll { openID in
            openID == id || !store.sessions.contains(where: { $0.id == openID && !$0.archived && mayUseRuntime($0) })
        }
        if store.sessions.isEmpty { createNewSession(); return }
        if !store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived && mayUseRuntime($0) }) {
            if let next = store.openSessionIDs.first ?? store.sessions.first(where: { !$0.archived && mayUseRuntime($0) })?.id {
                store.selectedSessionID = next
                store.selectedSideTaskID = nil
            } else { createNewSession(); return }
        }
        if store.openSessionIDs.isEmpty { store.openSessionIDs = [store.selectedSessionID] }
    }

    private func duplicateSession(_ id: String) {
        guard let source = store.sessions.first(where: { $0.id == id && mayUseRuntime($0) }) else { return }
        let copy = Session(id: shortID(), title: source.title + " copy", pinned: false, archived: false, messages: source.messages, runtimeOwner: source.runtimeOwner ?? source.syncAccountID.map { "https://agrippa.wh1spered.com|" + $0 } ?? "local")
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
        if let apiKey = payload["apiKey"] as? String, !apiKey.isEmpty { saveProviderSecret(id: id, secret: apiKey) }
        let provider = ProviderConfig(id: id, kind: kind, adapter: adapter, title: title, endpoint: endpoint, paused: false, models: [], lastRefresh: kind == "subscription" ? "Awaiting sign-in" : "Not refreshed")
        store.providers.append(provider)
        return provider
    }

    private func updateProvider(_ payload: [String: Any], _ change: (inout ProviderConfig) -> Void) {
        guard let index = store.providers.firstIndex(where: { $0.id == string(payload, "id") }) else { return }
        change(&store.providers[index])
    }

    private func deleteProvider(_ id: String) {
        invalidateModelRefresh(id)
        store.providers.removeAll { $0.id == id }
        store.modelHierarchy.removeAll { $0.hasPrefix("\(id)/") }
        if modelCredentialBoundary == nil { deleteProviderSecret(id: id) }
    }

    private func invalidateModelRefresh(_ id: String) {
        modelRefreshOperations[id] = nil
        modelRefreshState[id] = nil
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

        let secret = modelCredentialBoundary?(provider.id) ?? (modelCredentialBoundary == nil ? loadProviderSecret(id: provider.id) : nil)
        let isCodex = provider.adapter == "openai_codex"
        let address = isCodex ? "https://chatgpt.com/backend-api/codex/models?client_version=0.0.0" :
            provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + (provider.adapter == "ollama" ? "/api/tags" : "/models")
        guard let url = URL(string: address), let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme), url.host != nil else {
            finishModelRefresh(provider: provider, operation: operation, models: nil, message: "Invalid provider endpoint.")
            return
        }
        var request = URLRequest(url: url); request.timeoutInterval = 20
        if isCodex {
            guard let secret, !secret.isEmpty else {
                finishModelRefresh(provider: provider, operation: operation, models: nil, message: "Reconnect your account to refresh models.")
                return
            }
            let token: String?
            if let data = secret.data(using: .utf8), let json = try? JSONSerialization.jsonObject(with: data) {
                token = (json as? [String: Any])?["access_token"] as? String
            } else if secret.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("{") {
                token = nil
            } else { token = secret }
            guard let token, !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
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
                    let selected = isCodex ? entries.filter { !(($0["visibility"] as? String ?? "").lowercased().contains("hidden")) }
                        .sorted { (($0["priority"] as? NSNumber)?.intValue ?? 10_000) < (($1["priority"] as? NSNumber)?.intValue ?? 10_000) } : entries
                    var seen = Set<String>()
                    models = selected.compactMap { $0[name] as? String }.filter { seen.insert($0).inserted }
                    message = models!.isEmpty ? "No models returned." : "Models refreshed."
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
        for key in store.modelHierarchy {
            let parts = key.split(separator: "/", maxSplits: 1).map(String.init)
            guard parts.count == 2,
                  let provider = store.providers.first(where: { $0.id == parts[0] && !$0.paused }),
                  provider.models.contains(parts[1]) else { continue }
            return (provider, parts[1])
        }
        return nil
    }

    private func remember(_ text: String) {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return }
        if let index = store.memories.firstIndex(where: { $0.text.caseInsensitiveCompare(normalized) == .orderedSame }) {
            store.memories[index].createdAt = ISO8601DateFormatter().string(from: Date())
        } else {
            store.memories.insert(AgentMemory(id: shortID(), text: String(normalized.prefix(2_000)), createdAt: ISO8601DateFormatter().string(from: Date())), at: 0)
            if store.memories.count > 200 { store.memories.removeLast(store.memories.count - 200) }
        }
    }

    private func saveSkill(_ payload: [String: Any]) {
        let name = string(payload, "name").trimmingCharacters(in: .whitespacesAndNewlines)
        let content = string(payload, "content").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !content.isEmpty else { return }
        let now = ISO8601DateFormatter().string(from: Date())
        if let id = payload["id"] as? String, let index = store.skills.firstIndex(where: { $0.id == id }) {
            store.skills[index].name = String(name.prefix(80)); store.skills[index].content = String(content.prefix(20_000)); store.skills[index].updatedAt = now
        } else {
            store.skills.insert(AgentSkill(id: shortID(), name: String(name.prefix(80)), content: String(content.prefix(20_000)), enabled: true, usageCount: 0, updatedAt: now), at: 0)
        }
    }

    private func recordActivity(tool: String, summary: String, state: String) {
        store.activities.insert(AgentActivity(id: shortID(), tool: tool, summary: String(summary.prefix(240)), state: state, createdAt: ISO8601DateFormatter().string(from: Date())), at: 0)
        if store.activities.count > 120 { store.activities.removeLast(store.activities.count - 120) }
        saveStore(); pushState()
    }

    private func setRuntimeStatus(sessionID: String, phase: String, detail: String, active: Bool = true) {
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
        store.runtimeStatuses[sessionID] = ModelRuntimeStatus(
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

    // Hermes-compatible Codex account flow. This deliberately starts a new
    // device-code grant and keeps it in Guardian's Keychain; it never reads
    // ~/.codex or any existing Codex CLI credential.
    private func startCodexDeviceCode(providerID: String) {
        guard store.providers.contains(where: { $0.id == providerID && $0.adapter == "openai_codex" }),
              let url = URL(string: "https://auth.openai.com/api/accounts/deviceauth/usercode") else { return }
        invalidateModelRefresh(providerID)
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["client_id": "app_EMoamEEZ73f0CkXaXp7hrann"])
        URLSession.shared.dataTask(with: request) { [weak self] data, _, error in
            guard let self, let data,
                  let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let userCode = body["user_code"] as? String,
                  let deviceAuthID = body["device_auth_id"] as? String else {
                DispatchQueue.main.async { self?.appendToSession(self?.store.selectedSessionID ?? "main", role: "system", text: "Could not start the Codex sign-in: \(error?.localizedDescription ?? "invalid response")") }
                return
            }
            let seconds = max(3, Double((body["interval"] as? NSNumber)?.doubleValue ?? 5))
            DispatchQueue.main.async {
                self.codexDeviceSessions[providerID] = (deviceAuthID, userCode, seconds)
                if let index = self.store.providers.firstIndex(where: { $0.id == providerID }) {
                    self.store.providers[index].lastRefresh = "Waiting for approval"
                    self.store.providers[index].authCode = userCode
                    self.store.providers[index].authURL = "https://auth.openai.com/codex/device"
                }
                self.saveStore(); self.pushState()
                NSWorkspace.shared.open(URL(string: "https://auth.openai.com/codex/device")!)
                self.pollCodexDeviceCode(providerID: providerID)
            }
        }.resume()
    }

    private func pollCodexDeviceCode(providerID: String) {
        guard let session = codexDeviceSessions[providerID],
              let url = URL(string: "https://auth.openai.com/api/accounts/deviceauth/token") else { return }
        DispatchQueue.global().asyncAfter(deadline: .now() + session.interval) { [weak self] in
            guard let self, let current = self.codexDeviceSessions[providerID] else { return }
            var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 20
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: ["device_auth_id": current.deviceAuthID, "user_code": current.userCode])
            URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
                guard let self else { return }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                if status == 403 || status == 404 { DispatchQueue.main.async { self.pollCodexDeviceCode(providerID: providerID) }; return }
                guard status == 200, let data,
                      let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let code = body["authorization_code"] as? String,
                      let verifier = body["code_verifier"] as? String else {
                    DispatchQueue.main.async { self.finishCodexDeviceCode(providerID: providerID, error: "Sign-in expired or was rejected.") }
                    return
                }
                self.exchangeCodexCode(providerID: providerID, authorizationCode: code, verifier: verifier)
            }.resume()
        }
    }

    private func exchangeCodexCode(providerID: String, authorizationCode: String, verifier: String) {
        guard let url = URL(string: "https://auth.openai.com/oauth/token") else { return }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 20
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let fields = ["grant_type": "authorization_code", "code": authorizationCode, "redirect_uri": "https://auth.openai.com/deviceauth/callback", "client_id": "app_EMoamEEZ73f0CkXaXp7hrann", "code_verifier": verifier]
        let form = fields.map { pair -> String in
            let encoded = pair.value.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
            return "\(pair.key)=\(encoded)"
        }.joined(separator: "&")
        request.httpBody = form.data(using: .utf8)
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            guard let self, let data,
                  (response as? HTTPURLResponse)?.statusCode == 200,
                  let tokens = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let access = tokens["access_token"] as? String else { DispatchQueue.main.async { self?.finishCodexDeviceCode(providerID: providerID, error: "Token exchange failed.") }; return }
            self.saveProviderSecret(id: providerID, secret: String(data: (try? JSONSerialization.data(withJSONObject: tokens)) ?? Data(access.utf8), encoding: .utf8) ?? access)
            DispatchQueue.main.async {
                self.invalidateModelRefresh(providerID)
                self.finishCodexDeviceCode(providerID: providerID, error: nil)
                self.refreshLocalModels(id: providerID)
            }
        }.resume()
    }

    private func finishCodexDeviceCode(providerID: String, error: String?) {
        codexDeviceSessions[providerID] = nil
        guard let index = store.providers.firstIndex(where: { $0.id == providerID }) else { return }
        store.providers[index].lastRefresh = error ?? "Connected"
        store.providers[index].authCode = nil
        store.providers[index].authURL = nil
        if let error { appendToSession(store.selectedSessionID, role: "system", text: "Codex sign-in: \(error)") }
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

    private func enableModel(_ model: String, at index: Int?) {
        guard !model.isEmpty, !store.modelHierarchy.contains(model) else { return }
        if let index, index >= 0, index <= store.modelHierarchy.count { store.modelHierarchy.insert(model, at: index) }
        else { store.modelHierarchy.append(model) }
    }

    private func enableApprovalReviewer(_ model: String, at index: Int?) {
        guard !model.isEmpty, !store.preferences.approvalReviewerHierarchy.contains(model) else { return }
        if let index, index >= 0, index <= store.preferences.approvalReviewerHierarchy.count {
            store.preferences.approvalReviewerHierarchy.insert(model, at: index)
        } else {
            store.preferences.approvalReviewerHierarchy.append(model)
        }
    }

    private func reorderApprovalReviewer(from: Int?, to: Int?) {
        guard let from, let to,
              from >= 0, from < store.preferences.approvalReviewerHierarchy.count,
              to >= 0, to < store.preferences.approvalReviewerHierarchy.count else { return }
        let reviewer = store.preferences.approvalReviewerHierarchy.remove(at: from)
        store.preferences.approvalReviewerHierarchy.insert(reviewer, at: to)
    }

    private func reorderModel(from: Int?, to: Int?) {
        guard let from, let to, from >= 0, from < store.modelHierarchy.count, to >= 0, to < store.modelHierarchy.count else { return }
        let model = store.modelHierarchy.remove(at: from)
        store.modelHierarchy.insert(model, at: to)
    }

    private func updatePreferences(_ payload: [String: Any]) {
        if let value = payload["appearance"] as? String { store.preferences.appearance = value }
        if let value = payload["language"] as? String { store.preferences.language = value }
        if let value = payload["density"] as? String { store.preferences.density = value }
        if let value = payload["reducedMotion"] as? Bool { store.preferences.reducedMotion = value }
        if let value = payload["notifications"] as? Bool { store.preferences.notifications = value }
        if let value = payload["autoMode"] as? Bool { store.preferences.autoMode = value }
        if let value = payload["commandReviewerModel"] as? String {
            // Compatibility with the old picker. New UI uses the ordered list.
            store.preferences.commandReviewerModel = value.isEmpty ? nil : value
            store.preferences.approvalReviewerHierarchy = value.isEmpty ? [] : [value]
        }
    }

    private var selectedSessionIndex: Int? { store.sessions.firstIndex(where: { $0.id == store.selectedSessionID }) }
    private func shortID() -> String { String(UUID().uuidString.prefix(8)).lowercased() }
    private func string(_ payload: [String: Any], _ key: String, fallback: String = "") -> String { payload[key] as? String ?? fallback }
    private var storeURL: URL { FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".guardian/desktop-sessions.json") }
    private func loadStore() {
        guard let data = try? Data(contentsOf: storeURL), let decoded = try? JSONDecoder().decode(DesktopStore.self, from: data) else { return }
        restoreLoadedStore(decoded)
    }

    private func restoreLoadedStore(_ decoded: DesktopStore) {
        store = decoded
        normalizeSelection()
        for index in store.sideTasks.indices where ["running", "intervened", "ending", "summarizing"].contains(store.sideTasks[index].state) {
            if store.sideTasks[index].state == "summarizing",
               store.sideTasks[index].transcript.last?.role == "assistant" {
                store.sideTasks[index].transcript.removeLast()
            }
            store.sideTasks[index].state = "completed"
        }
        // The bundled harness is terminated with the app, so an active status
        // recovered from disk cannot still be live after relaunch.
        for (id, status) in store.runtimeStatuses where status.active {
            store.runtimeStatuses[id] = ModelRuntimeStatus(phase: "error", detail: "Previous run was interrupted", active: false, updatedAt: status.updatedAt)
        }
        // Gateway approval requests from a previous launch cannot be resolved safely.
        store.pendingApprovals = []
    }
    private func saveStore() { _ = persistStore(store) }
    @discardableResult private func persistStore(_ value: DesktopStore) -> Bool {
        do {
            if let persistBoundary { try persistBoundary(value); return true }
            let manager = FileManager.default
            let directory = storeURL.deletingLastPathComponent()
            try manager.createDirectory(at: directory, withIntermediateDirectories: true,
                                        attributes: [.posixPermissions: 0o700])
            // Restrict an existing directory too, before Foundation creates its
            // atomic-write temporary file containing conversation history.
            try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
            let data = try JSONEncoder().encode(value)
            try data.write(to: storeURL, options: .atomic)
            try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: storeURL.path)
            return true
        } catch {
            reportActionError(action: "store.save", message: "Could not persist desktop sessions. Check local storage permissions and free space; connection mode is unchanged if its save failed.")
            return false
        }
        // The live generated config is written by HermesGateway to
        // ~/.guardian/harness immediately before each submit. Do not retain a
        // second legacy ~/.guardian/hermes config: Guardian has one private
        // runtime home and no external Hermes state.
    }

    private var connectionBusyReason: String? {
        if let reason = modePolicy.busyReason { return reason }
        if !store.pendingApprovals.isEmpty { return "Resolve pending approvals before changing connection mode." }
        if store.runtimeStatuses.values.contains(where: { $0.active }) ||
            store.sideTasks.contains(where: { ["running", "intervened", "ending", "summarizing"].contains($0.state) }) {
            return "Wait for all conversations and side tasks to finish before changing connection mode."
        }
        return nil
    }

    private func sessionHasWork(_ id: String) -> Bool {
        let ids = Set([id] + store.sideTasks.filter { $0.sessionID == id }.map(\.id))
        return ids.contains(where: { turnOperations[$0] != nil || store.runtimeStatuses[$0]?.active == true }) ||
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

    private func startConnectionServices() {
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
        if ["login", "register", "restore", "logout"].contains(command) {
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
                    self?.completeIdentityChange(token, clearAccount: command == "logout" && result["ok"] as? Bool == true)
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

    private func enableSync() {
        guard requireConnected("guardian.enableSync"), connectionBusyReason == nil,
              let operation = modePolicy.begin("Finish choosing a workspace before changing connection mode.", blocksTurns: true) else { return }
        defer { modePolicy.finish(operation); accountChanged() }
        guard let account = guardianAccount, guardianDevice != nil, let index = selectedSessionIndex else {
            reportActionError(action: "guardian", message: "Sign in to Agrippa before enabling sync."); return
        }
        guard mayUseRuntime(store.sessions[index]), store.sessions[index].syncAccountID == nil, store.sessions[index].repairTicketID == nil,
              store.runtimeStatuses[store.sessions[index].id]?.active != true else {
            reportActionError(action: "guardian", message: "Choose an idle local conversation without sync enabled."); return
        }
        let sessionID = store.sessions[index].id
        let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false; panel.message = "Select the one local workspace to synchronize."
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
            content.title = "Guardian sync issue"
            content.body = "An extension needs attention. Open Guardian to review it."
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
        guard requireConnected(method), let token = modePolicy.begin("Wait for the synchronization operation to finish.", blocksTurns: ["guardian.takeover", "guardian.repair"].contains(method)) else { return }
        let epoch = modePolicy.generation
        hermesGateway.guardianCall(method, params: params, start: true, configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment()) { [weak self] result in
            let valid = self?.hermesGateway.currentCallbackValidator() ?? { false }
            DispatchQueue.main.async {
                guard let self else { return }
                self.modePolicy.finish(token) // Even stale, failed or timed-out requests own this release.
                defer { self.pushState(); self.accountChanged() }
                guard valid(), self.modePolicy.isCurrent(epoch), self.store.preferences.connectionMode == .connected,
                      self.agrippaConnection.snapshot["status"] as? String == "online" else { return }
                completion(result)
            }
        }
    }

    private func takeOver(_ logicalID: String) {
        guard requireConnected("guardian.takeover"), connectionBusyReason == nil,
              let operation = modePolicy.begin("Finish workspace recovery before changing connection mode.", blocksTurns: true) else { return }
        defer { modePolicy.finish(operation); accountChanged() }
        guard let account = guardianAccount,
              let metadata = (syncMetadata["sessions"] as? [[String: Any]])?.first(where: { $0["logical_session_id"] as? String == logicalID }),
              metadata["executor"] as? String == "hermes",
              metadata["runtime_version"] as? String == "guardian-hermes-snapshot-1" else {
            reportActionError(action: "guardian.takeover", message: "Session unavailable, or this executor cannot be automatically resumed."); return
        }
        let panel = NSSavePanel(); panel.message = "Choose a new, non-existing destination folder for recovery."
        panel.nameFieldStringValue = "Guardian Recovery"
        guard panel.runModal() == .OK, let destination = panel.url?.standardizedFileURL,
              !FileManager.default.fileExists(atPath: destination.path), guardianAccount == account else { return }
        guardianRequest("guardian.takeover", params: ["logical_session_id": logicalID, "cwd": destination.path]) { [weak self] result in
            guard let self, self.guardianAccount == account else { return }
            guard let runtime = result["session_id"] as? String, !runtime.isEmpty else {
                self.reportActionError(action: "guardian.takeover", message: "Recovery did not complete; the previous active version is unchanged."); return
            }
            let id = self.store.sessions.first(where: { $0.logicalSessionID == logicalID && $0.syncAccountID == account })?.id ?? self.shortID()
            let old = self.store.sessions.first(where: { $0.id == id })
            let session = Session(id: id, title: metadata["title"] as? String ?? "Recovered session", pinned: old?.pinned ?? false, archived: false, messages: old?.messages ?? [], syncAccountID: account, logicalSessionID: logicalID, workspacePath: destination.path, workspaceID: metadata["workspace_id"] as? String)
            if let index = self.store.sessions.firstIndex(where: { $0.id == id }) { self.store.sessions[index] = session }
            else { self.store.sessions.insert(session, at: 0) }
            self.hermesGateway.bind(localID: id, runtimeID: runtime)
            self.showSession(id); self.saveStore(); self.pushState(); self.refreshGuardian(start: false)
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
        let alert = NSAlert(); alert.messageText = "Approve device recovery keys?"
        alert.informativeText = "This authorizes the selected account device to recover encrypted Guardian data."
        alert.addButton(withTitle: "Approve"); alert.addButton(withTitle: "Cancel")
        guard alert.runModal() == .alertFirstButtonReturn, guardianAccount == account else { return }
        guardianRequest("guardian.enroll", params: ["device_id": id]) { [weak self] result in
            guard let self, self.guardianAccount == account else { return }
            if result["error"] != nil { self.reportActionError(action: "guardian.enroll", message: "Device enrollment failed.") }
            self.refreshGuardian(start: false)
        }
    }

    private func configureHermesGateway() {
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
                if self.store.sessions[index].messages.last?.role != "assistant" { self.store.sessions[index].messages.append(ChatMessage(role: "assistant", text: text)) }
                else { self.store.sessions[index].messages[self.store.sessions[index].messages.count - 1] = ChatMessage(role: "assistant", text: self.store.sessions[index].messages.last!.text + text) }
            } else if let index = self.store.sideTasks.firstIndex(where: { $0.id == sessionID }) {
                if self.store.sideTasks[index].transcript.last?.role != "assistant" { self.store.sideTasks[index].transcript.append(ChatMessage(role: "assistant", text: text)) }
                else { self.store.sideTasks[index].transcript[self.store.sideTasks[index].transcript.count - 1] = ChatMessage(role: "assistant", text: self.store.sideTasks[index].transcript.last!.text + text) }
            }
            self.pushState()
        }}
        hermesGateway.onComplete = { [weak self] sessionID, text in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(sessionID) else { return }
            self.finishTurn(sessionID)
            self.setRuntimeStatus(sessionID: sessionID, phase: "ready", detail: "Response complete", active: false)
            if let index = self.store.sessions.firstIndex(where: { $0.id == sessionID }) {
                if self.store.sessions[index].messages.last?.role == "assistant" { self.store.sessions[index].messages[self.store.sessions[index].messages.count - 1] = ChatMessage(role: "assistant", text: text) }
                else { self.store.sessions[index].messages.append(ChatMessage(role: "assistant", text: text)) }
            } else if let index = self.store.sideTasks.firstIndex(where: { $0.id == sessionID }) {
                if self.store.sideTasks[index].transcript.last?.role == "assistant" { self.store.sideTasks[index].transcript[self.store.sideTasks[index].transcript.count - 1] = ChatMessage(role: "assistant", text: text) }
                else { self.store.sideTasks[index].transcript.append(ChatMessage(role: "assistant", text: text)) }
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
            self.finishTurn(sessionID)
            self.setRuntimeStatus(sessionID: sessionID, phase: "error", detail: message, active: false)
            if let taskIndex = self.store.sideTasks.firstIndex(where: { $0.id == sessionID }) {
                // A failed handoff remains retryable rather than stranding the
                // side task in its disabled “summarizing” state.
                if self.store.sideTasks[taskIndex].state == "summarizing",
                   self.store.sideTasks[taskIndex].transcript.last?.role == "assistant" {
                    self.store.sideTasks[taskIndex].transcript.removeLast()
                }
                if ["summarizing", "ending", "running", "intervened"].contains(self.store.sideTasks[taskIndex].state) { self.store.sideTasks[taskIndex].state = "completed" }
                self.store.sideTasks[taskIndex].transcript.append(ChatMessage(role: "system", text: "Guardian Harness: \(message)"))
                self.saveStore(); self.pushState()
            } else {
                self.appendToSession(sessionID, role: "system", text: "Guardian Harness: \(message)")
            }
            self.accountChanged()
        }}
        hermesGateway.onApproval = { [weak self] approval in self?.hermesGateway.deliverToMain {
            guard let self, self.mayReceiveRuntimeEvent(approval.sessionID) else { return }
            let id = self.shortID()
            self.setRuntimeStatus(sessionID: approval.sessionID, phase: "waiting", detail: approval.command.isEmpty ? "Waiting for your approval" : approval.command)
            self.store.pendingApprovals.append(PendingCommandApproval(id: id, command: approval.command, context: "Requested by Hermes agent session \(approval.sessionID).", reason: approval.description, reviewerFailure: nil, gatewaySessionID: approval.sessionID, gatewayRequestID: approval.requestID, gatewayRPCID: approval.rpcID))
            self.recordActivity(tool: "approval", summary: "Hermes requires approval: \(approval.command)", state: "waiting")
            self.saveStore(); self.pushState()
        }}
    }

    private func hermesSecretEnvironment() -> [String: String] {
        var environment: [String: String] = [:]
        // The vendored Codex transport has one isolated auth store per harness
        // process. Select its account from Guardian's explicit routing order,
        // including approval reviewers; a Codex fallback/reviewer must not be
        // silently unauthenticated just because it is not the primary worker.
        let activeCodexProviderID = (
            HermesHarnessConfiguration.executionRoutes(store: store)
                + HermesHarnessConfiguration.approvalRoutes(store: store)
        ).first(where: { $0.provider.adapter == "openai_codex" })?.provider.id
        for provider in store.providers {
            if let secret = loadProviderSecret(id: provider.id), !secret.isEmpty {
                if provider.id == activeCodexProviderID, provider.adapter == "openai_codex" {
                    environment["GUARDIAN_HARNESS_CODEX_TOKENS"] = secret
                } else {
                    environment[HermesHarnessConfiguration.keyEnvironmentName(for: provider.id)] = secret
                }
            }
        }
        return environment
    }
    private func visibleStore() -> DesktopStore {
        var visible = store
        visible.sessions = store.sessions.filter { mayUseRuntime($0) }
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
                "runtimeOwner": runtimeOwner, "agrippa": agrippaConnection.snapshot, "guardian": syncMetadata,
                "modelRefresh": modelRefreshState]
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
    var stateForTesting: DesktopStore { store }
    var visibleForTesting: DesktopStore { visibleStore() }
    var connectionForTesting: [String: Any] { connectionState }
    var errorsForTesting: [(String, String)] { actionErrors }
    func refreshForTesting() { refreshGuardian(start: false) }
    func seedProviderSecretForTesting(_ id: String) { providerSecrets[id] = "synthetic-provider-secret" }
    #endif

    private func nonInteractiveKeychainContext() -> LAContext {
        let context = LAContext()
        context.interactionNotAllowed = true
        return context
    }
    private func providerQuery(_ id: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "\(keychainService).provider", kSecAttrAccount as String: id]
    }
    private func saveProviderSecret(id: String, secret: String) {
        providerSecrets[id] = secret
        var query = providerQuery(id)
        query[kSecUseAuthenticationContext as String] = nonInteractiveKeychainContext()
        let data = Data(secret.utf8)
        if SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            _ = SecItemAdd(add as CFDictionary, nil)
        }
    }
    private func deleteProviderSecret(id: String) { providerSecrets[id] = nil; SecItemDelete(providerQuery(id) as CFDictionary) }
    private func loadProviderSecret(id: String) -> String? {
        if let secret = providerSecrets[id] { return secret }
        var query = providerQuery(id)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecUseAuthenticationContext as String] = nonInteractiveKeychainContext()
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
        let secret = String(data: data, encoding: .utf8)
        if let secret { providerSecrets[id] = secret }
        return secret
    }
}

extension DesktopStore {
    static let defaultValue = DesktopStore(sessions: [Session(id: "main", title: "Untitled", pinned: true, archived: false, messages: [])], selectedSessionID: "main", openSessionIDs: ["main"], sideTasks: [], selectedSideTaskID: nil, providers: [], modelHierarchy: [], preferences: AppPreferences())
}
