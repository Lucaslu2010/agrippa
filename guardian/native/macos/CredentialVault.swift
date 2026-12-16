import Foundation
import CryptoKit
import Security
import LocalAuthentication
import Darwin

/// Deliberately contains no underlying errors, paths, provider IDs, or secret values.
enum VaultError: Error, LocalizedError, Equatable {
    case uninitialized
    case authorizationRequired
    case missingRootKey
    case invalidRootKey
    case keychainUnavailable
    case invalidFormat
    case authenticationFailed
    case unsafeStorage
    case storageUnavailable
    case storageChanged
    case entropyUnavailable
    case cryptographyFailed
    case invalidInput

    var message: String {
        switch self {
        case .uninitialized: return "The credential vault is not initialized. Authorize it to continue."
        case .authorizationRequired: return "Authorize the credential vault to continue."
        case .missingRootKey: return "The key for the existing credential vault is missing."
        case .invalidRootKey: return "The credential vault key is invalid."
        case .keychainUnavailable: return "The credential vault key could not be accessed."
        case .invalidFormat: return "The credential vault format is invalid or unsupported."
        case .authenticationFailed: return "The credential vault could not be authenticated."
        case .unsafeStorage: return "The credential vault storage is not secure."
        case .storageUnavailable: return "The credential vault storage could not be accessed."
        case .storageChanged: return "The credential vault storage changed. Try again."
        case .entropyUnavailable: return "Secure randomness is unavailable."
        case .cryptographyFailed: return "The credential vault could not be encrypted."
        case .invalidInput: return "The credential is invalid or exceeds the vault size limit."
        }
    }

    var errorDescription: String? { message }
}

/// One encrypted document, one installation key, and no password or plaintext fallback.
/// `shared` is initialized lazily by Swift. Initialization and snapshot reads do no I/O.
final class CredentialVault: @unchecked Sendable {
    static let shared = CredentialVault()

    static let keychainService = "dev.guardian.desktop.vault"
    static let keychainAccount = "install-key-v1"
    static let fileName = "credentials.v1.enc"

    // Binary format: magic[8] | version[1] | GCM nonce[12] | ciphertext | tag[16].
    // Both the domain and the complete header are authenticated, not just the payload.
    private static let header = Data([0x47, 0x56, 0x4c, 0x54, 0x45, 0x4e, 0x43, 0x00, 0x01])
    private static let aad = Data("dev.guardian.desktop.vault\0credentials\0".utf8) + header
    private static let maximumPlaintextBytes = 1_048_576
    private static let maximumEnvelopeBytes = maximumPlaintextBytes + header.count + 28
    private static let maximumProviderCount = 256
    private static let maximumSecretBytes = 131_072
    private static let maximumAgrippaBytes = 262_144

    /// Internal, narrow seams: tests must inject BOTH key operations, never use Keychain.
    enum RootKeyCreationError: Error { case duplicateItem }
    enum StorageStep: CaseIterable {
        case beforeDirectoryCreate, beforeRead, beforeTemporaryCreate, beforeWrite
        case beforeFileSync, beforeRename, beforeDirectorySync
    }

    private struct Contents: Codable {
        var providers: [String: String] = [:]
        var agrippa: Data?
    }

    private struct StoredFile {
        let data: Data
        let metadata: stat
    }

    private let directory: URL
    private let rootKeyRead: (Bool) throws -> Data?
    private let rootKeyCreate: (Data) throws -> Void
    private let entropy: (Int) throws -> Data
    private let storageFailure: (StorageStep) throws -> Void
    private let lock = NSLock()
    private var cachedKey: SymmetricKey?
    private var currentSnapshot = [
        "status": "uninitialized",
        "message": "The credential vault has not been authorized."
    ]

    private convenience init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        self.init(
            directory: support.appendingPathComponent("Guardian/CredentialVault", isDirectory: true),
            rootKeyRead: Self.readKeychain,
            rootKeyCreate: Self.createKeychainKey
        )
    }

    init(
        directory: URL,
        rootKeyRead: @escaping (Bool) throws -> Data?,
        rootKeyCreate: @escaping (Data) throws -> Void,
        entropy: @escaping (Int) throws -> Data = CredentialVault.secureRandom,
        storageFailure: @escaping (StorageStep) throws -> Void = { _ in }
    ) {
        self.directory = directory
        self.rootKeyRead = rootKeyRead
        self.rootKeyCreate = rootKeyCreate
        self.entropy = entropy
        self.storageFailure = storageFailure
    }

    var snapshot: [String: String] {
        lock.lock()
        defer { lock.unlock() }
        return currentSnapshot
    }

    static func message(for error: Error) -> String {
        (error as? VaultError)?.message ?? "The credential vault operation failed."
    }

    /// Silently make an existing key usable before a credential-dependent action.
    /// Unlike authorize(), this never creates directories/keys and never permits UI.
    func prepare() throws {
        try perform {
            try withDirectory(create: false) { fd in
                let file = try fd.flatMap { try readFile($0) }
                let key: SymmetricKey
                if let cachedKey { key = cachedKey }
                else {
                    guard let raw = try readRoot(allowInteraction: false) else {
                        throw file == nil ? VaultError.uninitialized : .missingRootKey
                    }
                    key = try validatedKey(raw)
                }
                if let file { _ = try decrypt(file.data, key: key) }
                cachedKey = key
                setReady()
            }
        }
    }

    /// Call only in direct response to a user action. This is the ONLY interactive path.
    /// An existing ciphertext is never rekeyed, repaired, reset, or replaced here.
    func authorize() throws {
        try perform {
            try withDirectory(create: true) { fd in
                guard let fd else { throw VaultError.storageUnavailable }
                let file = try readFile(fd)
                var rawKey = try readRoot(allowInteraction: true)
                if rawKey == nil {
                    guard file == nil else { throw VaultError.missingRootKey }
                    let candidate = try randomBytes(32)
                    do {
                        try rootKeyCreate(candidate)
                        rawKey = candidate
                    } catch RootKeyCreationError.duplicateItem {
                        // Another authorized process won. Never update/delete its key.
                        rawKey = try readRoot(allowInteraction: true)
                        guard rawKey != nil else { throw VaultError.keychainUnavailable }
                    } catch let error as VaultError {
                        throw error
                    } catch {
                        throw VaultError.keychainUnavailable
                    }
                }
                let key = try validatedKey(rawKey)
                if let file { _ = try decrypt(file.data, key: key) }
                cachedKey = key
                setReady()
            }
        }
    }

    func readProvider(_ id: String) throws -> String? {
        try perform {
            try validateID(id)
            return try readContents()?.providers[id]
        }
    }

    func saveProvider(_ id: String, secret: String) throws {
        try perform {
            try validateID(id)
            guard secret.utf8.count <= Self.maximumSecretBytes else { throw VaultError.invalidInput }
            try update { $0.providers[id] = secret }
        }
    }

    /// Add all imported credentials in one authenticated atomic replacement.
    /// The caller allocates fresh IDs and commits metadata only after this returns.
    func insertProviders(_ imported: [String: String]) throws {
        guard !imported.isEmpty else { return }
        try perform {
            try update { contents in
                for (id, secret) in imported {
                    guard UUID(uuidString: id) != nil, contents.providers[id] == nil,
                          !secret.isEmpty else { throw VaultError.invalidInput }
                    contents.providers[id] = secret
                }
            }
        }
    }

    func rollbackProviders(_ imported: [String: String]) throws {
        guard !imported.isEmpty else { return }
        try perform {
            try update { contents in
                for (id, secret) in imported where contents.providers[id] == secret {
                    contents.providers[id] = nil
                }
            }
        }
    }

    func deleteProvider(_ id: String) throws {
        try perform {
            try validateID(id)
            // Deleting an absent vault is a keyless no-op, not first-use setup.
            guard try readContents() != nil else { return }
            try update { $0.providers.removeValue(forKey: id) }
        }
    }

    func readAgrippa() throws -> Data? {
        try perform { try readContents()?.agrippa }
    }

    func saveAgrippa(_ data: Data?) throws {
        try perform {
            guard (data?.count ?? 0) <= Self.maximumAgrippaBytes else { throw VaultError.invalidInput }
            if data == nil, try readContents() == nil { return }
            try update { $0.agrippa = data }
        }
    }

    // All state, including failure snapshots, is protected by this non-reentrant lock.
    // Directory flock additionally serializes cooperating instances/processes, without
    // adding a second on-disk file. The key and decoded contents are never stored on disk.
    private func perform<T>(_ body: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        do {
            return try body()
        } catch {
            let safe = error as? VaultError ?? .storageUnavailable
            let status: String
            switch safe {
            case .uninitialized: status = "uninitialized"
            case .authorizationRequired: status = "authorization_required"
            default: status = "error"
            }
            currentSnapshot = ["status": status, "message": safe.message]
            throw safe
        }
    }

    private func setReady() {
        currentSnapshot = ["status": "ready", "message": "The credential vault is ready."]
    }

    private func setAbsent() {
        if cachedKey != nil { setReady() }
        else {
            currentSnapshot = ["status": "uninitialized", "message": "The credential vault has not been authorized."]
        }
    }

    private func readContents() throws -> Contents? {
        try withDirectory(create: false) { fd in
            guard let fd, let file = try readFile(fd) else {
                // Absence must not query Keychain, prompt, or create anything.
                setAbsent()
                return nil
            }
            let key = try existingKey(fileExists: true)
            let contents = try decrypt(file.data, key: key)
            cachedKey = key
            setReady()
            return contents
        }
    }

    private func update(_ mutation: (inout Contents) throws -> Void) throws {
        try withDirectory(create: true) { fd in
            guard let fd else { throw VaultError.storageUnavailable }
            let file = try readFile(fd)
            let key = try existingKey(fileExists: file != nil)
            var contents = try file.map { try decrypt($0.data, key: key) } ?? Contents()
            try mutation(&contents)
            try validate(contents)
            let plaintext: Data
            do {
                let encoder = JSONEncoder()
                encoder.outputFormatting = [.sortedKeys]
                plaintext = try encoder.encode(contents)
            } catch { throw VaultError.invalidInput }
            guard plaintext.count <= Self.maximumPlaintextBytes else { throw VaultError.invalidInput }
            let nonce: AES.GCM.Nonce
            do { nonce = try AES.GCM.Nonce(data: randomBytes(12)) }
            catch let error as VaultError { throw error }
            catch { throw VaultError.cryptographyFailed }
            let envelope: Data
            do {
                let sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: Self.aad)
                guard let combined = sealed.combined else { throw VaultError.cryptographyFailed }
                envelope = Self.header + combined
            } catch { throw VaultError.cryptographyFailed }
            try replaceFile(fd, data: envelope, previous: file)
            cachedKey = key
            setReady()
        }
    }

    private func decrypt(_ envelope: Data, key: SymmetricKey) throws -> Contents {
        let plaintext: Data
        do {
            let sealed = try AES.GCM.SealedBox(combined: envelope.dropFirst(Self.header.count))
            plaintext = try AES.GCM.open(sealed, using: key, authenticating: Self.aad)
        } catch { throw VaultError.authenticationFailed }
        let contents: Contents
        do {
            contents = try JSONDecoder().decode(Contents.self, from: plaintext)
            try validate(contents)
        } catch { throw VaultError.invalidFormat }
        return contents
    }

    private func validateID(_ id: String) throws {
        guard !id.isEmpty, id.utf8.count <= 256, !id.utf8.contains(0) else { throw VaultError.invalidInput }
    }

    private func validate(_ contents: Contents) throws {
        guard contents.providers.count <= Self.maximumProviderCount,
              (contents.agrippa?.count ?? 0) <= Self.maximumAgrippaBytes else { throw VaultError.invalidInput }
        for (id, secret) in contents.providers {
            try validateID(id)
            guard secret.utf8.count <= Self.maximumSecretBytes else { throw VaultError.invalidInput }
        }
    }

    private func readRoot(allowInteraction: Bool) throws -> Data? {
        do { return try rootKeyRead(allowInteraction) }
        catch let error as VaultError { throw error }
        catch { throw VaultError.keychainUnavailable }
    }

    private func validatedKey(_ raw: Data?) throws -> SymmetricKey {
        guard let raw, raw.count == 32 else { throw VaultError.invalidRootKey }
        return SymmetricKey(data: raw)
    }

    private func existingKey(fileExists: Bool) throws -> SymmetricKey {
        if let cachedKey { return cachedKey }
        guard let raw = try readRoot(allowInteraction: false) else {
            throw fileExists ? VaultError.missingRootKey : .authorizationRequired
        }
        return try validatedKey(raw)
    }

    private func randomBytes(_ count: Int) throws -> Data {
        do {
            let bytes = try entropy(count)
            guard bytes.count == count else { throw VaultError.entropyUnavailable }
            return bytes
        } catch { throw VaultError.entropyUnavailable }
    }

    static func secureRandom(_ count: Int) throws -> Data {
        var bytes = Data(count: count)
        let status = bytes.withUnsafeMutableBytes { buffer in
            SecRandomCopyBytes(kSecRandomDefault, count, buffer.baseAddress!)
        }
        guard status == errSecSuccess else { throw VaultError.entropyUnavailable }
        return bytes
    }

    /// Exposed internally so status mapping can be tested without touching Keychain.
    static func keychainFailure(_ status: OSStatus) -> VaultError {
        switch status {
        case errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled:
            return .authorizationRequired
        default: return .keychainUnavailable
        }
    }

    /// Classic macOS Keychain ACL prompts are not governed solely by LAContext.
    /// Scope the legacy process UI policy to each root-key call, serialize it across
    /// vault instances, and restore it even when access is denied. This never grants
    /// access: an item needing UI fails closed on every ordinary/background path.
    struct KeychainInteractionBoundary: @unchecked Sendable {
        let get: () -> (OSStatus, Bool)
        let set: (Bool) -> OSStatus
    }
    private static let keychainInteractionLock = NSLock()
    private static let systemInteraction = KeychainInteractionBoundary(
        get: {
            var allowed: DarwinBoolean = false
            let status = SecKeychainGetUserInteractionAllowed(&allowed)
            return (status, allowed.boolValue)
        },
        set: { SecKeychainSetUserInteractionAllowed($0) }
    )
    static func withKeychainInteraction<T>(
        _ allowInteraction: Bool,
        boundary: KeychainInteractionBoundary? = nil,
        _ action: () throws -> T
    ) throws -> T {
        keychainInteractionLock.lock()
        defer { keychainInteractionLock.unlock() }
        let policy = boundary ?? systemInteraction
        let (status, previous) = policy.get()
        guard status == errSecSuccess else { throw VaultError.keychainUnavailable }
        guard policy.set(allowInteraction) == errSecSuccess else { throw VaultError.keychainUnavailable }
        let result: Result<T, Error>
        do { result = .success(try action()) } catch { result = .failure(error) }
        guard policy.set(previous) == errSecSuccess else { throw VaultError.keychainUnavailable }
        return try result.get()
    }

    private static func readKeychain(allowInteraction: Bool) throws -> Data? {
        try withKeychainInteraction(allowInteraction) {
            let context = LAContext()
            context.interactionNotAllowed = !allowInteraction
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: keychainService,
                kSecAttrAccount as String: keychainAccount,
                kSecReturnData as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
                kSecUseAuthenticationContext as String: context
            ]
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            if status == errSecItemNotFound { return nil }
            guard status == errSecSuccess else { throw keychainFailure(status) }
            guard let bytes = result as? Data else { throw VaultError.invalidRootKey }
            return bytes
        }
    }

    private static func createKeychainKey(_ bytes: Data) throws {
        // Only authorize() calls this; default application ACL, no access override.
        try withKeychainInteraction(true) {
            let attributes: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: keychainService,
                kSecAttrAccount as String: keychainAccount,
                kSecValueData as String: bytes
            ]
            let status = SecItemAdd(attributes as CFDictionary, nil)
            if status == errSecDuplicateItem { throw RootKeyCreationError.duplicateItem }
            guard status == errSecSuccess else { throw keychainFailure(status) }
        }
    }

    private func checkpoint(_ step: StorageStep) throws {
        do { try storageFailure(step) }
        catch { throw VaultError.storageUnavailable }
    }

    /// Walk every component via openat/O_NOFOLLOW, including ancestors. Never chmod
    /// an existing object. Shared root-owned sticky ancestors (e.g. /private/tmp) are
    /// allowed; the vault itself must always be owned by this user and exactly 0700.
    private func openDirectory(create: Bool) throws -> Int32? {
        let path = directory.path
        let components = path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard directory.isFileURL, path.hasPrefix("/"), !components.isEmpty,
              !path.utf8.contains(0), !components.contains("."), !components.contains("..") else {
            throw VaultError.unsafeStorage
        }
        var fd = Darwin.open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw VaultError.storageUnavailable }
        defer { Darwin.close(fd) }
        for (index, component) in components.enumerated() {
            var created = false
            var next = openat(fd, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            if next < 0, errno == ENOENT {
                if !create { return nil }
                try checkpoint(.beforeDirectoryCreate)
                if mkdirat(fd, component, 0o700) == 0 { created = true }
                else if errno != EEXIST { throw fileSystemError() }
                next = openat(fd, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            }
            guard next >= 0 else { throw fileSystemError() }
            do {
                if created, fchmod(next, 0o700) != 0 { throw VaultError.storageUnavailable }
                var metadata = stat()
                guard fstat(next, &metadata) == 0 else { throw VaultError.storageUnavailable }
                try Self.validateDirectoryMetadata(metadata, final: index == components.count - 1)
                // Persist newly linked directories as well as their eventual contents.
                if created, fsync(fd) != 0 { throw VaultError.storageUnavailable }
            } catch {
                Darwin.close(next)
                throw error
            }
            Darwin.close(fd)
            fd = next
        }
        let result = dup(fd)
        guard result >= 0 else { throw VaultError.storageUnavailable }
        guard fcntl(result, F_SETFD, FD_CLOEXEC) == 0 else {
            Darwin.close(result)
            throw VaultError.storageUnavailable
        }
        return result
    }

    private func withDirectory<T>(create: Bool, _ body: (Int32?) throws -> T) throws -> T {
        guard let fd = try openDirectory(create: create) else { return try body(nil) }
        defer { Darwin.close(fd) }
        while flock(fd, LOCK_EX) != 0 {
            if errno != EINTR { throw VaultError.storageUnavailable }
        }
        defer { _ = flock(fd, LOCK_UN) }
        try checkDirectory(fd)
        return try body(fd)
    }

    // Internal pure validators also allow synthetic foreign-owner tests without chown.
    static func validateDirectoryMetadata(_ metadata: stat, final: Bool) throws {
        guard metadata.st_mode & S_IFMT == S_IFDIR, metadata.st_nlink > 0 else { throw VaultError.unsafeStorage }
        if final {
            guard metadata.st_uid == geteuid(), metadata.st_mode & 0o7777 == 0o700 else {
                throw VaultError.unsafeStorage
            }
        } else {
            let stickyRoot = metadata.st_uid == 0 && metadata.st_mode & S_ISVTX != 0
            guard metadata.st_uid == 0 || metadata.st_uid == geteuid(),
                  metadata.st_mode & 0o022 == 0 || stickyRoot else { throw VaultError.unsafeStorage }
        }
    }

    private func checkDirectory(_ fd: Int32) throws {
        var metadata = stat()
        guard fstat(fd, &metadata) == 0 else { throw VaultError.storageUnavailable }
        try Self.validateDirectoryMetadata(metadata, final: true)
    }

    static func validateFileMetadata(_ metadata: stat) throws {
        guard metadata.st_mode & S_IFMT == S_IFREG, metadata.st_uid == geteuid(),
              metadata.st_mode & 0o7777 == 0o600, metadata.st_nlink == 1 else { throw VaultError.unsafeStorage }
        guard metadata.st_size >= Self.header.count + 28,
              metadata.st_size <= Self.maximumEnvelopeBytes else { throw VaultError.invalidFormat }
    }

    private func sameFile(_ a: stat, _ b: stat) -> Bool {
        a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_size == b.st_size
            && a.st_mode == b.st_mode && a.st_uid == b.st_uid && a.st_nlink == b.st_nlink
            && a.st_mtimespec.tv_sec == b.st_mtimespec.tv_sec && a.st_mtimespec.tv_nsec == b.st_mtimespec.tv_nsec
            && a.st_ctimespec.tv_sec == b.st_ctimespec.tv_sec && a.st_ctimespec.tv_nsec == b.st_ctimespec.tv_nsec
    }

    private func readFile(_ directoryFD: Int32) throws -> StoredFile? {
        try checkpoint(.beforeRead)
        try checkDirectory(directoryFD)
        var initial = stat()
        if fstatat(directoryFD, Self.fileName, &initial, AT_SYMLINK_NOFOLLOW) != 0 {
            if errno == ENOENT { return nil }
            throw fileSystemError()
        }
        try Self.validateFileMetadata(initial)
        let fd = openat(directoryFD, Self.fileName, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw fileSystemError() }
        defer { Darwin.close(fd) }
        var opened = stat()
        guard fstat(fd, &opened) == 0 else { throw VaultError.storageUnavailable }
        guard sameFile(initial, opened) else { throw VaultError.storageChanged }
        var data = Data(count: Int(opened.st_size))
        try data.withUnsafeMutableBytes { buffer in
            var offset = 0
            while offset < buffer.count {
                let count = Darwin.read(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { throw VaultError.storageUnavailable }
                offset += count
            }
        }
        var after = stat()
        guard fstat(fd, &after) == 0 else { throw VaultError.storageUnavailable }
        try Self.validateFileMetadata(after)
        guard sameFile(opened, after) else { throw VaultError.storageChanged }
        guard data.prefix(Self.header.count) == Self.header else { throw VaultError.invalidFormat }
        return StoredFile(data: data, metadata: after)
    }

    private func replaceFile(_ directoryFD: Int32, data: Data, previous: StoredFile?) throws {
        try checkpoint(.beforeTemporaryCreate)
        let suffix = try randomBytes(16).map { String(format: "%02x", $0) }.joined()
        let temporary = ".credentials-\(suffix).tmp"
        let fd = openat(directoryFD, temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw fileSystemError() }
        var renamed = false
        defer {
            Darwin.close(fd)
            if !renamed { _ = unlinkat(directoryFD, temporary, 0) }
        }
        guard fchmod(fd, 0o600) == 0 else { throw VaultError.storageUnavailable }
        try checkpoint(.beforeWrite)
        try data.withUnsafeBytes { buffer in
            var offset = 0
            while offset < buffer.count {
                let count = Darwin.write(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
                if count < 0, errno == EINTR { continue }
                guard count > 0 else { throw VaultError.storageUnavailable }
                offset += count
            }
        }
        try checkpoint(.beforeFileSync)
        guard fsync(fd) == 0 else { throw VaultError.storageUnavailable }
        try checkpoint(.beforeRename)
        try checkDirectory(directoryFD)
        // A non-cooperating writer must not cause a known changed/unsafe file to be
        // silently overwritten. New files also use RENAME_EXCL to close the absence race.
        let current = try readFile(directoryFD)
        switch (previous, current) {
        case (nil, nil): break
        case let (old?, new?) where sameFile(old.metadata, new.metadata) && old.data == new.data: break
        default: throw VaultError.storageChanged
        }
        var temporaryMetadata = stat()
        var openedMetadata = stat()
        guard fstat(fd, &openedMetadata) == 0,
              fstatat(directoryFD, temporary, &temporaryMetadata, AT_SYMLINK_NOFOLLOW) == 0 else {
            throw VaultError.storageUnavailable
        }
        try Self.validateFileMetadata(temporaryMetadata)
        guard sameFile(temporaryMetadata, openedMetadata), temporaryMetadata.st_size == data.count else {
            throw VaultError.storageChanged
        }
        let result: Int32
        if previous == nil {
            result = renameatx_np(directoryFD, temporary, directoryFD, Self.fileName, UInt32(RENAME_EXCL))
        } else {
            result = renameat(directoryFD, temporary, directoryFD, Self.fileName)
        }
        guard result == 0 else { throw fileSystemError() }
        renamed = true
        // Failure from here means durability is uncertain, not that the atomic rename
        // was undone. The new file is still a complete authenticated ciphertext.
        try checkpoint(.beforeDirectorySync)
        guard fsync(directoryFD) == 0 else { throw VaultError.storageUnavailable }
    }

    private func fileSystemError() -> VaultError {
        switch errno {
        case ELOOP, ENOTDIR: return .unsafeStorage
        case EEXIST: return .storageChanged
        default: return .storageUnavailable
        }
    }
}
