// Standalone tests: compile ONLY CredentialVault.swift and this file together.
// Every instance injects synthetic key operations. Never reference .shared, launch
// the app, query a real Keychain, or use the user's Application Support directory.
import Foundation
import CryptoKit
import Security
import Darwin

private struct TestFailure: Error, CustomStringConvertible {
    let description: String
}

private func check(_ condition: @autoclosure () throws -> Bool, _ message: String = "check failed") throws {
    if try !condition() { throw TestFailure(description: message) }
}

private func expect(_ expected: VaultError, _ body: () throws -> Void) throws {
    do {
        try body()
        throw TestFailure(description: "expected a vault failure")
    } catch let actual as VaultError {
        try check(actual == expected, "unexpected safe error: \(actual.message)")
        try check(actual.localizedDescription == actual.message, "unsafe localized error")
    }
}

private struct SyntheticFailure: Error, LocalizedError {
    var errorDescription: String? { "DO-NOT-EXPOSE: synthetic-secret /private/synthetic-profile" }
}

private final class SyntheticKeychain: @unchecked Sendable {
    private let lock = NSLock()
    var key: Data?
    var noninteractiveStatus: OSStatus?
    var interactiveStatus: OSStatus?
    var createStatus: OSStatus?
    var raceWinner: Data?
    var duplicateWithoutKey = false
    var rawReadFailure = false
    var rawCreateFailure = false
    private(set) var reads: [Bool] = []
    private(set) var creates = 0

    init(key: Data? = nil) { self.key = key }

    func read(_ allowInteraction: Bool) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        reads.append(allowInteraction)
        if rawReadFailure { throw SyntheticFailure() }
        if let status = allowInteraction ? interactiveStatus : noninteractiveStatus {
            if status == errSecItemNotFound { return nil }
            if status != errSecSuccess { throw CredentialVault.keychainFailure(status) }
        }
        return key
    }

    func create(_ candidate: Data) throws {
        lock.lock()
        defer { lock.unlock() }
        creates += 1
        if rawCreateFailure { throw SyntheticFailure() }
        if let status = createStatus, status != errSecSuccess {
            if status == errSecDuplicateItem { throw CredentialVault.RootKeyCreationError.duplicateItem }
            throw CredentialVault.keychainFailure(status)
        }
        if let raceWinner {
            key = raceWinner
            throw CredentialVault.RootKeyCreationError.duplicateItem
        }
        if duplicateWithoutKey || key != nil { throw CredentialVault.RootKeyCreationError.duplicateItem }
        key = candidate
    }
}

private final class FailurePlan {
    var step: CredentialVault.StorageStep?
    var action: (() throws -> Void)?

    func run(_ current: CredentialVault.StorageStep) throws {
        guard current == step else { return }
        if let action { try action() }
        else { throw SyntheticFailure() }
    }
}

private final class Fixture {
    let base: URL
    let directory: URL
    let keychain: SyntheticKeychain
    var file: URL { directory.appendingPathComponent(CredentialVault.fileName) }

    init(key: Data? = nil) throws {
        // realpath is intentional: Foundation's resolvingSymlinksInPath can
        // shorten /private/var back to the /var symlink on macOS.
        guard let physical = realpath(FileManager.default.temporaryDirectory.path, nil) else {
            throw TestFailure(description: "temporary parent resolution failed")
        }
        defer { free(physical) }
        base = URL(fileURLWithPath: String(cString: physical), isDirectory: true)
            .appendingPathComponent("CredentialVaultTests-\(UUID().uuidString)", isDirectory: true)
        directory = base.appendingPathComponent("vault", isDirectory: true)
        keychain = SyntheticKeychain(key: key)
        guard mkdir(base.path, 0o700) == 0 else { throw TestFailure(description: "temporary fixture creation failed") }
    }

    deinit { try? FileManager.default.removeItem(at: base) }

    func vault(
        directory override: URL? = nil,
        keychain overrideKeychain: SyntheticKeychain? = nil,
        entropy: @escaping (Int) throws -> Data = CredentialVault.secureRandom,
        failure: FailurePlan? = nil
    ) -> CredentialVault {
        let keychain = overrideKeychain ?? self.keychain
        return CredentialVault(
            directory: override ?? directory,
            rootKeyRead: { try keychain.read($0) },
            rootKeyCreate: { try keychain.create($0) },
            entropy: entropy,
            storageFailure: { try failure?.run($0) }
        )
    }

    func seed() throws -> CredentialVault {
        let result = vault()
        try result.authorize()
        try result.saveProvider("alpha", secret: "SYNTHETIC-SECRET-ALPHA")
        try result.saveAgrippa(Data([0, 255, 1, 2, 3]))
        return result
    }

    func bytes() throws -> Data { try Data(contentsOf: file) }

    func replace(_ bytes: Data) throws {
        // Test-only corruption, confined to this fixture. Preserve private mode.
        try bytes.write(to: file)
        try check(chmod(file.path, 0o600) == 0)
    }

    func entries() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted()
    }
}

private func metadata(_ url: URL) throws -> stat {
    var result = stat()
    try check(lstat(url.path, &result) == 0, "fixture stat failed")
    return result
}

private func sealedFixture(_ plaintext: Data, key: Data, aad: Data? = nil) throws -> Data {
    let header = Data([0x47, 0x56, 0x4c, 0x54, 0x45, 0x4e, 0x43, 0x00, 0x01])
    let authenticated = aad ?? (Data("dev.guardian.desktop.vault\0credentials\0".utf8) + header)
    let sealed = try AES.GCM.seal(plaintext, using: SymmetricKey(data: key), authenticating: authenticated)
    guard let combined = sealed.combined else { throw TestFailure(description: "fixture seal failed") }
    return header + combined
}

private final class ConcurrentResults: @unchecked Sendable {
    private let lock = NSLock()
    private var failures = 0
    func failed() { lock.lock(); failures += 1; lock.unlock() }
    var count: Int { lock.lock(); defer { lock.unlock() }; return failures }
}

@main
private enum CredentialVaultTests {
    static func main() throws {
        let tests: [(String, () throws -> Void)] = [
            ("classic Keychain UI policy is scoped and restored", interactionPolicy),
            ("lazy snapshot and keyless reads", absence),
            ("silent prepare and unauthorized writes", preparation),
            ("authorization and private encrypted storage", authorization),
            ("roundtrip, restart, namespaces, updates and deletes", roundtrip),
            ("existing key without authorization and memory-only cache", existingKey),
            ("authorization denial and synthetic Keychain statuses", deniedAuthorization),
            ("duplicate root creation race", duplicateCreation),
            ("missing and wrong root never reset ciphertext", unavailableRoot),
            ("invalid root lengths", invalidKeys),
            ("tamper, truncation, unknown format and bounds", corruption),
            ("domain AAD and authenticated payload validation", authenticatedPayload),
            ("fresh nonce and entropy failure", randomness),
            ("storage failure cleanup and commit boundary", storageFailures),
            ("unsafe file and directory permissions", permissions),
            ("synthetic foreign owner and metadata checks", syntheticMetadata),
            ("symlinks, hardlinks and special files", links),
            ("destination and temporary-file races", storageRaces),
            ("serialized multi-instance and multi-namespace updates", concurrency),
            ("safe errors, status recovery and invalid input", safeErrors)
        ]
        for (name, body) in tests {
            do { try body() }
            catch {
                let message = (error as? TestFailure)?.description ?? CredentialVault.message(for: error)
                FileHandle.standardError.write(Data("FAIL \(name): \(message)\n".utf8))
                throw error
            }
            FileHandle.standardOutput.write(Data("PASS \(name)\n".utf8))
        }
        print("CredentialVaultTests: \(tests.count) groups passed; synthetic Keychain and temporary storage only.")
    }

    private static func interactionPolicy() throws {
        var enabled = true
        var changes: [Bool] = []
        let boundary = CredentialVault.KeychainInteractionBoundary(
            get: { (errSecSuccess, enabled) }, set: { enabled = $0; changes.append($0); return errSecSuccess })
        let result = try CredentialVault.withKeychainInteraction(false, boundary: boundary) {
            try check(!enabled, "A background Keychain read could display classic ACL UI")
            return "synthetic result"
        }
        try check(result == "synthetic result" && enabled && changes == [false, true])
        try expect(.authorizationRequired) {
            try CredentialVault.withKeychainInteraction(false, boundary: boundary) { throw VaultError.authorizationRequired }
        }
        try check(enabled && changes.suffix(2) == [false, true], "Denied read did not restore prior process policy")
        enabled = false
        try CredentialVault.withKeychainInteraction(true, boundary: boundary) {
            try check(enabled, "Explicit authorization did not allow system UI")
        }
        try check(!enabled && changes.suffix(2) == [true, false])
        var called = false
        let cannotDisable = CredentialVault.KeychainInteractionBoundary(
            get: { (errSecSuccess, true) }, set: { _ in errSecNotAvailable })
        try expect(.keychainUnavailable) {
            try CredentialVault.withKeychainInteraction(false, boundary: cannotDisable) { called = true }
        }
        try check(!called, "Keychain read proceeded after disabling UI failed")
        let cannotRead = CredentialVault.KeychainInteractionBoundary(
            get: { (errSecNotAvailable, true) }, set: { _ in called = true; return errSecSuccess })
        try expect(.keychainUnavailable) {
            try CredentialVault.withKeychainInteraction(false, boundary: cannotRead) { called = true }
        }
        try check(!called, "Unknown process UI policy was ignored")
        var writes = 0
        let cannotRestore = CredentialVault.KeychainInteractionBoundary(
            get: { (errSecSuccess, true) }, set: { _ in writes += 1; return writes == 1 ? errSecSuccess : errSecNotAvailable })
        try expect(.keychainUnavailable) {
            _ = try CredentialVault.withKeychainInteraction(false, boundary: cannotRestore) { "not successful without restoration" }
        }
    }

    private static func absence() throws {
        let f = try Fixture()
        let v = f.vault()
        try check(v.snapshot["status"] == "uninitialized")
        try check(v.snapshot.count == 2)
        try check(f.keychain.reads.isEmpty && f.keychain.creates == 0)
        try check(try v.readProvider("missing") == nil)
        try check(try v.readAgrippa() == nil)
        try v.deleteProvider("missing")
        try v.saveAgrippa(nil)
        try check(!FileManager.default.fileExists(atPath: f.directory.path))
        try check(f.keychain.reads.isEmpty && f.keychain.creates == 0)
        try check(mkdir(f.directory.path, 0o700) == 0)
        f.keychain.noninteractiveStatus = errSecInteractionNotAllowed
        try check(try v.readProvider("local-keyless-provider") == nil)
        try check(try v.readAgrippa() == nil)
        try check(f.keychain.reads.isEmpty)
        let badPath = f.base.appendingPathComponent("does-not-exist/also-missing")
        let snapshotOnly = f.vault(directory: badPath)
        try check(snapshotOnly.snapshot["status"] == "uninitialized")
        try check(!FileManager.default.fileExists(atPath: badPath.path))
    }

    private static func preparation() throws {
        let f = try Fixture()
        let v = f.vault()
        try expect(.uninitialized) { try v.prepare() }
        try check(v.snapshot["status"] == "uninitialized")
        try check(!FileManager.default.fileExists(atPath: f.directory.path))
        try expect(.authorizationRequired) { try v.saveProvider("alpha", secret: "synthetic") }
        try v.deleteProvider("alpha")
        try expect(.authorizationRequired) { try v.saveAgrippa(Data([1])) }
        try v.saveAgrippa(nil)
        try check(f.keychain.reads == Array(repeating: false, count: 3))
        try check(f.keychain.creates == 0 && !FileManager.default.fileExists(atPath: f.file.path))
        try check(v.snapshot["status"] == "uninitialized")
        f.keychain.noninteractiveStatus = errSecInteractionNotAllowed
        try expect(.authorizationRequired) { try v.prepare() }
        try check(v.snapshot["status"] == "authorization_required")
        try check(f.keychain.creates == 0)
    }

    private static func authorization() throws {
        let f = try Fixture()
        let v = f.vault()
        try v.authorize()
        try check(v.snapshot["status"] == "ready")
        try check(f.keychain.creates == 1 && f.keychain.key?.count == 32)
        try check(f.keychain.reads == [true])
        try check(try f.entries().isEmpty, "authorization must not create a root file")
        try v.saveProvider("alpha", secret: "SYNTHETIC-PRIVATE-PROVIDER-SECRET")
        try v.saveAgrippa(Data("SYNTHETIC-PRIVATE-AGRIPPA-BLOB".utf8))
        try check(f.keychain.reads == [true], "authorized key should be cached only in memory")
        try check(try metadata(f.directory).st_mode & 0o7777 == 0o700)
        try check(try metadata(f.file).st_mode & 0o7777 == 0o600)
        try check(try metadata(f.file).st_uid == geteuid())
        try check(try metadata(f.file).st_nlink == 1)
        try check(try f.entries() == [CredentialVault.fileName])
        let ciphertext = try f.bytes()
        try check(ciphertext.range(of: Data("SYNTHETIC-PRIVATE-PROVIDER-SECRET".utf8)) == nil)
        try check(ciphertext.range(of: Data("SYNTHETIC-PRIVATE-AGRIPPA-BLOB".utf8)) == nil)
        try check(ciphertext.range(of: f.keychain.key!) == nil)
        try check(CredentialVault.keychainService == "dev.guardian.desktop.vault")
        try check(CredentialVault.keychainAccount == "install-key-v1")
        try v.authorize()
        try check(f.keychain.creates == 1, "repeated authorize must not replace the root")
    }

    private static func roundtrip() throws {
        let f = try Fixture()
        let v = try f.seed()
        let binary = Data([0, 255, 128, 0, 13, 10, 1])
        try v.saveProvider("beta", secret: "synthetic-beta")
        try v.saveProvider("agrippa", secret: "provider-not-the-agrippa-namespace")
        try v.saveProvider("供应商/with spaces", secret: "synthetic-unicode-凭据")
        try v.saveProvider("empty", secret: "")
        try v.saveAgrippa(binary)
        try v.saveProvider("alpha", secret: "synthetic-updated")
        try v.deleteProvider("beta")
        try v.deleteProvider("nonexistent")
        let restarted = f.vault()
        try check(restarted.snapshot["status"] == "uninitialized")
        try check(try restarted.readProvider("alpha") == "synthetic-updated")
        try check(f.keychain.reads.last == false, "first restart read must prepare silently")
        try check(try restarted.readProvider("beta") == nil)
        try check(try restarted.readProvider("agrippa") == "provider-not-the-agrippa-namespace")
        try check(try restarted.readProvider("供应商/with spaces") == "synthetic-unicode-凭据")
        try check(try restarted.readProvider("empty") == "")
        try check(try restarted.readAgrippa() == binary)
        try restarted.saveAgrippa(nil)
        try check(try restarted.readAgrippa() == nil)
        try check(try restarted.readProvider("alpha") == "synthetic-updated")
        try restarted.saveAgrippa(Data())
        try restarted.deleteProvider("agrippa")
        try check(try f.vault().readAgrippa() == Data(), "nil and empty Data must remain distinct")
        try check(try f.vault().readProvider("agrippa") == nil)
        try f.vault().prepare()
        try check(f.keychain.creates == 1)
    }

    private static func existingKey() throws {
        let f = try Fixture(key: Data(repeating: 0x72, count: 32))
        let prepared = f.vault()
        try prepared.prepare()
        try check(prepared.snapshot["status"] == "ready")
        try check(f.keychain.reads == [false] && f.keychain.creates == 0)
        try check(!FileManager.default.fileExists(atPath: f.directory.path))
        try check(try prepared.readProvider("missing") == nil)
        f.keychain.noninteractiveStatus = errSecInteractionNotAllowed
        try prepared.saveProvider("alpha", secret: "synthetic-cache")
        try check(f.keychain.reads == [false])
        let restarted = f.vault()
        try expect(.authorizationRequired) { _ = try restarted.readProvider("alpha") }
        try check(restarted.snapshot["status"] == "authorization_required")
        f.keychain.noninteractiveStatus = nil
        try restarted.prepare()
        try check(try restarted.readProvider("alpha") == "synthetic-cache")
        let second = try Fixture(key: Data(repeating: 0x55, count: 32))
        try second.vault().saveAgrippa(Data([1, 2]))
        try check(second.keychain.reads == [false] && second.keychain.creates == 0)
        try check(try second.vault().readAgrippa() == Data([1, 2]))
    }

    private static func deniedAuthorization() throws {
        for status in [errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled] {
            let f = try Fixture()
            f.keychain.interactiveStatus = status
            let v = f.vault()
            try expect(.authorizationRequired) { try v.authorize() }
            try check(v.snapshot["status"] == "authorization_required")
            try check(f.keychain.creates == 0 && f.keychain.reads == [true])
            f.keychain.interactiveStatus = nil
            f.keychain.createStatus = status
            try expect(.authorizationRequired) { try v.authorize() }
            try check(f.keychain.key == nil)
            f.keychain.createStatus = nil
            try v.authorize()
            try check(v.snapshot["status"] == "ready")
        }
        for status in [errSecNotAvailable, errSecDecode, errSecParam] {
            let f = try Fixture()
            f.keychain.noninteractiveStatus = status
            let v = f.vault()
            try expect(.keychainUnavailable) { try v.prepare() }
            try check(v.snapshot["status"] == "error")
            try check(f.keychain.creates == 0 && f.keychain.reads == [false])
        }
    }

    private static func duplicateCreation() throws {
        let f = try Fixture()
        let winner = Data(repeating: 0x83, count: 32)
        f.keychain.raceWinner = winner
        let v = f.vault(entropy: { Data(repeating: 0x12, count: $0) })
        try v.authorize()
        try check(f.keychain.reads == [true, true] && f.keychain.creates == 1)
        try check(f.keychain.key == winner)
        try v.saveProvider("alpha", secret: "synthetic-race-winner")
        try check(try f.vault().readProvider("alpha") == "synthetic-race-winner")
        let broken = try Fixture()
        broken.keychain.duplicateWithoutKey = true
        try expect(.keychainUnavailable) { try broken.vault().authorize() }
        try check(broken.keychain.creates == 1 && broken.keychain.reads == [true, true])
        try check(try broken.entries().isEmpty)
    }

    private static func assertRejected(_ f: Fixture, _ error: VaultError) throws {
        let before = try f.bytes()
        let v = f.vault()
        let creates = f.keychain.creates
        try expect(error) { _ = try v.readProvider("alpha") }
        try expect(error) { _ = try v.readAgrippa() }
        try expect(error) { try v.saveProvider("alpha", secret: "must-not-overwrite") }
        try expect(error) { try v.deleteProvider("alpha") }
        try expect(error) { try v.saveAgrippa(nil) }
        try expect(error) { try v.prepare() }
        try expect(error) { try v.authorize() }
        try check(v.snapshot["status"] == "error")
        try check(try f.bytes() == before, "rejected ciphertext must not change")
        try check(f.keychain.creates == creates, "existing ciphertext must never trigger root creation")
        try check(try f.entries() == [CredentialVault.fileName])
    }

    private static func unavailableRoot() throws {
        let f = try Fixture()
        _ = try f.seed()
        let originalKey = f.keychain.key
        f.keychain.key = nil
        try assertRejected(f, .missingRootKey)
        f.keychain.key = Data(repeating: 0x77, count: 32)
        try assertRejected(f, .authenticationFailed)
        f.keychain.key = originalKey
        try check(try f.vault().readProvider("alpha") == "SYNTHETIC-SECRET-ALPHA")
        let before = try f.bytes()
        f.keychain.noninteractiveStatus = errSecInteractionNotAllowed
        let locked = f.vault()
        try expect(.authorizationRequired) { try locked.saveAgrippa(nil) }
        try locked.authorize()
        try check(try f.bytes() == before)
        try check(try locked.readProvider("alpha") == "SYNTHETIC-SECRET-ALPHA")
    }

    private static func invalidKeys() throws {
        for count in [0, 1, 31, 33, 64] {
            let f = try Fixture(key: Data(repeating: 1, count: count))
            let v = f.vault()
            try expect(.invalidRootKey) { try v.prepare() }
            try expect(.invalidRootKey) { try v.saveProvider("alpha", secret: "synthetic") }
            try expect(.invalidRootKey) { try v.authorize() }
            try check(f.keychain.creates == 0)
            try check(!FileManager.default.fileExists(atPath: f.file.path))
            let existing = try Fixture()
            _ = try existing.seed()
            existing.keychain.key = Data(repeating: 1, count: count)
            try assertRejected(existing, .invalidRootKey)
        }
    }

    private static func corruption() throws {
        let f = try Fixture()
        _ = try f.seed()
        let original = try f.bytes()
        for index in [9, 21, original.count - 1] { // nonce, ciphertext, tag
            var tampered = original
            tampered[index] ^= 0x80
            try f.replace(tampered)
            try assertRejected(f, .authenticationFailed)
        }
        for index in [0, 7, 8] { // magic, magic terminator, version
            var unsupported = original
            unsupported[index] ^= 0x40
            try f.replace(unsupported)
            try assertRejected(f, .invalidFormat)
        }
        for count in [0, 8, 9, 20, 36] {
            try f.replace(Data(original.prefix(count)))
            try assertRejected(f, .invalidFormat)
        }
        try f.replace(Data(original.dropLast()))
        try assertRejected(f, .authenticationFailed)
        try f.replace(Data(repeating: 0, count: 1_048_576 + 38))
        try assertRejected(f, .invalidFormat)
        try f.replace(original)
        try check(try f.vault().readAgrippa() == Data([0, 255, 1, 2, 3]))
    }

    private static func authenticatedPayload() throws {
        let f = try Fixture()
        _ = try f.seed()
        let key = f.keychain.key!
        let goodJSON = Data("{\"providers\":{\"alpha\":\"synthetic\"}}".utf8)
        try f.replace(sealedFixture(goodJSON, key: key, aad: Data("another-domain".utf8)))
        try assertRejected(f, .authenticationFailed)
        for json in ["not-json", "{}", "{\"providers\":{\"\":\"synthetic\"}}", "{\"providers\":{},\"agrippa\":\"not base64!\"}"] {
            try f.replace(sealedFixture(Data(json.utf8), key: key))
            try assertRejected(f, .invalidFormat)
        }
        let tooLarge = ["providers": ["alpha": String(repeating: "x", count: 131_073)]]
        let invalidJSON = try JSONSerialization.data(withJSONObject: tooLarge)
        try f.replace(sealedFixture(invalidJSON, key: key))
        try assertRejected(f, .invalidFormat)
    }

    private static func randomness() throws {
        let f = try Fixture()
        var requests: [Int] = []
        let v = f.vault(entropy: { count in
            requests.append(count)
            return try CredentialVault.secureRandom(count)
        })
        try v.authorize()
        try v.saveProvider("alpha", secret: "same-synthetic-secret")
        let first = try f.bytes()
        try v.saveProvider("alpha", secret: "same-synthetic-secret")
        let second = try f.bytes()
        try check(first != second)
        try check(first.subdata(in: 9..<21) != second.subdata(in: 9..<21), "each write needs a fresh nonce")
        try check(requests == [32, 12, 16, 12, 16])
        for wrongLength in [true, false] {
            let empty = try Fixture()
            let failed = empty.vault(entropy: { count in
                if wrongLength { return Data(count: count - 1) }
                throw SyntheticFailure()
            })
            try expect(.entropyUnavailable) { try failed.authorize() }
            try check(empty.keychain.creates == 0)
            try check(try empty.entries().isEmpty)
        }
        for failingCount in [12, 16] {
            let failed = f.vault(entropy: { count in
                if count == failingCount { throw SyntheticFailure() }
                return try CredentialVault.secureRandom(count)
            })
            try expect(.entropyUnavailable) { try failed.saveProvider("alpha", secret: "must-not-overwrite") }
            try check(try f.bytes() == second)
            try check(try f.entries() == [CredentialVault.fileName])
        }
    }

    private static func storageFailures() throws {
        let f = try Fixture()
        _ = try f.seed()
        let original = try f.bytes()
        for step in [CredentialVault.StorageStep.beforeRead, .beforeTemporaryCreate, .beforeWrite, .beforeFileSync, .beforeRename] {
            let plan = FailurePlan()
            plan.step = step
            let failed = f.vault(failure: plan)
            try expect(.storageUnavailable) { try failed.saveProvider("alpha", secret: "must-not-overwrite") }
            try check(failed.snapshot["status"] == "error")
            try check(try f.bytes() == original)
            try check(try f.entries() == [CredentialVault.fileName], "failed writes must clean their exclusive temp file")
            plan.step = nil
            try check(try failed.readProvider("alpha") == "SYNTHETIC-SECRET-ALPHA")
            try check(failed.snapshot["status"] == "ready")
        }
        let empty = try Fixture()
        let directoryFailure = FailurePlan()
        directoryFailure.step = .beforeDirectoryCreate
        try expect(.storageUnavailable) { try empty.vault(failure: directoryFailure).authorize() }
        try check(empty.keychain.reads.isEmpty && empty.keychain.creates == 0)
        try check(!FileManager.default.fileExists(atPath: empty.directory.path))
        let committed = FailurePlan()
        committed.step = .beforeDirectorySync
        let v = f.vault(failure: committed)
        try expect(.storageUnavailable) { try v.saveProvider("alpha", secret: "complete-but-durability-uncertain") }
        try check(v.snapshot["status"] == "error")
        try check(try f.vault().readProvider("alpha") == "complete-but-durability-uncertain")
        try check(try f.entries() == [CredentialVault.fileName])
    }

    private static func permissions() throws {
        let f = try Fixture()
        _ = try f.seed()
        for mode: mode_t in [0o644, 0o400, 0o660, 0o666, 0o1600] {
            try check(chmod(f.file.path, mode) == 0)
            try assertRejected(f, .unsafeStorage)
            try check(try metadata(f.file).st_mode & 0o7777 == mode, "must not repair unsafe file mode")
        }
        try check(chmod(f.file.path, 0o600) == 0)
        for mode: mode_t in [0o755, 0o770, 0o1777, 0o1700] {
            try check(chmod(f.directory.path, mode) == 0)
            try assertRejected(f, .unsafeStorage)
            try check(try metadata(f.directory).st_mode & 0o7777 == mode, "must not repair unsafe directory mode")
        }
        try check(chmod(f.directory.path, 0o700) == 0)
        try check(chmod(f.base.path, 0o777) == 0)
        try expect(.unsafeStorage) { _ = try f.vault().readAgrippa() }
        try check(chmod(f.base.path, 0o700) == 0)
        try check(try f.vault().readProvider("alpha") == "SYNTHETIC-SECRET-ALPHA")
        let noFile = try Fixture()
        try check(mkdir(noFile.directory.path, 0o755) == 0)
        try expect(.unsafeStorage) { try noFile.vault().authorize() }
        try check(noFile.keychain.reads.isEmpty && noFile.keychain.creates == 0)
    }

    private static func syntheticMetadata() throws {
        var file = stat()
        file.st_mode = S_IFREG | 0o600
        file.st_uid = geteuid()
        file.st_nlink = 1
        file.st_size = 37
        try CredentialVault.validateFileMetadata(file)
        file.st_uid = geteuid() == 0 ? 1 : 0
        try expect(.unsafeStorage) { try CredentialVault.validateFileMetadata(file) }
        file.st_uid = geteuid()
        file.st_nlink = 2
        try expect(.unsafeStorage) { try CredentialVault.validateFileMetadata(file) }
        file.st_nlink = 0
        try expect(.unsafeStorage) { try CredentialVault.validateFileMetadata(file) }
        var directory = stat()
        directory.st_mode = S_IFDIR | 0o700
        directory.st_uid = geteuid()
        directory.st_nlink = 2
        try CredentialVault.validateDirectoryMetadata(directory, final: true)
        directory.st_uid = geteuid() == 0 ? 1 : 0
        try expect(.unsafeStorage) { try CredentialVault.validateDirectoryMetadata(directory, final: true) }
        directory.st_uid = geteuid()
        directory.st_nlink = 0
        try expect(.unsafeStorage) { try CredentialVault.validateDirectoryMetadata(directory, final: true) }
    }

    private static func links() throws {
        let f = try Fixture()
        _ = try f.seed()
        let original = try f.bytes()
        let outside = f.base.appendingPathComponent("outside-fixture-target")
        try original.write(to: outside)
        try check(chmod(outside.path, 0o600) == 0)
        try FileManager.default.removeItem(at: f.file)
        try check(symlink(outside.path, f.file.path) == 0)
        try expect(.unsafeStorage) { _ = try f.vault().readAgrippa() }
        try expect(.unsafeStorage) { try f.vault().saveProvider("alpha", secret: "must-not-follow") }
        try expect(.unsafeStorage) { try f.vault().authorize() }
        try check(try Data(contentsOf: outside) == original)
        try check(unlink(f.file.path) == 0)
        try check(link(outside.path, f.file.path) == 0)
        try expect(.unsafeStorage) { try f.vault().saveAgrippa(nil) }
        try expect(.unsafeStorage) { try f.vault().authorize() }
        try check(try Data(contentsOf: outside) == original)
        try check(unlink(f.file.path) == 0)
        try check(mkfifo(f.file.path, 0o600) == 0)
        try expect(.unsafeStorage) { _ = try f.vault().readAgrippa() }
        try check(unlink(f.file.path) == 0)
        try check(mkdir(f.file.path, 0o700) == 0)
        try expect(.unsafeStorage) { try f.vault().authorize() }
        try check(rmdir(f.file.path) == 0)
        try check(symlink(f.base.appendingPathComponent("nonexistent").path, f.file.path) == 0)
        try expect(.unsafeStorage) { _ = try f.vault().readProvider("missing") }
        try expect(.unsafeStorage) { try f.vault().authorize() }
        try check(unlink(f.file.path) == 0)
        let alias = f.base.appendingPathComponent("directory-alias")
        try check(symlink(f.directory.path, alias.path) == 0)
        let reads = f.keychain.reads.count
        try expect(.unsafeStorage) { try f.vault(directory: alias).authorize() }
        try expect(.unsafeStorage) { _ = try f.vault(directory: alias.appendingPathComponent("child")).readAgrippa() }
        try expect(.unsafeStorage) { try f.vault(directory: alias.appendingPathComponent("child")).saveAgrippa(nil) }
        try check(f.keychain.reads.count == reads, "unsafe paths should fail before Keychain")
        try check(!FileManager.default.fileExists(atPath: f.directory.appendingPathComponent("child").path))
    }

    private static func storageRaces() throws {
        let f = try Fixture()
        _ = try f.seed()
        let original = try f.bytes()
        var changed = original
        changed[changed.count - 1] ^= 1
        let changedBytes = changed
        let plan = FailurePlan()
        plan.step = .beforeRename
        plan.action = { try f.replace(changedBytes) }
        try expect(.storageChanged) { try f.vault(failure: plan).saveAgrippa(nil) }
        try check(try f.bytes() == changedBytes)
        try check(try f.entries() == [CredentialVault.fileName])
        try f.replace(original)
        plan.action = {
            let temp = try f.entries().first { $0.hasSuffix(".tmp") }
            guard let temp else { throw TestFailure(description: "missing exclusive temporary") }
            let url = f.directory.appendingPathComponent(temp)
            try check(unlink(url.path) == 0)
            try check(symlink(f.file.path, url.path) == 0)
        }
        try expect(.unsafeStorage) { try f.vault(failure: plan).saveAgrippa(nil) }
        try check(try f.bytes() == original)
        try check(try f.entries() == [CredentialVault.fileName])
        let empty = try Fixture(key: f.keychain.key)
        plan.action = { try empty.replace(original) }
        try expect(.storageChanged) { try empty.vault(failure: plan).saveAgrippa(Data([9])) }
        try check(try empty.bytes() == original, "must not overwrite an unexpected newly appeared vault")
        try check(empty.keychain.creates == 0)
        // O_EXCL also refuses an already-existing random temporary name, without
        // deleting or modifying the pre-existing object.
        let collision = f.directory.appendingPathComponent(".credentials-" + String(repeating: "00", count: 16) + ".tmp")
        try Data("synthetic-sentinel".utf8).write(to: collision)
        try expect(.storageChanged) {
            try f.vault(entropy: { Data(repeating: 0, count: $0) }).saveAgrippa(nil)
        }
        try check(try Data(contentsOf: collision) == Data("synthetic-sentinel".utf8))
        try check(try f.bytes() == original)
    }

    private static func concurrency() throws {
        let f = try Fixture(key: Data(repeating: 0x42, count: 32))
        let vaults = (0..<4).map { _ in f.vault() }
        let results = ConcurrentResults()
        DispatchQueue.concurrentPerform(iterations: 64) { index in
            do {
                let v = vaults[index % vaults.count]
                try v.saveProvider("worker-\(index)", secret: "synthetic-\(index)")
                if index % 8 == 0 { try v.saveAgrippa(Data([UInt8(index)])) }
                if v.snapshot["status"] != "ready" { results.failed() }
            } catch { results.failed() }
        }
        try check(results.count == 0, "concurrent update failed")
        let restarted = f.vault()
        for index in 0..<64 {
            try check(try restarted.readProvider("worker-\(index)") == "synthetic-\(index)", "lost a serialized namespace update")
        }
        let agrippa = try restarted.readAgrippa()
        try check(agrippa?.count == 1 && agrippa![0] % 8 == 0)
        try check(f.keychain.creates == 0 && !f.keychain.reads.contains(true))
        try check(try f.entries() == [CredentialVault.fileName])
    }

    private static func safeErrors() throws {
        let f = try Fixture()
        let v = f.vault()
        f.keychain.rawReadFailure = true
        try expect(.keychainUnavailable) { try v.prepare() }
        try check(v.snapshot["status"] == "error")
        let message = CredentialVault.message(for: SyntheticFailure())
        try check(!message.contains("DO-NOT-EXPOSE") && !message.contains("/private"))
        try check(!v.snapshot.values.contains { $0.contains("synthetic-secret") || $0.contains(f.base.path) })
        try check(CredentialVault.message(for: VaultError.authorizationRequired) == VaultError.authorizationRequired.message)
        f.keychain.rawReadFailure = false
        f.keychain.rawCreateFailure = true
        try expect(.keychainUnavailable) { try v.authorize() }
        try check(f.keychain.key == nil)
        f.keychain.rawCreateFailure = false
        try v.authorize()
        try v.saveProvider("alpha", secret: "synthetic")
        let original = try f.bytes()
        for id in ["", String(repeating: "x", count: 257), "nul\0id"] {
            try expect(.invalidInput) { _ = try v.readProvider(id) }
            try expect(.invalidInput) { try v.saveProvider(id, secret: "synthetic") }
            try expect(.invalidInput) { try v.deleteProvider(id) }
        }
        try expect(.invalidInput) { try v.saveProvider("alpha", secret: String(repeating: "x", count: 131_073)) }
        try expect(.invalidInput) { try v.saveAgrippa(Data(count: 262_145)) }
        try check(v.snapshot["status"] == "error")
        try check(try f.bytes() == original)
        let reads = f.keychain.reads.count
        _ = v.snapshot
        _ = v.snapshot
        try check(f.keychain.reads.count == reads, "snapshot must be pure memory access")
        try check(try v.readProvider("alpha") == "synthetic")
        try check(v.snapshot["status"] == "ready")
        let largest = String(repeating: "x", count: 131_072)
        try v.saveProvider("at-limit", secret: largest)
        try check(try f.vault().readProvider("at-limit") == largest)
        // Exercise aggregate envelope limits without exceeding per-secret limits.
        let large = String(repeating: "x", count: 65_536)
        var reachedLimit = false
        for index in 0..<20 {
            do { try v.saveProvider("large-\(index)", secret: large) }
            catch let error as VaultError {
                try check(error == .invalidInput)
                reachedLimit = true
                break
            }
        }
        try check(reachedLimit)
        try check(try f.vault().readProvider("alpha") == "synthetic", "size failures must preserve prior credentials")
    }
}
