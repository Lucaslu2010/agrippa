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
}

struct ModelProcessStep: Codable, Identifiable {
    var id: String
    var phase: String
    var detail: String
    var active: Bool
    var createdAt: String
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
    private(set) var needsConversationMigration = false

    var conversationArchive: ConversationArchive { ConversationArchive(sessions: sessions, hatchReceipts: hatchReceipts) }
    private enum CodingKeys: String, CodingKey { case selectedSessionID, openSessionIDs, sideTasks, selectedSideTaskID, providers, modelHierarchy, preferences, memories, skills, capabilities, activities, pendingApprovals, runtimeStatuses, conversationIntents }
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
        try validateTaskIdentities()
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
    }

    /// IDs assigned to legacy messages are not publishable until this candidate
    /// has been written back by the caller. Re-decoding clears migration flags.
    static func loading(_ data: Data) throws -> (value: DesktopStore, requiresWriteback: Bool) {
        var value = try JSONDecoder().decode(DesktopStore.self, from: data)
        let migration = value.needsConversationMigration
        if migration { value = try JSONDecoder().decode(DesktopStore.self, from: JSONEncoder().encode(value)) }
        let recovery = value.recoverAfterRestart()
        return (value, migration || recovery)
    }

    @discardableResult mutating func recoverAfterRestart() -> Bool {
        var changed = !pendingApprovals.isEmpty || runtimeStatuses.values.contains(where: \.active)
        for index in conversationIntents.indices where conversationIntents[index].unresolved && conversationIntents[index].status != "unknown" {
            conversationIntents[index].status = "unknown"; changed = true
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
