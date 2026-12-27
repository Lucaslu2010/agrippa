import CryptoKit
import Foundation

/// Shared wire contract for the native host and phone/tablet reader.
/// Only the envelope travels through the account directory.
struct CompanionEnvelope: Codable {
    let device_id: String
    let request_id: String
    let payload: String
}

struct CompanionRequest: Codable {
    let action: String
    var issued: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    var session: String?
    var revision: String?
    var before: String?
    var offset: Int?
    var text: String?
    var messageID: String?
    var requestID: String?
    var answers: [String:String]?
    var operationID: String?
    var expectedRevision: String?
    var changes: [String:String]?
    var noticeID: String?
    var issueID: String?
}

struct CompanionThread: Codable, Equatable, Identifiable {
    let id: String
    let title: String
    let chat: Bool
    let busy: Bool
    let revision: String
    var waiting: Bool?
    var turnID: String?
    var noticeID: String?
}

struct CompanionQuestion: Codable, Equatable {
    let qid: String
    let question: String
    let choices: [String]
    let multi_select: Bool
}

struct CompanionInteraction: Codable, Equatable, Identifiable {
    let kind: String
    let id: String
    var task: String?
    var command: String?
    var reason: String?
    var questions: [CompanionQuestion]?
    var answers: [String:String]?
}

struct CompanionLine: Codable, Identifiable, Equatable {
    let id: String
    let role: String
    var text: String
    let state: String
    var timestampMs: Int64? = nil
}

struct CompanionSettings: Codable, Equatable {
    let revision: String
    let values: [String:String]
    let models: [String:String]
    let editable: [String]
    var efforts: [String]?
}

struct CompanionReply: Codable {
    var error: String?
    var threads: [CompanionThread]?
    var more: Bool?
    var thread: CompanionThread?
    var agentEnabled: Bool?
    var interaction: CompanionInteraction?
    var messages: [CompanionLine]?
    var before: String?
    var settings: CompanionSettings?
    var capabilities: [String]?
}

private enum CompanionWire {
    static let version = "agrippa-companion-v3"
    enum Failure: Error { case invalidFrame }

    static func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    static func decode(_ value: String) throws -> Data {
        guard value.utf8.count <= 61_440 else { throw Failure.invalidFrame }
        var base64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.utf8.count % 4) % 4)
        guard let data = Data(base64Encoded: base64), encode(data) == value else { throw Failure.invalidFrame }
        return data
    }

    static func publicKey(_ raw: Data) throws -> P256.KeyAgreement.PublicKey {
        guard raw.count == 65, raw.first == 4 else { throw Failure.invalidFrame }
        return try P256.KeyAgreement.PublicKey(x963Representation: raw)
    }
}

struct CompanionPeer {
    let deviceID: String
    private let host: P256.KeyAgreement.PublicKey

    init(deviceID: String, publicKey: String) throws {
        guard publicKey.utf8.count == 87 else { throw CompanionWire.Failure.invalidFrame }
        host = try CompanionWire.publicKey(CompanionWire.decode(publicKey))
        self.deviceID = deviceID
    }

    func send(_ request: CompanionRequest) throws -> (envelope: CompanionEnvelope, exchange: CompanionExchange) {
        let client = P256.KeyAgreement.PrivateKey()
        let id = UUID().uuidString.lowercased()
        let exchange = try CompanionExchange(secret: client.sharedSecretFromKeyAgreement(with: host),
            host: host, client: client.publicKey, deviceID: deviceID, id: id)
        let bytes = try exchange.seal(request, reply: false)
        let payload = CompanionWire.encode(client.publicKey.x963Representation + bytes)
        return (CompanionEnvelope(device_id: deviceID, request_id: id, payload: payload), exchange)
    }
}

struct CompanionHostKey {
    let deviceID: String
    private let key = P256.KeyAgreement.PrivateKey()
    var publicKey: String { CompanionWire.encode(key.publicKey.x963Representation) }

    init(deviceID: String) { self.deviceID = deviceID }

    func receive(_ payload: String, id: String) throws -> (request: CompanionRequest, exchange: CompanionExchange) {
        guard UUID(uuidString: id) != nil else { throw CompanionWire.Failure.invalidFrame }
        let bytes = try CompanionWire.decode(payload)
        guard bytes.count >= 65 + 28, bytes.count <= 65 + 28 + 45_980 else { throw CompanionWire.Failure.invalidFrame }
        let client = try CompanionWire.publicKey(bytes.prefix(65))
        let exchange = try CompanionExchange(secret: key.sharedSecretFromKeyAgreement(with: client),
            host: key.publicKey, client: client, deviceID: deviceID, id: id)
        let request = try exchange.open(CompanionRequest.self, data: Data(bytes.dropFirst(65)), reply: false)
        return (request, exchange)
    }
}

struct CompanionExchange {
    private let key: SymmetricKey
    private let deviceID: String
    private let id: String

    fileprivate init(secret: SharedSecret, host: P256.KeyAgreement.PublicKey,
                     client: P256.KeyAgreement.PublicKey, deviceID: String, id: String) {
        key = secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(CompanionWire.version.utf8),
            sharedInfo: host.x963Representation + client.x963Representation, outputByteCount: 32)
        self.deviceID = deviceID
        self.id = id
    }

    private func binding(reply: Bool) -> Data {
        Data([CompanionWire.version, reply ? "reply" : "request", deviceID, id].joined(separator: "\n").utf8)
    }

    fileprivate func seal<T: Encodable>(_ object: T, reply: Bool) throws -> Data {
        let bytes = try JSONEncoder().encode(object)
        guard bytes.count <= (reply ? 46_000 : 45_980),
              let combined = try AES.GCM.seal(bytes, using: key, authenticating: binding(reply: reply)).combined
        else { throw CompanionWire.Failure.invalidFrame }
        return combined
    }

    fileprivate func open<T: Decodable>(_ type: T.Type, data: Data, reply: Bool) throws -> T {
        guard data.count <= (reply ? 46_000 : 45_980) + 28 else { throw CompanionWire.Failure.invalidFrame }
        let box = try AES.GCM.SealedBox(combined: data)
        let bytes = try AES.GCM.open(box, using: key, authenticating: binding(reply: reply))
        return try JSONDecoder().decode(type, from: bytes)
    }

    func sealReply(_ reply: CompanionReply) throws -> String { try CompanionWire.encode(seal(reply, reply: true)) }
    func openReply(_ payload: String) throws -> CompanionReply {
        try open(CompanionReply.self, data: CompanionWire.decode(payload), reply: true)
    }
}
