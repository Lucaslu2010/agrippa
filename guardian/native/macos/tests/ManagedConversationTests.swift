import Foundation

@main struct ManagedConversationTests {
    static func require(_ value: @autoclosure () -> Bool, _ message: String) {
        if !value() { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }
    }
    final class Fixture {
        var store = DesktopStore.defaultValue
        var durable: DesktopStore?
        var writes = 0, failSave = false, starts = 0, finishes = 0
        var route: String? = "primary"
        var profile = "local", errors: [String] = [], busyIDs = Set<String>()
        var requests: [(String, [String: Any], ([String: Any]) -> Void)] = []
        var bindings: [(String, String)] = []
        lazy var manager = ManagedConversationCoordinator(read: { self.store }, publish: { self.store = $0 },
            persist: { candidate in
                self.writes += 1
                if self.failSave { return false }
                self.durable = candidate; return true
            }, owner: { self.profile }, allowed: { _ in true },
            call: { self.requests.append(($0, $1, $2)) }, bind: { self.bindings.append(($0, $1)) },
            busy: { self.busyIDs.contains($0) }, stateChanged: {}, error: { self.errors.append($0 + ": " + $1) },
            turnStarted: { _ in self.starts += 1 }, turnFinished: { _ in self.finishes += 1 }, queueContext: { self.route })
        init() {
            var message = ChatMessage(id: "reply", role: "assistant", text: "Canonical completed reply")
            message.canonicalAnchor = CanonicalAnchor(conversationID: "main", operationID: "original", anchorID: "canonical-anchor")
            store.sessions[0].messages = [ChatMessage(id: "user", role: "user", text: "Original question"), message]
            store.sessions[0].canonicalBinding = CanonicalBinding(storedSessionID: "stored-parent")
            store.sessions[0].workspacePath = "/synthetic/project"
        }
        func request(_ oid: String = "hatch-1") -> HatchRequest {
            HatchRequest(operationID: oid, parentSessionID: "main", parentMessageID: "reply", expectedRevision: store.sessions[0].transcriptRevision, title: "Child")
        }
        func result(_ request: (String, [String: Any], ([String: Any]) -> Void), status: String = "complete", text: String? = nil, conversation: String? = nil) {
            var reply: [String: Any] = ["operation_id": request.1["operation_id"]!, "status": status,
                "conversation_id": conversation ?? (request.1["child_conversation_id"] as? String ?? request.1["conversation_id"] as? String ?? "")]
            if let text { reply["text"] = text }
            request.2(reply)
        }
        @discardableResult func child() -> String {
            manager.hatch(request())
            let call = requests.last!
            let child = call.1["child_conversation_id"] as! String
            result(call)
            return child
        }
        func openReply(_ id: String) {
            requests.last!.2(["conversation_id": id, "session_id": "runtime-" + id, "stored_session_id": "stored-" + id, "status": "ready"])
        }
    }
    static func hatchAndReconcile() throws {
        let f = Fixture()
        // Use this fixture's actual revision, not an ordinal or a display index.
        let original = f.request()
        f.manager.hatch(original)
        require(f.requests.count == 1 && f.requests[0].0 == "agrippa.conversation.hatch", "Hatch called an execution API")
        let intent = f.store.conversationIntents[0]
        require(f.durable?.conversationIntents.first == intent && f.store.sessions.count == 1, "Hatch was sent before durable intent or exposed child early")
        require(intent.inheritedMessages?.last?.id == "reply", "Frozen display provenance missing")
        f.store.sessions[0].messages.append(ChatMessage(role: "user", text: "Later parent display"))
        f.requests[0].2(["error": "timeout"])
        require(f.store.conversationIntents[0].status == "unknown" && f.store.sessions.count == 1, "Timeout claimed success")
        f.store = try DesktopStore.loading(JSONEncoder().encode(f.durable!)).value
        f.manager.hatch(original)
        require(f.requests.last!.0 == "agrippa.conversation.operation", "Replayed hatch dispatched a second create")
        let query = f.requests.last!
        query.2(["operation_id": original.operationID, "conversation_id": intent.conversationID, "status": "complete"])
        require(f.store.sessions.count == 2 && f.store.hatchReceipts.count == 1, "Reconciled child/receipt not published together")
        let child = f.store.sessions[1]
        require(child.id == intent.conversationID && child.messages.isEmpty && child.fork?.inheritedMessages.count == 2 && child.canonicalBinding != nil, "Hatch copied future work or omitted canonical mapping")
        require(f.store.selectedSessionID == child.id && f.starts == 0, "Hatch submitted a prompt or failed to focus confirmed child")
        f.manager.reconcile(original.operationID)
        f.result(f.requests.last!, conversation: child.id)
        require(f.store.sessions.count == 2 && f.store.hatchReceipts.count == 1, "Completed replay duplicated child")
        print("PASS managed hatch persists intent, freezes prefix, reconciles same ID and never submits")
    }
    static func guardsAndFence() {
        let f = Fixture()
        f.store.sessions[0].messages[1].canonicalAnchor = nil
        f.manager.hatch(f.request())
        require(f.requests.isEmpty && f.store.conversationIntents.isEmpty, "Unanchored display reply reached runtime")
        let failed = Fixture(); failed.failSave = true
        failed.manager.hatch(failed.request())
        failed.failSave = false; failed.manager.hatch(failed.request())
        require(failed.requests.isEmpty && failed.store.conversationIntents.isEmpty && failed.errors.count > 0, "Uncertain persistence did not fence coordinator")
        let busy = Fixture(); busy.busyIDs.insert("main")
        busy.manager.hatch(busy.request())
        require(busy.requests.isEmpty, "Busy parent hatched")
        let stale = Fixture(), r = Fixture().request()
        stale.manager.hatch(r)
        require(stale.requests.isEmpty, "Wrong revision hatched")
        let foreign = Fixture(); foreign.profile = "foreign"
        foreign.manager.hatch(foreign.request())
        require(foreign.requests.isEmpty, "Cross-profile hatch accepted")
        let workspace = Fixture(); workspace.store.sessions[0].workspacePath = nil
        workspace.manager.synchronize("main", account: "synthetic")
        workspace.store.sessions[0].workspacePath = FileManager.default.homeDirectoryForCurrentUser.path
        workspace.manager.synchronize("main", account: "synthetic")
        workspace.store.sessions[0].workspacePath = "/"
        workspace.manager.synchronize("main", account: "synthetic")
        require(workspace.requests.isEmpty, "Unselected or home/root workspace was silently synchronized")
        print("PASS canonical anchor/revision/busy/profile guards, scoped-sync workspace and uncertain-write fence")
    }
    static func submitCompletionAndCancel() throws {
        let f = Fixture(), child = f.child()
        f.manager.submit(child, text: "New child prompt")
        let open = f.requests.last!
        require(open.0 == "agrippa.conversation.open" && open.1["messages"] == nil && open.1["require_existing"] as? Bool == true, "Canonical child was reconstructed from display text")
        let intent = f.store.conversationIntents.last!
        require(f.durable?.conversationIntents.last?.id == intent.id && f.starts == 1, "Submit journal not durable before open")
        f.openReply(child)
        let submit = f.requests.last!
        require(submit.0 == "agrippa.conversation.submit" && submit.1["operation_id"] as? String == intent.id, "Submit lost persisted operation ID")
        f.manager.cancel(child, operationID: intent.id)
        let cancel = f.requests.last!
        require(cancel.0 == "agrippa.conversation.cancel" && cancel.1["conversation_id"] as? String == child, "Cancel stopped wrong conversation")
        f.result(cancel, status: "cancel_requested", conversation: child)
        require(f.finishes == 0 && f.store.conversationIntents.last?.status == "cancel_requested", "Cancel acknowledgement claimed terminal/rollback")
        f.store.selectedSessionID = "main"
        f.manager.completed(["operation_id": intent.id, "conversation_id": child, "purpose": "normal", "anchor_id": "child-anchor"], text: "Exact child final")
        require(f.finishes == 1 && f.store.sessions[0].messages.last?.text == "Canonical completed reply", "Completion followed current selection")
        let reply = f.store.sessions[1].messages.last!
        require(reply.id == intent.messageID && reply.text == "Exact child final" && reply.canonicalAnchor?.anchorID == "child-anchor", "Final receipt not attached to stable display identity")
        f.manager.completed(["operation_id": intent.id, "conversation_id": child, "purpose": "normal"], text: "Duplicate")
        require(f.store.sessions[1].messages.last?.text == "Exact child final", "Duplicate final changed transcript")
        f.result(submit, status: "running", conversation: child)
        require(f.store.conversationIntents.last?.status == "complete", "Late admission downgraded final receipt")
        _ = try JSONDecoder().decode(DesktopStore.self, from: JSONEncoder().encode(f.store))
        print("PASS canonical child require-existing open, exact-message completion, dedup and targeted cancel acknowledgement")
    }
    static func summaryAndSync() {
        let f = Fixture(), child = f.child()
        f.manager.generateSummary(child); f.openReply(child)
        let submit = f.requests.last!, summary = f.store.conversationIntents.last!
        require(submit.1["purpose"] as? String == "summary", "Summary bypassed routed child turn")
        f.manager.completed(["operation_id": summary.id, "conversation_id": child, "purpose": "summary", "anchor_id": "summary-anchor"], text: "Saved summary, not arbitrary UI text")
        require(f.store.sessions[0].messages.count == 2, "Summary auto-merged without confirmation")
        f.manager.attachSummary(childID: child, summaryID: summary.id, operationID: "return-1")
        let attach = f.requests.last!
        require(attach.0 == "agrippa.conversation.summary.attach" && attach.1["text"] == nil && attach.1["parent_conversation_id"] as? String == "main", "Summary returned arbitrary text or wrong parent")
        f.result(attach, text: "Saved summary, not arbitrary UI text", conversation: "main")
        require(f.store.sessions[0].messages.last?.text.contains("next parent turn (not yet consumed)") == true, "Display receipt falsely claimed consumption")
        let count = f.store.sessions[0].messages.count
        f.manager.attachSummary(childID: child, summaryID: summary.id, operationID: "return-2")
        require(f.store.sessions[0].messages.count == count && f.requests.last!.0 == attach.0, "Same summary had a second return")
        f.manager.synchronize(child, account: "synthetic-account")
        let sync = f.requests.last!
        require(sync.0 == "agrippa.conversation.sync" && sync.1["messages"] == nil, "Sync rebuilt display history")
        sync.2(["logical_session_id": "child-logical", "session_id": "child-sync-runtime", "status": "ready", "revision": "committed"])
        require(f.store.sessions[1].logicalSessionID == "child-logical" && f.bindings.last?.1 == "child-sync-runtime", "Canonical sync adoption not persisted/bound")
        print("PASS summary preview boundary, explicit saved-source return/dedup, next-turn receipt and canonical sync")
    }
    static func restartUnknownAndAttribution() throws {
        let f = Fixture()
        f.manager.submit("main", text: "Potentially dispatched")
        let intent = f.store.conversationIntents.last!
        var restart = try DesktopStore.loading(JSONEncoder().encode(f.durable!)).value
        require(restart.conversationIntents.last?.status == "unknown" && restart.sessions[0].messages.last?.completion == .interrupted, "Restart replayed uncertain turn")
        f.store = restart
        f.manager.submit("main", text: "must not retry")
        require(f.requests.count == 1, "Unknown outcome resubmitted")
        f.manager.reconcile(intent.id)
        f.requests.last!.2(["operation_id": intent.id, "conversation_id": "", "status": "not_found"])
        require(f.store.conversationIntents.last?.status == "not_found", "Not-found status was mistaken for authority to retry")
        f.manager.reconcile(intent.id)
        f.requests.last!.2(["operation_id": intent.id, "conversation_id": "foreign", "status": "complete", "text": "wrong result"])
        require(f.store.conversationIntents.last?.status == "unknown" && f.store.sessions[0].messages.last?.text != "wrong result", "Mismatched conversation receipt accepted")
        f.profile = "foreign"
        let before = f.requests.count
        f.manager.reconcile(intent.id)
        require(f.requests.count == before, "Foreign owner reconciled local operation")
        restart.conversationIntents.removeAll()
        print("PASS restart unknown/not-found fence, no automatic resubmit and receipt/profile attribution")
    }
    static func queueTurns() throws {
        let f = Fixture()
        f.manager.submit("main", text: "first")
        f.openReply("main")
        let first = f.store.conversationIntents.last!.id
        let next = UUID().uuidString, third = UUID().uuidString
        f.manager.enqueue("main", predecessor: first, itemID: next, text: "second")
        f.manager.enqueue("main", predecessor: first, itemID: third, text: "third")
        f.manager.enqueue("main", predecessor: first, itemID: next, text: "second")
        require(f.store.sessions[0].followUps?.items.count == 2 && f.requests.count == 2, "Queue was sent early or admitted duplicates")
        require(!f.store.sessions[0].markdownExport(chinese: false).contains("second"), "Unsent queue leaked to export")
        f.manager.changeQueue("main", action: "queue.edit", itemID: next, text: "revised")
        let raw = try JSONEncoder().encode(f.durable!)
        let loaded = try DesktopStore.loading(raw).value
        require(loaded.sessions[0].followUps?.after == nil && loaded.sessions[0].followUps?.items.first?.text == "revised",
                "Restart failed to pause and preserve unsent prompts")
        let old = f.requests.last!
        f.manager.completed(["operation_id": first, "purpose": "normal", "conversation_id": "main", "anchor_id": "good"], text: "ready")
        require(f.requests.last!.0 == "agrippa.conversation.open" && f.store.conversationIntents.last?.id == next, "Missing follow-up or unstable id")
        require(f.durable?.sessions[0].followUps?.after == next && f.durable?.sessions[0].followUps?.items.first?.id == third,
                "Follow-up not consumed atomically")
        f.result(old, status: "running")
        f.openReply("main")
        require(f.requests.last!.1["text"] as? String == "revised", "Edited follow-up not dispatched")
        f.result(f.requests.last!,status: "failed")
        require(f.store.sessions[0].followUps?.after == nil && f.starts == 2, "Failure did not pause")
        f.manager.changeQueue("main",action: "queue.resume", itemID: third)
        f.manager.changeQueue("main",action: "queue.resume", itemID: third)
        require(f.starts == 3 && f.store.sessions[0].followUps == nil, "Duplicate resume or queue lost")
        print("PASS FIFO, atomic consumption, edit, retry, restart and failure holds")
    }
    static func queueHolds() {
        for reason in ["cancel", "missingReceipt", "route", "unknown", "pause", "remove", "write"] {
            let f = Fixture(), queued = UUID().uuidString
            f.manager.submit("main", text: "first")
            f.openReply("main")
            let op = f.store.conversationIntents.last!.id
            f.manager.enqueue("main", predecessor: op, itemID: queued, text: "hold me")
            var receipt = ["operation_id": op, "purpose": "normal", "conversation_id": "main", "anchor_id": "good"]
            switch reason {
            case "cancel": f.manager.cancel("main", operationID: op)
            case "missingReceipt": receipt["anchor_id"] = nil
            case "route": f.route = "different"
            case "unknown": f.manager.unknownTurn("main")
            case "pause", "remove": f.manager.changeQueue("main", action: "queue." + reason, itemID: queued)
            default: f.failSave = true
            }
            f.manager.completed(receipt, text: "finished")
            require(f.starts == 1, "Unexpected queue dispatch after " + reason)
            if reason == "remove" { require(f.store.sessions[0].followUps == nil, "Remove did not stick") }
            else { require(f.durable?.sessions[0].followUps?.items.first?.id == queued, "Pending text lost after " + reason) }
        }
        print("PASS no replay after cancel, uncertain result, route change, pause, removal or failed write")
    }
    static func main() throws {
        try hatchAndReconcile(); guardsAndFence(); try submitCompletionAndCancel(); summaryAndSync(); try restartUnknownAndAttribution()
        try queueTurns(); queueHolds()
        print("Managed conversation coordinator: 7 groups passed")
    }
}
