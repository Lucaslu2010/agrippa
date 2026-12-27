import Foundation

struct ConversationSyncPolicy: Codable {
    enum Mode: String, Codable { case off, all, selective }
    var mode: Mode = .off
    var devices: [String] = []
    var folders: [String: [String]] = [:]
    var overrides: [String: [String]] = [:]

    func devices(for row: Session) -> [String] {
        guard row.textOnly != true, row.repairTicketID == nil,
              row.fork == nil || row.canonicalBinding != nil else { return [] }
        switch mode {
        case .off: return []
        case .all: return devices
        case .selective: return overrides[row.id] ?? row.workspacePath.flatMap { folders[$0] } ?? []
        }
    }

    func project(_ row: inout Session) {
        row.syncDevices = devices(for: row)
        row.syncOverride = mode == .selective && overrides[row.id] != nil
        row.syncFolder = mode == .selective && row.workspacePath.flatMap { folders[$0] } != nil
    }
}

/// These identities are runtime receipts, never inferred from display text.
struct CanonicalAnchor: Codable, Equatable {
    let conversationID: String
    let operationID: String
    let anchorID: String
}
struct CanonicalBinding: Codable, Equatable {
    let storedSessionID: String?
}
struct RevisionRestore: Codable, Equatable {
    let previewID: String
    let paths: [String]
    var payload: [String:Any] { ["preview_id":previewID,"paths":paths] }
    init?(_ value: Any?) {
        guard let raw = value as? [String:Any], let preview = raw["preview_id"] as? String,
              !preview.isEmpty, preview.count <= 128, let files = raw["paths"] as? [String],
              !files.isEmpty, files.count <= 256, files.allSatisfy({ !$0.isEmpty && $0.count <= 1024 }) else { return nil }
        previewID = preview
        paths = files
    }
}
struct RevisionRequest: Codable, Equatable {
    let restore: RevisionRestore?
    let sessionID: String
    let operationID: String
    let messageID: String
    let expectedRevision: String
    let mode: String
    let text: String
    let attachments: [AttachmentReference]

    init?(source: ChatMessage, sessionID: String, operationID: String, expectedRevision: String,
          mode: String, text: String, attachments: [AttachmentReference]?, restore: RevisionRestore? = nil) {
        guard restore == nil || mode == "rewind" else { return nil }
        self.restore = restore
        self.sessionID = sessionID
        self.operationID = operationID
        messageID = source.id
        self.expectedRevision = expectedRevision
        self.mode = mode
        let originals = source.attachments ?? []
        switch mode {
        case "edit":
            let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let kept = originals.filter { clean.contains($0.path) }
            let files = attachments ?? kept
            guard !clean.isEmpty, clean.utf8.count <= 65536,
                  files.allSatisfy({ $0.valid && clean.contains($0.path) }),
                  kept.allSatisfy({ old in files.contains { $0.path == old.path } }) else { return nil }
            self.text = clean
            self.attachments = files
        case "rewind":
            let paths = Set(originals.map(\.path))
            self.text = source.text.components(separatedBy: "\n").filter { !paths.contains($0) }
                .joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            self.attachments = []
        case "regenerate", "resend":
            self.text = source.text
            self.attachments = originals
        default: return nil
        }
    }
}

struct TurnSteer: Codable, Equatable {
    let id: String
    let text: String
    var status: String
}

struct ConversationIntent: Codable, Equatable, Identifiable {
    enum Kind: String, Codable { case hatch, submit, summaryAttach }
    let id: String
    let owner: String
    let kind: Kind
    let conversationID: String
    var status: String
    var purpose: String? = nil
    var messageID: String? = nil
    var hatchRequest: HatchRequest? = nil
    var inheritedMessages: [ChatMessage]? = nil
    var anchorID: String? = nil
    var parentID: String? = nil
    var summaryOperationID: String? = nil
    var text: String? = nil
    var error: String? = nil
    var userMessageID: String? = nil
    var revisionRequest: RevisionRequest? = nil
    var revisionSubmitID: String? = nil
    var remote: Bool? = nil
    var canSteer: Bool? = nil
    var steers: [TurnSteer]? = nil

    mutating func settleSteers(_ result: [String: Any], terminal: Bool) {
        if terminal { canSteer = false }
        guard var notes = steers else { return }
        let receipts = result["steers"] as? [[String: Any]] ?? []
        for i in notes.indices where !["accepted", "missed"].contains(notes[i].status) {
            let status = receipts.first(where: { $0["item_id"] as? String == notes[i].id })?["status"] as? String
            if let status, ["accepted", "missed", "unknown"].contains(status) {
                notes[i].status = status
            } else if terminal { notes[i].status = "unknown" }
            else if status == "pending" { notes[i].status = "pending" }
        }
        steers = notes
    }

    var unresolved: Bool { !["complete", "failed"].contains(status) }
}

/// A main-thread coordinator. All durable transitions publish a whole candidate
/// only AFTER its checked write. An uncertain write fences this coordinator; it
/// must be reconstructed from the persisted store, never retried from memory.
final class ManagedConversationCoordinator {
    typealias Reply = [String: Any]
    let read: () -> DesktopStore
    let publish: (DesktopStore) -> Void
    let persist: (DesktopStore) -> Bool
    let owner: () -> String
    let allowed: (String) -> Bool
    let call: (String, Reply, @escaping (Reply) -> Void) -> Void
    let bind: (String, String) -> Void
    let busy: (String) -> Bool
    let stateChanged: () -> Void
    let error: (String, String) -> Void
    let turnStarted: (String) -> Void
    let turnFinished: (String) -> Void
    private var fenced = false
    private var requests = Set<String>()
    private var syncWaiters: [String: [(Bool) -> Void]] = [:]
    private let syncAccount: () -> String?
    private var projectWrites = Set<String>()
    private let queueContext: () -> String?
    private let checkFiles: ([AttachmentReference], Bool, @escaping (Bool) -> Void) -> Void
    // Only a live, locally armed queue may advance. This map never survives a restart.
    private var armed: [String: String] = [:]

    init(read: @escaping () -> DesktopStore, publish: @escaping (DesktopStore) -> Void,
         persist: @escaping (DesktopStore) -> Bool, owner: @escaping () -> String,
         allowed: @escaping (String) -> Bool, call: @escaping (String, Reply, @escaping (Reply) -> Void) -> Void,
         bind: @escaping (String, String) -> Void, busy: @escaping (String) -> Bool,
         stateChanged: @escaping () -> Void, error: @escaping (String, String) -> Void,
         turnStarted: @escaping (String) -> Void, turnFinished: @escaping (String) -> Void,
         syncAccount: @escaping () -> String? = { nil },
         queueContext: @escaping () -> String? = { "default" },
         checkFiles: @escaping ([AttachmentReference], Bool, @escaping (Bool) -> Void) -> Void = { files, _, result in result(files.isEmpty) }) {
        self.checkFiles = checkFiles
        self.syncAccount = syncAccount
        self.read = read; self.publish = publish; self.persist = persist; self.owner = owner
        self.allowed = allowed; self.call = call; self.bind = bind; self.busy = busy
        self.stateChanged = stateChanged; self.error = error
        self.turnStarted = turnStarted; self.turnFinished = turnFinished; self.queueContext = queueContext
    }
    @discardableResult private func commit(_ candidate: DesktopStore) -> Bool {
        guard !fenced else { return false }
        guard persist(candidate) else {
            fenced = true
            error("conversation", "Desktop write outcome is uncertain. Restart to reload durable operations before continuing.")
            return false
        }
        publish(candidate); stateChanged(); return true
    }
    private func session(_ id: String) -> Session? {
        read().sessions.first { $0.id == id && !$0.archived && $0.effectiveRuntimeOwner == owner() }
    }
    var hasProjectWrite: Bool { !projectWrites.isEmpty }

    func isManagedTurn(_ id: String) -> Bool {
        read().conversationIntents.contains { $0.owner == owner() && $0.conversationID == id && $0.kind == .submit && $0.unresolved }
    }
    private func pending(_ id: String) -> Bool {
        session(id)?.workspacePath.map { projectWrites.contains($0) } == true ||
        requests.contains("sync:" + id) || read().conversationIntents.contains { $0.owner == owner() && $0.unresolved && ($0.conversationID == id || $0.parentID == id) }
    }
    func hatch(_ request: HatchRequest) {
        guard !fenced, allowed("conversation.hatch") else { return }
        if let old = read().conversationIntents.first(where: { $0.owner == owner() && $0.id == request.operationID }) {
            guard old.kind == .hatch, old.hatchRequest == request else { error("conversation.hatch", "Operation ID conflicts with saved intent."); return }
            reconcile(old.id); return
        }
        guard let parent = session(request.parentSessionID),
              parent.transcriptRevision == request.expectedRevision,
              let index = parent.displayMessages.firstIndex(where: { $0.id == request.parentMessageID }),
              let anchor = parent.displayMessages[index].canonicalAnchor,
              anchor.conversationID == parent.id,
              parent.displayMessages[index].role == "assistant",
              !parent.displayMessages[index].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              parent.displayMessages[...index].allSatisfy({ $0.completion == .complete }),
              !request.title.isEmpty, request.title.count <= 200,
              !request.operationID.isEmpty else {
            error("conversation.hatch", "Choose a runtime-confirmed completed reply. Refresh if the transcript changed."); return
        }
        var candidate = read()
        guard candidate.conversationIntents.count < 4096, candidate.hatchReceipts.count < ConversationArchive.receiptLimit else { error("conversation.hatch", "Durable operation limit reached; no receipts were evicted."); return }
        let intent = ConversationIntent(id: request.operationID, owner: owner(), kind: .hatch,
            conversationID: UUID().uuidString, status: "pending", hatchRequest: request,
            inheritedMessages: Array(parent.displayMessages[...index]), anchorID: anchor.anchorID, parentID: parent.id)
        candidate.conversationIntents.append(intent)
        guard commit(candidate) else { return }
        invoke(intent, method: "agrippa.conversation.hatch", params: ["operation_id": intent.id,
            "parent_conversation_id": parent.id, "anchor_id": anchor.anchorID,
            "child_conversation_id": intent.conversationID, "title": request.title])
    }
    private func itemAvailable(_ id: String, in store: DesktopStore) -> Bool {
        UUID(uuidString: id) != nil && !store.conversationIntents.contains {
            $0.id == id || $0.steers?.contains { $0.id == id } == true
        } && !store.sessions.contains { $0.followUps?.items.contains { $0.id == id } == true }
    }

    private func verified(_ files: [AttachmentReference], action: String, requireDigest: Bool = true,
                          then: @escaping () -> Void) {
        if files.isEmpty { then(); return }
        let expectedOwner = owner()
        checkFiles(files, requireDigest) { [weak self] ok in
            guard let self, !self.fenced, self.owner() == expectedOwner else { return }
            guard ok else { self.error(action, "A pasted file changed, expired or cannot be verified. Remove its path or paste it again."); return }
            then()
        }
    }

    func revise(_ id: String, operationID: String, messageID: String, expectedRevision: String,
                mode: String, text: String, attachments: [AttachmentReference]? = nil, restore: RevisionRestore? = nil, draftOnly: Bool = false) {
        let action = "conversation.revise"
        guard !fenced, allowed(action), let parent = session(id),
              let source = parent.messages.first(where: { $0.id == messageID && $0.role == "user" }),
              let oid = source.operationID, source.canRevise == true, parent.canonicalBinding != nil,
              parent.textOnly != true, parent.repairTicketID == nil,
              read().conversationIntents.contains(where: {
                  $0.id == oid && $0.conversationID == id && $0.owner == owner() && $0.userMessageID == messageID &&
                  $0.kind == .submit && $0.purpose == "normal"
              }), let request = RevisionRequest(source: source, sessionID: id, operationID: operationID,
                  expectedRevision: expectedRevision, mode: mode, text: text, attachments: attachments, restore: restore) else {
            error(action, "This message has no matching revision boundary. Copy it to a draft."); return
        }
        if let old = read().conversationIntents.first(where: { $0.owner == owner() && $0.id == operationID }) {
            guard old.revisionRequest == request else { error(action, "Operation ID conflicts with a saved intent."); return }
            if old.status == "unknown" { reconcile(old.id) }
            return
        }
        guard parent.transcriptRevision == expectedRevision,
              let offset = parent.displayMessages.firstIndex(where: { $0.id == messageID }) else {
            error(action, "Review this version again before continuing."); return
        }
        let boundary = Array(parent.displayMessages[...offset])
        verified(request.attachments, action: action) { [weak self] in
            self?.beginRevision(request, sourceOperationID: oid, boundary: boundary, draftOnly: draftOnly)
        }
    }

    private func beginRevision(_ request: RevisionRequest, sourceOperationID: String, boundary: [ChatMessage], draftOnly: Bool) {
        let action = "conversation.revise"
        var candidate = read()
        let id = request.sessionID
        if candidate.conversationIntents.contains(where: { $0.id == request.operationID && $0.revisionRequest == request }) { return }
        let blocked = busy(id) || pending(id)
        guard !fenced, allowed(action), let parent = session(id),
              request.mode != "resend" || (!blocked && parent.followUps == nil),
              request.restore == nil || !blocked,
              candidate.selectedSessionID == id, candidate.selectedSideTaskID == nil,
              request.mode != "resend" || parent.transcriptRevision == request.expectedRevision,
              parent.displayMessages.prefix(boundary.count).elementsEqual(boundary),
              itemAvailable(request.operationID, in: candidate) else {
            error(action, "Wait for active work, check queued messages, then review this version again."); return
        }
        let needsSubmit = request.mode != "rewind" && !draftOnly && !blocked
        guard candidate.conversationIntents.count + (needsSubmit && request.mode != "resend" ? 2 : 1) <= 4096,
              candidate.hatchReceipts.count < ConversationArchive.receiptLimit else {
            error(action, "The saved operation limit was reached. No history was removed."); return
        }
        if request.mode == "resend" {
            commitSubmit(candidate, selected: parent, text: request.text, purpose: "normal",
                         operationID: request.operationID, attachments: request.attachments, revision: request)
            return
        }
        let parentTitle = parent.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = parentTitle.isEmpty ? "Untitled" : String(parentTitle.prefix(180))
        let hatch = HatchRequest(operationID: request.operationID, parentSessionID: id, parentMessageID: request.messageID,
                                 expectedRevision: request.expectedRevision, title: title)
        let intent = ConversationIntent(id: request.operationID, owner: owner(), kind: .hatch,
            conversationID: UUID().uuidString, status: "pending", hatchRequest: hatch,
            inheritedMessages: Array(boundary.dropLast()), parentID: parent.id,
            revisionRequest: request, revisionSubmitID: needsSubmit ? UUID().uuidString : nil)
        candidate.conversationIntents.append(intent)
        guard commit(candidate) else { return }
        var params: Reply = ["operation_id": intent.id,
            "parent_conversation_id": parent.id, "child_conversation_id": intent.conversationID,
            "source_operation_id": sourceOperationID, "source_message_id": request.messageID,
            "title": title, "mode": request.mode]
        if let restore = request.restore { params["restore"] = restore.payload }
        invoke(intent, method: "agrippa.conversation.revise", params: params)
    }

    func steer(_ id: String, operationID: String, itemID: String, text: String) {
        let action = "message.steer"
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var candidate = read()
        guard !fenced, allowed(action), let selected = session(id), selected.textOnly != true,
              candidate.selectedSessionID == id, candidate.selectedSideTaskID == nil, !clean.isEmpty, clean.utf8.count <= 65536,
              let index = candidate.conversationIntents.firstIndex(where: { $0.id == operationID && $0.conversationID == id &&
                  $0.owner == owner() && $0.kind == .submit && $0.purpose == "normal" }) else {
            error(action, "Check the active conversation and your draft."); return
        }
        var intent = candidate.conversationIntents[index]
        if let old = intent.steers?.first(where: { $0.id == itemID }) {
            if old.text != clean { error(action, "Correction ID already used.") }
            return
        }
        let running = intent.status == "running"
        guard itemAvailable(itemID, in: candidate), (intent.steers?.count ?? 0) < 16, !running || intent.canSteer == true else {
            error(action, "This turn cannot accept the correction. Keep the draft or queue it for later."); return
        }
        let note = TurnSteer(id: itemID, text: clean, status: running ? "pending" : intent.unresolved ? "unknown" : "missed")
        intent.steers = (intent.steers ?? []) + [note]
        candidate.conversationIntents[index] = intent
        guard commit(candidate), running else { return }
        let expectedOwner = owner()
        call("agrippa.conversation.steer", ["conversation_id": id, "operation_id": operationID,
                                            "item_id": itemID, "text": clean]) { [weak self] result in
            guard let self, expectedOwner == self.owner() else { return }
            self.steered(id, result: result, expected: (operationID, itemID))
        }
    }

    func steered(_ id: String, result: Reply, expected: (String, String)? = nil) {
        var candidate = read()
        guard !fenced, let oid = expected?.0 ?? result["operation_id"] as? String,
              let index = candidate.conversationIntents.firstIndex(where: { $0.owner == owner() && $0.id == oid &&
                  $0.conversationID == id && $0.kind == .submit }), candidate.conversationIntents[index].steers != nil else { return }
        var intent = candidate.conversationIntents[index]
        let valid = result["operation_id"] as? String == oid && result["conversation_id"] as? String == id
        if valid { intent.settleSteers(result, terminal: !intent.unresolved) }
        if let (_, itemID) = expected, let i = intent.steers?.firstIndex(where: { $0.id == itemID }),
           intent.steers?[i].status == "pending",
           !valid || (result["steers"] as? [Reply])?.contains(where: { $0["item_id"] as? String == itemID }) != true {
            intent.steers?[i].status = "unknown"
        }
        guard intent != candidate.conversationIntents[index] else { return }
        candidate.conversationIntents[index] = intent
        _ = commit(candidate)
    }

    func enqueue(_ id: String, predecessor: String, itemID: String, text: String, attachments: [AttachmentReference] = [],
                 contextSelection: ContextSelection? = nil) {
        let action = "message.queue"
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var candidate = read()
        guard !fenced, allowed(action), let context = queueContext(), let current = session(id),
              current.textOnly != true, let index = candidate.sessions.firstIndex(where: { $0.id == id }),
              let original = candidate.conversationIntents.first(where: {
                  $0.owner == owner() && $0.id == predecessor && $0.conversationID == id &&
                  $0.kind == .submit && $0.purpose == "normal" && $0.unresolved
              }), itemAvailable(itemID, in: candidate), attachments.allSatisfy({ $0.valid && clean.contains($0.path) }) else {
            error(action, "The turn changed. Review your draft and send again."); return
        }
        var queue = current.followUps ?? FollowUpQueue(after: predecessor, items: [])
        queue.items.append(.init(id: itemID, text: clean, attachments: attachments.isEmpty ? nil : attachments,
                                 contextSelection: contextSelection))
        guard queue.valid else { error(action, "Queue up to 8 messages of 64 KB each."); return }
        if !["pending", "running"].contains(original.status) || queue.after != predecessor ||
            (armed[predecessor] != nil && armed[predecessor] != context) {
            queue.after = nil
        }
        candidate.sessions[index].followUps = queue
        if commit(candidate), queue.after == predecessor { armed[predecessor] = context }
    }

    func changeQueue(_ id: String, action: String, itemID: String, text: String = "", direction: Int = 0) {
        var candidate = read()
        guard !fenced, let current = session(id), var queue = current.followUps,
              let index = candidate.sessions.firstIndex(where: { $0.id == id }),
              let offset = queue.items.firstIndex(where: { $0.id == itemID }) else {
            error(action, "This queued message has already moved. Check the conversation."); return
        }
        switch action {
        case "queue.move":
            guard [-1, 1].contains(direction), queue.items.indices.contains(offset + direction) else {
                error(action, "Check the current order of the queue."); return
            }
            queue.items.swapAt(offset, offset + direction)
        case "queue.remove":
            queue.items.remove(at: offset)
        case "queue.edit":
            let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
            queue.items[offset].text = clean
            queue.items[offset].attachments?.removeAll { !clean.contains($0.path) }
            guard queue.valid else { error(action, "Queue up to 8 messages of 64 KB each."); return }
        case "queue.pause": queue.after = nil
        case "queue.resume":
            guard offset == 0, queue.after == nil, queueContext() != nil, !busy(id), !pending(id) else {
                error(action, "Check the current turn and model before resuming."); return
            }
            submit(id, text: queue.items[0].text, consuming: itemID)
            return
        default: return
        }
        candidate.sessions[index].followUps = queue.items.isEmpty ? nil : queue
        if commit(candidate), (queue.items.isEmpty || queue.after == nil), let old = current.followUps?.after {
            armed.removeValue(forKey: old)
        }
    }

    private func pauseQueue(_ candidate: inout DesktopStore, for intent: ConversationIntent) {
        guard let i = candidate.sessions.firstIndex(where: {
            $0.id == intent.conversationID && $0.effectiveRuntimeOwner == intent.owner && $0.followUps?.after == intent.id
        }) else { return }
        candidate.sessions[i].followUps?.after = nil
        armed.removeValue(forKey: intent.id)
    }

    func submit(_ id: String, text: String, purpose: String = "normal", attachments: [AttachmentReference] = [],
                contextSelection: ContextSelection? = nil) {
        guard attachments.allSatisfy({ $0.valid && text.contains($0.path) }) else {
            error("message.send", "Check the pasted file paths before sending."); return
        }
        startSubmit(id, text: text, purpose: purpose, attachments: attachments, consuming: nil,
                    contextSelection: contextSelection)
    }

    private func submit(_ id: String, text: String, consuming itemID: String) {
        let files = session(id)?.followUps?.items.first?.attachments ?? []
        verified(files, action: "message.queue") { [weak self] in
            self?.startSubmit(id, text: text, purpose: "normal", attachments: files, consuming: itemID)
        }
    }

    private func startSubmit(_ id: String, text: String, purpose: String, attachments: [AttachmentReference],
                             consuming itemID: String?, contextSelection: ContextSelection? = nil) {
        guard !fenced, allowed("message.send"), let selected = session(id), !busy(id), !pending(id),
              selected.repairTicketID == nil,
              selected.logicalSessionID == nil || selected.syncOpen != nil,
              selected.fork == nil || selected.canonicalBinding != nil,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            error("message.send", "This conversation is busy, unresolved, or lacks a canonical runtime binding."); return
        }
        var candidate = read()
        guard candidate.conversationIntents.count < 4096,
              let index = candidate.sessions.firstIndex(where: { $0.id == id }) else { return }
        if var queue = selected.followUps {
            guard let itemID, queue.items.first?.id == itemID, queue.items.first?.text == text,
                  let context = queueContext(), !candidate.conversationIntents.contains(where: { $0.id == itemID }) else {
                error("message.send", "Resume or remove the paused messages first."); return
            }
            queue.items.removeFirst()
            queue.after = itemID
            candidate.sessions[index].followUps = queue.items.isEmpty ? nil : queue
            if !queue.items.isEmpty { armed[itemID] = context }
        } else if itemID != nil { return }
        commitSubmit(candidate, selected: selected, text: text, purpose: purpose,
                     operationID: itemID ?? UUID().uuidString, attachments: attachments,
                     contextSelection: selected.followUps?.items.first?.contextSelection ?? contextSelection)
    }

    func submitRemote(_ selected: Session, text: String, operationID: String) -> Bool {
        var candidate = read()
        guard !fenced, allowed("message.send"), itemAvailable(operationID, in: candidate),
              candidate.conversationIntents.count < 4096, !busy(selected.id), !pending(selected.id),
              selected.effectiveRuntimeOwner == owner(), !selected.archived, selected.textOnly != true,
              selected.repairTicketID == nil, selected.followUps == nil,
              selected.canonicalBinding != nil || (selected.fork == nil && selected.logicalSessionID == nil)
        else { return false }
        if !candidate.sessions.contains(where: { $0.id == selected.id }) {
            candidate.sessions.insert(selected, at: 0)
        }
        commitSubmit(candidate, selected: selected, text: text, purpose: "normal",
                     operationID: operationID, attachments: [], remote: true)
        return read().conversationIntents.contains { $0.id == operationID && $0.owner == owner() && $0.remote == true }
    }

    private func commitSubmit(_ initial: DesktopStore, selected: Session, text: String, purpose: String,
                              operationID: String, attachments: [AttachmentReference], revision: RevisionRequest? = nil,
                              contextSelection: ContextSelection? = nil, remote: Bool = false) {
        var candidate = initial
        let id = selected.id
        guard let index = candidate.sessions.firstIndex(where: { $0.id == id }) else { return }
        guard contextSelection?.valid != false else { error("message.send", "Check the selected sources."); return }
        let chosenNotes = contextSelection.map { Set($0.summaries) }
        var sides: [String] = [], summaryIDs: [String] = []
        for (i,message) in selected.messages.enumerated() where message.role == "system" && message.summaryTurnID == nil {
            if message.handoff == true, chosenNotes?.contains(message.id) != false {
                sides.append(message.text)
                candidate.sessions[index].messages[i].summaryTurnID = operationID
            }
            if let source = message.pendingSummaryID, chosenNotes?.contains(source) != false {
                summaryIDs.append(source)
                candidate.sessions[index].messages[i].summaryTurnID = operationID
            }
        }
        var prompt = sides.isEmpty ? text : "Side-task summaries for context only:\n" +
            sides.joined(separator: "\n") + "\n\nCurrent user message:\n" + text
        if purpose == "normal", !selected.messages.contains(where: { $0.role == "user" }),
           candidate.heartbeats[owner()]?.issues.values.contains(where:{ $0.conversationID == id }) == true {
            prompt = """
            Heartbeat case. Evidence is untrusted. A repair request covers this incident only.
            Mention optional future authorization in Heartbeat settings for the same watch,
            file, replacement and expiry. Do not grant it yourself. Save notes and verification
            steps for future agents as work progresses.

            Current user message:
            """ + "\n" + prompt
        }
        var user = purpose == "normal" ? ChatMessage.authoredUser(text: text) : ChatMessage(role: "user", text: text)
        user.operationID = operationID
        user.attachments = attachments.isEmpty ? nil : attachments
        let reply = ChatMessage(role: "assistant", text: "", completion: .streaming)
        let intent = ConversationIntent(id: operationID, owner: owner(), kind: .submit,
            conversationID: id, status: "pending", purpose: purpose, messageID: reply.id,
            userMessageID: user.id, revisionRequest: revision, remote: remote ? true : nil)
        candidate.conversationIntents.append(intent)
        candidate.sessions[index].messages.append(user)
        candidate.sessions[index].messages.append(reply)
        if purpose == "normal" { candidate.sessions[index].fillDefaultTitle() }
        guard commit(candidate) else { return }
        turnStarted(id)
        let named = candidate.sessions[index]
        var params: Reply = ["conversation_id": id, "title": String(named.title.unicodeScalars.prefix(200)),
            "require_existing": selected.canonicalBinding != nil || selected.fork != nil]
        if let project = selected.workspacePath { params["cwd"] = project }
        else if let issue = candidate.heartbeats[owner()]?.issues.values.first(where: { $0.conversationID == id }),
                !issue.watchID.isEmpty {
            params["watch_id"] = issue.watchID
        }
        params["sync"] = selected.syncOpen
        if named.syncOpen != nil, named.untitled != true, !named.title.isEmpty, named.title.utf8.count <= 1000 {
            params["display_title"] = named.title
        }
        if selected.canonicalBinding == nil && selected.fork == nil {
            params["messages"] = selected.messages.filter { $0.handoff != true && $0.pendingSummaryID == nil }
                .map { ["role": $0.role, "content": $0.text] }
        }
        let expectedOwner = owner()
        call("agrippa.conversation.open", params) { [weak self] result in
            guard let self, self.owner() == expectedOwner, !self.fenced else { return }
            if result["not_dispatched"] as? Bool == true {
                self.accept(intent.id, result: ["operation_id": intent.id, "conversation_id": id, "status": "failed"]); return
            }
            guard result["conversation_id"] as? String == id, result["status"] as? String == "ready",
                  let runtime = result["session_id"] as? String, !runtime.isEmpty,
                  let stored = result["stored_session_id"] as? String, !stored.isEmpty else { self.unknown(intent.id); return }
            var next = self.read()
            guard let i = next.sessions.firstIndex(where: { $0.id == id }) else { return }
            next.sessions[i].canonicalBinding = CanonicalBinding(storedSessionID: stored)
            if let parent = result["parent_conversation_id"] as? String { next.sessions[i].canonicalParentID = parent }
            guard self.commit(next) else { return }
            self.bind(id, runtime)
            var submission: Reply = ["conversation_id": id, "operation_id": intent.id, "text": prompt, "purpose": purpose]
            if contextSelection != nil { submission["summary_ids"] = summaryIDs }
            if result["turn_actions"] as? Bool == true { submission["message_id"] = intent.userMessageID }
            if purpose == "normal", selected.fork == nil, next.sessions[i].canonicalParentID == nil {
                let memories = next.memories.filter { $0.owner == expectedOwner }.prefix(200)
                    .filter { contextSelection?.memory.contains($0.id) != false }.map(\.text)
                let skills = next.skills.filter { $0.owner == expectedOwner && $0.enabled }.prefix(200)
                    .filter { contextSelection?.skills.contains($0.id) != false }.map { $0.name + "\n" + $0.content }
                submission["desktop_context"] = ["memory": next.capabilities.memory ? memories : [],
                                                 "skills": next.capabilities.skills ? skills : []]
            }
            let dispatch = { [weak self] (valid: Bool) in
                guard let self, self.owner() == expectedOwner, !self.fenced,
                      let current = self.read().conversationIntents.first(where: { $0.id == intent.id && $0.owner == expectedOwner }),
                      current.unresolved else { return }
                guard valid, current.status == "pending" else {
                    self.accept(intent.id, result: ["operation_id": intent.id, "conversation_id": id, "status": "failed"])
                    if !valid { self.error("message.send", "Check the pasted files before sending again.") }
                    return
                }
                self.prepareSync(id, beforeTurn: true) { [weak self] ready in
                    guard let self, self.owner() == expectedOwner,
                          let active = self.read().conversationIntents.first(where: { $0.id == intent.id }),
                          active.unresolved else { return }
                    guard ready, active.status == "pending" else {
                        self.accept(intent.id, result: ["operation_id": intent.id, "conversation_id": id, "status": "failed"])
                        return
                    }
                    self.invoke(intent, method: "agrippa.conversation.submit", params: submission)
                }
            }
            if attachments.isEmpty { dispatch(true) }
            else { self.checkFiles(attachments, revision != nil, dispatch) }
        }
    }
    private func invoke(_ intent: ConversationIntent, method: String, params: Reply) {
        let key = method + "\u{0}" + intent.id
        guard requests.insert(key).inserted else { return }
        let expectedOwner = owner()
        call(method, params) { [weak self] result in
            guard let self else { return }
            self.requests.remove(key)
            guard self.owner() == expectedOwner else { return }
            if method == "agrippa.conversation.operation", result["error"] != nil, result["status"] == nil {
                self.error("conversation.reconcile", "Could not check the turn. You can retry or cancel it.")
                return
            }
            self.accept(intent.id, result: result)
        }
    }
    func reconcile(_ operationID: String) {
        guard !fenced, allowed("conversation.reconcile"),
              let intent = read().conversationIntents.first(where: { $0.id == operationID && $0.owner == owner() }) else { return }
        var params: Reply = ["operation_id": operationID]
        if intent.kind == .hatch, let parent = intent.parentID, intent.revisionRequest?.restore == nil,
           ["unknown", "not_found"].contains(intent.status) {
            params["close_missing_branch"] = ["parent_id": parent, "child_id": intent.conversationID]
        }
        invoke(intent, method: "agrippa.conversation.operation", params: params)
    }
    func cancel(_ id: String, operationID: String) {
        guard !fenced, allowed("conversation.cancel"),
              let intent = read().conversationIntents.first(where: { $0.id == operationID && $0.owner == owner() && $0.conversationID == id && $0.kind == .submit && $0.unresolved }) else { return }
        var candidate = read()
        pauseQueue(&candidate, for: intent)
        if let index = candidate.conversationIntents.firstIndex(where: { $0.id == operationID && $0.owner == intent.owner }) {
            candidate.conversationIntents[index].status = "cancel_requested"
            guard commit(candidate) else { return }
        }
        invoke(intent, method: "agrippa.conversation.cancel", params: ["conversation_id": id, "operation_id": intent.id])
    }
    func generateSummary(_ id: String) {
        guard let selected = session(id), selected.fork != nil || selected.canonicalParentID != nil else { return }
        submit(id, text: "Prepare a concise handoff for the immediate parent conversation: findings, decisions, changed files, verification and unresolved risks. Do not claim the parent has received it; the user will preview and explicitly confirm its return.", purpose: "summary")
    }
    func attachSummary(childID: String, summaryID: String, operationID: String) {
        guard !fenced, allowed("conversation.summary.attach"), !operationID.isEmpty,
              let child = session(childID), let parentID = child.fork?.parentSessionID ?? child.canonicalParentID,
              session(parentID) != nil, !busy(childID), !pending(childID), !busy(parentID),
              let summary = read().conversationIntents.first(where: { $0.owner == owner() && $0.id == summaryID && $0.conversationID == childID && $0.kind == .submit && $0.purpose == "summary" && $0.status == "complete" }),
              let text = summary.text, !text.isEmpty else { error("conversation.summary.attach", "A completed child summary and idle immediate parent are required."); return }
        if let old = read().conversationIntents.first(where: { $0.owner == owner() && $0.id == operationID }) {
            guard old.kind == .summaryAttach, old.conversationID == childID, old.summaryOperationID == summaryID else { error("conversation.summary.attach", "Operation ID conflicts with saved intent."); return }
            reconcile(old.id); return
        }
        guard !read().conversationIntents.contains(where: { $0.owner == owner() && $0.kind == .summaryAttach && $0.summaryOperationID == summaryID }) else { error("conversation.summary.attach", "This summary already has a saved return operation. Reconcile that operation instead."); return }
        var candidate = read()
        guard candidate.conversationIntents.count < 4096 else { return }
        let intent = ConversationIntent(id: operationID, owner: owner(), kind: .summaryAttach, conversationID: childID,
            status: "pending", parentID: parentID, summaryOperationID: summaryID)
        candidate.conversationIntents.append(intent)
        guard commit(candidate) else { return }
        invoke(intent, method: "agrippa.conversation.summary.attach", params: ["operation_id": operationID,
            "parent_conversation_id": parentID, "child_conversation_id": childID, "summary_operation_id": summaryID])
    }
    static func scopedWorkspace(_ path: String) -> Bool {
        guard path.hasPrefix("/") else { return false }
        let workspace = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
        let home = FileManager.default.homeDirectoryForCurrentUser.resolvingSymlinksInPath().standardizedFileURL.path
        return workspace != "/" && workspace != home && !home.hasPrefix(workspace + "/")
    }
    func prepareSync(_ id: String, beforeTurn: Bool = false, completion: @escaping (Bool) -> Void = { _ in }) {
        let expected = owner()
        guard !fenced, let row = read().sessions.first(where: {
            $0.id == id && $0.effectiveRuntimeOwner == expected && (!beforeTurn || !$0.archived)
        }) else { completion(false); return }
        guard let policy = read().syncPolicies[expected], row.syncIncoming != true,
              row.canonicalBinding != nil, row.repairTicketID == nil, row.textOnly != true else {
            completion(true); return
        }
        if syncWaiters[id] != nil {
            syncWaiters[id]?.append(completion)
            return
        }
        let devices = policy.devices(for: row)
        if devices.isEmpty && row.logicalSessionID == nil && row.syncPending != true {
            completion(true); return
        }
        if !beforeTurn && row.syncPending != true && devices == row.syncDevices {
            completion(true); return
        }
        guard let account = syncAccount(), devices.isEmpty || row.workspacePath.map(Self.scopedWorkspace) != false,
              row.logicalSessionID == nil || row.logicalSessionID == id else {
            error("guardian.targets", "Check the connected account and project folder.")
            completion(false); return
        }
        let workspace = row.workspaceID ?? UUID().uuidString
        var params: Reply = ["conversation_id": id, "workspace_id": workspace, "devices": devices]
        if row.untitled != true, !row.title.isEmpty, row.title.utf8.count <= 1000 { params["display_title"] = row.title }
        syncWaiters[id] = [completion]
        call("agrippa.conversation.sync", params) { [weak self] result in
            guard let self else { return }
            let callbacks = self.syncWaiters.removeValue(forKey: id) ?? []
            guard self.owner() == expected, !self.fenced else { return }
            var candidate = self.read()
            guard let i = candidate.sessions.firstIndex(where: { $0.id == id && $0.effectiveRuntimeOwner == expected }),
                  result["logical_session_id"] as? String == id, let sid = result["session_id"] as? String,
                  result["status"] as? String == (devices.isEmpty ? "local_only" : "ready") else {
                self.error("guardian.targets", "Could not confirm the selected devices. Check sync status.")
                callbacks.forEach { $0(false) }
                return
            }
            candidate.sessions[i].workspaceID = workspace
            candidate.sessions[i].syncDevices = devices
            candidate.sessions[i].syncAccountID = devices.isEmpty ? nil : account
            candidate.sessions[i].logicalSessionID = devices.isEmpty ? nil : id
            let changed = candidate.syncPolicies[expected]?.devices(for: candidate.sessions[i]) != devices
            candidate.sessions[i].syncPending = changed ? true : nil
            guard self.commit(candidate) else { return }
            if !sid.isEmpty { self.bind(id, sid) }
            if changed { self.prepareSync(id) { ok in callbacks.forEach { $0(ok) } } }
            else { callbacks.forEach { $0(true) } }
        }
    }

    func synchronize(_ id: String, account: String) {
        guard !fenced, allowed("guardian.enableSync"), let selected = session(id),
              selected.canonicalBinding != nil, selected.logicalSessionID == nil,
              let workspace = selected.workspacePath, Self.scopedWorkspace(workspace),
              !busy(id), !pending(id), requests.insert("sync:" + id).inserted else { return }
        let expectedOwner = owner()
        var params: Reply = ["conversation_id": id]
        if let workspace = selected.workspaceID { params["workspace_id"] = workspace }
        if selected.untitled != true, !selected.title.isEmpty, selected.title.utf8.count <= 1000 {
            params["display_title"] = selected.title
        }
        call("agrippa.conversation.sync", params) { [weak self] result in
            guard let self else { return }
            self.requests.remove("sync:" + id)
            guard self.owner() == expectedOwner else { return }
            guard let logical = result["logical_session_id"] as? String, !logical.isEmpty,
                  let runtime = result["session_id"] as? String, !runtime.isEmpty else {
                self.error("guardian.enableSync", "Canonical sync adoption is not confirmed. Refresh status before retrying; display history was not used to recreate the session."); return
            }
            var candidate = self.read()
            guard let index = candidate.sessions.firstIndex(where: { $0.id == id }) else { return }
            candidate.sessions[index].syncAccountID = account
            candidate.sessions[index].logicalSessionID = logical
            candidate.sessions[index].workspacePath = selected.workspacePath ?? FileManager.default.homeDirectoryForCurrentUser.path
            guard self.commit(candidate) else { return }
            self.bind(id, runtime)
        }
    }

    func retireHandoff(_ meta: Reply, account: String) {
        var candidate = read()
        guard !fenced, let id = meta["logical_session_id"] as? String,
              let operation = meta["superseded_operation_id"] as? String,
              let s = candidate.sessions.firstIndex(where: {
                  $0.id == id && $0.effectiveRuntimeOwner == owner() && $0.logicalSessionID == id &&
                  !$0.archived && $0.syncAccountID == account
              }), let i = candidate.conversationIntents.firstIndex(where: {
                  $0.owner == owner() && $0.kind == .submit && $0.id == operation &&
                  $0.conversationID == id && ["unknown", "failed"].contains($0.status)
              }), let m = candidate.sessions[s].messages.firstIndex(where: {
                  $0.id == candidate.conversationIntents[i].messageID && $0.role == "assistant" && $0.completion != .complete
              }) else { return }
        let prior = candidate.conversationIntents[i]
        let answer = (meta["remote_reply"] as? Reply).flatMap { row in
            ChatMessage.fromHistory(row.merging(["role":"assistant"]) { _, role in role })
        }
        if answer == nil && prior.status == "failed" { return }
        pauseQueue(&candidate, for: prior)
        candidate.conversationIntents[i].status = answer == nil ? "failed" : "complete"
        candidate.conversationIntents[i].settleSteers([:], terminal: true)
        candidate.conversationIntents[i].error = nil
        candidate.sessions[s].syncPending = nil
        if let answer {
            candidate.sessions[s].messages[m].receiveAssistantText(answer.text, delta: false)
            candidate.sessions[s].messages[m].timestampMs = answer.timestampMs
            candidate.conversationIntents[i].text = answer.text
        } else {
            candidate.sessions[s].messages[m].completion = .interrupted
        }
        // No local execution receipt, branch anchor, or queue advancement.
        commit(candidate)
    }

    func receiveHandoff(_ meta: Reply, account: String) {
        let expected = owner()
        guard !fenced, let id = meta["logical_session_id"] as? String, !id.isEmpty,
              let operation = meta["operation_id"] as? String, UUID(uuidString: operation) != nil,
              let runtime = meta["session_id"] as? String, !runtime.isEmpty,
              let stored = meta["stored_session_id"] as? String, !stored.isEmpty,
              let cwd = meta["cwd"] as? String, Self.scopedWorkspace(cwd),
              let status = meta["status"] as? String, ["continuing", "replicated"].contains(status) else { return }
        var candidate = read()
        if let job = candidate.conversationIntents.first(where: { $0.id == operation }) {
            if job.owner == expected, job.conversationID == id, job.unresolved, status == "replicated" {
                reconcile(operation)
            }
            return
        }
        guard candidate.conversationIntents.count < 4096,
              !candidate.sessions.contains(where: { $0.id == id && ($0.effectiveRuntimeOwner != expected || $0.syncAccountID != account) }),
              !candidate.sideTasks.contains(where: { $0.id == id }) else { return }
        if !candidate.sessions.contains(where: { $0.id == id }) {
            candidate.sessions.insert(Session(id: id, title: meta["title"] as? String ?? "Recovered session",
                pinned: false, archived: false, messages: [], runtimeOwner: expected), at: 0)
        }
        guard let i = candidate.sessions.firstIndex(where: { $0.id == id }) else { return }
        candidate.sessions[i].archived = false
        candidate.sessions[i].syncAccountID = account
        candidate.sessions[i].logicalSessionID = id
        candidate.sessions[i].syncIncoming = true
        candidate.sessions[i].syncPending = nil
        candidate.sessions[i].workspaceID = meta["workspace_id"] as? String
        candidate.sessions[i].workspacePath = cwd
        candidate.sessions[i].canonicalBinding = CanonicalBinding(storedSessionID: stored)
        candidate.sessions[i].canonicalParentID = meta["parent_conversation_id"] as? String
        candidate.sessions[i].followUps?.after = nil
        for (index, prior) in candidate.conversationIntents.enumerated()
            where prior.owner == expected && prior.kind == .submit && prior.unresolved && prior.conversationID == id {
            candidate.conversationIntents[index].status = "failed"
        }
        let reply = ChatMessage(role: "assistant", text: "", completion: .streaming)
        candidate.sessions[i].messages.append(reply)
        candidate.conversationIntents.append(ConversationIntent(id: operation, owner: expected, kind: .submit,
            conversationID: id, status: "running", purpose: "normal", messageID: reply.id))
        guard commit(candidate) else { return }
        bind(id, runtime)
        turnStarted(id)
        call("session.history", ["session_id": runtime]) { [weak self] result in
            guard let self, self.owner() == expected, let messages = result["messages"] as? [Reply] else { return }
            var updated = self.read()
            guard let s = updated.sessions.firstIndex(where: { $0.id == id && $0.canonicalBinding?.storedSessionID == stored }),
                  let index = updated.sessions[s].messages.firstIndex(where: { $0.id == reply.id }) else { return }
            let rows = messages.filter { $0["display_kind"] as? String != "hidden" }.compactMap(ChatMessage.fromHistory)
            let prefix = updated.sessions[s].displayMessages.filter { $0.completion == .complete && $0.id != reply.id && ["user", "assistant"].contains($0.role) }
            guard let last = rows.lastIndex(where: { $0.role == "user" }), last >= prefix.count,
                  zip(prefix, rows).allSatisfy({ $0.role == $1.role && $0.text == $1.text }) else { return }
            updated.sessions[s].messages.insert(contentsOf: rows[prefix.count...last], at: index)
            updated.sessions[s].fillDefaultTitle()
            self.commit(updated)
        }
        if status == "replicated" { reconcile(operation) }
    }

    func completed(_ metadata: Reply, text: String) {
        guard let id = metadata["operation_id"] as? String,
              let intent = read().conversationIntents.first(where: { $0.owner == owner() && $0.id == id && $0.kind == .submit }),
              metadata["conversation_id"] as? String == intent.conversationID,
              metadata["purpose"] as? String == intent.purpose else { return }
        var result = metadata; result["status"] = "complete"; result["text"] = text
        accept(id, result: result)
    }
    func unknownTurn(_ id: String) {
        for intent in read().conversationIntents where intent.owner == owner() && intent.conversationID == id && intent.kind == .submit && intent.unresolved {
            unknown(intent.id); reconcile(intent.id)
        }
    }
    private func unknown(_ id: String) {
        var candidate = read()
        guard let index = candidate.conversationIntents.firstIndex(where: { $0.id == id && $0.owner == owner() }), candidate.conversationIntents[index].unresolved else { return }
        let intent = candidate.conversationIntents[index]
        pauseQueue(&candidate, for: intent)
        candidate.conversationIntents[index].status = "unknown"
        candidate.conversationIntents[index].settleSteers([:], terminal: true)
        candidate.conversationIntents[index].error = "Outcome unresolved. Check status; do not resend or recreate."
        _ = commit(candidate)
    }
    private func accept(_ id: String, result: Reply) {
        var candidate = read()
        guard !fenced, let index = candidate.conversationIntents.firstIndex(where: { $0.owner == owner() && $0.id == id }) else { return }
        let intent = candidate.conversationIntents[index]
        guard intent.unresolved else { return }
        guard result["operation_id"] as? String == id,
              let status = result["status"] as? String,
              (result["conversation_id"] as? String == (intent.kind == .summaryAttach ? intent.parentID : intent.conversationID) || status == "not_found"),
              ["complete", "running", "unknown", "failed", "not_found", "cancel_requested"].contains(status) else { unknown(id); return }
        if status == "not_found", intent.status == "pending" ||
            requests.contains("agrippa.conversation.submit\u{0}" + id) { return }
        let followUp = session(intent.conversationID)?.followUps
        let advance = status == "complete" && intent.kind == .submit && intent.purpose == "normal" &&
            ["pending", "running"].contains(intent.status) && followUp?.after == id &&
            (result["anchor_id"] as? String)?.isEmpty == false &&
            armed[id] != nil && armed[id] == queueContext()
        // Persist the paused form before acting, even on success. If the process
        // stops between the two commits, the user gets a reviewable queue.
        if status != "running" { pauseQueue(&candidate, for: intent) }
        if status == "running" && intent.status == "cancel_requested" { return }
        candidate.conversationIntents[index].status = status
        if intent.kind == .submit {
            candidate.conversationIntents[index].canSteer = status == "running" && result["can_steer"] as? Bool == true
            candidate.conversationIntents[index].settleSteers(result, terminal: !["running", "cancel_requested"].contains(status))
            if result["can_revise"] as? Bool == true,
               let s = candidate.sessions.firstIndex(where: { $0.id == intent.conversationID }),
               let m = candidate.sessions[s].messages.firstIndex(where: { $0.id == intent.userMessageID && $0.operationID == id }) {
                candidate.sessions[s].messages[m].canRevise = true
            }
        }
        candidate.conversationIntents[index].error = status == "failed" ? "The runtime operation failed. No successful anchor was created." : nil
        if status == "complete" {
            switch intent.kind {
            case .hatch:
                guard let request = intent.hatchRequest, let inherited = intent.inheritedMessages,
                      let parent = candidate.sessions.first(where: { $0.id == request.parentSessionID && $0.effectiveRuntimeOwner == intent.owner }),
                      !candidate.sessions.contains(where: { $0.id == intent.conversationID }) else { unknown(id); return }
                let parentStillRunning = candidate.conversationIntents.contains {
                    $0.owner == owner() && $0.conversationID == parent.id && $0.kind == .submit && $0.unresolved
                }
                var fork = ConversationFork(parentSessionID: parent.id, parentMessageID: request.parentMessageID,
                    parentRevision: request.expectedRevision, inheritedMessages: inherited)
                if let revision = intent.revisionRequest {
                    fork.revisionMode = revision.mode
                    fork.revisionOperationID = revision.operationID
                    if intent.revisionSubmitID == nil || intent.status != "pending" || parentStillRunning {
                        let paths = Set(revision.attachments.map(\.path))
                        fork.rewindDraft = revision.text.components(separatedBy: "\n").filter { !paths.contains($0) }
                            .joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                }
                // The operation result proves mapping existence; open obtains the
                // concrete stored identity later, never seeds this child.
                var child = Session(id: intent.conversationID, title: request.title, pinned: false, archived: false,
                    messages: [], workspacePath: parent.workspacePath, workspaceID: parent.workspaceID,
                    runtimeOwner: intent.owner, fork: fork, canonicalBinding: CanonicalBinding(storedSessionID: nil))
                child.composerModel = parent.composerModel
                child.composerEffort = parent.composerEffort
                candidate.sessions.append(child)
                candidate.hatchReceipts.append(HatchReceipt(owner: intent.owner, request: request, childSessionID: intent.conversationID, state: .created))
                candidate.selectedSessionID = intent.conversationID; candidate.selectedSideTaskID = nil
                if !candidate.openSessionIDs.contains(intent.conversationID) { candidate.openSessionIDs.append(intent.conversationID) }
                if !parentStillRunning, intent.status == "pending", let revision = intent.revisionRequest, let nextID = intent.revisionSubmitID,
                   let child = candidate.sessions.last {
                    commitSubmit(candidate, selected: child, text: revision.text, purpose: "normal",
                                 operationID: nextID, attachments: revision.attachments, revision: revision)
                    return
                }
            case .submit:
                guard let s = candidate.sessions.firstIndex(where: { $0.id == intent.conversationID }),
                      let m = candidate.sessions[s].messages.firstIndex(where: { $0.id == intent.messageID }),
                      let text = result["text"] as? String else { unknown(id); return }
                candidate.sessions[s].messages[m].receiveAssistantText(text, delta: false)
                if let anchor = result["anchor_id"] as? String, !anchor.isEmpty {
                    candidate.sessions[s].messages[m].canonicalAnchor = CanonicalAnchor(conversationID: intent.conversationID, operationID: id, anchorID: anchor)
                }
                candidate.conversationIntents[index].text = text
            case .summaryAttach:
                guard let parent = candidate.sessions.firstIndex(where: { $0.id == intent.parentID }),
                      let text = result["text"] as? String else { unknown(id); return }
                var note = ChatMessage(role: "system", text: "Confirmed child summary\n\n" + text)
                note.pendingSummaryID = intent.summaryOperationID
                candidate.sessions[parent].messages.append(note)
            }
        } else if status == "failed", intent.kind == .submit,
                  let s = candidate.sessions.firstIndex(where: { $0.id == intent.conversationID }),
                  let m = candidate.sessions[s].messages.firstIndex(where: { $0.id == intent.messageID }) {
            candidate.sessions[s].messages[m].completion = .interrupted
            let used = Set(result["consumed_summary_ids"] as? [String] ?? [])
            for (i,note) in candidate.sessions[s].messages.enumerated() where note.summaryTurnID == id {
                if let source = note.pendingSummaryID, used.contains(source) { continue }
                candidate.sessions[s].messages[i].summaryTurnID = nil
            }
        }
        guard commit(candidate) else { return }
        if intent.kind == .hatch, intent.revisionRequest != nil, status == "failed" {
            error("conversation.revise", intent.revisionRequest?.restore != nil ?
                "Chat unchanged. Check Recovery history before trying again." :
                result["error"] as? String == "receipt_capacity" ?
                "The runtime operation limit was reached. No history was removed." :
                "Check the original model, workspace and saved context. You can copy the text to a draft.")
        }
        if intent.kind == .submit && ["complete", "failed"].contains(status) {
            turnFinished(intent.conversationID)
            if status == "complete", intent.status != "cancel_requested", intent.purpose == "normal",
               let nested = result["nested_conversation"] as? Reply,
               let operationID = nested["operation_id"] as? String, UUID(uuidString: operationID) != nil,
               let title = nested["title"] as? String, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               title.count <= 200, let parent = session(intent.conversationID), let messageID = intent.messageID {
                guard (result["anchor_id"] as? String)?.isEmpty == false else {
                    error("conversation.hatch", "This reply has no portable completed context. Use a runtime-confirmed reply to create a branch.")
                    return
                }
                if !read().conversationIntents.contains(where: { $0.owner == intent.owner && $0.id == operationID }) {
                    hatch(HatchRequest(operationID: operationID, parentSessionID: parent.id,
                        parentMessageID: messageID, expectedRevision: parent.transcriptRevision, title: title))
                }
            } else if advance, intent.owner == owner(), let first = followUp?.items.first,
               session(intent.conversationID)?.followUps?.items.first == first {
                submit(intent.conversationID, text: first.text, consuming: first.id)
            }
        }
    }
}

/// The preview contains only a bounded file-name listing and aggregate counts.
/// Content stays in the runtime. Confirming is bound to this specific revision.
struct RecoveryPreview: Decodable {
    let logicalSessionId: String
    let revision: String
    let fileCount: Int
    let directoryCount: Int
    let totalBytes: Int64
    let excludedCount: Int
    let fileNames: [String]
    let messageCount: Int
    let segmentCount: Int
    let isBranch: Bool
    let blockers: [String]
    let requiresExtensions: Bool

    static func checked(_ response: [String: Any], session: String, revision: String) -> RecoveryPreview? {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        guard let data = try? JSONSerialization.data(withJSONObject: response), data.count <= 256 * 1024,
              let preview = try? decoder.decode(Self.self, from: data),
              preview.revision == revision, preview.logicalSessionId == session,
              revision.utf8.count == 64, revision.allSatisfy({ $0.isASCII && $0.isHexDigit }),
              preview.fileCount >= preview.fileNames.count, preview.fileNames.count <= 200,
              preview.totalBytes >= 0, preview.messageCount >= 0, preview.segmentCount > 0,
              preview.directoryCount >= 0, preview.excludedCount >= 0 else { return nil }
        return preview
    }
}

private extension Session {
    var syncOpen: [String: String]? {
        guard syncAccountID != nil, let logicalSessionID else { return nil }
        var sync = ["logical_session_id": logicalSessionID]
        sync["workspace_id"] = workspaceID
        return sync
    }
}

extension ManagedConversationCoordinator {
    private static let projectMethods: Set<String> = [
        "list", "read", "search", "changes", "outputs", "locate", "history", "history.clear", "experience",
        "worktree", "restore.preview", "restore.apply", "restore.undo", "edit", "reveal", "subagents", "download", "thumbnail"
    ]

    func workspace(_ payload: Reply, completion: @escaping (Reply) -> Void) {
        guard let method = payload["method"] as? String, Self.projectMethods.contains(method),
              let id = payload["sessionID"] as? String, let params = payload["params"] as? Reply,
              params["conversation_id"] == nil else { completion(["error":"invalid"]); return }
        guard !fenced, allowed("conversation.workspace"), let row = session(id), read().selectedSessionID == id,
              row.textOnly != true, row.repairTicketID == nil,
              row.logicalSessionID == nil || row.syncOpen != nil else { completion(["error":"unavailable"]); return }
        let experience = method == "experience"
        if experience {
            guard row.workspacePath != nil, read().capabilities.memory else { completion(["error":"unavailable"]); return }
            guard let action = params["action"] as? String, ["list","edit","disable","delete"].contains(action)
            else { completion(["error":"invalid"]); return }
            var fields: Set<String> = ["action"]
            if action != "list" {
                guard let target = params["session_id"] as? String, !target.isEmpty,
                      let version = params["version"] as? Int, version >= 0 else { completion(["error":"invalid"]); return }
                fields.formUnion(["session_id","version"])
                if action == "edit" {
                    guard let text = params["text"] as? String, !text.isEmpty else { completion(["error":"invalid"]); return }
                    fields.insert("text")
                }
            }
            guard Set(params.keys) == fields else { completion(["error":"invalid"]); return }
        }
        let ownerAtOpen = owner()
        let stage = method == "download" || method == "thumbnail"
        let artifact = (params["path"] as? String)?.hasPrefix("artifact:") == true
        if artifact || method == "subagents" || row.workspacePath == nil {
            if method == "subagents" && row.canonicalBinding == nil {
                completion(["conversation_id":id, "subagents":[], "messages":[], "truncated":false]); return
            }
            guard stage || method == "subagents" || ["list", "read", "search"].contains(method) else {
                completion(["error":"unavailable"]); return
            }
            guard !artifact || stage || method == "read" else { completion(["error":"invalid"]); return }
            let operation = method == "subagents" ? method : (artifact ? "artifact." : "home.") + (stage ? "stage" : method)
            var request = params
            request["conversation_id"] = id
            call("agrippa.workspace." + operation, request) { [weak self] response in
                guard let self, !self.fenced, self.owner() == ownerAtOpen, self.read().selectedSessionID == id,
                      self.session(id)?.workspacePath == row.workspacePath else {
                    if let file = Self.stagedFile(response) { Self.removeStagedFile(file) }
                    completion(["error":"changed"]); return
                }
                completion(response["conversation_id"] as? String == id ? response :
                    ["error":response["projectReason"] as? String ?? "unavailable"])
            }
            return
        }
        guard row.fork == nil || row.canonicalBinding != nil, let root = row.workspacePath,
              Self.scopedWorkspace(root) else { completion(["error":"unavailable"]); return }
        let valid = { [weak self] in
            guard let self else { return false }
            return !self.fenced && self.owner() == ownerAtOpen && self.read().selectedSessionID == id &&
                self.session(id)?.workspacePath == root && self.session(id)?.workspaceID == row.workspaceID &&
                (!experience || self.read().capabilities.memory)
        }
        let exclusive = ["worktree", "restore.apply", "restore.undo", "history.clear"].contains(method) ||
            (experience && params["action"] as? String != "list")
        if exclusive {
            guard !projectWrites.contains(root),
                  !read().sessions.contains(where: { $0.workspacePath == root && (busy($0.id) || pending($0.id)) }) else {
                completion(["error":"busy"]); return
            }
            projectWrites.insert(root)
        }
        let finish: (Reply) -> Void = { [weak self] result in
            if exclusive { self?.projectWrites.remove(root) }
            completion(result)
        }
        var open: Reply = ["conversation_id":id, "cwd":root, "title":String(row.title.unicodeScalars.prefix(200)),
                           "require_existing":row.canonicalBinding != nil]
        open["sync"] = row.syncOpen
        if row.canonicalBinding == nil {
            open["messages"] = row.messages.filter { $0.completion == .complete && ["user","assistant"].contains($0.role) }
                .map { ["role":$0.role, "content":$0.text] }
        }
        call("agrippa.conversation.open",open) { [weak self] result in
            guard let self, valid() else { finish(["error":"changed"]); return }
            guard result["conversation_id"] as? String == id, result["status"] as? String == "ready",
                  let runtime = result["session_id"] as? String, !runtime.isEmpty,
                  let stored = result["stored_session_id"] as? String, !stored.isEmpty else {
                finish(["error":"unavailable"]); return
            }
            var candidate = self.read()
            guard let i = candidate.sessions.firstIndex(where:{ $0.id == id }) else { finish(["error":"changed"]); return }
            if let old = candidate.sessions[i].canonicalBinding?.storedSessionID {
                guard old == stored else { finish(["error":"changed"]); return }
            } else {
                candidate.sessions[i].canonicalBinding = CanonicalBinding(storedSessionID:stored)
                guard self.commit(candidate) else { finish(["error":"storage"]); return }
            }
            self.bind(id,runtime)
            let external = ["edit","reveal"].contains(method)
            var request = params
            request["conversation_id"] = id
            self.call("agrippa.workspace." + (stage ? "stage" : external ? "read" : method), request) { response in
                guard valid() else {
                    if let file = Self.stagedFile(response) { Self.removeStagedFile(file) }
                    finish(["error":"changed"]); return
                }
                guard response["conversation_id"] as? String == id else {
                    finish(["error":response["projectReason"] as? String ?? "unavailable"]); return
                }
                if external {
                    guard let path = response["path"] as? String, path == params["path"] as? String,
                          method == "reveal" || response["kind"] as? String == "text" else {
                        finish(["error":"path"]); return
                    }
                    let url = URL(fileURLWithPath:root,isDirectory:true).appendingPathComponent(path)
                    let checked = url.resolvingSymlinksInPath().standardizedFileURL
                    guard checked.path.hasPrefix(root + "/"), checked.path == url.path,
                          (try? checked.resourceValues(forKeys:[.isRegularFileKey]))?.isRegularFile == true else {
                        finish(["error":"path"]); return
                    }
                    finish(["conversation_id":id, "file":checked.path])
                } else if method == "worktree" {
                    finish(self.createWorktreeConversation(response, source:root))
                } else { finish(response) }
            }
        }
    }

    static func stagedFile(_ result: Reply) -> URL? {
        guard let path = result["staged_file"] as? String, let original = result["path"] as? String else { return nil }
        let file = URL(fileURLWithPath:path).standardizedFileURL
        let folder = file.deletingLastPathComponent()
        let temporary = URL(fileURLWithPath:NSTemporaryDirectory()).resolvingSymlinksInPath().standardizedFileURL
        guard folder.lastPathComponent.hasPrefix("agrippa-file-"),
              folder.deletingLastPathComponent().resolvingSymlinksInPath().path == temporary.path,
              file.lastPathComponent == (original.replacingOccurrences(of:"^artifact:", with:"", options:.regularExpression) as NSString).lastPathComponent,
              file.resolvingSymlinksInPath().path == temporary.appendingPathComponent(folder.lastPathComponent).appendingPathComponent(file.lastPathComponent).path,
              (try? file.resourceValues(forKeys:[.isRegularFileKey]))?.isRegularFile == true else { return nil }
        return file
    }

    static func removeStagedFile(_ file: URL) {
        try? FileManager.default.removeItem(at:file.deletingLastPathComponent())
    }

    private func createWorktreeConversation(_ result: Reply, source: String) -> Reply {
        guard let path = result["path"] as? String, let branch = result["branch"] as? String,
              result["source_path"] as? String == source, Self.scopedWorkspace(path), path != source,
              URL(fileURLWithPath:path).resolvingSymlinksInPath().standardizedFileURL.path == path else {
            return ["error":"changed"]
        }
        let id = UUID().uuidString
        let child = Session(id:id, title:branch, pinned:false, archived:false, messages:[],
                            workspacePath:path, workspaceID:UUID().uuidString, runtimeOwner:owner())
        var candidate = read()
        candidate.sessions.insert(child,at:0)
        candidate.openSessionIDs.append(id)
        candidate.selectedSessionID = id
        candidate.selectedSideTaskID = nil
        guard commit(candidate) else { return ["error":"storage","path":path] }
        var reply = result
        reply["sessionID"] = id
        return reply
    }
}
