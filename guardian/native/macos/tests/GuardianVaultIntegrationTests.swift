import Foundation
import Darwin

/// Real AppDelegate/vault/Agrippa, with synthetic root-key and process/network edges.
@main
struct GuardianVaultIntegrationTests {
    static func require(_ condition: @autoclosure () -> Bool, _ message: String) {
        if !condition() { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }
    }
    static func flush() {
        var done = false
        DispatchQueue.main.async { done = true }
        let deadline = Date().addingTimeInterval(5)
        while !done && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.002)) }
        require(done, "Main callback barrier failed")
    }
    final class Fixture {
        let directory: URL = {
            let physical = realpath(FileManager.default.temporaryDirectory.path, nil)!
            defer { free(physical) }
            return URL(fileURLWithPath: String(cString: physical), isDirectory: true).appendingPathComponent("guardian-app-vault-" + UUID().uuidString)
        }()
        var root: Data?
        var interactions: [Bool] = []
        var failStorage = false
        var requests: [(URLRequest, (Data?, URLResponse?, Error?) -> Void)] = []
        lazy var vault = CredentialVault(directory: directory,
            rootKeyRead: { self.interactions.append($0); return self.root },
            rootKeyCreate: { self.root = $0 },
            storageFailure: { step in if self.failStorage && step == .beforeWrite { throw URLError(.cannotWriteToFile) } })
        func anotherVault() -> CredentialVault {
            CredentialVault(directory: directory,
                rootKeyRead: { self.interactions.append($0); return self.root },
                rootKeyCreate: { self.root = $0 })
        }
        func app(_ store: DesktopStore, vault: CredentialVault? = nil, gateway: AgrippaGateway = AgrippaGateway()) -> AppDelegate {
            AppDelegate(store: store, gateway: gateway, credentialVault: vault ?? self.vault, persist: { _ in },
                modelNetwork: { request, completion in self.requests.append((request, completion)) },
                codexVersionNetwork: { request, completion in completion(nil, nil, URLError(.notConnectedToInternet)) })
        }
        deinit { try? FileManager.default.removeItem(at: directory) }
    }
    static func store(_ adapter: String = "openai_compatible", kind: String = "api") -> DesktopStore {
        var store = DesktopStore.defaultValue
        store.providers = [ProviderConfig(id: "fixture", kind: kind, adapter: adapter, title: "Synthetic", endpoint: "https://invalid.example", paused: false, models: ["kept"], lastRefresh: "Saved")]
        store.modelHierarchy = ["fixture/kept"]
        store.preferences.approvalReviewerHierarchy = ["fixture/kept"]
        return store
    }
    static func storageAndRestart() throws {
        let f = Fixture(), saved = store()
        defer { try? FileManager.default.removeItem(at: f.directory) }
        let gateway = AgrippaGateway()
        let app = f.app(saved, gateway: gateway)
        let previousRuntime = gateway.currentCallbackValidator()
        require(f.interactions.isEmpty, "App construction touched Keychain")
        app.handleAction("provider.credentials", payload: ["id": "fixture", "apiKey": "synthetic-first-key"])
        require(f.root == nil && f.requests.isEmpty && !app.errorsForTesting.isEmpty, "Uninitialized write/network was allowed")
        app.handleAction("credentialVault.authorize")
        require(f.root?.count == 32 && f.interactions.contains(true), "Explicit authorization did not initialize root")
        app.handleAction("provider.credentials", payload: ["id": "fixture", "apiKey": "synthetic-first-key"])
        let firstSecret = try f.vault.readProvider("fixture")
        require(firstSecret == "synthetic-first-key", "Provider credentials were not durable")
        require(f.requests.last?.0.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-first-key", "Saved credential did not reach catalog transport")
        f.requests.last?.1(nil, nil, URLError(.notConnectedToInternet)); flush()
        let stopped = DispatchSemaphore(value: 0); gateway.barrierForTesting { stopped.signal() }
        require(stopped.wait(timeout: .now() + 5) == .success && !previousRuntime(), "Manual credential replacement did not stop old runtime")
        require(app.stateForTesting.modelHierarchy == saved.modelHierarchy && app.stateForTesting.preferences.approvalReviewerHierarchy == saved.preferences.approvalReviewerHierarchy, "Credential refresh error mutated routing")
        require(app.stateForTesting.providers.first?.models == saved.providers.first?.models, "Credential refresh failure wiped catalog")
        let count = f.interactions.count
        let reopened = f.anotherVault(), restarted = f.app(app.stateForTesting, vault: reopened)
        restarted.prepareCredentialsForTesting()
        require((restarted.connectionForTesting["credentialVault"] as? [String: String])?["status"] == "ready", "Restart required another user action")
        restarted.handleAction("provider.refresh", payload: ["id": "fixture"])
        require(f.interactions.dropFirst(count).allSatisfy { !$0 }, "Restart requested interactive authorization")
        require(f.requests.last?.0.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-first-key", "Restart lost saved credential")
        f.requests.last?.1(nil, nil, URLError(.notConnectedToInternet)); flush()
        let legacy = f.app(saved, vault: reopened)
        let secrets = legacy.runtimeSecretsForTesting()
        let projection = AgrippaHarnessConfiguration.yaml(store: legacy.stateForTesting, credentialNames: Set((secrets ?? [:]).keys))
        require(secrets?[AgrippaHarnessConfiguration.keyEnvironmentName(for: "fixture")] == "synthetic-first-key" &&
                legacy.stateForTesting.providers.first?.hasCredential == nil &&
                !projection.contains("agrippa_no_auth") && !projection.contains("synthetic-first-key"),
                "A legacy saved API key was marked anonymous or copied into routing")
        f.failStorage = true
        let requestCount = f.requests.count
        app.handleAction("provider.credentials", payload: ["id": "fixture", "apiKey": "synthetic-rejected-key"])
        require(f.requests.count == requestCount && app.errorsForTesting.last?.0 == "provider.credentials", "Failed save started catalog refresh or was hidden")
        f.failStorage = false
        let retainedSecret = try f.vault.readProvider("fixture")
        require(retainedSecret == "synthetic-first-key", "Failed write replaced durable credentials")
        app.handleAction("provider.refresh", payload: ["id": "fixture"])
        require(f.requests.last?.0.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-first-key", "Failed save polluted in-memory secret cache")
        let visible = String(data: try JSONEncoder().encode(app.stateForTesting), encoding: .utf8)! + String(describing: app.connectionForTesting) + String(describing: app.errorsForTesting)
        require(!visible.contains("synthetic-first-key") && !visible.contains("synthetic-rejected-key"), "Credential leaked into UI/store/errors")
    }
    static func staleOAuthAndLocalModel() throws {
        let f = Fixture(); try f.vault.authorize()
        defer { try? FileManager.default.removeItem(at: f.directory) }
        let app = f.app(store("openai_codex", kind: "subscription"))
        app.exchangeCodexForTesting("fixture")
        require(f.requests.count == 1, "Synthetic OAuth exchange did not start")
        let finish = f.requests[0].1, request = f.requests[0].0
        app.handleAction("provider.delete", payload: ["id": "fixture"])
        finish(Data(#"{"access_token":"synthetic-stale-token"}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil), nil)
        flush()
        let deletedSecret = try f.vault.readProvider("fixture")
        require(deletedSecret == nil, "Deleted provider was resurrected by OAuth callback")
        require(app.stateForTesting.providers.isEmpty && f.requests.count == 1, "Stale OAuth callback published provider/catalog work")
        let local = Fixture(), localApp = local.app(store("ollama", kind: "local"))
        defer { try? FileManager.default.removeItem(at: local.directory) }
        localApp.prepareCredentialsForTesting()
        localApp.handleAction("provider.refresh", payload: ["id": "fixture"])
        require(local.interactions.isEmpty && local.requests.count == 1, "Keyless local model required vault or system authorization")
    }
    static func agrippaFailureFencesState() {
        var receiver: (([String: Any]) -> Void)?
        var stopped = 0
        let credential = Data("synthetic-original-credential".utf8)
        let connection = AgrippaConnection(boundaries: .init(
            readCredential: { credential },
            saveCredential: { _ in throw URLError(.cannotWriteToFile) },
            launch: { receive, _ in receiver = receive; return { _ in } },
            stop: { stopped += 1 }, selectedDevice: { _ in nil }, saveSelectedDevice: { _, _ in }))
        connection.activate()
        var completed = false, ok = true
        connection.perform(command: "login", payload: ["username": "fixture", "password": "synthetic-password"]) {
            completed = true; ok = $0["ok"] as? Bool ?? false
        }
        receiver?(["event": "credentials", "credentials": ["token": "synthetic-new-credential"]])
        receiver?(["event": "state", "status": "online", "account": ["id": "synthetic-account"], "device_id": "fixture-device", "devices": []])
        flush()
        require(completed && !ok && stopped == 1, "Agrippa persisted-login failure did not stop/fail pending work")
        require(connection.snapshot["status"] as? String == "storage_error", "Unsaved credentials were reported as online")
        require(credential == Data("synthetic-original-credential".utf8), "Failed Agrippa write cleared prior data")
        require(!String(describing: connection.snapshot).contains("synthetic-new-credential"), "Agrippa token leaked into state")
    }
    static func privateRuntimeCredentials() throws {
        let f = Fixture(); try f.vault.authorize()
        let gateway = AgrippaGateway()
        let app = f.app(store("openai_codex", kind: "subscription"), gateway: gateway)
        app.configureRuntimeCallbacksForTesting()
        try f.vault.saveProvider("fixture", secret: #"{"access_token":"synthetic-original","refresh_token":"synthetic-refresh"}"#)
        let environment = app.runtimeSecretsForTesting()!
        let epoch = environment["GUARDIAN_HARNESS_CODEX_CREDENTIAL_EPOCH"]!
        require(environment["GUARDIAN_HARNESS_CODEX_PROVIDER_ID"] == "fixture" && UUID(uuidString: epoch) != nil, "Runtime credential binding missing")
        var parser = AgrippaPrivateOutputParser(), ordinary = "", updates = 0
        let tokens = ["access_token": "synthetic-rotated", "refresh_token": "synthetic-next-refresh"]
        let frame = AgrippaPrivateOutputParser.prefix + (try JSONSerialization.data(withJSONObject: ["provider_id": "fixture", "credential_epoch": epoch, "tokens": tokens])) + Data([10])
        // Fragment even the prefix/UTF-8; private lines must never reach normal output.
        for byte in frame {
            parser.consume(Data([byte]), normal: { ordinary += $0 }, credential: { update in
                updates += 1; gateway.onPrivateCredentials?(update.providerID, update.epoch, update.tokens)
            })
        }
        flush()
        let rotated = try f.vault.readProvider("fixture")!
        require(updates == 1 && ordinary.isEmpty && rotated.contains("synthetic-rotated"), "Private rotation was lost or published as normal output")
        require(app.runtimeSecretsForTesting()?["GUARDIAN_HARNESS_CODEX_CREDENTIAL_EPOCH"] == epoch, "Rotation changed process credential epoch")
        let bad = Data(("GUARDIAN_PRIVATE_CREDENTIAL_UPDATE invalid-secret\n" + String(repeating: "x", count: 140_000) + "\nAGRIPPA_RUNTIME_READY version=1 port=12345\n").utf8)
        parser.consume(bad, normal: { ordinary += $0 }, credential: { _ in require(false, "Malformed frame accepted") })
        require(ordinary == "AGRIPPA_RUNTIME_READY version=1 port=12345\n", "Malformed/oversized frame leaked or poisoned next line")
        gateway.onPrivateCredentials?("fixture", UUID().uuidString, ["access_token": "synthetic-stale"]); flush()
        require(try! f.vault.readProvider("fixture") == rotated, "Stale credential epoch overwrote vault")
        // A queued old-process update must be fenced before main receives it.
        gateway.onPrivateCredentials?("fixture", epoch, ["access_token": "synthetic-old-process"])
        gateway.stop()
        let barrier = DispatchSemaphore(value: 0)
        gateway.barrierForTesting { barrier.signal() }
        require(barrier.wait(timeout: .now() + 5) == .success, "Runtime stop barrier failed"); flush()
        require(try! f.vault.readProvider("fixture") == rotated, "Stopped runtime updated credentials")
        // Manual re-login gets a new epoch and cannot be overwritten by old rotation.
        app.exchangeCodexForTesting("fixture")
        let request = f.requests.last!
        request.1(Data(#"{"access_token":"synthetic-reconnected","refresh_token":"synthetic-reconnected-refresh"}"#.utf8), HTTPURLResponse(url: request.0.url!, statusCode: 200, httpVersion: nil, headerFields: nil), nil)
        flush()
        let settled = DispatchSemaphore(value: 0); gateway.barrierForTesting { settled.signal() }
        require(settled.wait(timeout: .now() + 5) == .success, "Re-login stop barrier failed")
        let nextEpoch = app.runtimeSecretsForTesting()!["GUARDIAN_HARNESS_CODEX_CREDENTIAL_EPOCH"]!
        require(nextEpoch != epoch, "Manual re-login reused credential epoch")
        gateway.onPrivateCredentials?("fixture", epoch, tokens); flush()
        require(try! f.vault.readProvider("fixture")!.contains("synthetic-reconnected"), "Old login rotation overwrote new login")
        f.failStorage = true
        gateway.onPrivateCredentials?("fixture", nextEpoch, ["access_token": "synthetic-unsaved"]); flush()
        require(app.errorsForTesting.last?.1.contains("could not be saved securely") == true, "Unsaved rotation was hidden")
        f.failStorage = false
        require(try! f.vault.readProvider("fixture")!.contains("synthetic-reconnected"), "Failed rotation destroyed durable grant")
        let visible = String(describing: app.connectionForTesting) + String(describing: app.errorsForTesting) + String(data: try JSONEncoder().encode(app.stateForTesting), encoding: .utf8)!
        require(!visible.contains("synthetic-rotated") && !visible.contains("synthetic-unsaved") && !visible.contains("synthetic-reconnected"), "Private tokens entered UI/store/errors")
        app.handleAction("provider.delete", payload: ["id": "fixture"])
        gateway.onPrivateCredentials?("fixture", nextEpoch, tokens); flush()
        require(try! f.vault.readProvider("fixture") == nil, "Deleted provider resurrected by runtime")
    }
    static func keylessDeletionAndAccountRouting() throws {
        for kind in ["local", "api"] {
            let f = Fixture(), app = f.app(store("ollama", kind: kind))
            app.handleAction("provider.delete", payload: ["id": "fixture"])
            require(app.stateForTesting.providers.isEmpty && f.interactions.isEmpty, "Keyless deletion required authorization")
            require(!FileManager.default.fileExists(atPath: f.directory.path), "Keyless deletion created vault directory")
        }
        let f = Fixture()
        var conflicting = store("openai_codex", kind: "subscription")
        var other = conflicting.providers[0]; other.id = "other"
        conflicting.providers.append(other)
        conflicting.preferences.approvalReviewerHierarchy = ["other/kept"]
        let app = f.app(conflicting)
        require(app.runtimeSecretsForTesting() == nil && f.interactions.isEmpty, "Different Codex accounts silently shared auth context")
        require(app.errorsForTesting.last?.1.contains("one Codex account") == true, "Conflicting accounts lacked actionable error")
        require(app.stateForTesting.modelHierarchy == conflicting.modelHierarchy && app.stateForTesting.preferences.approvalReviewerHierarchy == conflicting.preferences.approvalReviewerHierarchy, "Rejected account routing was mutated")
    }
    static func main() throws {
        try privateRuntimeCredentials()
        try keylessDeletionAndAccountRouting()
        try storageAndRestart()
        try staleOAuthAndLocalModel()
        agrippaFailureFencesState()
        print("Guardian credential integration: authorization/restart, durable errors, stale OAuth, local-only and Agrippa fences passed")
    }
}
