import Foundation

/// Real native HTTP negotiation + WebSocket + JSON-RPC, no app/profile/Keychain.
@main
struct AgrippaRuntimeClientTests {
    static func require(_ value: Bool, _ message: String) {
        guard value else {
            FileHandle.standardError.write(Data((message + "\n").utf8)); exit(1)
        }
    }
    static func main() throws {
        let input = try JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! [String: Any]
        let gateway = AgrippaGateway()
        let connected = DispatchSemaphore(value: 0)
        var accepted = false
        gateway.connectForTesting(port: input["port"] as! Int, token: input["token"] as! String) { result in
            if case .success = result { accepted = true }
            connected.signal()
        }
        require(connected.wait(timeout: .now() + 20) == .success, "Native manifest negotiation timed out")
        if input["expectFailure"] as? Bool == true {
            require(!accepted, "Native accepted an unauthorized/incompatible/redirected runtime")
        } else {
            require(accepted, "Native rejected the real Agrippa manifest")
            let ping = DispatchSemaphore(value: 0)
            var pong = false
            gateway.rpcForTesting("gateway.ping") { result in pong = result["ok"] as? Bool == true; ping.signal() }
            require(ping.wait(timeout: .now() + 20) == .success && pong, "Native JSON-RPC ping failed")
            let disconnected = DispatchSemaphore(value: 0)
            var status = ""
            gateway.rpcForTesting("guardian.disconnect") { result in status = result["status"] as? String ?? ""; disconnected.signal() }
            require(disconnected.wait(timeout: .now() + 20) == .success && status == "disconnected", "Native dispatcher RPC failed")
        }
        gateway.stop()
        let stopped = DispatchSemaphore(value: 0)
        gateway.barrierForTesting { stopped.signal() }
        require(stopped.wait(timeout: .now() + 5) == .success, "Native stop failed")
        print("Agrippa native runtime client: passed")
    }
}
