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
            let gateway = AgrippaGateway(startBoundary: { finish in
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
            require(path != "legacy" || saved!.sessions[0].title == "fixture", "Legacy admission did not persist the local title")
            require(path != "repair" || saved!.sessions[0].title == "Untitled", "Repair session acquired a prompt title")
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
        let gateway = AgrippaGateway(startBoundary: { $0(.success(())) }, requestBoundary: { method, params, finish in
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
        require(messages().last(where: { $0.role == "user" })?.timestampMs != nil, "User admission omitted its timestamp")
        if !sideTask { require(messages().last?.timestampMs == nil, "Placeholder acquired a timestamp before any reply") }
        gateway.onDelta?(id, "first"); wait { messages().last?.text == "first" }
        let messageID = messages().last!.id, replyTimestamp = messages().last!.timestampMs
        let durableRows = sideTask ? saved?.sideTasks[0].transcript : saved?.sessions[0].messages
        require(replyTimestamp != nil && durableRows?.last?.timestampMs == replyTimestamp,
                "First visible response time was missing before completion")
        require(messages().last?.completion == .streaming, "Callback did not mark streaming")
        if !sideTask {
            require(saved?.sessions[0].title == "Synthetic prompt", "Saved conversation still displayed the default title")
            let revision = saved?.sessions[0].transcriptRevision
            app.handleAction("session.rename", payload: ["id": id, "title": "  运行中的对话  "])
            require(saved?.sessions[0].title == "运行中的对话" && saved?.sessions[0].transcriptRevision == revision,
                    "Renaming during generation must only change the name")
        }
        gateway.onDelta?(id, " second"); wait { messages().last?.text == "first second" }
        require(messages().last?.id == messageID, "Delta changed message ID")
        gateway.onApproval?(AgrippaGateway.Approval(rpcID: "synthetic-approval", sessionID: id, requestID: "request-1", command: "synthetic only", description: "fixture"))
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
        if !sideTask {
            require(decoded.sessions[0].title == "运行中的对话", "Completion replaced the manual title")
            app.handleAction("session.rename", payload: ["id": id, "title": "   "])
            require(saved?.sessions[0].title == "运行中的对话", "A blank rename erased the title")
            app.handleAction("session.rename", payload: ["id": id, "title": "新建对话"])
            let renamed = try DesktopStore.loading(encoded(saved!))
            require(renamed.value.sessions[0].title == "新建对话" && !renamed.requiresWriteback,
                    "Explicit placeholder rename was lost on restart")
        }
        let stored = sideTask ? decoded.sideTasks[0].transcript : decoded.sessions[0].messages
        require(stored.last?.id == messageID && stored.last?.timestampMs == replyTimestamp,
                "Completion changed the saved response identity or timestamp")
        let before = messages().count
        gateway.onComplete?(id, "Duplicate final"); flush()
        require(messages().count == before && messages().last?.text == "Final fixture", "Late callback changed completed transcript")
        if !sideTask {
            app.handleAction("message.send", payload: ["id": id, "text": "A second prompt"])
            wait { submits == 2 }
            require(saved?.sessions[0].title == "新建对话", "Sending replaced a deliberate default-looking title")
        }
        print("PASS native \(sideTask ? "side-task" : "main") deltas/completion/reload preserve ID and fence late callback")
    }

    static func graphIntegration() throws {
        var value = seeded(); let (id, request) = try hatch(&value)
        var writes: [DesktopStore] = [], starts = 0
        let gateway = AgrippaGateway(startBoundary: { starts += 1; $0(.success(())) }, requestBoundary: { _, _, _ in fatalError("Hatch reached old runtime") })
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
            let gateway = AgrippaGateway(startBoundary: { finish in
                DispatchQueue.main.async {
                    starts += 1
                    if starts == 3 { finish(.failure(URLError(.cannotConnectToHost))) }
                    else { finish(.success(())) }
                }
            }, requestBoundary: { _, _, finish in finish(["ok": true]) })
            let app = AppDelegate(store: value, gateway: gateway, persist: { saved = $0 })
            func probe(_ store: DesktopStore) -> Bool {
                var ok: Bool?
                gateway.conversationCall("fixture.probe", params: [:], configuration: AgrippaHarnessConfiguration.yaml(store: store), environment: [:]) { ok = $0["ok"] as? Bool == true }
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
            let gateway = AgrippaGateway(startBoundary: { finish in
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
            gateway.conversationCall("fixture.warm", params: [:], configuration: AgrippaHarnessConfiguration.yaml(store: initial), environment: [:]) { _ in warm = true }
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
        require(AgrippaHarnessConfiguration.executionRoutes(store: restored).map(\.key) == ["fixture/folder/second"], "Single choice must have no fallbacks")
        require(AgrippaHarnessConfiguration.approvalRoutes(store: restored).map(\.key) == ["fixture/synthetic"], "Review route changed")
        saved = nil
        app.handleAction("model.select", payload: ["single": false])
        wait { saved != nil }
        require(AgrippaHarnessConfiguration.executionRoutes(store: saved!).map(\.key) == store.modelHierarchy, "Lost hierarchy")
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

    static func singleModelEffort() throws {
        let first = "fixture/synthetic", second = "fixture/folder/second"
        var store = routedStore()
        var fallback = store.providers[0]
        fallback.adapter = "openai_codex"
        require(!fallback.supportsEffort("max", for: "gpt-5.4") && fallback.supportsEffort("max", for: "gpt-6-astra"),
                "Stored effort without catalog metadata must match the visible model options")
        fallback.adapter = "anthropic"
        require(fallback.supportsEffort("max", for: "claude-opus-4-6") &&
                !fallback.supportsEffort("xhigh", for: "claude-opus-4-6") &&
                !fallback.supportsEffort("low", for: "claude-haiku-4-5"), "Anthropic fallback differs from the picker")
        fallback.reasoningLevels = ["claude-haiku-4-5": ["medium"]]
        require(fallback.supportsEffort("medium", for: "claude-haiku-4-5"), "Catalog must supersede fallback")
        store.preferences.approvalReviewerHierarchy = [first]
        let initial = #"{"data":[{"id":"synthetic","supported_reasoning_levels":[{"effort":"high","description":"private catalog metadata"},"none","high","ultra"]},{"id":"folder/second","supported_reasoning_efforts":[]},{"id":"legacy-model"}]}"#
        var reply = initial
        var held: (([String: Any]) -> Void)?
        let gateway = AgrippaGateway(startBoundary: { $0(.success(())) }, requestBoundary: { _, _, finish in held = finish })
        var saved: DesktopStore?, fail = false
        let app = AppDelegate(store: store, gateway: gateway, persist: { candidate in
            if fail { throw URLError(.cannotWriteToFile) }
            saved = candidate
        }, modelCredential: { _ in nil }, modelNetwork: { request, complete in
            complete(Data(reply.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil), nil)
        })
        func edit(_ action: String, _ payload: [String: Any]) {
            saved = nil
            app.handleAction(action, payload: payload)
            wait { saved != nil }
            flush()
        }
        func reject(_ model: String, _ effort: String) {
            let errors = app.errorsForTesting.count
            saved = nil
            app.handleAction("model.effort", payload: ["model": model, "effort": effort])
            wait { app.errorsForTesting.count > errors }
            require(saved == nil, "Rejected effort changed the persisted store")
        }
        app.handleAction("provider.refresh", payload: ["id": "fixture"])
        wait { app.stateForTesting.providers[0].models.contains("folder/second") }
        let refreshed = String(decoding: try encoded(app.stateForTesting), as: UTF8.self)
        let providers = app.webStateForTesting["providers"] as! [[String: Any]]
        require(providers[0]["reasoningLevels"] as? [String: [String]] == ["folder/second": [], "synthetic": ["high", "none"]], "Catalog omitted ordered reasoning metadata")
        require(!refreshed.contains("private catalog metadata") && !refreshed.contains("ultra"), "Untrusted catalog metadata reached the store")
        edit("model.select", ["single": true, "model": first])
        reject(second, "high"); reject(first, "ultra"); reject(first, "low")
        edit("model.effort", ["model": first, "effort": "none"])
        var warm = false
        let explicit = AgrippaHarnessConfiguration.yaml(store: saved!)
        require(explicit.contains("\nmodel:\n") && explicit.components(separatedBy: "agrippa_reasoning_effort: \"none\"").count == 2, "Explicit none was not quoted on the primary route alone")
        gateway.conversationCall("fixture.hold", params: [:], configuration: explicit, environment: [:]) { _ in warm = true }
        wait { held != nil }
        reject(first, "high")
        reply = initial.replacingOccurrences(of: ",\"none\"", with: "")
        app.handleAction("provider.refresh", payload: ["id": "fixture"])
        wait {
            (app.connectionForTesting["modelRefresh"] as? [String: [String: String]])?["fixture"]?["status"] == "error"
        }
        require(AgrippaHarnessConfiguration.yaml(store: app.stateForTesting) == explicit, "Busy refresh changed the live effort")
        let runtimeCurrent = gateway.currentCallbackValidator()
        held?([:]); wait { warm }
        saved = nil
        app.handleAction("provider.refresh", payload: ["id": "fixture"])
        wait { !runtimeCurrent() }
        require(!AgrippaHarnessConfiguration.yaml(store: saved!).contains("agrippa_reasoning_effort"), "A withdrawn effort reached the proposal")
        fail = true; reject(first, "high"); fail = false
        require(!AgrippaHarnessConfiguration.yaml(store: app.stateForTesting).contains("agrippa_reasoning_effort"), "A failed save changed the live effort")
        edit("model.effort", ["model": first, "effort": "high"])
        edit("model.select", ["single": true, "model": second]); reject(second, "none")
        edit("model.select", ["single": false]); reject(first, "high")
        require(!AgrippaHarnessConfiguration.yaml(store: app.stateForTesting).contains("agrippa_reasoning_effort"), "Hierarchy inherited a single-model effort")
        edit("model.select", ["single": true, "model": first])
        let reopened = try DesktopStore.loading(encoded(saved!)).value
        require(AgrippaHarnessConfiguration.yaml(store: reopened).contains("agrippa_reasoning_effort: \"high\""), "Restart lost the selected model's effort")
        edit("model.effort", ["model": first, "effort": "default"])
        require(!AgrippaHarnessConfiguration.yaml(store: saved!).contains("agrippa_reasoning_effort"), "Default emitted an effort")
        var raw = try JSONSerialization.jsonObject(with: encoded(saved!)) as! [String: Any]
        var prefs = raw["preferences"] as! [String: Any]
        prefs["modelEfforts"] = [first: "ultra", second: "none"]
        raw["preferences"] = prefs
        let invalid = try DesktopStore.loading(JSONSerialization.data(withJSONObject: raw)).value
        let sanitized = String(decoding: try encoded(invalid), as: UTF8.self)
        require(!sanitized.contains("ultra") && !AgrippaHarnessConfiguration.yaml(store: invalid).contains("agrippa_reasoning_effort"), "Invalid persisted effort survived loading")
        edit("model.effort", ["model": first, "effort": "high"])
        edit("provider.pause", ["id": "fixture"]); reject(first, "high")
        require(!AgrippaHarnessConfiguration.yaml(store: saved ?? app.stateForTesting).contains("agrippa_reasoning_effort"), "Paused provider emitted an effort")
        edit("provider.delete", ["id": "fixture"])
        let removed = String(decoding: try encoded(saved!), as: UTF8.self)
        require(removed.contains(#""modelEfforts":{}"#), "Deleted provider left a model effort")
        print("PASS native single-model effort catalog, routing, idle guards, persistence and deletion")
    }

    static func reviseAndSteer() throws {
        var submits = 0, revisions = 0, steers = 0, first = ""
        let gateway = AgrippaGateway(startBoundary: { $0(.success(())) }, requestBoundary: { method, params, finish in
            let id = params["conversation_id"] as? String ?? "main"
            let operation = params["operation_id"] as? String ?? ""
            switch method {
            case "agrippa.conversation.open":
                finish(["conversation_id": id, "session_id": "runtime-" + id, "stored_session_id": "stored-" + id, "status": "ready"])
            case "agrippa.conversation.submit":
                submits += 1
                first = operation
                finish(["operation_id": operation, "conversation_id": id, "status": "running", "can_steer": true, "can_revise": true])
            case "agrippa.conversation.steer":
                steers += 1
                finish(["operation_id": operation, "conversation_id": id, "status": "running",
                        "steers": [["item_id": params["item_id"]!, "status": "pending"]]])
            case "agrippa.conversation.revise":
                revisions += 1
                require(params["source_operation_id"] as? String == first, "Revision targeted the wrong operation")
                finish(["operation_id": operation, "conversation_id": params["child_conversation_id"]!, "status": "complete", "kind": "hatch"])
            default: finish([:])
            }
        })
        let app = AppDelegate(store: routedStore(), gateway: gateway, persist: { _ in })
        app.seedProviderSecretForTesting("fixture")
        app.configureRuntimeCallbacksForTesting()
        app.handleAction("message.send", payload: ["sessionID": "main", "text": "original"])
        wait { app.stateForTesting.conversationIntents.first?.status == "running" }
        let one = UUID().uuidString, two = UUID().uuidString
        for item in [one, two] {
            app.handleAction("message.queue", payload: ["sessionID": "main", "itemID": item, "after": first, "text": item])
        }
        app.handleAction("queue.move", payload: ["sessionID": "main", "itemID": two, "direction": -1])
        require(app.stateForTesting.sessions.first?.followUps?.items.first?.id == two, "Moving a follow-up did not change its execution order")
        for item in [one, two] { app.handleAction("queue.remove", payload: ["sessionID": "main", "itemID": item]) }
        let note = ["sessionID": "main", "operationID": first, "itemID": UUID().uuidString, "text": "steer me"]
        app.handleAction("message.steer", payload: note)
        app.handleAction("message.steer", payload: note)
        wait { steers == 1 }
        gateway.onManagedComplete?(["operation_id": first, "conversation_id": "main", "purpose": "normal",
            "steers": [["item_id": note["itemID"]!, "status": "missed"]], "can_revise": true, "anchor_id": "anchor"], "old response")
        wait { app.stateForTesting.runtimeStatuses["main"]?.active == false }
        let parent = app.stateForTesting.sessions[0]
        let request = ["sessionID": "main", "operationID": UUID().uuidString, "messageID": parent.messages[0].id,
                       "expectedRevision": parent.transcriptRevision, "mode": "rewind"]
        app.handleAction("conversation.revise", payload: request)
        app.handleAction("conversation.revise", payload: request)
        wait { app.stateForTesting.sessions.count == 2 }
        let reloaded = try DesktopStore.loading(encoded(app.stateForTesting)).value
        require(submits == 1 && revisions == 1 && steers == 1 && reloaded.sessions[1].displayMessages.isEmpty,
                "Double action or rewind unexpectedly executed")
        require(reloaded.sessions[0].messages == parent.messages && reloaded.selectedSessionID == reloaded.sessions[1].id,
                "Rewind overwrote parent or selected the wrong version")
        print("PASS native queue move, isolated steer, duplicate action and first-message rewind")
    }

    static func main() throws {
        try reviseAndSteer()
        try selectionAndExport()
        try singleModelEffort()
        try migration(); try callbackIdentity(sideTask: false); try callbackIdentity(sideTask: true); try graphIntegration()
        try admissionFailures()
        idleRouteChanges(); try routeChanges()
        print("Native conversation integration: 17 groups passed")
    }
}
