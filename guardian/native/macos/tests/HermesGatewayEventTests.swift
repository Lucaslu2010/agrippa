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

        gateway.setAccount("synthetic-b", device: "device-b")
        drain(gateway)
        gateway.handle(frame)
        require(updates.count == 3 && updates[2].0 == "synthetic-b", "new account did not receive its current notification")
        gateway.setAccount(nil, device: nil)
        drain(gateway)
        gateway.handle(frame)
        require(updates.count == 3, "notification was accepted after sign-out")
        print("Guardian event dispatcher: wrapped/direct updates, account binding, malformed input and chat routing passed")
    }
}
