import Foundation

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
                configuration: String, environment: [String: String], isolatedToConversation: Bool = false) {
        queue.async { [weak self] in
            guard let self else { return }
            self.ensureStarted(configuration: configuration, environment: environment) { result in
                switch result {
                case .failure(let error): self.fail(localSessionID, error.localizedDescription)
                case .success:
                    if let runtime = self.localToRuntime[localSessionID] {
                        self.submitPrompt(runtimeSessionID: runtime, localSessionID: localSessionID, text: prompt)
                    } else {
                        self.createSession(localSessionID: localSessionID, title: title, priorMessages: priorMessages,
                                           prompt: prompt, isolatedToConversation: isolatedToConversation)
                    }
                }
            }
        }
    }

    func respond(to approval: Approval, choice: String) {
        queue.async { [weak self] in
            self?.send(["jsonrpc": "2.0", "id": approval.rpcID, "result": ["choice": choice]])
        }
    }

    func stop() {
        queue.async { [weak self] in
            self?.task?.cancel(with: .goingAway, reason: nil)
            self?.process?.terminate()
            self?.task = nil; self?.process = nil; self?.port = nil
            self?.localToRuntime.removeAll(); self?.runtimeToLocal.removeAll()
        }
    }

    private func ensureStarted(configuration: String, environment: [String: String], completion: @escaping (Result<Void, Error>) -> Void) {
        // Guardian owns routing policy. Refresh its non-secret projection before
        // every submit so newly created harness sessions observe a reordered
        // execution/reviewer hierarchy without restarting the desktop app.
        let home: URL
        do { home = try prepareHome(configuration: configuration) }
        catch { completion(.failure(error)); return }
        if task != nil { completion(.success(())); return }
        guard process == nil else {
            // Hermes is still booting; retry very shortly instead of racing its port sentinel.
            queue.asyncAfter(deadline: .now() + 0.1) { self.ensureStarted(configuration: configuration, environment: environment, completion: completion) }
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
            var output = ""
            var startupError = ""
            stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let text = String(data: handle.availableData, encoding: .utf8) ?? ""
                self?.queue.async { self?.consumeStartup(text, output: &output, completion: completion) }
            }
            stderr.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let text = String(data: handle.availableData, encoding: .utf8) ?? ""
                self?.queue.async { startupError += text }
            }
            child.terminationHandler = { [weak self] terminated in
                self?.queue.async {
                    if self?.task == nil {
                        let detail = startupError.trimmingCharacters(in: .whitespacesAndNewlines)
                        let message = detail.isEmpty
                            ? "Guardian Harness stopped before its gateway was ready."
                            : "Guardian Harness failed to start: \(String(detail.suffix(2_000)))"
                        completion(.failure(NSError(domain: "GuardianHarness", code: Int(terminated.terminationStatus), userInfo: [NSLocalizedDescriptionKey: message])))
                    }
                    self?.process = nil
                }
            }
            try child.run()
        } catch { completion(.failure(error)) }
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
        completion(.success(()))
    }

    private func receive(completion: @escaping (Result<Void, Error>) -> Void) {
        task?.receive { [weak self] result in
            guard let self else { return }
            self.queue.async {
                switch result {
                case .failure(let error):
                    self.task = nil; self.failAll(error.localizedDescription)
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
                               isolatedToConversation: Bool) {
        let messages = priorMessages.map { ["role": $0.role, "content": $0.text] }
        // The vendored harness treats guardian_side_task as a conversation-only
        // session: no persistent memory or cross-session search tools.
        let source = isolatedToConversation ? "guardian_side_task" : "guardian"
        call("session.create", params: ["source": source, "cwd": FileManager.default.homeDirectoryForCurrentUser.path, "title": title, "messages": messages]) { [weak self] result in
            guard let self else { return }
            guard let runtime = result["session_id"] as? String else { self.fail(localSessionID, "Hermes did not create a session."); return }
            self.localToRuntime[localSessionID] = runtime; self.runtimeToLocal[runtime] = localSessionID
            self.submitPrompt(runtimeSessionID: runtime, localSessionID: localSessionID, text: prompt)
        }
    }

    private func submitPrompt(runtimeSessionID: String, localSessionID: String, text: String) {
        buffers[runtimeSessionID] = ""
        call("prompt.submit", params: ["session_id": runtimeSessionID, "text": text]) { [weak self] result in
            if let error = result["error"] as? String { self?.fail(localSessionID, error) }
        }
    }

    private func call(_ method: String, params: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        let id = nextID; nextID += 1; pending[id] = completion
        send(["jsonrpc": "2.0", "id": id, "method": method, "params": params])
    }

    private func send(_ frame: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: frame), let text = String(data: data, encoding: .utf8) else { return }
        task?.send(.string(text)) { _ in }
    }

    private func handle(_ frame: [String: Any]) {
        if let id = frame["id"] as? Int, let callback = pending.removeValue(forKey: id) {
            callback(frame["result"] as? [String: Any] ?? ["error": ((frame["error"] as? [String: Any])?["message"] as? String ?? "Gateway request failed.")]); return
        }
        guard let method = frame["method"] as? String else { return }
        if method == "approval", let id = frame["id"] as? String, let params = frame["params"] as? [String: Any] {
            let approval = Approval(rpcID: id, sessionID: params["session_id"] as? String ?? "", requestID: params["request_id"] as? String ?? "", command: params["command"] as? String ?? "", description: params["description"] as? String ?? "Hermes requires approval.")
            onApproval?(approval); return
        }
        guard method == "event", let params = frame["params"] as? [String: Any], let type = params["type"] as? String else { return }
        let runtime = params["session_id"] as? String ?? ""
        let local = runtimeToLocal[runtime] ?? runtime
        let payload = params["payload"] as? [String: Any] ?? [:]
        switch type {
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
                onComplete?(local, text)
            }
        case "tool.start", "tool.complete", "tool.generating":
            onTool?(local, type, (payload["name"] as? String) ?? (payload["tool"] as? String) ?? "tool", payload)
        case "error": fail(local, (payload["message"] as? String) ?? "Hermes reported an error.")
        default: break
        }
    }

    private func prepareHome(configuration: String) throws -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".guardian/harness")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try configuration.data(using: .utf8)?.write(to: home.appendingPathComponent("config.yaml"), options: .atomic)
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

    private func fail(_ localID: String, _ message: String) { onFailure?(localID, message) }
    private func failAll(_ message: String) { for id in localToRuntime.keys { fail(id, message) } }
}
