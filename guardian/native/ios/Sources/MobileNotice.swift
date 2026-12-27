import Foundation

enum NoticeAction: String, Encodable {
    case snooze, ignore
}

struct MobileNotice: Decodable, Identifiable, Equatable {
    let notice_id: String
    let issue_id: String
    let origin_device_id: String
    let origin_name: String
    let device_code: String
    let executor_device_id: String
    let logical_session_id: String?
    let epoch: Int64
    let status: String
    let seq: Int64
    let created_at_ms: Int64
    let updated_at_ms: Int64
    var read_at_ms: Int64
    let online: Bool
    var snoozed_until_ms: Int64?
    var ignored: Bool?
    var supportsActions: Bool { ignored != nil || snoozed_until_ms != nil }
    var id: String { notice_id }
    var unread: Bool { read_at_ms == 0 }

    static func validID(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.count <= 128 && value.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }
    }

    var stateLabel: String {
        switch status {
        case "open": return words("发现问题", "Issue found")
        case "running": return words("正在修复", "Fixing")
        case "verifying": return words("正在验证", "Verifying")
        case "blocked": return words("需要关注", "Needs attention")
        case "resolved": return words("已解决", "Resolved")
        default: return words("状态已更新", "Status updated")
        }
    }
}

struct NoticePage: Decodable {
    let notices: [MobileNotice]
    let cursor: Int64
    let more: Bool
}

struct PushPreferences: Codable, Equatable {
    var enabled = false
    var muted: Set<String> = []
    var aliases: [String:String] = [:]
    var criticalOnly = false
    var quietHours = false
    var quietStart = 22 * 60
    var quietEnd = 8 * 60
}

struct PushRegistration: Encodable {
    let token: String
    let environment: String
    let muted_device_ids: [String]
    let quiet_start: Int?
    let quiet_end: Int?
    let timezone: String
    let critical_only: Bool
    let aliases: [String:String]

    init(token: String, environment: String, preferences: PushPreferences) {
        self.token = token
        self.environment = environment
        muted_device_ids = preferences.muted.sorted()
        quiet_start = preferences.quietHours ? preferences.quietStart : nil
        quiet_end = preferences.quietHours ? preferences.quietEnd : nil
        timezone = TimeZone.current.identifier
        critical_only = preferences.criticalOnly
        aliases = preferences.aliases
    }
}
