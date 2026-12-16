// Loopback-only counterpart to scripts/test-agrippa-model-sync.cjs.
// The keychain edge uses an in-memory installation key. The actual helper,
// wire framing, transfer validation and encrypted vault run unmodified.
import Foundation

@main struct ModelSyncInterop {
    struct Failure: Error { }
    static func wait(_ condition: () -> Bool) throws {
        let deadline = Date().addingTimeInterval(40)
        while !condition() {
            if Date() >= deadline { throw Failure() }
            RunLoop.main.run(until: Date().addingTimeInterval(0.005))
        }
    }
    static func main() throws {
        guard let line = readLine(),
              let data = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              let credentials = data["account"] as? [String: Any], let server = credentials["server"] as? String,
              let url = URL(string: server), url.scheme == "http", url.host == "127.0.0.1",
              let password = data["password"] as? String, let source = data["source"] as? String,
              let expected = data["expected"] as? [String], !expected.isEmpty,
              let physical = realpath(FileManager.default.temporaryDirectory.path, nil) else { throw Failure() }
        defer { free(physical) }
        let root = URL(fileURLWithPath: String(cString: physical)).appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        var key: Data?
        func open() -> CredentialVault {
            CredentialVault(directory: root, rootKeyRead: { _ in key }, rootKeyCreate: { key = $0 })
        }
        let vault = open()
        try vault.authorize()
        try vault.saveAgrippa(JSONSerialization.data(withJSONObject: credentials))
        let device = AgrippaConnection(credentialVault: vault)
        defer { device.stop() }
        var imported: [ProviderConfig] = []
        device.onModelImport = { event in
            guard event["from"] as? String == source, let package = event["package"] as? [String: Any] else {
                return ("invalid", 0, 0)
            }
            do {
                let plan = try ModelSyncPackage.plan(package, existing: imported, read: vault.readProvider)
                try vault.insertProviders(plan.secrets)
                imported += plan.providers
                return ("saved", plan.providers.count, plan.skipped)
            } catch { return ("failed", 0, 0) }
        }
        device.activate()
        device.restore()
        try wait { device.snapshot["status"] as? String == "online" }
        print("READY")
        fflush(stdout)
        try wait { !imported.isEmpty }
        let reopened = open()
        try reopened.prepare()
        let payload = try ModelSyncPackage.export(imported, ids: imported.map(\.id), read: reopened.readProvider)
        let restored = String(decoding: try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes]), as: UTF8.self)
        let display = String(decoding: try JSONSerialization.data(withJSONObject: device.snapshot), as: UTF8.self)
        let encrypted = try Data(contentsOf: root.appendingPathComponent(CredentialVault.fileName))
        for token in expected {
            guard restored.contains(token), !display.contains(token),
                  encrypted.range(of: Data(token.utf8)) == nil else { throw Failure() }
        }
        var auth: [String: Any]?
        device.authorizeModels(to: source, password: password) { auth = $0 }
        try wait { auth != nil }
        if auth?["error"] as? String == "model_rate" { print("RATE_LIMIT"); fflush(stdout); exit(2) }
        guard let permit = (auth?["result"] as? [String: Any])?["permit"] as? String else { throw Failure() }
        var receipt: [String: Any]?
        device.sendModels(to: source, permit: permit, package: payload) { receipt = $0 }
        try wait { receipt != nil }
        guard let result = receipt?["result"] as? [String: Any], result["added"] as? Int == 0,
              result["skipped"] as? Int == imported.count else { throw Failure() }
        print("PASS Swift native pipe, vault restart, redacted snapshot and reverse transfer")
    }
}
