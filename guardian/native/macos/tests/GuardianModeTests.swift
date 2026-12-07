import Foundation

/// Production AppDelegate, AgrippaConnection and HermesGateway; only OS edges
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
    static func barrier(_ gateway: HermesGateway) {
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
        func state(_ account: String?, status: String = "online", receiver: Int? = nil) {
            var event: [String: Any] = ["event": "state", "status": status, "devices": []]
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
        lazy var gateway = HermesGateway(startBoundary: { finish in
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
        init(model: Bool = false, store initial: DesktopStore? = nil) {
            var store = initial ?? DesktopStore.defaultValue
            store.preferences.notifications = false
            if model {
                store.providers = [ProviderConfig(id: "fixture", kind: "api", adapter: "openai_compatible", title: "Synthetic provider", endpoint: "https://invalid.example", paused: false, models: ["synthetic"], lastRefresh: "fixture")]
                store.modelHierarchy = ["fixture/synthetic"]
            }
            app = AppDelegate(store: store, gateway: runtime.gateway, agrippa: transport.connection, persist: {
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
            switchMode("connected")
            wait("resume helper") { self.transport.sent.contains(where: { $0["command"] as? String == "resume" }) }
            transport.state(account); transport.reply("resume")
            wait("connected identity") { !self.pending && self.owner.hasSuffix("|" + account) }
        }
        func login(_ account: String) {
            let prior = transport.sent.count
            action("agrippa.login", ["username": "fixture-user", "password": "fixture-password"])
            wait("login helper") { self.transport.sent.count > prior }
            transport.state(account); transport.reply("login")
            wait("login identity") { !self.pending && self.owner.hasSuffix("|" + account) }
        }
        func finishTurn(_ local: String) {
            runtime.gateway.enqueueFrameForTesting(event("message.complete", local, ["text": "synthetic response"]))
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
        f.switchMode("connected")
        require(f.mode == "localOnly" && !f.pending && f.reason != nil, "Non-selected startup turn did not block switching")
        f.runtime.starts[0](.failure(URLError(.cannotConnectToHost)))
        wait("startup failure release") { f.reason == nil }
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

    static func createApprovalAndSideTaskBarriers() {
        let f = Fixture(model: true)
        f.runtime.holdCreate = true
        let parent = f.app.stateForTesting.selectedSessionID
        f.action("message.send", ["text": "create session"])
        wait("session create") { f.runtime.requests.contains(where: { $0.0 == "session.create" }) }
        f.switchMode("connected")
        require(f.mode == "localOnly" && f.reason != nil, "Session creation did not block switching")
        let create = f.runtime.requests.first(where: { $0.0 == "session.create" })!
        create.2(["session_id": "synthetic-runtime"])
        wait("prompt submit") { f.runtime.requests.contains(where: { $0.0 == "prompt.submit" }) }
        f.runtime.gateway.enqueueFrameForTesting(["method": "approval", "id": "approval-1", "params": ["session_id": "synthetic-runtime", "command": "synthetic command"]])
        wait("approval delivery") { f.app.stateForTesting.pendingApprovals.count == 1 }
        f.switchMode("connected")
        require(f.mode == "localOnly", "Approval did not block switch")
        f.action("command.reject", ["id": f.app.stateForTesting.pendingApprovals[0].id])
        f.finishTurn(parent)
        wait("approval and turn release") { f.reason == nil }
        f.runtime.holdCreate = false
        f.action("task.start", ["title": "side work", "sessionID": parent])
        let side = f.app.stateForTesting.sideTasks[0].id
        wait("side prompt") { f.runtime.requests.filter { $0.0 == "prompt.submit" }.count == 2 }
        f.action("task.closePane"); f.action("session.new")
        f.switchMode("connected")
        require(f.mode == "localOnly", "Background side task did not block switch")
        f.finishTurn(side)
        wait("side release") { f.reason == nil }
    }

    static func staleCallbacksAndTimeouts() {
        let stale = Fixture(model: true)
        stale.runtime.holdCreate = true
        let id = stale.app.stateForTesting.selectedSessionID
        stale.action("message.send", ["text": "current real operation"])
        wait("stale callback fixture creation") { stale.runtime.requests.contains(where: { $0.0 == "session.create" }) }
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

        let g = Fixture(model: true)
        g.connect(); g.runtime.holdStatus = true
        g.action("guardian.refresh")
        wait("user sync status") { g.runtime.requests.contains(where: { $0.0 == "guardian.status" }) }
        g.switchMode("localOnly")
        require(g.mode == "connected" && g.reason != nil, "User sync operation did not block switch")
        g.transport.state("synthetic-a", status: "disconnected"); flushMain()
        g.runtime.gateway.expireRequestsForTesting()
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
        wait("account prompt") { f.runtime.requests.contains(where: { $0.0 == "prompt.submit" }) }
        f.transport.state("synthetic-a", status: "disconnected"); flushMain()
        require(f.owner.hasSuffix("|synthetic-a") && f.app.stateForTesting.runtimeStatuses[id]?.active == true, "Offline terminated/rebound active account turn")
        let commands = f.transport.sent.count
        f.action("agrippa.login", ["username": "fixture", "password": "fixture"])
        require(f.transport.sent.count == commands, "Explicit authentication bypassed active runtime barrier")
        // A new identity arriving unsolicited cannot interrupt the old turn or
        // use the new credential to serve an old-profile sync request.
        f.transport.state("synthetic-b"); flushMain()
        require(f.owner.hasSuffix("|synthetic-a"), "Unsolicited identity interrupted a busy runtime")
        f.runtime.gateway.enqueueFrameForTesting(["method": "guardian.sync", "id": "old-sync", "params": ["account_id": "synthetic-a", "device_id": "device-synthetic-a", "session_id": id, "operation": "fixture", "payload": [:]]])
        barrier(f.runtime.gateway); flushMain()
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
        barrier(f.runtime.gateway); flushMain()
        require((f.app.connectionForTesting["guardian"] as! [String: Any])["status"] as? String == "offline", "Stale refresh repopulated local-only metadata")
    }

    static func main() throws {
        try migrationAndPersistence()
        isolationAndCredentials()
        barriersAndNeedsModel()
        createApprovalAndSideTaskBarriers()
        staleCallbacksAndTimeouts()
        try recoveryAndOfflineRebinding()
        periodicRefreshIsNotBusy()
        print("Guardian native modes: migration, AppDelegate mode/identity integration, isolation, busy barriers, credentials, stale callbacks and timeout release passed")
    }
}
