import Foundation
import CryptoKit

/// Private child-pipe demultiplexer. Never forwards credential frames to RPC,
/// replay, UI, or startup diagnostics. Byte framing also handles split UTF-8.
struct HermesPrivateOutputParser {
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
                self.activeTurns[local] = UUID()
            }
            self.ensureStarted(configuration: configuration, environment: environment) { started in
                guard generation == self.configureGeneration else { return }
                let finish: ([String: Any]) -> Void = { result in
                    self.userOperations.remove(token)
                    guard generation == self.configureGeneration else { return }
                    self.deliverToMain { completion(result) }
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
            self.approvals = self.approvals.filter { $0.value != localID }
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

    func stop() {
        queue.async { [weak self] in self?.shutdownRuntime() }
    }

    private func ensureStarted(configuration: String, environment: [String: String], generation: Int? = nil, completion: @escaping (Result<Void, Error>) -> Void) {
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
            // Hermes is still booting; retry very shortly instead of racing its port sentinel.
            queue.asyncAfter(deadline: .now() + 0.1) { self.ensureStarted(configuration: configuration, environment: environment, generation: generation, completion: completion) }
            return
        }
        do {
            let executable = try hermesExecutable()
            let child = Process()
            child.executableURL = executable
            child.arguments = AgrippaRuntimeContract.arguments
            var childEnvironment = ProcessInfo.processInfo.environment
            for (key, value) in environment { childEnvironment[key] = value }
            childEnvironment["GUARDIAN_HARNESS_HOME"] = home.path
            // The private native host requires a fresh process credential. It
            // consumes this before core imports; tools never inherit the token.
            sessionToken = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            childEnvironment["AGRIPPA_RUNTIME_TOKEN"] = sessionToken
            childEnvironment.removeValue(forKey: "HERMES_DASHBOARD_SESSION_TOKEN")
            child.environment = childEnvironment
            let stdout = Pipe(); let stderr = Pipe()
            child.standardOutput = stdout; child.standardError = stderr
            process = child
            runtimeConfiguration = configuration
            var output = ""
            var privateOutput = HermesPrivateOutputParser()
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
        let timeout: TimeInterval = ["agrippa.conversation.chat", "guardian.takeover", "agrippa.recovery.preview"].contains(method) ? 180 : 30
        queue.asyncAfter(deadline: .now() + timeout) { self.pending.removeValue(forKey: id)?(["error": "Gateway request timed out."]) }
    }

    private func send(_ frame: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: frame), let text = String(data: data, encoding: .utf8) else { return }
        task?.send(.string(text)) { _ in }
    }

    // Called on the gateway queue; internal so the real wire dispatcher can be
    // exercised without launching a runtime or accessing a user's account home.
    func handle(_ frame: [String: Any]) {
        if let id = frame["id"] as? Int, let callback = pending.removeValue(forKey: id) {
            if let result = frame["result"] as? [String: Any] { callback(result); return }
            let error = frame["error"] as? [String: Any]
            if error?["code"] as? Int == 4703, let data = error?["data"] as? [String: Any],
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
        if method == "guardian.update", let accountID, let params = frame["params"] as? [String: Any] { onGuardianUpdate?(accountID, params); return }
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
            if let id = payload["id"] as? String, approvals[id] == local {
                approvals.removeValue(forKey: id); onRequestCancelled?(local, id)
            }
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

    private func hermesExecutable() throws -> URL {
        let fm = FileManager.default
        guard let bundled = Bundle.main.url(forResource: "agrippa-harness", withExtension: nil, subdirectory: "AgrippaRuntime"),
              fm.isExecutableFile(atPath: bundled.path) else {
            throw NSError(domain: "GuardianHarness", code: 2, userInfo: [NSLocalizedDescriptionKey: "Agrippa's bundled harness is missing or damaged. Reinstall Agrippa."])
        }
        return bundled
    }

    private func fail(_ localID: String, _ message: String) {
        activeTurns.removeValue(forKey: localID)
        let withdrawn = approvals.filter { $0.value == localID }.map(\.key)
        approvals = approvals.filter { $0.value != localID }
        for rpcID in withdrawn { onRequestCancelled?(localID, rpcID) }
        onFailure?(localID, message)
    }
    private func failAll(_ message: String) {
        for id in Array(activeTurns.keys) { fail(id, message) }
    }
}
