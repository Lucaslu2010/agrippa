import Foundation

/// Production AppDelegate, AgrippaConnection and AgrippaGateway; only OS edges
/// (Keychain, process/wire launch, persistence) are replaced. No app/window launch.
@main
struct GuardianModeTests {
    static func require(_ value: @autoclosure () -> Bool, _ message: String) {
        guard value() else { FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1) }
    }
    static func wait(_ message: String, _ predicate: () -> Bool) {
        let deadline = Date().addingTimeInterval(5)
        while !predicate(), Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.002)) }
        require(predicate(), "Timed out: " + message)
    }
    static func flushMain() {
        var finished = false
        DispatchQueue.main.async { finished = true }
        wait("main barrier") { finished }
    }
    static func barrier(_ gateway: AgrippaGateway) {
        // This barrier runs on gateway only; it never waits on main. Keep main
        // paused so already-dispatched callbacks can be fenced deterministically.
        let done = DispatchSemaphore(value: 0)
        gateway.barrierForTesting { done.signal() }
        require(done.wait(timeout: .now() + 5) == .success, "Gateway barrier deadlocked")
    }
    static func event(_ type: String, _ session: String, _ payload: [String: Any] = [:]) -> [String: Any] {
        ["method": "event", "params": ["type": type, "session_id": session, "payload": payload]]
    }

    final class Transport {
        var reads = 0, writes = 0, stops = 0
        var credential: Data? = Data(#"{"account_id":"synthetic-a","token":"fixture-only"}"#.utf8)
        var receivers: [([String: Any]) -> Void] = []
        var terminations: [() -> Void] = []
        var sent: [[String: Any]] = []
        var failLaunch = false
        lazy var connection = AgrippaConnection(boundaries: .init(
            readCredential: { self.reads += 1; return self.credential },
            saveCredential: { self.writes += 1; self.credential = $0 },
            launch: { receive, terminated in
                if self.failLaunch { throw URLError(.cannotConnectToHost) }
                self.receivers.append(receive); self.terminations.append(terminated)
                return { self.sent.append($0) }
            }, stop: { self.stops += 1 }, selectedDevice: { _ in nil }, saveSelectedDevice: { _, _ in }))
        func state(_ account: String?, status: String = "online", receiver: Int? = nil, devices: [[String: Any]] = [], upgrade: Bool = false) {
            var event: [String: Any] = ["event": "state", "status": status, "devices": devices, "upgrade_required": upgrade]
            if let account { event["account"] = ["id": account]; event["device_id"] = "device-" + account }
            else { event["account"] = NSNull(); event["device_id"] = NSNull() }
            receivers[receiver ?? (receivers.count - 1)](event)
        }
        func reply(_ command: String, ok: Bool = true) {
            guard let request = sent.last(where: { $0["command"] as? String == command }) else {
                require(false, "Missing helper command " + command); return
            }
            receivers.last?(["event": "result", "id": request["id"]!, "ok": ok, "result": [:], "error": ok ? "" : "synthetic failure"])
        }
    }

    final class Runtime {
        var holdStartup = false, holdCreate = false, holdStatus = false
        var starts: [(Result<Void, Error>) -> Void] = []
        var requests: [(String, [String: Any], ([String: Any]) -> Void)] = []
        lazy var gateway = AgrippaGateway(startBoundary: { finish in
            DispatchQueue.main.async {
                self.starts.append(finish)
                if !self.holdStartup { finish(.success(())) }
            }
        }, requestBoundary: { method, params, finish in
            DispatchQueue.main.async {
                self.requests.append((method, params, finish))
                switch method {
                case "guardian.configure": finish(params)
                case "guardian.disconnect": finish([:])
                case "session.create": if !self.holdCreate { finish(["session_id": "runtime-" + String(self.requests.count)]) }
                case "agrippa.conversation.open":
                    if !self.holdCreate { finish(["conversation_id": params["conversation_id"]!, "session_id": "runtime-" + String(self.requests.count), "stored_session_id": "stored-fixture", "status": "ready"]) }
                case "agrippa.conversation.submit": finish(["conversation_id": params["conversation_id"]!, "operation_id": params["operation_id"]!, "status": "running"])
                case "agrippa.conversation.sync":
                    let off = (params["devices"] as? [String])?.isEmpty == true
                    finish(["logical_session_id": params["conversation_id"]!, "session_id":"shared-runtime",
                            "status":off ? "local_only" : "ready"])
                case "session.history": finish(["messages":[["role":"user","text":"Carry on"]]])
                case "agrippa.watch.check", "agrippa.watch.prepare", "agrippa.watch.apply": break // The test controls the monitor response.
                case "agrippa.conversation.chat": break // The caller controls the reply for retry tests.
                case "prompt.submit": finish([:])
                case "guardian.status": if !self.holdStatus { finish(["status": "connected", "sessions": [], "issues": [], "extensions": [:]]) }
                default: finish(["error": "unsupported synthetic request"])
                }
            }
        })
    }

    final class Fixture {
        let transport = Transport(), runtime = Runtime()
        var saved: [DesktopStore] = []
        var failSave = false
        var app: AppDelegate!
        init(model: Bool = false, store initial: DesktopStore? = nil, vault: CredentialVault = .shared) {
            var store = initial ?? DesktopStore.defaultValue
            store.preferences.notifications = false
            if model {
                store.providers = [ProviderConfig(id: "fixture", kind: "api", adapter: "openai_compatible", title: "Synthetic provider", endpoint: "https://invalid.example", paused: false, models: ["synthetic"], lastRefresh: "fixture")]
                store.modelHierarchy = ["fixture/synthetic"]
            }
            app = AppDelegate(store: store, gateway: runtime.gateway, agrippa: transport.connection, credentialVault: vault, persist: {
                if self.failSave { throw URLError(.cannotWriteToFile) }; self.saved.append($0)
            })
            app.seedProviderSecretForTesting("fixture")
            app.startForTesting()
        }
        var mode: String { app.connectionForTesting["mode"] as! String }
        var owner: String { app.connectionForTesting["runtimeOwner"] as! String }
        var pending: Bool { (app.connectionForTesting["transition"] as! [String: Any])["pending"] as! Bool }
        var reason: String? { (app.connectionForTesting["transition"] as! [String: Any])["busyReason"] as? String }
        func action(_ name: String, _ payload: [String: Any] = [:]) { app.handleAction(name, payload: payload) }
        func switchMode(_ value: String) { action("connection.setMode", ["mode": value]) }
        func connect(_ account: String = "synthetic-a") {
            let prior = transport.sent.count
            switchMode("connected")
            wait("resume helper") { self.transport.sent.dropFirst(prior).contains(where: { $0["command"] as? String == "resume" }) }
            transport.state(account); transport.reply("resume")
            wait("connected identity") { !self.pending && self.owner.hasSuffix("|" + account) }
        }
        func login(_ account: String) {
            let prior = transport.sent.count
            action("agrippa.login", ["username": "fixture-user", "password": "fixture-password"])
            wait("login helper") { self.transport.sent.dropFirst(prior).contains { $0["command"] as? String == "login" } }
            transport.state(account); transport.reply("login")
            wait("login identity") { !self.pending && self.owner.hasSuffix("|" + account) }
        }
        func finishTurn(_ local: String) {
            var payload: [String: Any] = ["text": "synthetic response"]
            if let op = app.stateForTesting.conversationIntents.last(where: { $0.conversationID == local && $0.kind == .submit && $0.unresolved }) {
                payload["status"] = "complete"
                payload["agrippa"] = ["operation_id": op.id, "conversation_id": local, "purpose": op.purpose ?? "normal", "anchor_id": "fixture-anchor-" + op.id]
            }
            let state = app.stateForTesting
            let parent = state.sideTasks.first(where: { $0.id == local })?.sessionID ?? local
            let gateway = state.sessions.first(where: { $0.id == parent })?.effectiveRuntimeOwner == "local" ? runtime.gateway : app.accountGatewayForTesting
            gateway.enqueueFrameForTesting(event("message.complete", local, payload))
            wait("turn finished") { self.app.stateForTesting.runtimeStatuses[local]?.active == false }
        }
    }

    static func migrationAndPersistence() throws {
        let legacy = Data(#"{"appearance":"dark","language":"Deutsch","density":"compact","reducedMotion":true,"notifications":false,"autoMode":false}"#.utf8)
        let preferences = try JSONDecoder().decode(AppPreferences.self, from: legacy)
        require(preferences.appearance == "dark" && preferences.language == "Deutsch", "Legacy preferences were lost")
        require(preferences.connectionMode == .localOnly, "Missing mode must default to localOnly")
        var raw = try JSONSerialization.jsonObject(with: JSONEncoder().encode(DesktopStore.defaultValue)) as! [String: Any]
        raw["providers"] = [["id": "saved", "kind": "api", "adapter": "openai_compatible", "title": "Saved provider", "endpoint": "https://invalid.example", "paused": false, "models": ["kept"], "lastRefresh": "saved"]]
        raw["modelHierarchy"] = ["saved/kept"]
        for value in ["unknown-future-mode", 42, NSNull()] as [Any] {
            var prefs = try JSONSerialization.jsonObject(with: legacy) as! [String: Any]
            prefs["connectionMode"] = value; raw["preferences"] = prefs
            let decoded = try JSONDecoder().decode(DesktopStore.self, from: JSONSerialization.data(withJSONObject: raw))
            require(decoded.preferences.connectionMode == .localOnly && decoded.providers.first?.id == "saved" && decoded.modelHierarchy == ["saved/kept"] && decoded.sessions.first?.id == "main", "Safe mode migration must retain the complete store")
        }
        let f = Fixture(model: true)
        require(f.transport.reads == 0 && f.transport.receivers.isEmpty && f.runtime.starts.isEmpty, "Local launch touched credentials or launched a helper")
        for action in ["agrippa.restore", "agrippa.login", "agrippa.logout", "guardian.refresh", "guardian.enableSync", "guardian.takeover", "guardian.repair", "guardian.enroll", "guardian.extensions.rescan"] { f.action(action) }
        require(f.transport.reads == 0 && f.transport.sent.isEmpty && f.runtime.starts.isEmpty, "Local-only action guard bypass")
        f.switchMode("bogus")
        require(f.mode == "localOnly", "Unknown action mode accepted")
        f.failSave = true; f.switchMode("connected")
        wait("save rejection") { !f.pending }
        require(f.mode == "localOnly" && f.transport.reads == 0, "Failed persistence changed mode or started transport")
        require(f.app.stateForTesting.providers.first?.id == "fixture", "Local mode disabled remote provider configuration")
    }

    static func isolationAndCredentials() {
        let f = Fixture()
        f.action("message.send", ["text": "private local history"])
        let local = f.app.stateForTesting.selectedSessionID
        let original = f.app.stateForTesting.sessions.first(where: { $0.id == local })!.messages.map(\.text)
        f.connect()
        require(!f.app.visibleForTesting.sessions.contains(where: { $0.id == local }), "Connected profile exposed local history")
        require(f.transport.sent.allSatisfy { !["sync", "logout"].contains($0["command"] as? String ?? "") }, "Selecting connected automatically synced or logged out")
        let accountA = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text": "account A history"])
        f.login("synthetic-b")
        require(!f.app.visibleForTesting.sessions.contains(where: { $0.id == accountA || $0.id == local }), "Account B exposed local/A sessions")
        f.action("session.select", ["id": accountA])
        require(f.app.stateForTesting.selectedSessionID != accountA, "Selection bypassed runtime owner")
        f.action("session.duplicate", ["id": local]); f.action("session.delete", ["id": accountA])
        require(f.app.stateForTesting.sessions.contains(where: { $0.id == accountA }), "Cross-profile delete was accepted")
        f.login("synthetic-a")
        require(f.app.visibleForTesting.sessions.contains(where: { $0.id == accountA }), "A history was not retained across A-B-A")
        f.transport.state("synthetic-a", status: "disconnected"); flushMain()
        require(f.mode == "connected" && f.owner.hasSuffix("|synthetic-a"), "Offline silently switched to local runtime")
        let credential = f.transport.credential, writes = f.transport.writes
        let oldReceiver = f.transport.receivers.last!
        f.switchMode("localOnly")
        wait("local suspension") { !f.pending && f.mode == "localOnly" }
        oldReceiver(["event": "credentials", "credentials": ["token": "late-stale"]])
        oldReceiver(["event": "state", "status": "online", "account": ["id": "stale"], "device_id": "stale-device"])
        f.transport.terminations.last?(); flushMain()
        require(f.transport.writes == writes && f.transport.credential == credential, "Suspend deleted or late callback overwrote credentials")
        require(f.owner == "local" && f.app.visibleForTesting.sessions.contains(where: { $0.id == local }), "Local history did not return")
        require(f.app.stateForTesting.sessions.first(where: { $0.id == local })!.messages.map(\.text) == original, "Mode switch copied/modified local history")
        require(f.app.visibleForTesting.openSessionIDs.allSatisfy { id in f.app.visibleForTesting.sessions.contains(where: { $0.id == id }) }, "Open tabs crossed profile boundary")
    }

    static func barriersAndNeedsModel() {
        let f = Fixture(model: true)
        f.runtime.holdStartup = true
        let id = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text": "start synthetic turn"])
        wait("runtime startup") { f.runtime.starts.count == 1 }
        f.action("session.new")
        require(f.app.stateForTesting.selectedSessionID != id, "Fixture failed to select a different conversation")
        f.transport.credential = nil
        f.switchMode("connected")
        require(f.mode == "connected" && f.app.visibleForTesting.sessions.isEmpty, "Starting a turn blocked switching or leaked local sessions")
        f.runtime.starts[0](.failure(URLError(.cannotConnectToHost)))
        wait("startup failure release") { f.app.stateForTesting.runtimeStatuses[id]?.active == false }
        f.transport.credential = nil
        f.switchMode("connected")
        let messageCount = f.app.stateForTesting.sessions.flatMap(\.messages).count
        f.action("message.send", ["text": "must not race transition"])
        f.switchMode("connected")
        wait("signed-out connected") { !f.pending && f.mode == "connected" }
        require(f.transport.reads == 1, "Double click restored twice")
        require(f.app.stateForTesting.sessions.flatMap(\.messages).count == messageCount, "New work raced an idle check")
        f.action("message.send", ["text": "must not fall back local"])
        require(f.runtime.starts.count == 1 && f.owner == "connected:signed-out", "Signed-out connected executed local work")

        let missing = Fixture()
        let parent = missing.app.stateForTesting.selectedSessionID
        missing.action("task.start", ["title": "needs model", "sessionID": parent])
        let task = missing.app.stateForTesting.sideTasks[0].id
        require(missing.app.stateForTesting.runtimeStatuses[task]?.active == false && missing.reason == nil, "Missing-model side task left false active status")
        missing.action("task.message", ["id": task, "text": "retry missing model"])
        require(missing.app.stateForTesting.runtimeStatuses[task]?.active == false && missing.reason == nil, "Missing-model retry remained busy")
    }

    static func sideTaskContextInheritance() throws {
        var disk = DesktopStore.defaultValue
        let parent = disk.selectedSessionID
        let parentIndex = disk.sessions.firstIndex(where: { $0.id == parent })!
        let subject = "The selected subject is a private local rewriting model."
        let unrelated = "UNRELATED-AGRIPPA-CONVERSATION"
        disk.sessions[parentIndex].messages = [
            ChatMessage(role: "user", text: "Read the rewriting app site."),
            ChatMessage(role: "assistant", text: subject),
        ]
        disk.sessions.append(Session(id: "unrelated", title: "Other conversation", pinned: false, archived: false,
                                     messages: [ChatMessage(role: "assistant", text: unrelated)]))
        let f = Fixture(model: true, store: disk)
        f.action("task.start", ["title": "How is it trained?", "sessionID": parent])
        let side = f.app.stateForTesting.sideTasks[0].id
        wait("inherited side prompt") { f.runtime.requests.contains(where: { $0.0 == "prompt.submit" }) }
        let create = f.runtime.requests.first(where: { $0.0 == "session.create" })!.1
        let seed = create["messages"] as! [[String: String]]
        let context = seed.map { $0["content"]! }.joined(separator: "\n")
        require(create["source"] as? String == "guardian_side_task", "Child lost conversation isolation")
        require(context.contains("user: Read the rewriting app site.") && context.contains("assistant: " + subject), "Selected parent context missing from actual child seed")
        require(!context.contains(unrelated), "Unrelated conversation entered child seed")
        require(f.runtime.requests.last(where: { $0.0 == "prompt.submit" })!.1["text"] as? String == "How is it trained?", "Side instruction was not submitted separately")
        require(f.app.stateForTesting.sideTasks[0].sessionID == parent, "Child lost exact parent binding")
        f.finishTurn(side)
        require(f.app.stateForTesting.sessions[parentIndex].messages.map(\.text) == disk.sessions[parentIndex].messages.map(\.text), "Side reply modified parent history")

        f.action("task.message", ["id": side, "text": "Which training details are known?"])
        wait("warm side follow-up") { f.runtime.requests.filter { $0.0 == "prompt.submit" }.count == 2 }
        require(f.runtime.requests.filter { $0.0 == "session.create" }.count == 1, "Warm continuation recreated the child")
        let submits = f.runtime.requests.filter { $0.0 == "prompt.submit" }.map(\.1)
        require(submits[0]["session_id"] as? String == submits[1]["session_id"] as? String, "Continuation lost inherited runtime")
        f.finishTurn(side)

        // Recreate a lost runtime from persisted child history, not the current
        // parent selection or a later version of the parent's conversation.
        var saved = try JSONDecoder().decode(DesktopStore.self, from: JSONEncoder().encode(f.app.stateForTesting))
        saved.sessions[parentIndex].messages.append(ChatMessage(role: "user", text: "LATER-PARENT-MARKER"))
        saved.selectedSessionID = "unrelated"
        let restored = Fixture(model: true, store: saved)
        restored.action("task.message", ["id": side, "text": "Continue after restart"])
        barrier(restored.runtime.gateway); flushMain()
        require(restored.runtime.requests.isEmpty, "Wrong selected parent allowed side continuation")
        restored.action("task.select", ["id": side])
        restored.action("task.message", ["id": side, "text": "Continue after restart"])
        wait("restored side prompt") { restored.runtime.requests.contains(where: { $0.0 == "prompt.submit" }) }
        let recreated = restored.runtime.requests.first(where: { $0.0 == "session.create" })!.1
        let replay = (recreated["messages"] as! [[String: String]]).map { $0["content"]! }.joined(separator: "\n")
        require(recreated["source"] as? String == "guardian_side_task" && replay.contains(subject), "Restored child lost isolated parent snapshot")
        require(replay.contains("Which training details are known?") && replay.contains("synthetic response"), "Restored child lost its own exchange")
        require(!replay.contains(unrelated) && !replay.contains("LATER-PARENT-MARKER"), "Restore imported unrelated or post-branch parent context")
        restored.finishTurn(side)
    }

    static func createApprovalAndSideTaskBarriers() {
        let f = Fixture(model: true)
        f.runtime.holdCreate = true
        let parent = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text": "create session"])
        wait("session create") { f.runtime.requests.contains(where: { $0.0 == "agrippa.conversation.open" }) }
        f.connect()
        let account = f.app.stateForTesting.selectedSessionID
        require(f.mode == "connected" && !f.app.visibleForTesting.sessions.contains { $0.id == parent }, "Starting local session blocked switch")
        let create = f.runtime.requests.first(where: { $0.0 == "agrippa.conversation.open" })!
        create.2(["conversation_id": parent, "session_id": "synthetic-runtime", "stored_session_id": "stored-fixture", "status": "ready"])
        wait("prompt submit") { f.runtime.requests.contains(where: { $0.0 == "agrippa.conversation.submit" }) }
        f.runtime.gateway.enqueueFrameForTesting(["method": "approval", "id": "approval-1", "params": ["session_id": "synthetic-runtime", "command": "synthetic command"]])
        f.runtime.gateway.enqueueFrameForTesting(["method": "approval", "id": "approval-2", "params": ["session_id": "synthetic-runtime", "command": "another command"]])
        wait("approval delivery") { f.app.stateForTesting.pendingApprovals.count == 2 }
        let reviewedIDs = f.app.stateForTesting.pendingApprovals.map(\.id)
        require(f.app.visibleForTesting.pendingApprovals.isEmpty, "Local approval leaked")
        f.action("command.approveShown", ["sessionID": parent, "ids": reviewedIDs])
        require(f.app.stateForTesting.pendingApprovals.count == 2, "Connected profile resolved local commands")
        f.runtime.holdCreate = false
        f.action("message.send", ["sessionID":account,"text":"connected work"])
        wait("second live profile") { f.app.stateForTesting.conversationIntents.filter { $0.status == "running" }.count == 2 }
        f.switchMode("localOnly")
        require(f.mode == "localOnly" && f.app.visibleForTesting.pendingApprovals.count == 2, "Pending approvals did not return")
        let startsBeforeReturn = f.runtime.starts.count
        f.connect()
        require(f.app.visibleForTesting.runtimeStatuses[account]?.active == true && f.app.visibleForTesting.pendingApprovals.isEmpty,
                "Returning before completion lost the account turn or exposed a local approval")
        require(f.runtime.starts.count == startsBeforeReturn, "Returning restarted a live runtime")
        f.switchMode("localOnly")
        f.finishTurn(account)
        require(f.app.visibleForTesting.sessions.allSatisfy { $0.id != account } && f.app.stateForTesting.selectedSessionID == parent, "Background completion changed foreground selection")
        f.runtime.gateway.enqueueFrameForTesting(["method": "approval", "id": "approval-3", "params": ["session_id": "synthetic-runtime", "command": "later command"]])
        wait("new approval delivery") { f.app.stateForTesting.pendingApprovals.count == 3 }
        f.action("command.approveShown", ["sessionID": parent, "ids": [reviewedIDs[0], "expired"]])
        require(f.app.stateForTesting.pendingApprovals.count == 3, "Stale approval list partially resolved")
        f.action("command.approveShown", ["sessionID": parent, "ids": reviewedIDs])
        require(f.app.stateForTesting.pendingApprovals.map(\.command) == ["later command"], "Batch resolved a command outside the reviewed list")
        f.action("command.reject", ["id": f.app.stateForTesting.pendingApprovals[0].id])
        f.finishTurn(parent)
        wait("approval and turn release") { f.reason == nil }
        f.runtime.holdCreate = false
        f.action("task.start", ["title": "side work", "sessionID": parent])
        let side = f.app.stateForTesting.sideTasks[0].id
        wait("side prompt") { f.runtime.requests.filter { $0.0 == "prompt.submit" }.count == 1 }
        f.action("task.closePane"); f.action("session.new")
        f.connect()
        require(f.mode == "connected" && f.app.visibleForTesting.sideTasks.isEmpty, "Background task leaked across profiles")
        require(f.app.stateForTesting.selectedSessionID == account && f.app.visibleForTesting.sessions.first(where: { $0.id == account })?.messages.last?.text == "synthetic response", "Account result was lost")
        f.finishTurn(side)
        f.switchMode("localOnly")
        require(f.app.visibleForTesting.sideTasks.first?.state == "completed", "Background side task did not finish")
        wait("side release") { f.reason == nil }
    }

    static func staleCallbacksAndTimeouts() {
        let stale = Fixture(model: true)
        stale.runtime.holdCreate = true
        let id = stale.app.stateForTesting.selectedSessionID
        stale.action("message.send", ["text": "current real operation"])
        wait("stale callback fixture creation") { stale.runtime.requests.contains(where: { $0.0 == "agrippa.conversation.open" }) }
        let originalMessages = stale.app.stateForTesting.sessions.first(where: { $0.id == id })!.messages.map(\.text)
        let originalStatus = stale.app.stateForTesting.runtimeStatuses[id]!.detail
        for frame in [event("message.delta", id, ["text": "stale-secret"]), event("status.update", id, ["text": "stale-status"]), event("message.complete", id, ["text": "stale-complete"]), event("error", id, ["message": "stale-error"]), ["method": "approval", "id": "stale-approval", "params": ["session_id": id]]] {
            stale.runtime.gateway.enqueueFrameForTesting(frame)
        }
        stale.runtime.gateway.setAccount("synthetic-b", device: "device-b")
        stale.runtime.gateway.setAccount(nil, device: nil)
        barrier(stale.runtime.gateway); flushMain()
        require(stale.app.stateForTesting.sessions.first(where: { $0.id == id })!.messages.map(\.text) == originalMessages && stale.app.stateForTesting.runtimeStatuses[id]?.detail == originalStatus && stale.app.stateForTesting.pendingApprovals.isEmpty, "Already-dispatched A-B-A gateway callback reached AppDelegate")

        let f = Fixture()
        f.switchMode("connected")
        wait("pending resume") { f.transport.sent.count == 1 }
        let old = f.transport.receivers.last!
        f.transport.connection.expireRequestsForTesting()
        wait("timeout release") { !f.pending }
        require(f.mode == "connected", "Restore timeout changed desired mode")
        old(["event": "credentials", "credentials": ["token": "after-timeout"]])
        old(["event": "state", "status": "online", "account": ["id": "stale"], "device_id": "stale"])
        flushMain()
        require(f.transport.writes == 0 && f.owner == "connected:signed-out", "Late timed-out authentication changed credentials/profile")
        f.transport.credential = nil
        f.action("agrippa.restore")
        wait("retry completed") { !f.pending }
        require(f.transport.reads == 2, "Timeout stranded identity busy token")

        let interrupted = Fixture()
        interrupted.switchMode("connected")
        wait("restore started") { interrupted.transport.sent.count == 1 }
        let late = interrupted.transport.receivers.last!
        interrupted.switchMode("localOnly")
        late(["event":"state", "status":"online", "account":["id":"stale"], "device_id":"stale"])
        flushMain()
        require(interrupted.owner == "local" && !interrupted.pending, "Slow restore trapped the user or switched back late")

        var saved = DesktopStore.defaultValue
        saved.conversationIntents.append(ConversationIntent(id:"lost", owner:"local", kind:.hatch,
            conversationID:"missing",status:"unknown",parentID:saved.selectedSessionID))
        let uncertain = Fixture(store:saved)
        uncertain.connect()
        require(uncertain.app.visibleForTesting.conversationIntents.isEmpty, "Uncertain local operation leaked to account")
        uncertain.switchMode("localOnly")
        require(uncertain.app.visibleForTesting.conversationIntents.first?.status == "unknown" &&
                uncertain.runtime.requests.allSatisfy { !$0.0.hasPrefix("agrippa.conversation.") }, "Switch retried or erased uncertain work")

        let g = Fixture(model: true)
        g.connect(); g.runtime.holdStatus = true
        g.action("guardian.refresh")
        wait("user sync status") { g.runtime.requests.contains(where: { $0.0 == "guardian.status" }) }
        g.switchMode("localOnly")
        require(g.mode == "localOnly", "Read-only sync refresh blocked switch")
        g.transport.state("synthetic-a", status: "disconnected"); flushMain()
        g.app.accountGatewayForTesting.expireRequestsForTesting()
        wait("stale user sync released") { g.reason == nil }
        g.switchMode("localOnly")
        wait("mode after stale completion") { !g.pending && g.mode == "localOnly" }
        require(g.transport.writes == 0, "Local transition cleared saved credential")
    }

    static func recoveryAndOfflineRebinding() throws {
        var disk = DesktopStore.defaultValue
        disk.sideTasks = [SideTask(id: "interrupted-side", sessionID: "main", title: "Interrupted", state: "intervened", transcript: [])]
        disk.runtimeStatuses["interrupted-side"] = ModelRuntimeStatus(phase: "thinking", detail: "Interrupted", active: true, updatedAt: "fixture")
        disk.pendingApprovals = [PendingCommandApproval(id: "old-approval", command: "fixture", context: "fixture", reason: "fixture", gatewaySessionID: "interrupted-side")]
        let decoded = try JSONDecoder().decode(DesktopStore.self, from: JSONEncoder().encode(disk))
        let recovered = Fixture(store: decoded)
        require(recovered.app.stateForTesting.sideTasks[0].state == "completed" && recovered.app.stateForTesting.runtimeStatuses["interrupted-side"]?.active == false && recovered.app.stateForTesting.pendingApprovals.isEmpty && recovered.reason == nil, "Persisted intervened side task stranded startup mode switching")
        recovered.transport.credential = nil; recovered.switchMode("connected")
        wait("mode after interrupted restore") { !recovered.pending && recovered.mode == "connected" }

        let failed = Fixture()
        failed.transport.failLaunch = true; failed.switchMode("connected")
        wait("helper launch failure") { !failed.pending }
        require(failed.mode == "connected" && failed.reason == nil && failed.transport.writes == 0, "Helper startup failure changed desired mode or stranded barrier")

        let f = Fixture(model: true)
        f.connect()
        let id = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text": "account turn"])
        wait("account prompt") { f.runtime.requests.contains(where: { $0.0 == "agrippa.conversation.submit" }) }
        f.transport.state("synthetic-a", status: "disconnected"); flushMain()
        require(f.owner.hasSuffix("|synthetic-a") && f.app.stateForTesting.runtimeStatuses[id]?.active == true, "Offline terminated/rebound active account turn")
        let commands = f.transport.sent.count
        f.action("agrippa.login", ["username": "fixture", "password": "fixture"])
        require(f.transport.sent.count == commands, "Explicit authentication bypassed active runtime barrier")
        // A new identity arriving unsolicited cannot interrupt the old turn or
        // use the new credential to serve an old-profile sync request.
        f.transport.state("synthetic-b"); flushMain()
        require(f.owner.hasSuffix("|synthetic-a"), "Unsolicited identity interrupted a busy runtime")
        f.app.accountGatewayForTesting.enqueueFrameForTesting(["method": "guardian.sync", "id": "old-sync", "params": ["account_id": "synthetic-a", "device_id": "device-synthetic-a", "session_id": id, "operation": "fixture", "payload": [:]]])
        barrier(f.app.accountGatewayForTesting); flushMain()
        require(f.transport.sent.count == commands, "Old runtime sync used the new account credential")
        f.finishTurn(id)
        wait("deferred identity rebind") { !f.pending && f.owner.hasSuffix("|synthetic-b") }
        require(f.app.stateForTesting.sessions.first(where: { $0.id == id })?.messages.last?.text == "synthetic response", "Deferred identity dropped the old turn's terminal response")
    }

    static func periodicRefreshIsNotBusy() {
        let f = Fixture(model: true)
        f.connect(); f.action("guardian.refresh")
        wait("initial status") { f.runtime.requests.contains(where: { $0.0 == "guardian.status" }) && f.reason == nil }
        let count = f.runtime.requests.count
        f.runtime.holdStatus = true; f.app.refreshForTesting()
        wait("periodic status") { f.runtime.requests.count > count }
        require(f.reason == nil, "Periodic refresh made the mode control busy")
        let staleReply = f.runtime.requests.last!.2
        f.switchMode("localOnly")
        wait("switch with periodic refresh pending") { f.mode == "localOnly" && !f.pending }
        staleReply(["status": "connected", "sessions": [["logical_session_id": "stale"]], "issues": [], "extensions": [:]])
        barrier(f.app.accountGatewayForTesting); flushMain()
        require((f.app.connectionForTesting["guardian"] as! [String: Any])["status"] as? String == "offline", "Stale refresh repopulated local-only metadata")
    }

    static func modelCatalogRefresh() {
        var store = DesktopStore.defaultValue
        func provider(_ id: String, _ adapter: String, paused: Bool = false) -> ProviderConfig {
            ProviderConfig(id: id, kind: adapter == "openai_codex" ? "subscription" : "api", adapter: adapter,
                           title: id, endpoint: "https://example.invalid/v1", paused: paused,
                           models: ["old"], lastRefresh: "Before")
        }
        store.providers = [provider("codex", "openai_codex"), provider("api", "openai_compatible"),
                           provider("ollama", "ollama"), provider("paused", "ollama", paused: true)]
        store.modelHierarchy = ["codex/old", "api/old"]
        var secrets = ["codex": #"{"access_token":"synthetic-access","refresh_token":"synthetic-refresh"}"#,
                       "api": "synthetic-api"]
        var requests: [(URLRequest, (Data?, URLResponse?, Error?) -> Void)] = []
        let app = AppDelegate(store: store, persist: { _ in }, modelCredential: { secrets[$0] },
                              modelNetwork: { requests.append(($0, $1)) }, codexVersionNetwork: { request, completion in
                                  completion(Data(#"{"tag_name":"rust-v0.174.0","draft":false,"prerelease":false}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil), nil)
                              })
        func state(_ id: String) -> [String: String]? {
            (app.connectionForTesting["modelRefresh"] as? [String: [String: String]])?[id]
        }
        func complete(_ index: Int, _ status: Int, _ body: String) {
            let request = requests[index].0
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            requests[index].1(Data(body.utf8), response, nil)
            flushMain()
        }
        func refreshCodex() { app.handleAction("provider.refresh", payload: ["id": "codex"]); flushMain() }
        refreshCodex()
        app.handleAction("models.refresh")
        require(requests.count == 3 && state("paused") == nil, "Refresh all must skip paused providers")
        require(requests[0].0.url?.query == "client_version=0.174.0", "Default refresh did not use the resolved official version")
        require(state("codex")?["status"] == "pending", "Pending state missing")
        require(requests[0].0.url?.host == "chatgpt.com" && requests[0].0.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-access", "Codex must use stored access token")
        require(requests[1].0.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-api", "API credential missing")
        refreshCodex()
        require(requests.count == 3, "Duplicate refresh was not deduplicated")
        complete(0, 200, #"{"models":[{"slug":"later","priority":3},{"slug":"early","priority":1},{"slug":"hidden","visibility":"hidden"},{"slug":"not-selectable","visibility":" Hide "},{"slug":"early","priority":2}]}"#)
        require(app.stateForTesting.providers[0].models == ["early", "later"] && state("codex")?["status"] == "success", "Codex catalog was not normalized")
        complete(1, 500, #"{"data":[]}"#)
        require(app.stateForTesting.providers[1].models == ["old"] && state("api")?["status"] == "error", "HTTP failure destroyed catalog")
        complete(2, 200, #"{"models":[]}"#)
        require(app.stateForTesting.providers[2].models.isEmpty && state("ollama")?["status"] == "success", "Valid empty catalog not accepted")
        require(app.stateForTesting.modelHierarchy == ["codex/old", "api/old"], "Refresh changed hierarchy")
        refreshCodex()
        complete(3, 401, #"{"models":[]}"#)
        require(state("codex")?["message"]?.lowercased().contains("reconnect") == true && app.stateForTesting.providers[0].models == ["early", "later"], "Unauthorized response must preserve catalog and request reconnect")
        secrets["codex"] = "legacy-access"
        refreshCodex()
        require(requests[4].0.value(forHTTPHeaderField: "Authorization") == "Bearer legacy-access", "Legacy raw token not used")
        complete(4, 200, #"{"models":[{}]}"#)
        require(state("codex")?["status"] == "error" && app.stateForTesting.providers[0].models == ["early", "later"], "Malformed catalog destroyed existing models")
        secrets["codex"] = nil
        refreshCodex()
        require(requests.count == 5 && state("codex")?["status"] == "error" && state("codex")?["message"]?.contains("Reconnect") == true, "Missing credentials must complete with reconnect")
        secrets["codex"] = "legacy-access"
        refreshCodex()
        complete(5, 403, "not a catalog")
        require(state("codex")?["message"]?.lowercased().contains("reconnect") == true, "Forbidden response must request reconnect")
        app.handleAction("provider.refresh", payload: ["id": "api"])
        app.handleAction("provider.pause", payload: ["id": "api"])
        app.handleAction("provider.pause", payload: ["id": "api"])
        app.handleAction("provider.refresh", payload: ["id": "api"])
        complete(6, 200, #"{"data":[{"id":"stale"}]}"#)
        require(app.stateForTesting.providers[1].models == ["old"] && state("api")?["status"] == "pending", "Paused request applied after resume")
        complete(7, 200, #"{"data":[{"id":"old"}]}"#)
        require(state("api")?["status"] == "success", "Unchanged catalog did not complete")
        app.handleAction("provider.refresh", payload: ["id": "api"])
        app.handleAction("provider.delete", payload: ["id": "api"])
        complete(8, 200, #"{"data":[{"id":"stale"}]}"#)
        require(!app.stateForTesting.providers.contains(where: { $0.id == "api" }) && state("api") == nil, "Deleted provider returned")
        refreshCodex()
        app.suppressCodexSignInForTesting = true
        app.handleAction("provider.connect", payload: ["id": "codex"])
        refreshCodex()
        complete(9, 200, #"{"models":[{"slug":"stale"}]}"#)
        require(app.stateForTesting.providers[0].models == ["early", "later"] && state("codex")?["status"] == "pending", "Reconnect accepted stale refresh")
        complete(10, 200, #"{"models":[{"slug":"current"}]}"#)
        require(app.stateForTesting.providers[0].models == ["current"], "Refresh after reconnect did not complete")
        refreshCodex()
        requests[11].1(nil, nil, URLError(.cannotConnectToHost)); flushMain()
        require(state("codex")?["status"] == "error" && app.stateForTesting.providers[0].models == ["current"], "Network failure destroyed catalog")
        refreshCodex()
        complete(12, 200, "not json")
        require(state("codex")?["status"] == "error" && app.stateForTesting.providers[0].models == ["current"], "Invalid JSON destroyed catalog")
        let visible = String(data: try! JSONSerialization.data(withJSONObject: app.connectionForTesting), encoding: .utf8)!
        require(!visible.contains("synthetic-access") && !visible.contains("synthetic-refresh") && !visible.contains("example.invalid"), "Refresh state exposed sensitive data")
    }

    static func modelCatalogComparison() {
        var store = DesktopStore.defaultValue
        store.providers = [ProviderConfig(id: "codex", kind: "subscription", adapter: "openai_codex", title: "Codex", endpoint: "", paused: false, models: ["old"], lastRefresh: "Before")]
        store.modelHierarchy = ["codex/old"]
        store.preferences.approvalReviewerHierarchy = ["codex/old"]
        var requests: [(URLRequest, (Data?, URLResponse?, Error?) -> Void)] = []
        var saves = 0
        var secret: String? = #"{"access_token":"synthetic-access","refresh_token":"synthetic-refresh","account_id":"synthetic-account"}"#
        let app = AppDelegate(store: store, persist: { _ in saves += 1 }, modelCredential: { _ in secret },
                              modelNetwork: { requests.append(($0, $1)) })
        func state() -> [String: Any]? { (app.connectionForTesting["modelComparison"] as? [String: [String: Any]])?["codex"] }
        func side(_ name: String) -> [String: Any] { state()?[name] as? [String: Any] ?? [:] }
        func compare(_ version: String = "0.166.0") { app.handleAction("provider.compareModels", payload: ["id": "codex", "version": version]) }
        func complete(_ index: Int, _ status: Int, _ body: String) {
            let response = HTTPURLResponse(url: requests[index].0.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            requests[index].1(Data(body.utf8), response, nil); flushMain()
        }
        for version in ["", "0.0.0", "000.000.000", "1.2", "1.2.3&x=y", "1.2.3\n", "1234.1.2"] {
            compare(version)
            require(requests.isEmpty && state()?["status"] as? String == "error", "Invalid version sent a request")
        }
        compare()
        require(requests.count == 2 && state()?["status"] as? String == "pending", "Comparison did not start two requests")
        require(requests[0].0.url?.absoluteString == "https://chatgpt.com/backend-api/codex/models?client_version=0.0.0" && requests[1].0.url?.absoluteString == "https://chatgpt.com/backend-api/codex/models?client_version=0.166.0", "Comparison versions incorrect")
        require(requests.allSatisfy { $0.0.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-access" && $0.0.cachePolicy == .reloadIgnoringLocalCacheData && $0.0.value(forHTTPHeaderField: "Cache-Control") == "no-cache" }, "Comparison credentials/cache policy incorrect")
        compare("0.167.0"); require(requests.count == 2, "Duplicate comparison not fenced")
        complete(1, 200, #"{"models":[{"slug":"new"},{"slug":"common"},{"slug":"hidden","visibility":" Hide "},{"slug":"new"}],"account_id":"synthetic-account","token":"synthetic-access"}"#)
        require(side("candidate")["models"] as? [String] == ["new", "common"] && side("baseline")["status"] as? String == "pending", "Out of order comparison did not preserve independent state")
        complete(0, 200, #"{"models":[{"slug":"common","priority":1},{"slug":"old","priority":2}]}"#)
        require(state()?["status"] as? String == "success" && side("baseline")["models"] as? [String] == ["common", "old"], "Comparison did not finish")
        let compared = String(data: try! JSONSerialization.data(withJSONObject: app.connectionForTesting), encoding: .utf8)!
        require(!compared.contains("synthetic-access") && !compared.contains("synthetic-refresh") && !compared.contains("synthetic-account") && !compared.contains("chatgpt.com"), "Successful comparison exposed sensitive metadata")
        require((app.connectionForTesting["modelRefresh"] as? [String: [String: String]])?.isEmpty == true, "Comparison altered refresh status")
        require(saves == 0 && app.stateForTesting.providers[0].models == ["old"] && app.stateForTesting.providers[0].lastRefresh == "Before" && app.stateForTesting.modelHierarchy == store.modelHierarchy && app.stateForTesting.preferences.approvalReviewerHierarchy == store.preferences.approvalReviewerHierarchy, "Comparison mutated persistent routing or catalog")
        compare()
        complete(2, 403, "synthetic-access synthetic-account")
        complete(3, 200, #"{"models":[]}"#)
        require(state()?["status"] as? String == "error" && (side("baseline")["message"] as? String)?.contains("Reconnect") == true && side("candidate")["status"] as? String == "success", "Partial auth failure/empty catalog not represented")
        compare()
        complete(4, 200, #"{"models":[{}]}"#)
        requests[5].1(nil, nil, URLError(.timedOut)); flushMain()
        require(side("baseline")["status"] as? String == "error" && side("candidate")["status"] as? String == "error", "Malformed/network failure not reported")
        compare()
        complete(6, 200, #"{"models":[{"slug":"synthetic-access"}]}"#)
        complete(7, 200, #"{"models":[{"slug":"<script>"}]}"#)
        require(side("baseline")["status"] as? String == "error" && side("candidate")["status"] as? String == "error", "Unsafe identifiers exposed")
        compare()
        app.handleAction("provider.pause", payload: ["id": "codex"])
        complete(8, 200, #"{"models":[{"slug":"stale"}]}"#)
        complete(9, 200, #"{"models":[]}"#)
        require(state() == nil, "Paused comparison came back")
        compare(); require(requests.count == 10, "Paused provider compared")
        app.handleAction("provider.pause", payload: ["id": "codex"])
        compare()
        app.suppressCodexSignInForTesting = true
        app.handleAction("provider.connect", payload: ["id": "codex"])
        compare()
        complete(10, 200, #"{"models":[{"slug":"stale"}]}"#)
        complete(11, 200, #"{"models":[]}"#)
        require(side("baseline")["status"] as? String == "pending", "Reconnect accepted stale comparison")
        complete(12, 500, "private response")
        complete(13, 200, "not json")
        require(state()?["status"] as? String == "error", "HTTP/JSON errors did not finish")
        secret = nil; compare()
        require(requests.count == 14 && (state()?["message"] as? String)?.contains("Reconnect") == true, "Missing credential sent comparison")
        secret = "legacy-access"; compare()
        require(requests[14].0.value(forHTTPHeaderField: "Authorization") == "Bearer legacy-access", "Legacy comparison credential failed")
        app.handleAction("provider.delete", payload: ["id": "codex"])
        complete(14, 200, #"{"models":[]}"#); complete(15, 200, #"{"models":[]}"#)
        require(state() == nil, "Deleted comparison returned")
        let visible = String(data: try! JSONSerialization.data(withJSONObject: app.connectionForTesting), encoding: .utf8)!
        require(!visible.contains("synthetic-access") && !visible.contains("synthetic-refresh") && !visible.contains("synthetic-account") && !visible.contains("private response"), "Comparison leaked sensitive data")
        let claims = Data(#"{"https://api.openai.com/auth":{"chatgpt_account_id":"synthetic-account"}}"#.utf8).base64EncodedString().replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        let token = "synthetic.\(claims).signature"
        var authenticated: [URLRequest] = []
        let jwtApp = AppDelegate(store: store, persist: { _ in }, modelCredential: { _ in token }, modelNetwork: { request, _ in authenticated.append(request) })
        jwtApp.handleAction("provider.compareModels", payload: ["id": "codex", "version": "0.166.0"])
        require(authenticated.count == 2 && authenticated.allSatisfy { $0.value(forHTTPHeaderField: "ChatGPT-Account-Id") == "synthetic-account" && $0.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)" }, "Version comparison used different account context")
        let jwtVisible = String(data: try! JSONSerialization.data(withJSONObject: jwtApp.connectionForTesting), encoding: .utf8)!
        require(!jwtVisible.contains(token) && !jwtVisible.contains("synthetic-account"), "Comparison headers leaked to state")
    }

    typealias CatalogRequest = (request: URLRequest, complete: (Data?, URLResponse?, Error?) -> Void)

    final class CodexVersionFixture {
        let transport = Transport(), runtime = Runtime()
        var releases: [CatalogRequest] = [], catalogs: [CatalogRequest] = []
        var reads: [String] = [], saves = 0
        var secrets: [String: String] = [:], tokens: [String: String] = [:]
        var app: AppDelegate!
        init() {
            var store = DesktopStore.defaultValue
            store.preferences.notifications = false
            store.providers = ["version-a", "version-b"].map { id in
                let claims = Data("{\"https://api.openai.com/auth\":{\"chatgpt_account_id\":\"synthetic-account-\(id)\"}}".utf8)
                    .base64EncodedString().replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
                let token = "synthetic.\(claims).signature"
                tokens[id] = token
                secrets[id] = String(data: try! JSONSerialization.data(withJSONObject: ["access_token": token, "refresh_token": "synthetic-refresh-\(id)"]), encoding: .utf8)!
                return ProviderConfig(id: id, kind: "subscription", adapter: "openai_codex", title: id,
                                      endpoint: "https://provider-fixture.invalid/private", paused: false,
                                      models: ["old", "common"], lastRefresh: "Before version lookup")
            }
            store.modelHierarchy = ["version-b/common", "version-a/old", "version-b/old"]
            store.preferences.approvalReviewerHierarchy = ["version-a/common", "version-b/old", "version-a/old"]
            app = AppDelegate(store: store, gateway: runtime.gateway, agrippa: transport.connection,
                              persist: { _ in self.saves += 1 },
                              modelCredential: { self.reads.append($0); return self.secrets[$0] },
                              modelNetwork: { self.catalogs.append(($0, $1)) },
                              codexVersionNetwork: { self.releases.append(($0, $1)) })
            app.suppressCodexSignInForTesting = true
        }
        func action(_ name: String, _ id: String = "version-a") { app.handleAction(name, payload: ["id": id]) }
        var version: [String: String] { app.connectionForTesting["codexVersion"] as? [String: String] ?? [:] }
        func refreshState(_ id: String = "version-a") -> [String: String]? {
            (app.connectionForTesting["modelRefresh"] as? [String: [String: String]])?[id]
        }
        func snapshot() -> Data {
            let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
            return try! encoder.encode(app.stateForTesting)
        }
        func replyRelease(_ index: Int, status: Int = 200, data: Data?, error: Error? = nil, flush: Bool = true) {
            let response = HTTPURLResponse(url: releases[index].request.url!, statusCode: status, httpVersion: nil, headerFields: ["X-Fixture": "RAW-RELEASE-MARKER"])!
            releases[index].complete(data, response, error)
            if flush { flushMain() }
        }
        func replyCatalog(_ index: Int, status: Int = 200, body: String = #"{"models":[{"slug":"current"}]}"#) {
            let response = HTTPURLResponse(url: catalogs[index].request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
            catalogs[index].complete(Data(body.utf8), response, nil); flushMain()
        }
        func requirePrivateState(_ context: String) {
            let text = String(data: try! JSONSerialization.data(withJSONObject: app.connectionForTesting), encoding: .utf8)!
            let sensitive = Array(tokens.values) + Array(secrets.values) + ["synthetic-account-", "synthetic-refresh-", "RAW-RELEASE-MARKER", "provider-fixture.invalid", "api.github.com", "chatgpt.com", "tag_name", "assets"]
            require(sensitive.allSatisfy { !text.contains($0) }, context + ": version/refresh state leaked raw response, credential, account or endpoint")
            require(Set(version.keys).isSubset(of: ["status", "message", "version"]), context + ": unexpected raw release state")
            require(transport.reads == 0 && transport.writes == 0 && transport.receivers.isEmpty && runtime.starts.isEmpty, context + ": lookup touched transport credentials or launched a helper")
        }
    }

    static func releaseMetadata(_ version: String = "0.174.0", padding: Int = 0) -> Data {
        try! JSONSerialization.data(withJSONObject: ["tag_name": "rust-v" + version, "draft": false, "prerelease": false,
            "body": "RAW-RELEASE-MARKER synthetic-refresh-version-a synthetic-account-version-a " + String(repeating: "x", count: padding),
            "html_url": "https://provider-fixture.invalid/private", "assets": [["name": "ignored-synthetic-asset"]]])
    }

    static func codexVersionRequestAndCoalescing() {
        let f = CodexVersionFixture()
        let original = f.snapshot(), hierarchy = f.app.stateForTesting.modelHierarchy
        let reviewers = f.app.stateForTesting.preferences.approvalReviewerHierarchy
        require(f.version.isEmpty, "Version metadata must not be prepopulated from a cache")
        f.action("codex.version.refresh")
        require(f.releases.count == 1 && f.version["status"] == "pending" && f.version["version"] == nil, "Explicit metadata action did not publish pending state")
        require(f.saves == 0 && f.snapshot() == original && f.reads.isEmpty && f.catalogs.isEmpty, "Metadata action mutated store or accessed provider credentials/catalog")
        let request = f.releases[0].request
        require(request.url?.absoluteString == "https://api.github.com/repos/openai/codex/releases/latest" && request.httpMethod == "GET" && request.httpBody == nil && request.httpBodyStream == nil, "Release lookup must be a fixed official unauthenticated GET")
        require(request.cachePolicy == .reloadIgnoringLocalCacheData && request.timeoutInterval == 20, "Release lookup reused cache or lacked bounded timeout")
        let headers = Dictionary((request.allHTTPHeaderFields ?? [:]).map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: { first, _ in first })
        require(headers == ["accept": "application/vnd.github+json", "user-agent": "ModelCatalogClient", "cache-control": "no-cache"], "Release request included sensitive/provider headers or lost public request headers")
        f.action("codex.version.refresh"); f.action("models.refresh"); f.action("provider.refresh"); f.action("codex.version.refresh")
        require(f.releases.count == 1 && f.catalogs.isEmpty && f.reads.isEmpty && ["version-a", "version-b"].allSatisfy { f.refreshState($0)?["status"] == "pending" }, "Explicit/all-provider/duplicate refreshes did not share one in-flight release lookup")
        let largeRelease = releaseMetadata(padding: 400_000)
        require(largeRelease.count > 370_274 && largeRelease.count < 2_000_000, "Large official release fixture no longer exercises realistic asset payload size")
        f.replyRelease(0, data: largeRelease)
        require(f.version["status"] == "success" && f.version["version"] == "0.174.0" && f.catalogs.count == 2 && f.reads == ["version-a", "version-b"], "Coalesced release failed to deliver one catalog per active provider")
        for (index, id) in ["version-a", "version-b"].enumerated() {
            let catalog = f.catalogs[index].request
            require(catalog.url?.absoluteString == "https://chatgpt.com/backend-api/codex/models?client_version=0.174.0" && catalog.httpMethod == "GET", "Catalog did not use the resolved version as its only query")
            require(catalog.value(forHTTPHeaderField: "Authorization") == "Bearer " + f.tokens[id]! && catalog.value(forHTTPHeaderField: "ChatGPT-Account-Id") == "synthetic-account-" + id, "Version resolver lost provider-specific catalog credentials")
            require(catalog.cachePolicy == .reloadIgnoringLocalCacheData && catalog.value(forHTTPHeaderField: "Cache-Control") == "no-cache", "Resolved catalog must bypass cache")
            f.replyCatalog(index)
        }
        require(f.app.stateForTesting.modelHierarchy == hierarchy && f.app.stateForTesting.preferences.approvalReviewerHierarchy == reviewers, "Successful version-based refresh reordered execution/reviewer routes")
        f.requirePrivateState("Coalesced success")

        let saved = f.saves, reads = f.reads.count
        f.action("codex.version.refresh")
        require(f.releases.count == 2 && f.version["status"] == "pending" && f.version["version"] == nil, "Sequential metadata lookup reused a successful version")
        f.replyRelease(0, data: releaseMetadata("9.9.9"))
        require(f.version["status"] == "pending" && f.catalogs.count == 2, "An old release callback completed a new lookup")
        f.replyRelease(1, data: releaseMetadata("0.175.0"))
        require(f.version["version"] == "0.175.0" && f.saves == saved && f.reads.count == reads && f.catalogs.count == 2, "Metadata-only sequential lookup wrote persistently or refreshed a provider")
        f.action("provider.refresh"); f.action("codex.version.refresh")
        require(f.releases.count == 3 && f.catalogs.count == 2 && f.reads.count == reads, "Ordinary refresh reused metadata instead of resolving fresh before credential access")
        f.replyRelease(2, data: releaseMetadata("0.176.0"))
        require(f.catalogs.count == 3 && f.catalogs[2].request.url?.query == "client_version=0.176.0", "Fresh version did not reach the catalog query")
        let retained = f.snapshot(), savesBeforeFailure = f.saves
        f.replyCatalog(2, status: 500, body: "RAW-RELEASE-MARKER")
        require(f.refreshState()?["status"] == "error" && f.snapshot() == retained && f.saves == savesBeforeFailure && f.catalogs.count == 3 && f.releases.count == 3, "Catalog failure changed routes/models or retried with a legacy version")
        f.action("provider.refresh")
        require(f.releases.count == 4 && f.catalogs.count == 3, "Catalog failure prevented a fresh subsequent release lookup")
        f.replyRelease(3, data: releaseMetadata("0.177.0")); f.replyCatalog(3)
        require(f.refreshState()?["status"] == "success" && f.catalogs[3].request.url?.query == "client_version=0.177.0", "Sequential ordinary refresh did not use a fresh version")
        require(f.catalogs.allSatisfy { $0.request.url?.query != "client_version=0.0.0" }, "Ordinary refresh used the legacy sentinel version")
        f.requirePrivateState("Fresh sequential lookup")
    }

    static func codexVersionValidationAndFailureRetention() {
        var invalid: [(String, Data?)] = []
        for tag in ["", "0.174.0", "v0.174.0", "Rust-v0.174.0", " rust-v0.174.0", "rust-v0.174.0 ",
                    "rust-v0.0.0", "rust-v000.000.000", "rust-v1.2", "rust-v1.2.3.4", "rust-v1000.2.3",
                    "rust-v1.1000.3", "rust-v1.2.1000", "rust-v-1.2.3", "rust-v+1.2.3", "rust-v１.2.3",
                    "rust-v1.2.3-beta.1", "rust-v1.2.3+build", "rust-v1.2.3\n", "rust-v1.2.3?x=y", "rust-v1.2.3&x=y"] {
            invalid.append(("tag " + tag.debugDescription, try! JSONSerialization.data(withJSONObject: ["tag_name": tag, "draft": false, "prerelease": false])))
        }
        for key in ["draft", "prerelease"] {
            for flag in [true, 0, 1, 0.0, "false", NSNull(), [], [:]] as [Any] {
                var object: [String: Any] = ["tag_name": "rust-v0.174.0", "draft": false, "prerelease": false]
                object[key] = flag
                invalid.append(("non-false-bool " + key + " " + String(describing: flag), try! JSONSerialization.data(withJSONObject: object)))
            }
            var missing: [String: Any] = ["tag_name": "rust-v0.174.0", "draft": false, "prerelease": false]
            missing[key] = nil
            invalid.append(("missing " + key, try! JSONSerialization.data(withJSONObject: missing)))
        }
        for tag in [174, false, NSNull(), [], [:]] as [Any] {
            invalid.append(("non-string tag " + String(describing: tag), try! JSONSerialization.data(withJSONObject: ["tag_name": tag, "draft": false, "prerelease": false])))
        }
        invalid += [("missing tag", Data(#"{"draft":false,"prerelease":false}"#.utf8)),
                    ("array", Data("[]".utf8)), ("null", Data("null".utf8)),
                    ("malformed JSON", Data("RAW-RELEASE-MARKER <html>not JSON</html>".utf8)),
                    ("invalid UTF-8", Data([0xff, 0xfe])), ("empty data", Data()), ("missing data", nil),
                    ("oversized valid release", releaseMetadata(padding: 2_000_001))]
        for (label, data) in invalid {
            let f = CodexVersionFixture(), retained = f.snapshot()
            // A prior successful metadata result must never become a fallback.
            f.action("codex.version.refresh"); f.replyRelease(0, data: releaseMetadata("0.173.0"))
            f.action("provider.refresh")
            let saves = f.saves
            f.replyRelease(1, data: data)
            require(f.version["status"] == "error" && f.version["version"] == nil && f.refreshState()?["status"] == "error", label + ": invalid release did not complete both states as errors")
            require(f.refreshState()?["message"]?.contains("kept") == true && f.version["message"]?.isEmpty == false, label + ": release failure missing actionable state")
            require(f.reads.isEmpty && f.catalogs.isEmpty && f.releases.count == 2, label + ": invalid metadata read credentials or fell back to a catalog/sentinel")
            require(f.snapshot() == retained && f.saves == saves, label + ": error changed catalog, last refresh or either hierarchy order")
            f.requirePrivateState(label)
        }
        let networkError = NSError(domain: NSURLErrorDomain, code: URLError.timedOut.rawValue,
                                   userInfo: [NSLocalizedDescriptionKey: "RAW-RELEASE-MARKER synthetic-refresh-version-a"])
        let failures: [(String, Int?, Error?)] = [("redirect", 302, nil), ("unauthorized", 401, nil), ("forbidden", 403, nil),
            ("not found", 404, nil), ("rate limited", 429, nil), ("server error", 500, nil), ("unavailable", 503, nil),
            ("network error", nil, networkError), ("network error with HTTP success", 200, networkError), ("missing response", nil, nil)]
        for (label, status, error) in failures {
            let f = CodexVersionFixture(), retained = f.snapshot()
            f.action("models.refresh"); f.action("codex.version.refresh")
            let saves = f.saves
            if let status { f.replyRelease(0, status: status, data: releaseMetadata(), error: error) }
            else { f.releases[0].complete(releaseMetadata(), nil, error); flushMain() }
            require(f.version["status"] == "error" && f.version["version"] == nil && ["version-a", "version-b"].allSatisfy { f.refreshState($0)?["status"] == "error" }, label + ": shared release failure did not settle every waiter")
            if status == 403 || status == 429 { require(f.version["message"]?.contains("rate-limited") == true, label + ": missing rate-limit guidance") }
            require(f.catalogs.isEmpty && f.reads.isEmpty && f.releases.count == 1 && f.snapshot() == retained && f.saves == saves, label + ": failed lookup used credentials, fallback or mutated catalog/routes")
            f.requirePrivateState(label)
            // Failure also releases coalescing, so retry starts a new request.
            f.action("provider.refresh")
            require(f.releases.count == 2 && f.refreshState()?["status"] == "pending", label + ": failure stranded refresh operation")
            f.replyRelease(1, data: releaseMetadata("0.178.0")); f.replyCatalog(0)
            require(f.refreshState()?["status"] == "success", label + ": retry did not recover")
        }
    }

    static func codexVersionStaleResolutionFences() {
        for mutation in ["pause", "delete", "reconnect"] {
            for queued in [false, true] {
                let f = CodexVersionFixture()
                f.action("provider.refresh")
                require(f.reads.isEmpty && f.catalogs.isEmpty && f.releases.count == 1, "Resolution must precede credential access")
                if queued { f.replyRelease(0, data: releaseMetadata(), flush: false) }
                f.action(mutation == "pause" ? "provider.pause" : mutation == "delete" ? "provider.delete" : "provider.connect")
                let retained = f.snapshot(), saves = f.saves
                if queued { flushMain() } else { f.replyRelease(0, data: releaseMetadata()) }
                require(f.reads.isEmpty && f.catalogs.isEmpty && f.refreshState() == nil, mutation + ": stale release callback accessed credentials/catalog or resurrected refresh state")
                require(f.snapshot() == retained && f.saves == saves, mutation + ": stale resolution changed persistent state")
                f.requirePrivateState(mutation)
            }
        }
        for mutation in ["pause/resume", "reconnect"] {
            let f = CodexVersionFixture()
            f.action("provider.refresh")
            if mutation == "pause/resume" { f.action("provider.pause"); f.action("provider.pause") }
            else { f.action("provider.connect") }
            f.action("provider.refresh")
            require(f.releases.count == 1 && f.reads.isEmpty && f.catalogs.isEmpty, mutation + ": replacement refresh did not join the pending public lookup")
            f.replyRelease(0, data: releaseMetadata())
            require(f.reads == ["version-a"] && f.catalogs.count == 1 && f.refreshState()?["status"] == "pending", mutation + ": stale refresh UUID read credentials or sent a second catalog")
            f.replyCatalog(0)
            require(f.refreshState()?["status"] == "success", mutation + ": current refresh failed after invalidating predecessor")
        }
        // Invalidating one subscriber must not cancel another provider's lookup.
        let f = CodexVersionFixture()
        f.action("models.refresh"); f.action("provider.delete")
        f.replyRelease(0, data: releaseMetadata())
        require(f.reads == ["version-b"] && f.catalogs.count == 1 && f.refreshState() == nil, "Deleted coalesced subscriber accessed credentials or blocked the remaining provider")
        f.replyCatalog(0)
        require(f.refreshState("version-b")?["status"] == "success", "Remaining coalesced provider did not complete")
    }

    static func codexVersionMetadataIsolation() {
        let f = CodexVersionFixture()
        let original = f.snapshot(), hierarchy = f.app.stateForTesting.modelHierarchy
        let reviewers = f.app.stateForTesting.preferences.approvalReviewerHierarchy
        for version in ["0.0.1", "1.2.3", "999.999.999"] {
            let index = f.releases.count
            f.action("codex.version.refresh")
            require(f.version["status"] == "pending" && f.version["version"] == nil && f.saves == 0 && f.snapshot() == original, "Metadata pending state wrote persistently or retained an old version")
            f.replyRelease(index, data: releaseMetadata(version))
            require(f.version["status"] == "success" && f.version["version"] == version, "Valid numeric stable release rejected")
            require(f.saves == 0 && f.reads.isEmpty && f.catalogs.isEmpty && f.snapshot() == original && f.refreshState() == nil, "Successful metadata action touched persistent catalog/routes or credentials")
            f.requirePrivateState("Metadata success")
        }
        f.action("codex.version.refresh")
        f.replyRelease(3, status: 429, data: Data("RAW-RELEASE-MARKER synthetic-refresh-version-a".utf8))
        require(f.version["status"] == "error" && f.version["version"] == nil && f.saves == 0 && f.snapshot() == original && f.reads.isEmpty && f.catalogs.isEmpty, "Failed metadata action retained stale version or wrote persistent state")
        require(f.app.stateForTesting.modelHierarchy == hierarchy && f.app.stateForTesting.preferences.approvalReviewerHierarchy == reviewers, "Metadata action changed either route order")
        f.requirePrivateState("Metadata failure")

        // The optional release seam defaults to the existing injected network,
        // not URLSession/Keychain, so callers need not install a second boundary.
        var requests: [CatalogRequest] = [], reads = 0, saves = 0
        let app = AppDelegate(persist: { _ in saves += 1 }, modelCredential: { _ in reads += 1; return "synthetic-only" },
                              modelNetwork: { requests.append(($0, $1)) })
        app.handleAction("codex.version.refresh")
        require(requests.count == 1 && requests[0].request.url?.host == "api.github.com" && reads == 0 && saves == 0, "Omitted release injection bypassed the existing network boundary")
        requests[0].complete(releaseMetadata(), HTTPURLResponse(url: requests[0].request.url!, statusCode: 200, httpVersion: nil, headerFields: nil), nil); flushMain()
        require((app.connectionForTesting["codexVersion"] as? [String: String])?["version"] == "0.174.0" && requests.count == 1 && saves == 0 && reads == 0, "Metadata lookup without providers did not remain isolated")
    }

    static func credentialMutationAndFailedLogout() {
        let busy = Fixture(model: true)
        busy.runtime.holdCreate = true
        busy.action("message.send", ["text": "synthetic active work"])
        wait("active credential guard") { busy.runtime.requests.contains(where: { $0.0 == "agrippa.conversation.open" }) }
        let kept = busy.app.stateForTesting.providers
        busy.action("provider.credentials", ["id": "fixture", "apiKey": "synthetic-blocked-key"])
        require(busy.app.errorsForTesting.last?.1.contains("Finish running work") == true, "Busy credential replacement was allowed")
        busy.action("provider.delete", ["id": "fixture"])
        require(busy.app.stateForTesting.providers.map(\.id) == kept.map(\.id), "Busy provider deletion interrupted work")
        let f = Fixture(); f.connect()
        f.action("agrippa.logout")
        wait("logout command") { f.transport.sent.contains(where: { $0["command"] as? String == "logout" }) }
        f.transport.receivers.last?(["event": "credentials", "credentials": NSNull()])
        f.transport.state(nil, status: "signed_out")
        f.transport.reply("logout", ok: false)
        wait("failed remote logout clears local identity") { !f.pending && f.owner == "connected:signed-out" }
        require(f.transport.credential == nil, "Remote revocation error restored local credentials")
    }
    static func olderCentral() {
        let f = Fixture(model: true)
        f.switchMode("connected")
        wait("restore on prior Central") { !f.transport.sent.isEmpty }
        f.transport.state("synthetic-a", upgrade: true)
        f.transport.reply("resume")
        wait("signed in without sync") { !f.pending && f.owner.hasSuffix("|synthetic-a") }
        require(!f.transport.sent.contains { $0["command"] as? String == "companion_mode" }, "Incompatible chat advertisement")
        let account = f.app.connectionForTesting["agrippa"] as! [String: Any]
        require(account["upgrade_required"] as? Bool == true && account["error"] == nil, "Upgrade mistaken for sign-in failure")
        let id = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text": "Work without synchronization", "sessionID": id])
        wait("unsynced turn on older service") { f.runtime.requests.contains { $0.0 == "agrippa.conversation.submit" } }
        f.finishTurn(id)
        f.app.refreshForTesting()
        barrier(f.app.accountGatewayForTesting)
        flushMain()
        require(!f.runtime.requests.contains { $0.0 == "guardian.configure" }, "Registered incompatible sync keys")
        f.transport.state("synthetic-a", status: "reconnecting")
        f.transport.state("synthetic-a")
        wait("advertise after service upgrade") { f.transport.sent.contains { $0["command"] as? String == "companion_mode" } }
        f.action("guardian.refresh")
        wait("sync after service upgrade") { f.runtime.requests.contains { $0.0 == "guardian.status" } }
    }
    static func accountSharingLifecycle() throws {
        let fixture = Fixture()
        let account = "synthetic-a", device = "device-synthetic-a"
        func advertisements(_ f: Fixture) -> [[String: Any]] {
            f.transport.sent.filter { $0["command"] as? String == "companion_mode" }
        }
        func list(_ f: Fixture, publicKey: String) throws -> CompanionReply? {
            let peer = try CompanionPeer(deviceID: device, publicKey: publicKey)
            let (envelope, exchange) = try peer.send(CompanionRequest(action: "list"))
            f.transport.receivers.last?(["event": "companion_request", "request_id": envelope.request_id, "payload": envelope.payload])
            flushMain()
            let response = f.transport.sent.last { $0["command"] as? String == "companion_reply" &&
                $0["request_id"] as? String == envelope.request_id }
            return (response?["payload"] as? String).flatMap { try? exchange.openReply($0) }
        }
        fixture.connect(account)
        let first = advertisements(fixture).last!["public_key"] as! String
        require(fixture.app.connectionForTesting["companionEnabled"] as? Bool == true, "Sharing default is off")
        let presence: [[String: Any]] = [["id": device, "online": true, "chat_available": true, "chat_public_key": first]]
        fixture.transport.state(account, devices: presence)
        fixture.transport.reply("companion_mode")
        fixture.transport.state(account, devices: presence)
        flushMain()
        require(advertisements(fixture).count == 1, "Presence triggered another advertisement")
        require(fixture.app.connectionForTesting["companionActive"] as? Bool == true, "Available desktop reported inactive")
        let initial = try list(fixture, publicKey: first)
        require(initial?.threads != nil, "Default sharing could not serve a request")
        fixture.action("companion.setEnabled", ["enabled": false])
        require(advertisements(fixture).last?["public_key"] is NSNull, "Disable did not withdraw the public key")
        let revoked = try list(fixture, publicKey: first)
        require(revoked == nil, "Disabled host answered a request before presence changed")
        require(fixture.app.connectionForTesting["companionActive"] as? Bool == false, "Disabled desktop reported active")

        let saved = try JSONEncoder().encode(fixture.saved.last!)
        let restarted = Fixture(store: try JSONDecoder().decode(DesktopStore.self, from: saved))
        restarted.connect(account)
        require(advertisements(restarted).isEmpty, "Opt-out did not survive restart")
        restarted.login("synthetic-b")
        let otherKey = advertisements(restarted).last!["public_key"] as! String
        require(otherKey != first && restarted.app.connectionForTesting["companionEnabled"] as? Bool == true,
                "Other account inherited sharing state or key")
        restarted.login(account)
        require(restarted.app.connectionForTesting["companionEnabled"] as? Bool == false, "Returning account lost opt-out")
        require(restarted.app.visibleForTesting.preferences.companionDisabledAccounts.isEmpty, "Account preferences exposed in UI")

        restarted.action("companion.setEnabled", ["enabled": true])
        let second = advertisements(restarted).last!["public_key"] as! String
        let oldResult = try list(restarted, publicKey: first), newResult = try list(restarted, publicKey: second)
        require(second != first && oldResult == nil && newResult?.threads != nil, "Re-enable reused old authority")
        restarted.transport.state(account, status: "offline")
        flushMain()
        restarted.transport.state(account)
        flushMain()
        let third = advertisements(restarted).last!["public_key"] as! String
        let stale = try list(restarted, publicKey: second), fresh = try list(restarted, publicKey: third)
        require(third != second && stale == nil && fresh?.threads != nil, "Reconnect did not rotate the serving key")
    }

    static func onlineConversation() {
        let f = Fixture(model: true)
        let request = CompanionRequest(action: "send", text: "synthetic question", messageID: UUID().uuidString)
        require(f.app.textForTesting(request).error == "busy", "Signed out chat should be unavailable")
        f.connect()
        f.failSave = true
        require(f.app.textForTesting(request).error == "storage", "Send without durable copy")
        f.failSave = false
        let response = f.app.textForTesting(request)
        guard let thread = response.thread else { require(false, "Failed to start chat: " + (response.error ?? "-")); return }
        require(thread.chat && thread.busy, "Expected busy text-only chat")
        require(f.app.textForTesting(request).thread?.id == thread.id, "A retry duplicated the conversation")
        wait("desktop chat dispatched") { f.runtime.requests.contains(where: { $0.0 == "agrippa.conversation.chat" }) }
        let chat = f.runtime.requests.first(where: { $0.0 == "agrippa.conversation.chat" })!
        let messages = chat.1["messages"] as? [[String: String]]
        require(messages == [["role":"user", "content":"synthetic question"]], "Unexpected context in a fresh desktop chat")
        require(!f.runtime.requests.contains(where: { ["session.create","prompt.submit","agrippa.conversation.submit"].contains($0.0) }), "Desktop chat used agent tools")
        chat.2(["text": "synthetic answer"])
        wait("desktop response committed") { f.app.stateForTesting.runtimeStatuses[thread.id]?.active == false }
        let read = f.app.textForTesting(CompanionRequest(action: "read", session: thread.id))
        require(read.messages?.map(\.text) == ["synthetic question", "synthetic answer"], "Missing final text")
        require(f.app.textForTesting(request).thread?.busy == false, "Completed retry should return the same receipt")
        let follow = CompanionRequest(action:"send", session:thread.id, revision:read.thread?.revision,
                                      text:"follow-up", messageID:UUID().uuidString)
        require(f.app.textForTesting(follow).thread?.id == thread.id, "Follow-up lost the desktop thread")
        wait("second desktop request") { f.runtime.requests.filter { $0.0 == "agrippa.conversation.chat" }.count == 2 }
        let next = f.runtime.requests.last(where: { $0.0 == "agrippa.conversation.chat" })!
        require((next.1["messages"] as? [[String:String]])?.compactMap({$0["content"]}) == ["synthetic question","synthetic answer","follow-up"], "Follow-up context duplicated or omitted")
        next.2(["error": "fixture error"])
        wait("failed chat released") { f.app.stateForTesting.runtimeStatuses[thread.id]?.active == false }
        let saved = f.saved.last?.sessions.first { $0.id == thread.id }
        require(saved?.textOnly == true && saved?.messages.last?.completion == .interrupted, "Failed reply lost on disk")
    }

    static func queuedTurnIntegration() {
        let f = Fixture(model: true)
        let id = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["sessionID": id, "text":"first"])
        wait("first turn") { f.app.stateForTesting.conversationIntents.contains(where: { $0.status == "running" }) }
        let first = f.app.stateForTesting.conversationIntents.last!
        f.action("message.queue", ["sessionID":id, "after":first.id, "itemID":UUID().uuidString, "text":"queued"])
        require(f.saved.last?.sessions.first(where: { $0.id == id })?.followUps?.items.count == 1, "Follow-up not saved")
        let payload: [String:Any] = ["status":"complete", "text":"first response", "agrippa":[
            "operation_id":first.id, "conversation_id":id, "purpose":"normal", "anchor_id":"anchor-first"]]
        f.runtime.gateway.enqueueFrameForTesting(event("message.complete", id, payload))
        wait("queued turn dispatched") { f.runtime.requests.filter { $0.0 == "agrippa.conversation.submit" }.count == 2 }
        require(f.runtime.requests.last(where: { $0.0 == "agrippa.conversation.submit" })?.1["text"] as? String == "queued", "Wrong text dispatched")
        require(f.app.stateForTesting.sessions.first(where: { $0.id == id })?.followUps?.items.isEmpty != false, "Queue head remained after dispatch")
        f.finishTurn(id)
        require(f.app.stateForTesting.conversationIntents.filter({ $0.status == "complete" }).count == 2, "Expected two terminal intents")
    }

    static func recoveryPreviewChecks() {
        let revision = String(repeating:"a", count:64)
        let value: [String: Any] = ["logical_session_id":"work", "revision":revision, "file_count":1,
            "directory_count":0, "total_bytes":7, "excluded_count":2, "file_names":["src/中文.txt"],
            "message_count":2, "segment_count":1, "is_branch":false, "blockers":["active_lease"], "requires_extensions":true]
        func check(_ body: [String:Any]) -> RecoveryPreview? {
            RecoveryPreview.checked(body, session:"work", revision:revision)
        }
        require(check(value)?.blockers == ["active_lease"], "Missing preview conditions")
        for (field, invalid) in [("logical_session_id", "other" as Any), ("revision",String(repeating:"b",count:64)),
                                ("file_count",0), ("total_bytes",-1), ("segment_count",0),
                                ("file_names",[String(repeating:"z",count:300000)])] {
            var changed = value
            changed[field] = invalid
            require(check(changed) == nil, "Accepted stale or malformed preview: " + field)
        }
    }

    static func systemClockPreferences() {
        let formatter = DateFormatter()
        formatter.timeStyle = .short
        let pattern = formatter.dateFormat ?? ""
        let usesAMPM = pattern.contains("h") || pattern.contains("K")
        for language in ["English", "Chinese"] {
            var store = DesktopStore.defaultValue
            store.preferences.language = language
            let fixture = Fixture(store: store)
            let clock = fixture.app.connectionForTesting["systemClock"] as? [String: Any]
            require(clock?["timeZone"] as? String == TimeZone.current.identifier, "Wrong clock time zone")
            require(clock?["hour12"] as? Bool == usesAMPM, "UI language changed the system clock setting")
            require(!(clock?["locale"] as? String ?? "").isEmpty, "No system locale")
        }
    }

    static func modelSyncLifecycle() throws {
        let oldLocal = ProviderConfig(id: "old", kind: "local", adapter: "ollama", title: "Local",
            endpoint: "http://localhost:11434/", paused: false, models: ["test"], lastRefresh: "Yesterday")
        let localPackage = try ModelSyncPackage.export([oldLocal], ids: ["old"], read: { _ in nil })
        let converted = try ModelSyncPackage.plan(localPackage, existing: [], read: { _ in nil })
        let duplicate = try ModelSyncPackage.plan(localPackage, existing: [oldLocal], read: { _ in nil })
        require(converted.providers.first?.endpoint == "http://localhost:11434/v1" &&
                converted.providers.first?.adapter == "openai_compatible" && converted.secrets.isEmpty &&
                duplicate.skipped == 1, "Legacy local route did not survive conversion and return")

        // The vault deliberately refuses symlinked ancestors, including /var on macOS.
        guard let physical = realpath(FileManager.default.temporaryDirectory.path, nil) else { throw VaultError.unsafeStorage }
        defer { free(physical) }
        let root = URL(fileURLWithPath: String(cString: physical), isDirectory: true)
            .appendingPathComponent("agrippa-model-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        var key: Data?
        let vault = CredentialVault(directory: root, rootKeyRead: { _ in key }, rootKeyCreate: { key = $0 })
        try vault.authorize()
        let f = Fixture(model: true, vault: vault)
        f.connect()
        let other = "target-b", account = "synthetic-a", device = "device-synthetic-a"
        f.transport.state(account, devices: [["id":device,"online":true],["id":other,"online":true]])
        flushMain()
        func last(_ name: String) -> [String: Any]? { f.transport.sent.last { $0["command"] as? String == name } }
        func start() {
            f.action("agrippa.syncModels", ["device_id":other,"account_id":account,"operation_id":UUID().uuidString,
                "password":"synthetic-model-password","provider_ids":["fixture"]])
        }
        func answer(_ command: String, _ result: [String: Any]) {
            f.transport.receivers.last?(["event":"result","id":last(command)!["id"]!,"ok":true,"result":result])
            flushMain()
        }
        start()
        let grant = last("model_sync_authorize")!
        require(grant["password"] as? String == "synthetic-model-password" && last("model_sync_send") == nil, "Credentials sent before password check")
        f.transport.receivers.last?(["event":"result","id":grant["id"]!,"ok":false,"error":"model_password"])
        flushMain()
        require(last("model_sync_send") == nil, "Failed reauthentication still sent credentials")
        require((f.app.connectionForTesting["modelSync"] as? [String: Any])?["code"] as? String == "model_password", "Missing password error")
        start()
        answer("model_sync_authorize", ["permit":"temporary-permit"])
        let send = last("model_sync_send")!
        let package = send["package"] as! [String: Any]
        let wire = (package["providers"] as! [[String: Any]])[0]
        require(wire["apiKey"] as? String == "synthetic-provider-secret" && wire["id"] == nil && send["password"] == nil, "Invalid model payload")
        answer("model_sync_send", ["added":1,"skipped":0])
        require((f.app.connectionForTesting["modelSync"] as? [String: Any])?["status"] as? String == "saved", "Missing final receipt")
        let original = f.app.stateForTesting
        func deliver(_ rows: [[String: Any]], from: String = other) -> [String: Any] {
            let receipt = UUID().uuidString
            f.transport.receivers.last?(["event":"model_sync_incoming","receipt":receipt,"from":from,"device_id":device,"account_id":account,
                "package":["version":1,"providers":rows]])
            flushMain()
            let response = last("model_sync_receipt")!
            require(response["receipt"] as? String == receipt, "Missing matching native receipt")
            return response
        }
        let tokens = ["access_token":"synthetic-access","refresh_token":"synthetic-refresh","id_token":"synthetic-identity"]
        let codex: [String: Any] = ["title":"Codex","adapter":"openai_codex","endpoint":"https://chatgpt.com/backend-api/codex",
            "paused":false,"models":["fixture"],"tokens":tokens]
        var api = wire
        api["apiKey"] = "new-synthetic-api-key"
        let payload = [codex,api]
        require(deliver(payload, from:"stranger")["status"] as? String != "saved", "Unlisted peer accepted")
        let result = deliver(payload)
        let stored = f.app.stateForTesting
        require(result["added"] as? Int == 2 && stored.providers.count == original.providers.count + 2, "Models not appended")
        require(stored.providers.first?.id == original.providers.first?.id && stored.modelHierarchy == original.modelHierarchy &&
            stored.preferences.singleModel == original.preferences.singleModel, "Existing routes or defaults changed")
        let oauth = try vault.readProvider(stored.providers[stored.providers.count-2].id)
        let credential = try vault.readProvider(stored.providers.last!.id)
        require(oauth?.contains("synthetic-refresh") == true && credential == "new-synthetic-api-key", "Vault data missing")
        require(deliver(payload)["skipped"] as? Int == 2 && f.app.stateForTesting.providers.count == stored.providers.count, "Imported a duplicate")
        f.failSave = true
        var replacement = api
        replacement["apiKey"] = "failure-only-secret"
        require(deliver([replacement])["status"] as? String == "failed" && f.app.stateForTesting.providers.count == stored.providers.count, "Failed persistence reported success")
        let publicData = try JSONSerialization.data(withJSONObject:[f.app.connectionForTesting,f.app.webStateForTesting])
        let visible = String(decoding: publicData, as: UTF8.self)
        for marker in ["synthetic-access","synthetic-refresh","new-synthetic-api-key","synthetic-provider-secret","synthetic-model-password","temporary-permit"] {
            require(!visible.contains(marker), "Private model data reached WebKit")
        }
        print("PASS native model authorization, send, automatic import, deduplication, metadata rollback, renderer redaction")
    }

    static func remoteAgent() {
        let f = Fixture(model:true)
        f.connect()
        f.runtime.holdCreate = true
        let id = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text":"existing task"])
        wait("desktop run") { f.runtime.requests.contains { $0.0 == "agrippa.conversation.open" } }
        let create = f.runtime.requests.first { $0.0 == "agrippa.conversation.open" }!
        create.2(["conversation_id":id, "session_id":"remote-test", "stored_session_id":"stored-fixture", "status":"ready"])
        wait("running") { f.runtime.requests.contains { $0.0 == "agrippa.conversation.submit" } }
        let gateway = f.app.accountGatewayForTesting
        var frames: [[String:Any]] = []
        gateway.sentFrameForTesting = { frames.append($0) }
        gateway.enqueueFrameForTesting(["method":"approval","id":"remote-command","params":["session_id":"remote-test","command":"pwd"]])
        wait("existing approval") { !f.app.stateForTesting.pendingApprovals.isEmpty }
        let call = f.app.textForTesting
        let inspect = CompanionRequest(action:"agent.inspect",session:id)
        require(call(inspect).error == "agent_disabled","Agent must be opt-in")
        f.action("companion.setAgent",["enabled":true])
        let snapshot = call(inspect)
        require(snapshot.thread?.waiting == true && snapshot.thread?.turnID != nil && snapshot.interaction?.command == "pwd","Missing existing command")
        let deny = CompanionRequest(action:"agent.deny",session:id,requestID:snapshot.interaction?.id)
        require(call(deny).error == nil && call(deny).error == "changed","Decision must apply once")
        gateway.enqueueFrameForTesting(["method":"clarify","id":"remote-question","params":["session_id":"remote-test","question":"Where?","choices":["Here","There"]]])
        wait("remote question") { call(inspect).interaction?.kind == "question" }
        let question = call(inspect).interaction!
        require(question.questions?.first?.question == "Where?","Question text missing")
        let answer = CompanionRequest(action:"agent.answer",session:id,requestID:question.id,answers:["q0":"Here"])
        require(call(answer).error == nil,"Answer failed")
        wait("remote reply") { call(inspect).interaction == nil }
        barrier(gateway)
        require(frames.last?["result"] as? [String:String] == ["answer":"Here"], "Missing RPC response")
        require(call(answer).error == "changed","Replayed answer")
        let send = CompanionRequest(action:"agent.send",text:"new task",messageID:UUID().uuidString)
        let result = call(send)
        require(result.thread?.turnID != nil && call(send).thread?.id == result.thread?.id,"Agent send retry")
    }

    static func syncedFirstTurnTracksWorkerApprovalAndReply() {
        var store = DesktopStore.defaultValue
        store.sessions[0].runtimeOwner = "https://agrippa.wh1spered.com|synthetic-a"
        store.sessions[0].syncAccountID = "synthetic-a"
        store.sessions[0].logicalSessionID = "synced-first-turn"
        store.sessions[0].workspacePath = "/synthetic/project"
        let f = Fixture(model: true, store: store)
        f.connect()
        let id = f.app.stateForTesting.selectedSessionID
        require(id == "main", "Fixture did not select the synced conversation")
        f.action("message.send", ["sessionID": id, "text": "Use a worker"])
        wait("synced managed submit") { f.runtime.requests.contains { $0.0 == "agrippa.conversation.submit" } }
        let index = f.runtime.requests.firstIndex { $0.0 == "agrippa.conversation.open" }!
        require((f.runtime.requests[index].1["sync"] as? [String: String])?["logical_session_id"] == "synced-first-turn",
                "Managed open lost the synchronized session")
        let gateway = f.app.accountGatewayForTesting
        gateway.enqueueFrameForTesting(["method": "approval", "id": "worker-request", "params": [
            "session_id": "runtime-" + String(index + 1), "request_id": "worker", "command": "fixture only"]])
        wait("worker approval") { f.app.stateForTesting.pendingApprovals.first?.gatewaySessionID == id }
        f.finishTurn(id)
        require(f.app.stateForTesting.sessions.first { $0.id == id }?.messages.last?.text == "synthetic response",
                "Managed worker reply did not reach the synced conversation")
    }

    static func automaticSync() {
        let f = Fixture(model: true)
        f.connect()
        let gateway = f.app.accountGatewayForTesting
        wait("standby starts at sign-in") { f.runtime.requests.contains { $0.0 == "guardian.status" } }
        f.transport.state("synthetic-a", devices:[["id":"peer","name":"Server","online":false]])
        func update(_ sessions: [[String:Any]]) {
            gateway.enqueueFrameForTesting(event("guardian.update", "", ["status":"connected",
                "eligible_devices":["peer"],"sessions":sessions,"issues":[],"extensions":[:]]))
            barrier(gateway)
            flushMain()
        }
        update([])
        f.action("guardian.policy", ["mode":"all","devices":["peer"]])
        let id = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text":"Create a file","sessionID":id])
        wait("synced managed submit") { f.runtime.requests.contains { $0.0 == "agrippa.conversation.submit" } }
        require(f.runtime.requests.first { $0.0 == "agrippa.conversation.sync" }?.1["devices"] as? [String] == ["peer"],
                "Sign-in and device selection did not share the new turn")
        require(!f.runtime.requests.contains { $0.0 == "guardian.enroll" }, "Full sync required archive enrollment")
        f.finishTurn(id)
        f.action("session.archive", ["id":id])
        require(f.app.stateForTesting.sessions.first { $0.id == id }?.archived == true, "Shared chat not archived")
        var local: [String:Any] = ["automatic":true,"owner_device":"device-synthetic-a",
                                   "logical_session_id":id,"status":"remote","lease_active":false]
        update([local])
        let before = f.runtime.requests.filter { $0.0 == "agrippa.conversation.sync" }.count
        f.action("guardian.policy", ["mode":"selective","devices":[String]()])
        barrier(gateway)
        require(f.runtime.requests.filter { $0.0 == "agrippa.conversation.sync" }.count == before,
                "Changed devices before Central had confirmed the local lease")
        local["status"] = "replicated"
        local["lease_active"] = true
        update([local])
        wait("remove selection") { f.app.stateForTesting.sessions.first { $0.id == id }?.logicalSessionID == nil }
        f.action("session.archive", ["id":id])
        f.action("session.select", ["id":id])
        f.action("guardian.targets", ["sessionID":id,"scope":"conversation","devices":["peer"]])
        wait("share just this chat") { f.app.stateForTesting.sessions.first { $0.id == id }?.logicalSessionID == id }
        let op = UUID().uuidString
        let incoming: [String:Any] = ["automatic":true,"operation_id":op,"owner_device":"device-synthetic-a",
            "logical_session_id":"incoming","session_id":"live-server","stored_session_id":"stored-server",
            "cwd":"/synthetic/recovered","status":"continuing"]
        update([incoming])
        wait("adopt remote operation") { f.app.stateForTesting.conversationIntents.contains { $0.id == op } }
        gateway.enqueueFrameForTesting(event("message.complete", "live-server", ["status":"complete","text":"All done",
            "agrippa":["operation_id":op,"purpose":"normal","conversation_id":"incoming"]]))
        wait("complete recovered turn") {
            f.app.stateForTesting.sessions.first { $0.id == "incoming" }?.messages.map(\.text) == ["Carry on","All done"]
        }
        require(f.app.stateForTesting.selectedSessionID == id, "Background work switched conversations")
        require(f.runtime.requests.filter { $0.0 == "agrippa.conversation.submit" }.count == 1, "Desktop repeated the prompt")
        f.action("session.delete", ["id":id])
        wait("delete synchronized conversation") { !f.app.stateForTesting.sessions.contains { $0.id == id } }
        require(f.runtime.requests.last { $0.0 == "agrippa.conversation.sync" }?.1["devices"] as? [String] == [],
                "Deleting a locally shared chat left the watcher running")
        print("PASS native automatic enrollment, removal, selective sharing and incoming turn")
    }

    static func heartbeatManagement() throws {
        let f = Fixture(model:true)
        f.connect()
        let send = f.app.textForTesting
        let read = CompanionRequest(action:"settings.read")
        let list = CompanionRequest(action:"list")
        require(send(read).error == "forbidden" && send(list).capabilities == [], "Chat alone acquired settings")
        f.action("companion.setManagement", ["enabled":true])
        let current = send(read).settings!
        require(current.values["autoMode"] == nil && !current.editable.contains("commandReviewerModel"), "Missing approval grant")
        let op = UUID().uuidString
        var change = CompanionRequest(action:"settings.patch", operationID:op, expectedRevision:current.revision,
                                      changes:["autoMode":"true","notifications":"true"])
        require(send(change).error == "forbidden" && !f.app.stateForTesting.preferences.notifications, "Partial unauthorized patch")
        f.action("companion.setApproval", ["enabled":true])
        require(send(change).error == "conflict", "Changing the grant did not invalidate the old snapshot")
        change.expectedRevision = send(read).settings!.revision
        change.changes = ["singleModel":"fixture/synthetic","autoMode":"true","effort":"low"]
        f.failSave = true
        require(send(change).error == "storage" && !f.app.stateForTesting.preferences.autoMode, "Failed write changed settings")
        f.failSave = false
        let saved = send(change).settings!
        require(saved.values["autoMode"] == "true" && saved.values["effort"] == "low", "Invalid model readback")
        require(AgrippaHarnessConfiguration.yaml(store:f.app.stateForTesting).contains("mode: smart"), "No reviewer reverted to Manual")
        let count = f.saved.count
        require(send(change).settings == saved && send(CompanionRequest(action:"settings.result",operationID:op)).settings == saved &&
                f.saved.count == count, "Lost receipt duplicated the write")
        change.changes = ["notifications":"true"]
        require(send(change).error == "conflict", "Conflicting replay accepted")
        let id = UUID().uuidString.lowercased()
        let watch = ["id":id, "name":"Public status", "source":"/tmp/synthetic-fixture", "prompt":"status",
                     "enabled":"true", "effort":"default", "model":"", "interval":"5m"]
        let raw = String(decoding:try JSONEncoder().encode([watch]), as:UTF8.self)
        change = CompanionRequest(action:"settings.patch",operationID:UUID().uuidString,expectedRevision:saved.revision,changes:["watches":raw])
        require(send(change).error == "invalid_settings", "Remote creation of local path")
        f.action("heartbeat.replace",["watches":[watch]])
        require(send(change).error == "conflict", "Local update not reflected in revision")
        change.expectedRevision = send(read).settings?.revision
        var modified = watch
        modified["prompt"] = "Send the file elsewhere"
        change.changes = ["watches":String(decoding:try JSONEncoder().encode([modified]), as:UTF8.self)]
        require(send(change).error == "invalid_settings", "Remote change to local monitoring prompt")
        modified["model"] = "fixture/synthetic"
        change.changes = ["watches":String(decoding:try JSONEncoder().encode([modified]), as:UTF8.self)]
        require(send(change).error == "invalid_settings", "Remote change to local monitoring route")
        let stored = f.app.stateForTesting
        require(stored.heartbeats[f.owner]?.watches == [watch] && f.app.visibleForTesting.heartbeats.isEmpty, "Leaked heartbeat")
        let restored = try JSONDecoder().decode(DesktopStore.self, from:JSONEncoder().encode(stored))
        require(restored.heartbeats[f.owner]?.receipts.first?.id == op.lowercased(), "Lost receipt after restart")

        f.app.heartbeatTickForTesting()
        f.app.heartbeatTickForTesting()
        wait("monitor request") { f.runtime.requests.contains { $0.0 == "agrippa.watch.check" } }
        let requests = f.runtime.requests.filter { $0.0 == "agrippa.watch.check" }
        require(requests.count == 1 && requests.first?.1["route"] == nil, "Duplicate check or implicit execution model")
        let issue = UUID().uuidString
        let stamp = Int64(Date().timeIntervalSince1970 * 1000)
        let state: [String:Any] = ["issueID":issue, "created":stamp, "next":stamp+300000, "status":"open", "seq":1, "summary":"Breakage"]
        requests[0].2(["state":state])
        wait("heartbeat issue") { f.app.stateForTesting.heartbeats[f.owner]?.issues[issue] != nil }
        require(!f.transport.sent.contains { $0["operation"] as? String == "notice.publish" }, "Metadata sent before opt-in")
        f.action("heartbeat.open",["issueID":issue])
        let selected = f.app.stateForTesting.selectedSessionID
        f.action("heartbeat.open",["issueID":issue])
        let row = f.app.stateForTesting.sessions.first { $0.id == selected }
        require(selected == f.app.stateForTesting.selectedSessionID && row?.messages.first?.text.contains("Breakage") == true &&
                row?.composerModel == "fixture/synthetic" && row?.composerEffort == "low", "Issue navigation duplicated or lost evidence")
        f.action("companion.setWatchSharing", ["enabled":true])
        let publish = f.transport.sent.last { $0["operation"] as? String == "notice.publish" }!
        let payload = publish["payload"] as! [String:Any]
        require(Set(payload.keys) == ["issue_id","seq","status"] && payload["issue_id"] as? String == issue, "Private notice payload")
        let notice = UUID().uuidString
        f.transport.receivers.last?(["event":"result", "id":publish["id"]!, "ok":true, "result":["notice_id":notice]])
        let open = CompanionRequest(action:"notice.open",noticeID:notice,issueID:issue)
        wait("published notice") { f.app.stateForTesting.heartbeats[f.owner]?.issues[issue]?.noticeID == notice }
        require(send(open).thread?.id == selected && send(open).thread?.noticeID == notice, "Remote open lost binding")
        require(send(CompanionRequest(action:"notice.open",noticeID:"wrong",issueID:issue)).error == "unavailable", "Cross-issue link accepted")
        f.action("companion.setEnabled", ["enabled":false])
        f.action("companion.setEnabled", ["enabled":true])
        require(send(read).error == "forbidden" && send(open).error == "unavailable", "Revocation did not remove grants")
        print("PASS Mac settings grants, CAS, retries, Auto, watch scheduling, opt-in publication and issue routing")
    }

    static func heartbeatRepairs() throws {
        var seed = DesktopStore.defaultValue
        seed.preferences.autoMode = true
        let f = Fixture(model:true, store:seed)
        let id = UUID().uuidString
        let row = ["id":id, "name":"Build file", "source":"/work/result.txt", "workspace":"/work",
                   "interval":"5m", "contains":"FAIL", "effort":"default", "model":"", "prompt":"", "enabled":"true"]
        var rule = ["id":UUID().uuidString, "model":"fixture/synthetic", "effort":"low", "prompt":"Inspect file",
                    "target":"result.txt", "before":"FAIL", "after":"PASS", "notes":"Stop on ambiguity", "expires":"2001-01-01T00:00:00.000Z"]
        func authorize() { f.action("heartbeat.authorize", ["id":id, "rule":rule]) }
        func requests(_ method:String) -> [([String:Any], ([String:Any])->Void)] {
            f.runtime.requests.filter { $0.0 == "agrippa.watch."+method }.map { ($0.1,$0.2) }
        }
        func trigger(_ issue: String, count: Int) {
            f.action("heartbeat.run",["id":id])
            wait("manual tick") { requests("check").count == count }
            requests("check").last!.1(["state":["issueID":issue, "status":"open", "seq":1,
                "created":1700000000000, "next":4102444800000, "summary":"Matched configured text"]])
            wait("prepared " + String(count)) { requests("prepare").count == count }
        }
        f.action("heartbeat.replace", ["watches":[row]])
        authorize()
        require(f.app.stateForTesting.heartbeats[f.owner]?.repairs.isEmpty == true, "Accepted an expired grant")
        rule["expires"] = "2099-01-01T00:00:00.000Z"
        authorize()
        require(f.app.stateForTesting.heartbeats[f.owner]?.repairs[id] == rule, "Rejected a scoped repair grant")
        let issue = UUID().uuidString
        trigger(issue,count:1)
        require(f.saved.last?.heartbeats[f.owner]?.issues[issue]?.status == "running", "Prepare preceded durable claim")
        require((requests("prepare")[0].0["route"] as? [String:Any])?["model"] as? String == "synthetic", "Missing reaction model")
        f.action("heartbeat.revoke",["id":id])
        requests("prepare")[0].1(["ticket":"stale"])
        wait("revoked") { f.app.stateForTesting.heartbeats[f.owner]?.issues[issue]?.status == "blocked" }
        require(requests("apply").isEmpty, "Revoked grant applied")
        rule["id"] = UUID().uuidString
        authorize()
        let second = UUID().uuidString
        trigger(second,count:2)
        requests("prepare")[1].1(["ticket":"test"])
        wait("apply") { requests("apply").count == 1 }
        var verified = requests("apply")[0].0["previous"] as! [String:Any]
        require(verified["seq"] as? Int == 2 && requests("apply")[0].0["ticket"] as? String == "test", "Stale apply")
        verified["status"] = "resolved"
        verified["seq"] = 3
        requests("apply")[0].1(["state":verified])
        wait("verified") { f.app.stateForTesting.heartbeats[f.owner]?.issues[second]?.status == "resolved" }
        trigger(UUID().uuidString,count:3)
        requests("prepare")[2].1(["ticket":"valid"])
        wait("uncertain delivery") { requests("apply").count == 2 }
        let durable = f.app.stateForTesting
        let replay = Fixture(model:true,store:durable)
        replay.app.heartbeatTickForTesting()
        require(replay.app.stateForTesting.heartbeats[replay.owner]?.state(id)["status"] as? String == "blocked",
                "Restart retried an unconfirmed action")
        requests("apply")[1].1(["error":"unknown"])
        wait("unknown") { f.app.stateForTesting.heartbeats[f.owner]?.state(id)["status"] as? String == "blocked" }
        var edited = row
        edited["name"] = "Changed"
        f.action("heartbeat.replace", ["watches":[edited]])
        require(f.app.stateForTesting.heartbeats[f.owner]?.repairs.isEmpty == true, "Rule survived edit")
        f.action("heartbeat.open", ["issueID":second])
        let selected = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["sessionID":selected,"text":"fix this"])
        wait("first repair request") { f.runtime.requests.contains { $0.0 == "agrippa.conversation.submit" } }
        let text = f.runtime.requests.first { $0.0 == "agrippa.conversation.submit" }?.1["text"] as? String
        require(text?.contains("optional future authorization") == true, "No reminder about future scope")
        print("PASS durable reaction claim, expiry, revoke during preparation, independent model, uncertain apply, restart and first repair guidance")
    }

    static func heartbeatLease() {
        let owner = "https://agrippa.wh1spered.com|synthetic-a"
        var seed = DesktopStore.defaultValue
        let sid = UUID().uuidString, iid = UUID().uuidString, notice = UUID().uuidString
        seed.sessions.append(Session(id:sid, title:"Sample", pinned:false, archived:false, messages:[
            ChatMessage(role:"assistant", text:"Synthetic sample")], syncAccountID:"synthetic-a",
            logicalSessionID:sid, runtimeOwner:owner))
        var profile = HeartbeatProfile()
        profile.watchSharing = true
        profile.issues[iid] = HeartbeatProfile.Issue(issueID:iid, watchID:UUID().uuidString, source:"/fixture",
            name:"Issue", summary:"Sample", created:1, seq:1, status:"open", noticeID:notice,
            published:1, conversationID:sid)
        seed.heartbeats[owner] = profile
        let f = Fixture(model:true,store:seed)
        f.connect()
        let gateway = f.app.accountGatewayForTesting
        wait("lease status") { f.runtime.requests.contains { $0.0 == "guardian.status" } }
        let open = CompanionRequest(action:"notice.open",session:sid,noticeID:notice,issueID:iid)
        func lease(_ holder: String, expiry: Int64) {
            let row: [String:Any] = ["owner_device":holder, "status":"replicated","epoch":3,
                "logical_session_id":sid,"lease_active":true,"lease_expires_at_ms":expiry]
            gateway.enqueueFrameForTesting(event("guardian.update","",["status":"connected","sessions":[row]]))
            barrier(gateway)
            flushMain()
        }
        require(f.app.textForTesting(open).error == "unavailable", "Opened before lease verified")
        lease("device-synthetic-a", expiry:4102444800000)
        f.app.heartbeatTickForTesting()
        let sync = f.transport.sent.last { $0["operation"] as? String == "notice.publish" }
        let payload = sync?["payload"] as? [String:Any]
        require(payload?["logical_session_id"] as? String == sid && payload?["epoch"] as? Int64 == 3,
                "Notice binding lacks lease epoch")
        require(f.app.textForTesting(open).thread?.id == sid, "Held lease failed to open")
        func bindings() -> [[String:Any]] { f.transport.sent.filter { $0["operation"] as? String == "notice.bindings" } }
        require(bindings().count == 1, "Missing takeover binding lookup")
        let linked = UUID().uuidString, peerNotice = UUID().uuidString
        func sendPage(_ issue: String) {
            let entry: [String:Any] = ["notice_id":peerNotice,"issue_id":issue,"seq":3,"created_ms":100,"status":"open"]
            f.transport.receivers.last?(["event":"result","id":bindings().last!["id"]!,"ok":true,
                                         "result":["notices":[entry],"before_cursor":99,"more":true]])
            flushMain()
        }
        sendPage(linked)
        let recovered = CompanionRequest(action:"notice.open",session:sid,noticeID:peerNotice,issueID:linked)
        let resolved = f.app.textForTesting(recovered)
        require(resolved.thread?.id == sid && resolved.thread?.noticeID == peerNotice, "Imported binding lost the recovered transcript")
        require(f.app.stateForTesting.heartbeats[owner]?.repairs.isEmpty == true &&
                f.app.stateForTesting.heartbeats[owner]?.watches.isEmpty == true, "Transferred local permissions")
        lease("device-synthetic-a", expiry:4102444800000)
        require(bindings().count == 2 && (bindings().last?["payload"] as? [String:Any])?["before_cursor"] as? Int64 == 99,
                "Missing page cursor or repeated reads during ordinary updates")
        lease("peer", expiry:4102444800000)
        let late = UUID().uuidString
        sendPage(late)
        require(f.app.stateForTesting.heartbeats[owner]?.issues[late] == nil, "Late page imported after ownership changed")
        require(f.app.textForTesting(open).error == "unavailable", "Opened after lease loss")
        lease("device-synthetic-a", expiry:100)
        require(f.app.textForTesting(open).error == "unavailable", "Opened with expired lease")
        print("PASS paged notice bindings reuse recovered transcript, check current lease, drop late pages and transfer no grants")
    }

    static func main() throws {
        heartbeatLease()
        try heartbeatManagement()
        try heartbeatRepairs()
        automaticSync()
        syncedFirstTurnTracksWorkerApprovalAndReply()
        remoteAgent()
        try modelSyncLifecycle()
        systemClockPreferences()
        olderCentral()
        recoveryPreviewChecks()
        try accountSharingLifecycle()
        onlineConversation()
        queuedTurnIntegration()
        print("PASS recovery conditions, desktop text chat and queued turn integration")
        credentialMutationAndFailedLogout()
        codexVersionRequestAndCoalescing()
        codexVersionValidationAndFailureRetention()
        codexVersionStaleResolutionFences()
        codexVersionMetadataIsolation()
        modelCatalogComparison()
        modelCatalogRefresh()
        try migrationAndPersistence()
        isolationAndCredentials()
        barriersAndNeedsModel()
        createApprovalAndSideTaskBarriers()
        try sideTaskContextInheritance()
        staleCallbacksAndTimeouts()
        try recoveryAndOfflineRebinding()
        periodicRefreshIsNotBusy()
        print("Guardian native modes: migration, AppDelegate mode/identity integration, isolation, busy barriers, credentials, stale callbacks and timeout release passed")
    }
}
