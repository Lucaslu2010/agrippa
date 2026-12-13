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
}

struct CompanionThread: Codable, Equatable, Identifiable {
    let id: String
    let title: String
    let chat: Bool
    let busy: Bool
    let revision: String
}

struct CompanionLine: Codable, Identifiable, Equatable {
    let id: String
    let role: String
    var text: String
    let state: String
}

struct CompanionReply: Codable {
    var error: String?
    var threads: [CompanionThread]?
    var more: Bool?
    var thread: CompanionThread?
    var messages: [CompanionLine]?
    var before: String?
}

struct CompanionCipher {
    enum Failure: Error { case invalidKey, invalidFrame }
    private let key: SymmetricKey
    let deviceID: String

    init(deviceID: String) {
        self.deviceID = deviceID
        key = SymmetricKey(size: .bits256)
    }

    init(deviceID: String, code: String) throws {
        let hex = code.filter { !$0.isWhitespace && $0 != "-" }
        guard hex.utf8.count == 64, hex.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { throw Failure.invalidKey }
        let bytes = Array(hex.utf8)
        let data = try stride(from: 0, to: bytes.count, by: 2).map { index -> UInt8 in
            guard let byte = UInt8(String(decoding: bytes[index..<(index + 2)], as: UTF8.self), radix: 16) else {
                throw Failure.invalidKey
            }
            return byte
        }
        key = SymmetricKey(data: Data(data))
        self.deviceID = deviceID
    }

    var pairingCode: String {
        key.withUnsafeBytes { bytes in
            stride(from: 0, to: bytes.count, by: 2).map {
                String(format: "%02X%02X", bytes[$0], bytes[$0 + 1])
            }.joined(separator: "-")
        }
    }

    private func binding(_ id: String, _ reply: Bool) -> Data {
        Data("agrippa-companion-v2\n\(reply ? "reply" : "request")\n\(deviceID)\n\(id)".utf8)
    }

    func seal<T: Encodable>(_ object: T, id: String, reply: Bool) throws -> String {
        let bytes = try JSONEncoder().encode(object)
        guard bytes.count <= 46_000, UUID(uuidString: id) != nil else { throw Failure.invalidFrame }
        let sealed = try AES.GCM.seal(bytes, using: key, authenticating: binding(id, reply))
        guard let combined = sealed.combined else { throw Failure.invalidFrame }
        return combined.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    func open<T: Decodable>(_ type: T.Type, from payload: String, id: String, reply: Bool) throws -> T {
        guard payload.utf8.count <= 61_440, UUID(uuidString: id) != nil else { throw Failure.invalidFrame }
        var encoded = payload.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        encoded += String(repeating: "=", count: (4 - encoded.utf8.count % 4) % 4)
        guard let data = Data(base64Encoded: encoded) else { throw Failure.invalidFrame }
        let sealed = try AES.GCM.SealedBox(combined: data)
        let bytes = try AES.GCM.open(sealed, using: key, authenticating: binding(id, reply))
        return try JSONDecoder().decode(type, from: bytes)
    }

    func envelope(_ request: CompanionRequest) throws -> CompanionEnvelope {
        let id = UUID().uuidString.lowercased()
        return CompanionEnvelope(device_id: deviceID, request_id: id, payload: try seal(request, id: id, reply: false))
    }
}
