import Foundation

/// Production AppDelegate + production store/serialization and callback code.
/// Runtime, persistence, credentials and network are synthetic/injected; no app,
/// window, WebView, model or helper process is launched.
@main struct ConversationAppTests {
    static func require(_ value: @autoclosure () -> Bool, _ message: String) {
        if !value() { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }
    }
    static func wait(_ predicate: () -> Bool) {
        let deadline = Date().addingTimeInterval(5)
        while !predicate(), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.002)) }
        require(predicate(), "Native conversation callback timed out")
    }
    static func flush() { var done = false; DispatchQueue.main.async { done = true }; wait { done } }
    static func encoded(_ value: DesktopStore) throws -> Data {
        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]; return try encoder.encode(value)
    }
    static func seeded() -> DesktopStore {
        var value = DesktopStore.defaultValue
        value.sessions[0].messages = [ChatMessage(id: "anchor", role: "assistant", text: "Completed fixture")]
        return value
    }
    static func hatch(_ value: inout DesktopStore, operation: String = "fixture-hatch") throws -> (String, HatchRequest) {
        let parent = value.sessions[0]
        let request = HatchRequest(operationID: operation, parentSessionID: parent.id, parentMessageID: "anchor", expectedRevision: parent.transcriptRevision, title: "Fixture child")
        return (try value.hatch(request, owner: "local") { _ in }, request)
    }

    static func migration() throws {
        let legacy = Data(#"{"sessions":[{"id":"legacy","title":"Old","pinned":false,"archived":false,"messages":[{"role":"user","text":"Keep"},{"role":"assistant","text":"Keep too"}]}]}"#.utf8)
        var app: AppDelegate!, saved: DesktopStore?
        app = AppDelegate(persist: { candidate in
            require(app.stateForTesting.sessions[0].id == "main", "Migration published before persistence")
            saved = candidate
        })
        require(app.loadStoreDataForTesting(legacy), "Legacy migration failed")
        require(saved?.sessions[0].id == "legacy" && app.stateForTesting.sessions[0].messages[0].id == saved?.sessions[0].messages[0].id, "Migrated IDs not committed from saved candidate")
        let reloaded = try DesktopStore.loading(encoded(saved!))
        require(!reloaded.requiresWriteback, "Saved native candidate migrates again")
        print("PASS native migration persists identities before installing live store")

        var writes = 0
        let failed = AppDelegate(persist: { _ in writes += 1; throw URLError(.cannotWriteToFile) })
        require(!failed.loadStoreDataForTesting(legacy), "Failed migration was accepted")
        failed.handleAction("message.send", payload: ["text": "must not run"])
        require(writes == 1 && failed.stateForTesting.sessions[0].messages.isEmpty, "Failed migration exposed or later overwrote state")
        print("PASS failed migration blocks later mutation/save")

        var raw = try JSONSerialization.jsonObject(with: encoded(DesktopStore.defaultValue)) as! [String: Any]
        raw["schemaVersion"] = 999
        var futureWrites = 0
        let future = AppDelegate(persist: { _ in futureWrites += 1 })
        let futureData = try JSONSerialization.data(withJSONObject: raw)
        require(!future.loadStoreDataForTesting(futureData), "Future schema accepted")
        future.handleAction("session.new")
        require(futureWrites == 0, "Future schema was overwritten")
        print("PASS future schema cannot be replaced by default state")
    }

    static func routedStore() -> DesktopStore {
        var value = DesktopStore.defaultValue
        value.providers = [ProviderConfig(id: "fixture", kind: "api", adapter: "openai_compatible", title: "Fixture", endpoint: "https://invalid.example", paused: false, models: ["synthetic"], lastRefresh: "fixture")]
        value.modelHierarchy = ["fixture/synthetic"]
        return value
    }

    static func admissionFailures() throws {
        var violations = [String]()
        for path in ["side", "legacy", "repair"] {
            var value = routedStore()
            if path == "legacy" { value.sessions[0].logicalSessionID = "logical" }
            if path == "repair" { value.sessions[0].repairTicketID = "issue" }
            let original = try encoded(value)
            var fail = true, writes = 0, starts = 0, submits = 0, saved: DesktopStore?
            let gateway = HermesGateway(startBoundary: { finish in
                starts += 1; finish(.success(()))
            }, requestBoundary: { method, _, finish in
                if method == "session.create" { finish(["session_id": "fixture-runtime"]) }
                else if method == "prompt.submit" { submits += 1; finish([:]) }
                else { fatalError("Unexpected RPC") }
            })
            if path == "repair" { gateway.bind(localID: "main", runtimeID: "repair-runtime") }
            let app = AppDelegate(store: value, gateway: gateway, persist: { candidate in
                writes += 1
                if fail { throw URLError(.cannotWriteToFile) }
                require(starts == 0, "\(path) started before save")
                saved = candidate
            })
            app.seedProviderSecretForTesting("fixture")
            func send() {
                app.handleAction(path == "side" ? "task.start" : "message.send",
                    payload: ["sessionID": "main", "title": "fixture", "text": "fixture"])
            }
            send()
            var idle: Bool?
            gateway.checkIdle { idle = $0 }; wait { idle != nil }
            let current = try encoded(app.stateForTesting)
            guard starts == 0, submits == 0, idle == true, writes == 1, current == original,
                  app.errorsForTesting.last?.0 == "store.save" else {
                violations.append("\(path): starts=\(starts), writes=\(writes), rollback=\(current == original)")
                continue
            }
            fail = false; send(); wait { submits == 1 }
            let durable = try encoded(saved!), live = try encoded(app.stateForTesting)
            require(durable == live && starts == 1 && writes == 2, "\(path) retry was not durable exactly once")
            let id = path == "side" ? saved!.sideTasks.first!.id : "main"
            require(saved!.runtimeStatuses[id]?.active == true, "\(path) missing recoverable status")
            require(path == "side" ? saved!.sideTasks.count == 1 : saved!.sessions[0].messages.count == 1, "\(path) duplicated retry")
            print("PASS \(path) failed admission blocks dispatch and allows retry")
        }
        require(violations.isEmpty, violations.joined(separator: "; "))
    }

    static func callbackIdentity(sideTask: Bool) throws {
        var value = routedStore()
        if sideTask { value.sideTasks = [SideTask(id: "task", sessionID: "main", title: "Fixture task", state: "completed", transcript: [])] }
        var submits = 0, saved: DesktopStore?, managedOperation = ""
        let gateway = HermesGateway(startBoundary: { $0(.success(())) }, requestBoundary: { method, params, finish in
            if method == "session.create" { finish(["session_id": "fixture-runtime"]) }
            else if method == "agrippa.conversation.open" { finish(["conversation_id": "main", "session_id": "fixture-runtime", "stored_session_id": "stored-fixture", "status": "ready"]) }
            else if method == "agrippa.conversation.submit" {
                managedOperation = params["operation_id"] as! String; submits += 1
                finish(["operation_id": managedOperation, "conversation_id": "main", "status": "running"])
            }
            else if method == "prompt.submit" { submits += 1; finish([:]) }
            else { finish([:]) }
        })
        let app = AppDelegate(store: value, gateway: gateway, persist: { saved = $0 }, modelNetwork: { _, _ in fatalError("Unexpected network") })
        app.seedProviderSecretForTesting("fixture"); app.configureRuntimeCallbacksForTesting()
        let id = sideTask ? "task" : "main"
        app.handleAction(sideTask ? "task.message" : "message.send", payload: ["id": id, "text": "Synthetic prompt"])
        wait { submits == 1 }
        func messages() -> [ChatMessage] { sideTask ? app.stateForTesting.sideTasks[0].transcript : app.stateForTesting.sessions[0].messages }
        gateway.onDelta?(id, "first"); wait { messages().last?.text == "first" }
        let messageID = messages().last!.id
        require(messages().last?.completion == .streaming, "Callback did not mark streaming")
        gateway.onDelta?(id, " second"); wait { messages().last?.text == "first second" }
        require(messages().last?.id == messageID, "Delta changed message ID")
        gateway.onApproval?(HermesGateway.Approval(rpcID: "synthetic-approval", sessionID: id, requestID: "request-1", command: "synthetic only", description: "fixture"))
        wait { app.stateForTesting.pendingApprovals.count == 1 }
        gateway.onRequestCancelled?("other-conversation", "synthetic-approval"); flush()
        require(app.stateForTesting.pendingApprovals.count == 1, "Wrong conversation removed pending approval")
        gateway.onRequestCancelled?(id, "synthetic-approval")
        wait { app.stateForTesting.pendingApprovals.isEmpty }
        if sideTask { gateway.onComplete?(id, "Final fixture") }
        else { gateway.onManagedComplete?(["conversation_id": id, "operation_id": managedOperation, "purpose": "normal", "anchor_id": "real-synthetic-anchor"], "Final fixture") }
        wait { app.stateForTesting.runtimeStatuses[id]?.active == false }
        require(messages().last?.id == messageID && messages().last?.completion == .complete, "Final callback changed ID/completion")
        let decoded = try JSONDecoder().decode(DesktopStore.self, from: encoded(saved!))
        let stored = sideTask ? decoded.sideTasks[0].transcript : decoded.sessions[0].messages
        require(stored.last?.id == messageID, "Saved callback identity changed")
        let before = messages().count
        gateway.onComplete?(id, "Duplicate final"); flush()
        require(messages().count == before && messages().last?.text == "Final fixture", "Late callback changed completed transcript")
        print("PASS native \(sideTask ? "side-task" : "main") deltas/completion/reload preserve ID and fence late callback")
    }

    static func graphIntegration() throws {
        var value = seeded(); let (id, request) = try hatch(&value)
        var writes: [DesktopStore] = [], starts = 0
        let gateway = HermesGateway(startBoundary: { starts += 1; $0(.success(())) }, requestBoundary: { _, _, _ in fatalError("Hatch reached old runtime") })
        let app = AppDelegate(store: value, gateway: gateway, persist: { writes.append($0) })
        app.handleAction("session.select", payload: ["id": id])
        app.handleAction("message.send", payload: ["text": "Never submit display-only context"])
        app.handleAction("task.start", payload: ["title": "Never submit side task"])
        app.handleAction("session.duplicate", payload: ["id": id])
        require(starts == 0 && app.stateForTesting.sessions.count == 2 && app.stateForTesting.sessions[1].messages.isEmpty, "Data-only hatch ran or lost its provenance fence")
        app.handleAction("session.delete", payload: ["id": "main"])
        require(app.stateForTesting.sessions.count == 2, "Parent deleted with living children")
        app.handleAction("session.delete", payload: ["id": id])
        require(app.stateForTesting.sessions.count == 1 && app.stateForTesting.hatchReceipts[0].state == .deleted, "Child deletion lost durable tombstone")
        var restarted = try JSONDecoder().decode(DesktopStore.self, from: encoded(writes.last!))
        do { _ = try restarted.hatch(request, owner: "local") { _ in fatalError("Deleted replay persisted") }; require(false, "Deleted child resurrected") }
        catch ConversationStoreError.deletedOperation { }
        print("PASS native data-only hatch fence, parent protection and child tombstone")

        value = seeded(); _ = try hatch(&value)
        let failed = AppDelegate(store: value, persist: { _ in throw URLError(.cannotWriteToFile) })
        failed.handleAction("session.delete", payload: ["id": value.sessions[1].id])
        require(failed.stateForTesting.sessions.count == 2 && failed.stateForTesting.hatchReceipts[0].state == .created, "Failed deletion published candidate")
        failed.handleAction("session.new")
        require(failed.stateForTesting.sessions.count == 2, "Uncertain storage allowed another mutation")
        print("PASS native deletion persistence failure retains live graph and fences writes")

        var foreign = seeded(); foreign.sessions[0].runtimeOwner = "foreign"
        let r = HatchRequest(operationID: "foreign", parentSessionID: "main", parentMessageID: "anchor", expectedRevision: foreign.sessions[0].transcriptRevision, title: "Foreign child")
        _ = try foreign.hatch(r, owner: "foreign") { _ in }
        let isolated = AppDelegate(store: foreign, persist: { _ in })
        require(isolated.visibleForTesting.sessions.isEmpty && isolated.visibleForTesting.hatchReceipts.isEmpty, "Foreign graph/receipt leaked to visible profile")
        _ = try encoded(isolated.visibleForTesting)
        print("PASS visible state excludes other profile hatch receipts and snapshots")
    }
    static func idleRouteChanges() {
        var failures = [String]()
        for prefix in ["model", "approvalReviewer"] {
            var value = routedStore()
            value.providers[0].models.append("second")
            var starts = 0, saved: DesktopStore?
            let gateway = HermesGateway(startBoundary: { finish in
                DispatchQueue.main.async {
                    starts += 1
                    if starts == 3 { finish(.failure(URLError(.cannotConnectToHost))) }
                    else { finish(.success(())) }
                }
            }, requestBoundary: { _, _, finish in finish(["ok": true]) })
            let app = AppDelegate(store: value, gateway: gateway, persist: { saved = $0 })
            func probe(_ store: DesktopStore) -> Bool {
                var ok: Bool?
                gateway.conversationCall("fixture.probe", params: [:], configuration: HermesHarnessConfiguration.yaml(store: store), environment: [:]) { ok = $0["ok"] as? Bool == true }
                wait { ok != nil }; return ok!
            }
            require(probe(value), "Initial launch failed")
            app.handleAction(prefix + ".enable", payload: ["model": "fixture/second", "index": 0])
            wait { saved != nil }
            if !probe(saved!) || starts != 2 { failures.append("\(prefix) idle next RPC blocked: starts=\(starts)"); continue }
            require(!probe(value), "Changed-configuration guard bypassed")
            saved = nil
            app.handleAction(prefix + ".disable", payload: ["model": "fixture/second"])
            wait { saved != nil }
            require(!probe(value) && starts == 3, "\(prefix) launch failure was not surfaced")
            require(probe(app.stateForTesting) && starts == 4, "\(prefix) retry did not use saved routes")
        }
        require(failures.isEmpty, failures.joined(separator: "; "))
        print("PASS idle enable/disable applies both routes and preserves gateway mismatch guard")
    }

    static func routeChanges() throws {
        var initial = routedStore()
        initial.providers[0].models.append("second")
        initial.modelHierarchy.append("fixture/second")
        initial.preferences.approvalReviewerHierarchy = initial.modelHierarchy
        initial.sessions[0].canonicalBinding = CanonicalBinding(storedSessionID: "stored-fixture")
        let original = try encoded(initial)
        var failures = [String]()
        for prefix in ["model", "approvalReviewer"] {
            let action = prefix + ".reorder", payload = ["from": 1, "to": 0]
            for status in ["pending", "unknown", "running"] {
                var busy = initial
                busy.conversationIntents = [ConversationIntent(id: "saved", owner: "local", kind: .submit, conversationID: "main", status: status)]
                var writes = 0
                let app = AppDelegate(store: busy, persist: { _ in writes += 1 })
                app.handleAction(action, payload: payload)
                wait { !app.errorsForTesting.isEmpty || writes != 0 }
                if writes != 0 || app.stateForTesting.conversationIntents != busy.conversationIntents || app.errorsForTesting.last?.0 != action {
                    failures.append("\(prefix) accepted \(status)")
                }
            }
            var starts = 0, submits = 0, fail = false, saved: DesktopStore?, held: (([String: Any]) -> Void)?
            let gateway = HermesGateway(startBoundary: { finish in
                DispatchQueue.main.async { starts += 1; finish(.success(())) }
            }, requestBoundary: { method, params, finish in
                DispatchQueue.main.async {
                    switch method {
                    case "fixture.warm": held = finish
                    case "agrippa.conversation.open":
                        require(params["require_existing"] as? Bool == true && params["messages"] == nil, "Canonical session recreated")
                        finish(["conversation_id": "main", "session_id": "runtime", "stored_session_id": "stored-fixture", "status": "ready"])
                    case "agrippa.conversation.submit":
                        submits += 1
                        finish(["operation_id": params["operation_id"]!, "conversation_id": "main", "status": "running"])
                    default: fatalError("Unexpected route RPC")
                    }
                }
            })
            let app = AppDelegate(store: initial, gateway: gateway, persist: { candidate in
                if fail { throw URLError(.cannotWriteToFile) }; saved = candidate
            })
            app.seedProviderSecretForTesting("fixture")
            var warm = false
            gateway.conversationCall("fixture.warm", params: [:], configuration: HermesHarnessConfiguration.yaml(store: initial), environment: [:]) { _ in warm = true }
            wait { held != nil }
            let stillCurrent = gateway.currentCallbackValidator()
            app.handleAction(action, payload: payload)
            wait { saved != nil || !app.errorsForTesting.isEmpty }
            if saved != nil || !stillCurrent() { failures.append("\(prefix) accepted edit during pending RPC"); held?([:]); continue }
            held?([:]); wait { warm }
            fail = true; app.handleAction(action, payload: payload)
            wait { app.errorsForTesting.last?.0 == "store.save" }
            let unchanged = try encoded(app.stateForTesting)
            require(unchanged == original && stillCurrent(), "\(prefix) failed save changed routes or stopped runtime")
            fail = false; app.handleAction(action, payload: payload)
            wait { saved != nil }
            let expected = prefix == "model" ? saved!.modelHierarchy : saved!.preferences.approvalReviewerHierarchy
            require(expected == initial.modelHierarchy.reversed() && saved!.sessions[0].canonicalBinding == initial.sessions[0].canonicalBinding, "\(prefix) not saved")
            app.handleAction("message.send", payload: ["text": "next"])
            wait { submits == 1 || app.stateForTesting.conversationIntents.last?.status == "failed" }
            require(starts == 2 && submits == 1 && !stillCurrent(), "\(prefix) next turn did not restart")
            let operation = app.stateForTesting.conversationIntents.last!.id
            let current = gateway.currentCallbackValidator(), errors = app.errorsForTesting.count
            app.handleAction(prefix + ".disable", payload: ["model": "fixture/second"])
            wait { app.errorsForTesting.count > errors }
            require(current() && app.stateForTesting.conversationIntents.last?.id == operation, "Active turn was disturbed")
            print("PASS \(prefix) idle restart, canonical next turn, busy fences and save retry")
        }
        require(failures.isEmpty, failures.joined(separator: "; "))
    }

    static func selectionAndExport() throws {
        var store = routedStore()
        store.providers[0].models.append("folder/second")
        store.modelHierarchy.append("fixture/folder/second")
        store.preferences.approvalReviewerHierarchy = ["fixture/synthetic"]
        var saved: DesktopStore?
        let app = AppDelegate(store: store, persist: { saved = $0 })
        app.handleAction("model.select", payload: ["single": true, "model": "fixture/folder/second"])
        wait { saved != nil }
        let restored = try JSONDecoder().decode(DesktopStore.self, from: encoded(saved!))
        require(HermesHarnessConfiguration.executionRoutes(store: restored).map(\.key) == ["fixture/folder/second"], "Single choice must have no fallbacks")
        require(HermesHarnessConfiguration.approvalRoutes(store: restored).map(\.key) == ["fixture/synthetic"], "Review route changed")
        saved = nil
        app.handleAction("model.select", payload: ["single": false])
        wait { saved != nil }
        require(HermesHarnessConfiguration.executionRoutes(store: saved!).map(\.key) == store.modelHierarchy, "Lost hierarchy")
        saved = nil
        app.handleAction("model.select", payload: ["single": true])
        wait { saved != nil }
        require(saved?.preferences.singleModel == "fixture/folder/second", "Lost single choice")
        saved = nil
        app.handleAction("model.select", payload: ["single": true, "model": "fixture/unknown"])
        wait { !app.errorsForTesting.isEmpty }
        require(saved == nil, "Unknown model should not be saved")
        var session = store.sessions[0]
        session.workspacePath = "/private/test"
        session.messages = [ChatMessage(role: "user", text: "问题"), ChatMessage(role: "assistant", text: "**答案**")]
        require(session.markdownExport(chinese: true) == "# Untitled\n\n## 你\n\n问题\n\n## Agrippa\n\n**答案**\n", "Unexpected Markdown")
        print("PASS persisted model mode, single selection, hierarchy restore, reviewer independence and Markdown")
    }

    static func main() throws {
        try selectionAndExport()
        try migration(); try callbackIdentity(sideTask: false); try callbackIdentity(sideTask: true); try graphIntegration()
        try admissionFailures()
        idleRouteChanges(); try routeChanges()
        print("Native conversation integration: 15 groups passed")
    }
}
