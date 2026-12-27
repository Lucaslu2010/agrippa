import CoreFoundation
import Foundation

struct AttachmentReference: Codable, Equatable {
    let path: String
    let size: Int
    let sha256: String?

    static func parse(_ value: Any?) -> [Self]? {
        guard let value else { return [] }
        guard let raw = value as? [[String: Any]], raw.count <= 8,
              let data = try? JSONSerialization.data(withJSONObject: raw),
              let rows = try? JSONDecoder().decode([Self].self, from: data),
              rows.allSatisfy(\.valid) else { return nil }
        return rows
    }

    // Joiners are used in emoji and scripts such as Persian. Continue to reject
    // other controls, including line breaks and directional overrides.
    private static let pathControls = CharacterSet.controlCharacters.subtracting(CharacterSet(charactersIn: "\u{200C}\u{200D}"))
    static func validPath(_ path: String) -> Bool {
        path.hasPrefix("/") && !path.hasPrefix("//") && path.utf8.count <= 4096 &&
        path.rangeOfCharacter(from: pathControls) == nil
    }

    var valid: Bool {
        Self.validPath(path) && size >= 0 &&
        (sha256.map { $0.utf8.count == 64 && $0.allSatisfy { $0.isASCII && $0.isHexDigit } } ?? true)
    }
}

/// Desktop transcript identity only. This is not the model/tool execution log.
struct ChatMessage: Codable, Equatable, Identifiable {
    enum Completion: String, Codable { case complete, streaming, interrupted }
    let id: String
    let role: String
    var text: String
    var completion: Completion
    var timestampMs: Int64?
    var canonicalAnchor: CanonicalAnchor? = nil
    var operationID: String?
    var canRevise: Bool?
    var attachments: [AttachmentReference]?
    var pendingSummaryID: String?
    var summaryTurnID: String?
    var handoff: Bool?
    private(set) var needsMigration = false

    init(id: String = UUID().uuidString, role: String, text: String, completion: Completion = .complete, timestampMs: Int64? = nil) {
        self.id = id; self.role = role; self.text = text; self.completion = completion
        self.timestampMs = timestampMs
    }

    static func authoredUser(id: String = UUID().uuidString, text: String) -> Self {
        Self(id: id, role: "user", text: text, timestampMs: currentTimestampMs())
    }

    private static func currentTimestampMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }

    @discardableResult mutating func receiveAssistantText(_ text: String, delta: Bool) -> Bool {
        let updated = delta ? self.text + text : text
        let firstVisible = timestampMs == nil && self.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            !updated.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if firstVisible { timestampMs = Self.currentTimestampMs() }
        self.text = updated
        if !delta { completion = .complete }
        return firstVisible
    }

    fileprivate func matchesTranscript(_ other: Self) -> Bool {
        var comparable = self
        comparable.timestampMs = other.timestampMs
        return comparable == other
    }

    static func fromHistory(_ row: [String: Any]) -> Self? {
        guard row["display_kind"] as? String != "hidden", let role = row["role"] as? String, role == "user" || role == "assistant",
              let text = row["text"] as? String,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        var timestampMs: Int64?
        if let seconds = row["timestamp"] as? NSNumber, CFGetTypeID(seconds) != CFBooleanGetTypeID(),
           let milliseconds = Int64(exactly: (seconds.doubleValue * 1000).rounded(.down)), milliseconds > 0 {
            timestampMs = milliseconds
        }
        return Self(role: role, text: text, timestampMs: timestampMs)
    }

    private enum CodingKeys: String, CodingKey { case id, role, text, completion, timestampMs, canonicalAnchor, operationID, canRevise, attachments, pendingSummaryID, handoff, summaryTurnID }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let savedID = try c.decodeIfPresent(String.self, forKey: .id)
        let savedCompletion = try c.decodeIfPresent(Completion.self, forKey: .completion)
        id = savedID ?? UUID().uuidString
        role = try c.decode(String.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
        completion = savedCompletion ?? .complete
        timestampMs = try c.decodeIfPresent(Int64.self, forKey: .timestampMs)
        canonicalAnchor = try c.decodeIfPresent(CanonicalAnchor.self, forKey: .canonicalAnchor)
        operationID = try c.decodeIfPresent(String.self, forKey: .operationID)
        canRevise = try c.decodeIfPresent(Bool.self, forKey: .canRevise)
        attachments = try c.decodeIfPresent([AttachmentReference].self, forKey: .attachments)
        summaryTurnID = try c.decodeIfPresent(String.self, forKey: .summaryTurnID)
        handoff = try c.decodeIfPresent(Bool.self, forKey: .handoff)
        pendingSummaryID = try c.decodeIfPresent(String.self, forKey: .pendingSummaryID)
        needsMigration = savedID == nil || savedCompletion == nil
        guard !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw ConversationStoreError.invalidData }
    }
}

struct ConversationFork: Codable, Equatable {
    let parentSessionID: String
    let parentMessageID: String
    let parentRevision: String
    /// Frozen display-only provenance. Never submit this as canonical model context.
    fileprivate(set) var inheritedMessages: [ChatMessage]
    var revisionMode: String? = nil
    var revisionOperationID: String? = nil
    var rewindDraft: String? = nil
}

struct ContextSelection: Codable, Equatable {
    let memory: [String]
    let skills: [String]
    let summaries: [String]

    var valid: Bool {
        [memory, skills, summaries].allSatisfy { values in
            values.count <= 200 && Set(values).count == values.count &&
            values.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.utf8.count <= 128 }
        }
    }

    static func parse(_ value: Any?) -> Self? {
        guard let fields = value as? [String: [String]], fields.count == 3,
              let memory = fields["memory"], let skills = fields["skills"], let summaries = fields["summaries"] else { return nil }
        let selection = Self(memory: memory, skills: skills, summaries: summaries)
        return selection.valid ? selection : nil
    }
}

/// Local user input, outside the display transcript, model context and snapshots.
/// An empty predecessor means the user must explicitly resume the queue.
struct FollowUpQueue: Codable, Equatable {
    struct Item: Codable, Identifiable, Equatable {
        let id: String
        var text: String
        var attachments: [AttachmentReference]? = nil
        var contextSelection: ContextSelection? = nil
    }
    var after: String?
    var items: [Item]

    var valid: Bool {
        !items.isEmpty && items.count <= 8 && Set(items.map(\.id)).count == items.count &&
        items.allSatisfy { UUID(uuidString: $0.id) != nil && $0.contextSelection?.valid != false &&
            $0.text.utf8.count <= 65_536 &&
            !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }
}

struct Session: Codable, Identifiable {
    var id: String
    var title: String
    var untitled: Bool? = nil
    var pinned: Bool
    var archived: Bool
    var messages: [ChatMessage] {
        didSet {
            if !messages.elementsEqual(oldValue, by: { $0.matchesTranscript($1) }) {
                transcriptRevision = UUID().uuidString
            }
        }
    }
    var syncAccountID: String?
    var logicalSessionID: String?
    var syncIncoming: Bool?
    var syncPending: Bool?
    var syncDevices: [String]?
    var syncOverride: Bool?
    var syncFolder: Bool?
    var workspacePath: String?
    var workspaceID: String?
    var repairTicketID: String?
    var runtimeOwner: String?
    var textOnly: Bool? = nil
    var followUps: FollowUpQueue? = nil
    /// Opaque revision, not an ordinal or a synchronized-runtime checkpoint.
    private(set) var transcriptRevision: String
    private(set) var fork: ConversationFork?
    var canonicalBinding: CanonicalBinding? = nil
    var composerModel: String? = nil
    var composerEffort: String? = nil
    var composerRouteRevision: Int? = nil
    /// May name a remote parent whose display prefix was not recovered locally.
    var canonicalParentID: String? = nil
    private(set) var needsMigration = false

    private static let defaultTitles: Set<String> = ["", "untitled", "new session", "new conversation", "新建对话", "新对话"]
    private static let titlePrefix = #"^(?:(?:#{1,6}|[-+*]|\d{1,9}[.)]|\[[xX ]\])(?:\s+|$)|>\s*)+"#
    private static let titleEmphasis = #"^(\*\*|__|~~|\*|_|`{1,2})(.+)\1$"#
    private static let localPath = [
        #"\bfile://\S+"#,
        #"(?:^|[\s<('"\[=`])(?:~?/{1,2}[^/\s]\S*|\.{1,2}[/\\]\S+|[a-z]:[/\\]\S+|\\\\[^\\\s]\S*)"#,
        #"(?:^|[\s<('"\[=`])[a-z0-9_.-]+(?:[/\\][a-z0-9_.-]+)+\.[a-z0-9]{1,10}\b"#
    ].joined(separator: "|")
    private static let credential = [
        #"\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]{12,}\b"#,
        #"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bBearer\s+\S{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b"#,
        #"(?:^|\s)(?:[a-z0-9]+[_-])*(?:api[_ -]?key|token|secret|password)\s*[:=]\s*\S+"#,
        #"^[a-f0-9]{32,}$|^(?=[a-z0-9_+/=-]*[a-z])(?=[a-z0-9_+/=-]*[0-9])[a-z0-9_+/=-]{32,}$"#
    ].joined(separator: "|")

    @discardableResult mutating func fillDefaultTitle(excluding userMessageIDs: Set<String> = []) -> Bool {
        let existing = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard untitled != false, fork == nil, canonicalParentID == nil, repairTicketID == nil,
              Self.defaultTitles.contains(existing) ||
                (syncAccountID != nil && ["account session", "recovered session"].contains(existing)) else { return false }
        // Companion continuation remints copied history IDs. Its own prompts retain their receipt IDs.
        let hasCompanionPrompts = textOnly == true && messages.contains { $0.role == "user" && $0.id.hasPrefix("companion-") }
        for message in messages where message.role == "user" && message.completion == .complete &&
            !userMessageIDs.contains(message.id) && (!hasCompanionPrompts || message.id.hasPrefix("companion-")) {
            if let candidate = Self.promptTitle(message) {
                title = candidate
                untitled = false
                return true
            }
        }
        return false
    }

    private static func promptTitle(_ message: ChatMessage) -> String? {
        guard !message.text.localizedCaseInsensitiveContains("PRIVATE KEY-----") else { return nil }
        let attachments = (message.attachments ?? []).filter(\.valid)
        var text = message.text
        for file in attachments.sorted(by: { $0.path.count > $1.path.count }) {
            let path = NSRegularExpression.escapedPattern(for: file.path)
            let reference = #"(^|[\s(\[<])(?:(`+|"|'|\*{1,3}|_{1,3}|~~)"# + path + #"\2|"# + path +
                #")(?=$|[\s)\]>]|[.,;:!?](?=\s|$))"#
            text = text.replacingOccurrences(of: reference, with: "$1", options: .regularExpression)
        }
        var attachmentOnly = true
        for line in text.split(whereSeparator: \.isNewline) {
            let content = strippingTitleMarkdown(String(line))
            if content.isEmpty { continue }
            attachmentOnly = false
            if let title = cleanedTitle(content) { return title }
        }
        guard attachmentOnly else { return nil }
        return attachments.lazy.compactMap { attachment -> String? in
            let name = (attachment.path as NSString).lastPathComponent
            let sensitive = #"^\.|credential|private[_-]?key|secret|token|password|\.pem$"#
            guard name.range(of: sensitive, options: [.regularExpression, .caseInsensitive]) == nil else { return nil }
            return cleanedTitle(name)
        }.first
    }

    private static func strippingTitleMarkdown(_ line: String) -> String {
        var text = line.trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: titlePrefix, with: "", options: .regularExpression)
        if text.hasPrefix("```") || text.hasPrefix("~~~") { return "" }
        // A pasted separator can contain thousands of repeated emphasis marks.
        for _ in 0..<3 {
            guard text.range(of: titleEmphasis, options: .regularExpression) != nil else { break }
            text = text.replacingOccurrences(of: titleEmphasis, with: "$2", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
        }
        return text
    }

    private static func cleanedTitle(_ text: String) -> String? {
        let title = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard title.range(of: #"[\x00-\x1f\x7f\x{202a}-\x{202e}\x{2066}-\x{2069}]"#, options: .regularExpression) == nil,
              title.contains(where: { $0.isLetter || $0.isNumber || $0.unicodeScalars.contains { $0.properties.isEmojiPresentation } }),
              !defaultTitles.contains(title.lowercased()),
              title.range(of: localPath, options: [.regularExpression, .caseInsensitive]) == nil,
              title.range(of: credential, options: [.regularExpression, .caseInsensitive]) == nil else { return nil }
        return title.count <= 50 ? title : String(title.prefix(49)).trimmingCharacters(in: .whitespaces) + "…"
    }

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

    enum RecoveredHistory { case mismatch, unchanged, updated }

    mutating func mergeRecoveredHistory(_ rows: [[String: Any]]) -> RecoveredHistory {
        let restored = rows.compactMap(ChatMessage.fromHistory)
        var prefix = displayMessages
        guard restored.count >= prefix.count,
              zip(prefix, restored).allSatisfy({ $0.role == $1.role && $0.text.utf8.elementsEqual($1.text.utf8) }) else {
            return .mismatch
        }
        var addedTimestamps = false
        for index in prefix.indices where prefix[index].timestampMs == nil {
            if let timestamp = restored[index].timestampMs {
                prefix[index].timestampMs = timestamp
                addedTimestamps = true
            }
        }
        let inheritedCount = fork?.inheritedMessages.count ?? 0
        if addedTimestamps {
            fork?.inheritedMessages = Array(prefix.prefix(inheritedCount))
        }
        let appendedMessages = restored.dropFirst(prefix.count)
        if addedTimestamps || !appendedMessages.isEmpty {
            messages = Array(prefix.dropFirst(inheritedCount)) + appendedMessages
        }
        let titled = fillDefaultTitle()
        return addedTimestamps || !appendedMessages.isEmpty || titled ? .updated : .unchanged
    }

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
        case id, title, untitled, pinned, archived, messages, syncAccountID, logicalSessionID, workspacePath, workspaceID
        case syncIncoming, syncPending, syncDevices, syncOverride, syncFolder
        case repairTicketID, runtimeOwner, textOnly, followUps, transcriptRevision, fork, canonicalBinding, canonicalParentID, composerModel, composerEffort, composerRouteRevision
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id); title = try c.decode(String.self, forKey: .title)
        untitled = try c.decodeIfPresent(Bool.self, forKey: .untitled)
        pinned = try c.decode(Bool.self, forKey: .pinned); archived = try c.decode(Bool.self, forKey: .archived)
        messages = try c.decode([ChatMessage].self, forKey: .messages)
        syncAccountID = try c.decodeIfPresent(String.self, forKey: .syncAccountID)
        logicalSessionID = try c.decodeIfPresent(String.self, forKey: .logicalSessionID)
        syncIncoming = try c.decodeIfPresent(Bool.self, forKey: .syncIncoming)
        syncPending = try c.decodeIfPresent(Bool.self, forKey: .syncPending)
        syncDevices = try c.decodeIfPresent([String].self, forKey: .syncDevices)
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
        composerModel = try c.decodeIfPresent(String.self, forKey: .composerModel)
        composerEffort = try c.decodeIfPresent(String.self, forKey: .composerEffort)
        composerRouteRevision = try c.decodeIfPresent(Int.self, forKey: .composerRouteRevision)
        needsMigration = revision == nil || messages.contains(where: \.needsMigration)
    }
}

/// Mutate the existing streaming message, not its identity. Completion is an
/// explicit boundary; an interrupted reply can never become a fork anchor.
enum DesktopTranscript {
    @discardableResult static func receive(_ messages: inout [ChatMessage], text: String, delta: Bool) -> Bool {
        if let index = messages.indices.last, messages[index].role == "assistant", messages[index].completion == .streaming {
            return messages[index].receiveAssistantText(text, delta: delta)
        }
        var reply = ChatMessage(role: "assistant", text: "", completion: .streaming)
        let firstVisible = reply.receiveAssistantText(text, delta: delta)
        messages.append(reply)
        return firstVisible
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
                      nonempty(fork.parentRevision), session.repairTicketID == nil,
                      (session.canonicalBinding != nil || (session.logicalSessionID == nil && session.syncAccountID == nil)) else { throw ConversationStoreError.invalidData }
                if let mode = fork.revisionMode {
                    guard ["edit", "regenerate", "rewind"].contains(mode), fork.revisionOperationID != nil,
                          mode != "rewind" || fork.rewindDraft != nil, session.canonicalBinding != nil,
                          let target = parent.displayMessages.firstIndex(where: { $0.id == fork.parentMessageID }),
                          parent.displayMessages[target].role == "user", parent.displayMessages[target].canRevise == true,
                          parent.displayMessages[..<target].elementsEqual(fork.inheritedMessages, by: { $0.matchesTranscript($1) }) else {
                        throw ConversationStoreError.invalidData
                    }
                } else {
                    guard fork.inheritedMessages.last?.id == fork.parentMessageID,
                          fork.inheritedMessages.last?.role == "assistant", !fork.inheritedMessages.isEmpty,
                          fork.inheritedMessages.allSatisfy({ $0.completion == .complete && !$0.needsMigration }) else {
                        throw ConversationStoreError.invalidData
                    }
                }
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
                      fork.revisionOperationID == nil || fork.revisionOperationID == receipt.request.operationID,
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
