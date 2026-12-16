import Foundation

/// Runs the production dispatcher without creating an app, process, or socket.
@main
struct AgrippaGatewayEventTests {
    static func require(_ value: Bool, _ message: String) {
        guard value else {
            FileHandle.standardError.write(Data((message + "\n").utf8))
            exit(1)
        }
    }

    static func drain(_ gateway: AgrippaGateway) {
        let done = DispatchSemaphore(value: 0)
        // start defaults false; this only drains earlier account/binding changes.
        gateway.guardianCall("guardian.status") { _ in done.signal() }
        require(done.wait(timeout: .now() + 5) == .success, "gateway queue did not drain")
    }

    static func interactiveTurns() throws {
        var store = DesktopStore.defaultValue
        store.providers = [ProviderConfig(id: "fixture", kind: "api", adapter: "openai_compatible", title: "Fixture",
            endpoint: "https://invalid.example", paused: false, models: ["model"], lastRefresh: "fixture")]
        store.modelHierarchy = ["fixture/model"]
        store.preferences.notifications = false
        let todo = ["id": "1", "content": "Select placement", "status": "pending"]
        let questions: [[String: Any]] = [["qid": "q0", "question": "Notes?"],
            ["qid": "q1", "question": "Clubs?", "choices": ["摄影", "艺术"], "multi_select": true]]
        let replay: [String: Any] = ["method": "clarify", "id": "srq-replay",
            "params": ["session_id": "runtime", "questions": questions, "answers": ["q0": ""]]]
        var frames: [[String: Any]] = [], locks: [[String: Any]] = [], interrupted: [String] = []
        let gateway = AgrippaGateway(startBoundary: { $0(.success(())) }, requestBoundary: { method, params, finish in
            switch method {
            case "agrippa.conversation.open":
                finish(["conversation_id": "main", "session_id": "runtime", "stored_session_id": "history", "status": "ready",
                        "pending_questions": [replay], "todo_state": ["todos": [todo], "revision": 1]])
            case "agrippa.conversation.submit":
                finish(["operation_id": params["operation_id"]!, "conversation_id": "main", "status": "running"])
            case "agrippa.conversation.operation", "agrippa.conversation.cancel":
                finish(["operation_id": params["operation_id"]!, "conversation_id": "main", "status": "failed"])
            case "session.create": finish(["session_id": "side"])
            case "prompt.submit": finish([:])
            case "clarify.lock":
                locks.append(params)
                finish(["status": "ok", "remaining": locks.count == 1 ? ["q1"] : []])
            case "session.interrupt":
                interrupted.append(params["session_id"] as! String)
                finish(["status": "interrupted"])
            default: fatalError("Unexpected RPC \(method)")
            }
        })
        gateway.sentFrameForTesting = { frames.append($0) }
        let app = AppDelegate(store: store, gateway: gateway, persist: { _ in })
        app.seedProviderSecretForTesting("fixture")
        app.configureRuntimeCallbacksForTesting()
        func flush() {
            for _ in 0..<4 {
                var done = false
                gateway.barrierForTesting { DispatchQueue.main.async { done = true } }
                let end = Date().addingTimeInterval(5)
                while !done && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.002)) }
                require(done, "Runtime did not drain")
            }
        }
        func pending() -> [[String: Any]] { app.webStateForTesting["pendingQuestions"] as! [[String: Any]] }
        func plan() -> [String: Any] { (app.webStateForTesting["plans"] as? [String: [String: Any]])?["main"] ?? [:] }
        func receipt(_ owner: String) -> [String: String] {
            (app.webStateForTesting["questionReceipts"] as? [String: [String: String]])?[owner] ?? [:]
        }
        func event(_ type: String, _ payload: [String: Any], _ sid: String = "runtime") {
            gateway.enqueueFrameForTesting(["method": "event", "params": ["session_id": sid, "type": type, "payload": payload]])
        }
        func ask(_ id: String, _ sid: String = "runtime") {
            gateway.enqueueFrameForTesting(["method": "clarify", "id": id, "params": [
                "session_id": sid, "question": "报名按钮放在哪里？", "choices": ["首屏", "底部"]]])
        }
        app.handleAction("message.send", payload: ["sessionID": "main", "text": "Build the page"])
        flush()
        require(plan()["phase"] as? String == "planning", "Plan was not restored from the live session")
        require(pending().count == 1 && pending()[0]["answers"] as? [String: String] == ["q0": ""], "Batch locks were lost")
        let batch = pending()[0]["id"] as! String
        let answers = ["q0": "", "q1": #"["摄影","艺术"]"#]
        app.handleAction("clarify.answer", payload: ["id": batch, "sessionID": "main", "answers": ["q0": ""]])
        app.handleAction("clarify.answer", payload: ["id": batch, "sessionID": "main", "answers": answers])
        flush()
        require(pending().isEmpty && frames.count == 1 && frames[0]["id"] as? String == "srq-replay" &&
            (frames[0]["result"] as? [String: Any])?["answers"] as? [String: String] == answers, "Batch answer lost its RPC, skip or multi-select")
        require(receipt("main") == ["id": batch, "status": "answered"], "Answer receipt missing or published answer text")
        event("tool.start", ["name": "write_file", "args": ["path": "/private/project/首页.html", "content": "large draft"]])
        flush()
        let writing = app.webStateForTesting["runtimeStatuses"] as? [String: [String: Any]]
        require(writing?["main"]?["subject"] as? String == "首页.html", "Missing compact file status")
        require(!(String(describing: writing).contains("/private/project/")), "Full path in status")
        event("tool.start", ["name": "clarify"])
        event("todo.updated", ["todos": [todo], "phase": "executing", "revision": 4])
        event("todo.updated", ["todos": [], "revision": 3])
        flush()
        require(pending().isEmpty && plan()["phase"] as? String == "executing", "Tool activity created a question or plan went backwards")
        ask("srq-one"); ask("srq-one")
        gateway.enqueueFrameForTesting(["method": "approval", "id": "rpc-approval", "params": ["session_id": "runtime", "command": "pwd"]])
        flush()
        require(pending().count == 1 && pending()[0]["gatewaySessionID"] as? String == "main", "Single question lost local ownership")
        let token = pending()[0]["id"] as! String
        require(token != "srq-one", "RPC ID reached the renderer")
        let answer: [String: Any] = ["id": token, "sessionID": "main", "answers": ["q0": "底部"]]
        app.handleAction("clarify.answer", payload: ["id": token, "sessionID": "runtime", "answers": ["q0": "wrong"]])
        app.handleAction("clarify.answer", payload: answer)
        app.handleAction("clarify.answer", payload: answer)
        ask("srq-one"); flush()
        require(frames.count == 2 && frames[1]["id"] as? String == "srq-one" &&
            frames[1]["result"] as? [String: String] == ["answer": "底部"], "Duplicate or misrouted single answer")
        require(pending().isEmpty && app.stateForTesting.pendingApprovals.count == 1 &&
            app.stateForTesting.conversationIntents.count == 1, "Answer changed an approval or submitted a new turn")
        gateway.enqueueFrameForTesting(["method": "clarify", "id": "srq-lock", "params": ["session_id": "runtime", "questions": questions]])
        flush()
        let lockID = pending()[0]["id"] as! String
        app.handleAction("clarify.lock", payload: ["id": lockID, "sessionID": "main", "qid": "q0", "answer": "text"])
        flush()
        require(pending()[0]["answers"] as? [String: String] == ["q0": "text"], "Confirmed answer missing")
        app.handleAction("clarify.lock", payload: ["id": lockID, "sessionID": "main", "qid": "q1", "answer": ""])
        flush()
        require(locks.count == 2 && locks[1]["request_id"] as? String == "srq-lock" && pending().isEmpty && frames.count == 2,
            "Last lock did not finish exactly once")
        require(receipt("main") == ["id": lockID, "status": "answered"], "Final lock did not produce a receipt")
        app.handleAction("task.start", payload: ["sessionID": "main", "title": "Research"])
        flush()
        let side = app.stateForTesting.sideTasks[0].id
        ask("srq-side", "side"); ask("srq-late")
        let cancel = ["id": "srq-late", "method": "clarify", "reason": "timeout"]
        event("request.cancel", cancel, "side")
        flush()
        require(pending().count == 2, "Wrong runtime dismissed a question")
        let expired = pending().first { $0["gatewaySessionID"] as? String == "main" }!["id"]!
        event("request.cancel", cancel)
        flush()
        require(pending().count == 1 && pending()[0]["gatewaySessionID"] as? String == side, "Timeout removed the wrong question")
        require(receipt("main")["status"] == "expired", "Timeout marked a question answered")
        app.handleAction("clarify.answer", payload: ["id": expired, "sessionID": "main", "answers": ["q0": "late"]])
        app.handleAction("clarify.cancel", payload: ["id": pending()[0]["id"]!, "sessionID": side])
        flush()
        require(interrupted == ["side"] && pending().isEmpty && frames.count == 2, "Side cancellation replied to a question or interrupted the main task")
        require(receipt(side)["status"] == "cancelled", "Side cancellation receipt missing")
        event("message.complete", ["status": "interrupted"], "side")
        ask("srq-skip"); flush()
        let skip = pending()[0]["id"] as! String
        app.handleAction("clarify.answer", payload: ["id": skip, "sessionID": "main", "answers": ["q0": ""]])
        flush()
        require(receipt("main") == ["id": skip, "status": "skipped"] &&
                frames.last?["result"] as? [String: String] == ["answer": ""], "Explicit skip was not distinguished from expiry")
        ask("srq-last")
        event("todo.updated", ["todos": [["id": "1", "content": "Select placement", "status": "completed"]], "revision": 5])
        let intent = app.stateForTesting.conversationIntents[0]
        event("message.complete", ["status": "complete", "text": "Done",
            "usage": ["context_used": 1200, "context_max": 8000, "context_source":"provider_usage"],
            "agrippa": ["operation_id": intent.id,
            "conversation_id": "main", "purpose": "normal", "anchor_id": "fixture-anchor"]])
        flush()
        let usage = app.webStateForTesting["contextUsage"] as? [String: [String: Any]]
        require(usage?["main"]?["used"] as? Int == 1200 && usage?["main"]?["estimated"] as? Bool == false, "Context use missing or guessed")
        require(pending().isEmpty && plan()["phase"] as? String == "finished", "Terminal cleanup lost the plan or retained a question")
        require(receipt("main")["status"] == "cancelled" && app.stateForTesting.runtimeStatuses["main"]?.active == false,
                "Unanswered question owned by completed turn stayed open")
        let saved = try JSONEncoder().encode(app.stateForTesting)
        require(!String(decoding: saved, as: UTF8.self).contains("报名按钮"), "A question leaked to desktop storage")
        app.handleAction("message.send", payload: ["sessionID": "main", "text": "Next"])
        flush()
        require(app.stateForTesting.runtimeStatuses["main"]?.active == true, "Next managed turn did not start")
        require(plan().isEmpty && receipt("main").isEmpty, "Next turn restored an old plan or question receipt")
        require(app.stateForTesting.runtimeStatuses["main"]?.steps?.count == 1, "Next turn inherited the last activity log")
        event("todo.updated", ["todos": [todo], "revision": 6])
        ask("srq-disconnect")
        flush()
        require(plan()["revision"] as? Int == 6, "Next turn failed to publish its own plan")
        let stopping = pending()[0]["id"] as! String
        event("message.complete", ["status": "complete", "text": "Delayed", "agrippa": ["operation_id": intent.id,
            "conversation_id": "main", "purpose": "normal"]])
        flush()
        require(pending().first?["id"] as? String == stopping, "A previous turn withdrew the next question")
        event("thinking.delta", ["text": "transient content"])
        flush()
        require(app.stateForTesting.runtimeStatuses["main"]?.detail != "transient content",
                "In-progress model text leaked to the persistent status")
        app.handleAction("conversation.cancel", payload: ["sessionID": "main", "operationID": app.stateForTesting.conversationIntents.last!.id])
        flush()
        require(pending().isEmpty && receipt("main") == ["id": stopping, "status": "cancelled"] &&
                app.stateForTesting.runtimeStatuses["main"]?.active == false, "Cancelling a managed turn kept its question active")
        app.handleAction("message.send", payload: ["sessionID": "main", "text": "Again"])
        flush()
        ask("srq-on-stop"); flush()
        let stale = pending()[0]["id"]!
        gateway.stop(); flush()
        app.handleAction("clarify.answer", payload: ["id": stale, "sessionID": "main", "answers": ["q0": "late"]])
        flush()
        require(plan().isEmpty && pending().isEmpty && receipt("main").isEmpty && frames.count == 3,
                "A stopped engine's plan or question remained available")
        print("PASS desktop questions, locks, timeout, approval isolation, side cancellation and plan lifetime")
    }

    static func main() throws {
        try interactiveTurns()
        let data = FileHandle.standardInput.readDataToEndOfFile()
        let frame = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        let params = frame["params"] as! [String: Any]
        let expected = params["payload"] as! [String: Any]
        let gateway = AgrippaGateway()
        var updates: [(String, [String: Any])] = []
        var deltas: [(String, String)] = []
        var completions: [(String, String)] = []
        var tools: [String] = []
        gateway.onGuardianUpdate = { updates.append(($0, $1)) }
        gateway.onDelta = { deltas.append(($0, $1)) }
        gateway.onComplete = { completions.append(($0, $1)) }
        gateway.onTool = { _, type, _, _ in tools.append(type) }

        // Signed-out clients cannot accept either notification shape.
        gateway.handle(frame)
        gateway.handle(["method": "guardian.update", "params": expected])
        require(updates.isEmpty, "signed-out update was accepted")

        gateway.setAccount("synthetic-a", device: "device-a")
        gateway.bind(localID: "local-chat", runtimeID: "runtime-chat")
        drain(gateway)
        gateway.handle(frame)
        require(updates.count == 1, "wrapped guardian.update did not reach its callback exactly once")
        require(updates[0].0 == "synthetic-a", "update lost its local account binding")
        require(NSDictionary(dictionary: updates[0].1).isEqual(to: expected), "callback received the envelope instead of its payload")
        require(deltas.isEmpty && completions.isEmpty && tools.isEmpty, "metadata notification leaked into chat callbacks")

        gateway.handle(["method": "guardian.update", "params": expected])
        require(updates.count == 2, "direct notification compatibility was lost")
        require(NSDictionary(dictionary: updates[1].1).isEqual(to: expected), "direct notification payload changed")

        let malformedFrames: [[String: Any]] = [
            ["method": "event", "params": ["type": "guardian.update"]],
            ["method": "event", "params": ["type": "guardian.update", "payload": []]],
            ["method": "event", "params": ["type": "unrelated.update", "payload": expected]],
            ["method": "guardian.update", "params": []],
        ]
        for malformed in malformedFrames {
            gateway.handle(malformed)
        }
        require(updates.count == 2, "malformed or unrelated notification was accepted")

        gateway.handle(["method": "event", "params": ["type": "message.delta", "session_id": "runtime-chat", "payload": ["text": "hello"]]])
        gateway.handle(["method": "event", "params": ["type": "message.complete", "session_id": "runtime-chat", "payload": [:]]])
        gateway.handle(["method": "event", "params": ["type": "tool.start", "session_id": "runtime-chat", "payload": ["name": "read_file"]]])
        require(deltas.count == 1 && deltas[0].0 == "local-chat" && deltas[0].1 == "hello", "message delta routing changed")
        require(completions.count == 1 && completions[0].0 == "local-chat" && completions[0].1 == "hello", "message completion buffering changed")
        require(tools == ["tool.start"] && updates.count == 2, "tool routing changed or emitted a metadata update")
        var managed: [[String: Any]] = [], cancelled: [(String, String)] = [], failures = 0
        gateway.onManagedComplete = { metadata, text in
            require(text == "Canonical final", "Managed text changed")
            managed.append(metadata)
        }
        gateway.onRequestCancelled = { cancelled.append(($0, $1)) }
        gateway.onFailure = { _, _ in failures += 1 }
        let metadata: [String: Any] = ["operation_id": "managed-op", "conversation_id": "local-chat", "purpose": "normal", "anchor_id": "opaque-anchor"]
        gateway.handle(["method": "event", "params": ["type": "message.complete", "session_id": "runtime-chat", "payload": ["status": "complete", "text": "Canonical final", "agrippa": metadata]]])
        require(managed.count == 1 && completions.count == 1 && managed[0]["anchor_id"] as? String == "opaque-anchor", "Managed metadata was discarded or routed through legacy completion")
        for status in ["error", "interrupted", "failed"] {
            gateway.handle(["method": "event", "params": ["type": "message.complete", "session_id": "runtime-chat", "payload": ["status": status, "text": "Not successful", "agrippa": metadata]]])
        }
        require(managed.count == 1 && failures == 3, "Managed error/cancel created a successful completion")
        gateway.handle(["method": "approval", "id": "request-a", "params": ["session_id": "runtime-chat", "command": "synthetic"]])
        gateway.handle(["method": "event", "params": ["type": "request.cancel", "session_id": "wrong-runtime", "payload": ["id": "request-a"]]])
        require(cancelled.isEmpty, "Wrong conversation cancelled an approval")
        gateway.handle(["method": "event", "params": ["type": "request.cancel", "session_id": "runtime-chat", "payload": ["id": "request-a"]]])
        require(cancelled.count == 1 && cancelled[0].0 == "local-chat" && cancelled[0].1 == "request-a", "Request cancellation lost exact conversation/RPC identity")

        gateway.setAccount("synthetic-b", device: "device-b")
        drain(gateway)
        gateway.handle(frame)
        require(updates.count == 3 && updates[2].0 == "synthetic-b", "new account did not receive its current notification")
        gateway.setAccount(nil, device: nil)
        drain(gateway)
        gateway.handle(frame)
        require(updates.count == 3, "notification was accepted after sign-out")
        require(AgrippaRuntimeContract.arguments.first == "runtime" && AgrippaRuntimeContract.arguments.contains("--parent-pid"), "Native launch used legacy serve")
        require(AgrippaRuntimeContract.readyPort("AGRIPPA_RUNTIME_READY version=1 port=12345\n") == 12345, "New runtime readiness rejected")
        for line in ["GUARDIAN_HARNESS_READY port=12345", "AGRIPPA_RUNTIME_READY version=2 port=12345", "AGRIPPA_RUNTIME_READY version=1 port=0", "AGRIPPA_RUNTIME_READY version=1 port=65536", "log AGRIPPA_RUNTIME_READY version=1 port=12345"] {
            require(AgrippaRuntimeContract.readyPort(line) == nil, "Incompatible readiness accepted")
        }
        let manifest: [String: Any] = ["product": "agrippa", "api_version": 1, "rpc_protocol": "tui-jsonrpc", "websocket_path": "/api/ws"]
        require(AgrippaRuntimeContract.accepts(try JSONSerialization.data(withJSONObject: manifest)), "Current runtime API rejected")
        for (key, value) in [("product", "unrelated" as Any), ("api_version", 2 as Any), ("api_version", true as Any), ("websocket_path", "/other" as Any)] {
            var bad = manifest; bad[key] = value
            require(!AgrippaRuntimeContract.accepts(try JSONSerialization.data(withJSONObject: bad)), "Incompatible runtime API accepted")
        }
        print("Agrippa runtime handshake: native launch, readiness and manifest compatibility passed")
        print("Guardian event dispatcher: wrapped/direct updates, account binding, malformed input and chat routing passed")
    }
}
