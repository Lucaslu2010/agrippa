import Foundation
import CryptoKit

/// Thin client for Hermes' supported TUI-gateway WebSocket protocol.
/// Guardian intentionally owns no tool loop here: Hermes owns turns, tools,
/// approvals, and fallback behavior. This class only starts the local runtime,
/// performs JSON-RPC, and exposes product-friendly callbacks.
final class HermesGateway: NSObject, URLSessionWebSocketDelegate {
    struct Approval {
        let rpcID: String
        let sessionID: String
        let requestID: String
        let command: String
        let description: String
    }

    var onDelta: ((String, String) -> Void)?
    var onComplete: ((String, String) -> Void)?
    /// Short progress events emitted by the harness between tool calls and
    /// output deltas. They are product-visible process summaries, not logs.
    var onStatus: ((String, String, String) -> Void)?
    /// The harness includes full, already-redacted tool arguments in lifecycle
    /// events. Guardian uses them only for the session-local activity display
    /// (for example, the exact command currently running).
    var onTool: ((String, String, String, [String: Any]) -> Void)?
    var onApproval: ((Approval) -> Void)?
    var onFailure: ((String, String) -> Void)?
    var onSyncRequest: ((String, String, String, [String: Any], @escaping ([String: Any]) -> Void) -> Void)?
    var onGuardianUpdate: ((String, [String: Any]) -> Void)?
    private let callbackFence = GuardianCallbackFence()
    private var activeTurns: [String: UUID] = [:]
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
    func currentCallbackValidator() -> () -> Bool {
        let epoch = callbackFence.current
        return { [weak self] in self?.callbackFence.accepts(epoch) == true }
    }
    func deliverToMain(_ callback: @escaping () -> Void) {
        let epoch = callbackFence.current
        DispatchQueue.main.async { [weak self] in
            guard self?.callbackFence.accepts(epoch) == true else { return }
            callback()
        }
    }
    func checkIdle(_ completion: @escaping (Bool) -> Void) {
        queue.async {
            let idle = self.activeTurns.isEmpty && self.userOperations.isEmpty && self.approvals.isEmpty
            DispatchQueue.main.async { completion(idle) }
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
        for callback in callbacks { callback(["error": "Guardian runtime identity changed."]) }
        failAll("Guardian runtime identity changed.")
        task?.cancel(with: .goingAway, reason: nil); task = nil
        if let process, process.isRunning { process.terminate() }
        process = nil; port = nil; runtimeConfiguration = nil; session?.invalidateAndCancel(); session = nil
        localToRuntime.removeAll(); runtimeToLocal.removeAll(); buffers.removeAll()
        approvals.removeAll()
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
                      completion: @escaping ([String: Any]) -> Void) {
        queue.async {
            let token = UUID()
            if start { self.userOperations.insert(token) }
            var finished = false
            let finish: ([String: Any]) -> Void = { result in
                guard !finished else { return }; finished = true
                self.userOperations.remove(token)
                completion(result)
            }
            guard self.accountID != nil else { finish(["error": "Sign in to Agrippa first."]); return }
            let generation = self.configureGeneration
            let invoke = { self.whenConfigured { ok in
                guard generation == self.configureGeneration, ok else { finish(["error": "Guardian account configuration failed."]); return }
                self.call(method, params: params, completion: finish)
            } }
            if start {
                self.ensureStarted(configuration: configuration, environment: environment) { result in
                    switch result { case .success: invoke(); case .failure: finish(["error": "Guardian Harness is unavailable."]) }
                }
            } else if self.task != nil || self.injectedStarted { invoke() }
            else { finish(["error": "Guardian Harness is not running."]) }
        }
    }

    func unbind(localID: String) {
        queue.async { if let old = self.localToRuntime.removeValue(forKey: localID) { self.runtimeToLocal.removeValue(forKey: old) } }
    }

    func bind(localID: String, runtimeID: String) {
        queue.async { self.localToRuntime[localID] = runtimeID; self.runtimeToLocal[runtimeID] = localID }
    }

    private let queue = DispatchQueue(label: "dev.guardian.hermes.gateway")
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
            let token = UUID(), generation = self.configureGeneration
            self.activeTurns[localSessionID] = token
            self.ensureStarted(configuration: configuration, environment: environment) { result in
                guard self.activeTurns[localSessionID] == token, self.configureGeneration == generation else { return }
                switch result {
                case .failure(let error): self.fail(localSessionID, error.localizedDescription)
                case .success:
                    if let sync {
                        self.whenConfigured { ok in
                            guard ok, self.accountID == sync.accountID else { self.fail(localSessionID, "Guardian account configuration failed."); return }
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

    func stop() {
        queue.async { [weak self] in self?.shutdownRuntime() }
    }

    private func ensureStarted(configuration: String, environment: [String: String], generation: Int? = nil, completion: @escaping (Result<Void, Error>) -> Void) {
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
                    if case .success = result, self.configureGeneration == epoch { self.injectedStarted = true }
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
        // Guardian owns routing policy. Refresh its non-secret projection before
        // every submit so newly created harness sessions observe a reordered
        // execution/reviewer hierarchy without restarting the desktop app.
        if (task != nil || process != nil), let current = runtimeConfiguration, current != configuration {
            completion(.failure(NSError(domain: "GuardianHarness", code: 10, userInfo: [NSLocalizedDescriptionKey: "Model routing changed. Restart Guardian to apply it without altering active sessions."]))); return
        }
        let home: URL
        do { home = try prepareHome(configuration: configuration) }
        catch { completion(.failure(error)); return }
        if task != nil { completion(.success(())); return }
        guard process == nil else {
            // Hermes is still booting; retry very shortly instead of racing its port sentinel.
            queue.asyncAfter(deadline: .now() + 0.1) { self.ensureStarted(configuration: configuration, environment: environment, generation: generation, completion: completion) }
            return
        }
        do {
            let executable = try hermesExecutable()
            let child = Process()
            child.executableURL = executable
            child.arguments = ["serve", "--port", "0"]
            var childEnvironment = ProcessInfo.processInfo.environment
            childEnvironment["GUARDIAN_HARNESS_HOME"] = home.path
            // Hermes protects even loopback WebSocket endpoints. Guardian mints
            // a process-lifetime token and passes it only to its child process.
            sessionToken = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            childEnvironment["HERMES_DASHBOARD_SESSION_TOKEN"] = sessionToken
            for (key, value) in environment { childEnvironment[key] = value }
            child.environment = childEnvironment
            let stdout = Pipe(); let stderr = Pipe()
            child.standardOutput = stdout; child.standardError = stderr
            process = child
            runtimeConfiguration = configuration
            var output = ""
            var startupError = ""
            stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let text = String(data: handle.availableData, encoding: .utf8) ?? ""
                self?.queue.async {
                    guard let self, self.process === child, generation == self.configureGeneration else { return }
                    self.consumeStartup(text, output: &output, completion: completion)
                }
            }
            stderr.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let text = String(data: handle.availableData, encoding: .utf8) ?? ""
                self?.queue.async { startupError += text }
            }
            child.terminationHandler = { [weak self] terminated in
                self?.queue.async {
                    guard let self, self.process === terminated else { return }
                    if self.task == nil {
                        let detail = startupError.trimmingCharacters(in: .whitespacesAndNewlines)
                        let message = detail.isEmpty
                            ? "Guardian Harness stopped before its gateway was ready."
                            : "Guardian Harness failed to start: \(String(detail.suffix(2_000)))"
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
        output += text
        guard port == nil,
              let match = output.range(of: "GUARDIAN_HARNESS_READY port=", options: .regularExpression) else { return }
        let tail = output[match.upperBound...]
        let digits = tail.prefix { $0.isNumber }
        guard let foundPort = Int(digits) else { return }
        port = foundPort
        connect(port: foundPort, completion: completion)
    }

    private func connect(port: Int, completion: @escaping (Result<Void, Error>) -> Void) {
        guard let url = URL(string: "ws://127.0.0.1:\(port)/api/ws?token=\(sessionToken)") else { completion(.failure(URLError(.badURL))); return }
        let session = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
        self.session = session
        let task = session.webSocketTask(with: url)
        self.task = task
        task.resume()
        receive(completion: completion)
        configureAccount()
        completion(.success(()))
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
                    self.localToRuntime.removeAll(); self.runtimeToLocal.removeAll(); self.approvals.removeAll()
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
            guard let runtime = result["session_id"] as? String else { self.fail(localSessionID, "Hermes did not create a session."); return }
            self.localToRuntime[localSessionID] = runtime; self.runtimeToLocal[runtime] = localSessionID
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
        queue.asyncAfter(deadline: .now() + 30) { self.pending.removeValue(forKey: id)?(["error": "Gateway request timed out."]) }
    }

    private func send(_ frame: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: frame), let text = String(data: data, encoding: .utf8) else { return }
        task?.send(.string(text)) { _ in }
    }

    // Called on the gateway queue; internal so the real wire dispatcher can be
    // exercised without launching a runtime or accessing a user's account home.
    func handle(_ frame: [String: Any]) {
        if let id = frame["id"] as? Int, let callback = pending.removeValue(forKey: id) {
            callback(frame["result"] as? [String: Any] ?? ["error": ((frame["error"] as? [String: Any])?["message"] as? String ?? "Gateway request failed.")]); return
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
        if method == "guardian.update", let accountID, let params = frame["params"] as? [String: Any] { onGuardianUpdate?(accountID, params); return }
        if method == "approval", let id = frame["id"] as? String, let params = frame["params"] as? [String: Any] {
            let runtime = params["session_id"] as? String ?? ""
            let approval = Approval(rpcID: id, sessionID: runtimeToLocal[runtime] ?? runtime, requestID: params["request_id"] as? String ?? "", command: params["command"] as? String ?? "", description: params["description"] as? String ?? "Hermes requires approval.")
            approvals[id] = approval.sessionID
            onApproval?(approval); return
        }
        guard method == "event", let params = frame["params"] as? [String: Any], let type = params["type"] as? String else { return }
        let runtime = params["session_id"] as? String ?? ""
        let local = runtimeToLocal[runtime] ?? runtime
        let payload = params["payload"] as? [String: Any] ?? [:]
        switch type {
        case "guardian.update":
            if let accountID, let update = params["payload"] as? [String: Any] {
                onGuardianUpdate?(accountID, update)
            }
        case "message.start": onStatus?(local, "thinking", "Thinking")
        case "thinking.delta": onStatus?(local, "thinking", (payload["text"] as? String) ?? "Thinking")
        case "status.update": onStatus?(local, (payload["kind"] as? String) ?? "thinking", (payload["text"] as? String) ?? "Working")
        case "message.delta":
            let text = payload["text"] as? String ?? ""; buffers[runtime, default: ""] += text; onDelta?(local, text)
        case "message.complete":
            let text = (payload["text"] as? String) ?? (payload["message"] as? String) ?? buffers[runtime] ?? ""
            if let status = payload["status"] as? String, status == "error" || status == "interrupted" {
                fail(local, (payload["error"] as? String) ?? (payload["failure_reason"] as? String) ?? "The harness turn \(status).")
            } else {
                activeTurns.removeValue(forKey: local)
                approvals = approvals.filter { $0.value != local }
                onComplete?(local, text)
            }
        case "tool.start", "tool.complete", "tool.generating":
            onTool?(local, type, (payload["name"] as? String) ?? (payload["tool"] as? String) ?? "tool", payload)
        case "error": fail(local, (payload["message"] as? String) ?? "Hermes reported an error.")
        default: break
        }
    }

    #if GUARDIAN_MODE_TESTS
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
                throw NSError(domain: "GuardianHarness", code: 11, userInfo: [NSLocalizedDescriptionKey: "Unsafe Guardian runtime directory."])
            }
            guard chmod(directory.path, 0o700) == 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        }
        let proposal = home.appendingPathComponent("guardian-routing.yaml")
        var existing = stat()
        if lstat(proposal.path, &existing) == 0 {
            guard (existing.st_mode & S_IFMT) == S_IFREG, existing.st_uid == getuid() else {
                throw NSError(domain: "GuardianHarness", code: 11, userInfo: [NSLocalizedDescriptionKey: "Unsafe Guardian routing proposal."])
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

    private func hermesExecutable() throws -> URL {
        let fm = FileManager.default
        guard let bundled = Bundle.main.url(forResource: "guardian-harness", withExtension: nil, subdirectory: "GuardianHarness"),
              fm.isExecutableFile(atPath: bundled.path) else {
            throw NSError(domain: "GuardianHarness", code: 2, userInfo: [NSLocalizedDescriptionKey: "Guardian's bundled harness is missing or damaged. Reinstall Guardian."])
        }
        return bundled
    }

    private func fail(_ localID: String, _ message: String) {
        activeTurns.removeValue(forKey: localID)
        approvals = approvals.filter { $0.value != localID }
        onFailure?(localID, message)
    }
    private func failAll(_ message: String) {
        for id in Array(activeTurns.keys) { fail(id, message) }
    }
}
