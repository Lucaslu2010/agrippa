import Foundation

@main enum ProjectTerminalTests {
    static func main() throws {
        let args = CommandLine.arguments
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true)
        defer { try? FileManager.default.removeItem(at:root) }
        let pool = ProjectTerminals(python: URL(fileURLWithPath:args[1]), helper:URL(fileURLWithPath:args[2]),
            environment:["SHELL":"/bin/sh","HOME":root.path,"PATH":"/bin:/usr/bin","AGRIPPA_TEST_PRIVATE":"secret"])
        var owner = "local"
        func call(_ op: String,_ id: String = "",_ input: [String:Any] = [:]) -> [String:Any] {
            var body = input
            body["op"]=op
            body["id"]=id
            return pool.request(body, owner:owner, session:"session", root:root.path)
        }
        let first = call("open")
        guard let id = first["id"] as? String else { fatalError("open") }
        precondition(call("write",id,["data":String(repeating:"x",count:65537)])["error"] != nil)
        precondition(call("resize",id,["rows":38,"cols":91])["error"] == nil)
        let command = "stty size; printf 'test-%s\\n' 房间; echo $AGRIPPA_TEST_PRIVATE; exit 12\r"
        precondition(call("write",id,["data":command])["error"] == nil)
        var text = Data()
        var exit: Int?
        for _ in 0..<200 {
            let reply=call("poll",id)
            if let data = reply["data"] as? String { text.append(Data(base64Encoded:data)!) }
            if reply["exited"] as? Bool == true { exit = reply["exitCode"] as? Int; break }
            Thread.sleep(forTimeInterval:0.02)
        }
        let output = String(decoding:text,as:UTF8.self)
        precondition(exit == 12 && output.contains("test-房间") && output.contains("38 91") && !output.contains("secret"),"interactive input")
        let other = call("open")["id"] as! String
        owner = "different"
        precondition(call("write",other,["data":"x"])["error"] != nil)
        pool.prune(owner:owner,projects:["session":root.path])
        owner = "local"
        precondition(call("poll",other)["error"] != nil)
        pool.closeAll()
        print("Project terminal passed")
    }
}
