import Foundation

/// Desktop transcript identity only. This is not the model/tool execution log.
struct ChatMessage: Codable, Equatable, Identifiable {
    enum Completion: String, Codable { case complete, streaming, interrupted }
    let id: String
    let role: String
    var text: String
    var completion: Completion
    var canonicalAnchor: CanonicalAnchor? = nil
    private(set) var needsMigration = false

    init(id: String = UUID().uuidString, role: String, text: String, completion: Completion = .complete) {
        self.id = id; self.role = role; self.text = text; self.completion = completion
    }
    private enum CodingKeys: String, CodingKey { case id, role, text, completion, canonicalAnchor }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let savedID = try c.decodeIfPresent(String.self, forKey: .id)
        let savedCompletion = try c.decodeIfPresent(Completion.self, forKey: .completion)
        id = savedID ?? UUID().uuidString
        role = try c.decode(String.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
        completion = savedCompletion ?? .complete
        canonicalAnchor = try c.decodeIfPresent(CanonicalAnchor.self, forKey: .canonicalAnchor)
        needsMigration = savedID == nil || savedCompletion == nil
        guard !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw ConversationStoreError.invalidData }
    }
}

struct ConversationFork: Codable, Equatable {
    let parentSessionID: String
    let parentMessageID: String
    let parentRevision: String
    /// Frozen display-only provenance. Never submit this as canonical model context.
    let inheritedMessages: [ChatMessage]
}

/// Local user input, outside the display transcript, model context and snapshots.
/// An empty predecessor means the user must explicitly resume the queue.
struct FollowUpQueue: Codable, Equatable {
    struct Item: Codable, Identifiable, Equatable {
        let id: String
        var text: String
    }
    var after: String?
    var items: [Item]

    var valid: Bool {
        !items.isEmpty && items.count <= 8 && Set(items.map(\.id)).count == items.count &&
        items.allSatisfy { UUID(uuidString: $0.id) != nil && $0.text.utf8.count <= 65_536 &&
            !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
}

struct Session: Codable, Identifiable {
    var id: String
    var title: String
    var pinned: Bool
    var archived: Bool
    var messages: [ChatMessage] {
        didSet { if messages != oldValue { transcriptRevision = UUID().uuidString } }
    }
    var syncAccountID: String?
    var logicalSessionID: String?
    var workspacePath: String?
    var workspaceID: String?
    var repairTicketID: String?
    var runtimeOwner: String?
    var textOnly: Bool? = nil
    var followUps: FollowUpQueue? = nil
    /// Opaque revision, not an ordinal or a synchronized-runtime checkpoint.
    private(set) var transcriptRevision: String
    let fork: ConversationFork?
    var canonicalBinding: CanonicalBinding? = nil
    /// May name a remote parent whose display prefix was not recovered locally.
    var canonicalParentID: String? = nil
    private(set) var needsMigration = false

    var effectiveRuntimeOwner: String {
        runtimeOwner ?? syncAccountID.map { "https://agrippa.wh1spered.com|" + $0 } ?? "local"
    }
    // Export only the visible transcript, never runtime metadata, tools or drafts.
    func markdownExport(chinese: Bool) -> String {
        let roles = ["user": chinese ? "你" : "You", "assistant": "Agrippa"]
        let heading = title.components(separatedBy: .newlines).joined(separator: " ")
        var sections = ["# " + heading]
        for message in displayMessages {
            let role = roles[message.role] ?? (chinese ? "系统" : "System")
            sections.append("## " + role + "\n\n" + message.text)
        }
        return sections.joined(separator: "\n\n") + "\n"
    }

    var displayMessages: [ChatMessage] { (fork?.inheritedMessages ?? []) + messages }

    init(id: String, title: String, pinned: Bool, archived: Bool, messages: [ChatMessage],
         syncAccountID: String? = nil, logicalSessionID: String? = nil, workspacePath: String? = nil,
         workspaceID: String? = nil, repairTicketID: String? = nil, runtimeOwner: String? = nil,
         transcriptRevision: String = UUID().uuidString, fork: ConversationFork? = nil, canonicalBinding: CanonicalBinding? = nil, canonicalParentID: String? = nil) {
        self.id = id; self.title = title; self.pinned = pinned; self.archived = archived; self.messages = messages
        self.syncAccountID = syncAccountID; self.logicalSessionID = logicalSessionID
        self.workspacePath = workspacePath; self.workspaceID = workspaceID; self.repairTicketID = repairTicketID
        self.runtimeOwner = runtimeOwner; self.transcriptRevision = transcriptRevision; self.fork = fork; self.canonicalBinding = canonicalBinding; self.canonicalParentID = canonicalParentID
    }
    private enum CodingKeys: String, CodingKey {
        case id, title, pinned, archived, messages, syncAccountID, logicalSessionID, workspacePath, workspaceID
        case repairTicketID, runtimeOwner, textOnly, followUps, transcriptRevision, fork, canonicalBinding, canonicalParentID
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id); title = try c.decode(String.self, forKey: .title)
        pinned = try c.decode(Bool.self, forKey: .pinned); archived = try c.decode(Bool.self, forKey: .archived)
        messages = try c.decode([ChatMessage].self, forKey: .messages)
        syncAccountID = try c.decodeIfPresent(String.self, forKey: .syncAccountID)
        logicalSessionID = try c.decodeIfPresent(String.self, forKey: .logicalSessionID)
        workspacePath = try c.decodeIfPresent(String.self, forKey: .workspacePath)
        workspaceID = try c.decodeIfPresent(String.self, forKey: .workspaceID)
        repairTicketID = try c.decodeIfPresent(String.self, forKey: .repairTicketID)
        runtimeOwner = try c.decodeIfPresent(String.self, forKey: .runtimeOwner)
        textOnly = try c.decodeIfPresent(Bool.self, forKey: .textOnly)
        followUps = try c.decodeIfPresent(FollowUpQueue.self, forKey: .followUps)
        guard followUps?.valid != false else { throw ConversationStoreError.invalidData }
        let revision = try c.decodeIfPresent(String.self, forKey: .transcriptRevision)
        transcriptRevision = revision ?? UUID().uuidString
        fork = try c.decodeIfPresent(ConversationFork.self, forKey: .fork)
        canonicalBinding = try c.decodeIfPresent(CanonicalBinding.self, forKey: .canonicalBinding)
        canonicalParentID = try c.decodeIfPresent(String.self, forKey: .canonicalParentID)
        needsMigration = revision == nil || messages.contains(where: \.needsMigration)
    }
}

/// Mutate the existing streaming message, not its identity. Completion is an
/// explicit boundary; an interrupted reply can never become a fork anchor.
enum DesktopTranscript {
    static func receive(_ messages: inout [ChatMessage], text: String, delta: Bool) {
        if let index = messages.indices.last, messages[index].role == "assistant", messages[index].completion == .streaming {
            messages[index].text = delta ? messages[index].text + text : text
            if !delta { messages[index].completion = .complete }
        } else {
            messages.append(ChatMessage(role: "assistant", text: text, completion: delta ? .streaming : .complete))
        }
    }
    static func interrupt(_ messages: inout [ChatMessage]) {
        for index in messages.indices where messages[index].completion == .streaming {
            messages[index].completion = .interrupted
        }
    }
}

struct HatchRequest: Codable, Equatable {
    let operationID: String
    let parentSessionID: String
    let parentMessageID: String
    let expectedRevision: String
    let title: String
}
struct HatchReceipt: Codable, Equatable {
    enum State: String, Codable { case created, deleted }
    let owner: String
    let request: HatchRequest
    let childSessionID: String
    var state: State
}

enum ConversationStoreError: Error, LocalizedError {
    case unsupportedVersion, invalidData, invalidAnchor, staleRevision, unavailableParent
    case wrongOwner, conflictingOperation, deletedOperation, receiptLimit, hasChildren
    var errorDescription: String? {
        switch self {
        case .unsupportedVersion: return "This desktop session schema is not supported. The saved file was not replaced."
        case .invalidData: return "The desktop conversation data is inconsistent. The saved file was not replaced."
        case .invalidAnchor: return "Choose a completed, nonempty assistant reply at a committed display boundary."
        case .staleRevision: return "The parent transcript changed. Refresh the fork choice before creating a conversation."
        case .unavailableParent: return "The parent is archived, unavailable, or has active work."
        case .wrongOwner: return "This conversation belongs to another runtime profile."
        case .conflictingOperation: return "This operation ID was already used with different parameters."
        case .deletedOperation: return "The previously created conversation was deleted. This request cannot recreate it."
        case .receiptLimit: return "The durable hatch receipt limit was reached. No receipts were evicted."
        case .hasChildren: return "This conversation has hatched children. Archive it instead, or delete its children first."
        }
    }
}

/// The conversation subset uses the same top-level JSON keys as DesktopStore,
/// allowing Foundation-only migrations and transaction tests without AppKit.
struct ConversationArchive: Codable {
    static let currentVersion = 2
    static let receiptLimit = 4096
    var sessions: [Session]
    var hatchReceipts: [HatchReceipt]
    private(set) var needsMigration = false
    private(set) var permitsIdentityMigration = false

    init(sessions: [Session], hatchReceipts: [HatchReceipt] = []) {
        self.sessions = sessions; self.hatchReceipts = hatchReceipts
    }
    private enum CodingKeys: String, CodingKey { case schemaVersion, sessions, hatchReceipts }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let version = c.contains(.schemaVersion) ? try c.decode(Int.self, forKey: .schemaVersion) : 0
        guard [0, 1, Self.currentVersion].contains(version) else { throw ConversationStoreError.unsupportedVersion }
        needsMigration = version != Self.currentVersion
        if version == 0 {
            permitsIdentityMigration = true
            sessions = try c.decodeIfPresent([Session].self, forKey: .sessions)
                ?? [Session(id: "main", title: "Untitled", pinned: true, archived: false, messages: [])]
            guard !c.contains(.hatchReceipts), !sessions.contains(where: { $0.fork != nil }) else { throw ConversationStoreError.invalidData }
            hatchReceipts = []; needsMigration = true
        } else {
            sessions = try c.decode([Session].self, forKey: .sessions)
            hatchReceipts = try c.decode([HatchReceipt].self, forKey: .hatchReceipts)
            guard !sessions.contains(where: \.needsMigration) else { throw ConversationStoreError.invalidData }
        }
        try validate()
    }
    func encode(to encoder: Encoder) throws {
        try validate()
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(Self.currentVersion, forKey: .schemaVersion)
        try c.encode(sessions, forKey: .sessions); try c.encode(hatchReceipts, forKey: .hatchReceipts)
    }
    private func nonempty(_ value: String) -> Bool { !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    func validate() throws {
        guard Set(sessions.map(\.id)).count == sessions.count, hatchReceipts.count <= Self.receiptLimit else { throw ConversationStoreError.invalidData }
        let byID = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })
        for session in sessions {
            guard nonempty(session.id), nonempty(session.transcriptRevision), nonempty(session.effectiveRuntimeOwner) else { throw ConversationStoreError.invalidData }
            let visible = session.displayMessages
            guard Set(visible.map(\.id)).count == visible.count,
                  visible.allSatisfy({ nonempty($0.id) }) else { throw ConversationStoreError.invalidData }
            for message in visible {
                if let anchor = message.canonicalAnchor {
                    guard message.role == "assistant", message.completion == .complete,
                          nonempty(anchor.conversationID), nonempty(anchor.operationID), nonempty(anchor.anchorID) else { throw ConversationStoreError.invalidData }
                }
            }
            if let fork = session.fork {
                guard let parent = byID[fork.parentSessionID], parent.id != session.id,
                      parent.effectiveRuntimeOwner == session.effectiveRuntimeOwner,
                      nonempty(fork.parentRevision), fork.inheritedMessages.last?.id == fork.parentMessageID,
                      fork.inheritedMessages.last?.role == "assistant",
                      !fork.inheritedMessages.isEmpty,
                      fork.inheritedMessages.allSatisfy({ $0.completion == .complete && !$0.needsMigration }),
                      session.repairTicketID == nil,
                      (session.canonicalBinding != nil || (session.logicalSessionID == nil && session.syncAccountID == nil)) else { throw ConversationStoreError.invalidData }
            }
            var visited = Set([session.id]), cursor = session.fork?.parentSessionID
            while let id = cursor {
                guard visited.insert(id).inserted, let parent = byID[id] else { throw ConversationStoreError.invalidData }
                cursor = parent.fork?.parentSessionID
            }
        }
        var receiptKeys = Set<[String]>(), childReceiptIDs = Set<String>()
        for receipt in hatchReceipts {
            guard nonempty(receipt.owner), nonempty(receipt.request.operationID), nonempty(receipt.childSessionID),
                  nonempty(receipt.request.parentSessionID), nonempty(receipt.request.parentMessageID),
                  nonempty(receipt.request.expectedRevision), nonempty(receipt.request.title),
                  receiptKeys.insert([receipt.owner, receipt.request.operationID]).inserted,
                  childReceiptIDs.insert(receipt.childSessionID).inserted else { throw ConversationStoreError.invalidData }
            if receipt.state == .created {
                guard let child = byID[receipt.childSessionID], let fork = child.fork,
                      child.effectiveRuntimeOwner == receipt.owner,
                      fork.parentSessionID == receipt.request.parentSessionID,
                      fork.parentMessageID == receipt.request.parentMessageID,
                      fork.parentRevision == receipt.request.expectedRevision else { throw ConversationStoreError.invalidData }
            } else if byID[receipt.childSessionID] != nil { throw ConversationStoreError.invalidData }
        }
        for session in sessions where session.fork != nil {
            guard hatchReceipts.filter({ $0.childSessionID == session.id && $0.state == .created }).count == 1 else { throw ConversationStoreError.invalidData }
        }
    }

    /// Prepare a local data-only hatch. The caller must atomically persist this
    /// archive WITH the rest of DesktopStore before publishing it. No runtime
    /// handles, approval grants, live queues, or sync enrollment are copied.
    mutating func hatch(_ request: HatchRequest, owner: String, busySessionIDs: Set<String> = []) throws -> String {
        try validate()
        guard nonempty(owner), nonempty(request.operationID), nonempty(request.title), request.title.count <= 200 else { throw ConversationStoreError.invalidData }
        if let receipt = hatchReceipts.first(where: { $0.owner == owner && $0.request.operationID == request.operationID }) {
            guard receipt.request == request else { throw ConversationStoreError.conflictingOperation }
            guard receipt.state == .created else { throw ConversationStoreError.deletedOperation }
            return receipt.childSessionID
        }
        guard let parent = sessions.first(where: { $0.id == request.parentSessionID }) else { throw ConversationStoreError.unavailableParent }
        guard parent.effectiveRuntimeOwner == owner,
              parent.syncAccountID.map({ owner == "https://agrippa.wh1spered.com|" + $0 }) ?? true else { throw ConversationStoreError.wrongOwner }
        guard !parent.archived, parent.repairTicketID == nil, !busySessionIDs.contains(parent.id),
              !parent.messages.contains(where: { $0.completion == .streaming }) else { throw ConversationStoreError.unavailableParent }
        guard parent.transcriptRevision == request.expectedRevision else { throw ConversationStoreError.staleRevision }
        let display = parent.displayMessages
        guard let anchor = display.firstIndex(where: { $0.id == request.parentMessageID }),
              display[anchor].role == "assistant", !display[anchor].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              display[...anchor].allSatisfy({ $0.completion == .complete }) else { throw ConversationStoreError.invalidAnchor }
        guard hatchReceipts.count < Self.receiptLimit else { throw ConversationStoreError.receiptLimit }
        let id = UUID().uuidString
        let fork = ConversationFork(parentSessionID: parent.id, parentMessageID: request.parentMessageID,
                                    parentRevision: parent.transcriptRevision, inheritedMessages: Array(display[...anchor]))
        sessions.append(Session(id: id, title: request.title, pinned: false, archived: false, messages: [],
                                workspacePath: parent.workspacePath, workspaceID: parent.workspaceID,
                                runtimeOwner: owner, fork: fork))
        hatchReceipts.append(HatchReceipt(owner: owner, request: request, childSessionID: id, state: .created))
        return id
    }

    mutating func removeSession(_ id: String, owner: String) throws {
        try validate()
        guard let session = sessions.first(where: { $0.id == id }), session.effectiveRuntimeOwner == owner else { throw ConversationStoreError.wrongOwner }
        guard !sessions.contains(where: { $0.fork?.parentSessionID == id || $0.canonicalParentID == id }) else { throw ConversationStoreError.hasChildren }
        sessions.removeAll { $0.id == id }
        for index in hatchReceipts.indices where hatchReceipts[index].childSessionID == id { hatchReceipts[index].state = .deleted }
    }
}
