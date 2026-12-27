import Foundation

struct SideTask: Codable, Identifiable {
    var id: String
    var sessionID: String
    var title: String
    var state: String
    var transcript: [ChatMessage]
}

struct ProviderConfig: Codable, Identifiable {
    var id: String
    var kind: String
    var adapter: String
    var title: String
    var endpoint: String
    var paused: Bool
    var models: [String]
    var lastRefresh: String
    var authCode: String?
    var authURL: String?
    // Nonsecret routing metadata; legacy stores omit it.
    var hasCredential: Bool? = nil
    var reasoningLevels: [String: [String]]? = nil

    // Older Macs saved Ollama's server root. All current desktops can use
    // the same OpenAI-compatible route that runs this account locally.
    var chatEndpoint: String {
        guard adapter == "ollama" else { return endpoint }
        var base = endpoint
        while base.hasSuffix("/") { base.removeLast() }
        return base.hasSuffix("/v1") ? base : base + "/v1"
    }
    var chatAdapter: String { adapter == "ollama" ? "openai_compatible" : adapter }

    func supportsEffort(_ effort: String, for model: String) -> Bool {
        guard let value = ModelEffort(rawValue: effort) else { return false }
        if let levels = reasoningLevels?[model] { return levels.contains(effort) }
        return ModelEffort.fallback(adapter: adapter, model: model).contains(value)
    }
}

extension ProviderConfig {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        kind = try values.decode(String.self, forKey: .kind)
        adapter = try values.decode(String.self, forKey: .adapter)
        title = try values.decode(String.self, forKey: .title)
        endpoint = try values.decode(String.self, forKey: .endpoint)
        paused = try values.decode(Bool.self, forKey: .paused)
        models = try values.decode([String].self, forKey: .models)
        lastRefresh = try values.decode(String.self, forKey: .lastRefresh)
        authCode = try values.decodeIfPresent(String.self, forKey: .authCode)
        authURL = try values.decodeIfPresent(String.self, forKey: .authURL)
        hasCredential = try values.decodeIfPresent(Bool.self, forKey: .hasCredential)
        if let levels = try? values.decode([String: [String]].self, forKey: .reasoningLevels) {
            let names = Set(models)
            let available = levels.filter { names.contains($0.key) }.mapValues(ModelEffort.ordered)
            if !available.isEmpty { reasoningLevels = available }
        }
    }
}

/// This value never enters DesktopStore, renderer state, logs or an action
/// payload. The device helper independently validates the typed wire schema.
enum ModelSyncPackage {
    enum Issue: String, Error {
        case invalid = "model_invalid", changed = "model_changed", large = "model_large"
        case endpoint = "model_endpoint", vault = "model_vault"
    }
    struct Plan {
        var providers = [ProviderConfig]()
        var secrets = [String: String]()
        var skipped = 0
    }
    private static let tokenKeys: Set<String> = [
        "access_token", "refresh_token", "id_token", "expires_in", "expires_at", "token_type", "scope", "last_refresh"
    ]

    private static func oauth(_ secret: String?) throws -> [String: Any] {
        guard let secret, let object = try? JSONSerialization.jsonObject(with: Data(secret.utf8)) as? [String: Any],
              let access = object["access_token"] as? String, !access.isEmpty,
              let refresh = object["refresh_token"] as? String, !refresh.isEmpty else { throw Issue.vault }
        return object.filter { tokenKeys.contains($0.key) && ($0.value is String || $0.value is NSNumber) }
    }

    static func export(_ sources: [ProviderConfig], ids: [String], read: (String) throws -> String?) throws -> [String: Any] {
        guard !ids.isEmpty, ids.count <= 128, Set(ids).count == ids.count else { throw Issue.invalid }
        var items = [[String: Any]]()
        for id in ids {
            guard let p = sources.first(where: { $0.id == id }), p.authCode == nil else { throw Issue.changed }
            var item: [String: Any] = ["title": p.title, "adapter": p.chatAdapter, "endpoint": p.chatEndpoint,
                                       "models": p.models, "paused": p.paused]
            if let levels = p.reasoningLevels { item["reasoningLevels"] = levels }
            let secret = try read(p.id)
            if p.adapter == "openai_codex" { item["tokens"] = try oauth(secret) }
            else if let secret, !secret.isEmpty { item["apiKey"] = secret }
            else if p.hasCredential == true { throw Issue.vault }
            items.append(item)
        }
        let package: [String: Any] = ["version": 1, "providers": items]
        guard try JSONSerialization.data(withJSONObject: package, options: [.withoutEscapingSlashes]).count <= 1_048_576 else { throw Issue.large }
        return package
    }

    private static func normalized(_ endpoint: String) -> String {
        var url = endpoint
        while url.hasSuffix("/") { url.removeLast() }
        return url
    }

    static func plan(_ package: [String: Any], existing: [ProviderConfig], read: (String) throws -> String?) throws -> Plan {
        guard package["version"] as? Int == 1, let items = package["providers"] as? [[String: Any]],
              (1...128).contains(items.count) else { throw Issue.invalid }
        var result = Plan()
        var names = Set(existing.map(\.title))
        var saved = [String: String]()
        var loaded = Set<String>()
        for item in items {
            guard let adapter = item["adapter"] as? String, ["openai_compatible", "anthropic", "openai_codex"].contains(adapter),
                  let title = item["title"] as? String, !title.isEmpty, title.utf16.count <= 160,
                  let url = item["endpoint"] as? String, let parts = URLComponents(string: url),
                  let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
                  parts.scheme == "https" || (parts.scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)),
                  let paused = item["paused"] as? Bool, let models = item["models"] as? [String],
                  models.count <= 12_000, models.allSatisfy({ !$0.isEmpty && $0.utf16.count <= 512 }) else { throw Issue.invalid }
            let subscription = adapter == "openai_codex"
            let endpoint = normalized(url)
            var secret: String?
            var tokens: [String: Any]?
            if subscription {
                guard endpoint == "https://chatgpt.com/backend-api/codex", item["apiKey"] == nil,
                      let value = item["tokens"] as? [String: Any] else { throw Issue.endpoint }
                let filtered = try oauth(String(decoding: JSONSerialization.data(withJSONObject: value), as: UTF8.self))
                tokens = filtered
                secret = String(decoding: try JSONSerialization.data(withJSONObject: filtered, options: [.withoutEscapingSlashes]), as: UTF8.self)
            } else {
                guard item["tokens"] == nil else { throw Issue.invalid }
                secret = item["apiKey"] as? String
            }
            var duplicate = false
            for prior in existing + result.providers where prior.chatAdapter == adapter && normalized(prior.chatEndpoint) == endpoint {
                if loaded.insert(prior.id).inserted {
                    if let value = result.secrets[prior.id] { saved[prior.id] = value }
                    else { saved[prior.id] = try read(prior.id) }
                }
                if subscription, let old = try? oauth(saved[prior.id]) {
                    duplicate = old["access_token"] as? String == tokens?["access_token"] as? String ||
                                old["refresh_token"] as? String == tokens?["refresh_token"] as? String
                } else if !subscription {
                    duplicate = saved[prior.id] == secret && (secret != nil || prior.hasCredential != true)
                }
                if duplicate { break }
            }
            if duplicate { result.skipped += 1; continue }
            var name = title, i = 2
            while names.contains(name) {
                let suffix = " (\(i))"
                var prefix = title
                while prefix.utf16.count + suffix.utf16.count > 160 { prefix.removeLast() }
                name = prefix + suffix
                i += 1
            }
            names.insert(name)
            let id = UUID().uuidString.lowercased()
            result.secrets[id] = secret
            let levels = (item["reasoningLevels"] as? [String: [String]])?.mapValues(ModelEffort.ordered)
            result.providers.append(ProviderConfig(id: id, kind: subscription ? "subscription" : "api", adapter: adapter,
                title: name, endpoint: endpoint, paused: paused, models: models, lastRefresh: "Not refreshed",
                hasCredential: secret != nil, reasoningLevels: levels))
        }
        return result
    }
}

struct PendingCommandApproval: Codable, Identifiable {
    var id: String
    var command: String
    var context: String
    var reason: String
    var reviewerFailure: String?
    var gatewaySessionID: String?
    var gatewayRequestID: String?
    var gatewayRPCID: String?
}

struct AgentMemory: Codable, Identifiable {
    var owner: String? = nil
    var id: String
    var text: String
    var createdAt: String
}

/// A durable, human-editable instruction. Skills are data, never executable code:
/// they only become model context when enabled and still cannot bypass approvals.
struct AgentSkill: Codable, Identifiable {
    var owner: String? = nil
    var id: String
    var name: String
    var content: String
    var enabled: Bool
    var usageCount: Int
    var updatedAt: String
}

struct AgentCapabilities: Codable {
    var files: Bool = true
    var terminal: Bool = true
    var memory: Bool = true
    var skills: Bool = true
}

struct AgentActivity: Codable, Identifiable {
    var owner: String? = nil
    var id: String
    var tool: String
    var summary: String
    var state: String
    var createdAt: String
}

/// A session-local harness status rendered beneath the latest model output.
/// It is keyed by Guardian's local session/side-task ID, never a runtime ID.
struct ModelRuntimeStatus: Codable {
    var phase: String
    var detail: String
    var active: Bool
    var updatedAt: String
    var startedAt: String? = nil
    var steps: [ModelProcessStep]? = nil
    var subject: String? = nil
}

struct ModelProcessStep: Codable, Identifiable {
    var id: String
    var phase: String
    var detail: String
    var active: Bool
    var createdAt: String
    var subject: String? = nil
}

/// Device-local data. Never project settings grants or other owners' checks
/// into conversation archives or model synchronization packages.
struct HeartbeatProfile: Codable {
    typealias Watch = [String:String]
    struct Receipt: Codable {
        let id: String
        let fingerprint: String
    }
    struct Issue: Codable {
        let issueID: String
        let watchID: String
        let source: String
        var name: String
        var summary: String
        var workspace: String?
        var created: Int64
        var seq: Int
        var status: String
        var noticeID: String?
        var published = 0
        var conversationID: String?
        var logicalSessionID: String?
    }
    var repairs: [String:Watch] = [:]
    var watchSharing = false
    var management = false
    var approval = false
    var generation = UUID().uuidString
    var receipts: [Receipt] = []
    var watches: [Watch] = []
    // Keep the runtime's opaque JSON, including digest and budget counters.
    var states: [String:Data] = [:]
    var issues: [String:Issue] = [:]

    func state(_ id: String) -> [String:Any] {
        guard let data = states[id], let value = try? JSONSerialization.jsonObject(with:data) as? [String:Any] else { return [:] }
        return value
    }
    var projection: [String:Any] {
        var output: [String:Any] = ["watches":watches, "repairs":repairs, "states":Dictionary(uniqueKeysWithValues:states.keys.map { ($0, state($0)) })]
        if let data = try? JSONEncoder().encode(issues) { output["issues"] = try? JSONSerialization.jsonObject(with:data) }
        return output
    }

    mutating func setGrant(management: Bool? = nil, approval: Bool? = nil) {
        if let management { self.management = management }
        if let approval { self.approval = approval }
        if !self.management { self.approval = false }
        generation = UUID().uuidString
        receipts.removeAll()
    }
}

struct DesktopStore: Codable {
    var sessions: [Session]
    var selectedSessionID: String
    var openSessionIDs: [String]
    var sideTasks: [SideTask]
    var selectedSideTaskID: String?
    var providers: [ProviderConfig]
    var modelHierarchy: [String]
    var preferences: AppPreferences
    var memories: [AgentMemory]
    var skills: [AgentSkill]
    var capabilities: AgentCapabilities
    var activities: [AgentActivity]
    var pendingApprovals: [PendingCommandApproval]
    var runtimeStatuses: [String: ModelRuntimeStatus]
    var hatchReceipts: [HatchReceipt] = []
    var conversationIntents: [ConversationIntent] = []
    var syncPolicies: [String: ConversationSyncPolicy] = [:]
    var heartbeats: [String:HeartbeatProfile] = [:]
    private(set) var needsConversationMigration = false

    var conversationArchive: ConversationArchive { ConversationArchive(sessions: sessions, hatchReceipts: hatchReceipts) }
    private enum CodingKeys: String, CodingKey { case selectedSessionID, openSessionIDs, sideTasks, selectedSideTaskID, providers, modelHierarchy, preferences, memories, skills, capabilities, activities, pendingApprovals, runtimeStatuses, conversationIntents, syncPolicies, heartbeats }
    init(sessions: [Session], selectedSessionID: String, openSessionIDs: [String], sideTasks: [SideTask], selectedSideTaskID: String?, providers: [ProviderConfig], modelHierarchy: [String], preferences: AppPreferences, memories: [AgentMemory] = [], skills: [AgentSkill] = [], capabilities: AgentCapabilities = AgentCapabilities(), activities: [AgentActivity] = [], pendingApprovals: [PendingCommandApproval] = [], runtimeStatuses: [String: ModelRuntimeStatus] = [:]) {
        self.sessions = sessions; self.selectedSessionID = selectedSessionID; self.openSessionIDs = openSessionIDs; self.sideTasks = sideTasks; self.selectedSideTaskID = selectedSideTaskID; self.providers = providers; self.modelHierarchy = modelHierarchy; self.preferences = preferences; self.memories = memories; self.skills = skills; self.capabilities = capabilities; self.activities = activities; self.pendingApprovals = pendingApprovals; self.runtimeStatuses = runtimeStatuses
    }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let archive = try ConversationArchive(from: decoder)
        let decodedSessions = archive.sessions
        sessions = decodedSessions; hatchReceipts = archive.hatchReceipts
        needsConversationMigration = archive.needsMigration
        conversationIntents = try values.decodeIfPresent([ConversationIntent].self, forKey: .conversationIntents) ?? []
        heartbeats = try values.decodeIfPresent([String:HeartbeatProfile].self, forKey: .heartbeats) ?? [:]
        syncPolicies = try values.decodeIfPresent([String: ConversationSyncPolicy].self, forKey: .syncPolicies) ?? [:]
        guard conversationIntents.count <= 4096,
              Set(conversationIntents.map { [$0.owner, $0.id] }).count == conversationIntents.count,
              conversationIntents.allSatisfy({ !$0.id.isEmpty && !$0.owner.isEmpty && !$0.conversationID.isEmpty }) else { throw ConversationStoreError.invalidData }
        selectedSessionID = try values.decodeIfPresent(String.self, forKey: .selectedSessionID) ?? decodedSessions.first?.id ?? "main"
        openSessionIDs = try values.decodeIfPresent([String].self, forKey: .openSessionIDs) ?? [selectedSessionID]
        let availableSessionIDs = Set(decodedSessions.filter { !$0.archived }.map(\.id))
        openSessionIDs = openSessionIDs.filter { availableSessionIDs.contains($0) }
        if openSessionIDs.isEmpty { openSessionIDs = [selectedSessionID] }
        sideTasks = try values.decodeIfPresent([SideTask].self, forKey: .sideTasks) ?? []
        selectedSideTaskID = try values.decodeIfPresent(String.self, forKey: .selectedSideTaskID)
        providers = try values.decodeIfPresent([ProviderConfig].self, forKey: .providers) ?? []
        modelHierarchy = try values.decodeIfPresent([String].self, forKey: .modelHierarchy) ?? []
        preferences = try values.decodeIfPresent(AppPreferences.self, forKey: .preferences) ?? AppPreferences()
        if preferences.approvalReviewerHierarchy.isEmpty,
           let legacyReviewer = preferences.commandReviewerModel,
           !legacyReviewer.isEmpty {
            preferences.approvalReviewerHierarchy = [legacyReviewer]
        }
        memories = try values.decodeIfPresent([AgentMemory].self, forKey: .memories) ?? []
        skills = try values.decodeIfPresent([AgentSkill].self, forKey: .skills) ?? []
        capabilities = try values.decodeIfPresent(AgentCapabilities.self, forKey: .capabilities) ?? AgentCapabilities()
        activities = try values.decodeIfPresent([AgentActivity].self, forKey: .activities) ?? []
        pendingApprovals = try values.decodeIfPresent([PendingCommandApproval].self, forKey: .pendingApprovals) ?? []
        runtimeStatuses = try values.decodeIfPresent([String: ModelRuntimeStatus].self, forKey: .runtimeStatuses) ?? [:]
        if !archive.permitsIdentityMigration, sideTasks.contains(where: { $0.transcript.contains(where: \.needsMigration) }) {
            throw ConversationStoreError.invalidData
        }
        pruneModelEfforts()
        try validateTaskIdentities()
    }

    mutating func pruneModelEfforts() {
        preferences.modelEfforts = preferences.modelEfforts.filter { key, effort in
            guard let slash = key.firstIndex(of: "/"), slash != key.startIndex, key.index(after: slash) != key.endIndex,
                  let provider = providers.first(where: { $0.id == key[..<slash] }) else { return false }
            return provider.supportsEffort(effort, for: String(key[key.index(after: slash)...]))
        }
    }
    private func validateTaskIdentities() throws {
        let taskIDs = sideTasks.map(\.id)
        guard Set(taskIDs).count == taskIDs.count, Set(taskIDs).isDisjoint(with: sessions.map(\.id)),
              taskIDs.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }),
              sideTasks.allSatisfy({ Set($0.transcript.map(\.id)).count == $0.transcript.count }) else {
            throw ConversationStoreError.invalidData
        }
    }
    func encode(to encoder: Encoder) throws {
        try validateTaskIdentities()
        try conversationArchive.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(selectedSessionID, forKey: .selectedSessionID); try c.encode(openSessionIDs, forKey: .openSessionIDs)
        try c.encode(sideTasks, forKey: .sideTasks); try c.encodeIfPresent(selectedSideTaskID, forKey: .selectedSideTaskID)
        try c.encode(providers, forKey: .providers); try c.encode(modelHierarchy, forKey: .modelHierarchy)
        try c.encode(preferences, forKey: .preferences); try c.encode(memories, forKey: .memories)
        try c.encode(skills, forKey: .skills); try c.encode(capabilities, forKey: .capabilities)
        try c.encode(activities, forKey: .activities); try c.encode(pendingApprovals, forKey: .pendingApprovals)
        try c.encode(runtimeStatuses, forKey: .runtimeStatuses)
        try c.encode(conversationIntents, forKey: .conversationIntents)
        if !heartbeats.isEmpty { try c.encode(heartbeats, forKey: .heartbeats) }
        if !syncPolicies.isEmpty { try c.encode(syncPolicies, forKey: .syncPolicies) }
    }

    /// IDs assigned to legacy messages are not publishable until this candidate
    /// has been written back by the caller. Re-decoding clears migration flags.
    static func loading(_ data: Data) throws -> (value: DesktopStore, requiresWriteback: Bool) {
        var value = try JSONDecoder().decode(DesktopStore.self, from: data)
        let migration = value.needsConversationMigration
        if migration { value = try JSONDecoder().decode(DesktopStore.self, from: JSONEncoder().encode(value)) }
        let recovery = value.recoverAfterRestart()
        let syntheticUserIDs = Set(value.conversationIntents.compactMap { intent in
            intent.kind == .submit && intent.purpose == "summary" ? intent.userMessageID : nil
        })
        var titled = false
        for index in value.sessions.indices {
            if value.sessions[index].fillDefaultTitle(excluding: syntheticUserIDs) { titled = true }
        }
        return (value, migration || recovery || titled)
    }

    @discardableResult mutating func recoverAfterRestart() -> Bool {
        var changed = !pendingApprovals.isEmpty || runtimeStatuses.values.contains(where: \.active)
        for index in conversationIntents.indices where conversationIntents[index].unresolved && conversationIntents[index].status != "unknown" {
            conversationIntents[index].status = "unknown"
            conversationIntents[index].settleSteers([:], terminal: true)
            changed = true
        }
        for index in sessions.indices {
            let id = sessions[index].id
            if sessions[index].followUps?.after != nil {
                sessions[index].followUps?.after = nil
                changed = true
            }
            if runtimeStatuses[id]?.active == true, sessions[index].messages.last?.role == "assistant" {
                sessions[index].messages[sessions[index].messages.count - 1].completion = .interrupted
                sessions[index].messages[sessions[index].messages.count - 1].canonicalAnchor = nil
            }
            if sessions[index].messages.contains(where: { $0.completion == .streaming }) { changed = true }
            DesktopTranscript.interrupt(&sessions[index].messages)
        }
        for index in sideTasks.indices {
            if ["running", "intervened", "ending", "summarizing"].contains(sideTasks[index].state) {
                changed = true
                if sideTasks[index].state == "summarizing", sideTasks[index].transcript.last?.role == "assistant" {
                    sideTasks[index].transcript.removeLast()
                }
                if sideTasks[index].transcript.last?.role == "assistant" {
                    sideTasks[index].transcript[sideTasks[index].transcript.count - 1].completion = .interrupted
                }
                sideTasks[index].state = "completed"
            }
            if sideTasks[index].transcript.contains(where: { $0.completion == .streaming }) { changed = true }
            DesktopTranscript.interrupt(&sideTasks[index].transcript)
        }
        for (id, status) in runtimeStatuses where status.active {
            runtimeStatuses[id] = ModelRuntimeStatus(phase: "error", detail: "Previous run was interrupted", active: false, updatedAt: status.updatedAt)
        }
        pendingApprovals = []
        return changed
    }

    /// Serial/main-thread transaction. Receipt and child are in ONE desktop-file
    /// candidate; persistence must succeed before the live value changes. A
    /// process loss after the write is resolved by loading and replaying the ID.
    mutating func hatch(_ request: HatchRequest, owner: String, busySessionIDs: Set<String> = [],
                        persist: (DesktopStore) throws -> Void) throws -> String {
        var archive = conversationArchive
        var busy = busySessionIDs
        busy.formUnion(runtimeStatuses.filter { $0.value.active }.map(\.key))
        for task in sideTasks where ["running", "intervened", "ending", "summarizing"].contains(task.state) { busy.insert(task.sessionID) }
        for approval in pendingApprovals {
            if let id = approval.gatewaySessionID {
                busy.insert(id)
                if let parent = sideTasks.first(where: { $0.id == id })?.sessionID { busy.insert(parent) }
            } else { busy.formUnion(sessions.map(\.id)) }
        }
        let id = try archive.hatch(request, owner: owner, busySessionIDs: busy)
        if archive.hatchReceipts == hatchReceipts { return id } // read-only replay
        var candidate = self
        candidate.sessions = archive.sessions; candidate.hatchReceipts = archive.hatchReceipts
        candidate.syncPolicies[owner]?.overrides[id] = nil
        try persist(candidate)
        self = candidate
        return id
    }

    func removingConversation(_ id: String, owner: String) throws -> DesktopStore {
        var archive = conversationArchive
        try archive.removeSession(id, owner: owner)
        var candidate = self
        candidate.sessions = archive.sessions; candidate.hatchReceipts = archive.hatchReceipts
        candidate.sideTasks.removeAll { $0.sessionID == id }
        let available = Set(candidate.sessions.filter { !$0.archived && $0.effectiveRuntimeOwner == owner }.map(\.id))
        candidate.openSessionIDs.removeAll { !available.contains($0) }
        if !available.contains(candidate.selectedSessionID) {
            candidate.selectedSessionID = candidate.openSessionIDs.first ?? candidate.sessions.first(where: { available.contains($0.id) })?.id ?? ""
        }
        if candidate.selectedSessionID.isEmpty {
            let blankID = UUID().uuidString
            candidate.sessions.insert(Session(id: blankID, title: "Untitled", pinned: false, archived: false, messages: [], runtimeOwner: owner), at: 0)
            candidate.selectedSessionID = blankID
        }
        if candidate.openSessionIDs.isEmpty { candidate.openSessionIDs = [candidate.selectedSessionID] }
        if !candidate.sideTasks.contains(where: { $0.id == candidate.selectedSideTaskID && $0.sessionID == candidate.selectedSessionID }) { candidate.selectedSideTaskID = nil }
        return candidate
    }
}

extension DesktopStore {
    static let defaultValue = DesktopStore(sessions: [Session(id: "main", title: "Untitled", pinned: true, archived: false, messages: [])], selectedSessionID: "main", openSessionIDs: ["main"], sideTasks: [], selectedSideTaskID: nil, providers: [], modelHierarchy: [], preferences: AppPreferences())
}
