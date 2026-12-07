import AppKit
import Foundation
import LocalAuthentication
import Security

/// Account/transport companion only. This never submits work to the local harness.
final class AgrippaConnection {
    /// Narrow OS boundaries used by deterministic tests. Production defaults use
    /// Keychain and the bundled helper; no environment-based testing backdoor.
    struct Boundaries {
        var readCredential: () throws -> Data?
        var saveCredential: (Data?) throws -> Void
        var launch: (@escaping ([String: Any]) -> Void, @escaping () -> Void) throws -> (([String: Any]) throws -> Void)
        var stop: () -> Void
        var selectedDevice: (String) -> String?
        var saveSelectedDevice: (String, String) -> Void
    }
    private let boundaries: Boundaries?
    init(boundaries: Boundaries? = nil) { self.boundaries = boundaries }
    var onChange: (() -> Void)?
    var onError: ((String) -> Void)?
    private let service = "dev.agrippa.desktop.session"
    private let origin = "https://agrippa.wh1spered.com"
    private var process: Process?
    private var input: FileHandle?
    private var output: FileHandle?
    private var diagnostics: FileHandle?
    private var injectedSend: (([String: Any]) throws -> Void)?
    private let decoderQueue = DispatchQueue(label: "dev.agrippa.device.output")
    private final class DecoderBuffer { var data = Data() }
    private var generation: UInt64 = 0
    private(set) var enabled = false
    private var pending: [String: String] = [:]
    private var completions: [String: ([String: Any]) -> Void] = [:]
    private let maxPending = 128
    private(set) var snapshot: [String: Any] = [
        "server": "https://agrippa.wh1spered.com", "status": "signed_out", "devices": [[String: Any]]()
    ]

    func activate() { dispatchPrecondition(condition: .onQueue(.main)); enabled = true }

    // All public operations and helper completions are serialized on main.
    func performSync(operation: String, payload: [String: Any], completion: @escaping ([String: Any]) -> Void) {
        dispatchPrecondition(condition: .onQueue(.main))
        guard enabled, snapshot["status"] as? String == "online", pending.count < maxPending else {
            completion(failure("Agrippa is unavailable or busy.")); return
        }
        do { try send(command: "sync", values: ["operation": operation, "payload": payload], completion: completion) }
        catch { completion(failure("Agrippa sync request failed.")) }
    }

    private func failure(_ message: String) -> [String: Any] { ["ok": false, "result": [:], "error": message] }
    private func failPending(syncOnly: Bool = false) {
        let ids = pending.filter { !syncOnly || $0.value == "sync" }.map(\.key)
        let callbacks = ids.compactMap { id -> (([String: Any]) -> Void)? in
            pending.removeValue(forKey: id); return completions.removeValue(forKey: id)
        }
        for callback in callbacks { callback(failure("Agrippa connection changed.")) }
    }

    func restore(completion: @escaping ([String: Any]) -> Void = { _ in }) {
        guard enabled else { completion(failure("Choose Connected before restoring login.")); return }
        // A retry replaces the helper and fences queued credential/state events.
        resetTransport()
        do {
            if let data = try readCredential(),
               let credential = try JSONSerialization.jsonObject(with: data) as? [String: Any] {
                snapshot["status"] = "connecting"; onChange?()
                try send(command: "resume", values: ["credentials": credential], completion: completion)
            } else { completion(["ok": true, "result": [:]]); onChange?() }
        } catch {
            fail("Could not restore Agrippa login. Sign in again.")
            completion(failure("Could not restore Agrippa login."))
        }
    }

    func perform(command: String, payload: [String: Any], completion: @escaping ([String: Any]) -> Void = { _ in }) {
        guard enabled else { completion(failure("Choose Connected before using Agrippa.")); return }
        do {
            switch command {
            case "login", "register":
                let username = (payload["username"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let password = payload["password"] as? String ?? ""
                guard !username.isEmpty, !password.isEmpty else {
                    fail("Enter your Agrippa username and password."); completion(failure("Username and password are required.")); return
                }
                resetTransport()
                snapshot["status"] = "signing_in"; onChange?()
                try send(command: command, values: ["server": origin, "username": username, "password": password,
                                                   "device_name": Host.current().localizedName ?? "Mac"], completion: completion)
            case "devices", "logout":
                if command == "logout" { failPending(syncOnly: true) }
                try send(command: command, values: [:], completion: completion)
            case "select":
                guard let id = payload["device_id"] as? String,
                      let devices = snapshot["devices"] as? [[String: Any]],
                      devices.contains(where: { ($0["id"] as? String) == id }) else {
                    completion(failure("Select an account device first.")); return
                }
                snapshot["selected_device_id"] = id
                if let accountID = (snapshot["account"] as? [String: Any])?["id"] as? String {
                    if let boundaries { boundaries.saveSelectedDevice(accountID, id) }
                    else { UserDefaults.standard.set(id, forKey: "agrippa.selectedDevice.\(accountID)") }
                }
                onChange?(); completion(["ok": true, "result": [:]])
            case "ping":
                guard let id = payload["device_id"] as? String ?? snapshot["selected_device_id"] as? String, !id.isEmpty else {
                    fail("Select an account device first."); completion(failure("Select an account device first.")); return
                }
                snapshot["last_result"] = ["pending": true, "peer_id": id]; onChange?()
                try send(command: "ping", values: ["to": id, "payload": ["message": "Hello from Agrippa on macOS"]], completion: completion)
            default: completion(failure("Unsupported Agrippa action."))
            }
        } catch { fail(error.localizedDescription); completion(failure("Agrippa request failed.")) }
    }

    /// Unlike logout, suspension never deletes the saved credentials.
    func suspend() {
        enabled = false
        resetTransport()
        snapshot = ["server": origin, "status": "signed_out", "devices": [[String: Any]]()]
        onChange?()
    }
    func stop() { suspend() }

    private func resetTransport() {
        generation &+= 1 // Invalidate BEFORE closing handles or invoking callbacks.
        output?.readabilityHandler = nil; diagnostics?.readabilityHandler = nil
        process?.terminationHandler = nil
        output = nil; diagnostics = nil
        input?.closeFile(); input = nil
        process?.terminate(); process = nil
        if injectedSend != nil { boundaries?.stop(); injectedSend = nil }
        failPending()
    }

    private func launchIfNeeded() throws {
        if injectedSend != nil || process?.isRunning == true { return }
        let epoch = generation
        if let boundaries {
            injectedSend = try boundaries.launch({ [weak self] event in
                DispatchQueue.main.async { [weak self] in self?.receive(event, generation: epoch) }
            }, { [weak self] in
                DispatchQueue.main.async { [weak self] in self?.terminated(generation: epoch) }
            })
            return
        }
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let candidates: [URL?] = [Bundle.main.url(forAuxiliaryExecutable: "agrippa-device"), root.appendingPathComponent("target/debug/agrippa-device"), root.appendingPathComponent("target/release/agrippa-device")]
        guard let executable = candidates.compactMap({ $0 }).first(where: { FileManager.default.isExecutableFile(atPath: $0.path) }) else {
            throw NSError(domain: "Agrippa", code: 1, userInfo: [NSLocalizedDescriptionKey: "Agrippa device helper is missing. Reinstall Guardian."])
        }
        let child = Process(), stdin = Pipe(), stdout = Pipe(), stderr = Pipe()
        child.executableURL = executable; child.arguments = ["bridge"]
        child.standardInput = stdin; child.standardOutput = stdout; child.standardError = stderr
        let buffer = DecoderBuffer() // Each helper has its own decoder, including queued reads.
        stdout.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            self?.decoderQueue.async { [weak self] in self?.consume(data, buffer: buffer, generation: epoch) }
        }
        stderr.fileHandleForReading.readabilityHandler = { handle in
            if handle.availableData.isEmpty { handle.readabilityHandler = nil }
        }
        child.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async { [weak self] in self?.terminated(generation: epoch) }
        }
        try child.run()
        process = child; input = stdin.fileHandleForWriting
        output = stdout.fileHandleForReading; diagnostics = stderr.fileHandleForReading
    }

    private func terminated(generation epoch: UInt64) {
        guard enabled, generation == epoch else { return }
        resetTransport()
        snapshot["status"] = "disconnected"
        fail("Agrippa connection helper stopped. Retry to reconnect.")
    }

    private func send(command: String, values: [String: Any], completion: @escaping ([String: Any]) -> Void) throws {
        guard enabled, pending.count < maxPending else { throw NSError(domain: "Agrippa", code: 3) }
        try launchIfNeeded()
        let id = UUID().uuidString, epoch = generation
        var object = values; object["id"] = id; object["command"] = command
        var data = try JSONSerialization.data(withJSONObject: object)
        guard data.count < 64 * 1024 else { throw NSError(domain: "Agrippa", code: 2) }
        data.append(0x0a); pending[id] = command; completions[id] = completion
        do {
            if let injectedSend { try injectedSend(object) }
            else if let input { try input.write(contentsOf: data) }
            else { throw NSError(domain: "Agrippa", code: 4) }
        } catch { pending.removeValue(forKey: id); completions.removeValue(forKey: id); throw error }
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
            self?.timeout(id: id, generation: epoch)
        }
    }

    private func timeout(id: String, generation epoch: UInt64) {
        guard generation == epoch, let command = pending.removeValue(forKey: id) else { return }
        let callback = completions.removeValue(forKey: id)
        // A late successful login must not rebind a runtime after its busy token
        // was released. Kill/fence that helper, but preserve stored credentials.
        if ["login", "register", "resume", "logout"].contains(command) {
            resetTransport(); snapshot["status"] = "disconnected"
        }
        callback?(failure("Agrippa request timed out.")); onChange?()
    }

    private func consume(_ data: Data, buffer: DecoderBuffer, generation epoch: UInt64) {
        buffer.data.append(data)
        if buffer.data.count > 256 * 1024 {
            buffer.data.removeAll()
            DispatchQueue.main.async { [weak self] in
                guard let self, self.generation == epoch else { return }
                self.suspend(); self.fail("Invalid Agrippa helper response.")
            }
            return
        }
        while let end = buffer.data.firstIndex(of: 0x0a) {
            let line = buffer.data.subdata(in: 0..<end); buffer.data.removeSubrange(0...end)
            guard let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
            DispatchQueue.main.async { [weak self] in self?.receive(event, generation: epoch) }
        }
    }

    private func receive(_ event: [String: Any], generation epoch: UInt64) {
        guard enabled, generation == epoch else { return }
        switch event["event"] as? String {
        case "credentials":
            do {
                if let credentials = event["credentials"] as? [String: Any] {
                    try saveCredential(try JSONSerialization.data(withJSONObject: credentials)); snapshot.removeValue(forKey: "error")
                } else {
                    try saveCredential(nil)
                    snapshot = ["server": origin, "status": "signed_out", "devices": [[String: Any]]()]
                }
            } catch { fail("Agrippa login could not be saved in Keychain; it will not survive app restart.") }
        case "state":
            let oldAccount = (snapshot["account"] as? [String: Any])?["id"] as? String
            let newAccount = (event["account"] as? [String: Any])?["id"] as? String
            if oldAccount != newAccount || event["status"] as? String != "online" { failPending(syncOnly: true) }
            // Credential events are never encoded into UI state.
            for key in ["server", "account", "device_id", "devices", "status"] {
                if let value = event[key] { snapshot[key] = value }
            }
            if let id = (snapshot["account"] as? [String: Any])?["id"] as? String {
                if let boundaries { snapshot["selected_device_id"] = boundaries.selectedDevice(id) ?? "" }
                else { snapshot["selected_device_id"] = UserDefaults.standard.string(forKey: "agrippa.selectedDevice.\(id)") ?? "" }
            } else {
                snapshot["selected_device_id"] = ""; snapshot.removeValue(forKey: "last_result")
            }
        case "result":
            let id = event["id"] as? String ?? ""
            guard let command = pending.removeValue(forKey: id) else { return }
            let callback = completions.removeValue(forKey: id)
            if event["ok"] as? Bool == false {
                if ["login", "register", "resume"].contains(command) { snapshot["status"] = "signed_out" }
                if command == "ping" { snapshot["last_result"] = ["error": "Connection test failed."] }
                fail(event["error"] as? String ?? "Agrippa request failed.")
            } else if command == "ping", let result = event["result"] as? [String: Any] { snapshot["last_result"] = result }
            onChange?()
            callback?(["ok": event["ok"] as? Bool ?? false, "result": event["result"] as? [String: Any] ?? [:], "error": event["error"] as? String ?? ""])
            return
        case "status": snapshot["detail"] = event["message"] as? String ?? ""
        default: return
        }
        onChange?()
    }

    private func fail(_ message: String) { snapshot["error"] = message; onError?(message); onChange?() }
    private func query() -> [String: Any] {
        let context = LAContext(); context.interactionNotAllowed = true
        return [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                kSecAttrAccount as String: "central", kSecUseAuthenticationContext as String: context]
    }
    private func saveCredential(_ data: Data?) throws {
        if let boundaries { try boundaries.saveCredential(data); return }
        let query = query(); let status: OSStatus
        if let data {
            let attributes: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
            let updated = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
            status = updated == errSecItemNotFound ? SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil) : updated
        } else { status = SecItemDelete(query as CFDictionary) }
        guard status == errSecSuccess || (data == nil && status == errSecItemNotFound) else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }
    private func readCredential() throws -> Data? {
        if let boundaries { return try boundaries.readCredential() }
        var query = query(); query[kSecReturnData as String] = true; query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?; let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
        return result as? Data
    }

    #if GUARDIAN_MODE_TESTS
    func expireRequestsForTesting() {
        for id in Array(pending.keys) { timeout(id: id, generation: generation) }
    }
    #endif
}
