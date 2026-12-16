import Foundation

@main struct ConversationStoreTests {
    struct Failure: Error { let message: String }
    static var count = 0
    static func require(_ condition: @autoclosure () throws -> Bool, _ message: String) throws {
        guard try condition() else { throw Failure(message: message) }
    }
    static func rejects(_ operation: () throws -> Void) throws {
        do { try operation() } catch is ConversationStoreError { return }
        catch is DecodingError { return }
        throw Failure(message: "Expected data/operation rejection")
    }
    static func check(_ name: String, _ operation: () throws -> Void) throws {
        try operation(); count += 1; print("PASS \(name)")
    }
    static func encoded(_ value: DesktopStore) throws -> Data {
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]; return try encoder.encode(value)
    }
    static func fixture(owner: String = "local") -> DesktopStore {
        var value = DesktopStore.defaultValue
        value.sessions = [Session(id: "parent", title: "Parent", pinned: true, archived: false, messages: [
            ChatMessage(id: "question", role: "user", text: "Synthetic question"),
            ChatMessage(id: "anchor", role: "assistant", text: "A completed reply"),
            ChatMessage(id: "later", role: "user", text: "Later context must not be inherited")
        ], workspacePath: "/synthetic/workspace", workspaceID: "workspace-fixture", runtimeOwner: owner)]
        value.selectedSessionID = "parent"; value.openSessionIDs = ["parent"]
        return value
    }
    static func request(_ value: DesktopStore, operation: String = "create-one", title: String = "Child") -> HatchRequest {
        HatchRequest(operationID: operation, parentSessionID: value.sessions[0].id, parentMessageID: "anchor", expectedRevision: value.sessions[0].transcriptRevision, title: title)
    }
    static let legacy = Data(#"{"sessions":[{"id":"parent","title":"Legacy title","pinned":true,"archived":false,"messages":[{"role":"user","text":"same"},{"role":"assistant","text":"same"}]}],"selectedSessionID":"parent","openSessionIDs":["parent"],"sideTasks":[{"id":"task","sessionID":"parent","title":"Existing task","state":"completed","transcript":[{"role":"assistant","text":"Legacy task reply"}]}],"providers":[{"id":"fixture","kind":"local","adapter":"openai_compatible","title":"Synthetic provider","endpoint":"http://invalid.example","paused":false,"models":["model"],"lastRefresh":"fixture"}],"modelHierarchy":["fixture/model"],"preferences":{"appearance":"dark","commandReviewerModel":"fixture/reviewer"},"memories":[{"id":"memory","text":"preserve me","createdAt":"fixture"}],"skills":[{"id":"skill","name":"fixture","content":"preserve instructions","enabled":true,"usageCount":3,"updatedAt":"fixture"}]}"#.utf8)

    static func main() throws {
        try check("Attachment names preserve joined emoji without admitting controls or direction overrides") {
            let file = AttachmentReference(path: "/tmp/实验报告 👩‍💻.txt", size: 2, sha256: nil)
            try require(file.valid, "Joined emoji filename was rejected at send time")
            for bad in ["\n", "\r", "\u{0}", "\u{202e}"] {
                let invalid = AttachmentReference(path: "/tmp/wrong\(bad)file", size: 0, sha256: nil)
                try require(!invalid.valid, "Unsafe character in attachment path")
            }
        }
        if CommandLine.arguments.count == 3 {
            let mode = CommandLine.arguments[1], file = URL(fileURLWithPath: CommandLine.arguments[2])
            if mode == "--restart-write" {
                var value = fixture()
                let id = try value.hatch(request(value), owner: "local") { try encoded($0).write(to: file, options: .atomic) }
                print(id); return
            }
            if mode == "--restart-replay" {
                let original = try Data(contentsOf: file)
                let loaded = try DesktopStore.loading(original)
                try require(!loaded.requiresWriteback, "Current store unexpectedly needs migration")
                var value = loaded.value
                let receipt = value.hatchReceipts[0]
                let id = try value.hatch(receipt.request, owner: receipt.owner) { _ in throw Failure(message: "Replay attempted persistence") }
                try require(id == receipt.childSessionID, "Restart changed the child ID")
                try require(try Data(contentsOf: file) == original, "Replay modified the file")
                print(id); return
            }
            throw Failure(message: "Unknown test mode")
        }
        try check("load fills only old defaults from safe, admitted user text and retains identities") {
            var value = fixture()
            value.sessions[0].title = " 新对话 "
            value.sessions[0].messages.insert(ChatMessage(role: "system", text: "Internal note"), at: 0)
            let path = "/private/folder/attachment notes.txt"
            var fileMessage = ChatMessage(role: "user", text: "- **" + path + "**")
            fileMessage.attachments = [AttachmentReference(path: path, size: 2, sha256: nil)]
            var sensitive = ChatMessage(role: "user", text: "/private/.env\n/private/token.pem")
            sensitive.attachments = sensitive.text.split(separator: "\n").map {
                AttachmentReference(path: String($0), size: 2, sha256: nil)
            }
            let longTitle = String(repeating: "👩🏽‍💻", count: 51)
            let bareToken = "sk-proj-" + String(repeating: "x", count: 48)
            let rows: [(String, String, [ChatMessage])] = [
                ("attachment", "", [fileMessage]),
                ("protected", "Untitled", [sensitive, ChatMessage(role: "user", text: "Review configuration")]),
                ("key", "Untitled", [ChatMessage(role: "user", text: "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-only\n-----END OPENSSH PRIVATE KEY-----")]),
                ("unicode", "NEW SESSION", [ChatMessage(role: "user", text: longTitle)]),
                ("skip-path-and-credential", "Untitled", [
                    ChatMessage(role: "user", text: bareToken),
                    ChatMessage(role: "user", text: "/private/secret/only-path.txt\n./private.txt\nrepo/relative.txt\n- **Safe topic**")]),
                ("only-internal", "New conversation", [ChatMessage(role: "assistant", text: "Assistant output")]),
                ("manual", "Untitled", [ChatMessage(role: "user", text: "Do not use")]),
                ("custom", "Project title", [ChatMessage(role: "user", text: "Do not use")])
            ]
            value.sessions += rows.map { id, title, messages in
                Session(id: id, title: title, pinned: false, archived: false, messages: messages)
            }
            let queueItem = FollowUpQueue.Item(id: UUID().uuidString, text: "Unsent draft")
            value.sessions[value.sessions.firstIndex { $0.id == "only-internal" }!].followUps = FollowUpQueue(items: [queueItem])
            let child = try value.hatch(request(value, title: "新建对话"), owner: "local") { _ in }
            var raw = try JSONSerialization.jsonObject(with: encoded(value)) as! [String: Any]
            var rowsWithFlags = raw["sessions"] as! [[String: Any]]
            let manual = rowsWithFlags.firstIndex { $0["id"] as? String == "manual" }!
            rowsWithFlags[manual]["untitled"] = false
            raw["sessions"] = rowsWithFlags

            let loaded = try DesktopStore.loading(JSONSerialization.data(withJSONObject: raw))
            let titles = Dictionary(uniqueKeysWithValues: loaded.value.sessions.map { ($0.id, $0.title) })
            try require(loaded.requiresWriteback && titles["parent"] == "Synthetic question",
                        "Old ordinary conversation did not receive its first user prompt title")
            try require(titles["attachment"] == "attachment notes.txt" &&
                        titles["protected"] == "Review configuration" && titles["key"] == "Untitled" &&
                        titles["unicode"] == String(repeating: "👩🏽‍💻", count: 49) + "…" &&
                        titles["skip-path-and-credential"] == "Safe topic", "Title leaked a path/credential or split a grapheme")
            try require(titles["only-internal"] == "New conversation" && titles["manual"] == "Untitled" &&
                        titles["custom"] == "Project title" && titles[child] == "新建对话",
                        "Load renamed an unsent, manually named or inherited conversation")
            for (old, new) in zip(value.sessions, loaded.value.sessions) {
                try require(old.id == new.id && old.messages == new.messages &&
                            old.transcriptRevision == new.transcriptRevision && old.fork == new.fork &&
                            old.followUps == new.followUps, "Title migration modified conversation data")
            }
            try require(!DesktopStore.loading(encoded(loaded.value)).requiresWriteback, "Title migration repeats after save")
        }
        try check("historical unversioned store migrates without losing other settings") {
            let result = try DesktopStore.loading(legacy), value = result.value
            try require(result.requiresWriteback, "Legacy store did not require persistence")
            try require(value.sessions[0].messages.map(\.text) == ["same", "same"], "Messages changed")
            try require(Set(value.sessions[0].messages.map(\.id)).count == 2, "Identical text collapsed identities")
            try require(value.providers[0].id == "fixture" && value.modelHierarchy == ["fixture/model"], "Provider routes lost")
            try require(value.preferences.appearance == "dark" && value.preferences.approvalReviewerHierarchy == ["fixture/reviewer"], "Preferences lost")
            try require(value.memories[0].text == "preserve me" && value.skills[0].usageCount == 3, "Memory/skills lost")
            try require(!value.sideTasks[0].transcript[0].id.isEmpty, "Side-task identity not migrated")
        }
        try check("migrated IDs/revisions are stable after save and repeat load") {
            let value = try DesktopStore.loading(legacy).value, data = try encoded(value)
            let second = try DesktopStore.loading(data)
            try require(!second.requiresWriteback, "Repeated load migrated again")
            try require(try encoded(second.value) == data, "Roundtrip changed IDs/revisions/data")
        }
        try check("phase-two schema upgrades without inventing canonical anchors or changing identities") {
            let original = fixture()
            var raw = try JSONSerialization.jsonObject(with: encoded(original)) as! [String: Any]
            raw["schemaVersion"] = 1
            let upgraded = try DesktopStore.loading(JSONSerialization.data(withJSONObject: raw))
            try require(upgraded.requiresWriteback && upgraded.value.sessions[0].messages == original.sessions[0].messages, "Schema upgrade changed IDs or did not persist")
            try require(upgraded.value.sessions[0].canonicalBinding == nil && upgraded.value.sessions[0].messages.allSatisfy({ $0.canonicalAnchor == nil }), "Display history acquired fabricated authority")
            try require(!DesktopStore.loading(encoded(upgraded.value)).requiresWriteback, "Schema upgrade repeats")
        }
        try check("future, negative, malformed schema and missing current IDs are refused") {
            var raw = try JSONSerialization.jsonObject(with: encoded(fixture())) as! [String: Any]
            for version in [ConversationArchive.currentVersion + 1, -1, "1", NSNull()] as [Any] {
                var bad = raw; bad["schemaVersion"] = version
                try rejects { _ = try DesktopStore.loading(JSONSerialization.data(withJSONObject: bad)) }
            }
            var sessions = raw["sessions"] as! [[String: Any]]
            var messages = sessions[0]["messages"] as! [[String: Any]]
            messages[0].removeValue(forKey: "id"); sessions[0]["messages"] = messages; raw["sessions"] = sessions
            try rejects { _ = try DesktopStore.loading(JSONSerialization.data(withJSONObject: raw)) }
        }
        try check("duplicate IDs and revisions that are blank are invalid") {
            var value = fixture(); value.sessions.append(value.sessions[0])
            try rejects { _ = try encoded(value) }
            value = fixture(); value.sessions[0].messages.append(value.sessions[0].messages[0])
            try rejects { _ = try encoded(value) }
            value.sessions = [Session(id: "parent", title: "Broken", pinned: false, archived: false, messages: [], transcriptRevision: "")]
            try rejects { _ = try encoded(value) }
            value = fixture()
            let message = ChatMessage(role: "assistant", text: "Fixture")
            value.sideTasks = [SideTask(id: "task", sessionID: "parent", title: "Task", state: "completed", transcript: [message, message])]
            try rejects { _ = try encoded(value) }
        }
        try check("assistant timestamps record first visible text and survive completion and reload") {
            func time(_ row: ChatMessage) throws -> Int64? {
                let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(row)) as! [String: Any]
                return object["timestampMs"] as? Int64
            }
            var value = fixture()
            try require(try time(value.sessions[0].messages[0]) == nil, "An old message acquired a timestamp")
            value.sessions[0].messages.append(ChatMessage(role: "assistant", text: "", completion: .streaming))
            DesktopTranscript.receive(&value.sessions[0].messages, text: "  ", delta: true)
            try require(try time(value.sessions[0].messages.last!) == nil, "Empty placeholder acquired a timestamp")
            let before = Int64(Date().timeIntervalSince1970 * 1000)
            DesktopTranscript.receive(&value.sessions[0].messages, text: "First visible text", delta: true)
            let stamp = try time(value.sessions[0].messages.last!)
            let after = Int64(Date().timeIntervalSince1970 * 1000)
            try require(stamp.map { before...after ~= $0 } == true, "Visible reply is missing its system clock timestamp")
            let reloaded = try DesktopStore.loading(encoded(value)).value
            try require(try time(reloaded.sessions[0].messages.last!) == stamp, "Reload lost the interrupted reply timestamp")
            Thread.sleep(forTimeInterval: 0.005)
            DesktopTranscript.receive(&value.sessions[0].messages, text: "More text", delta: true)
            DesktopTranscript.receive(&value.sessions[0].messages, text: "Final text", delta: false)
            try require(try time(value.sessions[0].messages.last!) == stamp, "Completion replaced the first visible timestamp")
        }
        try check("matched runtime history restores known times and preserves transcript identity") {
            var value = fixture()
            value.sessions[0].title = "Untitled"
            value.sessions[0].messages[1].timestampMs = 1_700_000_111_333
            let revision = value.sessions[0].transcriptRevision
            let ids = value.sessions[0].messages.map(\.id)
            let childID = try value.hatch(request(value), owner: "local") { _ in }
            let childRevision = value.sessions[1].transcriptRevision
            let known: [String: Any] = ["role": "user", "text": "Synthetic question", "timestamp": 1_700_000_000.125]
            let answer: [String: Any] = ["role": "assistant", "text": "A completed reply", "timestamp": 1_700_000_100.5]
            let missing: [String: Any] = ["role": "user", "text": "Later context must not be inherited"]
            let different: [String: Any] = ["role": "assistant", "text": "Different answer", "timestamp": 1_700_000_100.5]
            try require(value.sessions[0].mergeRecoveredHistory([known, different, missing]) == .mismatch,
                        "History with different text was accepted")
            try require(value.sessions[0].messages[0].timestampMs == nil, "Mismatched history altered the prefix")
            try require(value.sessions[0].mergeRecoveredHistory([known, answer, missing]) == .updated,
                        "Matching history did not fill an unknown timestamp")
            try require(value.sessions[0].messages.map(\.timestampMs) == [1_700_000_000_125, 1_700_000_111_333, nil],
                        "History lost a known time, replaced local time, or invented an unknown time")
            try require(value.sessions[0].messages.map(\.id) == ids && value.sessions[0].transcriptRevision == revision,
                        "Timestamp metadata changed transcript IDs or revision")
            try require(value.sessions[0].title == "Synthetic question", "Recovered conversation missed title migration")
            let newRow: [String: Any] = ["role": "user", "text": "A recovered child message", "timestamp": true]
            try require(value.sessions[1].mergeRecoveredHistory([known, answer, newRow]) == .updated,
                        "Matching child history did not recover")
            let child = value.sessions[1]
            try require(child.id == childID && child.fork?.inheritedMessages.map(\.id) == Array(ids.prefix(2)),
                        "Recovery changed inherited message identity")
            try require(child.displayMessages.map(\.timestampMs) == [1_700_000_000_125, 1_700_000_111_333, nil],
                        "Recovery changed inherited timestamps or treated a boolean as a timestamp")
            try require(child.transcriptRevision != childRevision, "Appended content did not advance the revision")
            try require(value.sessions[1].mergeRecoveredHistory([known, answer, newRow]) == .unchanged,
                        "Repeated recovery changed the transcript")
            let reloaded = try DesktopStore.loading(encoded(value)).value
            try require(reloaded.sessions[1].displayMessages == child.displayMessages,
                        "Inherited or local times did not survive the archive")
        }
        try check("streaming and final callbacks preserve one message ID and change revision") {
            var s = fixture().sessions[0]
            let before = s.transcriptRevision
            DesktopTranscript.receive(&s.messages, text: "one", delta: true)
            let id = s.messages.last!.id, partialRevision = s.transcriptRevision
            try require(before != partialRevision && s.messages.last?.completion == .streaming, "No streaming boundary")
            DesktopTranscript.receive(&s.messages, text: " two", delta: true)
            try require(s.messages.last?.id == id && s.messages.last?.text == "one two", "Delta identity/text changed")
            DesktopTranscript.receive(&s.messages, text: "Final text", delta: false)
            try require(s.messages.last?.id == id && s.messages.last?.completion == .complete && s.messages.last?.text == "Final text", "Completion identity changed")
            try require(s.transcriptRevision != partialRevision, "Revision did not advance")
            let stable = s.transcriptRevision, unchanged = s.messages; s.title = "Renamed"; s.messages = unchanged
            try require(s.transcriptRevision == stable, "Metadata/no-op changed transcript revision")
        }
        try check("restart marks partial responses interrupted without changing message ID") {
            var value = fixture()
            DesktopTranscript.receive(&value.sessions[0].messages, text: "Partial", delta: true)
            let id = value.sessions[0].messages.last!.id
            value.runtimeStatuses["parent"] = ModelRuntimeStatus(phase: "writing", detail: "fixture", active: true, updatedAt: "fixture")
            let result = try DesktopStore.loading(encoded(value))
            try require(result.requiresWriteback && result.value.sessions[0].messages.last?.id == id, "Interrupted identity lost")
            try require(result.value.sessions[0].messages.last?.completion == .interrupted && result.value.runtimeStatuses["parent"]?.active == false, "Partial reply considered complete")
        }
        try check("hatch candidate persists both child and receipt before commit") {
            var value = fixture(); let before = try encoded(value)
            var written: DesktopStore?
            let id = try value.hatch(request(value), owner: "local") { candidate in
                try require(candidate.sessions.count == 2 && candidate.hatchReceipts.count == 1, "Nonatomic candidate")
                written = try JSONDecoder().decode(DesktopStore.self, from: encoded(candidate))
            }
            try require(written?.hatchReceipts[0].childSessionID == id && value.sessions.count == 2, "Candidate not committed")
            try require(try encoded(value) != before && value.sessions[1].messages.isEmpty, "Creation auto-submitted a message")
            try require(value.sessions[1].logicalSessionID == nil && value.sessions[1].syncAccountID == nil, "Copied sync enrollment")
            try require(value.sessions[1].workspaceID == "workspace-fixture", "Workspace reference lost")
        }
        try check("persistence failure leaves live data unchanged") {
            var value = fixture(); let before = try encoded(value)
            do { _ = try value.hatch(request(value), owner: "local") { _ in throw Failure(message: "Disk failure") } }
            catch is Failure { }
            try require(try encoded(value) == before, "Failed commit published a child/receipt")
        }
        try check("lost acknowledgement replay after serialization returns the original ID") {
            var value = fixture(); let r = request(value)
            let id = try value.hatch(r, owner: "local") { _ in }
            value = try JSONDecoder().decode(DesktopStore.self, from: encoded(value))
            value.sessions[0].messages.append(ChatMessage(role: "user", text: "Parent progressed"))
            let replay = try value.hatch(r, owner: "local", busySessionIDs: ["parent"]) { _ in throw Failure(message: "Read-only retry wrote") }
            try require(replay == id && value.sessions.count == 2 && value.hatchReceipts.count == 1, "Retry created a duplicate")
        }
        try check("uncertain commit is reconciled from the persisted candidate, never from stale memory") {
            var value = fixture(); let r = request(value), original = try encoded(value)
            var durable: Data?
            do {
                _ = try value.hatch(r, owner: "local") { candidate in
                    durable = try encoded(candidate)
                    throw Failure(message: "Acknowledgement lost after write")
                }
            } catch is Failure { }
            try require(try encoded(value) == original, "Unacknowledged candidate published")
            var loaded = try DesktopStore.loading(durable!).value
            let originalChild = loaded.hatchReceipts[0].childSessionID
            let replay = try loaded.hatch(r, owner: "local") { _ in throw Failure(message: "Reconciled operation wrote again") }
            try require(replay == originalChild && loaded.sessions.count == 2, "Uncertain durable operation duplicated")
        }
        try check("same operation with changed intent is rejected") {
            var value = fixture(); let r = request(value)
            _ = try value.hatch(r, owner: "local") { _ in }
            let conflict = HatchRequest(operationID: r.operationID, parentSessionID: r.parentSessionID, parentMessageID: r.parentMessageID, expectedRevision: r.expectedRevision, title: "Other intent")
            try rejects { _ = try value.hatch(conflict, owner: "local") { _ in } }
        }
        try check("revision, owner, active-work and archival preconditions fail closed") {
            let base = fixture(), r = request(base)
            var value = base; value.sessions[0].messages.append(ChatMessage(role: "user", text: "New"))
            try rejects { _ = try value.hatch(r, owner: "local") { _ in } }
            value = base; try rejects { _ = try value.hatch(r, owner: "other") { _ in } }
            try rejects { _ = try value.hatch(r, owner: "local", busySessionIDs: ["parent"]) { _ in } }
            value.runtimeStatuses["parent"] = ModelRuntimeStatus(phase: "writing", detail: "fixture", active: true, updatedAt: "fixture")
            try rejects { _ = try value.hatch(r, owner: "local") { _ in } }
            value = base; value.sideTasks = [SideTask(id: "task", sessionID: "parent", title: "Active", state: "summarizing", transcript: [])]
            try rejects { _ = try value.hatch(r, owner: "local") { _ in } }
            value = base; value.pendingApprovals = [PendingCommandApproval(id: "approval", command: "fixture", context: "fixture", reason: "fixture", gatewaySessionID: "parent")]
            try rejects { _ = try value.hatch(r, owner: "local") { _ in } }
            value = base; value.sessions[0].syncAccountID = "other-account"
            try rejects { _ = try value.hatch(r, owner: "local") { _ in } }
            value = base; value.sessions[0].archived = true
            try rejects { _ = try value.hatch(r, owner: "local") { _ in } }
        }
        try check("user, partial, interrupted and blank replies cannot anchor a hatch") {
            for (role, completion, text) in [("user", ChatMessage.Completion.complete, "Text"), ("assistant", .streaming, "Text"), ("assistant", .interrupted, "Text"), ("assistant", .complete, " ")] {
                var value = fixture()
                value.sessions[0].messages = [ChatMessage(id: "anchor", role: role, text: text, completion: completion)]
                try rejects { _ = try value.hatch(request(value), owner: "local") { _ in } }
            }
        }
        try check("snapshot excludes parent future messages and survives later parent mutation") {
            var value = fixture(); let r = request(value)
            let id = try value.hatch(r, owner: "local") { _ in }
            let snapshot = value.sessions[1].fork!.inheritedMessages
            value.sessions[0].messages[1].text = "Parent later changed"
            try require(value.sessions[1].fork?.inheritedMessages == snapshot && snapshot.map(\.id) == ["question", "anchor"], "Snapshot shared mutable history")
            try require(value.sessions[1].id == id, "Child changed")
            _ = try encoded(value)
        }
        try check("nested children retain immediate parent provenance") {
            var value = fixture(); let child = try value.hatch(request(value), owner: "local") { _ in }
            value.sessions[1].messages.append(ChatMessage(id: "nested-anchor", role: "assistant", text: "Nested reply"))
            let r = HatchRequest(operationID: "nested", parentSessionID: child, parentMessageID: "nested-anchor", expectedRevision: value.sessions[1].transcriptRevision, title: "Nested child")
            _ = try value.hatch(r, owner: "local") { _ in }
            try require(value.sessions[2].fork?.parentSessionID == child && value.sessions[2].fork?.inheritedMessages.count == 3, "Nested origin lost")
            _ = try encoded(value)
        }
        try check("parent deletion is blocked; child deletion leaves a durable tombstone") {
            var value = fixture(); let r = request(value), id = try value.hatch(r, owner: "local") { _ in }
            try rejects { _ = try value.removingConversation("parent", owner: "local") }
            value = try value.removingConversation(id, owner: "local")
            value = try JSONDecoder().decode(DesktopStore.self, from: encoded(value))
            try require(value.hatchReceipts[0].state == .deleted, "Tombstone lost")
            try rejects { _ = try value.hatch(r, owner: "local") { _ in } }
            value = try value.removingConversation("parent", owner: "local")
            try require(value.sessions.count == 1 && value.sessions[0].messages.isEmpty, "Last deletion did not create safe blank")
            _ = try encoded(value)
        }
        try check("operation IDs are scoped by owner without crossing profiles") {
            var value = fixture()
            var other = fixture(owner: "other").sessions[0]; other.id = "other-parent"; value.sessions.append(other)
            _ = try value.hatch(request(value), owner: "local") { _ in }
            let r = HatchRequest(operationID: "create-one", parentSessionID: other.id, parentMessageID: "anchor", expectedRevision: other.transcriptRevision, title: "Other child")
            _ = try value.hatch(r, owner: "other") { _ in }
            try require(value.hatchReceipts.count == 2 && Set(value.hatchReceipts.map(\.childSessionID)).count == 2, "Owner scopes collided")
        }
        try check("orphaned forks and tampered receipts cannot be loaded") {
            var value = fixture(); _ = try value.hatch(request(value), owner: "local") { _ in }
            value.sessions.removeFirst()
            try rejects { _ = try encoded(value) }
            value = fixture(); _ = try value.hatch(request(value), owner: "local") { _ in }
            value.hatchReceipts = []
            try rejects { _ = try encoded(value) }
        }
        try check("receipt capacity fails without evicting idempotency history") {
            var value = fixture()
            value.hatchReceipts = (0..<ConversationArchive.receiptLimit).map { index in
                let r = HatchRequest(operationID: "old-\(index)", parentSessionID: "old-parent", parentMessageID: "old-message", expectedRevision: "old-revision", title: "Old")
                return HatchReceipt(owner: "local", request: r, childSessionID: "deleted-\(index)", state: .deleted)
            }
            try rejects { _ = try value.hatch(request(value), owner: "local") { _ in } }
            try require(value.hatchReceipts.count == ConversationArchive.receiptLimit, "Receipts evicted")
        }
        print("Conversation data tests: \(count) passed")
    }
}
