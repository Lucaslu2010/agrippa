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
        var delayFileCheck = false
        var fileCheck: ((Bool) -> Void)?
        lazy var manager = ManagedConversationCoordinator(read: { self.store }, publish: { self.store = $0 },
            persist: { candidate in
                self.writes += 1
                if self.failSave { return false }
                self.durable = candidate; return true
            }, owner: { self.profile }, allowed: { _ in true },
            call: { self.requests.append(($0, $1, $2)) }, bind: { self.bindings.append(($0, $1)) },
            busy: { self.busyIDs.contains($0) }, stateChanged: {}, error: { self.errors.append($0 + ": " + $1) },
            turnStarted: { _ in self.starts += 1 }, turnFinished: { _ in self.finishes += 1 },
            syncAccount: { self.profile == "local" ? nil : "fixture" }, queueContext: { self.route },
            checkFiles: { _, _, done in
                if self.delayFileCheck { self.fileCheck = done } else { done(true) }
            })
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
            requests.last!.2(["conversation_id": id, "session_id": "runtime-" + id, "stored_session_id": "stored-" + id, "status": "ready", "turn_actions": true])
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
        require(query.1["close_missing_branch"] as? [String:String] == ["parent_id": original.parentSessionID, "child_id": intent.conversationID], "Lost branch cannot be closed safely")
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
    static func nestedRequestCompletion() {
        for cancelled in [false, true] {
            let f = Fixture()
            f.manager.submit("main", text: "Start a nested conversation for me")
            f.openReply("main")
            let intent = f.store.conversationIntents.last!
            if cancelled { f.manager.cancel("main", operationID: intent.id) }
            let operationID = UUID().uuidString
            let metadata: [String:Any] = ["operation_id":intent.id,"conversation_id":"main","purpose":"normal",
                "anchor_id":"nested-anchor","nested_conversation":["operation_id":operationID,"title":"Nested topic"]]
            f.manager.completed(metadata, text: "Nested conversation queued")
            if cancelled {
                require(!f.requests.contains { $0.0 == "agrippa.conversation.hatch" }, "Cancelled turn started a child")
                continue
            }
            let call = f.requests.last!
            require(call.0 == "agrippa.conversation.hatch" && call.1["operation_id"] as? String == operationID,
                    "Model request did not reuse the durable nested operation ID")
            require(call.1["anchor_id"] as? String == "nested-anchor", "Nested request used the wrong completed context")
            f.result(call)
            require(f.store.sessions.count == 2 && f.store.sessions[1].messages.isEmpty && f.starts == 1,
                    "Nested creation dispatched a prompt or lost the canonical child")
            f.manager.completed(metadata, text: "Duplicate completion")
            require(f.requests.filter { $0.0 == "agrippa.conversation.hatch" }.count == 1,
                    "Replayed completion created another child")
            require(f.errors.isEmpty, "Nested conversation failed: \(f.errors)")
        }
        print("PASS model-requested nested conversation, committed anchor, no auto-prompt, cancellation and replay")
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
        require(busy.requests.last?.0 == "agrippa.conversation.hatch", "Saved reply could not branch during work")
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
        let admitted = f.durable?.sessions.last?.messages
        require(admitted?.first?.timestampMs != nil && admitted?.last?.timestampMs == nil, "User and placeholder timestamp boundaries were lost")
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
        require(reply.timestampMs != nil, "Completion without deltas omitted the assistant timestamp")
        f.manager.completed(["operation_id": intent.id, "conversation_id": child, "purpose": "normal"], text: "Duplicate")
        require(f.store.sessions[1].messages.last?.timestampMs == reply.timestampMs, "Duplicate completion changed the assistant timestamp")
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
        require(f.store.sessions[0].messages.last?.pendingSummaryID == summary.id &&
                f.store.sessions[0].messages.last?.summaryTurnID == nil, "Returned summary must remain pending until the parent turn")
        let count = f.store.sessions[0].messages.count
        f.manager.attachSummary(childID: child, summaryID: summary.id, operationID: "return-2")
        require(f.store.sessions[0].messages.count == count && f.requests.last!.0 == attach.0, "Same summary had a second return")
        f.store.sessions[1].title = "分支笔记"
        f.store.sessions[1].untitled = false
        f.manager.synchronize(child, account: "synthetic-account")
        let sync = f.requests.last!
        require(sync.0 == "agrippa.conversation.sync" && sync.1["messages"] == nil, "Sync rebuilt display history")
        require(sync.1["display_title"] as? String == "分支笔记", "The current local name must accompany sync enrollment")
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
    static func oneTurnSources() throws {
        let f = Fixture()
        f.store.memories = [
            AgentMemory(owner:"local", id:"m", text:"Blue", createdAt:""),
            AgentMemory(owner:"local", id:"x", text:"Green", createdAt:""),
            AgentMemory(owner:"foreign", id:"foreign", text:"Other", createdAt:"")
        ]
        f.store.skills = [AgentSkill(owner:"local", id:"s", name:"Style", content:"Brief", enabled:true, usageCount:0, updatedAt:"")]
        var side = ChatMessage(id:"side", role:"system", text:"Project notes")
        side.handoff = true
        var note = ChatMessage(id:"note", role:"system", text:"Branch")
        note.pendingSummaryID = "branch"
        f.store.sessions[0].messages += [side, note]
        let selection = ContextSelection(memory:["m","foreign"], skills:[], summaries:[])
        f.manager.submit("main", text:"one", contextSelection:selection)
        f.openReply("main")
        let request = f.requests.last!.1
        require(request["desktop_context"] as? [String:[String]] == ["memory":["Blue"], "skills":[]], "Selection leaked other sources")
        require(request["text"] as? String == "one" && request["summary_ids"] as? [String] == [], "Deferred notes sent")
        let first = f.store.conversationIntents.last!.id
        let next = ContextSelection(memory:["m"], skills:["s"], summaries:["side","branch"])
        f.manager.enqueue("main", predecessor:first, itemID:UUID().uuidString, text:"two", contextSelection:next)
        let saved = try DesktopStore.loading(JSONEncoder().encode(f.durable!)).value
        require(saved.sessions[0].followUps?.items.first?.contextSelection == next, "Lost source choices on restart")
        f.store.skills[0].enabled = false
        f.store.memories.removeFirst()
        f.manager.completed(["operation_id":first, "purpose":"normal", "conversation_id":"main", "anchor_id":"a"], text:"done")
        f.openReply("main")
        let second = f.requests.last!.1
        require(second["desktop_context"] as? [String:[String]] == ["memory":[], "skills":[]], "Sent removed context")
        require((second["text"] as? String)?.contains("Project notes") == true && second["summary_ids"] as? [String] == ["branch"], "Missing selected notes")
        require(f.store.sessions[0].messages[3].summaryTurnID == f.store.conversationIntents.last?.id, "Missing delivery state")
        f.result(f.requests.last!, status:"failed")
        require(f.store.sessions[0].messages[3].summaryTurnID == nil, "Pre-dispatch failure discarded the summary")
        require(ContextSelection.parse(["memory":["x","x"],"skills":[],"summaries":[]]) == nil, "Accepted duplicate entries")
        print("PASS local source filtering, queue persistence, disabled entries and failed summary delivery")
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
        let queueAdmissionStart = Int64(Date().timeIntervalSince1970 * 1000)
        f.manager.completed(["operation_id": first, "purpose": "normal", "conversation_id": "main", "anchor_id": "good"], text: "ready")
        require(f.requests.last!.0 == "agrippa.conversation.open" && f.store.conversationIntents.last?.id == next, "Missing follow-up or unstable id")
        require(f.durable?.sessions[0].followUps?.after == next && f.durable?.sessions[0].followUps?.items.first?.id == third,
                "Follow-up not consumed atomically")
        let dispatched = f.durable?.sessions[0].messages.first { $0.operationID == next }
        require(dispatched?.timestampMs.map { $0 >= queueAdmissionStart } == true,
                "Follow-up was missing its timestamp at transcript admission")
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
    static func revisionFlow() throws {
        let f = Fixture()
        f.manager.submit("main", text: "original second")
        f.openReply("main")
        let submit = f.requests.last!
        let turn = f.store.conversationIntents.last!
        let user = f.store.sessions[0].messages[2]
        require(submit.1["message_id"] as? String == user.id && user.operationID == turn.id,
                "Missing original operation or user identity")
        f.manager.completed(["operation_id": turn.id, "conversation_id": "main", "purpose": "normal",
                             "anchor_id": "later-answer", "can_revise": true], text: "keep original answer")
        let source = f.store.sessions[0], op = UUID().uuidString
        func revise(_ mode: String, _ operation: String, target: String? = nil, revision: String? = nil) {
            f.manager.revise("main", operationID: operation, messageID: target ?? user.id,
                             expectedRevision: revision ?? source.transcriptRevision, mode: mode, text: "new question")
        }
        revise("edit", UUID().uuidString, target: "user")
        revise("edit", UUID().uuidString, revision: "stale")
        require(f.requests.count == 2, "Legacy or stale parent reached the runtime")
        revise("edit", op); revise("edit", op)
        let edit = f.requests.last!
        require(edit.0 == "agrippa.conversation.revise" && edit.1["source_operation_id"] as? String == turn.id &&
                edit.1["source_message_id"] as? String == user.id && f.requests.count == 3, "Wrong or repeated revision")
        f.result(edit)
        let child = f.store.sessions[1]
        require(child.fork?.inheritedMessages == Array(source.messages.prefix(2)) &&
                child.messages.first?.text == "new question" && f.store.sessions[0].messages == source.messages,
                "Revision did not preserve the source and inherit its exact prefix")
        require(f.requests.last!.1["messages"] == nil && f.requests.last!.1["require_existing"] as? Bool == true,
                "Revision supplied display context")
        f.openReply(child.id)
        require(f.requests.last!.1["text"] as? String == "new question", "Revised question was not sent")
        let busy = Fixture()
        busy.manager.submit("main", text: "running question")
        busy.openReply("main")
        let running = busy.store.conversationIntents.last!
        let runningSubmit = busy.requests.last!
        runningSubmit.2(["operation_id":running.id, "conversation_id":"main", "status":"running", "can_revise":true])
        let original = busy.store.sessions[0]
        busy.busyIDs.insert("main")
        busy.delayFileCheck = true
        let file = AttachmentReference(path:"/tmp/synthetic-picture.png", size:1, sha256:String(repeating:"a",count:64))
        busy.manager.revise("main", operationID:UUID().uuidString, messageID:original.messages[2].id,
                            expectedRevision:original.transcriptRevision, mode:"edit", text:"draft during work\n" + file.path,
                            attachments:[file])
        require(busy.fileCheck != nil, "Edited attachment skipped verification")
        busy.store.sessions[0].messages[3].receiveAssistantText("Streaming while files are verified", delta:true)
        let verify = busy.fileCheck
        busy.fileCheck = nil
        verify?(true)
        let branch = busy.requests.last!
        require(branch.0 == "agrippa.conversation.revise", "Active request has no editable predecessor")
        busy.store.sessions[0].messages[3].receiveAssistantText("Later output", delta:true)
        busy.result(branch)
        require(busy.store.sessions[1].fork?.rewindDraft == "draft during work" &&
                busy.store.sessions[1].messages.isEmpty, "Busy source should keep the edited branch as a draft")

        f.result(f.requests.last!,text: "revised answer",conversation: child.id)
        f.store.selectedSessionID = "main"
        let missing = UUID().uuidString
        revise("edit", missing)
        f.requests.last!.2(["error":"timeout"])
        let lost = f.store.conversationIntents.last!
        f.manager.reconcile(missing)
        require(f.requests.last!.1["close_missing_branch"] != nil, "Missing edit reconciliation was read-only")
        f.requests.last!.2(["operation_id":missing, "conversation_id":lost.conversationID, "kind":"hatch", "status":"failed", "error":"revision_unavailable"])
        require(f.store.conversationIntents.last?.status == "failed" && f.store.sessions.count == 2, "Confirmed failed edit still blocked switching")
        let regenerate = UUID().uuidString
        revise("regenerate", regenerate)
        f.requests.last!.2(["error": "lost acknowledgement"])
        f.store = try DesktopStore.loading(JSONEncoder().encode(f.durable!)).value
        let waiting = f.store.conversationIntents.last!
        f.manager.reconcile(regenerate)
        f.result(f.requests.last!, conversation: waiting.conversationID)
        require(f.requests.last!.0 == "agrippa.conversation.operation" && f.store.sessions.last?.fork?.rewindDraft == user.text,
                "Reconciliation executed another turn or lost the prompt")
        f.store.selectedSessionID = "main"
        let resend = UUID().uuidString
        revise("resend", resend); revise("resend", resend)
        f.openReply("main")
        require(f.requests.last!.1["text"] as? String == user.text && f.requests.last!.1["operation_id"] as? String == resend &&
                f.store.sessions[0].messages.count == source.messages.count + 2, "Resend modified history or did not reuse its receipt")
        _ = try DesktopStore.loading(JSONEncoder().encode(f.durable!))
        print("PASS revision guards, durable operation and prefix, draft-only recovery and append-only resend")
    }
    static func projectPanel() {
        let f = Fixture()
        var response: [String: Any] = [:]
        func request(_ method: String, _ params: [String: Any] = [:]) {
            response = [:]
            f.manager.workspace(["sessionID":"main", "method":method, "params":params]) { response = $0 }
        }
        request("conversation.submit")
        require(response["error"] as? String == "invalid", "Project panel must not dispatch arbitrary methods")
        request("read", ["conversation_id":"other"])
        require(response["error"] as? String == "invalid" && f.requests.isEmpty, "Cannot choose a different project")
        request("list")
        require(f.requests.last?.0 == "agrippa.conversation.open" && f.requests.last?.1["cwd"] as? String == "/synthetic/project", "Canonical open before listing")
        f.requests.last!.2(["conversation_id":"main","session_id":"runtime","stored_session_id":"stored-parent","status":"ready"])
        require(f.requests.last?.0 == "agrippa.workspace.list" && f.requests.last?.1["conversation_id"] as? String == "main", "Project request escaped its binding")
        f.requests.last!.2(["conversation_id":"main","entries":[]])
        require(response["entries"] != nil && f.starts == 0, "Project browsing started a turn")
        let before = f.requests.count
        f.store.capabilities.memory = false
        request("experience",["action":"list"])
        require(response["error"] as? String == "unavailable" && f.requests.count == before, "Disabled memory read")
        f.store.capabilities.memory = true
        request("experience",["action":"delete","session_id":"other"])
        require(response["error"] as? String == "invalid" && f.requests.count == before, "Unversioned experience write")
        request("experience",["action":"list","path":"artifact:untrusted"])
        require(response["error"] as? String == "invalid" && f.requests.count == before, "Arbitrary field crossed the bridge")
        for action in ["list","edit","disable","delete"] {
            var params: [String:Any] = ["action":action]
            if action != "list" { params["session_id"] = "bound"; params["version"] = 2 }
            if action == "edit" { params["text"] = "Recheck before use" }
            request("experience",params)
            f.requests.last!.2(["conversation_id":"main","session_id":"runtime","stored_session_id":"stored-parent","status":"ready"])
            require(f.requests.last?.0 == "agrippa.workspace.experience" && f.requests.last?.1["action"] as? String == action &&
                    f.requests.last?.1["conversation_id"] as? String == "main", "Wrong experience routing")
            f.requests.last!.2(["conversation_id":"main","items":[["session_id":"bound","version":3]]])
            require(response["items"] != nil && f.starts == 0, "Lost readback or unexpected model call")
        }
        request("experience",["action":"list"])
        f.store.capabilities.memory = false
        f.requests.last!.2(["conversation_id":"main","session_id":"runtime","stored_session_id":"stored-parent","status":"ready"])
        require(response["error"] as? String == "changed", "Read after revocation")
        f.store.capabilities.memory = true
        print("PASS project experience list, edit, disable, delete, version and live permission validation")
        request("read",["path":"index.html"])
        f.profile = "another"
        f.requests.last!.2(["conversation_id":"main","session_id":"runtime","stored_session_id":"stored-parent","text":"foreign","status":"ready"])
        require(response["error"] as? String == "changed" && response["text"] == nil, "Project data crossed profiles")
        print("PASS selected workspace, fixed method set, private replies and no model calls")
    }

    static func firstTurnTitle() {
        let f = Fixture()
        f.store.sessions[0].messages = [ChatMessage(role: "system", text: "Internal context")]
        let file = AttachmentReference(path: "/some/private folder/plan.md", size: 2, sha256: nil)
        let text = "\n## **整理   迁移方案**\nMore detail\n" + file.path
        f.manager.submit("main", text: text, attachments: [file])
        require(f.store.sessions[0].title == "整理 迁移方案", "First admitted prompt left the conversation untitled")
        require(f.durable?.sessions[0].title == "整理 迁移方案" &&
                f.durable?.sessions[0].messages.last(where: { $0.role == "user" })?.text == text,
                "The local title and untouched prompt were not persisted together")
        require(f.requests.first?.0 == "agrippa.conversation.open" && f.requests.first?.1["title"] as? String == "整理 迁移方案",
                "Runtime open did not receive the saved title")

        let failed = Fixture()
        failed.store.sessions[0].messages = []
        failed.failSave = true
        failed.manager.submit("main", text: "No durable admission")
        require(failed.store.sessions[0].title == "Untitled" && failed.store.sessions[0].messages.isEmpty &&
                failed.requests.isEmpty, "Failed persistence exposed the new title or transcript")

        let branch = Fixture()
        branch.manager.hatch(HatchRequest(operationID: "default-branch", parentSessionID: "main", parentMessageID: "reply",
                                          expectedRevision: branch.store.sessions[0].transcriptRevision, title: "New conversation"))
        let operation = branch.requests.last!
        let id = operation.1["child_conversation_id"] as! String
        branch.result(operation)
        branch.manager.submit(id, text: "Branch prompt")
        require(branch.store.sessions.last?.title == "New conversation", "Submission retitled a hatched conversation")
        print("PASS first admission saves and publishes a local title atomically while failed work and branches preserve theirs")
    }

    static func syncedFirstTurnUsesManagedSession() {
        let f = Fixture()
        f.store.sessions[0].canonicalBinding = nil
        f.store.sessions[0].syncAccountID = "test-account"
        f.store.sessions[0].logicalSessionID = "synced-logical"
        f.store.sessions[0].workspaceID = "synced-workspace"
        f.profile = f.store.sessions[0].effectiveRuntimeOwner
        f.manager.submit("main", text: "Run delegated work")
        require(f.requests.count == 1 && f.requests[0].0 == "agrippa.conversation.open",
                "A synced first turn must open a managed session")
        require(f.requests[0].1["sync"] as? [String: String] ==
                ["logical_session_id": "synced-logical", "workspace_id": "synced-workspace"],
                "Managed open lost the sync identity")
        f.openReply("main")
        require(f.requests.last?.0 == "agrippa.conversation.submit", "Synced work bypassed the managed turn")
        let submission = f.requests.last!
        var panelResult: [String: Any]?
        f.manager.workspace(["method": "subagents", "sessionID": "main", "params": [:] as [String: Any]]) {
            panelResult = $0
        }
        require(f.requests.last?.0 == "agrippa.workspace.subagents"
                && f.requests.last?.1["conversation_id"] as? String == submission.1["conversation_id"] as? String,
                "Workspace looked up a different conversation")
        f.requests.last!.2(["conversation_id": "main", "subagents": [["id": "worker"]]])
        require((panelResult?["subagents"] as? [[String: String]])?.first?["id"] == "worker",
                "Workspace dropped the managed session's workers")
        f.result(submission, text: "Worker finished")
        require(f.store.sessions[0].messages.last?.text == "Worker finished",
                "The worker result did not reach the synced conversation")
    }

    static func syncAndHandoff() throws {
        let f = Fixture()
        f.profile = "https://agrippa.wh1spered.com|fixture"
        f.store.sessions[0].runtimeOwner = f.profile
        var policy = ConversationSyncPolicy(mode: .selective, folders: ["/synthetic/project": ["server"]])
        f.store.syncPolicies[f.profile] = policy
        let persisted = try JSONDecoder().decode(DesktopStore.self, from: JSONEncoder().encode(f.store))
        require(persisted.syncPolicies[f.profile]?.devices(for: f.store.sessions[0]) == ["server"], "Folder policy was lost")
        policy.overrides["main"] = []
        require(policy.devices(for: f.store.sessions[0]).isEmpty, "Explicit exclusion did not override the folder")
        f.manager.submit("main", text: "Please continue")
        f.openReply("main")
        require(f.requests.last?.0 == "agrippa.conversation.sync" &&
                f.requests.last?.1["devices"] as? [String] == ["server"], "The first turn ran before sharing was prepared")
        f.requests.last!.2(["logical_session_id":"main","session_id":"runtime-main","status":"ready"])
        require(f.requests.last?.0 == "agrippa.conversation.submit", "Sharing added an extra manual step")
        f.result(f.requests.last!, text: "Finished")
        let op = UUID().uuidString
        let meta: [String: Any] = ["logical_session_id":"remote","operation_id":op,"session_id":"live",
            "stored_session_id":"stored","status":"continuing","cwd":"/synthetic/recovered"]
        f.manager.receiveHandoff(meta, account:"fixture")
        f.manager.receiveHandoff(meta, account:"fixture")
        require(f.requests.last?.0 == "session.history" && f.requests.filter { $0.0 == "session.history" }.count == 1,
                "Repeated receiver update adopted the same turn twice")
        require(f.store.selectedSessionID == "main" && f.store.sessions.first?.id == "remote",
                "A background handoff changed the selected chat")
        f.manager.completed(["operation_id":op,"conversation_id":"remote","purpose":"normal"],text:"Test passed")
        f.requests.last!.2(["messages":[["role":"user","text":"Run tests"],
                                      ["role":"user","text":"system continuation","display_kind":"hidden"],
                                      ["role":"assistant","text":"Test passed"]]])
        require(f.store.sessions[0].messages.map(\.text) == ["Run tests","Test passed"], "The handoff lost or repeated a message")
        require(f.store.conversationIntents.last?.status == "complete" && f.errors.isEmpty, "Handoff receipt did not settle")
        let retired = ["logical_session_id":"remote","superseded_operation_id":op]
        f.manager.retireHandoff(retired, account:"fixture")
        require(f.store.conversationIntents.last?.status == "complete", "Changed an already completed operation")
        let last = f.store.conversationIntents.count - 1
        f.store.conversationIntents[last].status = "unknown"
        f.store.sessions[0].messages[1].completion = .interrupted
        f.manager.retireHandoff(retired, account:"another-account")
        f.manager.retireHandoff(["logical_session_id":"remote","superseded_operation_id":UUID().uuidString], account:"fixture")
        require(f.store.conversationIntents.last?.status == "unknown", "Closed an unrelated operation")
        f.manager.retireHandoff(retired, account:"fixture")
        require(f.store.conversationIntents.last?.status == "failed" &&
                f.store.sessions[0].messages.last?.completion == .interrupted, "Former owner's old intent was left busy")
        var returned: [String:Any] = retired
        returned["remote_reply"] = ["text":"Finished on the server","timestamp":123.0]
        let requestCount = f.requests.count
        f.manager.retireHandoff(returned, account:"fixture")
        f.manager.retireHandoff(returned, account:"fixture")
        require(f.store.sessions[0].messages.map(\.text) == ["Run tests","Finished on the server"] &&
                f.store.sessions[0].messages.last?.timestampMs == 123000 && f.requests.count == requestCount,
                "The remote answer was lost or started new work")
        _ = try JSONDecoder().decode(DesktopStore.self, from: JSONEncoder().encode(f.store))
        print("PASS folder sharing, automatic handoff, delayed history, completion and duplicate delivery")
    }

    static func main() throws {
        try syncAndHandoff()
        syncedFirstTurnUsesManagedSession()
        firstTurnTitle()
        projectPanel()
        try revisionFlow()
        nestedRequestCompletion()
        try hatchAndReconcile(); guardsAndFence(); try submitCompletionAndCancel(); summaryAndSync(); try restartUnknownAndAttribution()
        try oneTurnSources()
        try queueTurns(); queueHolds()
        print("Managed conversation coordinator: 12 groups passed")
    }
}
