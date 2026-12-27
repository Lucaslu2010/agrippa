import Foundation
import CryptoKit

/// Private child-pipe demultiplexer. Never forwards credential frames to RPC,
/// replay, UI, or startup diagnostics. Byte framing also handles split UTF-8.
struct AgrippaPrivateOutputParser {
    struct CredentialUpdate {
        let providerID: String
        let epoch: String
        let tokens: [String: Any]
    }
    static let prefix = Data("GUARDIAN_PRIVATE_CREDENTIAL_UPDATE ".utf8)
    private var line = Data()
    private var discarding = false
    private static let maximumLineBytes = 131_072

    mutating func consume(_ bytes: Data, normal: (String) -> Void, credential: (CredentialUpdate) -> Void) {
        for byte in bytes {
            if byte == 10 {
                if !discarding {
                    if line.starts(with: Self.prefix) {
                        if let update = Self.decode(line.dropFirst(Self.prefix.count)) { credential(update) }
                    } else if let text = String(data: line, encoding: .utf8) { normal(text + "\n") }
                }
                line.removeAll(keepingCapacity: false); discarding = false
            } else if !discarding {
                if line.count >= Self.maximumLineBytes {
                    line.removeAll(keepingCapacity: false); discarding = true
                } else { line.append(byte) }
            }
        }
    }

    private static func decode(_ data: Data) -> CredentialUpdate? {
        guard let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = frame["provider_id"] as? String, !id.isEmpty, id.utf8.count <= 256,
              let epoch = frame["credential_epoch"] as? String, UUID(uuidString: epoch) != nil,
              let tokens = frame["tokens"] as? [String: Any],
              let access = tokens["access_token"] as? String, !access.isEmpty,
              let encoded = try? JSONSerialization.data(withJSONObject: tokens), encoded.count <= 65_536 else { return nil }
        return CredentialUpdate(providerID: id, epoch: epoch, tokens: tokens)
    }
}

/// Native/runtime protocol negotiation, independent of execution-engine identity.
struct AgrippaRuntimeContract {
    static let arguments = ["runtime", "--port", "0", "--parent-pid", String(ProcessInfo.processInfo.processIdentifier)]
    static func readyPort(_ line: String) -> Int? {
        let parts = line.trimmingCharacters(in: .newlines).components(separatedBy: " ")
        guard parts.count == 3, parts[0] == "AGRIPPA_RUNTIME_READY", parts[1] == "version=1",
              parts[2].hasPrefix("port=") else { return nil }
        let digits = String(parts[2].dropFirst(5))
        guard !digits.isEmpty, digits.utf8.allSatisfy({ (48...57).contains($0) }),
              let port = Int(digits), (1...65535).contains(port) else { return nil }
        return port
    }
    private struct Manifest: Decodable {
        let product: String
        let api_version: Int
        let rpc_protocol: String
        let websocket_path: String
    }
    static func accepts(_ data: Data) -> Bool {
        guard data.count <= 131_072, let value = try? JSONDecoder().decode(Manifest.self, from: data) else { return false }
        return value.product == "agrippa" && value.api_version == 1 && value.rpc_protocol == "tui-jsonrpc" && value.websocket_path == "/api/ws"
    }
}

/// Thin native client for Agrippa's private host and the retained core RPC wire.
/// Agrippa owns no tool loop here: the vendored core owns turns, tools,
/// approvals, and fallback behavior. This class only starts the local runtime,
/// verifies its API contract, performs JSON-RPC, and exposes native callbacks.
final class AgrippaGateway: NSObject, URLSessionWebSocketDelegate {
    struct Approval {
        let rpcID: String
        let sessionID: String
        let requestID: String
        let command: String
        let description: String
    }

    struct Question: Encodable {
        let qid: String
        let question: String
        let choices: [String]
        let multi_select: Bool

        init?(_ fields: [String: Any], single: Bool) {
            guard let id = single ? "q0" : fields["qid"] as? String,
                  !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let text = fields["question"] as? String,
                  !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            qid = id
            question = text
            if let list = fields["choices"], !(list is NSNull) {
                guard let values = list as? [String], values.count <= 4 else { return nil }
                choices = values
            } else { choices = [] }
            multi_select = fields["multi_select"] as? Bool ?? false
        }

        func accepts(_ answer: String) -> Bool {
            if !multi_select || answer.isEmpty { return true }
            guard let values = try? JSONDecoder().decode([String].self, from: Data(answer.utf8)) else { return false }
            return !values.isEmpty && values.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        }
    }

    struct Prompt: Encodable {
        let id = UUID().uuidString
        let gatewaySessionID: String
        let questions: [Question]
        var answers: [String: String] = [:]
    }

    struct Plan: Encodable {
        let todos: [[String: String]]
        let revision: Int
        let phase: String

        init?(_ payload: [String: Any]) {
            guard let revision = payload["revision"] as? Int, revision >= 0,
                  let items = payload["todos"] as? [[String: Any]] else { return nil }
            var rows = [[String: String]]()
            for item in items {
                guard let id = item["id"] as? String, let content = item["content"] as? String,
                      let status = item["status"] as? String,
                      ["pending", "in_progress", "completed", "cancelled"].contains(status) else { return nil }
                var row = ["id": id, "content": content, "status": status]
                row["parent"] = item["parent"] as? String
                rows.append(row)
            }
            self.revision = revision
            todos = rows
            if let phase = payload["phase"] as? String, ["planning", "executing", "finished"].contains(phase) {
                self.phase = phase
            } else if rows.contains(where: { $0["status"] == "in_progress" }) { phase = "executing" }
            else if rows.contains(where: { $0["status"] == "pending" }) { phase = "planning" }
            else { phase = "finished" }
        }
    }

    struct ContextUsage: Encodable {
        let used: Int
        let limit: Int
        let estimated: Bool

        init?(_ raw: Any?) {
            guard let fields = raw as? [String: Any], let used = fields["context_used"] as? Int,
                  let limit = fields["context_max"] as? Int, used > 0, limit > 0 else { return nil }
            self.used = used
            self.limit = limit
            estimated = fields["context_source"] as? String != "provider_usage" || fields["context_estimated"] as? Bool == true
        }
    }

    struct Interactions: Encodable {
        var pendingQuestions: [Prompt] = []
        var questionReceipts: [String: QuestionReceipt] = [:]
        var plans: [String: Plan] = [:]
        var contextUsage: [String: ContextUsage] = [:]
    }
    struct QuestionReceipt: Encodable {
        enum Status: String, Encodable {
            case answered, skipped, cancelled, expired
            static func submitted(_ answers: [String: String]) -> Status {
                answers.values.allSatisfy(\.isEmpty) ? .skipped : .answered
            }
        }
        let id: String
        let status: Status
    }
    enum QuestionIssue { case expired, invalid, changed, delivery }
    private struct Clarification {
        let rpcID: String
        let runtimeID: String
        let batch: Bool
        var prompt: Prompt
        var submitting = false
    }

    var onInteractions: ((Interactions) -> Void)?
    var onQuestionIssue: ((String, QuestionIssue) -> Void)?
    private var questions: [Clarification] = []
    private var receipts: [String: QuestionReceipt] = [:]
    private var closedQuestions = Set<String>()
    private var cancelling = Set<String>()
    private var plans: [String: Plan] = [:]
    private var contextUsage: [String: ContextUsage] = [:]
    private var revisions: [String: Int] = [:]

    var onDelta: ((String, String) -> Void)?
    var onComplete: ((String, String) -> Void)?
    var onManagedSteer: ((String, [String: Any]) -> Void)?
    var onManagedComplete: (([String: Any], String) -> Void)?
    var onRequestCancelled: ((String, String) -> Void)?
    /// Short progress events emitted by the harness between tool calls and
    /// output deltas. They are product-visible process summaries, not logs.
    var onStatus: ((String, String, String) -> Void)?
    /// The harness includes full, already-redacted tool arguments in lifecycle
    /// events. Agrippa uses them only for the session-local activity display
    /// (for example, the exact command currently running).
    var onTool: ((String, String, String, [String: Any]) -> Void)?
    var onApproval: ((Approval) -> Void)?
    var onFailure: ((String, String) -> Void)?
    var onSyncRequest: ((String, String, String, [String: Any], @escaping ([String: Any]) -> Void) -> Void)?
    var onGuardianUpdate: ((String, [String: Any]) -> Void)?
    /// Private native-only channel; never enters the ordinary event handler.
    var onPrivateCredentials: ((String, String, [String: Any]) -> Void)?
    private let callbackFence = GuardianCallbackFence()
    private var activeTurns: [String: String] = [:]
    private var userOperations = Set<UUID>()
    private var approvals: [String: String] = [:]
    /// Only used by native tests; bypasses process/filesystem/network startup.
    private let startBoundary: ((@escaping (Result<Void, Error>) -> Void) -> Void)?
    private let requestBoundary: ((String, [String: Any], @escaping ([String: Any]) -> Void) -> Void)?
    private var injectedStarted = false
    init(startBoundary: ((@escaping (Result<Void, Error>) -> Void) -> Void)? = nil,
         requestBoundary: ((String, [String: Any], @escaping ([String: Any]) -> Void) -> Void)? = nil) {
        self.startBoundary = startBoundary; self.requestBoundary = requestBoundary
        super.init()
    }
    // Installed and invoked on main. Keep callbacks bound to the gateway
    // which accepted the work, even while the other profile is visible.
    var deliveryScope: ((() -> Void) -> Void)?
    func sibling() -> AgrippaGateway {
        AgrippaGateway(startBoundary: startBoundary, requestBoundary: requestBoundary)
    }
    func currentCallbackValidator() -> () -> Bool {
        let epoch = callbackFence.current
        return { [weak self] in self?.callbackFence.accepts(epoch) == true }
    }
    func deliverToMain(_ callback: @escaping () -> Void) {
        let epoch = callbackFence.current
        DispatchQueue.main.async { [weak self] in
            guard self?.callbackFence.accepts(epoch) == true else { return }
            if let scope = self?.deliveryScope { scope(callback) } else { callback() }
        }
    }
    func checkIdle(forRouteChange: Bool = false, _ completion: @escaping (Bool) -> Void) {
        queue.async {
            let idle = self.activeTurns.isEmpty && self.userOperations.isEmpty && self.approvals.isEmpty
            let ready = idle && (!forRouteChange || (self.pending.isEmpty && !self.configuring && self.configurationWaiters.isEmpty))
            DispatchQueue.main.async { completion(ready) }
        }
    }
    private var accountID: String?
    private var deviceID: String?
    private var configureGeneration = 0
    private var configured = false
    private var configuring = false
    private var configurationWaiters: [(Bool) -> Void] = []
    private var runtimeConfiguration: String?
    private var accountNamespace = "https://agrippa.wh1spered.com"

    // Pure path selection; account identifiers never become filesystem components.
    static func runtimeHome(base: URL, namespace: String, accountID: String?) throws -> URL {
        guard let accountID else { return base.appendingPathComponent("harness-local", isDirectory: true) }
        guard let components = URLComponents(string: namespace), components.scheme == "https",
              let host = components.host, !host.isEmpty, host == host.lowercased(),
              components.user == nil, components.password == nil, components.port == nil,
              components.path.isEmpty, components.query == nil, components.fragment == nil else {
            throw NSError(domain: "GuardianHarness", code: 8, userInfo: [NSLocalizedDescriptionKey: "Invalid server namespace."])
        }
        guard !accountID.isEmpty, accountID.utf8.count <= 256,
              accountID.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 }) else {
            throw NSError(domain: "GuardianHarness", code: 8, userInfo: [NSLocalizedDescriptionKey: "Invalid account identity."])
        }
        let material = Data((namespace + "\u{0}" + accountID).utf8)
        let digest = SHA256.hash(data: material).map { String(format: "%02x", $0) }.joined()
        return base.appendingPathComponent("harness-accounts", isDirectory: true).appendingPathComponent(digest, isDirectory: true)
    }

    struct SyncSession {
        let accountID: String
        let logicalID: String
        let cwd: String
        let workspaceID: String?
    }

    func setAccount(_ account: String?, device: String?, server: String = "https://agrippa.wh1spered.com",
                    force: Bool = false, completion: @escaping () -> Void = {}) {
        queue.async {
            if force || self.accountID != account || self.deviceID != device || self.accountNamespace != server {
                self.shutdownRuntime()
                self.accountID = account; self.deviceID = device; self.accountNamespace = server
            }
            DispatchQueue.main.async(execute: completion)
        }
    }

    private func shutdownRuntime() {
        callbackFence.advance(); injectedStarted = false
        configureGeneration += 1; configured = false; configuring = false
        let waiters = configurationWaiters; configurationWaiters.removeAll()
        for waiter in waiters { waiter(false) }
        let callbacks = pending.values; pending.removeAll()
        for callback in callbacks { callback(["error": "Agrippa runtime identity changed."]) }
        failAll("Agrippa runtime identity changed.")
        task?.cancel(with: .goingAway, reason: nil); task = nil
        if let process, process.isRunning { process.terminate() }
        process = nil; port = nil; runtimeConfiguration = nil; session?.invalidateAndCancel(); session = nil
        localToRuntime.removeAll(); runtimeToLocal.removeAll(); buffers.removeAll()
        approvals.removeAll(); userOperations.removeAll()
        resetInteractions()
    }

    private func configureAccount() {
        guard !configuring else { return }
        guard let accountID, let deviceID else { call("guardian.disconnect", params: [:]) { _ in }; return }
        configuring = true
        let generation = configureGeneration
        call("guardian.configure", params: ["account_id": accountID, "device_id": deviceID]) { result in
            guard generation == self.configureGeneration else { return }
            self.configuring = false
            self.configured = result["error"] == nil && result["account_id"] as? String == accountID && result["device_id"] as? String == deviceID
            let waiters = self.configurationWaiters; self.configurationWaiters.removeAll()
            for waiter in waiters { waiter(self.configured) }
        }
    }

    private func whenConfigured(_ completion: @escaping (Bool) -> Void) {
        guard accountID != nil, deviceID != nil, (task != nil || injectedStarted) else { completion(false); return }
        if configured { completion(true); return }
        guard configurationWaiters.count < 128 else { completion(false); return }
        configurationWaiters.append(completion)
        if !configuring { configureAccount() }
    }

    func guardianCall(_ method: String, params: [String: Any] = [:], start: Bool = false,
                      configuration: String = "", environment: [String: String] = [:],
                      background: Bool = false,
                      completion: @escaping ([String: Any]) -> Void) {
        queue.async {
            let token = UUID()
            if start && !background { self.userOperations.insert(token) }
            var finished = false
            let finish: ([String: Any]) -> Void = { result in
                guard !finished else { return }; finished = true
                self.userOperations.remove(token)
                completion(result)
            }
            guard self.accountID != nil else { finish(["error": "Sign in to Agrippa first."]); return }
            let generation = self.configureGeneration
            let invoke = { self.whenConfigured { ok in
                guard generation == self.configureGeneration, ok else { finish(["error": "Agrippa account configuration failed."]); return }
                self.call(method, params: params, completion: finish)
            } }
            if start {
                self.ensureStarted(configuration: configuration, environment: environment) { result in
                    switch result { case .success: invoke(); case .failure: finish(["error": "Agrippa Harness is unavailable."]) }
                }
            } else if self.task != nil || self.injectedStarted { invoke() }
            else { finish(["error": "Agrippa Harness is not running."]) }
        }
    }

    /// Local-only managed conversations do not require Agrippa account transport.
    /// RPC results are fenced by the same runtime generation as ordinary turns.
    func conversationCall(_ method: String, params: [String: Any], configuration: String,
                          environment: [String: String], requiresConfiguration: Bool = false,
                          completion: @escaping ([String: Any]) -> Void) {
        queue.async {
            let generation = self.configureGeneration, token = UUID()
            self.userOperations.insert(token)
            if method == "agrippa.conversation.submit", let local = params["conversation_id"] as? String {
                self.beginInteractions(local)
                self.activeTurns[local] = (params["operation_id"] as? String) ?? UUID().uuidString
            } else if method == "agrippa.conversation.cancel", let local = params["conversation_id"] as? String {
                self.cancelling.insert(local)
                self.withdrawQuestions(local)
            }
            self.ensureStarted(configuration: configuration, environment: environment) { started in
                guard generation == self.configureGeneration else { return }
                let finish: ([String: Any]) -> Void = { result in
                    self.userOperations.remove(token)
                    guard generation == self.configureGeneration else { return }
                    self.deliverToMain {
                        completion(result)
                        guard method == "agrippa.conversation.open",
                              let local = params["conversation_id"] as? String, result["conversation_id"] as? String == local,
                              let runtime = result["session_id"] as? String else { return }
                        self.queue.async {
                            guard self.configureGeneration == generation, self.localToRuntime[local] == runtime else { return }
                            self.restoreInteractions(result, runtime: runtime, local: local)
                        }
                    }
                }
                guard case .success = started else { finish(["error": "Agrippa runtime is unavailable.", "not_dispatched": true]); return }
                if requiresConfiguration || method == "agrippa.conversation.sync" {
                    self.whenConfigured { ready in
                        guard ready else { finish(["error": "Account synchronization is unavailable."]); return }
                        self.call(method, params: params, completion: finish)
                    }
                } else { self.call(method, params: params, completion: finish) }
            }
        }
    }

    func endManagedTurn(_ localID: String) {
        queue.async {
            self.activeTurns.removeValue(forKey: localID)
            self.withdrawQuestions(localID)
            self.approvals = self.approvals.filter { $0.value != localID }
        }
    }

    func unbind(localID: String) {
        queue.async { self.removeBinding(localID) }
    }

    func bind(localID: String, runtimeID: String) {
        queue.async { self.installBinding(localID, runtimeID) }
    }

    private func removeBinding(_ local: String) {
        if let old = localToRuntime.removeValue(forKey: local) { runtimeToLocal.removeValue(forKey: old) }
        withdrawQuestions(local)
        beginInteractions(local)
        revisions.removeValue(forKey: local)
    }

    private func installBinding(_ local: String, _ runtime: String) {
        guard localToRuntime[local] != runtime else { return }
        if let previous = runtimeToLocal[runtime] { removeBinding(previous) }
        removeBinding(local)
        localToRuntime[local] = runtime
        runtimeToLocal[runtime] = local
    }

    private let queue = DispatchQueue(label: "dev.guardian.agrippa.gateway")
    private var process: Process?
    private var task: URLSessionWebSocketTask?
    private var session: URLSession?
    private var port: Int?
    private var sessionToken = ""
    private var nextID = 1
    private var pending: [Int: ([String: Any]) -> Void] = [:]
    private var localToRuntime: [String: String] = [:]
    private var runtimeToLocal: [String: String] = [:]
    private var buffers: [String: String] = [:]

    func submit(localSessionID: String, title: String, priorMessages: [ChatMessage], prompt: String,
                configuration: String, environment: [String: String], isolatedToConversation: Bool = false,
                sync: SyncSession? = nil, requiresExistingRuntime: Bool = false) {
        queue.async { [weak self] in
            guard let self, self.activeTurns[localSessionID] == nil else { return }
            let token = UUID().uuidString, generation = self.configureGeneration
            self.beginInteractions(localSessionID)
            self.activeTurns[localSessionID] = token
            self.ensureStarted(configuration: configuration, environment: environment) { result in
                guard self.activeTurns[localSessionID] == token, self.configureGeneration == generation else { return }
                switch result {
                case .failure(let error): self.fail(localSessionID, error.localizedDescription)
                case .success:
                    if let sync {
                        self.whenConfigured { ok in
                            guard ok, self.accountID == sync.accountID else { self.fail(localSessionID, "Agrippa account configuration failed."); return }
                            if let runtime = self.localToRuntime[localSessionID] {
                                self.submitPrompt(runtimeSessionID: runtime, localSessionID: localSessionID, text: prompt)
                            } else {
                                self.createSession(localSessionID: localSessionID, title: title, priorMessages: priorMessages, prompt: prompt, isolatedToConversation: false, sync: sync)
                            }
                        }
                    } else if let runtime = self.localToRuntime[localSessionID] {
                        self.submitPrompt(runtimeSessionID: runtime, localSessionID: localSessionID, text: prompt)
                    } else if requiresExistingRuntime {
                        self.fail(localSessionID, "This isolated repair session must be reopened from its issue.")
                    } else {
                        self.createSession(localSessionID: localSessionID, title: title, priorMessages: priorMessages,
                                           prompt: prompt, isolatedToConversation: isolatedToConversation, sync: nil)
                    }
                }
            }
        }
    }

    func respond(to approval: Approval, choice: String) {
        queue.async { [weak self] in
            guard let self, self.approvals.removeValue(forKey: approval.rpcID) != nil else { return }
            self.send(["jsonrpc": "2.0", "id": approval.rpcID, "result": ["choice": choice]])
        }
    }

    private var retiringProcess: Process?

    func restartAfterStall(completion: @escaping () -> Void) {
        queue.async {
            guard self.retiringProcess == nil else { return }
            let child = self.process
            if child?.isRunning == true { self.retiringProcess = child }
            self.shutdownRuntime()
            let deadline = DispatchTime.now() + 8
            func waitForExit() {
                if let child = self.retiringProcess, child.isRunning {
                    if DispatchTime.now() >= deadline { kill(child.processIdentifier, SIGKILL) }
                    self.queue.asyncAfter(deadline: .now() + 0.1, execute: waitForExit)
                    return
                }
                self.retiringProcess = nil
                DispatchQueue.main.async(execute: completion)
            }
            waitForExit()
        }
    }

    func stop() {
        queue.async { [weak self] in self?.shutdownRuntime() }
    }

    private func ensureStarted(configuration: String, environment: [String: String], generation: Int? = nil, completion: @escaping (Result<Void, Error>) -> Void) {
        guard retiringProcess == nil else {
            completion(.failure(URLError(.resourceUnavailable))); return
        }
        if (task != nil || process != nil || injectedStarted), let current = runtimeConfiguration, current != configuration {
            completion(.failure(NSError(domain: "GuardianHarness", code: 10, userInfo: [NSLocalizedDescriptionKey: "Model routing changed. Restart Agrippa to apply it without altering active sessions."]))); return
        }
        if generation == nil {
            if injectedStarted { completion(.success(())); return }
            let epoch = configureGeneration
            var finished = false
            let finish: (Result<Void, Error>) -> Void = { result in
                guard !finished else { return }; finished = true; completion(result)
            }
            queue.asyncAfter(deadline: .now() + 30) {
                guard !finished else { return }
                if self.configureGeneration == epoch, self.task == nil { self.shutdownRuntime() }
                finish(.failure(URLError(.timedOut)))
            }
            if let startBoundary {
                startBoundary { result in self.queue.async {
                    if case .success = result, self.configureGeneration == epoch {
                        self.injectedStarted = true; self.runtimeConfiguration = configuration
                    }
                    finish(result)
                } }
            } else {
                ensureStarted(configuration: configuration, environment: environment, generation: epoch, completion: finish)
            }
            return
        }
        let generation = generation ?? configureGeneration
        guard generation == configureGeneration else {
            completion(.failure(NSError(domain: "GuardianHarness", code: 9, userInfo: [NSLocalizedDescriptionKey: "Runtime identity changed."]))); return
        }
        let home: URL
        do { home = try prepareHome(configuration: configuration) }
        catch { completion(.failure(error)); return }
        if task != nil { completion(.success(())); return }
        guard process == nil else {
            // Agrippa is still booting; retry very shortly instead of racing its port sentinel.
            queue.asyncAfter(deadline: .now() + 0.1) { self.ensureStarted(configuration: configuration, environment: environment, generation: generation, completion: completion) }
            return
        }
        do {
            let executable = try agrippaExecutable()
            let child = Process()
            child.executableURL = executable
            child.arguments = AgrippaRuntimeContract.arguments
            // Only the host may supply credentials for the selected routes.
            var childEnvironment = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("GUARDIAN_HARNESS_") }
            for (key, value) in environment { childEnvironment[key] = value }
            childEnvironment["GUARDIAN_HARNESS_HOME"] = home.path
            // The private native host requires a fresh process credential. It
            // consumes this before core imports; tools never inherit the token.
            sessionToken = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            childEnvironment["AGRIPPA_RUNTIME_TOKEN"] = sessionToken
            childEnvironment.removeValue(forKey: "AGRIPPA_DASHBOARD_SESSION_TOKEN")
            child.environment = childEnvironment
            let stdout = Pipe(); let stderr = Pipe()
            child.standardOutput = stdout; child.standardError = stderr
            process = child
            runtimeConfiguration = configuration
            var output = ""
            var privateOutput = AgrippaPrivateOutputParser()
            stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let bytes = handle.availableData
                self?.queue.async {
                    guard let self, self.process === child, generation == self.configureGeneration else { return }
                    privateOutput.consume(bytes, normal: { text in
                        self.consumeStartup(text, output: &output, completion: completion)
                    }, credential: { update in
                        self.onPrivateCredentials?(update.providerID, update.epoch, update.tokens)
                    })
                }
            }
            // Child stderr may contain third-party authentication diagnostics.
            // Drain it, but never retain or publish it as a user-facing error.
            stderr.fileHandleForReading.readabilityHandler = { handle in _ = handle.availableData }
            child.terminationHandler = { [weak self] terminated in
                self?.queue.async {
                    guard let self, self.process === terminated else { return }
                    if self.task == nil {
                        let message = "Agrippa Harness stopped before its gateway was ready. Check the runtime installation and reconnect your model account if needed."
                        completion(.failure(NSError(domain: "GuardianHarness", code: Int(terminated.terminationStatus), userInfo: [NSLocalizedDescriptionKey: message])))
                    }
                    self.process = nil
                }
            }
            try child.run()
        } catch {
            process = nil; runtimeConfiguration = nil
            completion(.failure(error))
        }
    }

    private func consumeStartup(_ text: String, output: inout String, completion: @escaping (Result<Void, Error>) -> Void) {
        output = String((output + text).suffix(4_096))
        guard port == nil, let foundPort = text.split(separator: "\n").compactMap({ AgrippaRuntimeContract.readyPort(String($0)) }).first else { return }
        port = foundPort
        connect(port: foundPort, completion: completion)
    }

    private func connect(port: Int, completion: @escaping (Result<Void, Error>) -> Void) {
        guard let manifestURL = URL(string: "http://127.0.0.1:\(port)/api/runtime"),
              let wsURL = URL(string: "ws://127.0.0.1:\(port)/api/ws?token=\(sessionToken)") else { completion(.failure(URLError(.badURL))); return }
        let generation = configureGeneration
        let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)
        self.session = session
        var request = URLRequest(url: manifestURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.setValue("Bearer \(sessionToken)", forHTTPHeaderField: "Authorization")
        session.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            self.queue.async {
                guard self.session === session, generation == self.configureGeneration, self.port == port else { return }
                guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200,
                      let data, AgrippaRuntimeContract.accepts(data) else {
                    self.shutdownRuntime()
                    completion(.failure(NSError(domain: "AgrippaRuntime", code: 1,
                        userInfo: [NSLocalizedDescriptionKey: "The bundled Agrippa runtime API is unavailable or incompatible."])))
                    return
                }
                let task = session.webSocketTask(with: wsURL)
                self.task = task
                task.resume()
                self.receive(completion: completion)
                self.configureAccount()
                completion(.success(()))
            }
        }.resume()
    }

    // The process credential must never follow redirects, even to another
    // loopback service. A bundled runtime has no redirect-based API negotiation.
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    private func receive(completion: @escaping (Result<Void, Error>) -> Void) {
        guard let socket = task else { return }
        socket.receive { [weak self] result in
            guard let self else { return }
            self.queue.async {
                guard self.task === socket else { return }
                switch result {
                case .failure(let error):
                    self.callbackFence.advance()
                    self.task = nil; self.configured = false; self.configuring = false
                    self.process?.terminate(); self.process = nil; self.port = nil
                    self.configureGeneration += 1
                    let callbacks = self.pending.values; self.pending.removeAll()
                    for callback in callbacks { callback(["error": "Gateway disconnected."]) }
                    let waiters = self.configurationWaiters; self.configurationWaiters.removeAll()
                    for waiter in waiters { waiter(false) }
                    self.failAll(error.localizedDescription)
                    self.localToRuntime.removeAll(); self.runtimeToLocal.removeAll(); self.approvals.removeAll(); self.userOperations.removeAll()
                    self.resetInteractions()
                case .success(let message):
                    let data: Data?
                    switch message { case .string(let string): data = string.data(using: .utf8); case .data(let bytes): data = bytes; @unknown default: data = nil }
                    if let data, let frame = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { self.handle(frame) }
                    self.receive(completion: completion)
                }
            }
        }
    }

    private func createSession(localSessionID: String, title: String, priorMessages: [ChatMessage], prompt: String,
                               isolatedToConversation: Bool, sync: SyncSession?) {
        let messages = priorMessages.map { ["role": $0.role, "content": $0.text] }
        let source = isolatedToConversation ? "guardian_side_task" : "guardian"
        var params: [String: Any] = ["source": source, "cwd": FileManager.default.homeDirectoryForCurrentUser.path, "title": title, "messages": messages]
        let method: String
        if let sync {
            method = "guardian.session.create"
            params = ["logical_session_id": sync.logicalID, "cwd": sync.cwd, "title": title, "messages": messages]
            if let workspaceID = sync.workspaceID { params["workspace_id"] = workspaceID }
        } else { method = "session.create" }
        let generation = configureGeneration, token = activeTurns[localSessionID]
        call(method, params: params) { [weak self] result in
            guard let self, self.activeTurns[localSessionID] == token else { return }
            if self.configureGeneration != generation || (sync != nil && self.accountID != sync?.accountID) {
                self.fail(localSessionID, "Account changed before session creation completed."); return
            }
            guard let runtime = result["session_id"] as? String else { self.fail(localSessionID, "Agrippa did not create a session."); return }
            self.installBinding(localSessionID, runtime)
            self.restoreInteractions(result, runtime: runtime, local: localSessionID)
            self.submitPrompt(runtimeSessionID: runtime, localSessionID: localSessionID, text: prompt)
        }
    }

    private func submitPrompt(runtimeSessionID: String, localSessionID: String, text: String) {
        buffers[runtimeSessionID] = ""
        let token = activeTurns[localSessionID]
        call("prompt.submit", params: ["session_id": runtimeSessionID, "text": text]) { [weak self] result in
            guard let self, self.activeTurns[localSessionID] == token else { return }
            if let error = result["error"] as? String { self.fail(localSessionID, error) }
        }
    }

    private func call(_ method: String, params: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        guard pending.count < 128, (task != nil || injectedStarted) else { completion(["error": "Gateway unavailable or busy."]); return }
        let id = nextID; nextID += 1; pending[id] = completion
        if let requestBoundary {
            requestBoundary(method, params) { result in
                self.queue.async { self.pending.removeValue(forKey: id)?(result) }
            }
        } else { send(["jsonrpc": "2.0", "id": id, "method": method, "params": params]) }
        let timeout: TimeInterval = ["agrippa.conversation.chat", "agrippa.conversation.sync", "guardian.takeover", "agrippa.recovery.preview"].contains(method) ? 180 : (method.hasPrefix("agrippa.watch.") ? 60 : 30)
        queue.asyncAfter(deadline: .now() + timeout) { self.pending.removeValue(forKey: id)?(["error": "Gateway request timed out."]) }
    }

    private func send(_ frame: [String: Any], completion: ((Bool) -> Void)? = nil) {
        #if GUARDIAN_MODE_TESTS
        if let sentFrameForTesting { sentFrameForTesting(frame); completion?(true); return }
        #endif
        guard let socket = task, let data = try? JSONSerialization.data(withJSONObject: frame),
              let text = String(data: data, encoding: .utf8) else { completion?(false); return }
        socket.send(.string(text)) { [weak self] error in
            guard let self, let completion else { return }
            self.queue.async {
                guard self.task === socket else { return }
                completion(error == nil)
            }
        }
    }

    private func guardianUpdate(_ data: [String: Any]) {
        guard let accountID, let deviceID else { return }
        // Bind on the serial socket queue, before any tool, question or token.
        for row in data["sessions"] as? [[String: Any]] ?? [] {
            guard row["automatic"] as? Bool == true, row["owner_device"] as? String == deviceID,
                  row["status"] as? String == "continuing", let id = row["logical_session_id"] as? String,
                  let runtime = row["session_id"] as? String, let operation = row["operation_id"] as? String,
                  UUID(uuidString: operation) != nil else { continue }
            installBinding(id, runtime)
            activeTurns[id] = operation
        }
        onGuardianUpdate?(accountID, data)
    }

    // Keep the real wire dispatcher testable without starting the user's profile.
    func handle(_ frame: [String: Any]) {
        if let id = frame["id"] as? Int, let callback = pending.removeValue(forKey: id) {
            if let result = frame["result"] as? [String: Any] { callback(result); return }
            let error = frame["error"] as? [String: Any]
            if error?["code"] as? Int == 4704, let data = error?["data"] as? [String: Any],
               let reason = data["reason"] as? String, reason.utf8.count <= 32 {
                callback(["error":"Workspace unavailable.", "projectReason":reason])
            } else if error?["code"] as? Int == 4703, let data = error?["data"] as? [String: Any],
               let reason = data["recovery_reason"] as? String, reason.utf8.count <= 32 {
                callback(["error": "Recovery incomplete.", "recoveryReason": reason])
            } else { callback(["error": error?["message"] as? String ?? "Gateway request failed."]) }
            return
        }
        guard let method = frame["method"] as? String else { return }
        if method == "guardian.sync", let id = frame["id"] {
            guard let params = frame["params"] as? [String: Any],
                  let operation = params["operation"] as? String, let payload = params["payload"] as? [String: Any],
                  let sessionID = params["session_id"] as? String else {
                send(["jsonrpc": "2.0", "id": id, "result": ["ok": false, "result": [:], "error": "Invalid sync request"]]); return
            }
            guard let onSyncRequest, let account = accountID, let device = deviceID,
                  params["account_id"] as? String == account, params["device_id"] as? String == device else {
                send(["jsonrpc": "2.0", "id": id, "result": ["ok": false, "result": [:], "error": "Account or device mismatch"]]); return
            }
            _ = sessionID
            let generation = configureGeneration
            onSyncRequest(account, device, operation, payload) { result in
                self.queue.async {
                    guard self.configureGeneration == generation, self.accountID == account, self.deviceID == device else { return }
                    self.send(["jsonrpc": "2.0", "id": id, "result": result])
                }
            }
            return
        }
        if method == "guardian.update", let params = frame["params"] as? [String: Any] { guardianUpdate(params); return }
        if method == "clarify" { receiveQuestion(frame); return }
        if method == "approval", let id = frame["id"] as? String, let params = frame["params"] as? [String: Any] {
            let runtime = params["session_id"] as? String ?? ""
            let approval = Approval(rpcID: id, sessionID: runtimeToLocal[runtime] ?? runtime, requestID: params["request_id"] as? String ?? "", command: params["command"] as? String ?? "", description: params["description"] as? String ?? "Agrippa requires approval.")
            approvals[id] = approval.sessionID
            onApproval?(approval); return
        }
        guard method == "event", let params = frame["params"] as? [String: Any], let type = params["type"] as? String else { return }
        let runtime = params["session_id"] as? String ?? ""
        let local = runtimeToLocal[runtime] ?? runtime
        let payload = params["payload"] as? [String: Any] ?? [:]
        switch type {
        case "request.cancel":
            guard let id = payload["id"] as? String else { return }
            let kind = payload["method"] as? String
            if (kind == nil || kind == "clarify"), let index = questions.firstIndex(where: { $0.rpcID == id && $0.runtimeID == runtime }) {
                let expired = payload["reason"] as? String == "timeout"
                closeQuestion(index, expired ? .expired : .cancelled)
                if expired { onQuestionIssue?("clarify", .expired) }
            } else if (kind == nil || kind == "approval"), approvals[id] == local {
                approvals.removeValue(forKey: id); onRequestCancelled?(local, id)
            }
        case "todo.updated":
            if let owner = runtimeToLocal[runtime] { updatePlan(owner, payload) }
        case "guardian.update":
            if let update = params["payload"] as? [String: Any] { guardianUpdate(update) }
        case "agrippa.steer":
            if runtimeToLocal[runtime] == local, payload["conversation_id"] as? String == local {
                onManagedSteer?(local, payload)
            }
        case "message.start": onStatus?(local, "thinking", "Thinking")
        case "thinking.delta": break
        case "status.update": onStatus?(local, (payload["kind"] as? String) ?? "thinking", (payload["text"] as? String) ?? "Working")
        case "message.delta":
            let text = payload["text"] as? String ?? ""; buffers[runtime, default: ""] += text; onDelta?(local, text)
        case "message.complete":
            if let metadata = payload["agrippa"] as? [String: Any], let active = activeTurns[local],
               metadata["operation_id"] as? String != active || metadata["conversation_id"] as? String != local { return }
            let text = (payload["text"] as? String) ?? (payload["message"] as? String) ?? buffers[runtime] ?? ""
            if let status = payload["status"] as? String, status == "error" || status == "interrupted" {
                fail(local, (payload["error"] as? String) ?? (payload["failure_reason"] as? String) ?? "The harness turn \(status).")
            } else {
                activeTurns.removeValue(forKey: local)
                if let usage = ContextUsage(payload["usage"]) {
                    contextUsage[local] = usage
                    publishInteractions()
                }
                withdrawQuestions(local)
                approvals = approvals.filter { $0.value != local }
                if let metadata = payload["agrippa"] as? [String: Any] {
                    if payload["status"] as? String == "complete" { onManagedComplete?(metadata, text) }
                    else { fail(local, "Managed terminal outcome requires operation reconciliation.") }
                } else { onComplete?(local, text) }
            }
        case "tool.start", "tool.complete", "tool.generating":
            onTool?(local, type, (payload["name"] as? String) ?? (payload["tool"] as? String) ?? "tool", payload)
        case "error": fail(local, (payload["message"] as? String) ?? "Agrippa reported an error.")
        default: break
        }
    }

    #if GUARDIAN_MODE_TESTS
    var sentFrameForTesting: (([String: Any]) -> Void)?
    // Exercise the real HTTP negotiation/WebSocket path without locating an app
    // bundle or preparing a user's runtime home. No production caller can attach.
    func connectForTesting(port: Int, token: String, completion: @escaping (Result<Void, Error>) -> Void) {
        queue.async {
            self.port = port; self.sessionToken = token
            self.connect(port: port, completion: completion)
        }
    }
    func rpcForTesting(_ method: String, completion: @escaping ([String: Any]) -> Void) {
        queue.async { self.call(method, params: [:], completion: completion) }
    }
    func barrierForTesting(_ callback: @escaping () -> Void) { queue.async(execute: callback) }
    func enqueueFrameForTesting(_ frame: [String: Any]) { queue.async { self.handle(frame) } }
    func expireRequestsForTesting() {
        queue.async {
            let callbacks = self.pending.values; self.pending.removeAll()
            for callback in callbacks { callback(["error": "Gateway request timed out."]) }
        }
    }
    #endif

    private func prepareHome(configuration: String) throws -> URL {
        let fm = FileManager.default
        let base = fm.homeDirectoryForCurrentUser.appendingPathComponent(".guardian", isDirectory: true)
        let home = try Self.runtimeHome(base: base, namespace: accountNamespace, accountID: accountID)
        var directories = [base]
        if accountID != nil { directories.append(base.appendingPathComponent("harness-accounts", isDirectory: true)) }
        directories.append(home)
        for directory in directories {
            var info = stat()
            if lstat(directory.path, &info) != 0 {
                guard errno == ENOENT, mkdir(directory.path, 0o700) == 0 else {
                    throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
                }
                guard lstat(directory.path, &info) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
            }
            guard (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == getuid() else {
                throw NSError(domain: "GuardianHarness", code: 11, userInfo: [NSLocalizedDescriptionKey: "Unsafe Agrippa runtime directory."])
            }
            guard chmod(directory.path, 0o700) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        }
        let proposal = home.appendingPathComponent("guardian-routing.yaml")
        var existing = stat()
        if lstat(proposal.path, &existing) == 0 {
            guard (existing.st_mode & S_IFMT) == S_IFREG, existing.st_uid == getuid() else {
                throw NSError(domain: "GuardianHarness", code: 11, userInfo: [NSLocalizedDescriptionKey: "Unsafe Agrippa routing proposal."])
            }
        } else if errno != ENOENT { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        let temporary = home.appendingPathComponent(".routing-\(UUID().uuidString)")
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        defer { close(fd); try? fm.removeItem(at: temporary) }
        let data = Data(configuration.utf8)
        try data.withUnsafeBytes { bytes in
            var written = 0
            while written < bytes.count {
                let n = Darwin.write(fd, bytes.baseAddress!.advanced(by: written), bytes.count - written)
                guard n > 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
                written += n
            }
        }
        guard rename(temporary.path, proposal.path) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        return home
    }

    private func agrippaExecutable() throws -> URL {
        let fm = FileManager.default
        guard let bundled = Bundle.main.url(forResource: "agrippa-harness", withExtension: nil, subdirectory: "AgrippaRuntime"),
              fm.isExecutableFile(atPath: bundled.path) else {
            throw NSError(domain: "GuardianHarness", code: 2, userInfo: [NSLocalizedDescriptionKey: "Agrippa's bundled harness is missing or damaged. Reinstall Agrippa."])
        }
        return bundled
    }

    private func fail(_ localID: String, _ message: String) {
        activeTurns.removeValue(forKey: localID)
        withdrawQuestions(localID)
        let withdrawn = approvals.filter { $0.value == localID }.map(\.key)
        approvals = approvals.filter { $0.value != localID }
        for rpcID in withdrawn { onRequestCancelled?(localID, rpcID) }
        onFailure?(localID, message)
    }
    private func failAll(_ message: String) {
        for id in Array(activeTurns.keys) { fail(id, message) }
    }
}

extension AgrippaGateway {
    private func publishInteractions() {
        onInteractions?(Interactions(pendingQuestions: questions.map(\.prompt), questionReceipts: receipts, plans: plans, contextUsage: contextUsage))
    }

    private func beginInteractions(_ local: String) {
        cancelling.remove(local)
        let plan = plans.removeValue(forKey: local)
        let receipt = receipts.removeValue(forKey: local)
        let usage = contextUsage.removeValue(forKey: local)
        if plan != nil || receipt != nil || usage != nil { publishInteractions() }
    }

    private func resetInteractions() {
        questions.removeAll()
        closedQuestions.removeAll()
        cancelling.removeAll()
        plans.removeAll()
        contextUsage.removeAll()
        receipts.removeAll()
        revisions.removeAll()
        publishInteractions()
    }

    private func closeQuestion(_ index: Int, _ status: QuestionReceipt.Status) {
        let request = questions.remove(at: index)
        closedQuestions.insert(request.rpcID)
        receipts[request.prompt.gatewaySessionID] = QuestionReceipt(id: request.prompt.id, status: status)
        publishInteractions()
    }

    private func withdrawQuestions(_ local: String) {
        let withdrawn = questions.filter { $0.prompt.gatewaySessionID == local }
        guard let last = withdrawn.last else { return }
        receipts[local] = QuestionReceipt(id: last.prompt.id, status: .cancelled)
        closedQuestions.formUnion(withdrawn.map(\.rpcID))
        questions.removeAll { $0.prompt.gatewaySessionID == local }
        publishInteractions()
    }

    private func updatePlan(_ local: String, _ payload: [String: Any]) {
        guard let plan = Plan(payload), plan.revision > (revisions[local] ?? -1) else { return }
        revisions[local] = plan.revision
        plans[local] = plan
        publishInteractions()
    }

    private func restoreInteractions(_ snapshot: [String: Any], runtime: String, local: String) {
        if let plan = snapshot["todo_state"] as? [String: Any] { updatePlan(local, plan) }
        guard let frames = (snapshot["pending_questions"] ?? snapshot["open_requests"]) as? [[String: Any]] else { return }
        for frame in frames where frame["method"] as? String == "clarify" {
            if (frame["params"] as? [String: Any])?["session_id"] as? String == runtime { receiveQuestion(frame) }
        }
    }

    private func receiveQuestion(_ frame: [String: Any]) {
        guard let rpcID = frame["id"] as? String, !rpcID.isEmpty, !closedQuestions.contains(rpcID) else { return }
        let index = questions.firstIndex { $0.rpcID == rpcID }
        let params = frame["params"] as? [String: Any] ?? [:]
        let batch = params["questions"] as? [[String: Any]]
        let fields = batch ?? [params]
        let items = fields.compactMap { Question($0, single: batch == nil) }
        guard let runtime = params["session_id"] as? String, let local = runtimeToLocal[runtime],
              activeTurns[local] != nil, !cancelling.contains(local), (1...5).contains(fields.count),
              fields.count == items.count, Set(items.map(\.qid)).count == items.count else {
            guard index == nil else { return }
            closedQuestions.insert(rpcID)
            send(["jsonrpc": "2.0", "id": rpcID, "error": ["code": -32602, "message": "Question unavailable on this desktop"]])
            onQuestionIssue?("clarify", .invalid)
            return
        }
        let answers = params["answers"] as? [String: String] ?? [:]
        if let index {
            guard questions[index].runtimeID == runtime, !answers.isEmpty else { return }
        } else {
            let prompt = Prompt(gatewaySessionID: local, questions: items)
            questions.append(Clarification(rpcID: rpcID, runtimeID: runtime, batch: batch != nil, prompt: prompt))
        }
        let position = index ?? (questions.count - 1)
        for item in questions[position].prompt.questions {
            if let answer = answers[item.qid], item.accepts(answer) { questions[position].prompt.answers[item.qid] = answer }
        }
        publishInteractions()
    }

    func respondToQuestion(_ action: String, payload: [String: Any]) {
        queue.async {
            guard let id = payload["id"] as? String, let local = payload["sessionID"] as? String,
                  let index = self.questions.firstIndex(where: { $0.prompt.id == id && $0.prompt.gatewaySessionID == local }),
                  self.activeTurns[local] != nil, self.localToRuntime[local] == self.questions[index].runtimeID else {
                self.onQuestionIssue?(action, .changed)
                return
            }
            let request = self.questions[index]
            if action == "clarify.cancel" {
                self.cancelling.insert(local)
                self.withdrawQuestions(local)
                let generation = self.configureGeneration
                self.call("session.interrupt", params: ["session_id": request.runtimeID]) { result in
                    if generation == self.configureGeneration, result["status"] as? String != "interrupted" {
                        self.onQuestionIssue?(action, .delivery)
                    }
                }
                return
            }
            guard !request.submitting else { return }
            let items = request.prompt.questions
            if action == "clarify.lock" {
                guard request.batch, let qid = payload["qid"] as? String, let answer = payload["answer"] as? String,
                      items.contains(where: { $0.qid == qid && $0.accepts(answer) }) else {
                    self.onQuestionIssue?(action, .changed)
                    return
                }
                self.questions[index].submitting = true
                self.call("clarify.lock", params: ["request_id": request.rpcID, "question_id": qid, "answer": answer]) { reply in
                    guard let current = self.questions.firstIndex(where: { $0.prompt.id == id }) else { return }
                    self.questions[current].submitting = false
                    if reply["status"] as? String == "expired" {
                        self.closeQuestion(current, .expired)
                        self.onQuestionIssue?(action, .expired)
                    } else if reply["status"] as? String == "ok", let remaining = reply["remaining"] as? [String], !remaining.contains(qid) {
                        self.questions[current].prompt.answers[qid] = answer
                        if remaining.isEmpty { self.closeQuestion(current, .submitted(self.questions[current].prompt.answers)) }
                        else { self.publishInteractions() }
                    } else { self.onQuestionIssue?(action, .delivery) }
                }
                return
            }
            guard action == "clarify.answer", let answers = payload["answers"] as? [String: String],
                  answers.count == items.count, items.allSatisfy({ item in answers[item.qid].map(item.accepts) == true }) else {
                self.onQuestionIssue?(action, .changed)
                return
            }
            let result: [String: Any] = request.batch ? ["answers": answers] : ["answer": answers["q0"]!]
            self.questions[index].submitting = true
            self.send(["jsonrpc": "2.0", "id": request.rpcID, "result": result]) { sent in
                guard let current = self.questions.firstIndex(where: { $0.prompt.id == id }) else { return }
                if sent { self.closeQuestion(current, .submitted(answers)) }
                else {
                    self.questions[current].submitting = false
                    self.onQuestionIssue?(action, .delivery)
                }
            }
        }
    }
}
