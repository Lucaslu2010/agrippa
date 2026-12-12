import Foundation

/// Runs the production dispatcher without creating an app, process, or socket.
@main
struct HermesGatewayEventTests {
    static func require(_ value: Bool, _ message: String) {
        guard value else {
            FileHandle.standardError.write(Data((message + "\n").utf8))
            exit(1)
        }
    }

    static func drain(_ gateway: HermesGateway) {
        let done = DispatchSemaphore(value: 0)
        // start defaults false; this only drains earlier account/binding changes.
        gateway.guardianCall("guardian.status") { _ in done.signal() }
        require(done.wait(timeout: .now() + 5) == .success, "gateway queue did not drain")
    }

    static func main() throws {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        let frame = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        let params = frame["params"] as! [String: Any]
        let expected = params["payload"] as! [String: Any]
        let gateway = HermesGateway()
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
        for (key, value) in [("product", "hermes" as Any), ("api_version", 2 as Any), ("api_version", true as Any), ("websocket_path", "/other" as Any)] {
            var bad = manifest; bad[key] = value
            require(!AgrippaRuntimeContract.accepts(try JSONSerialization.data(withJSONObject: bad)), "Incompatible runtime API accepted")
        }
        print("Agrippa runtime handshake: native launch, readiness and manifest compatibility passed")
        print("Guardian event dispatcher: wrapped/direct updates, account binding, malformed input and chat routing passed")
    }
}
