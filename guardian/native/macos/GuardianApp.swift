import AppKit
import Foundation
import Security
import WebKit

struct ChatMessage: Codable { let role: String; let text: String }

struct Session: Codable, Identifiable {
    var id: String
    var title: String
    var pinned: Bool
    var archived: Bool
    var messages: [ChatMessage]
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

struct AppPreferences: Codable {
    var appearance: String = "system"
    var language: String = "System"
    var density: String = "comfortable"
    var reducedMotion: Bool = false
    var notifications: Bool = true
    var autoMode: Bool = false
    /// Ordered, fail-closed reviewer route. This is intentionally distinct from
    /// `modelHierarchy`: execution preference must never silently become an
    /// approval policy. The first reachable reviewer is tried first.
    var approvalReviewerHierarchy: [String] = []
    /// Legacy persisted value. Kept only so existing desktop state decodes; it
    /// is migrated into `approvalReviewerHierarchy` on load.
    var commandReviewerModel: String?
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

enum CommandPolicy {
    enum Decision { case allow(String); case review(String) }

    private static let readOnlyCommands: Set<String> = [
        "cat", "cd", "date", "diff", "du", "file", "find", "git", "grep", "head", "ls",
        "mdfind", "pwd", "rg", "sed", "stat", "tail", "type", "uname", "uniq", "wc",
        "which", "whoami"
    ]

    static func decision(for command: String) -> Decision {
        let text = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return .review("The command is empty.") }
        // The safe set is intentionally conservative. Shell composition is only
        // allowed through pipes; redirects, substitutions and control operators
        // can turn an apparently read-only command into a write or exfiltration.
        let forbidden = [";", "&&", "||", ">", "<", "`", "$", "\n", "\r", "&"]
        guard !forbidden.contains(where: { text.contains($0) }) else { return .review("Shell control, redirection, or substitution requires approval.") }
        let segments = text.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        guard !segments.contains(where: { $0.trimmingCharacters(in: .whitespaces).isEmpty }) else { return .review("The command contains an incomplete pipeline.") }
        for segment in segments {
            let tokens = shellTokens(segment)
            guard let first = tokens.first else { return .review("The command contains an empty pipeline stage.") }
            let executable = URL(fileURLWithPath: first).lastPathComponent
            guard readOnlyCommands.contains(executable) else { return .review("\(executable) is not in Guardian's read-only command allowlist.") }
            if executable == "git" {
                let subcommand = tokens.dropFirst().first ?? ""
                guard ["branch", "diff", "log", "ls-files", "rev-parse", "show", "status"].contains(subcommand) else {
                    return .review("Only read-only git subcommands are allowed automatically.")
                }
            }
            if executable == "find" && tokens.contains(where: { ["-exec", "-execdir", "-delete", "-ok", "-okdir"].contains($0) }) {
                return .review("This find command can execute or delete files.")
            }
            if executable == "sed" && tokens.contains(where: { $0 == "-i" || $0 == "--in-place" }) { return .review("In-place editing is not read-only.") }
        }
        return .allow("Every command in this pipeline is classified as read-only.")
    }

    private static func shellTokens(_ input: String) -> [String] {
        var result: [String] = []; var current = ""; var quote: Character?
        for character in input {
            if character == "'" || character == "\"" {
                if quote == character { quote = nil } else if quote == nil { quote = character } else { current.append(character) }
            } else if character.isWhitespace && quote == nil {
                if !current.isEmpty { result.append(current); current = "" }
            } else { current.append(character) }
        }
        if !current.isEmpty { result.append(current) }
        return result
    }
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

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private let keychainService = "dev.guardian.desktop"
    private var window: NSWindow!
    private var webView: WKWebView!
    private var store = DesktopStore.defaultValue
    private var codexDeviceSessions: [String: (deviceAuthID: String, userCode: String, interval: TimeInterval)] = [:]
    private let codexInstallationID = UUID().uuidString
    // Keychain access is deliberately kept off the send path. Unsigned development
    // builds can otherwise trigger an authorization sheet for every message.
    private var providerSecrets: [String: String] = [:]
    private var pendingCommandCompletions: [String: (String) -> Void] = [:]
    private let hermesGateway = HermesGateway()

    func applicationDidFinishLaunching(_ notification: Notification) {
        loadStore()
        configureHermesGateway()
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
        webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    }

    func applicationWillTerminate(_ notification: Notification) {
        hermesGateway.stop()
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
              let raw = message.body as? [String: Any],
              let action = raw["action"] as? String else { return }
        let payload = raw["payload"] as? [String: Any] ?? [:]
        switch action {
        case "session.new":
            createNewSession()
        case "session.select":
            if let id = payload["id"] as? String, store.sessions.contains(where: { $0.id == id && !$0.archived }) {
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
                if !store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived }) {
                    if let next = store.sessions.first(where: { !$0.archived }) {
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
               let parent = store.sessions.first(where: { $0.id == task.sessionID && !$0.archived }) {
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
            updateProvider(payload) { $0.paused.toggle() }
        case "provider.delete":
            deleteProvider(string(payload, "id"))
        case "provider.refresh":
            refreshProvider(string(payload, "id"))
            refreshLocalModels(id: string(payload, "id"))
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
        editMenu.addItem(withTitle: "Cut", action: Selector(("cut:")), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: Selector(("copy:")), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: Selector(("paste:")), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: Selector(("selectAll:")), keyEquivalent: "a")
        editItem.submenu = editMenu
        NSApp.mainMenu = menuBar
    }

    private func reportActionError(action: String, message: String) {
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
        // One blank, non-archived conversation is enough: New session and ⌘N
        // both return to it instead of accumulating empty tabs.
        if let empty = store.sessions.first(where: { !$0.archived && $0.messages.isEmpty }) {
            store.selectedSessionID = empty.id
            if !store.openSessionIDs.contains(empty.id) { store.openSessionIDs.append(empty.id) }
            store.selectedSideTaskID = nil
            return
        }
        let id = shortID()
        store.sessions.insert(Session(id: id, title: "Untitled", pinned: false, archived: false, messages: []), at: 0)
        if let selected = store.openSessionIDs.firstIndex(of: store.selectedSessionID) { store.openSessionIDs.insert(id, at: selected + 1) }
        else { store.openSessionIDs.append(id) }
        store.selectedSessionID = id
        store.selectedSideTaskID = nil
    }

    private func sendMainMessage(_ text: String) {
        guard !text.isEmpty, let index = selectedSessionIndex else { return }
        store.sessions[index].messages.append(ChatMessage(role: "user", text: text))
        guard activeModel() != nil else {
            store.sessions[index].messages.append(ChatMessage(role: "assistant", text: "Add a provider account or API endpoint in Settings → Providers, refresh its models, then add one to the model hierarchy."))
            return
        }
        let sessionID = store.sessions[index].id
        setRuntimeStatus(sessionID: sessionID, phase: "thinking", detail: "Thinking")
        saveStore(); pushState()
        let history = Array(store.sessions[index].messages.dropLast())
        hermesGateway.submit(localSessionID: sessionID, title: store.sessions[index].title, priorMessages: history, prompt: text,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment())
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
        guard !title.isEmpty, sessionID == store.selectedSessionID,
              let session = store.sessions.first(where: { $0.id == sessionID && !$0.archived }) else { return }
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
                store.sideTasks[index].transcript.append(ChatMessage(role: "system", text: "No active model is available. Add a provider model to the hierarchy, then message this side task to continue."))
            }
            return
        }
        hermesGateway.submit(localSessionID: task.id, title: task.title, priorMessages: Array(task.transcript.dropLast()), prompt: task.transcript.last?.text ?? task.title,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment(), isolatedToConversation: true)
    }

    private func sendTaskMessage(id: String, text: String) {
        guard !text.isEmpty, let index = store.sideTasks.firstIndex(where: { $0.id == id }) else { return }
        guard store.sideTasks[index].sessionID == store.selectedSessionID,
              store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived }),
              !["running", "intervened", "ending", "summarizing", "merged"].contains(store.sideTasks[index].state) else { return }
        store.sideTasks[index].transcript.append(ChatMessage(role: "user", text: text))
        store.sideTasks[index].state = "running"
        setRuntimeStatus(sessionID: id, phase: "thinking", detail: "Thinking")
        guard activeModel() != nil else {
            store.sideTasks[index].state = "needs model"
            store.sideTasks[index].transcript.append(ChatMessage(role: "system", text: "No active model is available. Configure a provider and add one of its models to the hierarchy."))
            return
        }
        hermesGateway.submit(localSessionID: id, title: store.sideTasks[index].title, priorMessages: Array(store.sideTasks[index].transcript.dropLast()), prompt: text,
                            configuration: HermesHarnessConfiguration.yaml(store: store), environment: hermesSecretEnvironment(), isolatedToConversation: true)
    }

    private func interveneTask(_ id: String) {
        guard let index = store.sideTasks.firstIndex(where: { $0.id == id }) else { return }
        guard store.sideTasks[index].state == "running" else { return }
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
        guard store.sessions.contains(where: { $0.id == task.sessionID && !$0.archived }) else { return }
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
        guard let taskIndex = store.sideTasks.firstIndex(where: { $0.id == id }),
              store.sessions.contains(where: { $0.id == store.sideTasks[taskIndex].sessionID && !$0.archived }) else { return }
        let task = store.sideTasks[taskIndex]
        guard activeModel() != nil else {
            store.sideTasks[taskIndex].state = "needs model"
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
        guard let id = payload["id"] as? String, let index = store.sessions.firstIndex(where: { $0.id == id }) else { return }
        change(&store.sessions[index])
    }

    private func deleteSession(_ id: String?) {
        guard let id, store.sessions.contains(where: { $0.id == id }) else { return }
        store.sessions.removeAll { $0.id == id }
        store.sideTasks.removeAll { $0.sessionID == id }
        if !store.sideTasks.contains(where: { $0.id == store.selectedSideTaskID }) { store.selectedSideTaskID = nil }
        store.openSessionIDs.removeAll { openID in
            openID == id || !store.sessions.contains(where: { $0.id == openID && !$0.archived })
        }
        if store.sessions.isEmpty { createNewSession(); return }
        if !store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived }) {
            if let next = store.openSessionIDs.first ?? store.sessions.first(where: { !$0.archived })?.id {
                store.selectedSessionID = next
                store.selectedSideTaskID = nil
            } else { createNewSession(); return }
        }
        if store.openSessionIDs.isEmpty { store.openSessionIDs = [store.selectedSessionID] }
    }

    private func duplicateSession(_ id: String) {
        guard let source = store.sessions.first(where: { $0.id == id }) else { return }
        let copy = Session(id: shortID(), title: source.title + " copy", pinned: false, archived: false, messages: source.messages)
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
                ?? store.sessions.first(where: { $0.id != id && !$0.archived })?.id
                ?? store.selectedSessionID
        }
        if store.openSessionIDs.isEmpty, let selected = store.sessions.first(where: { $0.id == store.selectedSessionID && !$0.archived }) {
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
        store.providers.removeAll { $0.id == id }
        store.modelHierarchy.removeAll { $0.hasPrefix("\(id)/") }
        deleteProviderSecret(id: id)
    }

    private func refreshProvider(_ id: String) {
        updateProvider(["id": id]) { provider in
            provider.lastRefresh = "Just now"
        }
    }

    /// Queries the runtime directly; no relay, Hub, or remote account is used.
    private func refreshLocalModels(id: String? = nil) {
        for provider in store.providers where !provider.paused && (id == nil || provider.id == id) { refresh(provider: provider) }
    }

    private func refresh(provider: ProviderConfig) {
        guard let url = URL(string: provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + (provider.adapter == "ollama" ? "/api/tags" : "/models")) else { return }
        var request = URLRequest(url: url); request.timeoutInterval = 20
        if let secret = loadProviderSecret(id: provider.id), !secret.isEmpty {
            if provider.adapter == "anthropic" {
                request.setValue(secret, forHTTPHeaderField: "x-api-key")
                request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
            } else if provider.adapter != "ollama" { request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization") }
        }
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let models: [String]
            if let data, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if provider.adapter == "ollama" { models = ((object["models"] as? [[String: Any]]) ?? []).compactMap { $0["name"] as? String } }
                else { models = ((object["data"] as? [[String: Any]]) ?? []).compactMap { $0["id"] as? String } }
            } else { models = [] }
            DispatchQueue.main.async {
                guard let self, let index = self.store.providers.firstIndex(where: { $0.id == provider.id }) else { return }
                self.store.providers[index].models = models
                self.store.providers[index].lastRefresh = models.isEmpty ? "Unavailable — start the runtime" : "Just now"
                if let error { self.appendToSession(self.store.selectedSessionID, role: "system", text: "Could not reach \(provider.title): \(error.localizedDescription)") }
                self.saveStore(); self.pushState()
            }
        }.resume()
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

    private var localToolDefinitions: [[String: Any]] {
        let path = ["type": "string", "description": "An absolute path or a path relative to the user's home folder. Guardian is global; use ~ or . for the home folder."]
        return [
            ["type": "function", "name": "list_files", "description": "List files and folders anywhere on this Mac, excluding protected secret stores. Use this before reading unfamiliar paths.", "parameters": ["type": "object", "properties": ["path": path, "depth": ["type": "integer", "minimum": 1, "maximum": 4]], "required": []]],
            ["type": "function", "name": "read_file", "description": "Read a UTF-8 text file anywhere on this Mac, except protected secret stores.", "parameters": ["type": "object", "properties": ["path": path], "required": ["path"]]],
            ["type": "function", "name": "search_files", "description": "Search text files on this Mac for a literal query, except protected secret stores.", "parameters": ["type": "object", "properties": ["query": ["type": "string"], "path": path], "required": ["query"]]],
            ["type": "function", "name": "remember", "description": "Save a concise, durable user preference or fact to Guardian memory. Do not save secrets, credentials, or transient details.", "parameters": ["type": "object", "properties": ["text": ["type": "string"]], "required": ["text"]]],
            ["type": "function", "name": "list_skills", "description": "List Guardian's persistent reusable skills.", "parameters": ["type": "object", "properties": [:], "required": []]],
            ["type": "function", "name": "read_skill", "description": "Read the instructions of a named reusable skill.", "parameters": ["type": "object", "properties": ["name": ["type": "string"]], "required": ["name"]]],
            ["type": "function", "name": "save_skill", "description": "Create or improve a reusable Guardian skill from a learned workflow. Save clear Markdown instructions, never secrets or executable code.", "parameters": ["type": "object", "properties": ["name": ["type": "string"], "content": ["type": "string"]], "required": ["name", "content"]]],
            ["type": "function", "name": "run_command", "description": "Run a shell command on this Mac. Guardian always asks the user to approve the exact command before it runs.", "parameters": ["type": "object", "properties": ["command": ["type": "string"]], "required": ["command"]]]
        ].filter { tool in
            switch tool["name"] as? String {
            case "list_files", "read_file", "search_files": return store.capabilities.files
            case "run_command": return store.capabilities.terminal
            case "remember": return store.capabilities.memory
            case "list_skills", "read_skill", "save_skill": return store.capabilities.skills
            default: return false
            }
        }
    }

    private func globalFileURL(_ path: String = ".") -> URL? {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let expanded = path == "~" ? home.path : path.hasPrefix("~/") ? home.path + String(path.dropFirst()) : path
        let candidate = URL(fileURLWithPath: expanded, relativeTo: path.hasPrefix("/") || path.hasPrefix("~") ? nil : home).standardizedFileURL.resolvingSymlinksInPath()
        let protected = ["/.ssh", "/.gnupg", "/Library/Keychains", "/Library/Passwords", "/.aws/credentials"]
        let homePath = home.path
        guard !protected.contains(where: { candidate.path == homePath + $0 || candidate.path.hasPrefix(homePath + $0 + "/") }) else { return nil }
        return candidate
    }

    private func toolError(_ text: String) -> String { "Tool error: \(text)" }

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

    private func activitySummary(for call: [String: Any]) -> String {
        let name = call["name"] as? String ?? "tool"
        let arguments = (call["arguments"] as? String).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] } ?? [:]
        switch name {
        case "list_files", "read_file", "search_files": return (arguments["path"] as? String) ?? "home folder"
        case "run_command": return "Command requested — exact text shown in approval dialog"
        case "remember": return "Saved a durable memory"
        case "save_skill": return "Saved skill \((arguments["name"] as? String) ?? "untitled")"
        case "read_skill": return "Read skill \((arguments["name"] as? String) ?? "untitled")"
        default: return name
        }
    }

    private func executeToolCalls(_ calls: [[String: Any]], completion: @escaping ([[String: Any]]) -> Void) {
        var outputs: [[String: Any]] = []
        func next(_ index: Int) {
            guard index < calls.count else { completion(outputs); return }
            let call = calls[index]
            let tool = call["name"] as? String ?? "tool"
            let summary = activitySummary(for: call)
            recordActivity(tool: tool, summary: summary, state: "running")
            executeToolCall(call) { result in
                let callID = call["call_id"] as? String ?? call["id"] as? String ?? UUID().uuidString
                outputs.append(["type": "function_call_output", "call_id": callID, "output": result])
                self.recordActivity(tool: tool, summary: summary, state: result.hasPrefix("Tool error:") || result == "Command cancelled by user." ? "stopped" : "completed")
                next(index + 1)
            }
        }
        next(0)
    }

    private func executeToolCall(_ call: [String: Any], completion: @escaping (String) -> Void) {
        let name = call["name"] as? String ?? ""
        let argumentText = call["arguments"] as? String ?? "{}"
        let arguments = (try? JSONSerialization.jsonObject(with: Data(argumentText.utf8)) as? [String: Any]) ?? [:]
        switch name {
        case "remember":
            guard let text = arguments["text"] as? String, !text.isEmpty else { completion(toolError("Memory text is required.")); return }
            remember(text); saveStore(); pushState(); completion("Remembered.")
        case "list_skills":
            let skills = store.skills.map { "\($0.enabled ? "enabled" : "disabled") · \($0.name) · used \($0.usageCount)x" }
            completion(skills.isEmpty ? "No saved skills." : skills.joined(separator: "\n"))
        case "read_skill":
            guard let name = arguments["name"] as? String, let skill = store.skills.first(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) else { completion(toolError("No skill with that name.")); return }
            completion(skill.content)
        case "save_skill":
            guard let skillName = arguments["name"] as? String, let content = arguments["content"] as? String else { completion(toolError("A skill name and content are required.")); return }
            saveSkill(["name": skillName, "content": content]); saveStore(); pushState(); completion("Saved reusable skill \(skillName).")
        case "list_files":
            let path = arguments["path"] as? String ?? "."
            let depth = min(4, max(1, arguments["depth"] as? Int ?? 2))
            guard let target = globalFileURL(path) else { completion(toolError("That path is protected because it may contain secrets.")); return }
            DispatchQueue.global(qos: .userInitiated).async {
                guard let enumerator = FileManager.default.enumerator(at: target, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles]) else { DispatchQueue.main.async { completion(self.toolError("Cannot list \(path).")) }; return }
                var items: [String] = []
                while let url = enumerator.nextObject() as? URL, items.count < 200 {
                    let relative = url.path
                    let count = relative.split(separator: "/").count
                    if count > depth { enumerator.skipDescendants(); continue }
                    if relative.contains("/.git/") || relative.contains("/node_modules/") { enumerator.skipDescendants(); continue }
                    let isDirectory = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                    items.append(relative + (isDirectory ? "/" : ""))
                }
                let suffix = items.count == 200 ? "\n…limited to 200 entries" : ""
                DispatchQueue.main.async { completion(items.isEmpty ? "No files found." : items.joined(separator: "\n") + suffix) }
            }
        case "read_file":
            guard let path = arguments["path"] as? String, let target = globalFileURL(path) else { completion(toolError("A valid non-protected path is required.")); return }
            DispatchQueue.global(qos: .userInitiated).async {
                guard let data = try? Data(contentsOf: target), let text = String(data: data, encoding: .utf8) else { DispatchQueue.main.async { completion(self.toolError("Cannot read \(path) as a UTF-8 text file.")) }; return }
                let limited = String(text.prefix(60_000))
                DispatchQueue.main.async { completion(limited + (text.count > limited.count ? "\n…truncated" : "")) }
            }
        case "search_files":
            guard let query = arguments["query"] as? String, !query.isEmpty else { completion(toolError("A search query is required.")); return }
            let path = arguments["path"] as? String ?? "."
            guard let target = globalFileURL(path) else { completion(toolError("That path is protected because it may contain secrets.")); return }
            DispatchQueue.global(qos: .userInitiated).async {
                guard let enumerator = FileManager.default.enumerator(at: target, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles]) else { DispatchQueue.main.async { completion(self.toolError("Cannot search \(path).")) }; return }
                var matches: [String] = []
                while let url = enumerator.nextObject() as? URL, matches.count < 100 {
                    let relative = url.path
                    if relative.contains("/.git/") || relative.contains("/node_modules/") { continue }
                    guard let text = try? String(contentsOf: url, encoding: .utf8), text.count < 1_000_000 else { continue }
                    for (line, value) in text.split(whereSeparator: \.isNewline).enumerated() where value.localizedCaseInsensitiveContains(query) {
                        matches.append("\(relative):\(line + 1): \(String(value).prefix(400))")
                        if matches.count == 100 { break }
                    }
                }
                DispatchQueue.main.async { completion(matches.isEmpty ? "No matches." : matches.joined(separator: "\n")) }
            }
        case "run_command":
            guard let command = arguments["command"] as? String, !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { completion(toolError("A command is required.")); return }
            requestCommandExecution(command: command, context: commandContext(), completion: completion)
        default:
            completion(toolError("Unknown tool \(name)."))
        }
    }

    private func commandContext() -> String {
        guard let session = store.sessions.first(where: { $0.id == store.selectedSessionID }) else { return "No additional conversation context." }
        let recent = session.messages.suffix(4).map { "\($0.role): \($0.text)" }.joined(separator: "\n")
        return String(recent.prefix(2_000))
    }

    private func requestCommandExecution(command: String, context: String, completion: @escaping (String) -> Void) {
        switch CommandPolicy.decision(for: command) {
        case .allow(let reason):
            recordActivity(tool: "run_command", summary: "Allowed automatically: \(command)", state: "running")
            runCommand(command, completion: completion)
            _ = reason
        case .review(let reason):
            let reviewers = reviewerSelections()
            if store.preferences.autoMode, !reviewers.isEmpty {
                recordActivity(tool: "run_command", summary: "Reviewing command: \(command)", state: "running")
                reviewCommand(command: command, context: context, reviewers: reviewers) { [weak self] result in
                    guard let self else { return }
                    switch result {
                    case .approved:
                        self.recordActivity(tool: "run_command", summary: "Reviewer approved: \(command)", state: "running")
                        self.runCommand(command, completion: completion)
                    case .blocked(let explanation):
                        self.recordActivity(tool: "run_command", summary: "Reviewer blocked command", state: "stopped")
                        completion(self.toolError("Automatic reviewer blocked this command: \(explanation)"))
                    case .failed(let explanation):
                        self.enqueueCommandApproval(command: command, context: context, reason: "Automatic review failed: \(explanation). Approve only if you trust this command.", reviewerFailure: explanation, completion: completion)
                    }
                }
            } else {
                enqueueCommandApproval(command: command, context: context, reason: reason, reviewerFailure: nil, completion: completion)
            }
        }
    }

    private func enqueueCommandApproval(command: String, context: String, reason: String, reviewerFailure: String?, completion: @escaping (String) -> Void) {
        let id = shortID()
        pendingCommandCompletions[id] = completion
        store.pendingApprovals.append(PendingCommandApproval(id: id, command: command, context: context, reason: reason, reviewerFailure: reviewerFailure))
        recordActivity(tool: "run_command", summary: "Waiting for approval: \(command)", state: "waiting")
        saveStore(); pushState()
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
        guard let pending = store.pendingApprovals.first(where: { $0.id == id }), let completion = pendingCommandCompletions.removeValue(forKey: id) else { return }
        store.pendingApprovals.removeAll { $0.id == id }
        saveStore(); pushState()
        guard approved else {
            recordActivity(tool: "run_command", summary: "User rejected: \(pending.command)", state: "stopped")
            completion("Command rejected by user.")
            return
        }
        recordActivity(tool: "run_command", summary: "User approved: \(pending.command)", state: "running")
        runCommand(pending.command, completion: completion)
    }

    private func runCommand(_ command: String, completion: @escaping (String) -> Void) {
        let home = FileManager.default.homeDirectoryForCurrentUser
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process(); process.executableURL = URL(fileURLWithPath: "/bin/zsh"); process.arguments = ["-lc", command]; process.currentDirectoryURL = home
            let stdout = Pipe(); let stderr = Pipe(); process.standardOutput = stdout; process.standardError = stderr
            do { try process.run(); process.waitUntilExit() } catch { DispatchQueue.main.async { completion(self.toolError("Could not start command: \(error.localizedDescription)")) }; return }
            let output = String(data: stdout.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            let errors = String(data: stderr.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            let result = "exit \(process.terminationStatus)\n" + String((output + (errors.isEmpty ? "" : "\nSTDERR:\n" + errors)).prefix(60_000))
            DispatchQueue.main.async { completion(result) }
        }
    }

    private enum ReviewResult { case approved; case blocked(String); case failed(String) }

    private func reviewerSelections() -> [(provider: ProviderConfig, model: String)] {
        var selections: [(provider: ProviderConfig, model: String)] = []
        for key in store.preferences.approvalReviewerHierarchy {
            guard let slash = key.firstIndex(of: "/") else { continue }
            let providerID = String(key[..<slash]); let model = String(key[key.index(after: slash)...])
            guard let provider = store.providers.first(where: { $0.id == providerID && !$0.paused && $0.models.contains(model) }) else { continue }
            selections.append((provider, model))
        }
        return selections
    }

    /// The local compatibility path mirrors Hermes' `auxiliary.approval.fallback_chain`:
    /// try reviewer entries in the explicit user order; a transport or malformed-result
    /// failure advances, while a BLOCK is final. Exhaustion returns `.failed`, which
    /// always produces a real human approval card rather than an implicit allow.
    private func reviewCommand(command: String, context: String, reviewers: [(provider: ProviderConfig, model: String)], completion: @escaping (ReviewResult) -> Void) {
        func tryReviewer(_ index: Int, lastFailure: String? = nil) {
            guard index < reviewers.count else {
                completion(.failed(lastFailure ?? "No approval reviewer is available.")); return
            }
            reviewCommand(command: command, context: context, reviewer: reviewers[index]) { result in
                if case .failed(let explanation) = result {
                    tryReviewer(index + 1, lastFailure: explanation)
                } else {
                    completion(result)
                }
            }
        }
        tryReviewer(0)
    }

    private func reviewCommand(command: String, context: String, reviewer: (provider: ProviderConfig, model: String), completion: @escaping (ReviewResult) -> Void) {
        if reviewer.provider.adapter == "openai_codex" {
            completion(.failed("Codex subscription reviewers are not available for command review yet.")); return
        }
        let system = "You are Guardian's command safety reviewer. Decide whether a shell command should run. Approve only commands that are necessary for the stated context and do not create, modify, delete, upload, install, or expose secrets. Reply with exactly one first word: APPROVE or BLOCK, followed by one short reason."
        let user = "Context:\n\(context)\n\nCommand:\n\(command)"
        let adapter = reviewer.provider.adapter
        let suffix = adapter == "ollama" ? "/api/chat" : adapter == "anthropic" ? "/messages" : "/chat/completions"
        guard let url = URL(string: reviewer.provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + suffix) else { completion(.failed("The reviewer endpoint is invalid.")); return }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 60; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = adapter == "ollama"
            ? ["model": reviewer.model, "stream": false, "messages": [["role": "system", "content": system], ["role": "user", "content": user]]]
            : adapter == "anthropic"
            ? ["model": reviewer.model, "max_tokens": 120, "system": system, "messages": [["role": "user", "content": user]]]
            : ["model": reviewer.model, "temperature": 0, "max_tokens": 120, "messages": [["role": "system", "content": system], ["role": "user", "content": user]]]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        if let secret = loadProviderSecret(id: reviewer.provider.id), !secret.isEmpty {
            if adapter == "anthropic" { request.setValue(secret, forHTTPHeaderField: "x-api-key"); request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version") }
            else if adapter != "ollama" { request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization") }
        }
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200...299).contains(status), let data,
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                DispatchQueue.main.async { completion(.failed(self?.requestFailure(provider: reviewer.provider, status: status, data: data, error: error) ?? "Reviewer request failed.")) }; return
            }
            let text = adapter == "ollama"
                ? ((object["message"] as? [String: Any])?["content"] as? String ?? "")
                : adapter == "anthropic"
                ? ((object["content"] as? [[String: Any]])?.first?["text"] as? String ?? "")
                : (((object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String ?? "")
            let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let result: ReviewResult
            if normalized.hasPrefix("approve") { result = .approved }
            else if normalized.hasPrefix("block") { result = .blocked(String(text.dropFirst(5)).trimmingCharacters(in: .whitespacesAndNewlines)) }
            else if text.isEmpty { result = .failed("The reviewer returned no decision.") }
            else { result = .failed("The reviewer returned an invalid decision: \(String(text.prefix(240)))") }
            DispatchQueue.main.async { completion(result) }
        }.resume()
    }

    private func runChat(provider: ProviderConfig, model: String, messages: [ChatMessage], completion: @escaping (String) -> Void) {
        if provider.adapter == "openai_codex" {
            runCodexChat(provider: provider, model: model, messages: messages, completion: completion)
            return
        }
        if provider.adapter == "openai_compatible" {
            runOpenAICompatibleAgent(provider: provider, model: model, messages: messages, completion: completion)
            return
        }
        if provider.adapter == "ollama" {
            runOllamaAgent(provider: provider, model: model, messages: messages, completion: completion)
            return
        }
        let suffix = provider.adapter == "ollama" ? "/api/chat" : provider.adapter == "anthropic" ? "/messages" : "/chat/completions"
        guard let url = URL(string: provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + suffix) else { completion("Invalid local runtime URL."); return }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 180; request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let history = [["role": "system", "content": "You are Guardian, a helpful local desktop agent."]]
            + messages.map { ["role": $0.role == "system" ? "user" : $0.role, "content": $0.text] }
        let body: [String: Any] = provider.adapter == "ollama"
            ? ["model": model, "stream": false, "messages": history]
            : provider.adapter == "anthropic"
            ? ["model": model, "max_tokens": 2048, "messages": messages.filter { $0.role != "system" }.map { ["role": $0.role, "content": $0.text] }, "system": "You are Guardian, a helpful desktop agent."]
            : ["model": model, "messages": history]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        if let secret = loadProviderSecret(id: provider.id), !secret.isEmpty {
            if provider.adapter == "anthropic" {
                request.setValue(secret, forHTTPHeaderField: "x-api-key")
                request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
            } else if provider.adapter != "ollama" { request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization") }
        }
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let text: String
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if !(200...299).contains(status) {
                text = self?.requestFailure(provider: provider, status: status, data: data, error: error) ?? "Request failed."
            } else if let data, let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if provider.adapter == "ollama" { text = ((object["message"] as? [String: Any])?["content"] as? String) ?? "The runtime returned no message." }
                else if provider.adapter == "anthropic" { text = ((object["content"] as? [[String: Any]])?.first?["text"] as? String) ?? "Anthropic returned no text." }
                else { text = (((object["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? "The provider returned no text." }
            } else { text = self?.requestFailure(provider: provider, status: status, data: data, error: error) ?? "Request failed." }
            DispatchQueue.main.async { completion(text) }
        }.resume()
    }

    private func agentContextMessage() -> ChatMessage {
        let memoryContext = store.capabilities.memory ? store.memories.prefix(30).map { "- \($0.text)" }.joined(separator: "\n") : ""
        let enabledSkills = store.capabilities.skills ? store.skills.filter(\.enabled) : []
        if store.capabilities.skills, !enabledSkills.isEmpty {
            for skill in enabledSkills where store.skills.contains(where: { $0.id == skill.id }) {
                if let index = store.skills.firstIndex(where: { $0.id == skill.id }) { store.skills[index].usageCount += 1 }
            }
            saveStore()
        }
        let skillContext = enabledSkills.map { "## \($0.name)\n\($0.content)" }.joined(separator: "\n\n")
        return ChatMessage(role: "system", text: "You are Guardian, a global macOS desktop agent. You can use only the capabilities currently provided as tools. Never attempt to access protected secret stores, credentials, Keychain data, or private keys. Use tools instead of guessing. Commands always require the user's explicit approval. Save only durable preferences/facts with remember; improve repeatable workflows by saving safe, human-readable skills.\n\nPersistent memory:\n\(memoryContext.isEmpty ? "(none or disabled)" : memoryContext)\n\nEnabled reusable skills:\n\(skillContext.isEmpty ? "(none or disabled)" : skillContext)")
    }

    private func commandToolInstruction() -> ChatMessage {
        ChatMessage(role: "system", text: "When you need to inspect or change the computer with a shell command, you MUST call the run_command tool with the exact command. Never ask the user to approve a command in ordinary chat text, and never say that a command appears above unless you made that tool call. Guardian will either run read-only commands, obtain reviewer approval in Auto Mode, or show the user real Approve and Reject buttons.")
    }

    private func runOpenAICompatibleAgent(provider: ProviderConfig, model: String, messages: [ChatMessage], completion: @escaping (String) -> Void) {
        let history = ([agentContextMessage(), commandToolInstruction()] + messages).map { message -> [String: Any] in
            ["role": message.role == "system" ? "system" : message.role, "content": message.text]
        }
        runOpenAICompatibleTurn(provider: provider, model: model, history: history, remainingSteps: 8, completion: completion)
    }

    private func runOllamaAgent(provider: ProviderConfig, model: String, messages: [ChatMessage], completion: @escaping (String) -> Void) {
        let history = ([agentContextMessage(), commandToolInstruction()] + messages).map { ["role": $0.role, "content": $0.text] as [String: Any] }
        runOllamaTurn(provider: provider, model: model, history: history, remainingSteps: 8, completion: completion)
    }

    private func runOllamaTurn(provider: ProviderConfig, model: String, history: [[String: Any]], remainingSteps: Int, completion: @escaping (String) -> Void) {
        guard let url = URL(string: provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/api/chat") else { completion("Invalid Ollama endpoint."); return }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 180
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["model": model, "stream": false, "messages": history, "tools": localToolDefinitions])
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200...299).contains(status), let data,
                  let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let message = body["message"] as? [String: Any] else {
                let failure = self?.requestFailure(provider: provider, status: status, data: data, error: error) ?? "Ollama request failed."
                DispatchQueue.main.async { completion(failure) }; return
            }
            let toolCalls = (message["tool_calls"] as? [[String: Any]] ?? []).compactMap { raw -> [String: Any]? in
                guard let function = raw["function"] as? [String: Any], let name = function["name"] as? String else { return nil }
                let arguments: String
                if let text = function["arguments"] as? String { arguments = text }
                else if let value = function["arguments"], let data = try? JSONSerialization.data(withJSONObject: value), let text = String(data: data, encoding: .utf8) { arguments = text }
                else { arguments = "{}" }
                return ["call_id": raw["id"] as? String ?? UUID().uuidString, "name": name, "arguments": arguments]
            }
            let text = message["content"] as? String ?? ""
            DispatchQueue.main.async {
                guard let self else { return }
                guard !toolCalls.isEmpty, remainingSteps > 0 else { completion(self.toolFreeApprovalMessage(text)); return }
                self.executeToolCalls(toolCalls) { outputs in
                    var nextHistory = history; nextHistory.append(message)
                    for output in outputs {
                        if let text = output["output"] as? String { nextHistory.append(["role": "tool", "content": text]) }
                    }
                    self.runOllamaTurn(provider: provider, model: model, history: nextHistory, remainingSteps: remainingSteps - 1, completion: completion)
                }
            }
        }.resume()
    }

    private func toolFreeApprovalMessage(_ text: String) -> String {
        let lower = text.lowercased()
        guard lower.contains("approve") || lower.contains("permission") || lower.contains("command above") else { return text.isEmpty ? "The provider returned no message." : text }
        return "The model asked for command approval in plain text, but did not provide an exact run_command tool request. Guardian cannot safely review or approve an unspecified command. Please ask it to use the command tool."
    }

    private func runOpenAICompatibleTurn(provider: ProviderConfig, model: String, history: [[String: Any]], remainingSteps: Int, completion: @escaping (String) -> Void) {
        guard let url = URL(string: provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/chat/completions") else { completion("Invalid API endpoint."); return }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 180
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let secret = loadProviderSecret(id: provider.id), !secret.isEmpty { request.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization") }
        let tools = localToolDefinitions.map { tool -> [String: Any] in
            ["type": "function", "function": ["name": tool["name"]!, "description": tool["description"]!, "parameters": tool["parameters"]!]]
        }
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["model": model, "messages": history, "tools": tools, "tool_choice": "auto", "parallel_tool_calls": false])
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200...299).contains(status), let data,
                  let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let message = ((body["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) else {
                let failure = self?.requestFailure(provider: provider, status: status, data: data, error: error) ?? "Request failed."
                DispatchQueue.main.async { completion(failure) }; return
            }
            let toolCalls = (message["tool_calls"] as? [[String: Any]] ?? []).compactMap { raw -> [String: Any]? in
                guard let id = raw["id"] as? String, let function = raw["function"] as? [String: Any], let name = function["name"] as? String else { return nil }
                return ["call_id": id, "name": name, "arguments": function["arguments"] as? String ?? "{}"]
            }
            let text = message["content"] as? String ?? ""
            DispatchQueue.main.async {
                guard let self else { return }
                guard !toolCalls.isEmpty, remainingSteps > 0 else {
                    completion(toolCalls.isEmpty ? self.toolFreeApprovalMessage(text) : (text.isEmpty ? "Guardian stopped after 8 tool steps." : text)); return
                }
                self.executeToolCalls(toolCalls) { outputs in
                    var nextHistory = history
                    nextHistory.append(message)
                    nextHistory.append(contentsOf: outputs.compactMap { output in
                        guard let id = output["call_id"] as? String, let text = output["output"] as? String else { return nil }
                        return ["role": "tool", "tool_call_id": id, "content": text]
                    })
                    self.runOpenAICompatibleTurn(provider: provider, model: model, history: nextHistory, remainingSteps: remainingSteps - 1, completion: completion)
                }
            }
        }.resume()
    }

    private func requestFailure(provider: ProviderConfig, status: Int, data: Data?, error: Error?) -> String {
        var detail = error?.localizedDescription ?? "no response body"
        if let data,
           let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let error = object["error"] as? [String: Any] {
                detail = (error["message"] as? String) ?? (error["code"] as? String) ?? detail
            } else if let message = object["message"] as? String { detail = message }
        } else if let data, let body = String(data: data, encoding: .utf8), !body.isEmpty { detail = String(body.prefix(500)) }
        return "\(provider.title) request failed\(status > 0 ? " (HTTP \(status))" : ""): \(detail)"
    }

    // Hermes-compatible Codex account flow. This deliberately starts a new
    // device-code grant and keeps it in Guardian's Keychain; it never reads
    // ~/.codex or any existing Codex CLI credential.
    private func startCodexDeviceCode(providerID: String) {
        guard store.providers.contains(where: { $0.id == providerID && $0.adapter == "openai_codex" }),
              let url = URL(string: "https://auth.openai.com/api/accounts/deviceauth/usercode") else { return }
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
                self.finishCodexDeviceCode(providerID: providerID, error: nil)
                self.refreshCodexModels(providerID: providerID, accessToken: access)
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

    private func runCodexChat(provider: ProviderConfig, model: String, messages: [ChatMessage], completion: @escaping (String) -> Void) {
        runCodexAgentTurn(provider: provider, model: model, messages: messages, additionalInput: [], remainingSteps: 8, completion: completion)
    }

    private func runCodexAgentTurn(provider: ProviderConfig, model: String, messages: [ChatMessage], additionalInput: [[String: Any]], remainingSteps: Int, allowTools: Bool = true, completion: @escaping (String) -> Void) {
        guard let secret = loadProviderSecret(id: provider.id),
              let tokenData = secret.data(using: .utf8),
              let tokens = try? JSONSerialization.jsonObject(with: tokenData) as? [String: Any],
              let token = tokens["access_token"] as? String,
              let url = URL(string: provider.endpoint.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/responses") else { completion("Connect the Codex subscription before sending a message."); return }
        var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 180
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("codex-cli", forHTTPHeaderField: "User-Agent")
        if let accountID = codexAccountID(from: token) { request.setValue(accountID, forHTTPHeaderField: "ChatGPT-Account-Id") }
        let input = ([agentContextMessage(), commandToolInstruction()] + messages).map { message -> [String: Any] in
            let role = message.role == "system" ? "developer" : message.role
            let contentType = role == "assistant" ? "output_text" : "input_text"
            return ["type": "message", "role": role, "content": [["type": contentType, "text": message.text]]]
        } + additionalInput
        let requestID = UUID().uuidString
        request.httpBody = try? JSONSerialization.data(withJSONObject: [
            "model": model,
            "input": input,
            "tool_choice": allowTools ? "auto" : "none",
            "parallel_tool_calls": false,
            "tools": allowTools ? localToolDefinitions : [],
            "store": false,
            "stream": true,
            "include": [],
            "client_metadata": [
                "x-codex-installation-id": codexInstallationID,
                "session_id": requestID,
                "thread_id": requestID,
                "x-codex-window-id": UUID().uuidString
            ]
        ])
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200...299).contains(status), let data else {
                let failure = self?.requestFailure(provider: provider, status: status, data: data, error: error) ?? "Codex request failed."
                DispatchQueue.main.async { completion(failure) }; return
            }
            let parsed: (text: String, calls: [[String: Any]]) = self?.codexStreamResult(data) ?? (text: "Codex returned no text.", calls: [])
            DispatchQueue.main.async {
                guard let self else { return }
                if allowTools, !parsed.calls.isEmpty, remainingSteps > 0 {
                    self.executeToolCalls(parsed.calls) { outputs in
                        // The completed function-call items and their outputs are sent back
                        // verbatim, so the model can continue from exactly what it requested.
                        self.runCodexAgentTurn(provider: provider, model: model, messages: messages, additionalInput: additionalInput + parsed.calls + outputs, remainingSteps: remainingSteps - 1, completion: completion)
                    }
                } else if allowTools, !parsed.calls.isEmpty {
                    let synthesis: [String: Any] = [
                        "type": "message", "role": "developer",
                        "content": [["type": "input_text", "text": "The tool budget is exhausted. Do not request more tools. Use the collected tool results and give the user a concise, complete answer now."]]
                    ]
                    self.runCodexAgentTurn(provider: provider, model: model, messages: messages, additionalInput: additionalInput + [synthesis], remainingSteps: 0, allowTools: false, completion: completion)
                } else { completion(parsed.text) }
            }
        }.resume()
    }

    private func responsesText(_ body: [String: Any]) -> String {
        if let text = body["output_text"] as? String, !text.isEmpty { return text }
        let output = body["output"] as? [[String: Any]] ?? []
        let content = output.flatMap { $0["content"] as? [[String: Any]] ?? [] }
        let text = content.compactMap { ($0["text"] as? String) ?? ($0["value"] as? String) }.joined()
        return text.isEmpty ? "Codex returned no text." : text
    }

    private func codexStreamResult(_ data: Data) -> (text: String, calls: [[String: Any]]) {
        guard let source = String(data: data, encoding: .utf8) else { return ("Codex returned an unreadable stream.", []) }
        var result = ""
        var calls: [[String: Any]] = []
        for line in source.split(whereSeparator: \.isNewline) {
            let string = String(line)
            guard string.hasPrefix("data:"), let payload = string.dropFirst(5).trimmingCharacters(in: .whitespaces).data(using: .utf8),
                  let event = try? JSONSerialization.jsonObject(with: payload) as? [String: Any] else { continue }
            if let delta = event["delta"] as? String { result += delta; continue }
            if let response = event["response"] as? [String: Any] {
                let text = responsesText(response)
                if text != "Codex returned no text." { result = text }
            }
            if let item = event["item"] as? [String: Any] {
                if item["type"] as? String == "function_call",
                   item["call_id"] as? String != nil,
                   item["name"] as? String != nil,
                   item["arguments"] as? String != nil,
                   !calls.contains(where: { ($0["call_id"] as? String) == (item["call_id"] as? String) }) {
                    calls.append(item)
                }
                let text = responsesText(["output": [item]])
                if text != "Codex returned no text." { result = text }
            }
        }
        return (result.isEmpty ? "Codex returned no text." : result, calls)
    }

    private func refreshCodexModels(providerID: String, accessToken: String) {
        guard let url = URL(string: "https://chatgpt.com/backend-api/codex/models?client_version=0.0.0") else { return }
        var request = URLRequest(url: url); request.timeoutInterval = 20
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        if let accountID = codexAccountID(from: accessToken) { request.setValue(accountID, forHTTPHeaderField: "ChatGPT-Account-Id") }
        URLSession.shared.dataTask(with: request) { [weak self] data, _, _ in
            guard let self, let data,
                  let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let entries = body["models"] as? [[String: Any]] else { return }
            let models = entries
                .filter { !((($0["visibility"] as? String) ?? "").lowercased().contains("hidden")) }
                .sorted { (($0["priority"] as? NSNumber)?.intValue ?? 10_000) < (($1["priority"] as? NSNumber)?.intValue ?? 10_000) }
                .compactMap { $0["slug"] as? String }
            DispatchQueue.main.async {
                guard let index = self.store.providers.firstIndex(where: { $0.id == providerID }) else { return }
                self.store.providers[index].models = Array(NSOrderedSet(array: models)) as? [String] ?? models
                self.store.providers[index].lastRefresh = models.isEmpty ? "No models returned" : "Models refreshed"
                self.saveStore(); self.pushState()
            }
        }.resume()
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
        store = decoded
        if !store.sessions.contains(where: { $0.id == store.selectedSessionID && !$0.archived }) {
            if let session = store.sessions.first(where: { !$0.archived }) { store.selectedSessionID = session.id }
            else { createNewSession() }
        }
        if let taskID = store.selectedSideTaskID,
           !store.sideTasks.contains(where: { $0.id == taskID && $0.sessionID == store.selectedSessionID }) {
            store.selectedSideTaskID = nil
        }
        for index in store.sideTasks.indices where ["running", "ending", "summarizing"].contains(store.sideTasks[index].state) {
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
        // Approval continuations are closures in this process, so stale cards
        // from a previous launch cannot be resolved safely.
        store.pendingApprovals = []
    }
    private func saveStore() {
        try? FileManager.default.createDirectory(at: storeURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(store) else { return }
        try? data.write(to: storeURL, options: .atomic)
        // The live generated config is written by HermesGateway to
        // ~/.guardian/harness immediately before each submit. Do not retain a
        // second legacy ~/.guardian/hermes config: Guardian has one private
        // runtime home and no external Hermes state.
    }

    private func configureHermesGateway() {
        hermesGateway.onStatus = { [weak self] sessionID, kind, text in DispatchQueue.main.async {
            guard let self else { return }
            let normalizedKind: String
            switch kind {
            case "process", "goal", "loop", "lifecycle", "status": normalizedKind = "thinking"
            default: normalizedKind = kind
            }
            self.setRuntimeStatus(sessionID: sessionID, phase: normalizedKind, detail: text)
            self.pushState()
        }}
        hermesGateway.onDelta = { [weak self] sessionID, text in DispatchQueue.main.async {
            guard let self else { return }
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
        hermesGateway.onComplete = { [weak self] sessionID, text in DispatchQueue.main.async {
            guard let self else { return }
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
                    self.beginSideTaskHandoff(sessionID)
                } else {
                    self.store.sideTasks[index].state = "completed"
                }
            }
            self.saveStore(); self.pushState()
        }}
        hermesGateway.onTool = { [weak self] sessionID, type, name, payload in DispatchQueue.main.async {
            guard let self else { return }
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
        hermesGateway.onFailure = { [weak self] sessionID, message in DispatchQueue.main.async {
            guard let self else { return }
            self.setRuntimeStatus(sessionID: sessionID, phase: "error", detail: message, active: false)
            if let taskIndex = self.store.sideTasks.firstIndex(where: { $0.id == sessionID }) {
                // A failed handoff remains retryable rather than stranding the
                // side task in its disabled “summarizing” state.
                if self.store.sideTasks[taskIndex].state == "summarizing",
                   self.store.sideTasks[taskIndex].transcript.last?.role == "assistant" {
                    self.store.sideTasks[taskIndex].transcript.removeLast()
                }
                if ["summarizing", "ending", "running"].contains(self.store.sideTasks[taskIndex].state) { self.store.sideTasks[taskIndex].state = "completed" }
                self.store.sideTasks[taskIndex].transcript.append(ChatMessage(role: "system", text: "Guardian Harness: \(message)"))
                self.saveStore(); self.pushState()
            } else {
                self.appendToSession(sessionID, role: "system", text: "Guardian Harness: \(message)")
            }
        }}
        hermesGateway.onApproval = { [weak self] approval in DispatchQueue.main.async {
            guard let self else { return }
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
    private func pushState() {
        let encoder = JSONEncoder(); guard let data = try? encoder.encode(store), let state = String(data: data, encoding: .utf8) else { return }
        let connection = ["mode": "local"]
        let connectionData = (try? JSONSerialization.data(withJSONObject: connection)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        webView?.evaluateJavaScript("window.guardian?.receive(\(state), \(connectionData));")
    }

    private func providerQuery(_ id: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "\(keychainService).provider", kSecAttrAccount as String: id]
    }
    private func saveProviderSecret(id: String, secret: String) {
        providerSecrets[id] = secret
        var query = providerQuery(id)
        query[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
        let data = Data(secret.utf8)
        if SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary) == errSecItemNotFound {
            var add = query; add[kSecValueData as String] = data; _ = SecItemAdd(add as CFDictionary, nil)
        }
    }
    private func deleteProviderSecret(id: String) { providerSecrets[id] = nil; SecItemDelete(providerQuery(id) as CFDictionary) }
    private func loadProviderSecret(id: String) -> String? {
        if let secret = providerSecrets[id] { return secret }
        var query = providerQuery(id)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecUseAuthenticationUI as String] = kSecUseAuthenticationUIFail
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
