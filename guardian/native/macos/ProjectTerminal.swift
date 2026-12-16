import Foundation

private final class ProjectTerminal {
    let id = UUID().uuidString
    let owner: String
    let session: String
    let root: String
    let directory: String
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let writes = DispatchQueue(label:"dev.agrippa.terminal-input",qos:.userInitiated)
    private let lock = NSLock()
    private let capacity = 256 * 1024
    private var buffer = Data()
    private var dropped = false
    private var exitCode: Int?
    private var pending = 0
    private var closing = false

    init(python: URL, helper: URL, environment: [String:String], owner: String, session: String, root: String) throws {
        self.owner = owner
        self.session = session
        self.root = root
        let folder = URL(fileURLWithPath:root).resolvingSymlinksInPath()
        directory = folder.path
        var isDirectory: ObjCBool = false
        guard root.hasPrefix("/"), FileManager.default.fileExists(atPath:directory,isDirectory:&isDirectory),
              isDirectory.boolValue, FileManager.default.fileExists(atPath:helper.path) else { throw CocoaError(.fileNoSuchFile) }
        process.executableURL = python
        process.arguments = ["-ISBu",helper.path]
        process.currentDirectoryURL = folder
        process.environment = environment
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        _ = fcntl(input.fileHandleForWriting.fileDescriptor,F_SETNOSIGPIPE,1)
        try process.run()
        DispatchQueue.global(qos:.utility).async { [self] in
            while true {
                let data = output.fileHandleForReading.availableData
                if data.isEmpty { break }
                lock.lock()
                buffer.append(data)
                if buffer.count > capacity {
                    buffer = Data(buffer.suffix(capacity))
                    dropped = true
                }
                lock.unlock()
            }
            process.waitUntilExit()
            lock.lock()
            exitCode = Int(process.terminationStatus)
            lock.unlock()
        }
    }

    func poll() -> [String:Any] {
        lock.lock()
        defer { lock.unlock() }
        let bytes = buffer.prefix(65536)
        buffer.removeFirst(bytes.count)
        let lost = dropped
        dropped = false
        var reply: [String:Any] = ["id":id,"data":bytes.base64EncodedString(),"dropped":lost,"more":!buffer.isEmpty,
                                   "exited":exitCode != nil && buffer.isEmpty]
        reply["exitCode"] = exitCode
        return reply
    }

    func send(_ message: [String:Any]) -> [String:Any] {
        guard var data = try? JSONSerialization.data(withJSONObject:message) else { return ["error":"invalid"] }
        data.append(10)
        lock.lock()
        defer { lock.unlock() }
        guard !closing, exitCode == nil else { return ["error":"closed"] }
        guard pending < capacity else { return ["error":"busy"] }
        pending += data.count
        writes.async { [self, data] in
            try? input.fileHandleForWriting.write(contentsOf:data)
            lock.lock()
            pending -= data.count
            lock.unlock()
        }
        return ["id":id]
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        if closing { return }
        closing = true
        writes.async { [self] in try? input.fileHandleForWriting.close() }
        DispatchQueue.global().asyncAfter(deadline:.now() + 2.5) { [self] in
            if process.isRunning { process.terminate() }
        }
    }
}

final class ProjectTerminals {
    private let python: URL
    private let helper: URL
    private let environment: [String:String]
    private var entries: [String:ProjectTerminal] = [:]

    init(python: URL? = nil, helper: URL? = nil, environment: [String:String] = ProcessInfo.processInfo.environment) {
        let runtime = (Bundle.main.resourceURL ?? Bundle.main.bundleURL).appendingPathComponent("AgrippaRuntime")
        self.python = python ?? runtime.appendingPathComponent("python-runtime/bin/python3")
        self.helper = helper ?? runtime.appendingPathComponent("project-terminal.py")
        self.environment = environment
    }

    func request(_ input: [String:Any], owner: String, session: String, root: String) -> [String:Any] {
        let op = input["op"] as? String
        if op == "open" {
            guard entries.count < 12 else { return ["error":"limit"] }
            guard let term = try? ProjectTerminal(python:python, helper:helper, environment:environment,
                                                owner:owner, session:session, root:root) else { return ["error":"unavailable"] }
            entries[term.id] = term
            return ["id":term.id,"directory":term.directory,"host":ProcessInfo.processInfo.hostName]
        }
        guard let id = input["id"] as? String, let term = entries[id],
              term.owner == owner, term.session == session, term.root == root else { return ["error":"changed"] }
        switch op {
        case "poll": return term.poll()
        case "close":
            entries.removeValue(forKey:id)
            term.close()
            return ["id":id]
        case "resize":
            guard let rows = input["rows"] as? Int, let cols = input["cols"] as? Int,
                  (1...1024).contains(rows), (1...1024).contains(cols) else { return ["error":"invalid"] }
            return term.send(["op":"resize","rows":rows,"cols":cols])
        case "write":
            guard let data = input["data"] as? String, data.utf8.count <= 65536 else { return ["error":"invalid"] }
            return term.send(["op":"write","data":data])
        case "interrupt": return term.send(["op":"interrupt"])
        default: return ["error":"invalid"]
        }
    }

    func prune(owner: String, projects: [String:String]) {
        for (id,term) in entries where term.owner != owner || projects[term.session] != term.root {
            entries.removeValue(forKey:id)?.close()
        }
    }

    func closeAll() {
        for term in entries.values { term.close() }
        entries.removeAll()
    }
}
