import Foundation
import Security

enum AgrippaSite {
    static let root = URL(string: "https://agrippa.wh1spered.com")!
    static let register = URL(string: "#register", relativeTo: root)!.absoluteURL
}

struct MobileAccount: Codable, Equatable {
    let id: String
    let username: String
}
struct MobileDevice: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let online: Bool
    let chat_available: Bool
    let chat_public_key: String?

    var peer: CompanionPeer? {
        guard online, chat_available, let chat_public_key else { return nil }
        return try? CompanionPeer(deviceID: id, publicKey: chat_public_key)
    }
}
struct MobileSession: Codable {
    let account: MobileAccount
    let token: String
}
struct ServiceIssue: Decodable, Error, Equatable {
    let error: String
    init(_ code: String) { error = code }
}

protocol SessionStorage {
    func read() throws -> String?
    func save(_ token: String) throws
    func clear() throws
}

struct LocalSession: SessionStorage {
    private let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.wh1spered.agrippa.mobile.session",
        kSecAttrAccount as String: "primary",
        kSecAttrSynchronizable as String: false
    ]
    func read() throws -> String? {
        var search = query
        search[kSecReturnData as String] = true
        search[kSecMatchLimit as String] = kSecMatchLimitOne
        var object: CFTypeRef?
        let status = SecItemCopyMatching(search as CFDictionary, &object)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = object as? Data,
              let value = String(data: data, encoding: .utf8), !value.isEmpty else { throw ServiceIssue("store") }
        return value
    }
    func save(_ token: String) throws {
        let attrs: [String: Any] = [
            kSecValueData as String: Data(token.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        let status = SecItemUpdate(query as CFDictionary, attrs as CFDictionary)
        if status == errSecSuccess { return }
        guard status == errSecItemNotFound,
              SecItemAdd(query.merging(attrs) { _, v in v } as CFDictionary, nil) == errSecSuccess
        else { throw ServiceIssue("store") }
    }
    func clear() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw ServiceIssue("store") }
    }
}

protocol MobileTransport {
    func login(username: String, password: String) async throws -> MobileSession
    func account(_ token: String) async throws -> MobileAccount
    func logout(_ token: String) async throws
    func devices(_ token: String) async throws -> [MobileDevice]
    func relay(_ envelope: CompanionEnvelope, token: String) async throws -> String
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class AccountClient: MobileTransport {
    private let http: URLSession
    private let root: URL

    init() {
        root = AgrippaSite.root
        http = Self.makeSession()
    }

    #if DEBUG
    // Used only by the integration test harness with its loopback listener.
    init(loopback: URL) {
        precondition(loopback.host == "127.0.0.1" && loopback.scheme == "http")
        root = loopback
        http = Self.makeSession()
    }
    #endif

    private static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.urlCredentialStorage = nil
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 20
        config.timeoutIntervalForResource = 28
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }
    deinit { http.invalidateAndCancel() }

    private func request(_ path: String, token: String? = nil, body: Data? = nil) async throws -> Data {
        var request = URLRequest(url: root.appending(path: "v1/" + path))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await http.data(for: request)
        guard let result = response as? HTTPURLResponse, data.count <= 256 * 1024 else {
            throw ServiceIssue("invalid_response")
        }
        switch result.statusCode {
        case 200, 204: return data
        case 401: throw ServiceIssue(token == nil ? "credentials" : "expired")
        case 429: throw ServiceIssue("rate_limited")
        default: throw (try? JSONDecoder().decode(ServiceIssue.self, from: data)) ?? ServiceIssue("network")
        }
    }
    func login(username: String, password: String) async throws -> MobileSession {
        let data = try JSONEncoder().encode(["username": username, "password": password])
        let login = try await request("auth/login", body: data)
        let session = try JSONDecoder().decode(MobileSession.self, from: login)
        guard !session.token.isEmpty else { throw ServiceIssue("invalid_response") }
        return session
    }
    func account(_ token: String) async throws -> MobileAccount {
        try JSONDecoder().decode(MobileAccount.self, from: await request("me", token: token))
    }
    func logout(_ token: String) async throws {
        _ = try await request("auth/logout", token: token, body: Data("{}".utf8))
    }
    func devices(_ token: String) async throws -> [MobileDevice] {
        struct Listing: Decodable { let devices: [MobileDevice] }
        return try JSONDecoder().decode(Listing.self, from: await request("devices", token: token)).devices
    }
    func relay(_ envelope: CompanionEnvelope, token: String) async throws -> String {
        struct Response: Decodable { let payload: String }
        let data = try await request("companion", token: token, body: JSONEncoder().encode(envelope))
        return try JSONDecoder().decode(Response.self, from: data).payload
    }
}
