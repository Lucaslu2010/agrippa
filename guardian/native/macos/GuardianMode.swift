import Foundation

/// Desired transport policy, not a claim about connectivity or model providers.
enum GuardianMode: String, Codable {
    case localOnly, connected
}

enum ModelEffort: String {
    case none, minimal, low, medium, high, xhigh, max

    /// Keep fallback choices in step with GuardianUI/effort.js when the
    /// provider omits its catalog. An explicit catalog always takes priority.
    static func fallback(adapter: String, model: String) -> Set<ModelEffort> {
        let name = (model.components(separatedBy: "/").last ?? model).lowercased()
        func matches(_ pattern: String) -> Bool {
            name.range(of: pattern, options: .regularExpression) != nil
        }
        let basic: Set<ModelEffort> = [.low, .medium, .high]
        if adapter == "anthropic" {
            if name.contains("haiku") { return [] }
            if matches(#"^claude-(opus|sonnet)-4[.-]6\b"#) { return basic.union([.max]) }
            if matches(#"^claude-(?:opus|sonnet)-(?:4[.-][7-9]|[5-9])|^claude-fable"#) {
                return basic.union([.xhigh, .max])
            }
            return basic.union([.xhigh])
        }
        if matches(#"^(?:gpt-4(?:o|\b)|gpt-3[.]5|text-embedding-|whisper-|dall-e-)"#) { return [] }
        if matches(#"^(?:gpt-5\.6|gpt-6-astra|gpt-daybreak-blue-latest)\b"#) { return basic.union([.xhigh, .max]) }
        if adapter == "openai_codex" || matches(#"^gpt-[56]"#) { return basic.union([.xhigh]) }
        return basic
    }

    static func ordered(_ values: [String]) -> [String] {
        var seen = Set<String>()
        return values.filter { ModelEffort(rawValue: $0) != nil && seen.insert($0).inserted }
    }
}

struct AppPreferences: Codable {
    var appearance = "system"
    var language = "System"
    var density = "comfortable"
    var reducedMotion = false
    var notifications = true
    var autoMode = false
    // Keep the two choices independent. Older stores keep their ranked routes.
    var singleModelMode = false
    var singleModel: String?
    var modelEfforts: [String: String] = [:]
    var usesChinese: Bool {
        language == "Chinese" || (language == "System" && Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true)
    }
    var approvalReviewerHierarchy: [String] = []
    var commandReviewerModel: String?
    var companionDisabledAccounts: Set<String> = []
    var agentSharingAccounts: Set<String> = []
    var connectionMode: GuardianMode = .localOnly

    private enum CodingKeys: String, CodingKey {
        case appearance, language, density, reducedMotion, notifications, autoMode
        case approvalReviewerHierarchy, commandReviewerModel, connectionMode, singleModelMode, singleModel, modelEfforts, companionDisabledAccounts, agentSharingAccounts
    }
    init() {}
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        appearance = try values.decodeIfPresent(String.self, forKey: .appearance) ?? appearance
        language = try values.decodeIfPresent(String.self, forKey: .language) ?? language
        density = try values.decodeIfPresent(String.self, forKey: .density) ?? density
        reducedMotion = try values.decodeIfPresent(Bool.self, forKey: .reducedMotion) ?? reducedMotion
        notifications = try values.decodeIfPresent(Bool.self, forKey: .notifications) ?? notifications
        autoMode = try values.decodeIfPresent(Bool.self, forKey: .autoMode) ?? autoMode
        singleModelMode = try values.decodeIfPresent(Bool.self, forKey: .singleModelMode) ?? false
        singleModel = try values.decodeIfPresent(String.self, forKey: .singleModel)
        modelEfforts = (try? values.decode([String: String].self, forKey: .modelEfforts)) ?? [:]
        approvalReviewerHierarchy = try values.decodeIfPresent([String].self, forKey: .approvalReviewerHierarchy) ?? []
        commandReviewerModel = try values.decodeIfPresent(String.self, forKey: .commandReviewerModel)
        // Old, unknown, and malformed mode values must not discard the enclosing store.
        agentSharingAccounts = try values.decodeIfPresent(Set<String>.self, forKey: .agentSharingAccounts) ?? []
        companionDisabledAccounts = try values.decodeIfPresent(Set<String>.self, forKey: .companionDisabledAccounts) ?? []
        let raw = try? values.decode(String.self, forKey: .connectionMode)
        connectionMode = raw.flatMap(GuardianMode.init(rawValue:)) ?? .localOnly
    }
}

/// Main-queue operation ledger. Tokens finish only their own operation; periodic
/// read-only refreshes use generation fences instead of making the UI forever busy.
final class GuardianModePolicy {
    private(set) var generation: UInt64 = 0
    private(set) var transition: UUID?
    private var operations: [UUID: String] = [:]
    private var turnBlockers = Set<UUID>()
    var blocksNewTurns: Bool { transition != nil || !turnBlockers.isEmpty }
    var busyReason: String? {
        if transition != nil { return "Connection change in progress. Wait for it to finish." }
        return operations.values.sorted().first
    }
    func begin(_ reason: String, blocksTurns: Bool = false) -> UUID? {
        guard transition == nil else { return nil }
        let token = UUID(); operations[token] = reason
        if blocksTurns { turnBlockers.insert(token) }
        return token
    }
    func finish(_ token: UUID) { operations.removeValue(forKey: token); turnBlockers.remove(token) }
    func reserveTransition() -> UUID? {
        guard transition == nil, operations.isEmpty else { return nil }
        let token = UUID(); transition = token; return token
    }
    func finishTransition(_ token: UUID) {
        if transition == token { transition = nil }
    }
    func invalidate() { generation &+= 1 }
    func isCurrent(_ value: UInt64) -> Bool { generation == value }
}

/// Cross-queue callback fence. Never synchronously waits on main or the gateway.
/// The monotonically increasing epoch also rejects A → B → A callbacks.
final class GuardianCallbackFence {
    private let lock = NSLock()
    private var value: UInt64 = 0
    var current: UInt64 { lock.lock(); defer { lock.unlock() }; return value }
    func advance() { lock.lock(); value &+= 1; lock.unlock() }
    func accepts(_ epoch: UInt64) -> Bool { current == epoch }
}
